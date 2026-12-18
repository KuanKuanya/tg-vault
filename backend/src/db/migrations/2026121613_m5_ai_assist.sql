-- M5 AI 辅助内容理解（总方案 §13；M5 阶段交付项「Ollama 配置/健康检查/主机白名单；脱敏输入、
-- Schema 校验、resource_ai_jobs/suggestions/inference_cache；文本整理、分类、标签、重复比较、审核建议；
-- 权限入队与发送前二次校验；评测集与来源灰度」）。
--
-- 仅前向追加：不改写既有迁移、不删除历史数据、不新增触发器；全部语句在单事务内执行
-- （不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
--
-- 复用优先（不得另起状态机）：
--   1) 配置沿用 system_settings.resource_ai_config（JSON），不新建配置表；
--   2) 采纳仍写既有 resource_candidates（只改 draft/reviewing 候选且不覆盖 locked_fields）；
--   3) 审计沿用既有 resource_audit_events；推理缓存与业务任务分表，互不承载对方的权限语义。
--
-- 不变式：
--   1) 推理缓存与业务任务分离：resource_ai_inference_cache 只存模型载荷，
--      resource_ai_jobs 只存任务、建议、采纳与审计引用；缓存命中仍需目标当前权限检查；
--   2) 缓存键必须含模型真实摘要 model_digest（模型标签会漂移，不能只信标签），
--      并含提示词/Schema/脱敏/词表版本与脱敏输入摘要与复用范围；
--   3) 业务任务按 (target_type, target_id, target_revision, task, cache_key) 幂等；
--   4) 任务、建议、审计长期保留且不级联删除：resource_ai_suggestions.job_id 使用 ON DELETE RESTRICT；
--   5) 任务只能由 AI 通道写入建议，模型不得直接触发发布或改动人工锁。

-- 推理缓存：只保存「模型 + 任务 + 各版本 + 脱敏输入摘要 + 复用范围」下的模型载荷。
-- 不保存授权信息、来源账号、分享链接、提取码或任何原始凭据。
CREATE TABLE resource_ai_inference_cache (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    model_digest text NOT NULL CHECK (btrim(model_digest) <> ''),
    task text NOT NULL,
    prompt_version text NOT NULL CHECK (btrim(prompt_version) <> ''),
    schema_version text NOT NULL CHECK (btrim(schema_version) <> ''),
    redaction_version text NOT NULL CHECK (btrim(redaction_version) <> ''),
    taxonomy_version text NOT NULL CHECK (btrim(taxonomy_version) <> ''),
    input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    reuse_scope text NOT NULL CHECK (btrim(reuse_scope) <> ''),
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    CONSTRAINT resource_ai_inference_cache_task_check
        CHECK (task IN ('enrich','ad_detect','dedup_compare','image_analyze','embedding','qa')),
    CONSTRAINT resource_ai_inference_cache_payload_check
        CHECK (jsonb_typeof(payload) = 'object'),
    CONSTRAINT resource_ai_inference_cache_expiry_check
        CHECK (expires_at > created_at),
    CONSTRAINT resource_ai_inference_cache_key_uidx UNIQUE (
        model_digest, task, prompt_version, schema_version, redaction_version, taxonomy_version, input_hash, reuse_scope)
);

CREATE INDEX resource_ai_inference_cache_expiry_idx
    ON resource_ai_inference_cache (expires_at);

