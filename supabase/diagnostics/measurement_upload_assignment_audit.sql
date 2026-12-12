-- Read-only audit for the two confirmed physical controllers.
-- Run in the affected Supabase project's SQL Editor if a connected SQL tool
-- is unavailable. This does not approve mappings, change rows, or reveal tokens.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';

SELECT device_id, node_id AS current_node_id
FROM ecotrack_private.device_credentials
WHERE device_id IN ('esp32s3-9cd20604a7ac', 'esp32s3-24c00604a7ac')
ORDER BY device_id;

SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'ecotrack_private'
  AND table_name = 'measurement_assignment_recovery'
ORDER BY ordinal_position;

SELECT to_regclass('ecotrack_private.measurement_assignment_recovery')
  AS existing_recovery_table;

SELECT pg_get_functiondef(
  'public.ecotrack_upload_measurements(text,text,jsonb)'::regprocedure
) AS installed_upload_function;

COMMIT;

