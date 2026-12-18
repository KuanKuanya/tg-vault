-- M7 视频处理配额（总方案 §10.5 配额与成本、§15.1 M7 视频处理）。
--
-- 语义：把「单文件 64 MiB」「正片 120 秒」「广告 30 秒」「成片 151 秒」四组上限
-- 从代码硬编码变成可配置量，并按作用域分级（account → source → global）。
--
-- 不变式：
--   1) 唯一性：UNIQUE (scope_type, scope_key) —— 同一作用域只有一条当前配额，
--      不允许并存多条互相矛盾的配额（否则取哪条取决于查询顺序，无法审计）。
--   2) 生效窗口：effective_from <= effective_until（effective_until 为空表示长期有效）。
--      读取方按 `effective_from <= now() AND (effective_until IS NULL OR effective_until > now())` 过滤。
--   3) 所有上限必须为正数：0 或负数没有意义，直接由 CHECK 拒绝，不留「0 表示不限制」的歧义。
--   4) reason 必填：配额变更必须留下原因，便于运维回溯「这次为什么被拒」。
--
-- 与既有表的关系：只新增表，不修改既有表语义、不删除历史数据、不新增触发器。

CREATE TABLE resource_video_processing_limits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type text NOT NULL,
    scope_key text NOT NULL,
    max_video_bytes bigint NOT NULL,
    max_source_duration_seconds integer NOT NULL,
    max_ad_duration_seconds integer NOT NULL,
    max_output_duration_seconds integer NOT NULL,
    max_chunk_bytes bigint NOT NULL,
    effective_from timestamptz NOT NULL DEFAULT now(),
    effective_until timestamptz,
    reason text NOT NULL,
    created_by text NOT NULL DEFAULT 'system',
    request_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_video_processing_limits_scope_type_check
        CHECK (scope_type IN ('global', 'source', 'account')),
    CONSTRAINT resource_video_processing_limits_scope_key_check CHECK (btrim(scope_key) <> ''),
    CONSTRAINT resource_video_processing_limits_max_video_bytes_check CHECK (max_video_bytes > 0),
    CONSTRAINT resource_video_processing_limits_max_source_duration_seconds_check
        CHECK (max_source_duration_seconds > 0),
    CONSTRAINT resource_video_processing_limits_max_ad_duration_seconds_check
        CHECK (max_ad_duration_seconds > 0),
    CONSTRAINT resource_video_processing_limits_max_output_duration_seconds_check
        CHECK (max_output_duration_seconds > 0),
    CONSTRAINT resource_video_processing_limits_max_chunk_bytes_check CHECK (max_chunk_bytes > 0),
    CONSTRAINT resource_video_processing_limits_effective_window_check
        CHECK (effective_until IS NULL OR effective_until > effective_from),
    CONSTRAINT resource_video_processing_limits_reason_check CHECK (btrim(reason) <> ''),
    CONSTRAINT resource_video_processing_limits_created_by_check CHECK (btrim(created_by) <> ''),
    CONSTRAINT resource_video_processing_limits_scope_uniq UNIQUE (scope_type, scope_key)
);

-- 按作用域键回溯配额历史（运维面板与审计查询）。
CREATE INDEX resource_video_processing_limits_scope_idx
    ON resource_video_processing_limits (scope_type, scope_key);

-- 按生效窗口筛选当前生效配额。
CREATE INDEX resource_video_processing_limits_effective_idx
    ON resource_video_processing_limits (effective_from DESC, effective_until);
