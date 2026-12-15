ALTER TABLE resource_candidates ADD COLUMN ingest_fingerprint text
    CHECK (ingest_fingerprint ~ '^sha256:[0-9a-f]{64}$');
