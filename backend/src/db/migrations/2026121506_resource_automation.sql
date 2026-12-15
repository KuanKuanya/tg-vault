CREATE TABLE resource_automation_requests (
    request_id uuid PRIMARY KEY,
    actor text NOT NULL CHECK (btrim(actor) <> ''),
    idempotency_key uuid NOT NULL,
    method text NOT NULL CHECK (method IN ('POST')),
    path text NOT NULL CHECK (btrim(path) <> ''),
    request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
    response_status integer CHECK (response_status BETWEEN 200 AND 299),
    response_body jsonb CHECK (response_body IS NULL OR jsonb_typeof(response_body) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (actor, idempotency_key),
    CHECK ((response_status IS NULL) = (response_body IS NULL))
);

CREATE TABLE resource_source_policy_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE RESTRICT,
    revision integer NOT NULL CHECK (revision > 0),
    scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
    actions jsonb NOT NULL CHECK (jsonb_typeof(actions) = 'object'),
    rights_evidence jsonb CHECK (rights_evidence IS NULL OR jsonb_typeof(rights_evidence) = 'object'),
    created_by text NOT NULL CHECK (btrim(created_by) <> ''),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
    request_id uuid NOT NULL REFERENCES resource_automation_requests(request_id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_id, revision),
    UNIQUE (source_id, id)
);

