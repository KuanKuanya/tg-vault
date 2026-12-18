-- M6 多来源采集 + 图片资产（总方案 §5 多来源采集体系、§6.5 图片去重、§9 图片资源全链路）。
--
-- 复用优先（不得另起第二套采集/资产管线）：
--   1) 来源类型注册表 resource_collector_source_kinds 是唯一权威清单；新来源默认 disabled（逐项灰度）；
--   2) 采集任务新增 source_kind（触发方式 task_kind 不变），来源健康/熔断/限频落在 resource_sources；
--   3) 图片三层 blobs / usages / analyses 复用 resource_sources、resource_raw_revisions、
--      resource_candidates、resource_editions、resource_assets、files 与 resource_duplicate_clusters；
--   4) 公开预览独立表，按 usage 追溯，一个来源下架不影响其它来源对同一 blob 的使用。
--
-- 不变式：
--   1) 全部语句在单一事务内执行（不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）；
--   2) 不修改既有迁移，不删除历史数据，不改动既有状态机；
--   3) 所有 CHECK 约束显式命名，避免 ADD COLUMN 内联 CHECK 与后续 ADD CONSTRAINT 重名；
--   4) 全部时间戳 timestamptz NOT NULL DEFAULT now()。

-- ---------------------------------------------------------------------------
-- 1) 来源类型注册表
-- ---------------------------------------------------------------------------
CREATE TABLE resource_collector_source_kinds (
    kind text PRIMARY KEY,
    adapter_key text NOT NULL,
    display_name text NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    requires_credentials boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_collector_source_kinds_adapter_key_check CHECK (btrim(adapter_key) <> ''),
    CONSTRAINT resource_collector_source_kinds_display_name_check CHECK (btrim(display_name) <> '')
);

-- 计划 §5.3 的来源清单。telegram / manual 保持既有可用；其余新来源默认关闭，逐项灰度。
INSERT INTO resource_collector_source_kinds (kind, adapter_key, display_name, enabled, requires_credentials) VALUES
    ('telegram', 'telegram', 'Telegram 频道/群组', true, true),
    ('manual', 'manual', '手动导入 / 批量', true, false),
    ('rss', 'rss', 'RSS / Atom 订阅', false, false),
    ('website', 'website', '资源网站', false, false),
    ('webhook', 'webhook', 'Webhook 推送', false, true),
    ('api', 'api', 'JSON / 官方 API', false, true),
    ('qq_group', 'qq_group', 'QQ 群（授权导出）', false, false),
    ('tieba', 'tieba', '贴吧', false, false),
    ('netdisk_share', 'netdisk_share', '网盘分享链接订阅', false, false)
ON CONFLICT (kind) DO NOTHING;

-- 存量来源类型回填为禁用项：登记不改变既有来源的启用状态，也不对 resource_sources.kind 加 CHECK
-- （存量数据可能不规范，注册表只做登记）。
INSERT INTO resource_collector_source_kinds (kind, adapter_key, display_name, enabled, requires_credentials)
SELECT DISTINCT s.kind, s.kind, s.kind, false, false
  FROM resource_sources s
 WHERE btrim(s.kind) <> ''
ON CONFLICT (kind) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2) 来源运行参数与健康状态
-- ---------------------------------------------------------------------------
ALTER TABLE resource_sources
    ADD COLUMN max_concurrency integer NOT NULL DEFAULT 1,
    ADD COLUMN rate_limit_per_minute integer NOT NULL DEFAULT 30,
    ADD COLUMN max_batch_items integer NOT NULL DEFAULT 100,
    ADD COLUMN max_item_bytes bigint NOT NULL DEFAULT 10485760,
    ADD COLUMN max_retries integer NOT NULL DEFAULT 3,
    ADD COLUMN backoff_seconds integer NOT NULL DEFAULT 60,
    ADD COLUMN ai_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN health_state text NOT NULL DEFAULT 'unknown',
    ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0,
    ADD COLUMN last_success_at timestamptz,
    ADD COLUMN last_error_code text,
    ADD COLUMN last_latency_ms integer,
    ADD COLUMN last_rate_limited_at timestamptz,
    ADD COLUMN circuit_open_until timestamptz,
    ADD COLUMN next_run_at timestamptz;

