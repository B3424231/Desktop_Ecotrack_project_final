-- One-off repair, not a public RPC. $1 is an operator-verified JSON array of
-- {device_id, previous_node_id} pairs read from the physical controller.
-- Resolve the current registration from authenticated device credentials.
-- Approve retired registrations only; preserve the existing archive/ACK path.
WITH verified AS (
  SELECT DISTINCT device_id, previous_node_id
  FROM jsonb_to_recordset($1::jsonb)
    AS attested(device_id text, previous_node_id text)
), eligible AS (
  SELECT v.device_id, v.previous_node_id, d.node_id AS current_node_id
  FROM verified v
  JOIN ecotrack_private.device_credentials d ON d.device_id=v.device_id
  JOIN public.nodes n ON n.id=d.node_id
  WHERE n.admin_verified_at IS NOT NULL AND n.deployment_saved_at IS NOT NULL
    AND v.previous_node_id IS NOT NULL AND v.previous_node_id<>d.node_id
    AND NOT EXISTS (SELECT 1 FROM public.nodes old WHERE old.id=v.previous_node_id)
)
INSERT INTO ecotrack_private.measurement_assignment_recovery
  (device_id,previous_node_id,current_node_id,expires_at)
SELECT device_id,previous_node_id,current_node_id,now()+interval '24 hours'
FROM eligible
WHERE (SELECT count(*) FROM eligible)=(SELECT count(*) FROM verified)
ON CONFLICT (device_id,previous_node_id) DO UPDATE
  SET current_node_id=EXCLUDED.current_node_id,expires_at=EXCLUDED.expires_at
RETURNING device_id,previous_node_id,current_node_id,expires_at;

