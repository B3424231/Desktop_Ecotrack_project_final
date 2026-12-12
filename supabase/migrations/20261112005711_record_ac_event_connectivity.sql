-- Freeze network metadata from the authenticated report that staged each IR event.
-- Old captures keep their original times; network time is recorded separately.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION ecotrack_private.stage_ac_ir_from_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
BEGIN
 IF TG_OP <> 'UPDATE' OR NEW.latest_ir IS DISTINCT FROM OLD.latest_ir THEN
  PERFORM ecotrack_private.stage_ac_ir_receive(NEW,NEW.latest_ir,
   nullif(ecotrack_private.analytics_state_time(NEW.latest_ir->>'received_at'),'1970-01-01'::timestamptz));
 END IF;
 -- Exchange stages command ACKs before updating the heartbeat. now() is stable
 -- within that transaction, so this matches only events from this exact report.
 -- Unchanged latest_ir must still carry the network context for a new TX ACK.
 IF NEW.last_seen = pg_catalog.transaction_timestamp() THEN
  UPDATE public.ecotrack_ac_device_events e
  SET detail = e.detail || pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
   'rssi_dbm',CASE WHEN NEW.rssi BETWEEN -127 AND 0 THEN NEW.rssi END,
   'connection_status','online','connection_observed_at',NEW.last_seen))
  WHERE e.node_id=NEW.node_id AND e.device_id=NEW.device_id
   AND e.enqueued_at=NEW.last_seen
   AND (e.event_type='IR_RX' OR e.observed_at=NEW.last_seen);
 END IF;
 RETURN NEW;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'EcoTrack IR reception handoff failed (%): %',SQLSTATE,SQLERRM;
 RETURN NEW;
END $function$;

REVOKE ALL ON FUNCTION ecotrack_private.stage_ac_ir_from_state() FROM PUBLIC,anon,authenticated;
COMMIT;