ALTER TABLE resource_sources
    ADD CONSTRAINT resource_sources_max_concurrency_check CHECK (max_concurrency >= 1 AND max_concurrency <= 64),
    ADD CONSTRAINT resource_sources_rate_limit_per_minute_check CHECK (rate_limit_per_minute >= 1 AND rate_limit_per_minute <= 10000),
    ADD CONSTRAINT resource_sources_max_batch_items_check CHECK (max_batch_items >= 1 AND max_batch_items <= 5000),
    ADD CONSTRAINT resource_sources_max_item_bytes_check CHECK (max_item_bytes > 0),
    ADD CONSTRAINT resource_sources_max_retries_check CHECK (max_retries >= 0 AND max_retries <= 10),
    ADD CONSTRAINT resource_sources_backoff_seconds_check CHECK (backoff_seconds >= 0 AND backoff_seconds <= 86400),
    ADD CONSTRAINT resource_sources_health_state_check CHECK (health_state IN ('unknown','healthy','degraded','circuit_open','paused','disabled')),
    ADD CONSTRAINT resource_sources_consecutive_failures_check CHECK (consecutive_failures >= 0);

CREATE INDEX resource_sources_next_run_idx
    ON resource_sources (next_run_at)
    WHERE enabled AND next_run_at IS NOT NULL;

CREATE INDEX resource_sources_health_idx
    ON resource_sources (health_state, consecutive_failures DESC);

-- ---------------------------------------------------------------------------
-- 3) 采集任务按来源类型分发
-- ---------------------------------------------------------------------------
ALTER TABLE resource_collection_tasks
    ADD COLUMN source_kind text REFERENCES resource_collector_source_kinds(kind) ON DELETE RESTRICT;

UPDATE resource_collection_tasks t
   SET source_kind = s.kind
  FROM resource_sources s
 WHERE s.id = t.source_id
   AND t.source_kind IS NULL
   AND EXISTS (SELECT 1 FROM resource_collector_source_kinds k WHERE k.kind = s.kind);

CREATE INDEX resource_collection_tasks_source_kind_idx
    ON resource_collection_tasks (source_kind, state, created_at)
    WHERE state IN ('queued','running');

-- ---------------------------------------------------------------------------
-- 4) 采集死信：单条失败不阻塞整批
-- ---------------------------------------------------------------------------
CREATE TABLE resource_collection_dead_letters (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    task_id uuid REFERENCES resource_collection_tasks(id) ON DELETE SET NULL,
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    stream_key text NOT NULL DEFAULT 'default',
    external_key text,
    raw_revision_id uuid REFERENCES resource_raw_revisions(id) ON DELETE SET NULL,
    reason_code text NOT NULL,
    attempts integer NOT NULL DEFAULT 1,
    state text NOT NULL DEFAULT 'open',
    error_message text,
    context jsonb NOT NULL DEFAULT '{}'::jsonb,
    first_failed_at timestamptz NOT NULL DEFAULT now(),
    last_failed_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    resolved_by text,
    resolution_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_collection_dead_letters_state_check CHECK (state IN ('open','retrying','resolved','discarded')),
    CONSTRAINT resource_collection_dead_letters_reason_code_check CHECK (btrim(reason_code) <> ''),
    CONSTRAINT resource_collection_dead_letters_attempts_check CHECK (attempts >= 0),
    CONSTRAINT resource_collection_dead_letters_stream_key_check CHECK (btrim(stream_key) <> ''),
    CONSTRAINT resource_collection_dead_letters_context_check CHECK (jsonb_typeof(context) = 'object'),
    CONSTRAINT resource_collection_dead_letters_source_stream_external_reason_uniq
        UNIQUE (source_id, stream_key, external_key, reason_code)
);

CREATE INDEX resource_collection_dead_letters_open_idx
    ON resource_collection_dead_letters (source_id, state, last_failed_at DESC)
    WHERE state IN ('open','retrying');

-- ---------------------------------------------------------------------------
-- 5) Webhook 收据：签名校验 + 幂等 + 重放保护
-- ---------------------------------------------------------------------------
CREATE TABLE resource_webhook_receipts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    idempotency_key text NOT NULL,
    signature text,
    payload_hash text NOT NULL,
    state text NOT NULL DEFAULT 'accepted',
    raw_revision_id uuid REFERENCES resource_raw_revisions(id) ON DELETE SET NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_webhook_receipts_idempotency_key_check CHECK (btrim(idempotency_key) <> ''),
    CONSTRAINT resource_webhook_receipts_payload_hash_check CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT resource_webhook_receipts_state_check CHECK (state IN ('accepted','duplicate','rejected')),
    CONSTRAINT resource_webhook_receipts_source_idempotency_uniq UNIQUE (source_id, idempotency_key)
);

