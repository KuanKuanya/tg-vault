CREATE TABLE resource_manual_shares (
    asset_set_id uuid PRIMARY KEY,
    candidate_id uuid NOT NULL,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    shares jsonb NOT NULL,
    verified_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
    FOREIGN KEY (candidate_id, asset_set_id) REFERENCES resource_asset_sets(candidate_id, id),
    CHECK (jsonb_typeof(shares) = 'array' AND jsonb_array_length(shares) BETWEEN 1 AND 2),
    CHECK (expires_at > verified_at)
);
