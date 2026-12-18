-- M2 网盘执行归属与共用外部操作：执行路由、外部操作、逐次尝试（网盘契约 §2～§4）。
-- 依据：网盘契约 §2「共用执行记录与幂等」、§3「一次写入的事务和故障窗口」、§4「存量任务接管」；
--       总方案 §10「多网盘分发、分享与对账」、§4.3「契约补充表索引」。
-- 仅前向追加：不修改既有表定义、不改写历史数据、不新增触发器；全部语句可在单事务内执行
-- （不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
-- 关系说明：resource_distribution_targets 已带 transfer_operation_id / share_operation_id，本迁移不改写这两个存量列；
--   共用外部操作通过 target_id 关联 resource_distribution_targets.id，存量列与 resource_external_operations.id 的
--   对应关系由服务层维护，因此无需 ALTER 既有表。

-- 执行路由：按「来源 + 动作」标记执行归属与代次，是新旧执行器接管的唯一归属依据。
-- 身份键：(source_type, source_id, action)。source_id 是来源域对象 ID（如 resource_sources.id、分发计划 ID）；
--   同一张路由表要覆盖多种来源类型，故 source_id 为多态引用、不建外键，由服务层保证其指向同一来源域对象。
-- 不变式：route_state 取 legacy / draining / managed / paused 四态（网盘契约 §2 第 1 行）；
--   generation 单调递增且 > 0，接管与回退都递增代次（网盘契约 §4.2、§4.5）；
--   共用同一远端目标的多个来源必须归属同一执行器，否则先置 paused（网盘契约 §2）。
CREATE TABLE resource_execution_routes (
    source_type text NOT NULL,
    source_id uuid NOT NULL,
    action text NOT NULL,
    route_state text NOT NULL DEFAULT 'legacy'
        CHECK (route_state IN ('legacy','draining','managed','paused')),
    generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
    updated_by text,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_type, source_id, action)
);
-- 调度与接管扫描：按来源类型与路由状态取待切换/待暂停范围（网盘契约 §4.2、§4.5）。
CREATE INDEX resource_execution_routes_state_idx
    ON resource_execution_routes (source_type, route_state);