CREATE INDEX resource_webhook_receipts_received_idx
    ON resource_webhook_receipts (source_id, received_at DESC);

-- ---------------------------------------------------------------------------
-- 6) 图片三层：物理内容 / 使用关系 / 版本化分析
-- ---------------------------------------------------------------------------
-- 6.1 物理内容：相同字节只存一份，可被多个来源/候选/授权范围引用。
CREATE TABLE resource_image_blobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sha256 text NOT NULL,
    width integer,
    height integer,
    format text,
    mime_type text,
    size_bytes bigint,
    phash text,
    phash_version text,
    preprocess_version text,
    preprocess_state text NOT NULL DEFAULT 'pending',
    state text NOT NULL DEFAULT 'ready',
    file_id uuid REFERENCES files(id) ON DELETE RESTRICT,
    thumbnail_file_id uuid REFERENCES files(id) ON DELETE SET NULL,
    relative_path text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_image_blobs_sha256_uniq UNIQUE (sha256),
    CONSTRAINT resource_image_blobs_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT resource_image_blobs_width_check CHECK (width IS NULL OR width > 0),
    CONSTRAINT resource_image_blobs_height_check CHECK (height IS NULL OR height > 0),
    CONSTRAINT resource_image_blobs_size_bytes_check CHECK (size_bytes IS NULL OR size_bytes >= 0),
    CONSTRAINT resource_image_blobs_preprocess_state_check
        CHECK (preprocess_state IN ('pending','processing','ready','quarantined','failed')),
    CONSTRAINT resource_image_blobs_state_check CHECK (state IN ('ready','quarantined','revoked'))
);

CREATE INDEX resource_image_blobs_phash_idx ON resource_image_blobs (phash) WHERE phash IS NOT NULL;

-- 6.2 使用关系：来源、归属、授权范围、展示角色与审核状态分别管理。
CREATE TABLE resource_image_usages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    image_id uuid NOT NULL REFERENCES resource_image_blobs(id) ON DELETE RESTRICT,
    source_id uuid REFERENCES resource_sources(id) ON DELETE SET NULL,
    source_revision_id uuid REFERENCES resource_raw_revisions(id) ON DELETE SET NULL,
    candidate_id uuid REFERENCES resource_candidates(id) ON DELETE SET NULL,
    edition_id uuid REFERENCES resource_editions(id) ON DELETE SET NULL,
    asset_id uuid REFERENCES resource_assets(id) ON DELETE SET NULL,
    origin text NOT NULL,
    image_role text NOT NULL DEFAULT 'UNKNOWN',
    group_key text,
    sort_order integer,
    authorization_scope jsonb NOT NULL DEFAULT '{}'::jsonb,
    review_state text NOT NULL DEFAULT 'pending',
    approved_analysis_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_image_usages_origin_check CHECK (btrim(origin) <> ''),
    CONSTRAINT resource_image_usages_image_role_check
        CHECK (image_role IN ('UNKNOWN','COVER','POSTER','STILL','SCREENSHOT','GALLERY','WALLPAPER','MATERIAL','OTHER','AD')),
    CONSTRAINT resource_image_usages_review_state_check
        CHECK (review_state IN ('pending','approved','rejected','quarantined','revoked')),
    CONSTRAINT resource_image_usages_sort_order_check CHECK (sort_order IS NULL OR sort_order >= 0),
    CONSTRAINT resource_image_usages_authorization_scope_check CHECK (jsonb_typeof(authorization_scope) = 'object')
);

CREATE INDEX resource_image_usages_candidate_idx ON resource_image_usages (candidate_id);
CREATE INDEX resource_image_usages_edition_idx ON resource_image_usages (edition_id);
CREATE INDEX resource_image_usages_image_idx ON resource_image_usages (image_id);
CREATE INDEX resource_image_usages_source_idx ON resource_image_usages (source_id);

