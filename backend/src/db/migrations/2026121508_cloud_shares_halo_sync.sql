CREATE TABLE resource_cloud_shares (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('quark', 'baidu')),
    account_label text NOT NULL,
    folder text NOT NULL CHECK (folder LIKE '/%'),
    task_id text NOT NULL,
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'creating', 'ready', 'unverified', 'failed', 'unknown', 'removed')),
    share_id text,
    share_url text CHECK (share_url IS NULL OR share_url ~ '^https://pan\.(baidu\.com|quark\.cn)/s/[A-Za-z0-9_-]+$'),
    extraction_code text CHECK (extraction_code IS NULL OR extraction_code ~ '^[A-Za-z0-9]{1,16}$'),
    share_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_expires_at timestamptz,
    last_error_code text,
    last_error text,
    verified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (candidate_id, provider),
    CHECK ((state = 'creating') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
    CHECK (state <> 'ready' OR (share_url IS NOT NULL AND verified_at IS NOT NULL)),
    CHECK (share_url IS NULL OR (provider = 'baidu') = (share_url LIKE 'https://pan.baidu.com/s/%'))
);

CREATE INDEX resource_cloud_shares_claim_idx
    ON resource_cloud_shares (available_at, created_at)
    WHERE state IN ('pending', 'unverified');

ALTER TABLE resource_halo_publish_outbox ALTER COLUMN asset_set_id DROP NOT NULL;
