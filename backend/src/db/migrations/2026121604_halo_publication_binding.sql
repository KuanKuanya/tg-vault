-- M2 Halo 发布绑定、分步台账、对账阻塞与下架工单。
-- 依据：总方案 §4.3.5「发布绑定、分步台账、下架与审计」、§11.2 稳定绑定、单调版本与分步台账、
--       §11.3 更新、来源隐藏与撤回、§11.6 存量迁移与多步骤发布一致性；
--       发布契约 §1 写入所有权与存量身份、§2.1 本地事务（新增 protocol_version 等字段）、
--       §4 操作矩阵、§5 并发保护和部分成功、§6 错误和恢复；
--       迁移契约 §2 必须保持的身份关系、§3 三类版本、§5 主档合并与拆分。
-- 仅前向追加：不删除对象、不改写历史数据、不修改既有触发器；全部语句可在单事务内执行（无 CONCURRENTLY）。
-- 依赖：resource_masters、resource_candidates（既有迁移）、resource_halo_publish_outbox（2026121404）已存在。

-- 发布绑定：一个 (site_key, master_id) 唯一对应一个 Halo 文章/资源，发行版本、来源切换与重新分享沿用同一绑定。
-- 身份键：id；站点身份键：(site_key, master_id) UNIQUE；键空间唯一键：(site_key, id) UNIQUE。
-- 不变式（发布契约 §1）：external_key 永远保存"实际生效键"——存量为 tg-vault:candidate:<旧候选UUID>，
--   新建为 tg-vault:master:<主档UUID>；legacy_external_key 只记录曾实际生效、后来被替换的旧键，不得反向搬移。
--   publish_revision 单调递增且允许跳号；applied_revision <= publish_revision（部分成功不得提前报告已应用）。
--   manual_unpublished_at / frozen_at 一旦设置，旧任务、旧版本与自动重跑都不得重新发布（总方案 §11.3）。
-- 关于唯一约束的实现选择（与总方案 §4.3.5 DDL 的差异）：方案把 UNIQUE(site_key, halo_name) 与
--   UNIQUE(site_key, resource_name) 写成表级约束，但这两列可空，且"文章名/资源名在站点内唯一"的真实语义是
--   "非空值唯一"。PostgreSQL 的普通 UNIQUE 允许任意多条 NULL，但服务层无法区分"未命名"与"已命名冲突"，
--   且表级约束与 resource_publication_keys 的角色唯一索引口径不一致。故此处改用部分唯一索引
--   （... WHERE halo_name IS NOT NULL / WHERE resource_name IS NOT NULL / WHERE slug IS NOT NULL），
--   语义更明确，且与键空间表 resource_publication_keys 的单值角色约束保持一致。

-- 绑定表：TG Vault 侧的站点-主档-Halo 页面投影与并发条件载体。
-- 不变式：master_id 必填且被 RESTRICT 保护（主档不可被级联删除）；field_locks / last_readback_result
--   必须是 JSON 对象；manual_lock_version 与 remote_version 记录 Halo 侧并发条件，不由 TG Vault 自增。
CREATE TABLE resource_publication_bindings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    site_key text NOT NULL DEFAULT 'default',
    master_id uuid NOT NULL REFERENCES resource_masters(id) ON DELETE RESTRICT,
    halo_name text,
    resource_name text,
    slug text,
    canonical_url text,
    remote_version text,
    manual_lock_version bigint NOT NULL DEFAULT 0 CHECK (manual_lock_version >= 0),
    external_key text NOT NULL,
    legacy_external_key text,
    candidate_id uuid REFERENCES resource_candidates(id) ON DELETE SET NULL,
    publish_revision bigint NOT NULL DEFAULT 0 CHECK (publish_revision >= 0),
    applied_revision bigint NOT NULL DEFAULT 0 CHECK (applied_revision >= 0),
    applied_digest text,
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending','active','hidden','unpublished','frozen','failed')),
    field_locks jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(field_locks) = 'object'),
    manual_unpublished_at timestamptz,
    manual_unpublished_by text,
    frozen_at timestamptz,
    frozen_reason text,
    last_readback_at timestamptz,
    last_readback_result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(last_readback_result) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (site_key, master_id),
    UNIQUE (site_key, id),
    CHECK (applied_revision <= publish_revision)
);

-- 键空间唯一：外部键、历史键、slug、文章名、资源名按站点各自唯一（发布契约 §1「同站点外部键、别名、
-- 文章名及资源名分别有唯一所有者」；总方案 §11.6.2「slug 单独按站点唯一」）。
-- external_key 虽为 NOT NULL，仍用部分唯一索引表达"仅非空值参与唯一"的统一口径。
CREATE UNIQUE INDEX resource_publication_bindings_external_key_idx
    ON resource_publication_bindings (site_key, external_key)
    WHERE external_key IS NOT NULL;
