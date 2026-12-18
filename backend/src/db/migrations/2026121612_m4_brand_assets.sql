-- M4 品牌资产库与通用植入计划（总方案 §4.3.4 / §8.3 / §8.4 / §8.5；M4 阶段交付项
-- 「品牌资产库与版本化免责声明模板」「通用植入计划扩展」「BRANDED 成品校验」）。
-- 仅前向追加：不改写既有迁移、不删除历史数据、不新增触发器；全部语句可在单事务内执行
-- （不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
--
-- 复用优先（不得另起状态机）：
--   1) 植入计划**复用**既有 resource_ad_insertion_plans / resource_ad_insertion_items，
--      只扩列（plan_kind / insert_role / 品牌资产与模板版本 / 渲染哈希 / 校验结果），
--      状态机仍是 WAITING_APPROVAL → APPROVED / STALE / CANCELLED；
--   2) 成品校验结果落在 resource_asset_sets（新增校验列），不另建「校验台账」表；
--   3) 品牌素材的二进制复用既有 files 表，不复制文件元数据。
--
-- 不变式：
--   1) 同一 asset_key 的版本只增不覆盖；同一 asset_key 最多一条 enabled=true（部分唯一索引）；
--   2) 免责声明模板只允许受控占位符，渲染结果不虚构授权（服务层把关，表层只做形状约束）；
--   3) 广告条目与免责声明条目分别记录角色（insert_role），两者不得互相伪装；
--   4) 未通过校验的 BRANDED 成品不得进入分发或发布（服务层阻断，表层记录校验状态）。

-- 品牌资产库：版本化存放广告图片/视频/文案、Logo 与免责声明模板（总方案 §4.3.4）。
-- 角色：AD_IMAGE / AD_VIDEO / AD_TEXT / DISCLAIMER / LOGO。
-- 文本类模板走 content_template（受控占位符）；二进制类素材走 file_id（引用 files 行）。
CREATE TABLE resource_brand_assets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_key text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    role text NOT NULL CHECK (role IN ('AD_IMAGE','AD_VIDEO','AD_TEXT','DISCLAIMER','LOGO')),
    language text NOT NULL DEFAULT 'zh-CN',
    title text,
    content_template text,
    file_id uuid REFERENCES files(id) ON DELETE SET NULL,
    relative_path text,
    file_name text,
    sha256 text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
    mime_type text,
    size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
    scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
    enabled boolean NOT NULL DEFAULT false,
    effective_from timestamptz,
    effective_until timestamptz,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (asset_key, version),
    -- 文本类角色只能带受控模板，二进制类角色只能带文件；LOGO 归入二进制类。
    CHECK (
        (role IN ('DISCLAIMER','AD_TEXT') AND content_template IS NOT NULL AND file_id IS NULL)
        OR (role IN ('AD_IMAGE','AD_VIDEO','LOGO') AND content_template IS NULL AND file_id IS NOT NULL)
    ),
    CHECK (effective_until IS NULL OR effective_from IS NULL OR effective_until > effective_from)
);

-- 启用版本唯一：切换通过「关闭旧版本 + 启用新版本」实现（总方案 §8.3）。
CREATE UNIQUE INDEX resource_brand_assets_active_idx
    ON resource_brand_assets (asset_key)
    WHERE enabled = true;

CREATE INDEX resource_brand_assets_role_idx
    ON resource_brand_assets (role, language, created_at DESC);

