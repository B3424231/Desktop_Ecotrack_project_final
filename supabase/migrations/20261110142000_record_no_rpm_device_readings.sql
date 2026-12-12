BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Accept synchronized readings from assigned controllers without temperature or RPM sensors.
CREATE OR REPLACE FUNCTION ecotrack_private.monitoring_measurement_aircon(sample public.telemetry)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $function$
 SELECT n.monitor_aircon_id FROM public.nodes n
 JOIN public.aircons a ON a.id=n.monitor_aircon_id
 WHERE n.id=sample.node_id AND n.device_mode IN ('monitoring','both')
  AND sample.observed_at>='1970-01-01'::timestamptz
  AND sample.observed_at<=now()+interval '5 minutes'
  AND sample.boot_id ~ '^[A-Za-z0-9_-]{1,80}$' AND sample.sequence>=0
  AND sample.interval_seconds BETWEEN 1 AND 86400
  AND (sample.temperature BETWEEN -40 AND 125 OR
   (sample.rotation_rpm BETWEEN 0 AND 1000000 AND sample.rotation_quality='ok') OR
   sample.battery BETWEEN 2.50 AND 4.35 OR sample.rssi BETWEEN -127 AND -1)
$function$;
REVOKE ALL ON FUNCTION ecotrack_private.monitoring_measurement_aircon(public.telemetry)
 FROM PUBLIC,anon,authenticated;

-- Extend the installed RPC in place so the assignment recovery checks stay intact.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.ecotrack_upload_measurements(text,text,jsonb)'::regprocedure);
  declaration text := 'rpm_value numeric; quality text;';
  before_replay text := $anchor$  SELECT * INTO stored FROM public.telemetry WHERE id='cloud_'||report;$anchor$;
  replay_check text := '     OR stored.rotation_quality IS DISTINCT FROM quality OR stored.interval_seconds::numeric IS DISTINCT FROM cadence)';
  insert_values text := 'temperature_value,rpm_value,quality,observed,boot_identity,sample_sequence,NULL,';
  battery_parse text := $parse$  battery_value:=NULL;
  IF item->'battery' IS NOT NULL AND item->'battery'<>'null'::jsonb THEN
   IF jsonb_typeof(item->'battery')<>'number' THEN RAISE EXCEPTION 'Battery voltage must be numeric'; END IF;
   battery_value:=(item->>'battery')::numeric;
   IF battery_value NOT BETWEEN 2.50 AND 4.35 THEN RAISE EXCEPTION 'Invalid raw single-cell battery voltage'; END IF;
  END IF;
$parse$;
BEGIN
  IF strpos(definition, 'sample_sequence,battery_value,') > 0 THEN
    RETURN;
  END IF;
  IF strpos(definition, 'battery_value numeric') > 0 OR strpos(definition, declaration) = 0
     OR strpos(definition, before_replay) = 0 OR strpos(definition, replay_check) = 0
     OR strpos(definition, insert_values) = 0 THEN
    RAISE EXCEPTION 'Unrecognized EcoTrack measurement RPC; review before applying';
  END IF;
  definition := replace(definition, declaration, declaration || ' battery_value numeric;');
  definition := replace(definition, before_replay, battery_parse || before_replay);
  definition := replace(definition, replay_check,
    '     OR (stored.battery IS NOT NULL AND stored.battery::numeric IS DISTINCT FROM battery_value)' || chr(10) || replay_check);
  definition := replace(definition, insert_values, replace(insert_values, ',NULL,', ',battery_value,'));
  EXECUTE definition;
END $migration$;

-- Prefer the reporting receiver's as-of capture, with the assigned controller as a fallback.
CREATE OR REPLACE FUNCTION ecotrack_private.record_monitoring_ac_settings()
RETURNS trigger
LANGUAGE plpgsql
-- The existing telemetry writers can insert samples without reading private settings tables.
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  bound_aircon text;
  controller text;
  ac public.aircons%ROWTYPE;
  device public.ecotrack_device_state%ROWTYPE;
  settings jsonb;
  frame jsonb;
  remote_fields jsonb;
  remote_times jsonb;
  seen timestamptz;
  captured numeric;
