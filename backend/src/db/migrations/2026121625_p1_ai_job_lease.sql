-- P1-01 统一 AI 版本与租约（总方案 §13.6 AI 辅助、§15.2 通用门禁）。
--
-- 背景：AI 任务的「租约」只有一个到期时间戳，没有租约令牌：
-- 租约过期后任务被别的 worker 重新领取，原 worker 仍然可以把结果与建议写回，
-- 造成同一任务出现两份互相矛盾的结论。
--
-- 本迁移提供：
--   1) resource_ai_jobs 增加 lease_token：领取时生成，写回时做栅栏比对；
--   2) 旧数据（未领取或已终结）保持 lease_token 为 NULL，不影响既有行为。
--
-- 不变式：
--   1) 全部语句在单一事务内执行；
--   2) 时间戳统一 timestamptz NOT NULL DEFAULT now()；
--   3) 不修改既有迁移、不删除历史数据。

ALTER TABLE resource_ai_jobs
    ADD COLUMN IF NOT EXISTS lease_token uuid NULL;

-- 租约栅栏查询：按令牌定位当前持有者。
CREATE INDEX IF NOT EXISTS resource_ai_jobs_lease_token_idx
    ON resource_ai_jobs (lease_token) WHERE lease_token IS NOT NULL;
