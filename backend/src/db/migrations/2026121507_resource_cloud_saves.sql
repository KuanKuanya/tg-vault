CREATE TABLE resource_cloud_save_rules (
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('quark', 'baidu')),
    account_label text NOT NULL,
    folder text NOT NULL,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_id, provider)
);

CREATE INDEX resource_cloud_save_candidate_idx ON transfer_tasks ((payload->>'candidateId'), created_at DESC)
    WHERE source_type = 'resource_cloud_save';
