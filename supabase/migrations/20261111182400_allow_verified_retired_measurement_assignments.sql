-- A single authenticated FIFO batch can span several retired assignments.
DO $recovery$
BEGIN
  IF to_regclass('ecotrack_private.measurement_assignment_recovery') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid='ecotrack_private.measurement_assignment_recovery'::regclass
         AND conname='measurement_assignment_recovery_pkey'
         AND pg_get_constraintdef(oid)='PRIMARY KEY (device_id)'
     ) THEN
    ALTER TABLE ecotrack_private.measurement_assignment_recovery
      DROP CONSTRAINT measurement_assignment_recovery_pkey,
      ADD PRIMARY KEY (device_id, previous_node_id);
  END IF;
END $recovery$;