-- AI 业务任务：每个目标、每个修订、每个任务、每个缓存键一条；与推理缓存分表。
CREATE TABLE resource_ai_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    target_revision text NOT NULL CHECK (btrim(target_revision) <> ''),
    task text NOT NULL,
    cache_key text NOT NULL CHECK (btrim(cache_key) <> ''),
    status text NOT NULL DEFAULT 'queued',
    attempts integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL DEFAULT 3,
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_expires_at timestamptz,
    claimed_at timestamptz,
    input_snapshot jsonb,
    input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    model_digest text,
    prompt_version text NOT NULL CHECK (btrim(prompt_version) <> ''),
    schema_version text NOT NULL CHECK (btrim(schema_version) <> ''),
    redaction_version text NOT NULL CHECK (btrim(redaction_version) <> ''),
    taxonomy_version text NOT NULL CHECK (btrim(taxonomy_version) <> ''),
    result jsonb,
    error_code text,
    error_detail text,
    duration_ms integer,
    prompt_eval_count integer,
    eval_count integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    CONSTRAINT resource_ai_jobs_target_type_check
        CHECK (target_type IN ('candidate','image_usage')),
    CONSTRAINT resource_ai_jobs_task_check
        CHECK (task IN ('enrich','ad_detect','dedup_compare','image_analyze','embedding','qa')),
    CONSTRAINT resource_ai_jobs_status_check
        CHECK (status IN ('queued','running','succeeded','failed','dead','cancelled','superseded')),
    CONSTRAINT resource_ai_jobs_attempts_check
        CHECK (attempts >= 0 AND max_attempts > 0 AND attempts <= max_attempts),
    CONSTRAINT resource_ai_jobs_duration_check
        CHECK (duration_ms IS NULL OR duration_ms >= 0),
    CONSTRAINT resource_ai_jobs_eval_count_check
        CHECK ((prompt_eval_count IS NULL OR prompt_eval_count >= 0)
            AND (eval_count IS NULL OR eval_count >= 0)),
    CONSTRAINT resource_ai_jobs_input_snapshot_check
        CHECK (input_snapshot IS NULL OR jsonb_typeof(input_snapshot) = 'object'),
    CONSTRAINT resource_ai_jobs_result_check
        CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    -- 幂等键：同一目标修订 + 同一任务 + 同一缓存键只允许一条任务。
    CONSTRAINT resource_ai_jobs_target_task_cache_key_uidx
        UNIQUE (target_type, target_id, target_revision, task, cache_key)
);

-- 领取索引：排队/待重试任务按可执行时间领取。
CREATE INDEX resource_ai_jobs_claim_idx
    ON resource_ai_jobs (available_at, created_at)
    WHERE status IN ('queued','failed');

-- 租约回收索引：崩溃遗留的 running 任务按租约过期回收。
CREATE INDEX resource_ai_jobs_lease_idx
    ON resource_ai_jobs (lease_expires_at)
    WHERE status = 'running';

CREATE INDEX resource_ai_jobs_target_idx
    ON resource_ai_jobs (target_type, target_id, created_at DESC);

CREATE INDEX resource_ai_jobs_status_idx
    ON resource_ai_jobs (status, updated_at DESC);

-- AI 建议：只承载「候选建议 + 证据 + 人工决策」，不承载模型原始响应。
CREATE TABLE resource_ai_suggestions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    field text NOT NULL CHECK (btrim(field) <> ''),
    value jsonb NOT NULL,
    confidence numeric(5, 4),
    evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
    flags jsonb NOT NULL DEFAULT '{}'::jsonb,
    decision text NOT NULL DEFAULT 'proposed',
    decided_by text,
    decided_at timestamptz,
    review_version bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- 建议必须挂在任务上；任务删除时拒绝级联，避免审计链断裂。
    CONSTRAINT resource_ai_suggestions_job_id_fkey
        FOREIGN KEY (job_id) REFERENCES resource_ai_jobs(id) ON DELETE RESTRICT,
    CONSTRAINT resource_ai_suggestions_target_type_check
        CHECK (target_type IN ('candidate','image_usage')),
    CONSTRAINT resource_ai_suggestions_decision_check
        CHECK (decision IN ('proposed','accepted','rejected','stale')),
    CONSTRAINT resource_ai_suggestions_confidence_check
        CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
    CONSTRAINT resource_ai_suggestions_value_check
        CHECK (value IS NOT NULL),
    CONSTRAINT resource_ai_suggestions_evidence_check
        CHECK (jsonb_typeof(evidence) = 'array'),
    CONSTRAINT resource_ai_suggestions_flags_check
        CHECK (jsonb_typeof(flags) = 'object'),
    CONSTRAINT resource_ai_suggestions_review_version_check
        CHECK (review_version IS NULL OR review_version > 0)
);

CREATE INDEX resource_ai_suggestions_job_idx
    ON resource_ai_suggestions (job_id);

CREATE INDEX resource_ai_suggestions_target_idx
    ON resource_ai_suggestions (target_type, target_id, created_at DESC);

CREATE INDEX resource_ai_suggestions_decision_idx
    ON resource_ai_suggestions (decision, created_at DESC);
