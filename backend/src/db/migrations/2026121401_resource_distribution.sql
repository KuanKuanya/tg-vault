CREATE TABLE resource_asset_sets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id),
    parent_set_id uuid,
    kind text NOT NULL CHECK (kind IN ('ORIGINAL', 'CLEANED', 'BRANDED')),
    version integer NOT NULL CHECK (version > 0),
    manifest_version integer NOT NULL DEFAULT 1 CHECK (manifest_version > 0),
    content_fingerprint text NOT NULL CHECK (content_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'BUILDING' CHECK (status IN ('BUILDING', 'READY', 'FAILED', 'RETIRED')),
    is_current boolean NOT NULL DEFAULT false CHECK (NOT is_current OR status = 'READY'),
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (candidate_id, version),
    UNIQUE (candidate_id, id),
    UNIQUE (candidate_id, id, kind),
    UNIQUE (id, parent_set_id),
    FOREIGN KEY (candidate_id, parent_set_id) REFERENCES resource_asset_sets(candidate_id, id),
    CHECK ((kind = 'ORIGINAL') = (parent_set_id IS NULL)),
    CHECK (parent_set_id <> id)
);

CREATE UNIQUE INDEX resource_asset_sets_current_idx ON resource_asset_sets (candidate_id) WHERE is_current;

CREATE FUNCTION protect_ready_resource_asset_set() RETURNS trigger
    LANGUAGE plpgsql AS $$
DECLARE
    asset_count bigint;
    incomplete_asset_count bigint;
    parent_status text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status = 'READY' THEN
            RAISE EXCEPTION 'ready resource asset sets are immutable';
        END IF;
        RETURN OLD;
    END IF;
    IF OLD.status = 'READY' AND (
        NEW.status NOT IN ('READY', 'RETIRED')
        OR
        NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
        OR NEW.parent_set_id IS DISTINCT FROM OLD.parent_set_id
        OR NEW.kind IS DISTINCT FROM OLD.kind
        OR NEW.version IS DISTINCT FROM OLD.version
        OR NEW.manifest_version IS DISTINCT FROM OLD.manifest_version
        OR NEW.content_fingerprint IS DISTINCT FROM OLD.content_fingerprint
    ) THEN
        RAISE EXCEPTION 'ready resource asset set content is immutable';
    END IF;
    IF NEW.status = 'READY' AND (TG_OP = 'INSERT' OR OLD.status <> 'READY') THEN
        SELECT count(*), count(*) FILTER (WHERE size_bytes IS NULL OR sha256 IS NULL)
        INTO asset_count, incomplete_asset_count
        FROM resource_assets WHERE asset_set_id = NEW.id;
        IF asset_count = 0 OR incomplete_asset_count <> 0 THEN
            RAISE EXCEPTION 'ready resource asset sets require a complete manifest';
        END IF;
        IF NEW.parent_set_id IS NOT NULL THEN
            SELECT status INTO parent_status FROM resource_asset_sets WHERE id = NEW.parent_set_id;
            IF parent_status IS DISTINCT FROM 'READY' THEN
                RAISE EXCEPTION 'derived resource asset sets require a ready parent';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER resource_asset_sets_immutable_trg
    BEFORE INSERT OR UPDATE OR DELETE ON resource_asset_sets
    FOR EACH ROW EXECUTE FUNCTION protect_ready_resource_asset_set();

CREATE TABLE resource_assets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_set_id uuid NOT NULL REFERENCES resource_asset_sets(id),
    file_id uuid REFERENCES files(id) ON DELETE RESTRICT,
    relative_path text NOT NULL CHECK (relative_path !~ '(^|/)\.{1,2}(/|$)|^/|/$|//|^[A-Za-z]:|[[:cntrl:]]'
        AND strpos(relative_path, E'\\') = 0),
    file_name text NOT NULL CHECK (file_name ~ '[^[:space:]]' AND file_name = substring(relative_path FROM '[^/]+$')),
    mime_type text,
    size_bytes bigint CHECK (size_bytes >= 0),
    sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    role text NOT NULL DEFAULT 'FILE' CHECK (role IN ('FILE', 'COVER', 'AD_INSERT')),
    source_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(source_ref) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (asset_set_id, relative_path),
    UNIQUE (asset_set_id, id)
);

CREATE INDEX resource_assets_file_idx ON resource_assets (file_id) WHERE file_id IS NOT NULL;

CREATE FUNCTION protect_ready_resource_assets() RETURNS trigger
    LANGUAGE plpgsql AS $$
