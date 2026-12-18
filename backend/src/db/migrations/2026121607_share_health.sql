-- M3 分享健康状态、分享健康检查流水与周期对账台账。
--
-- 依据：总方案 §10.4「分享创建、健康检查与失效处理」
--   1) 独立健康检查：验证 URL、提取码、目标文件仍存在/可访问；周期从每日一次起，失败指数退避；
--      区分链接失效、文件被删、提取码错误、账号会话失效、服务临时不可用。
--   2) 链接失效只隐藏 Halo 中对应下载入口，保留资源与目标副本记录以便重建分享；
--      一个网盘失效不影响其他网盘入口。
--   3) 副本校验通过后才创建分享；分享与副本分开存储——本迁移只登记健康状态与检查结论，
--      不复制任何链接、提取码或凭据。
--
-- 依据：总方案 §10.5「对账、恢复与预算」
--   1) 周期对账：定期核对本地资产/分享记录、provider 目标清单、Halo 展示入口；
--      发现漂移生成运维事件或补偿任务，不静默改历史。
--   2) 失败分类：可重试与终态失败分列，「结果未知」单列不算失败可重发。
--   3) 未知状态恢复：先查询本地处理输出与 provider 目标清单，仍不确定进入人工核对。
--
-- 依据：总方案 §11.5「回读与巡检」：定时巡检分享健康、链接失效、Halo 文章与绑定漂移。
-- 依据：总方案 §16.1「数据最小化与隐私」：不得把完整分享链接、提取码、凭据写入普通列、日志或报告。
--
-- 仅前向追加：不修改既有表语义，只新建三张表与索引；全部语句可在单事务内执行（无 CONCURRENTLY）。
-- 依赖：resource_distribution_targets、resource_share_links、resource_cloud_shares、resource_manual_shares、
--   resource_publication_bindings、resource_publication_items、resource_candidates、resource_editions
--   （baseline 与既有迁移）已存在。

-- 分享健康状态：每个分享入口一行，记录最近一次健康结论、连续失败次数、下次检查时间、
-- 下载入口是否被隐藏，以及是否需要重建分享。
-- 身份键：share_key（内部键，形如 dist:<provider>:<targetId> / cloud:<provider>:<candidateId> / manual:<candidateId>）。
-- 不变式：
--   1) share_key 只由内部标识拼成，不含完整分享链接、提取码或凭据（总方案 §16.1）。
--   2) entry_hidden 只表示「该分享对应的 Halo 下载入口被隐藏」；不表示资源或网盘副本被删除
--      （总方案 §10.4：链接失效只隐藏下载入口，保留资源与目标副本记录）。
--   3) rebuild_required 表示该分享需要重建；重建动作必须走共用外部操作台账，本表只登记意图标记。
--   4) consecutive_failures >= 0；健康结论归零，失败结论递增，用于指数退避计算。
CREATE TABLE resource_share_health_states (
    share_key text PRIMARY KEY,
    share_scope text NOT NULL CHECK (share_scope IN ('CLOUD', 'MANUAL', 'DISTRIBUTION')),
    provider text,
    account_id uuid,
    target_id uuid,
    candidate_id uuid,
    master_id uuid,
    edition_id uuid,
    state text NOT NULL DEFAULT 'UNKNOWN' CHECK (state IN ('HEALTHY', 'DEGRADED', 'BROKEN', 'EXPIRED', 'REVOKED', 'UNKNOWN')),
    last_result text,
    consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    last_checked_at timestamptz,
    next_check_at timestamptz,
    entry_hidden boolean NOT NULL DEFAULT false,
    hidden_at timestamptz,
    hidden_reason text,
    rebuild_required boolean NOT NULL DEFAULT false,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 巡检调度索引：到期的检查按 next_check_at 升序领取。
CREATE INDEX resource_share_health_states_state_next_check_idx
    ON resource_share_health_states (state, next_check_at);
-- 定位索引：一个网盘账号下的入口按 (scope, target) 聚合，一个网盘失效不影响其他网盘入口。
CREATE INDEX resource_share_health_states_scope_target_idx
    ON resource_share_health_states (share_scope, target_id);
-- 隐藏入口的快速下钻（运营工作台「已隐藏入口」视图）。
CREATE INDEX resource_share_health_states_candidate_hidden_idx
    ON resource_share_health_states (candidate_id) WHERE entry_hidden;

-- 分享健康检查流水：每次检查追加一行，只追加不覆盖；用于展示逐次尝试、失败分类与退避节奏。
-- 身份键：id；定位键：(share_key, checked_at)。
-- 不变式：
--   1) 同一 (share_key, check_generation) 只记一次：重复提交返回既有记录，不重复累计失败次数。
--   2) result 区分链接失效、文件被删、提取码错误、账号会话失效、服务临时不可用与结果未知
--      （总方案 §10.4）；failure_class 把「结果未知」单列为可重试，不算终态失败。
--   3) detail 只保存脱敏摘要（如 code:'CODE_INVALID'），不得放完整分享链接或提取码原文。
--   4) receipt_ref 只保存受限引用，不保存凭据。
CREATE TABLE resource_share_health_checks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    share_key text NOT NULL,
    check_generation bigint NOT NULL DEFAULT 1 CHECK (check_generation > 0),
    result text NOT NULL CHECK (result IN ('HEALTHY', 'LINK_EXPIRED', 'FILE_DELETED', 'CODE_INVALID', 'SESSION_EXPIRED', 'TEMP_UNAVAILABLE', 'UNKNOWN')),
    retryable boolean NOT NULL DEFAULT false,
    failure_class text NOT NULL DEFAULT 'NONE' CHECK (failure_class IN ('NONE', 'RETRYABLE', 'FINAL')),
    detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
    error_code text,
    receipt_ref text,
    checked_at timestamptz NOT NULL DEFAULT now(),
    next_check_at timestamptz,
    backoff_seconds integer NOT NULL DEFAULT 0 CHECK (backoff_seconds >= 0),
    actor text
);