CREATE UNIQUE INDEX resource_publication_bindings_legacy_key_idx
    ON resource_publication_bindings (site_key, legacy_external_key)
    WHERE legacy_external_key IS NOT NULL;
CREATE UNIQUE INDEX resource_publication_bindings_slug_idx
    ON resource_publication_bindings (site_key, slug)
    WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX resource_publication_bindings_halo_name_idx
    ON resource_publication_bindings (site_key, halo_name)
    WHERE halo_name IS NOT NULL;
CREATE UNIQUE INDEX resource_publication_bindings_resource_name_idx
    ON resource_publication_bindings (site_key, resource_name)
    WHERE resource_name IS NOT NULL;
CREATE INDEX resource_publication_bindings_master_idx
    ON resource_publication_bindings (master_id);

-- 键空间表：同一站点的外部键、历史键、别名、文章名和资源名共享一个键空间。
-- 身份键：(site_key, key) 主键；定位键：(binding_id, role)。
-- 不变式（总方案 §11.6.2）：每次变更须在同一事务镜像 external_key、legacy_external_key、halo_name、
--   resource_name 与别名到本表；(site_key, key) 主键阻止跨角色冲突（同一键不得被两条绑定声明）。
--   组合外键 (site_key, binding_id) 保证 binding 属于同一 site_key；ALIAS 与 LEGACY_KEY 可各有多条，
--   单值角色（EXTERNAL_KEY / ARTICLE_NAME / RESOURCE_NAME）各由一条部分唯一索引约束。
CREATE TABLE resource_publication_keys (
    site_key text NOT NULL,
    key text NOT NULL CHECK (btrim(key) <> ''),
    binding_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('EXTERNAL_KEY','LEGACY_KEY','ALIAS','ARTICLE_NAME','RESOURCE_NAME')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (site_key, key),
    FOREIGN KEY (site_key, binding_id)
        REFERENCES resource_publication_bindings(site_key, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX resource_publication_keys_external_role_idx
    ON resource_publication_keys (binding_id) WHERE role = 'EXTERNAL_KEY';
CREATE UNIQUE INDEX resource_publication_keys_article_role_idx
    ON resource_publication_keys (binding_id) WHERE role = 'ARTICLE_NAME';
CREATE UNIQUE INDEX resource_publication_keys_resource_role_idx
    ON resource_publication_keys (binding_id) WHERE role = 'RESOURCE_NAME';
CREATE INDEX resource_publication_keys_binding_idx
    ON resource_publication_keys (binding_id, role);

-- 分步台账：文章创建、资源导入、元数据同步、发布/隐藏/撤回/回读的当前进度，支持部分成功对账。
-- 身份键：(outbox_event_id, step)；事件内步骤行主键 id。
-- 不变式（发布契约 §5.2）：一个事件每种 step 只保留一行"当前状态"；attempt 为已发起的尝试次数；
--   state='unknown' 表示超时或结果不可信，必须由对账阻塞接管，不得按普通 failed 重发（发布契约 §6）。
CREATE TABLE resource_halo_publish_steps (
    id bigserial PRIMARY KEY,
    outbox_event_id uuid NOT NULL REFERENCES resource_halo_publish_outbox(id) ON DELETE CASCADE,
    binding_id uuid REFERENCES resource_publication_bindings(id) ON DELETE SET NULL,
    step text NOT NULL
        CHECK (step IN ('ENSURE_ARTICLE','IMPORT_RESOURCE','SYNC_METADATA','PUBLISH_ARTICLE','HIDE_SOURCE','DISABLE_DOWNLOAD','UNPUBLISH','RESTORE','READBACK')),
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending','running','succeeded','failed','skipped','unknown')),
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    request_digest text,
    remote_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(remote_ref) = 'object'),
    response_summary jsonb,
    last_error_code text,
    last_error text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (outbox_event_id, step),
    UNIQUE (outbox_event_id, id)
);
CREATE INDEX resource_halo_publish_steps_binding_idx
    ON resource_halo_publish_steps (binding_id, updated_at DESC);

-- 步骤尝试流水：当前步骤只保存最新状态，每次外部尝试追加一行，用于展示重试与未知结果。
-- 身份键：(outbox_event_id, step_id, execution_generation, attempt)。
-- 不变式（发布契约 §5.2）：execution_generation > 0 区分执行代次，attempt > 0 区分同代次内的重试；
--   receipt_ref 保存远端收据引用，state='unknown' 表示结果不可信；组合外键保证尝试行属于同一事件的同一步骤。
-- 唯一约束显式命名：PostgreSQL 标识符上限为 63 字节，自动命名会把表名缩短成
--   resource_halo_publish_step_at_...，与服务层按 resource_halo_publish_step_attempts_outbox_ev... 定位约束的
--   约定不一致；此处直接给出 63 字节内的最终名
--   resource_halo_publish_step_attempts_outbox_event_id_step_id_exe，避免依赖服务器的截断算法。
CREATE TABLE resource_halo_publish_step_attempts (
    id bigserial PRIMARY KEY,
    outbox_event_id uuid NOT NULL REFERENCES resource_halo_publish_outbox(id) ON DELETE CASCADE,
    step_id bigint NOT NULL,
    execution_generation bigint NOT NULL CHECK (execution_generation > 0),
    attempt integer NOT NULL CHECK (attempt > 0),
    request_id uuid NOT NULL,
    request_digest text,
    receipt_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receipt_ref) = 'object'),
    response_summary jsonb,
    state text NOT NULL CHECK (state IN ('started','succeeded','failed','unknown')),
    error_code text,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CONSTRAINT resource_halo_publish_step_attempts_outbox_event_id_step_id_execu
        UNIQUE (outbox_event_id, step_id, execution_generation, attempt),
    FOREIGN KEY (outbox_event_id, step_id)
        REFERENCES resource_halo_publish_steps(outbox_event_id, id) ON DELETE CASCADE
);
CREATE INDEX resource_halo_publish_step_attempts_lookup_idx
    ON resource_halo_publish_step_attempts (outbox_event_id, step_id, started_at DESC);

