-- M3 运维事件台账、操作收据与指标快照（工作台契约 §4 异常中心、§7.1 查询契约；总方案 §12.2/§12.3/§12.5）。
-- 依据：工作台契约 §4.1「按站点、故障类型、受影响依赖、稳定账号或来源标识、受影响动作及同一故障周期聚合」、
--   §4.2「修复后逐项复查授权及目标」、§7.1「作业、工单和操作记录通过内部关联 ID 查询」、
--   §7.2「重复点击返回原收据，断线先查原操作」；总方案 §12.3 指标与告警、§12.5 异常处置与恢复验证。
-- 仅前向追加：不修改既有表定义、不改写历史数据、不新增触发器；全部语句可在单事务内执行
-- （不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
-- 关系说明：事件是跨领域的只读聚合台账，不建指向各领域表的外键——
--   scope_type/scope_id 为多态引用，由服务层保证指向同一领域对象；
--   这样分享失效、断更提醒、磁盘高水位、发布失败等不同来源的异常可以按同一根因合并成一个事件，
--   而不会为每条消息制造独立红点（工作台契约 §4.1）。

-- 运维事件：按根因聚合的异常事实记录。
-- 身份键：id；聚合键：fingerprint（同一故障周期的稳定指纹）。
-- 不变式：
--   1) 同一 fingerprint 在未关闭状态下最多一条事件；故障恢复后再次发生则开启新周期
--      （recovery_cycle + 1），并用 previous_incident_id 关联上一周期（工作台契约 §4.1）。
--   2) state 只承载处置流程（待处理→已接手→处理中→待验证→已恢复），不是业务状态机；
--      业务状态仍由各领域表持有（工作台契约 §4.1）。
--   3) impact_summary 只存聚合计数与分类，不存凭据、完整分享链接或提取码（总方案 §16.1）。
--   4) 未确认恢复不得写成已恢复：state='recovered' 必须带 recovered_at 与恢复证据引用。
CREATE TABLE resource_operation_incidents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fingerprint text NOT NULL,
    incident_key text NOT NULL,
    site_key text NOT NULL DEFAULT 'default',
    stage text NOT NULL,
    category text NOT NULL,
    severity text NOT NULL DEFAULT 'warn'
        CHECK (severity IN ('info','warn','critical')),
    state text NOT NULL DEFAULT 'open'
        CHECK (state IN ('open','acknowledged','handling','verifying','recovered','closed')),
    title text NOT NULL,
    reason_code text NOT NULL,
    reason_detail text,
    impact_summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(impact_summary) = 'object'),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    recovery_cycle integer NOT NULL DEFAULT 1 CHECK (recovery_cycle >= 1),
    previous_incident_id uuid REFERENCES resource_operation_incidents(id) ON DELETE SET NULL,
    owner text,
    next_check_at timestamptz,
    deadline_at timestamptz,
    acknowledged_by text,
    acknowledged_at timestamptz,
    recovered_by text,
    recovered_at timestamptz,
    recovery_evidence jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(recovery_evidence) = 'object'),
    handover_note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (state <> 'recovered' OR recovered_at IS NOT NULL),
    CHECK (btrim(fingerprint) <> ''),
    CHECK (btrim(reason_code) <> '')
);
-- 未关闭周期内同一根因只保留一个事件（工作台契约 §4.1「重新发现同一未解决故障时更新原事件」）。
CREATE UNIQUE INDEX resource_operation_incidents_open_fingerprint_idx
    ON resource_operation_incidents (fingerprint)
    WHERE state IN ('open','acknowledged','handling','verifying');
-- 工作台首屏排序：按严重程度与最近发生时间取最紧急的待办。
CREATE INDEX resource_operation_incidents_state_severity_idx
    ON resource_operation_incidents (state, severity, last_seen_at DESC);
