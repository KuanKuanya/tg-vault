ALTER TABLE resource_distribution_targets ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX resource_distribution_due_idx ON resource_distribution_targets (next_attempt_at, updated_at)
    WHERE state NOT IN ('READY', 'BROKEN', 'FAILED_FINAL');

ALTER TABLE resource_share_links ADD COLUMN check_token uuid,
    ADD COLUMN check_expires_at timestamptz,
    ADD CONSTRAINT share_check_lease CHECK ((check_token IS NULL) = (check_expires_at IS NULL));

CREATE TABLE resource_distribution_schedule (
    account_id uuid PRIMARY KEY REFERENCES storage_accounts(id) ON DELETE CASCADE,
    lease_token uuid,
    lease_expires_at timestamptz,
    available_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
);
