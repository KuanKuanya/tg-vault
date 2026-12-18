-- M6 图片使用关系修订号（总方案 §9.3「图片资产登记与预处理」、§13.6「AI 任务编排」）。
--
-- 背景（真实缺陷）：M5 的 loadAiTargetRevision('image_usage', ...) 直接读
-- resource_image_usages.review_version，但该表（由 2026121614_m6_multisource_images.sql 建立）
-- 从来没有这个列。AI worker 一旦消费 image_usage 目标就会撞上 PostgreSQL 42703
-- （column "review_version" does not exist），整条 M5 推理链路在该目标域上不可用。
--
-- 本迁移补齐「真实可用」的修订号语义，不造假版本：
--   1) review_version：人工复核版本，由数据库触发器在审核/授权发生**实质变更**时 +1；
--   2) 触发器只在实际发生变更时递增（IS DISTINCT FROM 比较新旧值），
--      只改 updated_at 或重复提交相同值都不会误增；
--   3) source_revision_id 不进计数器，但会进入 M5 的修订号字符串：
--      同一张图换了源修订 → 修订号变化 → 旧建议自动变 stale。
--
-- 不变式：
--   1) 全部语句在单一事务内执行（不使用 CREATE INDEX CONCURRENTLY 等事务外语句）；
--   2) 不修改既有迁移，不删除历史数据，不改动既有状态机；
--   3) 所有 CHECK 约束显式命名；
--   4) 全部时间戳 timestamptz NOT NULL DEFAULT now()；
--   5) 可安全重复应用：ADD COLUMN IF NOT EXISTS / DROP CONSTRAINT IF EXISTS /
--      CREATE OR REPLACE FUNCTION / DROP TRIGGER IF EXISTS + CREATE TRIGGER。

-- ---------------------------------------------------------------------------
-- 1) 审核修订号：存量行统一为 1
-- ---------------------------------------------------------------------------
ALTER TABLE resource_image_usages
    ADD COLUMN IF NOT EXISTS review_version integer NOT NULL DEFAULT 1;

ALTER TABLE resource_image_usages
    DROP CONSTRAINT IF EXISTS resource_image_usages_review_version_check;

ALTER TABLE resource_image_usages
    ADD CONSTRAINT resource_image_usages_review_version_check CHECK (review_version > 0);

-- ---------------------------------------------------------------------------
-- 2) 审核/授权变更时递增修订号的触发器
-- ---------------------------------------------------------------------------
-- 为什么用触发器而不是在服务层显式 +1：
--   审核状态、授权范围、采用的分析可能被不同写入路径改动（reviewImageUsage /
--   adoptImageAnalysis / 运维脚本 / 未来的人工订正）。把「实质变更即递增」放在数据库里，
--   才能保证任何写入路径都不会漏增，也不需要每条写入路径都记得改版本号。
--
-- 为什么用 IS DISTINCT FROM：
--   只有旧值与新值**真的不同**才递增。只改 updated_at、重复提交相同的审核状态、
--   或把 authorization_scope 写成等价的 JSON，都不会让修订号漂移，
--   否则每次心跳式更新都会把既有 AI 建议打成 stale。
CREATE OR REPLACE FUNCTION resource_image_usages_bump_review_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.review_state IS DISTINCT FROM OLD.review_state
       OR NEW.approved_analysis_id IS DISTINCT FROM OLD.approved_analysis_id
       OR NEW.authorization_scope IS DISTINCT FROM OLD.authorization_scope THEN
        NEW.review_version := OLD.review_version + 1;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS resource_image_usages_review_version_bump_trg ON resource_image_usages;

CREATE TRIGGER resource_image_usages_review_version_bump_trg
    BEFORE UPDATE ON resource_image_usages
    FOR EACH ROW
    EXECUTE FUNCTION resource_image_usages_bump_review_version();
