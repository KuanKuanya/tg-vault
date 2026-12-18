-- M1 资源核心模型：采集侧（游标、采集任务、不可变快照与修订、解析任务、拆条映射、候选应用水位）。
-- 依据：总方案 §4.3.1 与采集契约 §2、§2.1。
-- 仅前向追加：不修改既有表语义、不删除对象、不改写数据；可在迁移事务内整体回滚。

-- 来源流游标：每个来源、每个采集流（频道/站点栏目/QQ群/贴吧吧/手动批次等）一行。
-- 身份键：(source_id, stream_key)。
-- 不变式：cursor_version 每次成功提交加一；推进游标必须携带预期版本条件（乐观并发控制），
-- 失败方重读后再推进；回退与重放不得倒退水位。
CREATE TABLE resource_source_cursors (
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    stream_key text NOT NULL,
    cursor jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cursor) = 'object'),
    cursor_version bigint NOT NULL DEFAULT 0 CHECK (cursor_version >= 0),
    etag text,
    last_modified text,
    high_watermark jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_id, stream_key)
);

-- 采集任务：一次采集执行的记录。
-- 身份键：id；业务幂等键：idempotency_key（全局唯一）。
-- 不变式：同一来源同一流至多一个 running 任务（部分唯一索引）；state = 'running' 当且仅当持有租约，
-- 旧任务释放租约后才能交接；execution_generation 每次领取递增，防止旧 worker 覆盖新结果。
CREATE TABLE resource_collection_tasks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    stream_key text NOT NULL DEFAULT 'default',
    task_kind text NOT NULL CHECK (task_kind IN ('scheduled','manual','backfill')),
    request_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
    state text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued','running','paused','succeeded','failed','cancelled')),
    execution_generation bigint NOT NULL DEFAULT 1 CHECK (execution_generation > 0),
    lease_token uuid,
    lease_expires_at timestamptz,
    stats jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(stats) = 'object'),
    cursor_before jsonb,
    cursor_after jsonb,
    cursor_version_before bigint,
    cursor_version_after bigint,
    error_code text,
    error_message text,
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (idempotency_key),
    CHECK ((state = 'running') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE UNIQUE INDEX resource_collection_tasks_running_idx
    ON resource_collection_tasks (source_id, stream_key) WHERE state = 'running';

-- 原始快照：内容寻址的可安全共享内容，相同内容只保存一份，可被不同修订引用。
-- 身份键：id；内容寻址键：content_hash（全局唯一，形如 sha256:<64 位小写十六进制>）。
-- 不变式：只放可安全共享的正文、结构与媒体内容标识；来源专属地址、提取码、下载凭据
-- 及私有媒体访问引用不得进入本表，只留在受限来源记录与 evidence_ref。
CREATE TABLE resource_raw_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    content_hash text NOT NULL UNIQUE CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    content_type text,
    title text,
    body text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    media_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(media_refs) = 'array'),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- 原始修订：一条原始消息的实际变化序列（不可变，只追加）。
-- 身份键：id；业务键：(source_id, external_key, revision)，revision 从 1 递增，且仅在一条消息内比较。
-- 不变式：A→B→A 记为 revision 1、2、3，不按内容哈希去重；snapshot_id 指向可复用内容；
-- 有可靠来源顺序时先判序再比较摘要，同序异内容记 SOURCE_ORDER_CONFLICT，不在本表内自动合并。
CREATE TABLE resource_raw_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    raw_content_id uuid REFERENCES resource_raw_contents(id) ON DELETE SET NULL,
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    external_key text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    snapshot_id uuid NOT NULL REFERENCES resource_raw_snapshots(id) ON DELETE RESTRICT,
    origin text NOT NULL CHECK (origin IN ('live','legacy_baseline','confirmed_correction')),
    observation_digest text NOT NULL,
    source_order jsonb,
    evidence_ref uuid,
    captured_at timestamptz NOT NULL,
    parser_version text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_key, revision),
    UNIQUE (source_id, external_key, id)
);
COMMENT ON COLUMN resource_raw_revisions.evidence_ref IS
    '受限字段：指向同来源受限证据（原始 URL、提取码、私有媒体访问引用）。普通查询、导出、模型输入与日志一律不得返回本列。';
CREATE INDEX resource_raw_revisions_source_time_idx
    ON resource_raw_revisions (source_id, captured_at DESC);
CREATE INDEX resource_raw_revisions_snapshot_idx
    ON resource_raw_revisions (snapshot_id);