DECLARE
    locked_set uuid;
    set_status text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        locked_set := OLD.asset_set_id;
        SELECT status INTO set_status FROM resource_asset_sets WHERE id = locked_set FOR UPDATE;
        IF set_status = 'READY' THEN
            RAISE EXCEPTION 'members of ready resource asset sets are immutable';
        END IF;
    END IF;
    IF TG_OP <> 'DELETE' AND (TG_OP <> 'UPDATE' OR NEW.asset_set_id IS DISTINCT FROM OLD.asset_set_id) THEN
        locked_set := NEW.asset_set_id;
        SELECT status INTO set_status FROM resource_asset_sets WHERE id = locked_set FOR UPDATE;
        IF set_status = 'READY' THEN
            RAISE EXCEPTION 'members of ready resource asset sets are immutable';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER resource_assets_immutable_trg
    BEFORE INSERT OR UPDATE OR DELETE ON resource_assets
    FOR EACH ROW EXECUTE FUNCTION protect_ready_resource_assets();

CREATE TABLE resource_processing_policies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id),
    clean_enabled boolean NOT NULL DEFAULT false,
    clean_rules jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(clean_rules) = 'object'),
    insert_enabled boolean NOT NULL DEFAULT false,
    insert_rules jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(insert_rules) = 'object'),
    review_required boolean NOT NULL DEFAULT true,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (candidate_id, id)
);

CREATE TABLE resource_processing_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL,
    input_set_id uuid NOT NULL,
    output_set_id uuid,
    policy_id uuid NOT NULL,
    policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(policy_snapshot) = 'object'),
    transfer_task_source_type varchar(30) NOT NULL DEFAULT 'resource_processing'
        CHECK (transfer_task_source_type = 'resource_processing'),
    transfer_task_id varchar(128) NOT NULL UNIQUE CHECK (transfer_task_id ~ '[^[:space:]]'),
    state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED', 'RUNNING', 'SCANNING', 'WAITING_APPROVAL',
        'CLEANING', 'INSERTING', 'VERIFYING', 'READY', 'RETRY_WAITING', 'FAILED', 'PAUSED', 'CANCELLED')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error_code text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, input_set_id),
    UNIQUE (id, output_set_id),
    FOREIGN KEY (candidate_id, policy_id) REFERENCES resource_processing_policies(candidate_id, id),
    FOREIGN KEY (candidate_id, input_set_id) REFERENCES resource_asset_sets(candidate_id, id),
    FOREIGN KEY (output_set_id, input_set_id) REFERENCES resource_asset_sets(id, parent_set_id),
    FOREIGN KEY (transfer_task_source_type, transfer_task_id) REFERENCES transfer_tasks(source_type, id),
    CHECK (state <> 'READY' OR output_set_id IS NOT NULL)
);

CREATE INDEX resource_processing_jobs_state_idx ON resource_processing_jobs (state, updated_at);

CREATE TABLE resource_processing_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    input_set_id uuid NOT NULL,
    input_asset_id uuid NOT NULL,
    output_set_id uuid,
    output_asset_id uuid,
    scan_version integer NOT NULL DEFAULT 1 CHECK (scan_version > 0),
    action text NOT NULL CHECK (action IN ('KEEP', 'REMOVE', 'INSERT', 'REENCODE', 'SKIP', 'REVIEW', 'QUARANTINE', 'DELETE')),
    reason_code text,
    rule_id text,
    before_sha256 text CHECK (before_sha256 ~ '^[0-9a-f]{64}$'),
    after_sha256 text CHECK (after_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'RUNNING',
        'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (job_id, input_set_id) REFERENCES resource_processing_jobs(id, input_set_id) ON DELETE CASCADE,
    FOREIGN KEY (job_id, output_set_id) REFERENCES resource_processing_jobs(id, output_set_id) ON DELETE CASCADE,
    FOREIGN KEY (input_set_id, input_asset_id) REFERENCES resource_assets(asset_set_id, id),
    FOREIGN KEY (output_set_id, output_asset_id) REFERENCES resource_assets(asset_set_id, id) MATCH FULL
);

CREATE INDEX resource_processing_items_scan_idx ON resource_processing_items (job_id, scan_version, status);

CREATE TABLE resource_distribution_plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL,
    asset_set_id uuid NOT NULL,
    asset_kind text NOT NULL DEFAULT 'ORIGINAL',
    source_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(source_ref) = 'object'),
    publish_policy text NOT NULL DEFAULT 'ANY_READY' CHECK (publish_policy IN ('ANY_READY', 'ALL_READY')),
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '[^[:space:]]'),
    state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('DRAFT', 'QUEUED', 'RUNNING', 'PARTIAL_READY',
        'READY_FOR_REVIEW', 'PUBLISHED', 'FAILED', 'PAUSED', 'CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, asset_kind),
    FOREIGN KEY (candidate_id, asset_set_id, asset_kind) REFERENCES resource_asset_sets(candidate_id, id, kind)
);

