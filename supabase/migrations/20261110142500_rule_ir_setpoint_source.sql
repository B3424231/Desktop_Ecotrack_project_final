BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.rules ADD COLUMN temperature_source text NOT NULL DEFAULT 'measured'
  CHECK (temperature_source IN ('measured','ir_setpoint') AND (type = 'temperature' OR temperature_source = 'measured'));

CREATE FUNCTION ecotrack_private.rule_ir_setpoint(snapshot jsonb, sample_at timestamptz)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = '' AS $function$
  SELECT CASE
    WHEN jsonb_typeof(snapshot->'observed_remote_state'->'temp') = 'number'
      AND remote_at > '1970-01-01'::timestamptz AND remote_at <= sample_at
      AND temp_at > '1970-01-01'::timestamptz AND temp_at <= sample_at
    THEN CASE WHEN (snapshot->'observed_remote_state'->>'temp')::numeric BETWEEN 10 AND 40
              THEN (snapshot->'observed_remote_state'->>'temp')::numeric END
  END
  FROM (SELECT ecotrack_private.analytics_state_time(snapshot->>'observed_remote_at') AS remote_at,
               ecotrack_private.analytics_state_time(coalesce(snapshot->'observed_remote_field_at'->>'temp',
                 snapshot->>'observed_remote_at')) AS temp_at) capture
$function$;
REVOKE ALL ON FUNCTION ecotrack_private.rule_ir_setpoint(jsonb,timestamptz) FROM PUBLIC, anon, authenticated;

-- Extend the existing atomic save and continuous-evidence evaluator.
DO $migration$
DECLARE
  save_def text := pg_get_functiondef('public.ecotrack_save_rule(jsonb,text[],text)'::regprocedure);
  eval_def text := pg_get_functiondef('ecotrack_private.evaluate_cloud_rule_sample()'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ($text$'end_date','end_time','room_id','building_id','floor_id'))$text$,
     $text$'end_date','end_time','room_id','building_id','floor_id','temperature_source'))$text$),
    ('v_rule.duration:=5;', 'v_rule.duration:=5;' || chr(10) || '    v_rule.temperature_source:=''measured'';'),
    ('v_rule:=jsonb_populate_record(v_rule,p_rule);', 'v_rule:=jsonb_populate_record(v_rule,p_rule);' || chr(10)
     || '  IF v_rule.type <> ''temperature'' THEN v_rule.temperature_source:=''measured''; END IF;'),
    ('end_date,end_time,room_id,building_id,floor_id)', 'end_date,end_time,room_id,building_id,floor_id,temperature_source)'),
    ('v_rule.end_date,v_rule.end_time,v_rule.room_id,v_rule.building_id,v_rule.floor_id)',
     'v_rule.end_date,v_rule.end_time,v_rule.room_id,v_rule.building_id,v_rule.floor_id,v_rule.temperature_source)'),
    ('floor_id=v_rule.floor_id,updated=now()', 'floor_id=v_rule.floor_id,temperature_source=v_rule.temperature_source,updated=now()')
  ) AS changes(before, after)
  LOOP
    IF strpos(save_def, patch.before) = 0 THEN
      RAISE EXCEPTION 'Unrecognized EcoTrack rule save function; review before applying';
    END IF;
    save_def := replace(save_def, patch.before, patch.after);
  END LOOP;
  EXECUTE save_def;

  FOR patch IN SELECT * FROM (VALUES
    ($text$measured:=CASE WHEN r.type='temperature' THEN NEW.temperature ELSE NEW.battery END;$text$,
     $text$measured:=CASE
    WHEN r.type='temperature' AND r.temperature_source='ir_setpoint'
      THEN ecotrack_private.rule_ir_setpoint(NEW.control_snapshot,sample_at)
    WHEN r.type='temperature' THEN NEW.temperature
    ELSE NEW.battery END;$text$),
    ($text$reason:=CASE WHEN r.type='temperature' THEN 'Temperature '||r.condition$text$,
     $text$reason:=CASE WHEN r.type='temperature' THEN
      (CASE WHEN r.temperature_source='ir_setpoint' THEN 'IR setpoint ' ELSE 'Temperature ' END)||r.condition$text$)
  ) AS changes(before, after)
  LOOP
    IF strpos(eval_def, patch.before) = 0 THEN
      RAISE EXCEPTION 'Unrecognized EcoTrack rule evaluator; review before applying';
    END IF;
    eval_def := replace(eval_def, patch.before, patch.after);
  END LOOP;
  EXECUTE eval_def;
END $migration$;

NOTIFY pgrst,'reload schema';
COMMIT;
