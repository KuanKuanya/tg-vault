CREATE TABLE resource_halo_publish_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL,
    candidate_version text NOT NULL CHECK (candidate_version ~ '^sha256:[0-9a-f]{64}$'),
    asset_set_id uuid NOT NULL,
    asset_set_version integer NOT NULL CHECK (asset_set_version > 0),
    source_revision text NOT NULL CHECK (source_revision ~ '^sha256:[0-9a-f]{64}$'),
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '[^[:space:]]'),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processing', 'succeeded', 'failed', 'dead', 'superseded')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_expires_at timestamptz,
    result jsonb,
    last_error_code text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK ((state = 'processing') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
    CHECK ((state = 'succeeded') = (finished_at IS NOT NULL))
);

CREATE INDEX resource_halo_publish_outbox_claim_idx
    ON resource_halo_publish_outbox (available_at, created_at)
    WHERE state IN ('pending', 'failed', 'processing');
CREATE INDEX resource_halo_publish_outbox_candidate_idx
    ON resource_halo_publish_outbox (candidate_id, created_at DESC);

CREATE FUNCTION protect_resource_halo_publish_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
       OR NEW.candidate_version IS DISTINCT FROM OLD.candidate_version
       OR NEW.asset_set_id IS DISTINCT FROM OLD.asset_set_id
       OR NEW.asset_set_version IS DISTINCT FROM OLD.asset_set_version
       OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.payload IS DISTINCT FROM OLD.payload THEN
        RAISE EXCEPTION 'Halo publish outbox snapshots are immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER resource_halo_publish_snapshot_immutable_trg
    BEFORE UPDATE ON resource_halo_publish_outbox
    FOR EACH ROW EXECUTE FUNCTION protect_resource_halo_publish_snapshot();