CREATE INDEX resource_distribution_plans_candidate_idx ON resource_distribution_plans (candidate_id, created_at DESC);
CREATE INDEX resource_distribution_plans_state_idx ON resource_distribution_plans (state, updated_at);

CREATE TABLE resource_distribution_targets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id uuid NOT NULL,
    asset_kind text NOT NULL DEFAULT 'ORIGINAL',
    provider text NOT NULL CHECK (provider IN ('baidu', 'quark')),
    storage_account_id uuid NOT NULL REFERENCES storage_accounts(id),
    target_folder text NOT NULL CHECK (target_folder ~ '[^[:space:]]'),
    transfer_mode text NOT NULL CHECK (transfer_mode IN ('REMOTE_COPY', 'STAGED_TRANSFER')),
    transfer_task_source_type varchar(30) NOT NULL DEFAULT 'resource_distribution'
        CHECK (transfer_task_source_type = 'resource_distribution'),
    transfer_task_id varchar(128) NOT NULL UNIQUE CHECK (transfer_task_id ~ '[^[:space:]]'),
    transfer_operation_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    share_operation_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    state text NOT NULL DEFAULT 'WAITING' CHECK (state IN ('WAITING', 'TRANSFERRING', 'TRANSFERRED', 'VERIFYING',
        'CREATING_SHARE', 'READY', 'BROKEN', 'FAILED_RETRYABLE', 'FAILED_FINAL', 'UNKNOWN_REQUIRES_RECONCILIATION')),
    stage text CHECK (stage IN ('TRANSFERRING', 'TRANSFERRED', 'VERIFYING', 'CREATING_SHARE')),
    provider_task_id text CHECK (provider_task_id ~ '[^[:space:]]'),
    provider_item_id text CHECK (provider_item_id ~ '[^[:space:]]'),
    provider_parent_id text,
    provider_revision text,
    file_count integer CHECK (file_count >= 0),
    total_size_bytes bigint CHECK (total_size_bytes >= 0),
    content_fingerprint text CHECK (content_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
    verified_at timestamptz,
    last_error_code text,
    last_error text,
    retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (plan_id, provider, storage_account_id, target_folder),
    UNIQUE (id, provider),
    FOREIGN KEY (plan_id, asset_kind) REFERENCES resource_distribution_plans(id, asset_kind) ON DELETE CASCADE,
    FOREIGN KEY (transfer_task_source_type, transfer_task_id) REFERENCES transfer_tasks(source_type, id),
    CHECK (transfer_mode <> 'REMOTE_COPY' OR asset_kind = 'ORIGINAL'),
    CHECK (transfer_operation_id <> share_operation_id),
    CHECK (state NOT IN ('FAILED_RETRYABLE', 'FAILED_FINAL', 'UNKNOWN_REQUIRES_RECONCILIATION') OR stage IS NOT NULL),
    CHECK (state NOT IN ('TRANSFERRED', 'VERIFYING', 'CREATING_SHARE', 'READY', 'BROKEN') OR provider_item_id IS NOT NULL),
    CHECK (state NOT IN ('CREATING_SHARE', 'READY', 'BROKEN') OR verified_at IS NOT NULL)
);

CREATE INDEX resource_distribution_targets_state_idx ON resource_distribution_targets (state, updated_at);
CREATE INDEX resource_distribution_targets_account_idx ON resource_distribution_targets (storage_account_id, state, updated_at);

CREATE TABLE resource_share_links (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    target_id uuid NOT NULL,
    provider text NOT NULL,
    share_id text NOT NULL CHECK (share_id ~ '[^[:space:]]'),
    share_url text NOT NULL CHECK (share_url ~ '[^[:space:]]'),
    extraction_code text,
    share_revision text CHECK (share_revision ~ '[^[:space:]]'),
    state text NOT NULL DEFAULT 'CHECKING' CHECK (state IN ('CHECKING', 'READY', 'BROKEN', 'EXPIRED', 'REVOKED', 'CHECK_FAILED')),
    last_checked_at timestamptz,
    last_check_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    UNIQUE NULLS NOT DISTINCT (provider, share_id, share_revision),
    FOREIGN KEY (target_id, provider) REFERENCES resource_distribution_targets(id, provider) ON DELETE CASCADE,
    CHECK (state <> 'READY' OR last_checked_at IS NOT NULL),
    CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL))
);

CREATE INDEX resource_share_links_target_idx ON resource_share_links (target_id, created_at DESC);
CREATE INDEX resource_share_links_health_idx ON resource_share_links (state, last_checked_at);
