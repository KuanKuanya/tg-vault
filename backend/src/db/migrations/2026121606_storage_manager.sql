-- M3 自动维护阶段：存储治理（StorageManager 侧配额预留、高水位暂停、临时/成品清理与孤立文件扫描）。
--
-- 依据[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
-- - §10.6 存储成本与清理：
--   - 保留策略：临时/成品/原始文件分别按可配置保留期清理，异常与待对账文件保留到对账完成；
--   - 任务预留：取得来源文件清单后先估算临时输入与最坏输出，满足卷/账号预留配额后才领取任务，
--     否则排队或暂停并告警，不能先写满磁盘再失败；
--   - 磁盘高水位：使用率 ≥ 阈值（默认 85%）时暂停新采集/清洗/植入/转码/新分发写入，
--     保留撤回、下架、清理与对账；降回安全线并人工确认前不重新开工；
--   - 孤立文件扫描：定期扫描无资产/usage/版本/任务/分享/保留策略引用的文件，先生成 dry-run 报告再受控清理；
--   - 配置建议：resource_storage_config（保留期、高水位阈值、配额、孤立扫描周期），
--     不绕过 StorageManager 直接删文件（本服务只产出可删清单，不执行文件系统删除）。
-- - §12.2 权限与审计：写操作记录操作者、时间、前后摘要与原因（resource_audit_events）。
-- - §16.2 风险缓解表「磁盘高水位」行：StorageManager 任务前预留与配额、高水位只暂停新写入、
--   不阻塞撤回/下架/清理；清理误删风险行要求删除前引用计数与 dry-run，保护活跃/争议引用。
-- - §16.3 第 7 条（保留期与存储阈值尚未确认）：本迁移中的保留期、阈值、预留额度与清理窗口均为占位默认值。
--
-- 仅前向追加：不修改既有表语义、不删除对象、不改写数据；
-- 全部语句可在单事务内执行（无 CREATE INDEX CONCURRENTLY 等非事务语句）。
-- 外键只指向既有表 resource_asset_sets；其余表之间不建立跨迁移顺序的外键。

-- 存储配置：每个卷一行的治理参数。
-- 身份键：id；业务键：volume_key UNIQUE。
-- 不变式：保留期为正整数；高水位线与安全线都落在 (0,1) 内且安全线严格低于高水位线；
--   total_quota_bytes 为空表示未设置总配额（不按配额拒绝），非空时必须为正；
--   per_task_reservation_bytes 是单任务预留下限估算额度（≥ 0）；
--   version 每次配置变更加一，供乐观并发比较。
CREATE TABLE resource_storage_config (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    volume_key text NOT NULL UNIQUE,
    temp_retention_days integer NOT NULL DEFAULT 3 CHECK (temp_retention_days > 0),
    product_retention_days integer NOT NULL DEFAULT 30 CHECK (product_retention_days > 0),
    raw_retention_days integer NOT NULL DEFAULT 90 CHECK (raw_retention_days > 0),
    high_watermark_ratio numeric(5,4) NOT NULL DEFAULT 0.8500 CHECK (high_watermark_ratio > 0 AND high_watermark_ratio < 1),
    safe_watermark_ratio numeric(5,4) NOT NULL DEFAULT 0.7500 CHECK (safe_watermark_ratio > 0 AND safe_watermark_ratio < 1),
    total_quota_bytes bigint CHECK (total_quota_bytes IS NULL OR total_quota_bytes > 0),
    per_task_reservation_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (per_task_reservation_bytes >= 0),
    cleanup_window_start time NOT NULL DEFAULT '03:00',
    cleanup_window_end time NOT NULL DEFAULT '05:00',
    orphan_scan_interval_days integer NOT NULL DEFAULT 7 CHECK (orphan_scan_interval_days > 0),
    enabled boolean NOT NULL DEFAULT true,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_by text,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (safe_watermark_ratio < high_watermark_ratio)
);

-- 卷观测：磁盘使用的最近一次观测结果与写入闸门状态。
-- 身份键：volume_key。
-- 不变式：used_bytes + available_bytes <= total_bytes（保证占用率口径自洽）；
--   usage_ratio 落在 [0,1]；high_watermark 表示是否已越过高水位线；
--   write_paused 表示新写入闸门已关闭，只暂停新写入，撤回/下架/清理/对账不受影响；
--   越过高水位即暂停，但降回安全线以下不自动恢复，必须人工确认（resume）后才能恢复写入。
CREATE TABLE resource_storage_volumes (
    volume_key text PRIMARY KEY,
    total_bytes bigint NOT NULL CHECK (total_bytes >= 0),
    used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
    available_bytes bigint NOT NULL CHECK (available_bytes >= 0),
    usage_ratio numeric(6,5) NOT NULL CHECK (usage_ratio >= 0 AND usage_ratio <= 1),
    high_watermark boolean NOT NULL DEFAULT false,
    write_paused boolean NOT NULL DEFAULT false,
    paused_reason text,
    paused_at timestamptz,
    last_observed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (used_bytes + available_bytes <= total_bytes)
);

-- 任务预留：领取存储写入任务前的空间占位。
-- 身份键：id；业务幂等键：idempotency_key UNIQUE（重复调用返回既有预留，不重复占用）。
-- 不变式：reserved_bytes 不得超过估算输入与输出之和（估算不足时必须补足，不得少占）；
--   owner_type 限定可预留的任务类别；state 描述预留生命周期（reserved/committed/released/expired）；
--   已 committed 的预留不得释放（已使用的空间必须走清理流程回收）。
CREATE TABLE resource_storage_reservations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    volume_key text NOT NULL,
    owner_type text NOT NULL CHECK (owner_type IN ('collection','processing','distribution','upload','transcode','other')),
    owner_id text NOT NULL,
    estimated_input_bytes bigint NOT NULL DEFAULT 0 CHECK (estimated_input_bytes >= 0),
    estimated_output_bytes bigint NOT NULL DEFAULT 0 CHECK (estimated_output_bytes >= 0),
    reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0),
    state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','committed','released','expired')),
    idempotency_key text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    released_at timestamptz,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (reserved_bytes <= estimated_input_bytes + estimated_output_bytes)
);

