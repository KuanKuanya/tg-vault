ALTER TABLE resource_processing_jobs
    ADD COLUMN scan_version_token text,
    ADD COLUMN scan_result_snapshot jsonb;

ALTER TABLE resource_processing_jobs
    ADD CONSTRAINT resource_processing_jobs_scan_version_token_check
        CHECK (scan_version_token IS NULL OR scan_version_token ~ '^sha256:[0-9a-f]{64}$'),
    ADD CONSTRAINT resource_processing_jobs_scan_result_snapshot_check
        CHECK (scan_result_snapshot IS NULL OR jsonb_typeof(scan_result_snapshot) = 'object'),
    ADD CONSTRAINT resource_processing_jobs_scan_snapshot_pair_check
        CHECK ((scan_version_token IS NULL) = (scan_result_snapshot IS NULL));

CREATE INDEX resource_processing_jobs_scan_version_idx
    ON resource_processing_jobs (scan_version_token)
    WHERE scan_version_token IS NOT NULL;