BEGIN
  IF NEW.control_snapshot IS NOT NULL AND NEW.control_snapshot NOT IN ('null'::jsonb, '{}'::jsonb) THEN
    RETURN NEW;
  END IF;
  bound_aircon := ecotrack_private.monitoring_measurement_aircon(NEW);
  IF bound_aircon IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT a.* INTO ac FROM public.aircons a WHERE a.id = bound_aircon;
  NEW.aircon_id := bound_aircon;
  settings := jsonb_strip_nulls(jsonb_build_object(
    'desired_state', CASE WHEN ac.commanded_at <= NEW.observed_at THEN ac.desired_state END,
    'commanded_at', CASE WHEN ac.commanded_at <= NEW.observed_at THEN ac.commanded_at END,
    'command_id', CASE WHEN ac.commanded_at <= NEW.observed_at THEN ac.command_id END,
    'command_status', CASE WHEN ac.commanded_at <= NEW.observed_at
      THEN CASE WHEN ac.command_status_at <= NEW.observed_at THEN ac.command_status ELSE 'queued' END END,
    'reported_state', CASE WHEN ac.reported_at <= NEW.observed_at THEN ac.reported_state END,
    'reported_at', CASE WHEN ac.reported_at <= NEW.observed_at THEN ac.reported_at END));

  controller := coalesce(nullif(ac.controller_node_id, ''), ac.node_id);
  FOR device IN SELECT d.* FROM public.ecotrack_device_state d
    WHERE d.node_id IN (NEW.node_id, controller)
    ORDER BY (d.node_id = NEW.node_id) DESC
  LOOP
    frame := device.latest_ir;
    IF frame->>'frame_kind' = 'settings_only' OR jsonb_typeof(frame->'state') IS DISTINCT FROM 'object' THEN
      frame := frame->'last_decoded';
    END IF;
    IF jsonb_typeof(frame->'state') = 'object'
       AND frame->>'frame_kind' IS DISTINCT FROM 'settings_only'
       AND frame->>'protocol' ~ '^[A-Z][A-Z0-9_]{1,48}$'
       AND frame->>'protocol' <> 'UNKNOWN'
       AND (frame->>'raw_data' ~ '^[0-9]+(,[0-9]+)+$' OR frame->>'raw_count' ~ '^[1-9][0-9]*$') THEN
      seen := ecotrack_private.analytics_state_time(coalesce(frame->>'received_at', device.last_seen::text));
      BEGIN
        captured := (frame->>'captured_at_epoch_ms')::numeric;
        IF captured > 0 AND captured <= 8640000000000000 AND to_timestamp(captured/1000) <= seen + interval '5 seconds' THEN
          seen := to_timestamp(captured/1000);
        END IF;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow THEN
        NULL;
      END;
      IF seen > '1970-01-01T00:00:00Z'::timestamptz AND seen <= NEW.observed_at THEN
        SELECT jsonb_object_agg(field.key, field.value), jsonb_object_agg(field.key, field.observed)
        INTO remote_fields, remote_times
        FROM (
          SELECT f.key, f.value, coalesce(nullif(ecotrack_private.analytics_state_time(frame->'field_at'->>f.key),
            '1970-01-01T00:00:00Z'::timestamptz), seen) AS observed
          FROM jsonb_each(frame->'state') f WHERE f.key <> 'source'
        ) field
        WHERE field.observed <= least(NEW.observed_at, seen + interval '5 seconds');
        IF remote_fields IS NOT NULL THEN
          settings := settings || jsonb_build_object('observed_remote_state', remote_fields,
            'observed_remote_at', seen, 'observed_remote_protocol', frame->>'protocol',
            'observed_remote_field_at', remote_times);
          EXIT;
        END IF;
      END IF;
    END IF;
  END LOOP;
  NEW.control_snapshot := nullif(settings, '{}'::jsonb);
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION ecotrack_private.record_monitoring_ac_settings() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst,'reload schema';
COMMIT;
