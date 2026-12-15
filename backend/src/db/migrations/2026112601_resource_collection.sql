CREATE TABLE resource_sources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL,
    name text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    config jsonb NOT NULL DEFAULT '{}'::jsonb,
    schedule text,
    last_run_at timestamptz,
    last_error text,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX resource_sources_enabled_idx ON resource_sources (enabled, kind, created_at DESC);

CREATE TABLE resource_raw_contents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id),
    external_key text NOT NULL,
    content_type text,
    title text,
    body text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    captured_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_key)
);

CREATE INDEX resource_raw_contents_source_idx ON resource_raw_contents (source_id, captured_at DESC);

CREATE TABLE resource_candidates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id),
    raw_content_id uuid REFERENCES resource_raw_contents(id) ON DELETE SET NULL,
    external_key text NOT NULL,
    title text NOT NULL,
    description text,
    resource_type text NOT NULL DEFAULT 'generic',
    category text,
    tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    release_year integer,
    resource_version text,
    platform text,
    cover_url text,
    confidence numeric(5, 4),
    status text NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'reviewing', 'approved', 'rejected', 'duplicate', 'published', 'publish_failed')),
    normalized_data jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    reviewed_at timestamptz,
    UNIQUE (source_id, external_key)
);

CREATE INDEX resource_candidates_status_idx ON resource_candidates (status, updated_at DESC);
CREATE INDEX resource_candidates_source_idx ON resource_candidates (source_id, updated_at DESC);

CREATE TABLE resource_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE CASCADE,
    reviewer text,
    action text NOT NULL,
    from_status text,
    to_status text NOT NULL,
    changes jsonb NOT NULL DEFAULT '{}'::jsonb,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX resource_reviews_candidate_idx ON resource_reviews (candidate_id, created_at DESC);

CREATE TABLE resource_publish_queue (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE CASCADE,
    source_id uuid NOT NULL REFERENCES resource_sources(id),
    external_key text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_error text,
    halo_resource_name text,
    halo_article_name text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    UNIQUE (candidate_id),
    UNIQUE (source_id, external_key)
);

CREATE INDEX resource_publish_queue_status_idx ON resource_publish_queue (status, created_at ASC);
