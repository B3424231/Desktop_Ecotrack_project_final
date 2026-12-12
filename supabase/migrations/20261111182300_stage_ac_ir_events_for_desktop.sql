-- Temporary, service-role-only handoff of actual IR results to desktop SQLite.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.ecotrack_ac_device_events (
 id text PRIMARY KEY,
 node_id text NOT NULL,
 device_id text NOT NULL,
 aircon_id text,
 observed_at timestamptz NOT NULL,
 event_type text NOT NULL CHECK (event_type IN ('IR_TX','IR_RX')),
 detail jsonb NOT NULL CHECK (jsonb_typeof(detail)='object'),
 enqueued_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ecotrack_ac_device_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ecotrack_ac_device_events FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,DELETE ON public.ecotrack_ac_device_events TO service_role;
CREATE INDEX ecotrack_ac_events_delivery ON public.ecotrack_ac_device_events(observed_at,id);
CREATE INDEX ecotrack_ac_events_expiry ON public.ecotrack_ac_device_events(enqueued_at);

CREATE FUNCTION ecotrack_private.stage_ac_ir_receive(h public.ecotrack_device_state, frame jsonb, received timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $function$
DECLARE n public.nodes; a public.aircons; observed timestamptz; captured timestamptz;
 protocol text; identity text; decoded boolean; code text;
BEGIN
 IF received IS NULL OR jsonb_typeof(frame) IS DISTINCT FROM 'object' THEN RETURN; END IF;
 protocol:=coalesce(nullif(frame->>'protocol',''),nullif(frame->>'raw_type',''),'UNKNOWN');
 IF protocol !~ '^[A-Z][A-Z0-9_]{1,48}$' THEN protocol:='UNKNOWN'; END IF;
 IF coalesce(frame->>'raw_count','') !~ '^[1-9][0-9]{0,3}$'
    AND coalesce(frame->>'raw_data','') !~ '^[0-9]+(,[0-9]+)+$' THEN RETURN; END IF;
 IF coalesce(frame->>'captured_at_epoch_ms','') ~ '^[0-9]{13}$' THEN
  captured:=to_timestamp((frame->>'captured_at_epoch_ms')::numeric/1000);
 END IF;
 observed:=CASE WHEN captured BETWEEN '2000-01-01'::timestamptz AND received+interval '5 seconds' THEN captured ELSE received END;
 identity:='rx-'||md5(jsonb_build_array(h.node_id,h.device_id,frame->>'boot_count',frame->>'sequence',
  CASE WHEN frame->>'boot_count' IS NOT NULL AND frame->>'sequence' IS NOT NULL
   THEN coalesce(frame->>'captured_at_epoch_ms',frame->>'captured_at_ms','')
   ELSE observed::text END,
  protocol,frame->>'hex')::text);

 SELECT * INTO n FROM public.nodes WHERE id=h.node_id;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO a FROM public.aircons ac WHERE ac.id=n.monitor_aircon_id;
 IF NOT FOUND THEN
  SELECT * INTO a FROM public.aircons ac
   WHERE coalesce(nullif(ac.controller_node_id,''),ac.node_id)=n.id
   AND NOT EXISTS(SELECT 1 FROM public.aircons other WHERE other.id<>ac.id
     AND coalesce(nullif(other.controller_node_id,''),other.node_id)=n.id);
 END IF;
 decoded:=protocol<>'UNKNOWN' AND coalesce(frame->>'frame_kind' IN ('full_state','partial_state'),false)
  AND jsonb_typeof(frame->'state')='object';
 code:=coalesce(nullif(frame->>'hex',''),nullif(frame->>'raw_data',''));
 INSERT INTO public.ecotrack_ac_device_events(id,node_id,device_id,aircon_id,observed_at,event_type,detail)
 VALUES(identity,n.id,h.device_id,a.id,observed,'IR_RX',jsonb_strip_nulls(jsonb_build_object(
  'state',CASE WHEN decoded THEN frame->'state' END,'protocol',protocol,'code',left(code,12000),
  'status',CASE WHEN decoded THEN 'decoded' ELSE 'undecoded' END,'source','IR Receiver',
  'device_name',n.name,'room_id',n.room_id,'aircon_type',coalesce(a.aircon_type,n.aircon_type),
  'field_at',CASE WHEN decoded THEN frame->'field_at' END)))
 ON CONFLICT (id) DO NOTHING;
END $function$;

CREATE FUNCTION ecotrack_private.stage_ac_ir_command(c public.ecotrack_device_commands)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $function$
DECLARE h public.ecotrack_device_state; n public.nodes; a public.aircons;
 observed timestamptz; transmitted boolean; status text;
BEGIN
 IF c.kind NOT IN ('ac_intent','learn_ir') OR c.status NOT IN ('completed','failed','expired','superseded') THEN RETURN; END IF;
 SELECT * INTO h FROM public.ecotrack_device_state WHERE node_id=c.node_id;
 IF NOT FOUND THEN RETURN; END IF;
 observed:=coalesce(c.acknowledged_at,c.finished_at);
 IF observed IS NULL THEN RETURN; END IF;
 IF c.kind='learn_ir' THEN
  IF c.status='completed' AND c.result->'success'='true'::jsonb THEN
   PERFORM ecotrack_private.stage_ac_ir_receive(h,c.result,observed);
  END IF;
  RETURN;
 END IF;

 SELECT * INTO n FROM public.nodes WHERE id=h.node_id;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO a FROM public.aircons ac WHERE ac.id=c.payload->>'aircon_id'
  AND coalesce(nullif(ac.controller_node_id,''),ac.node_id)=n.id;
 IF NOT FOUND THEN RETURN; END IF;
 transmitted:=c.status='completed' AND c.result->'success'='true'::jsonb
  AND c.result->>'delivery_status'='transmitted' AND c.result->>'command_id'=c.id::text
  AND c.result->>'aircon_id'=a.id;
 status:=CASE WHEN transmitted THEN 'transmitted' WHEN c.status='completed' THEN 'unconfirmed' ELSE c.status END;

 INSERT INTO public.ecotrack_ac_device_events(id,node_id,device_id,aircon_id,observed_at,event_type,detail)
 VALUES('tx-'||c.id::text,n.id,h.device_id,a.id,observed,'IR_TX',jsonb_strip_nulls(jsonb_build_object(
  'state',CASE WHEN transmitted AND jsonb_typeof(c.result->'state')='object' THEN c.result->'state' ELSE c.payload->'state' END,
  'protocol',coalesce(c.result->>'protocol',c.payload->>'protocol'),
  'code',left(coalesce(c.result->>'hex',c.result->>'raw_data'),12000),'status',status,
  'error',left(coalesce(c.result->>'error',c.result->>'message'),500),
  'source',CASE WHEN transmitted THEN 'IR Transmitter' ELSE 'Command delivery' END,
  'command_id',c.id,'device_name',n.name,'room_id',n.room_id,'aircon_type',coalesce(a.aircon_type,n.aircon_type))))
 ON CONFLICT (id) DO NOTHING;
END $function$;

CREATE FUNCTION ecotrack_private.stage_ac_ir_from_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
BEGIN
 IF TG_OP='UPDATE' AND NEW.latest_ir IS NOT DISTINCT FROM OLD.latest_ir THEN RETURN NEW; END IF;
 PERFORM ecotrack_private.stage_ac_ir_receive(NEW,NEW.latest_ir,
  nullif(ecotrack_private.analytics_state_time(NEW.latest_ir->>'received_at'),'1970-01-01'::timestamptz));
 RETURN NEW;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'EcoTrack IR reception handoff failed (%): %',SQLSTATE,SQLERRM;
 RETURN NEW;
END $function$;

CREATE FUNCTION ecotrack_private.stage_ac_ir_from_command()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
BEGIN
 IF TG_OP='UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.result IS NOT DISTINCT FROM OLD.result THEN RETURN NEW; END IF;
 PERFORM ecotrack_private.stage_ac_ir_command(NEW);
 RETURN NEW;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'EcoTrack IR command handoff failed (%): %',SQLSTATE,SQLERRM;
 RETURN NEW;
END $function$;

REVOKE ALL ON FUNCTION ecotrack_private.stage_ac_ir_receive(public.ecotrack_device_state,jsonb,timestamptz),
 ecotrack_private.stage_ac_ir_command(public.ecotrack_device_commands),
 ecotrack_private.stage_ac_ir_from_state(),ecotrack_private.stage_ac_ir_from_command() FROM PUBLIC,anon,authenticated;

CREATE TRIGGER ecotrack_ac_event_rx AFTER INSERT OR UPDATE OF latest_ir
 ON public.ecotrack_device_state FOR EACH ROW EXECUTE FUNCTION ecotrack_private.stage_ac_ir_from_state();
CREATE TRIGGER ecotrack_ac_event_tx AFTER INSERT OR UPDATE OF status,result
 ON public.ecotrack_device_commands FOR EACH ROW EXECUTE FUNCTION ecotrack_private.stage_ac_ir_from_command();

-- Recover recent, genuine records still held by the existing services.
-- Original observation times are retained; no periodic history is synthesized.
DO $backfill$
DECLARE c public.ecotrack_device_commands; h public.ecotrack_device_state; received timestamptz;
BEGIN
 FOR c IN SELECT * FROM public.ecotrack_device_commands
   WHERE kind IN ('ac_intent','learn_ir') AND status IN ('completed','failed','expired','superseded')
     AND coalesce(acknowledged_at,finished_at)>=now()-interval '24 hours'
   ORDER BY coalesce(acknowledged_at,finished_at) DESC LIMIT 500
 LOOP PERFORM ecotrack_private.stage_ac_ir_command(c); END LOOP;
 FOR h IN SELECT * FROM public.ecotrack_device_state WHERE latest_ir IS NOT NULL
 LOOP
  received:=ecotrack_private.analytics_state_time(h.latest_ir->>'received_at');
  IF received>=now()-interval '24 hours' THEN
   PERFORM ecotrack_private.stage_ac_ir_receive(h,h.latest_ir,received);
  END IF;
 END LOOP;
 IF to_regprocedure('cron.schedule(text,text,text)') IS NOT NULL THEN
  PERFORM cron.schedule('ecotrack-ac-event-expiry','17 * * * *',
   'DELETE FROM public.ecotrack_ac_device_events WHERE enqueued_at < now() - interval ''24 hours''');
 END IF;
END $backfill$;

NOTIFY pgrst,'reload schema';
COMMIT;
