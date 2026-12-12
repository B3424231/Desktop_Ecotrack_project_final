-- Preserve genuine controller measurements independently of requested AC power.
-- Retain the helper name used by the existing triggers.
CREATE OR REPLACE FUNCTION ecotrack_private.monitoring_measurement_aircon(sample public.telemetry)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $function$
 SELECT CASE WHEN count(DISTINCT a.id)=1 THEN min(a.id) END
 FROM public.nodes n
 JOIN public.aircons a ON (
   (n.device_mode IN ('monitoring','both') AND a.id=n.monitor_aircon_id)
   OR (coalesce(n.device_mode,'controller')='controller'
     AND coalesce(nullif(a.controller_node_id,''),a.node_id)=n.id)
 )
 WHERE n.id=sample.node_id
  AND sample.observed_at>='1970-01-01'::timestamptz
  AND sample.observed_at<=now()+interval '5 minutes'
  AND sample.boot_id ~ '^[A-Za-z0-9_-]{1,80}$' AND sample.sequence>=0
  AND sample.interval_seconds BETWEEN 1 AND 86400
  AND (sample.temperature BETWEEN -40 AND 125 OR
   (sample.rotation_rpm BETWEEN 0 AND 1000000 AND sample.rotation_quality='ok') OR
   sample.battery BETWEEN 2.50 AND 4.35 OR sample.rssi BETWEEN -127 AND -1)
  AND (n.device_mode IN ('monitoring','both') OR EXISTS (
   SELECT 1 FROM ecotrack_private.device_credentials d
   WHERE d.node_id=n.id AND d.device_id ~ '^esp32s3-[a-f0-9]{12}$'
    AND left(sample.boot_id,length(d.device_id)+1)=d.device_id||'-'
    AND substring(sample.boot_id from length(d.device_id)+2) ~ '^[0-9]{1,10}$'
    AND sample.id='cloud_'||sample.boot_id||'-'||sample.sequence::text
  ))
$function$;
REVOKE ALL ON FUNCTION ecotrack_private.monitoring_measurement_aircon(public.telemetry)
 FROM PUBLIC,anon,authenticated;