-- 原始消息头（应用水位）：每条原始消息一行，首次接收即建行。
-- 身份键：(source_id, external_key)。
-- 不变式：latest_revision 为已接收的最新修订号（未接收为 0）；applied_revision 与
-- applied_parse_generation 为已应用到候选的水位（未应用为 0）；desired_parse_generation 为当前目标解析代次。
-- latest_revision > applied_revision 即表示存在待应用内容；预览不推进 applied_* 水位；
-- applied_job_id 记录最近一次应用的解析任务，本表先于 resource_parse_jobs 建立，
-- 由服务在同一事务内校验其归属，不建立外键。
CREATE TABLE resource_raw_heads (
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    external_key text NOT NULL,
    latest_revision integer NOT NULL DEFAULT 0 CHECK (latest_revision >= 0),
    latest_raw_revision_id uuid REFERENCES resource_raw_revisions(id) ON DELETE RESTRICT,
    desired_parse_generation bigint NOT NULL DEFAULT 1 CHECK (desired_parse_generation > 0),
    applied_revision integer NOT NULL DEFAULT 0 CHECK (applied_revision >= 0),
    applied_parse_generation bigint NOT NULL DEFAULT 0 CHECK (applied_parse_generation >= 0),
    applied_job_id uuid,
    mapping_version bigint NOT NULL DEFAULT 1 CHECK (mapping_version > 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_id, external_key)
);

-- 解析任务：与原始快照/修订、游标推进在同一事务落库，由 worker 领取消费，崩溃不漏解析。
-- 身份键：id；业务键：(raw_revision_id, parse_generation)，初次为 1，显式重解析递增。
-- 不变式：parse_generation 标识一次业务解析，execution_generation 标识某个 worker 的一次领取，
-- 二者不得互换；state = 'processing' 当且仅当持有租约；mode = 'preview' 只保存脱敏差异，
-- 不得推进实时水位、入队模型或产生外部操作。
CREATE TABLE resource_parse_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES resource_sources(id) ON DELETE CASCADE,
    raw_revision_id uuid NOT NULL,
    external_key text NOT NULL,
    FOREIGN KEY (source_id, external_key, raw_revision_id)
        REFERENCES resource_raw_revisions(source_id, external_key, id) ON DELETE RESTRICT,
    parser_version text NOT NULL,
    parse_generation bigint NOT NULL DEFAULT 1 CHECK (parse_generation > 0),
    execution_generation bigint NOT NULL DEFAULT 0 CHECK (execution_generation >= 0),
    mode text NOT NULL DEFAULT 'live' CHECK (mode IN ('live','preview')),
    request_id uuid NOT NULL,
    requested_by text NOT NULL,
    reason text,
    input_fingerprint text,
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending','processing','succeeded','failed','dead','superseded')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_expires_at timestamptz,
    result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
    last_error_code text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    UNIQUE (raw_revision_id, parse_generation),
    CHECK ((state = 'processing') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE INDEX resource_parse_jobs_claim_idx
    ON resource_parse_jobs (available_at, created_at)
    WHERE state IN ('pending','failed','processing');

-- 候选片段映射：记录每次解析的拆条与候选的对应关系，历史映射只追加。
-- 身份键：id；业务键：(raw_revision_id, parse_generation, part_key)，一次解析内 part_key 唯一。
-- 不变式：候选 UUID 永不改键；消息插入、移除或交换片段时不得只靠 index 继承他人候选、授权或审核，
-- 新增片段占用旧序号时分配从未使用过的候选键并留下映射；未匹配片段允许 candidate_id 为空，
-- 记为 missing/conflict 交人工确认，不据此自动归并。
CREATE TABLE resource_candidate_parts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id uuid NOT NULL,
    external_key text NOT NULL,
    raw_revision_id uuid NOT NULL REFERENCES resource_raw_revisions(id) ON DELETE RESTRICT,
    parse_generation bigint NOT NULL CHECK (parse_generation > 0),
    part_key text NOT NULL,
    part_index integer NOT NULL CHECK (part_index >= 0),
    candidate_id uuid REFERENCES resource_candidates(id) ON DELETE SET NULL,
    part_digest text NOT NULL,
    mapping_state text NOT NULL DEFAULT 'proposed'
        CHECK (mapping_state IN ('proposed','confirmed','missing','conflict','rejected',
            'matched','created','updated','unchanged','review')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (raw_revision_id, parse_generation, part_key),
    FOREIGN KEY (source_id, external_key, raw_revision_id)
        REFERENCES resource_raw_revisions(source_id, external_key, id) ON DELETE RESTRICT
);
CREATE INDEX resource_candidate_parts_candidate_idx
    ON resource_candidate_parts (candidate_id) WHERE candidate_id IS NOT NULL;

-- 候选应用水位与人工状态：仅追加新列，不改动既有列与既有约束
-- （既有 UNIQUE (source_id, id) 约束 resource_candidates_source_id_id_key 已由 2026121506 建立，此处不重复添加）。
-- 不变式：旧候选允许没有修订引用（applied_raw_revision_id 为空）；
-- locked_fields 记录人工锁定字段，来源新值另存差异，不得覆盖人工值；
-- review_version 每次人工复核加一，用于乐观并发与映射冲突判定。
ALTER TABLE resource_candidates
    ADD COLUMN applied_raw_revision_id uuid REFERENCES resource_raw_revisions(id) ON DELETE RESTRICT,
    ADD COLUMN applied_parse_generation bigint NOT NULL DEFAULT 0 CHECK (applied_parse_generation >= 0),
    ADD COLUMN locked_fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(locked_fields) = 'array'),
    ADD COLUMN review_version bigint NOT NULL DEFAULT 1 CHECK (review_version > 0);
