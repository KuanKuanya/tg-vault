-- M7 成本台账与规模预算（总方案 §10.6 成本统计、§12.3「预算与止损」、§15.2 门禁）。
--
-- 依据：
--   §10.6「成本统计：按资源/来源/网盘统计存储占用、上传下载流量、转码耗时与临时空间峰值；纳入业务指标和容量规划」；
--   §12.3「预算与止损：每个已验证可下载唯一资源的推理、带宽、存储、转码与人工时间；
--          预算耗尽只暂停相关付费/模型任务，不降低发布与校验要求；撤回、投诉和已发布错误优先于新内容」；
--   §15.2「预算或容量不足时只暂停相关任务/写入，不降低授权、版本、校验、对账与撤回要求；紧急撤回/投诉/清理优先」。
--
-- 仅前向追加：不修改既有表定义、不改写历史数据、不新增触发器；
-- 全部语句可在单事务内执行（不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
--
-- 关系说明：
--   - scope_type/scope_key 是多态引用（global / source / account / site），由服务层保证指向同一领域对象，
--     因此不建指向 resource_sources / storage_accounts 等表的外键；
--   - resource_type/resource_id 是可选的资源归因（同一行两者同在或同不在），
--     用于「按资源/来源/网盘」下钻时把成本归到具体资源；
--   - 台账是 append-only 事实表：只追加、不更新、不删除（修正靠冲销条目表达），
--     预算消耗永远按时间窗口重新聚合，不做增量累加，避免口径漂移。

-- 成本台账：一条事实 = 一次可归因的成本发生。
-- 身份键：id；幂等键：idempotency_key（部分唯一索引，NULL 表示未提供显式幂等键）。
-- 不变式：
--   1) amount 由服务端按 quantity × unit_price 计算后落库，客户端传入的金额一律不被信任；
--   2) quantity / unit_price / amount 均不得为负（负数代表冲销，必须走独立的冲销语义）；
--   3) resource_type 与 resource_id 必须同时有值或同时为空（归因要么完整要么没有）；
--   4) detail 只保存脱敏摘要与受限引用，不存凭据、完整分享链接或提取码（总方案 §16.1）。
CREATE TABLE resource_cost_entries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type text NOT NULL,
    scope_key text NOT NULL,
    cost_kind text NOT NULL,
    quantity numeric(18,6) NOT NULL,
    unit text NOT NULL,
    unit_price numeric(18,6) NOT NULL DEFAULT 0,
    amount numeric(18,6) NOT NULL DEFAULT 0,
    currency text NOT NULL DEFAULT 'CNY',
    resource_type text,
    resource_id uuid,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    recorded_by text NOT NULL,
    request_id text,
    idempotency_key text,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_cost_entries_scope_type_check
        CHECK (scope_type = ANY (ARRAY['global'::text, 'source'::text, 'account'::text, 'site'::text])),
    CONSTRAINT resource_cost_entries_scope_key_check CHECK (btrim(scope_key) <> ''),
    CONSTRAINT resource_cost_entries_cost_kind_check
        CHECK (cost_kind = ANY (ARRAY['storage'::text, 'bandwidth'::text, 'transcode'::text,
            'ai_inference'::text, 'manual_time'::text, 'transfer'::text])),
    CONSTRAINT resource_cost_entries_quantity_check CHECK (quantity >= 0),
    CONSTRAINT resource_cost_entries_unit_check CHECK (btrim(unit) <> ''),
    CONSTRAINT resource_cost_entries_unit_price_check CHECK (unit_price >= 0),
    CONSTRAINT resource_cost_entries_amount_check CHECK (amount >= 0),
    CONSTRAINT resource_cost_entries_currency_check CHECK (btrim(currency) <> ''),
    CONSTRAINT resource_cost_entries_recorded_by_check CHECK (btrim(recorded_by) <> ''),
    CONSTRAINT resource_cost_entries_resource_attribution_check
        CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
    CONSTRAINT resource_cost_entries_detail_check CHECK (jsonb_typeof(detail) = 'object')
);
-- 预算消耗聚合路径：按 scope + 成本类别 + 时间窗口取数。
CREATE INDEX resource_cost_entries_scope_kind_time_idx
    ON resource_cost_entries (scope_type, scope_key, cost_kind, occurred_at DESC);
-- 资源归因下钻路径：按资源反查成本。
CREATE INDEX resource_cost_entries_resource_idx
    ON resource_cost_entries (resource_type, resource_id);
-- 幂等：同一条成本事实重复记账不得重复累加预算消耗。
CREATE UNIQUE INDEX resource_cost_entries_idempotency_key_idx
    ON resource_cost_entries (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 规模预算与止损阈值：按 scope + 成本类别 + 周期设定上限。
-- 身份键：id；唯一键：(scope_type, scope_key, cost_kind, period)。
-- 不变式：
--   1) limit_amount 不得为负；0 表示该 scope 的该成本类别一律停写（显式止损，不是缺省值）；
--   2) warn_ratio 必须落在 (0, 1]，用于提前告警但不自动停写；
--   3) effective_until 必须晚于 effective_from；
--   4) state='paused' 表示人工止损：该 scope 的相关付费/模型任务必须暂停，
--      但撤回、投诉下架与清理路径不受影响（总方案 §15.2）。
CREATE TABLE resource_scale_budgets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type text NOT NULL,
    scope_key text NOT NULL,
    cost_kind text NOT NULL,
    period text NOT NULL,
    limit_amount numeric(18,6) NOT NULL,
    warn_ratio numeric(5,4) NOT NULL DEFAULT 0.8000,
    effective_from timestamptz NOT NULL DEFAULT now(),
    effective_until timestamptz,
    state text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_scale_budgets_scope_type_check
        CHECK (scope_type = ANY (ARRAY['global'::text, 'source'::text, 'account'::text, 'site'::text])),
    CONSTRAINT resource_scale_budgets_scope_key_check CHECK (btrim(scope_key) <> ''),
    CONSTRAINT resource_scale_budgets_cost_kind_check
        CHECK (cost_kind = ANY (ARRAY['storage'::text, 'bandwidth'::text, 'transcode'::text,
            'ai_inference'::text, 'manual_time'::text, 'transfer'::text])),
    CONSTRAINT resource_scale_budgets_period_check
        CHECK (period = ANY (ARRAY['daily'::text, 'monthly'::text])),
    CONSTRAINT resource_scale_budgets_limit_amount_check CHECK (limit_amount >= 0),
    CONSTRAINT resource_scale_budgets_warn_ratio_check CHECK (warn_ratio > 0 AND warn_ratio <= 1),
    CONSTRAINT resource_scale_budgets_state_check
        CHECK (state = ANY (ARRAY['active'::text, 'exhausted'::text, 'paused'::text])),
    CONSTRAINT resource_scale_budgets_effective_window_check
        CHECK (effective_until IS NULL OR effective_until > effective_from),
    CONSTRAINT resource_scale_budgets_scope_kind_period_key
        UNIQUE (scope_type, scope_key, cost_kind, period)
);
CREATE INDEX resource_scale_budgets_state_idx
    ON resource_scale_budgets (state, effective_from DESC);
