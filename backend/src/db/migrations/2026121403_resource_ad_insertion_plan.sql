CREATE TABLE resource_ad_insertion_plans (
    id uuid PRIMARY KEY,
    candidate_id uuid NOT NULL,
    input_set_id uuid NOT NULL,
    ad_asset_set_id uuid NOT NULL,
    job_id uuid NOT NULL UNIQUE,
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '[^[:space:]]'),
    plan_version_token text NOT NULL CHECK (plan_version_token ~ '^sha256:[0-9a-f]{64}$'),
    policy_snapshot jsonb NOT NULL CHECK (jsonb_typeof(policy_snapshot) = 'object'),
    result_snapshot jsonb NOT NULL CHECK (jsonb_typeof(result_snapshot) = 'object'),
    state text NOT NULL DEFAULT 'WAITING_APPROVAL' CHECK (state IN ('WAITING_APPROVAL', 'APPROVED', 'STALE', 'CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (candidate_id, input_set_id) REFERENCES resource_asset_sets(candidate_id, id),
    FOREIGN KEY (candidate_id, ad_asset_set_id) REFERENCES resource_asset_sets(candidate_id, id),
    FOREIGN KEY (job_id, input_set_id) REFERENCES resource_processing_jobs(id, input_set_id)
);

CREATE INDEX resource_ad_insertion_plans_state_idx
    ON resource_ad_insertion_plans (state, updated_at);

CREATE TABLE resource_ad_insertion_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id uuid NOT NULL REFERENCES resource_ad_insertion_plans(id) ON DELETE CASCADE,
    source_asset_set_id uuid NOT NULL,
    source_asset_id uuid NOT NULL,
    destination_path text NOT NULL CHECK (destination_path !~ '(^|/)\\.{1,2}(/|$)|^/|/$|//|^[A-Za-z]:|[[:cntrl:]]'
        AND strpos(destination_path, E'\\\\') = 0),
    action text NOT NULL CHECK (action IN ('INSERT', 'SKIP', 'REPLACE')),
    replaced_asset_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (plan_id, destination_path),
    FOREIGN KEY (source_asset_set_id, source_asset_id) REFERENCES resource_assets(asset_set_id, id),
    FOREIGN KEY (replaced_asset_id) REFERENCES resource_assets(id),
    CHECK ((action = 'REPLACE') = (replaced_asset_id IS NOT NULL))
);

CREATE INDEX resource_ad_insertion_items_plan_idx
    ON resource_ad_insertion_items (plan_id, action, destination_path);
