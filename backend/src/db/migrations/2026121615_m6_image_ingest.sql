-- M6 图片入库（总方案 §9.3「图片资产登记与预处理」、§6.5 图片去重）。
--
-- 背景：图片三层（resource_image_blobs / resource_image_usages / resource_image_analyses）
-- 此前只有 Service 函数与单元测试，没有任何生产写入路径。本迁移为使用关系补上
-- 「受控媒体引用」维度，使同一 (source_id, media_ref) 重复入库会被数据库唯一约束挡住
-- （并发安全），而不是只靠应用层先查后写。
--
-- 不变式：
--   1) 全部语句在单一事务内执行（不使用 CONCURRENTLY / CREATE DATABASE 等事务外语句）；
--   2) 不修改既有迁移，不删除历史数据，不改动既有状态机；
--   3) 所有 CHECK 约束显式命名；
--   4) 全部时间戳 timestamptz NOT NULL DEFAULT now()。

-- 受控媒体引用键：本地文件 ID 或上传目录内路径；远端地址只保留摘要（url:<sha256>）。
ALTER TABLE resource_image_usages
    ADD COLUMN media_ref text;

ALTER TABLE resource_image_usages
    ADD CONSTRAINT resource_image_usages_media_ref_check
        CHECK (media_ref IS NULL OR btrim(media_ref) <> '');

-- 同一来源下同一受控媒体引用只允许一条使用关系：重复入库不会产生第二条 usage。
CREATE UNIQUE INDEX resource_image_usages_source_media_ref_uniq
    ON resource_image_usages (source_id, media_ref)
    WHERE source_id IS NOT NULL AND media_ref IS NOT NULL;
