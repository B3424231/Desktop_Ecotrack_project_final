BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Fail closed if the preceding evaluator has been replaced since the IR source migration.
DO $guard$
BEGIN
 IF strpos(pg_get_functiondef('ecotrack_private.evaluate_cloud_rule_sample()'::regprocedure),
           'rule_ir_setpoint(NEW.control_snapshot,sample_at)')=0 THEN
  RAISE EXCEPTION 'Install the IR rule source migration before enabling live IR evaluation';
 END IF;
END $guard$;

-- Reuse the duration, schedule, scoping, and notification logic for both inputs.
CREATE FUNCTION ecotrack_private.evaluate_device_rule_sample(sample public.telemetry, live_ir boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE n public.nodes; r public.rules; e ecotrack_private.rule_evidence;
 sample_at timestamptz:=sample.observed_at; checked_at timestamptz:=clock_timestamp();
 cadence numeric:=sample.interval_seconds; threshold numeric; measured numeric; violated boolean;
 signature_value jsonb; window_day date; reason text; event text; message_text text; duration_seconds numeric;
BEGIN
 IF sample_at IS NULL OR sample_at<'1970-01-01'::timestamptz OR sample_at>checked_at+interval '5 minutes'
  OR sample.status='schedule' OR (to_jsonb(sample)->>'event_type')='schedule_updated' THEN RETURN; END IF;
 SELECT * INTO n FROM public.nodes WHERE id=sample.node_id;
 IF NOT FOUND THEN RETURN; END IF;
 -- This one bounded latest snapshot survives removal of archived queue records.
 IF NOT live_ir THEN
  UPDATE public.nodes SET temp=sample.temperature,rotation_rpm=sample.rotation_rpm,rotation_quality=sample.rotation_quality,
   last_measurement_at=sample_at,last_measurement_report_id=CASE WHEN left(sample.id,6)='cloud_' THEN substring(sample.id FROM 7) ELSE sample.id END
  WHERE id=n.id AND (last_measurement_at IS NULL OR last_measurement_at<sample_at);
 END IF;
 IF nullif(n.room_id,'') IS NULL OR cadence IS NULL OR cadence NOT BETWEEN 1 AND 86400
  OR sample_at>checked_at+interval '5 seconds' OR extract(epoch FROM checked_at-sample_at)>greatest(15,3*cadence)
  OR NOT EXISTS(SELECT 1 FROM public.ecotrack_device_state h WHERE h.node_id=n.id
   AND h.last_seen BETWEEN checked_at-interval '45 seconds' AND checked_at+interval '5 seconds'
   AND (h.sleeping_until IS NULL OR h.sleeping_until<=checked_at)) THEN
  UPDATE ecotrack_private.rule_evidence SET started_at=NULL,last_alert_at=NULL,observed_at=sample_at
   WHERE node_id=n.id AND observed_at<sample_at AND EXISTS (
    SELECT 1 FROM public.rules rr WHERE rr.id=rule_evidence.rule_id
      AND (rr.type='temperature' AND rr.temperature_source='ir_setpoint')=live_ir
   );
  RETURN;
 END IF;
 FOR r IN SELECT * FROM public.rules WHERE enabled IS TRUE AND type IN ('temperature','battery')
  AND (type='temperature' AND temperature_source='ir_setpoint')=live_ir
  AND (nullif(room_id,'') IS NULL OR room_id=n.room_id)
  AND (NOT EXISTS(SELECT 1 FROM public.rule_nodes t WHERE t.rule_id=rules.id)
   OR EXISTS(SELECT 1 FROM public.rule_nodes t WHERE t.rule_id=rules.id AND t.node_id=n.id))
 LOOP
  -- Edits/reassignment/reboots and distinct operating windows restart duration evidence.
  window_day:=CASE WHEN nullif(r.start_time,'') IS NOT NULL OR nullif(r.end_time,'') IS NOT NULL THEN (sample_at AT TIME ZONE 'Asia/Singapore')::date ELSE NULL END;
  IF r.start_time>r.end_time AND to_char(sample_at AT TIME ZONE 'Asia/Singapore','HH24:MI')<=r.end_time THEN window_day:=window_day-1; END IF;
  signature_value:=jsonb_build_array(to_jsonb(r)-'created',n.room_id,sample.boot_id,window_day);
  INSERT INTO ecotrack_private.rule_evidence(rule_id,node_id,signature,observed_at)
   VALUES(r.id,n.id,signature_value,'-infinity') ON CONFLICT DO NOTHING;
  SELECT * INTO e FROM ecotrack_private.rule_evidence WHERE rule_id=r.id AND node_id=n.id FOR UPDATE;
  IF sample_at<=e.observed_at THEN CONTINUE; END IF;
  measured:=CASE
    WHEN r.type='temperature' AND r.temperature_source='ir_setpoint'
      THEN ecotrack_private.rule_ir_setpoint(sample.control_snapshot,sample_at)
    WHEN r.type='temperature' THEN sample.temperature
    ELSE sample.battery END;
  threshold:=r.value; violated:=false;
  IF r.type='temperature' AND r.unit='°F' THEN threshold:=(threshold-32)*5/9; END IF;
  IF r.type='battery' AND measured<=5 THEN measured:=round(measured/4.2*100); END IF;
  IF measured IS NOT NULL AND threshold IS NOT NULL AND sample_at>=greatest(r.created,r.updated)
   AND ecotrack_private.rule_schedule_allows(r,sample_at) AND ecotrack_private.rule_schedule_allows(r,checked_at) THEN
   violated:=CASE r.condition WHEN 'above' THEN r.type='temperature' AND measured>threshold
    WHEN 'below' THEN measured<threshold WHEN 'equals' THEN abs(measured-threshold)<CASE WHEN r.type='temperature' THEN 0.2 ELSE 2 END ELSE false END;
  END IF;
  IF NOT violated THEN
   UPDATE ecotrack_private.rule_evidence SET observed_at=sample_at,started_at=NULL,last_alert_at=NULL,
    signature=signature_value,interval_seconds=cadence WHERE rule_id=r.id AND node_id=n.id;
   CONTINUE;
  END IF;
  IF e.started_at IS NULL OR e.signature IS DISTINCT FROM signature_value OR e.interval_seconds IS NULL
   OR extract(epoch FROM sample_at-e.observed_at)>1.5*least(cadence,e.interval_seconds) THEN
   e.started_at:=sample_at; e.last_alert_at:=NULL;
  END IF;
  duration_seconds:=greatest(coalesce(r.duration,0),0)*60;
  IF extract(epoch FROM sample_at-e.started_at)>=duration_seconds
   AND (e.last_alert_at IS NULL OR extract(epoch FROM sample_at-e.last_alert_at)>=greatest(duration_seconds,60)) THEN
   event:='cloud-rule:'||md5(r.id||':'||n.id||':'||e.started_at::text||':'||sample_at::text);
   reason:=CASE WHEN r.type='temperature' THEN
      (CASE WHEN r.temperature_source='ir_setpoint' THEN 'IR setpoint ' ELSE 'Temperature ' END)||r.condition||' '||r.value::text||coalesce(r.unit,'°C')
    ||' (was '||round(measured)::text||'°C)' ELSE 'Battery dropped to '||measured::text||'%' END;
   message_text:=n.name||'|||'||reason||'. '||coalesce(nullif(r.message,''),'Environmental threshold exceeded');
   INSERT INTO public.notifications(id,date,time,content,triggered,room_id,rule_id,node_id,type,event_key)
    VALUES('rule_'||md5(event),to_char(checked_at AT TIME ZONE 'Asia/Singapore','YYYY-MM-DD'),
     to_char(checked_at AT TIME ZONE 'Asia/Singapore','HH12:MI:SS AM'),message_text,true,n.room_id,r.id,n.id,r.type,event)
    ON CONFLICT DO NOTHING;
   -- Admin-visible event plus explicitly assigned recipients; never broadcast other rooms' data.
   INSERT INTO public.mobile_notifications(id,event_key,staff_id,staff_name,is_broadcast,title,message,type,priority,category,aircon_name,location)
    VALUES('mob_'||md5(event),event,NULL,'Administrators',false,'Sensor Rule Alert',message_text,'sensor_alert','high','sensor',n.name,n.room_id)
    ON CONFLICT DO NOTHING;
   INSERT INTO public.mobile_notifications(id,event_key,staff_id,staff_name,is_broadcast,title,message,type,priority,category,aircon_name,location)
    SELECT 'mob_'||md5(event||':'||s.id),event||':'||s.id,s.id,s.name,false,'Sensor Rule Alert',message_text,'sensor_alert','high','sensor',n.name,n.room_id
    FROM public.staff s WHERE s.room_id=n.room_id AND NOT coalesce(s.is_archived,false) AND NOT coalesce(s.force_logout,false)
     AND lower(coalesce(s.status,'')) NOT IN ('archived','deactivated','disabled') ON CONFLICT DO NOTHING;
   e.last_alert_at:=sample_at;
  END IF;
  UPDATE ecotrack_private.rule_evidence SET signature=signature_value,observed_at=sample_at,started_at=e.started_at,
   interval_seconds=cadence,last_alert_at=e.last_alert_at WHERE rule_id=r.id AND node_id=n.id;
 END LOOP;
 RETURN;
END
$function$;
REVOKE ALL ON FUNCTION ecotrack_private.evaluate_device_rule_sample(public.telemetry,boolean) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION ecotrack_private.evaluate_cloud_rule_sample()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
BEGIN
 PERFORM ecotrack_private.evaluate_device_rule_sample(NEW,false);
 RETURN NEW;
END $function$;

-- A live heartbeat can confirm that a known setpoint persisted through the rule's window.
-- Use an in-memory telemetry-shaped argument; do not insert hardware history here.
CREATE FUNCTION ecotrack_private.evaluate_live_ir_rules()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE n public.nodes; a public.aircons; frame jsonb; remote_snapshot jsonb;
 remote_temp numeric; remote_at timestamptz; tx_temp numeric; tx_at timestamptz; sample public.telemetry;
BEGIN
 IF NEW.last_seen IS NULL OR NEW.sleeping_until > NEW.last_seen THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND (NEW.last_seen IS NOT DISTINCT FROM OLD.last_seen OR NEW.last_seen<OLD.last_seen) THEN RETURN NEW; END IF;
 SELECT * INTO n FROM public.nodes WHERE id=NEW.node_id;
 IF NOT FOUND OR nullif(n.room_id,'') IS NULL OR NOT EXISTS (
  SELECT 1 FROM public.rules r WHERE r.enabled IS TRUE AND r.type='temperature' AND r.temperature_source='ir_setpoint'
   AND (nullif(r.room_id,'') IS NULL OR r.room_id=n.room_id)
   AND (NOT EXISTS(SELECT 1 FROM public.rule_nodes t WHERE t.rule_id=r.id)
    OR EXISTS(SELECT 1 FROM public.rule_nodes t WHERE t.rule_id=r.id AND t.node_id=n.id))
 ) THEN RETURN NEW; END IF;

 -- Associate received frames and transmission receipts with exactly one assigned AC.
 SELECT * INTO a FROM public.aircons ac WHERE ac.id=n.monitor_aircon_id;
 IF NOT FOUND THEN
  SELECT * INTO a FROM public.aircons ac
  WHERE coalesce(nullif(ac.controller_node_id,''),ac.node_id)=n.id
   AND NOT EXISTS (SELECT 1 FROM public.aircons other WHERE other.id<>ac.id
    AND coalesce(nullif(other.controller_node_id,''),other.node_id)=n.id);
 END IF;
 IF a.id IS NULL THEN RETURN NEW; END IF;

 IF NEW.capabilities->>'ir_receiver'='true' THEN
  frame:=NEW.latest_ir;
  IF frame->>'frame_kind' NOT IN ('full_state','partial_state') OR jsonb_typeof(frame->'state') IS DISTINCT FROM 'object' THEN
   frame:=frame->'last_decoded';
  END IF;
  IF frame->>'frame_kind' IN ('full_state','partial_state')
   AND frame->>'protocol' ~ '^[A-Z][A-Z0-9_]{1,48}$' AND frame->>'protocol'<>'UNKNOWN'
   AND (frame->>'raw_count' ~ '^[1-9][0-9]*$' OR frame->>'raw_data' ~ '^[0-9]+(,[0-9]+)+$') THEN
   remote_snapshot:=jsonb_build_object('observed_remote_state',frame->'state',
    'observed_remote_at',frame->>'received_at','observed_remote_field_at',frame->'field_at');
   remote_temp:=ecotrack_private.rule_ir_setpoint(remote_snapshot,NEW.last_seen);
   remote_at:=ecotrack_private.analytics_state_time(coalesce(frame->'field_at'->>'temp',frame->>'received_at'));
  END IF;
 END IF;

 -- Only the hardware's successful, matching IR receipt counts for an app-sent setpoint.
 IF coalesce(nullif(a.controller_node_id,''),a.node_id)=n.id AND NEW.capabilities->>'ir_transmitter'='true' THEN
  SELECT c.acknowledged_at,
   CASE WHEN jsonb_typeof(c.result->'state'->'temp')='number' THEN (c.result->'state'->>'temp')::numeric END
  INTO tx_at,tx_temp
  FROM public.ecotrack_device_commands c WHERE c.node_id=n.id AND c.kind='ac_intent' AND c.status='completed'
    AND c.acknowledged_at<=NEW.last_seen AND c.payload->>'aircon_id'=a.id AND c.result->>'aircon_id'=a.id
    AND c.result->>'command_id'=c.id::text AND c.result->'success'='true'::jsonb
    AND c.result->>'delivery_status'='transmitted' AND jsonb_typeof(c.result->'state'->'temp')='number'
  ORDER BY c.acknowledged_at DESC LIMIT 1;
 END IF;
 IF tx_temp BETWEEN 10 AND 40 AND (remote_temp IS NULL OR tx_at>=remote_at) THEN
  remote_snapshot:=jsonb_build_object('observed_remote_state',jsonb_build_object('temp',tx_temp),'observed_remote_at',tx_at);
 ELSIF remote_temp IS NULL THEN
  remote_snapshot:=NULL;
 END IF;

 sample.node_id:=n.id;
 sample.observed_at:=NEW.last_seen;
 sample.interval_seconds:=10;
 sample.boot_id:='ir-heartbeat';
 sample.control_snapshot:=remote_snapshot;
 PERFORM ecotrack_private.evaluate_device_rule_sample(sample,true);
 RETURN NEW;
EXCEPTION WHEN OTHERS THEN
 -- A rule failure must not interrupt controller connectivity or command delivery.
 RAISE LOG 'EcoTrack live IR rule evaluation failed (%): %',SQLSTATE,SQLERRM;
 RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION ecotrack_private.evaluate_live_ir_rules() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER ecotrack_live_ir_rules AFTER INSERT OR UPDATE OF last_seen
ON public.ecotrack_device_state FOR EACH ROW EXECUTE FUNCTION ecotrack_private.evaluate_live_ir_rules();

NOTIFY pgrst,'reload schema';
COMMIT;