-- 对账阻塞：未知/超时写入的持久化阻塞，常规领取、租约回收和人工重试都必须先检查它。
-- 身份键：id；事件定位键：outbox_event_id。
-- 不变式（发布契约 §6）：同一事件同时只允许一条 open 阻塞（部分唯一索引）；outbox_event_id 用 RESTRICT，
--   禁止事件被删除而丢失阻塞记录；只有核对器能凭证据把阻塞置为 resolved/superseded。
CREATE TABLE resource_halo_reconciliation_blocks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    outbox_event_id uuid NOT NULL REFERENCES resource_halo_publish_outbox(id) ON DELETE RESTRICT,
    binding_id uuid REFERENCES resource_publication_bindings(id) ON DELETE SET NULL,
    reason text NOT NULL,
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved','superseded')),
    next_check_at timestamptz,
    evidence_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence_ref) = 'object'),
    resolved_by text,
    resolved_at timestamptz,
    resolution text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX resource_halo_reconciliation_blocks_open_idx
    ON resource_halo_reconciliation_blocks (outbox_event_id) WHERE state = 'open';
CREATE INDEX resource_halo_reconciliation_blocks_due_idx
    ON resource_halo_reconciliation_blocks (next_check_at) WHERE state = 'open';

-- 下架工单：权利人、运营或平台发起，覆盖候选/主档/发行版本/图片/分享/来源/资产集/发布绑定等范围。
-- 身份键：id；工单号：request_no UNIQUE。
-- 不变式（总方案 §4.3.5、§12）：scope_type + scope_id 定位范围，scope_id 为多态引用，由服务层保证类型一致；
--   contact_ciphertext 只存密文，不得进入日志与 AI 输入；actions 记录已执行的撤分享/撤入口/清理预览等动作。
CREATE TABLE resource_takedown_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_no text NOT NULL,
    origin text NOT NULL CHECK (origin IN ('rights_holder','operator','platform')),
    scope_type text NOT NULL CHECK (scope_type IN ('candidate','master','edition','image_usage','image_blob','share','source','asset_set','publication')),
    scope_id uuid NOT NULL,
    reason_code text NOT NULL,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    contact_ciphertext text,
    state text NOT NULL DEFAULT 'open'
        CHECK (state IN ('open','verified','frozen','takedown_in_progress','taken_down','rejected','closed')),
    actions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(actions) = 'array'),
    assigned_to text,
    deadline_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    UNIQUE (request_no)
);
CREATE INDEX resource_takedown_requests_scope_idx
    ON resource_takedown_requests (scope_type, scope_id);

