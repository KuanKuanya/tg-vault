-- P0-01 多投诉冻结关系：同一范围允许多条有效冻结，每条归属自己的工单。
--
-- 背景：旧模型把「冻结」建模成范围级唯一事实——(scope_type, scope_id) 上只允许一条
-- state='frozen' 记录（resource_freeze_records_active_scope_idx）。同一范围收到第二条
-- 投诉时，第二条工单复用第一条的冻结行；驳回任意一条工单都会连带释放该范围的冻结，
-- 从而解除其它仍然有效的投诉所依赖的冻结事实。
--
-- 本迁移把冻结事实改成「每条投诉工单各自一条」：
--   1) 工单归属的冻结行按 (scope_type, scope_id, takedown_request_id) 唯一；
--      同一范围可以同时存在多条有效冻结，驳回其中一条不得解除其它投诉的冻结；
--   2) 无工单归属（人工/独立冻结）的冻结行仍按 (scope_type, scope_id) 唯一，
--      独立冻结入口继续幂等复用既有记录。
--
-- 不变式：
--   - 全部语句在单一事务内执行（无 CONCURRENTLY、无全表重写）；
--   - 不新增时间列，既有列的时间戳沿用 timestamptz NOT NULL DEFAULT now()；
--   - 只前向追加：删除旧的部分唯一索引并新建等价约束，不改写任何既有迁移文件；
--   - 既有数据无需回填：旧索引保证同一范围至多一条 frozen 行，该行的
--     takedown_request_id 要么指向当时的工单（满足新索引 1），要么为 NULL（满足新索引 2）；
--     迁移后语义不变——它就是「该工单的冻结行」或「该范围的独立冻结行」，
--     因此不需要拆分、改写或删除任何历史冻结事实。

-- 旧的「同一范围至多一条有效冻结」部分唯一索引：与多投诉冻结关系冲突，先行删除。
DROP INDEX IF EXISTS resource_freeze_records_active_scope_idx;

-- 工单归属的冻结行：同一工单在同一范围内至多一条有效冻结；
-- 不同工单各自一条，驳回其中一条不会解除其它投诉的冻结事实。
CREATE UNIQUE INDEX resource_freeze_records_active_request_scope_idx
    ON resource_freeze_records (scope_type, scope_id, takedown_request_id)
    WHERE state = 'frozen' AND takedown_request_id IS NOT NULL;

-- 无工单归属的冻结行：同一范围至多一条（独立冻结入口幂等复用既有记录）。
CREATE UNIQUE INDEX resource_freeze_records_active_standalone_scope_idx
    ON resource_freeze_records (scope_type, scope_id)
    WHERE state = 'frozen' AND takedown_request_id IS NULL;
