CREATE TABLE resource_distribution_files (
    target_id uuid NOT NULL REFERENCES resource_distribution_targets(id) ON DELETE CASCADE,
    asset_id uuid NOT NULL REFERENCES resource_assets(id),
    transfer_operation_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    provider_item_id text CHECK (provider_item_id ~ '[^[:space:]]'),
    verified_at timestamptz,
    PRIMARY KEY (target_id, asset_id),
    UNIQUE (target_id, provider_item_id),
    CHECK (verified_at IS NULL OR provider_item_id IS NOT NULL)
);
