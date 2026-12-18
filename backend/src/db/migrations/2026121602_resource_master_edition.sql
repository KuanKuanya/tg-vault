-- 主档 / 发行版本 / 绑定 + 阶段指针（主档·发行版本·绑定）
-- 依赖：resource_candidates、resource_asset_sets 已存在（见基线 schema 与既有迁移）。
-- 说明：本文件为纯追加迁移，不删除、不放宽既有约束，不改写历史数据。

-- 主档（作品）：稳定身份键 master_key 唯一且创建后不变；version 单调递增，作为合并/拆分写接口的 expectedVersion。
-- 不变式：status = 'merged' 当且仅当 merged_into_id 非空；主档不得指向自身（合并禁止自指，成环由服务层锁序校验）。
CREATE TABLE resource_masters (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    master_key text NOT NULL CHECK (btrim(master_key) <> ''),
    title text NOT NULL,
    normalized_title text NOT NULL,
    resource_type text NOT NULL,
    category text,
    release_year integer,
    aliases jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(aliases) = 'array'),
    status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','merged','hidden','archived')),
    merged_into_id uuid REFERENCES resource_masters(id),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by_type text NOT NULL DEFAULT 'rule'
        CHECK (created_by_type IN ('rule','ai','manual','import')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (master_key),
    CHECK ((status = 'merged') = (merged_into_id IS NOT NULL)),
    CHECK (merged_into_id IS NULL OR merged_into_id <> id)
);

-- 发行版本：主档内可独立展示/分发/核验的一版（如 1080P 国语版、4K 国语版）。
-- 不变式：(master_id, edition_key) 唯一；(id, master_id) 唯一，供绑定表组合外键校验 edition 归属同一 master。
CREATE TABLE resource_editions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    master_id uuid NOT NULL REFERENCES resource_masters(id) ON DELETE CASCADE,
    edition_key text NOT NULL CHECK (btrim(edition_key) <> ''),
    label text NOT NULL,
    media_kind text NOT NULL DEFAULT 'GENERIC'
        CHECK (media_kind IN ('GENERIC','VIDEO','DOCUMENT','IMAGE_GALLERY','ARCHIVE','MIXED')),
    quality text,
    language text,
    subtitle text,
    cut text,
    update_status text NOT NULL DEFAULT 'unknown'
        CHECK (update_status IN ('ongoing','completed','paused','stale','unknown')),
    episode_count integer CHECK (episode_count IS NULL OR episode_count >= 0),
    latest_episode integer CHECK (latest_episode IS NULL OR latest_episode >= 0),
    episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(episodes) = 'array'),
    missing_episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(missing_episodes) = 'array'),
    last_episode_at timestamptz,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (master_id, edition_key),
    UNIQUE (id, master_id)
);
CREATE INDEX resource_editions_update_idx
    ON resource_editions (master_id, update_status);