-- 清理批次：一次临时/成品/原始文件清理的规划与执行记录。
-- 身份键：id。
-- 不变式：dry_run=true 的批次只是候选清单，不代表已删除任何文件；
--   state='COMPLETED' 必须带 finished_at；skipped_reasons 聚合各排除原因的计数；
--   执行前重新做保护判定，命中保护的对象改为 SKIP 并跳过。
CREATE TABLE resource_storage_cleanup_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope text NOT NULL CHECK (scope IN ('TEMP','PRODUCT','RAW','ALL')),
    volume_key text NOT NULL,
    state text NOT NULL DEFAULT 'PLANNED' CHECK (state IN ('PLANNED','RUNNING','COMPLETED','ABORTED')),
    dry_run boolean NOT NULL DEFAULT true,
    candidate_count integer NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
    candidate_bytes bigint NOT NULL DEFAULT 0 CHECK (candidate_bytes >= 0),
    deleted_count integer NOT NULL DEFAULT 0 CHECK (deleted_count >= 0),
    deleted_bytes bigint NOT NULL DEFAULT 0 CHECK (deleted_bytes >= 0),
    skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
    skipped_reasons jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(skipped_reasons) = 'object'),
    report jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(report) = 'object'),
    actor text,
    reason text,
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (state <> 'COMPLETED' OR finished_at IS NOT NULL)
);

-- 清理条目：批次内的单个文件判定结果。
-- 身份键：id；批次内唯一键：(run_id, path_ref)。
-- 不变式：path_ref 只保存受限引用（sha256:<64hex> 或 file:<id>），不得写入真实磁盘路径；
--   decision='DELETE' 表示可删清单条目（不代表已删除，删除由调用方按 path_ref 执行）；
--   protected_refs 非空的条目不得进入可删清单。
CREATE TABLE resource_storage_cleanup_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES resource_storage_cleanup_runs(id) ON DELETE CASCADE,
    asset_set_id uuid REFERENCES resource_asset_sets(id) ON DELETE CASCADE,
    candidate_id uuid,
    edition_id uuid,
    path_ref text NOT NULL,
    content_digest text,
    size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    kind text NOT NULL CHECK (kind IN ('TEMP','PRODUCT','RAW')),
    decision text NOT NULL DEFAULT 'KEEP' CHECK (decision IN ('DELETE','KEEP','SKIP')),
    skip_reason text,
    protected_refs jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(protected_refs) = 'array'),
    executed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (run_id, path_ref)
);

-- 孤立文件扫描：一次全量引用核对的结果。
-- 身份键：id。
-- 不变式：dry_run 固定为 true（先生成报告再受控清理）；report 至少记录 scanned/orphaned/bytes；
--   orphan_count 与 orphan_bytes 必须与孤立文件条目一致。
CREATE TABLE resource_storage_orphan_scans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    volume_key text NOT NULL,
    state text NOT NULL DEFAULT 'PLANNED' CHECK (state IN ('PLANNED','RUNNING','COMPLETED','ABORTED')),
    dry_run boolean NOT NULL DEFAULT true,
    scanned_file_count integer NOT NULL DEFAULT 0 CHECK (scanned_file_count >= 0),
    orphan_count integer NOT NULL DEFAULT 0 CHECK (orphan_count >= 0),
    orphan_bytes bigint NOT NULL DEFAULT 0 CHECK (orphan_bytes >= 0),
    report jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(report) = 'object'),
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 孤立文件条目：扫描判定为无任何引用的文件。
-- 身份键：id；扫描内唯一键：(scan_id, path_ref)。
-- 不变式：path_ref 只保存受限引用；decision 默认 REPORTED（仅报告），
--   RELEASED 表示已登记释放（由调用方按 path_ref 执行实际删除），KEPT 表示人工保留。
CREATE TABLE resource_storage_orphan_files (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scan_id uuid NOT NULL REFERENCES resource_storage_orphan_scans(id) ON DELETE CASCADE,
    path_ref text NOT NULL,
    size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    content_digest text,
    reason text NOT NULL,
    decision text NOT NULL DEFAULT 'REPORTED' CHECK (decision IN ('REPORTED','RELEASED','KEPT')),
    released_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (scan_id, path_ref)
);

-- 索引：按需补充，不改变任何约束语义。
-- 高水位卷扫描：运营看板与巡检任务按暂停状态取卷。
CREATE INDEX resource_storage_volumes_high_watermark_idx
    ON resource_storage_volumes (high_watermark, write_paused, updated_at DESC);
-- 预留查询：按卷与状态取有效预留（容量核算与过期回收）。
CREATE INDEX resource_storage_reservations_volume_state_idx
    ON resource_storage_reservations (volume_key, state, expires_at);
-- 清理批次列表：按卷与状态取批次。
CREATE INDEX resource_storage_cleanup_runs_volume_state_idx
    ON resource_storage_cleanup_runs (volume_key, state, created_at DESC);
-- 孤立扫描列表：按卷与时间取扫描记录。
CREATE INDEX resource_storage_orphan_scans_volume_time_idx
    ON resource_storage_orphan_scans (volume_key, created_at DESC);