-- 检查历史下钻：按分享键查看最近检查结论。
CREATE INDEX resource_share_health_checks_share_key_checked_idx
    ON resource_share_health_checks (share_key, checked_at DESC);

-- 周期对账运行：一轮对账的执行记录与聚合计数。
-- 身份键：id。
-- 不变式：state 从 PLANNED/RUNNING 走到 COMPLETED 或 ABORTED；summary 聚合各类漂移计数；
--   对账只产出结论与补偿建议，不改写既有业务表的历史状态（总方案 §10.5）。
CREATE TABLE resource_reconciliation_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope text NOT NULL DEFAULT 'ALL' CHECK (scope IN ('ALL', 'SHARES', 'TARGETS', 'PUBLICATIONS', 'STORAGE')),
    state text NOT NULL DEFAULT 'PLANNED' CHECK (state IN ('PLANNED', 'RUNNING', 'COMPLETED', 'ABORTED')),
    checked_count integer NOT NULL DEFAULT 0 CHECK (checked_count >= 0),
    drift_count integer NOT NULL DEFAULT 0 CHECK (drift_count >= 0),
    compensated_count integer NOT NULL DEFAULT 0 CHECK (compensated_count >= 0),
    summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(summary) = 'object'),
    actor text,
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 对账差异：一轮对账发现的每一条漂移与补偿建议。
-- 身份键：id；定位键：(run_id, drift_type)。
-- 不变式：state 默认 open；补偿只写建议（compensation），实际动作由调用方显式执行，
--   不得在对账过程中静默修改分发目标、发布绑定或删除分享。
CREATE TABLE resource_reconciliation_findings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES resource_reconciliation_runs(id) ON DELETE CASCADE,
    drift_type text NOT NULL CHECK (drift_type IN ('SHARE_MISSING', 'SHARE_INVALID', 'TARGET_MISSING', 'PUBLICATION_MISMATCH', 'ENTRY_HIDDEN_MISMATCH', 'STORAGE_ORPHAN')),
    severity text NOT NULL DEFAULT 'warn' CHECK (severity IN ('info', 'warn', 'critical')),
    scope_type text NOT NULL,
    scope_id uuid,
    expected jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(expected) = 'object'),
    actual jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(actual) = 'object'),
    compensation text NOT NULL DEFAULT 'NONE' CHECK (compensation IN ('NONE', 'REBUILD_SHARE', 'HIDE_ENTRY', 'CREATE_TARGET', 'RESYNC_PUBLICATION', 'CLEAN_ORPHAN')),
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'compensated', 'accepted', 'resolved')),
    resolved_at timestamptz,
    resolution_note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- 一轮对账的差异下钻。
CREATE INDEX resource_reconciliation_findings_run_idx
    ON resource_reconciliation_findings (run_id);
-- 异常中心的待办视图：未关闭差异按时间倒序。
CREATE INDEX resource_reconciliation_findings_state_created_idx
    ON resource_reconciliation_findings (state, created_at DESC);
-- 对账历史视图：按范围与时间倒序。
CREATE INDEX resource_reconciliation_runs_scope_created_idx
    ON resource_reconciliation_runs (scope, created_at DESC);
