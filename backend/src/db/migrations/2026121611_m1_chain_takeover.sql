-- M1 收敛阶段：真实链路接管的前向修正迁移。
-- 依据：总方案 §5.2 统一采集管线、§5.3 外部键规则、§6.1 分层去重、§15.2 浏览器验收门禁。
-- 仅前向追加：不修改既有表语义、不删除对象、不改写数据；可在迁移事务内整体回滚。

-- 采集任务领取索引：调度器按 state + 创建时间顺序领取排队任务并回收过期租约。
CREATE INDEX resource_collection_tasks_claim_idx
    ON resource_collection_tasks (state, created_at)
    WHERE state IN ('queued', 'running');

-- 资产集按发行版本反查：资产指针（resource_asset_heads）与交付选择都按 edition_id 定位。
CREATE INDEX resource_asset_sets_edition_idx
    ON resource_asset_sets (edition_id, kind, version DESC)
    WHERE edition_id IS NOT NULL;

-- 候选按应用修订反查：存量回填与"待应用"筛选需要按修订定位候选。
CREATE INDEX resource_candidates_applied_revision_idx
    ON resource_candidates (applied_raw_revision_id)
    WHERE applied_raw_revision_id IS NOT NULL;

-- 解析任务按来源流观察：运维页按来源与外部键查看解析队列与失败原因。
CREATE INDEX resource_parse_jobs_source_idx
    ON resource_parse_jobs (source_id, external_key, created_at DESC);