CREATE TABLE resource_automation_gate_events (
    scope_key text NOT NULL CHECK (
        scope_key IN ('global', 'site:default') OR scope_key ~ '^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ),
    gate_version integer NOT NULL CHECK (gate_version > 0),
    previous_version integer NOT NULL CHECK (previous_version >= 0 AND previous_version < gate_version),
    mode text NOT NULL CHECK (mode IN ('paused', 'shadow')),
    policy_revision_id uuid,
    after_message_id bigint CHECK (after_message_id IS NULL OR after_message_id >= 0),
    actor text NOT NULL CHECK (btrim(actor) <> ''),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
    request_id uuid NOT NULL REFERENCES resource_automation_requests(request_id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope_key, gate_version),
    FOREIGN KEY (policy_revision_id) REFERENCES resource_source_policy_revisions(id) ON DELETE RESTRICT,
    CHECK ((scope_key LIKE 'source:%') OR (policy_revision_id IS NULL AND after_message_id IS NULL))
);

CREATE TABLE resource_automation_gate_heads (
    scope_key text PRIMARY KEY CHECK (
        scope_key IN ('global', 'site:default') OR scope_key ~ '^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ),
    gate_version integer NOT NULL CHECK (gate_version > 0),
    FOREIGN KEY (scope_key, gate_version) REFERENCES resource_automation_gate_events(scope_key, gate_version) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE resource_candidates
    ADD CONSTRAINT resource_candidates_source_id_id_key UNIQUE (source_id, id);

CREATE TABLE resource_source_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE RESTRICT,
    revision integer NOT NULL CHECK (revision > 0),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE RESTRICT,
    message_id bigint NOT NULL CHECK (message_id > 0),
    part_index integer NOT NULL CHECK (part_index >= 0),
    input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
    parser_version text NOT NULL CHECK (btrim(parser_version) <> ''),
    snapshot_version integer NOT NULL CHECK (snapshot_version > 0),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    evaluated_at timestamptz NOT NULL,
    global_gate_version integer NOT NULL CHECK (global_gate_version >= 0),
    site_gate_version integer NOT NULL CHECK (site_gate_version >= 0),
    source_gate_version integer NOT NULL CHECK (source_gate_version >= 0),
    policy_revision_id uuid,
    evaluator_version text NOT NULL CHECK (btrim(evaluator_version) <> ''),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (candidate_id, revision),
    UNIQUE (candidate_id, source_id, id),
    UNIQUE (candidate_id, id),
    FOREIGN KEY (source_id, candidate_id) REFERENCES resource_candidates(source_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (source_id, policy_revision_id) REFERENCES resource_source_policy_revisions(source_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE resource_shadow_replay_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL UNIQUE REFERENCES resource_automation_requests(request_id) ON DELETE RESTRICT,
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE RESTRICT,
    actor text NOT NULL CHECK (btrim(actor) <> ''),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
    source_revision_ids uuid[] NOT NULL CHECK (cardinality(source_revision_ids) BETWEEN 1 AND 50),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE resource_shadow_assessments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE RESTRICT,
    source_revision_id uuid NOT NULL,
    input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
    policy_revision_id uuid,
    evaluator_version text NOT NULL CHECK (btrim(evaluator_version) <> ''),
    action_results jsonb NOT NULL CHECK (jsonb_typeof(action_results) = 'object'),
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array'),
    summary text NOT NULL CHECK (summary IN ('blocked', 'needs_review', 'eligible_for_next_gate')),
    replay_batch_id uuid REFERENCES resource_shadow_replay_batches(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (candidate_id, id),
    FOREIGN KEY (candidate_id, source_revision_id) REFERENCES resource_source_revisions(candidate_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (policy_revision_id) REFERENCES resource_source_policy_revisions(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX resource_shadow_assessments_original_idx
    ON resource_shadow_assessments (source_revision_id) WHERE replay_batch_id IS NULL;
CREATE UNIQUE INDEX resource_shadow_assessments_replay_idx
    ON resource_shadow_assessments (replay_batch_id, source_revision_id) WHERE replay_batch_id IS NOT NULL;
CREATE INDEX resource_source_revisions_candidate_idx
    ON resource_source_revisions (candidate_id, revision DESC);
CREATE INDEX resource_shadow_assessments_candidate_idx
    ON resource_shadow_assessments (candidate_id, created_at DESC);
CREATE INDEX resource_shadow_assessments_policy_idx
    ON resource_shadow_assessments (policy_revision_id, created_at DESC);

CREATE TABLE resource_review_cases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    case_key text NOT NULL CHECK (case_key ~ '^sha256:[0-9a-f]{64}$'),
    cycle integer NOT NULL CHECK (cycle > 0),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE RESTRICT,
    policy_revision_id uuid REFERENCES resource_source_policy_revisions(id) ON DELETE RESTRICT,
    reason_code text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    action text NOT NULL CHECK (action ~ '^[a-zA-Z][a-zA-Z0-9]{0,63}$'),
    scope_kind text NOT NULL CHECK (scope_kind IN ('source', 'candidate')),
    scope_id uuid NOT NULL,
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'snoozed', 'resolved', 'dismissed')),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    until timestamptz,
    reopened_from_id uuid REFERENCES resource_review_cases(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (case_key, cycle),
    UNIQUE (id, case_key),
    CHECK ((state = 'snoozed') = (until IS NOT NULL)),
    CHECK ((cycle = 1) = (reopened_from_id IS NULL))
);

CREATE UNIQUE INDEX resource_review_cases_active_key_idx
    ON resource_review_cases (case_key) WHERE state IN ('open', 'snoozed');
CREATE INDEX resource_review_cases_source_state_idx
    ON resource_review_cases (source_id, state, last_seen_at DESC);

CREATE TABLE resource_review_case_members (
    case_id uuid NOT NULL,
    case_key text NOT NULL,
    assessment_id uuid NOT NULL REFERENCES resource_shadow_assessments(id) ON DELETE RESTRICT,
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (case_id, assessment_id),
    UNIQUE (case_key, assessment_id),
    FOREIGN KEY (case_id, case_key) REFERENCES resource_review_cases(id, case_key) ON DELETE RESTRICT,
    FOREIGN KEY (candidate_id, assessment_id) REFERENCES resource_shadow_assessments(candidate_id, id) ON DELETE RESTRICT
);

CREATE INDEX resource_review_case_members_candidate_idx
    ON resource_review_case_members (candidate_id, created_at DESC);

CREATE TABLE resource_review_case_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id uuid NOT NULL REFERENCES resource_review_cases(id) ON DELETE RESTRICT,
    from_state text CHECK (from_state IN ('open', 'snoozed', 'resolved', 'dismissed')),
    to_state text NOT NULL CHECK (to_state IN ('open', 'snoozed', 'resolved', 'dismissed')),
    version integer NOT NULL CHECK (version > 0),
    actor text NOT NULL CHECK (btrim(actor) <> ''),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
    until timestamptz,
    request_id uuid NOT NULL REFERENCES resource_automation_requests(request_id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((to_state = 'snoozed') = (until IS NOT NULL))
);
CREATE UNIQUE INDEX resource_review_case_events_version_idx ON resource_review_case_events (case_id, version);

CREATE FUNCTION prevent_resource_automation_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'resource_automation_requests' AND TG_OP = 'UPDATE'
        AND to_jsonb(OLD)->>'response_status' IS NULL AND to_jsonb(OLD)->>'response_body' IS NULL
        AND to_jsonb(NEW)->>'response_status' IS NOT NULL AND to_jsonb(NEW)->>'response_body' IS NOT NULL
        AND (to_jsonb(OLD) - 'response_status' - 'response_body') = (to_jsonb(NEW) - 'response_status' - 'response_body') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'resource automation history is append-only';
END;
$$;

CREATE TRIGGER resource_automation_requests_append_only
    BEFORE UPDATE OR DELETE ON resource_automation_requests FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_source_policy_revisions_append_only
    BEFORE UPDATE OR DELETE ON resource_source_policy_revisions FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_automation_gate_events_append_only
    BEFORE UPDATE OR DELETE ON resource_automation_gate_events FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_source_revisions_append_only
    BEFORE UPDATE OR DELETE ON resource_source_revisions FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_shadow_replay_batches_append_only
    BEFORE UPDATE OR DELETE ON resource_shadow_replay_batches FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_shadow_assessments_append_only
    BEFORE UPDATE OR DELETE ON resource_shadow_assessments FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
CREATE TRIGGER resource_review_case_events_append_only
    BEFORE UPDATE OR DELETE ON resource_review_case_events FOR EACH ROW EXECUTE FUNCTION prevent_resource_automation_history_mutation();