-- 通用植入计划：复用既有表并扩列（plan_kind 区分广告植入 / 免责声明植入 / 混合）。
ALTER TABLE resource_ad_insertion_plans
    ADD COLUMN plan_kind text NOT NULL DEFAULT 'AD_INSERT'
        CHECK (plan_kind IN ('AD_INSERT','DISCLAIMER_INSERT','MIXED')),
    ADD COLUMN brand_asset_id uuid REFERENCES resource_brand_assets(id) ON DELETE SET NULL,
    ADD COLUMN brand_asset_version integer CHECK (brand_asset_version IS NULL OR brand_asset_version > 0),
    ADD COLUMN brand_asset_sha256 text CHECK (brand_asset_sha256 IS NULL OR brand_asset_sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN disclaimer_template_version integer
        CHECK (disclaimer_template_version IS NULL OR disclaimer_template_version > 0),
    ADD COLUMN rendered_disclaimer_sha256 text
        CHECK (rendered_disclaimer_sha256 IS NULL OR rendered_disclaimer_sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN target_folder text,
    ADD COLUMN output_set_id uuid REFERENCES resource_asset_sets(id) ON DELETE SET NULL,
    ADD COLUMN validation_state text NOT NULL DEFAULT 'PENDING'
        CHECK (validation_state IN ('PENDING','PASSED','FAILED')),
    ADD COLUMN validation_detail jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(validation_detail) = 'object'),
    ADD COLUMN validated_at timestamptz,
    ADD COLUMN staled_at timestamptz;

-- 免责声明植入计划不需要广告素材集；广告植入计划仍必须有广告素材集。
ALTER TABLE resource_ad_insertion_plans
    ALTER COLUMN ad_asset_set_id DROP NOT NULL;

ALTER TABLE resource_ad_insertion_plans
    ADD CONSTRAINT resource_ad_insertion_plans_plan_kind_binding_check CHECK (
        (plan_kind = 'AD_INSERT' AND ad_asset_set_id IS NOT NULL AND brand_asset_id IS NULL)
        OR (plan_kind = 'DISCLAIMER_INSERT' AND ad_asset_set_id IS NULL AND brand_asset_id IS NOT NULL)
        OR (plan_kind = 'MIXED' AND ad_asset_set_id IS NOT NULL AND brand_asset_id IS NOT NULL)
    );

-- 植入条目：广告与免责声明分别记录角色；免责声明条目来自品牌资产而非既有资产行。
ALTER TABLE resource_ad_insertion_items
    ADD COLUMN insert_role text NOT NULL DEFAULT 'AD' CHECK (insert_role IN ('AD','DISCLAIMER')),
    ADD COLUMN brand_asset_id uuid REFERENCES resource_brand_assets(id) ON DELETE SET NULL,
    ADD COLUMN expected_sha256 text CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$');

ALTER TABLE resource_ad_insertion_items
    ALTER COLUMN source_asset_set_id DROP NOT NULL;

ALTER TABLE resource_ad_insertion_items
    ALTER COLUMN source_asset_id DROP NOT NULL;

ALTER TABLE resource_ad_insertion_items
    ADD CONSTRAINT resource_ad_insertion_items_source_check CHECK (
        (insert_role = 'AD' AND source_asset_set_id IS NOT NULL AND source_asset_id IS NOT NULL)
        OR (insert_role = 'DISCLAIMER' AND brand_asset_id IS NOT NULL)
    );

-- 成品校验结果：未通过校验的 BRANDED 成品不得进入分发或发布（总方案 §8.5）。
ALTER TABLE resource_asset_sets
    ADD COLUMN validation_state text NOT NULL DEFAULT 'PENDING'
        CHECK (validation_state IN ('PENDING','PASSED','FAILED')),
    ADD COLUMN validation_summary jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(validation_summary) = 'object'),
    ADD COLUMN validated_at timestamptz;

CREATE INDEX resource_ad_insertion_plans_validation_idx
    ON resource_ad_insertion_plans (validation_state, updated_at);

CREATE INDEX resource_asset_sets_validation_idx
    ON resource_asset_sets (candidate_id, validation_state)
    WHERE kind = 'BRANDED';

-- 成品清单里的免责声明文件：作为资产行进入 BRANDED 清单（角色与广告素材区分）。
ALTER TABLE resource_assets
    DROP CONSTRAINT resource_assets_role_check;

ALTER TABLE resource_assets
    ADD CONSTRAINT resource_assets_role_check
    CHECK (role = ANY (ARRAY['FILE','COVER','AD_INSERT','DISCLAIMER']));