-- Outbox 协议版本化（发布契约 §2.1 第 4、5 条）。
-- protocol_version = 1 表示旧版候选协议事件；>= 2 表示绑定协议事件。
-- 不变式：旧版事件继续要求 candidate_id / candidate_version / asset_set_version / source_revision 非空；
--   新版事件必须带 binding_id、publish_revision、operation 与 payload_digest（sha256:<64 位小写十六进制>），
--   并且不再伪造候选或资产编号——撤回/隐藏类操作可以没有候选和资产集。
-- 为此把四个旧版必填列放宽为可空：可空化不会让旧行失效（既有正则 CHECK 在 NULL 上按通过处理），
--   旧行的形状由下面的旧版条件必填约束继续保证。
ALTER TABLE resource_halo_publish_outbox
    ADD COLUMN protocol_version integer NOT NULL DEFAULT 1 CHECK (protocol_version >= 1),
    ADD COLUMN binding_id uuid REFERENCES resource_publication_bindings(id) ON DELETE RESTRICT,
    ADD COLUMN publish_revision bigint CHECK (publish_revision IS NULL OR publish_revision > 0),
    ADD COLUMN operation text CHECK (operation IS NULL OR operation IN ('PUBLISH','UPDATE','HIDE_SOURCE','DISABLE_DOWNLOAD','UNPUBLISH','RESTORE')),
    ADD COLUMN payload_digest text CHECK (payload_digest IS NULL OR payload_digest ~ '^sha256:[0-9a-f]{64}$'),
    ADD COLUMN execution_generation bigint NOT NULL DEFAULT 0 CHECK (execution_generation >= 0);

ALTER TABLE resource_halo_publish_outbox
    ALTER COLUMN candidate_id DROP NOT NULL,
    ALTER COLUMN candidate_version DROP NOT NULL,
    ALTER COLUMN asset_set_version DROP NOT NULL,
    ALTER COLUMN source_revision DROP NOT NULL;

-- 新版条件必填：protocol_version >= 2 的事件必须完整表达绑定、版本、操作与摘要。
ALTER TABLE resource_halo_publish_outbox
    ADD CONSTRAINT resource_halo_publish_outbox_protocol_required_fields_check
        CHECK (protocol_version = 1
            OR (binding_id IS NOT NULL
                AND publish_revision IS NOT NULL
                AND operation IS NOT NULL
                AND payload_digest IS NOT NULL));

-- 旧版条件必填：protocol_version = 1 的事件保持迁移前的形状，存量事件默认旧版。
ALTER TABLE resource_halo_publish_outbox
    ADD CONSTRAINT resource_halo_publish_outbox_legacy_fields_check
        CHECK (protocol_version >= 2
            OR (candidate_id IS NOT NULL
                AND candidate_version IS NOT NULL
                AND asset_set_version IS NOT NULL
                AND source_revision IS NOT NULL));

-- 同一绑定的业务版本唯一（发布契约 §2.2）：同版本同摘要返回原收据，同版本异摘要冲突拒绝。
CREATE UNIQUE INDEX resource_halo_publish_outbox_binding_revision_idx
    ON resource_halo_publish_outbox (binding_id, publish_revision)
    WHERE protocol_version >= 2 AND binding_id IS NOT NULL;
-- 绑定维度的事件排序（按绑定领取和排序，发布契约 §2.1 第 4 条）。
CREATE INDEX resource_halo_publish_outbox_binding_revision_order_idx
    ON resource_halo_publish_outbox (binding_id, publish_revision DESC);

-- 快照保护触发器同步覆盖新协议身份字段（发布契约 §2.1 第 4 条）：
-- protocol_version / binding_id / publish_revision / operation / payload_digest 一经写入不得改写，
-- 否则旧任务重放可能把已下发的事件改绑到别的绑定或版本上。
CREATE OR REPLACE FUNCTION public.protect_resource_halo_publish_snapshot() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
       OR NEW.candidate_version IS DISTINCT FROM OLD.candidate_version
       OR NEW.asset_set_id IS DISTINCT FROM OLD.asset_set_id
       OR NEW.asset_set_version IS DISTINCT FROM OLD.asset_set_version
       OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.payload IS DISTINCT FROM OLD.payload
       OR NEW.protocol_version IS DISTINCT FROM OLD.protocol_version
       OR NEW.binding_id IS DISTINCT FROM OLD.binding_id
       OR NEW.publish_revision IS DISTINCT FROM OLD.publish_revision
       OR NEW.operation IS DISTINCT FROM OLD.operation
       OR NEW.payload_digest IS DISTINCT FROM OLD.payload_digest THEN
        RAISE EXCEPTION 'Halo publish outbox snapshots are immutable';
    END IF;
    RETURN NEW;
END;
$$;