-- 共用外部操作：一次远端写入的唯一事实记录，所有写入口（转存、上传、中转写、建分享、重建分享、发布、撤回）共用。
-- 身份键：id；业务键：operation_key（UNIQUE）。
--   operation_key 对固定字段顺序、带类型的规范化编码取 SHA-256，覆盖 effect_key、动作、清单指纹、目标内容版本、
--   分享受众与期限、授权复用范围和显式重建代次；重试沿用原键，相同业务键不同请求摘要返回 409 OPERATION_CONFLICT
--   （网盘契约 §2）。
-- 互斥键：effect_key 标识可能冲突的远端写入 —— 复制按提供方、账号 UUID、规范化目标路径及写入动作组确定，
--   分享按提供方、账号、已验证对象及分享用途确定，中转的每一跳各有自己的键；
--   不得把 Worker 名、候选 ID、队列名或随机请求号用作隔离条件（网盘契约 §2）。
-- 不变式：
--   1) 未决状态（reserved / sending / unknown / reconciling）下同一 effect_key 最多一项 —— 防止新旧执行器重复远端写入
--      （网盘契约 §2 的部分唯一约束）；终态（confirmed / failed / cancelled）释放该远端效果，允许后续重新申请。
--   2) sending 必须持有租约，非 sending 不得持有租约（网盘契约 §3.2 领取、§3.3 发送前）。
--   3) execution_generation 为执行代次：0 表示尚未领取，尝试记录要求 > 0（网盘契约 §3.2、§3.4）。
--   4) input_digest 必须是 sha256:<64 位小写十六进制>；receipt_ref 只保存受限引用，
--      真实分享链接与提取码不进幂等键明文、普通日志、报告或 UI 错误（网盘契约 §2）。
--   5) route_generation 记录发起写入时的路由代次，与 resource_execution_routes.generation 对照，跨代写入不得放行
--      （网盘契约 §1.1、§4.2）。
--   6) account_id / target_id 为多态引用（存储账号 ID、分发目标 ID 等），不建外键以免绑定单一来源类型。
CREATE TABLE resource_external_operations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_key text NOT NULL UNIQUE,
    effect_key text NOT NULL,
    action text NOT NULL,
    owner text NOT NULL,
    route_generation bigint NOT NULL CHECK (route_generation > 0),
    account_id uuid,
    target_id uuid,
    input_digest text NOT NULL CHECK (input_digest ~ '^sha256:[0-9a-f]{64}$'),
    decision_id text,
    state text NOT NULL DEFAULT 'reserved'
        CHECK (state IN ('reserved','sending','unknown','reconciling','confirmed','failed','cancelled')),
    execution_generation bigint NOT NULL DEFAULT 0 CHECK (execution_generation >= 0),
    lease_token uuid,
    lease_expires_at timestamptz,
    provider_task_id text,
    receipt_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receipt_ref) = 'object'),
    verified_at timestamptz,
    last_error_code text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- 租约不变量：进入 sending 必须持有有效租约；其余状态允许持有或释放租约
    -- （领取阶段在 reserved 上分配租约，unknown/reconciling 阶段租约自然到期，均属合法状态机）。
    CHECK (state <> 'sending' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
-- 远端效果互斥：未决状态下同一 effect_key 只能有一条，杜绝新旧执行器重复写入同一远端目标（网盘契约 §2）。
CREATE UNIQUE INDEX resource_external_operations_effect_pending_idx
    ON resource_external_operations (effect_key)
    WHERE state IN ('reserved','sending','unknown','reconciling');
-- 查询同一远端效果的全部历史记录与状态（含终态），用于对账与人工核对（网盘契约 §2、§3.5）。
CREATE INDEX resource_external_operations_effect_state_idx
    ON resource_external_operations (effect_key, state);
-- 调度顺序：按状态取最旧待处理记录，决定领取与回收顺序（网盘契约 §3.2 领取）。
CREATE INDEX resource_external_operations_state_updated_idx
    ON resource_external_operations (state, updated_at);
-- 由分发目标反查共用操作（网盘契约 §2 第 3 行：分发目标操作 UUID 映射到共用操作 ID）。
CREATE INDEX resource_external_operations_target_idx
    ON resource_external_operations (target_id);
-- 由授权判定决定回查操作（网盘契约 §1.1 的 decisionId）。
CREATE INDEX resource_external_operations_decision_idx
    ON resource_external_operations (decision_id);

-- 操作尝试：共用操作的逐次发送记录，只追加不覆盖（网盘契约 §2 第 3 行）。
-- 身份键：id；唯一键：(operation_id, execution_generation, attempt_no)。
-- 不变式：attempt_no 从 1 递增；execution_generation 与 resource_external_operations.execution_generation 对齐，
--   过期 Worker 只能追加迟到证据、不能推进目标（网盘契约 §3.4、§3.6）；
--   response_summary / remote_ref / verification 只保存有限摘要与受限引用，不复制完整远端响应或明文提取码
--   （网盘契约 §2）；source_type + task_id 把来源队列或分发目标映射到共用操作 ID（网盘契约 §2 第 3 行）。
CREATE TABLE resource_operation_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id uuid NOT NULL REFERENCES resource_external_operations(id) ON DELETE CASCADE,
    execution_generation bigint NOT NULL CHECK (execution_generation > 0),
    attempt_no integer NOT NULL CHECK (attempt_no > 0),
    source_type text,
    task_id text,
    request_digest text,
    response_summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(response_summary) = 'object'),
    error_code text,
    error_class text,
    remote_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(remote_ref) = 'object'),
    verification jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(verification) = 'object'),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    UNIQUE (operation_id, execution_generation, attempt_no)
);
-- 按操作回看逐次尝试的时间线（网盘契约 §2、§3.5）。
CREATE INDEX resource_operation_attempts_operation_started_idx
    ON resource_operation_attempts (operation_id, started_at DESC);
-- 由来源队列任务反查共用操作与尝试（网盘契约 §2 第 3 行：(source_type, task_id) 映射）。
CREATE INDEX resource_operation_attempts_source_task_idx
    ON resource_operation_attempts (source_type, task_id);