-- 6.3 版本化分析结果：同图可复用不同模型/提示词版本的分析，不覆盖历史。
CREATE TABLE resource_image_analyses (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    image_id uuid NOT NULL REFERENCES resource_image_blobs(id) ON DELETE CASCADE,
    model text NOT NULL,
    model_version text NOT NULL,
    input_hash text NOT NULL,
    reuse_scope_hash text NOT NULL,
    prompt_version text NOT NULL,
    schema_version text NOT NULL,
    taxonomy_version text NOT NULL,
    analysis_version integer NOT NULL DEFAULT 1,
    state text NOT NULL DEFAULT 'pending',
    labels jsonb NOT NULL DEFAULT '{}'::jsonb,
    tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    quality_score numeric(5,4),
    nsfw_label text,
    ad_score numeric(5,4),
    watermark_flag boolean,
    ocr_text text,
    embedding jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_image_analyses_model_check CHECK (btrim(model) <> ''),
    CONSTRAINT resource_image_analyses_model_version_check CHECK (btrim(model_version) <> ''),
    CONSTRAINT resource_image_analyses_input_hash_check CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT resource_image_analyses_reuse_scope_hash_check CHECK (reuse_scope_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT resource_image_analyses_analysis_version_check CHECK (analysis_version > 0),
    CONSTRAINT resource_image_analyses_state_check
        CHECK (state IN ('pending','succeeded','failed','dead','superseded')),
    CONSTRAINT resource_image_analyses_labels_check CHECK (jsonb_typeof(labels) = 'object'),
    CONSTRAINT resource_image_analyses_tags_check CHECK (jsonb_typeof(tags) = 'array'),
    CONSTRAINT resource_image_analyses_nsfw_label_check
        CHECK (nsfw_label IS NULL OR nsfw_label IN ('safe','suggestive','explicit','unknown')),
    CONSTRAINT resource_image_analyses_version_key UNIQUE (
        image_id, model, model_version, input_hash, reuse_scope_hash,
        prompt_version, schema_version, taxonomy_version, analysis_version)
);

CREATE INDEX resource_image_analyses_image_idx
    ON resource_image_analyses (image_id, created_at DESC);

-- analyses 建表后补上 approved_analysis_id 外键；服务层同时校验该分析属于同一 image_id。
ALTER TABLE resource_image_usages
    ADD CONSTRAINT resource_image_usages_approved_analysis_fk
    FOREIGN KEY (approved_analysis_id) REFERENCES resource_image_analyses(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- 7) 公开预览：可追溯到具体 usage，一个来源下架不影响其它来源
-- ---------------------------------------------------------------------------
CREATE TABLE resource_image_public_previews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usage_id uuid NOT NULL REFERENCES resource_image_usages(id) ON DELETE CASCADE,
    image_id uuid NOT NULL REFERENCES resource_image_blobs(id) ON DELETE CASCADE,
    file_id uuid REFERENCES files(id) ON DELETE SET NULL,
    public_token text NOT NULL,
    variant text NOT NULL DEFAULT 'thumbnail',
    max_edge integer NOT NULL DEFAULT 512,
    state text NOT NULL DEFAULT 'pending',
    authorized boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    activated_at timestamptz,
    revoked_at timestamptz,
    revoked_by text,
    revocation_reason text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_image_public_previews_public_token_check CHECK (public_token ~ '^resource_[0-9a-f]{24}$'),
    CONSTRAINT resource_image_public_previews_public_token_uniq UNIQUE (public_token),
    CONSTRAINT resource_image_public_previews_variant_check CHECK (variant IN ('thumbnail','preview','cover')),
    CONSTRAINT resource_image_public_previews_max_edge_check CHECK (max_edge >= 64 AND max_edge <= 2048),
    CONSTRAINT resource_image_public_previews_state_check CHECK (state IN ('pending','active','revoked','failed'))
);

CREATE INDEX resource_image_public_previews_usage_idx ON resource_image_public_previews (usage_id);
CREATE INDEX resource_image_public_previews_image_idx ON resource_image_public_previews (image_id);
CREATE INDEX resource_image_public_previews_state_idx ON resource_image_public_previews (state, authorized);

-- ---------------------------------------------------------------------------
-- 8) 存储账号名称唯一：同名同类型账号会让目标选择产生歧义
-- ---------------------------------------------------------------------------
-- 先查重，存在重复时不建唯一索引（建索引会失败并回滚整个迁移）。
DO $$
DECLARE
    duplicate_count integer;
BEGIN
    SELECT count(*) INTO duplicate_count FROM (
        SELECT type, name FROM storage_accounts GROUP BY type, name HAVING count(*) > 1
    ) duplicates;
    IF duplicate_count > 0 THEN
        RAISE NOTICE 'storage_accounts 存在 % 组 (type, name) 重复，跳过唯一索引创建', duplicate_count;
    ELSE
        CREATE UNIQUE INDEX storage_accounts_type_name_idx ON storage_accounts (type, name);
    END IF;
END;
$$;
