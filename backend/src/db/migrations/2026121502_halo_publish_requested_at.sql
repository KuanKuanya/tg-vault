ALTER TABLE resource_halo_publish_outbox ADD COLUMN requested_at timestamptz;
ALTER TABLE resource_halo_publish_outbox ALTER COLUMN requested_at SET DEFAULT clock_timestamp();