-- 绑定：把候选片段归属到某个发行版本（一条消息可拆多部作品，用 scope_key 区分）。
-- 不变式：edition_id 必填且不得为空；组合外键保证 edition 与 master 一致；同一发行版本内活动 PRIMARY 按 scope_key 唯一。
CREATE TABLE resource_master_bindings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    master_id uuid NOT NULL REFERENCES resource_masters(id) ON DELETE CASCADE,
    edition_id uuid NOT NULL,
    candidate_id uuid NOT NULL REFERENCES resource_candidates(id) ON DELETE CASCADE,
    binding_kind text NOT NULL
        CHECK (binding_kind IN ('PRIMARY','VARIANT','EPISODE','COLLECTION_MEMBER','PARTIAL','DUPLICATE_CANDIDATE')),
    scope_key text NOT NULL DEFAULT 'default',
    confidence numeric(5,4),
    reason_code text,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    state text NOT NULL DEFAULT 'suggested'
        CHECK (state IN ('suggested','active','rejected','superseded')),
    decided_by text,
    decided_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (candidate_id, edition_id, binding_kind, scope_key),
    CONSTRAINT resource_master_bindings_edition_id_master_id_fkey
        FOREIGN KEY (edition_id, master_id)
        REFERENCES resource_editions(id, master_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX resource_master_bindings_active_primary_idx
    ON resource_master_bindings (edition_id, scope_key)
    WHERE state = 'active' AND binding_kind = 'PRIMARY';
CREATE INDEX resource_master_bindings_master_idx
    ON resource_master_bindings (master_id, state);
CREATE INDEX resource_master_bindings_candidate_idx
    ON resource_master_bindings (candidate_id, state);
CREATE INDEX resource_master_bindings_edition_idx
    ON resource_master_bindings (edition_id, master_id);

-- 重复聚类：候选/图片/文件层面的重复线索聚类，仅记录证据与状态，不改写候选归属。
-- 不变式：cluster_kind 与 signal 为固定枚举；state 记录处置结论；证据只追加不覆盖。
CREATE TABLE resource_duplicate_clusters (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    cluster_kind text NOT NULL CHECK (cluster_kind IN ('CANDIDATE','IMAGE','FILE')),
    signal text NOT NULL CHECK (signal IN ('LINK','CONTENT_HASH','TEXT','PHASH','EMBEDDING','MANUAL','MIXED')),
    state text NOT NULL DEFAULT 'open'
        CHECK (state IN ('open','confirmed','dismissed','split')),
    score numeric(6,4),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    created_by_type text NOT NULL DEFAULT 'rule'
        CHECK (created_by_type IN ('rule','ai','manual')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 聚类成员（多态）：同一聚类内允许不同类型的成员，主键为 (cluster_id, member_type, member_id)。
-- 不变式：member_id 为跨表引用，由服务层保证类型一致；角色固定为 PRIMARY/DUPLICATE/VARIANT/RELATED。
CREATE TABLE resource_duplicate_cluster_members (
    cluster_id uuid NOT NULL REFERENCES resource_duplicate_clusters(id) ON DELETE CASCADE,
    member_type text NOT NULL CHECK (member_type IN ('CANDIDATE','IMAGE_USAGE','IMAGE_BLOB','FILE','MASTER')),
    member_id uuid NOT NULL,
    role text NOT NULL DEFAULT 'CANDIDATE'
        CHECK (role IN ('PRIMARY','DUPLICATE','VARIANT','RELATED')),
    score numeric(6,4),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (cluster_id, member_type, member_id)
);
CREATE INDEX resource_duplicate_cluster_members_member_idx
    ON resource_duplicate_cluster_members (member_type, member_id);

-- 资产集扩展（仅追加）：新增发行版本归属与内容形态，并为阶段/交付/线上指针提供可组合引用的唯一键。
-- 不变式：历史未匹配资产的 edition_id 保持为空并列入异常清单；保留既有 UNIQUE(candidate_id, version)
-- 与 resource_asset_sets_current_idx（每候选仅一条 is_current）不变。
ALTER TABLE resource_asset_sets
    ADD COLUMN edition_id uuid,
    ADD COLUMN content_kind text NOT NULL DEFAULT 'DOCUMENT',
    ADD CONSTRAINT resource_asset_sets_edition_id_fkey
        FOREIGN KEY (edition_id) REFERENCES resource_editions(id) ON DELETE SET NULL,
    ADD CONSTRAINT resource_asset_sets_content_kind_check
        CHECK (content_kind IN ('DOCUMENT','IMAGE_GALLERY','VIDEO','ARCHIVE','MIXED')),
    ADD CONSTRAINT resource_asset_sets_edition_id_id_key UNIQUE (edition_id, id),
    ADD CONSTRAINT resource_asset_sets_edition_id_id_kind_key UNIQUE (edition_id, id, kind);

-- 阶段指针：每个发行版本每种加工阶段指向当前生效的资产集。
-- 不变式：主键 (edition_id, kind)；三列外键同时校验资产集归属与种类；version 单调递增供乐观并发。
CREATE TABLE resource_asset_heads (
    edition_id uuid NOT NULL REFERENCES resource_editions(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('ORIGINAL','CLEANED','BRANDED')),
    asset_set_id uuid NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (edition_id, kind),
    CONSTRAINT resource_asset_heads_edition_id_asset_set_id_kind_fkey
        FOREIGN KEY (edition_id, asset_set_id, kind)
        REFERENCES resource_asset_sets(edition_id, id, kind) ON DELETE RESTRICT
);
CREATE INDEX resource_asset_heads_asset_set_idx
    ON resource_asset_heads (asset_set_id);

-- 交付选择：站点为某发行版本显式选定的一版资产，是交付计划与线上引用的来源。
-- 不变式：主键 (site_key, edition_id)；两列外键校验资产集归属；manifest_digest 固定当时选版的完整清单摘要。
CREATE TABLE resource_delivery_selections (
    site_key text NOT NULL,
    edition_id uuid NOT NULL REFERENCES resource_editions(id) ON DELETE CASCADE,
    asset_set_id uuid NOT NULL,
    manifest_digest text NOT NULL,
    policy_revision_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (site_key, edition_id),
    CONSTRAINT resource_delivery_selections_edition_id_asset_set_id_fkey
        FOREIGN KEY (edition_id, asset_set_id)
        REFERENCES resource_asset_sets(edition_id, id) ON DELETE RESTRICT
);
CREATE INDEX resource_delivery_selections_asset_set_idx
    ON resource_delivery_selections (asset_set_id);

-- 线上入口快照：每次发布为绑定保存的完整入口集合，线上视图读取绑定 applied_revision 所对应的集合。
-- 不变式：主键 (binding_id, publish_revision, source_key)；publish_revision 由绑定行内递增分配；
-- binding_id 指向 Halo 发布绑定表（不在本迁移范围内），故此处不建立外键，避免跨迁移顺序依赖。
CREATE TABLE resource_publication_items (
    binding_id uuid NOT NULL,
    publish_revision bigint NOT NULL CHECK (publish_revision > 0),
    source_key text NOT NULL,
    edition_id uuid NOT NULL,
    asset_set_id uuid,
    manifest_digest text,
    share_ref text,
    share_revision bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, publish_revision, source_key),
    CONSTRAINT resource_publication_items_edition_id_asset_set_id_fkey
        FOREIGN KEY (edition_id, asset_set_id)
        REFERENCES resource_asset_sets(edition_id, id) ON DELETE RESTRICT
);
CREATE INDEX resource_publication_items_edition_idx
    ON resource_publication_items (edition_id);
CREATE INDEX resource_publication_items_asset_set_idx
    ON resource_publication_items (asset_set_id) WHERE asset_set_id IS NOT NULL;