-- 按站点与环节过滤（工作台契约 §2.1 站点范围筛选）。
CREATE INDEX resource_operation_incidents_site_stage_idx
    ON resource_operation_incidents (site_key, stage);
-- 事件成员：受影响对象清单，用于「影响几部作品」并可下钻到明细。
CREATE TABLE resource_operation_incident_members (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    incident_id uuid NOT NULL REFERENCES resource_operation_incidents(id) ON DELETE CASCADE,
    scope_type text NOT NULL,
    scope_id uuid,
    scope_ref text NOT NULL DEFAULT '',
    impact_kind text NOT NULL DEFAULT 'affected'
        CHECK (impact_kind IN ('affected','delayed','unavailable','blocked','info')),
    detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    UNIQUE (incident_id, scope_type, scope_ref)
);
CREATE INDEX resource_operation_incident_members_incident_idx
    ON resource_operation_incident_members (incident_id);
CREATE INDEX resource_operation_incident_members_scope_idx
    ON resource_operation_incident_members (scope_type, scope_id);

-- 操作收据：页面发起的处置动作的受理凭据，支持离开后凭原收据继续查看进度
-- （工作台契约 §7.1「GET /api/resource-operations/actions/{id}」与 §7.2「重复点击返回原收据」）。
-- 身份键：id；幂等键：receipt_key（UNIQUE）。
-- 不变式：
--   1) receipt_key 由调用方按「动作 + 目标 + 业务幂等键」生成，重复提交返回同一收据；
--   2) state='unknown' 表示结果未知，不得当作成功（总方案 §10.5「结果未知」单列不算失败可重发）；
--   3) request_summary / result_summary 只保存脱敏摘要与受限引用，不复制完整远端响应或明文提取码。
CREATE TABLE resource_operation_action_receipts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_key text NOT NULL UNIQUE,
    incident_id uuid REFERENCES resource_operation_incidents(id) ON DELETE SET NULL,
    scope_type text NOT NULL,
    scope_id uuid,
    action_code text NOT NULL,
    state text NOT NULL DEFAULT 'accepted'
        CHECK (state IN ('accepted','running','succeeded','failed','partial','unknown','cancelled')),
    request_id text,
    idempotency_key text,
    actor text NOT NULL,
    request_summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(request_summary) = 'object'),
    result_summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(result_summary) = 'object'),
    affected_count integer NOT NULL DEFAULT 0 CHECK (affected_count >= 0),
    succeeded_count integer NOT NULL DEFAULT 0 CHECK (succeeded_count >= 0),
    failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    pending_count integer NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
    next_check_at timestamptz,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (btrim(receipt_key) <> '')
);
CREATE INDEX resource_operation_action_receipts_state_idx
    ON resource_operation_action_receipts (state, updated_at DESC);
CREATE INDEX resource_operation_action_receipts_incident_idx
    ON resource_operation_action_receipts (incident_id);

-- 指标快照：按天固化的业务与技术指标分母，避免看板每次全表重算导致口径漂移
-- （总方案 §12.3「概览与下钻使用同一统计时点和权限范围」）。
-- 身份键：id；唯一键：(snapshot_date, metric_key, scope_key)。
-- 不变式：value 必须可空——未知数量记 NULL，不允许用 0 冒充「没有问题」
-- （工作台契约 §2.2「无法确认的数量显示未知，禁止填 0」）。
CREATE TABLE resource_operational_metric_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    snapshot_date date NOT NULL,
    metric_key text NOT NULL,
    scope_key text NOT NULL DEFAULT 'global',
    value numeric(18,6),
    numerator bigint,
    denominator bigint,
    unit text,
    data_status text NOT NULL DEFAULT 'fresh'
        CHECK (data_status IN ('fresh','stale','unavailable','disabled')),
    detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
    computed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (snapshot_date, metric_key, scope_key)
);
CREATE INDEX resource_operational_metric_snapshots_date_idx
    ON resource_operational_metric_snapshots (snapshot_date DESC, metric_key);
