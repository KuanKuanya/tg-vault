# 多网盘分发实现级规格与任务拆分

## 1. 适用范围

本文是 `multi-pan-distribution-technical-plan.md` 的实现级补充。它把架构方案拆成可以独立开发、测试和验收的任务，供开发人员或其他 AI 直接执行。

分发基础能力后的自动运营工作按 [自动化资源运营平台总方案](automated-resource-operations-platform-plan.md) 的 M0～M7 排期；[AI 自动运营设计](ai-operations-design.md) 作为 A1 与放行门禁的背景参考。影子评估不得直接改动 `resource_candidates.status`、创建分发计划或投递 Halo。

> **2026-12-16 说明**：§12 的 D-001～D-012 记录已交付/进行中的分发基础能力与历史任务拆分，保留为现状台账；新增设计、执行授权、旧任务接管与后续排期以 [总方案 §15](automated-resource-operations-platform-plan.md) 的 M0～M7 及五份实施契约（`resource-m1-migration-contract.md`、`resource-m1-ingest-contract.md`、`resource-m2-distribution-contract.md`、`resource-m2-halo-contract.md`、`resource-operations-console-contract.md`）为准，不要按旧任务编号排新阶段。

部署阶段暂时使用单台物理机和单节点 Docker Compose。代码按未来多 Worker、多 API 副本和数据库主备的方式设计。应用不得依赖单进程内存状态来保证任务正确性。

第一期范围如下：

- Telegram 来源和人工提交的百度或夸克分享
- 百度、夸克两个目标 Provider
- 同平台远程转存
- 跨平台下载、清洗、广告植入和分片上传
- 文件清单、版本、校验和分享链接
- Halo 多下载来源发布
- 分享健康检查

以下内容不进入第一期：自动识别视频内广告、图片 OCR 清洗、支付会员、跨多站点发布和分布式爬虫集群。

## 2. 开发前必须遵守的仓库规则

- 从 `tg-vault` 根目录工作，复用现有数据库迁移、`pool/query`、任务租约、存储 Provider 和认证中间件。
- 不在 HTTP 请求处理器中执行大文件下载、上传、FFmpeg 或长时间 provider 轮询。
- 不把数据库连接占用在网络 I/O 上。事务只负责领取任务和提交状态。
- 不增加第二套队列、账号、文件索引或分片上传抽象。
- 新增数据库表必须同时更新迁移、schema 快照和恢复验证。
- 新增 API 必须带输入校验、权限校验、幂等行为、错误码和测试。
- provider 错误必须标准化为可重试和不可重试两类，不能从错误字符串猜测成功。
- 任何文件名、目录名、字幕、caption 和网盘返回文本都当作不可信数据处理。
- FFmpeg 调用使用参数数组和固定工作目录，禁止拼接 shell 命令。
- 日志不得包含 Cookie、Token、Authorization、完整分享密码或本地绝对路径。
- 未确认许可证的 SyncPan 代码只作为行为参考，不直接复制。

## 3. 与当前代码的集成点

| 现有模块 | 实现时的使用方式 |
| --- | --- |
| `backend/src/services/resource/resourceService.ts` | 复用候选、审核和发布队列的事务风格与输入校验 |
| `backend/src/services/resource/types.ts` | 增加资源资产、处理和分发类型，不破坏现有候选输入类型 |
| `backend/src/routes/resourceCandidates.ts` | 复用 `requireAuth`、分页校验和错误响应风格 |
| `backend/src/routes/resourcePublish.ts` | 扩展发布 payload，不绕过发布队列 |
| `backend/src/db/migrations.ts` | 使用现有迁移发现、锁和 checksum 机制 |
| `storage_accounts` 和 storage manager | 读取目标账号和 Provider 能力，不重新保存凭据 |
| `transfer_tasks` | 使用 `source_type = 'resource_distribution'` 或 `resource_processing`，复用租约和执行代次 |
| chunked upload | 用于跨网盘暂存上传和处理后文件写入 |
| reconciliation | 处理远端写入已成功但本地索引未提交的情况 |
| `resource_raw_contents` | 保存未清洗来源文本，不能用清洗后的文本覆盖原文 |
| `resource_candidates` | 保存逻辑资源和人工审核状态 |

## 4. 目录和模块边界

```text
backend/src/
├── routes/
│   ├── resourceDistributions.ts
│   ├── resourceProcessing.ts
│   └── resourceShares.ts
├── services/resource/
│   ├── assetService.ts
│   ├── manifestService.ts
│   ├── processingPolicyService.ts
│   ├── adCleanService.ts
│   ├── adInsertService.ts
│   ├── distributionService.ts
│   ├── distributionStateMachine.ts
│   └── distributionPublisher.ts
├── services/pan/
│   ├── panProvider.ts
│   ├── panProviderRegistry.ts
│   ├── panErrors.ts
│   ├── baiduProvider.ts
│   ├── quarkProvider.ts
│   ├── remoteTransfer.ts
│   ├── stagedTransfer.ts
│   ├── providerVerification.ts
│   └── providerShare.ts
├── services/media/
│   ├── ffmpegRuntime.ts
│   ├── mediaProbe.ts
│   └── videoComposer.ts
└── workers/
    ├── resourceProcessingWorker.ts
    ├── resourceDistributionWorker.ts
    ├── resourcePublishWorker.ts
    └── resourceShareHealthWorker.ts
```

模块职责必须保持单向：

```text
route → service → repository/query → provider
                         ↑
                       worker
```

Provider 不调用 Halo，不修改资源审核状态。资源服务不拼接网盘 HTTP 请求。Worker 不直接接受浏览器输入。

## 5. 标准类型

### 5.1 Provider 类型

```ts
export const PAN_PROVIDERS = ['baidu', 'quark'] as const;
export type PanProviderName = typeof PAN_PROVIDERS[number];

export type TransferMode = 'REMOTE_COPY' | 'STAGED_TRANSFER';

export interface ProviderCapabilities {
    remoteCopy: boolean;
    multipartUpload: boolean;
    resumeUpload: boolean;
    share: boolean;
    sharePassword: boolean;
    shareExpiration: boolean;
    providerHash: boolean;
}

export interface ProviderFile {
    itemId: string;
    parentId: string | null;
    name: string;
    relativePath: string;
    isDirectory: boolean;
    sizeBytes: number | null;
    providerHash: string | null;
    revision: string | null;
}

export interface TransferReceipt {
    operationId: string;
    providerTaskId: string | null;
    itemIds: string[];
    acceptedAt: string;
}

export interface ShareReceipt {
    shareId: string;
    shareUrl: string;
    extractionCode: string | null;
    revision: string | null;
}
```

异步受理必须有非空 `providerTaskId`，只允许继续轮询；同步完成或轮询完成必须有非空 `itemIds` 且每个 ID 有效。上传成功必须有 `itemId`，创建分享成功必须有 `shareId`。缺失对应确认时返回 `MISSING_CONFIRMATION_ID`，不能返回“成功但没有 ID”。

### 5.2 Provider 接口

```ts
export interface PanProvider {
    readonly name: PanProviderName;
    readonly capabilities: ProviderCapabilities;

    resolveShare(input: ResolveShareInput): Promise<ResolvedShare>;
    listShareFiles(input: ShareFileQuery): Promise<ProviderFile[]>;
    remoteTransfer(input: RemoteTransferInput): Promise<TransferReceipt>;
    getTransferStatus(input: TransferStatusInput): Promise<TransferStatus>;
    downloadFile(input: DownloadInput): Promise<DownloadReceipt>;
    uploadFile(input: UploadInput): Promise<UploadReceipt>;
    listTargetFiles(input: TargetFileQuery): Promise<ProviderFile[]>;
    verifyTarget(input: VerifyTargetInput): Promise<VerificationResult>;
    createShare(input: CreateShareInput): Promise<ShareReceipt>;
    checkShare(input: CheckShareInput): Promise<ShareHealth>;
    revokeShare(input: RevokeShareInput): Promise<void>;
}
```

每个方法都接收 `AbortSignal`、账号引用、请求 ID 和超时配置。Provider 必须把 HTTP 状态、平台错误码、限流等待时间和是否可重试转换成统一错误对象。

具体输入见 `backend/src/services/pan/panProvider.ts`。转存、上传和创建分享使用稳定的 `operationId`，与每次调用的 `requestId` 分离。`getTransferStatus` 和 `checkShare` 支持按账号与操作 ID 对账。真实平台不支持可靠查询时必须保留未知状态，不能假设远端不存在。

### 5.3 标准错误

```ts
export type PanErrorCode =
    | 'AUTH_EXPIRED'
    | 'ACCESS_DENIED'
    | 'SOURCE_NOT_FOUND'
    | 'TARGET_NOT_FOUND'
    | 'QUOTA_EXCEEDED'
    | 'RATE_LIMITED'
    | 'NETWORK_TIMEOUT'
    | 'PROVIDER_UNAVAILABLE'
    | 'PROVIDER_REJECTED'
    | 'MISSING_CONFIRMATION_ID'
    | 'CONFLICT'
    | 'UNKNOWN_REMOTE_STATE'
    | 'SHARE_UNSUPPORTED'
    | 'SHARE_INVALID'
    | 'HASH_MISMATCH';

export interface PanErrorShape {
    code: PanErrorCode;
    message: string;
    retryable: boolean;
    providerCode: string | null;
    retryAfterMs: number | null;
    requestId: string;
}
```

## 6. 数据库实现规格

所有新表使用 `uuid` 主键、`timestamptz` 时间、`jsonb` 保存扩展字段。状态字段必须使用 CHECK 约束。JSON 不是关系字段的替代品，查询、唯一性和状态转换所需字段必须单独列出。

### 6.1 资源资产集合

```sql
resource_asset_sets
  id uuid primary key
  candidate_id uuid not null references resource_candidates(id)
  parent_set_id uuid references resource_asset_sets(id)
  kind text not null check (kind in ('ORIGINAL', 'CLEANED', 'BRANDED'))
  version integer not null
  manifest_version integer not null
  content_fingerprint text not null
  status text not null check (status in ('BUILDING', 'READY', 'FAILED', 'RETIRED'))
  created_by text
  created_at timestamptz not null default now()
  updated_at timestamptz not null default now()
```

唯一约束为 `candidate_id + version`。一个候选只能有一个当前发布资产集合，历史集合保留用于回滚。

### 6.2 资源资产

```sql
resource_assets
  id uuid primary key
  asset_set_id uuid not null references resource_asset_sets(id) on delete cascade
  file_id uuid references files(id)
  relative_path text not null
  file_name text not null
  mime_type text
  size_bytes bigint
  sha256 text
  role text not null check (role in ('FILE', 'COVER', 'AD_INSERT'))
  source_ref jsonb not null default '{}'
  created_at timestamptz not null default now()
```

唯一约束为 `asset_set_id + relative_path`。`source_ref` 只能保存来源类型和不可变引用，不保存 Cookie、Token 和长期 URL。

### 6.3 处理策略和任务

```sql
resource_processing_policies
  id uuid primary key
  candidate_id uuid not null references resource_candidates(id)
  clean_enabled boolean not null default false
  clean_rules jsonb not null default '{}'
  insert_enabled boolean not null default false
  insert_rules jsonb not null default '{}'
  review_required boolean not null default true
  created_by text
  created_at timestamptz not null default now()

resource_processing_jobs
  id uuid primary key
  candidate_id uuid not null references resource_candidates(id)
  input_set_id uuid not null references resource_asset_sets(id)
  output_set_id uuid references resource_asset_sets(id)
  policy_id uuid not null references resource_processing_policies(id)
  transfer_task_id text not null
  state text not null
  attempts integer not null default 0
  last_error_code text
  last_error text
  lease_token uuid
  lease_expires_at timestamptz
  created_at timestamptz not null default now()
  updated_at timestamptz not null default now()

resource_processing_items
  id uuid primary key
  job_id uuid not null references resource_processing_jobs(id) on delete cascade
  input_asset_id uuid not null references resource_assets(id)
  output_asset_id uuid references resource_assets(id)
  action text not null
  reason_code text
  rule_id text
  before_sha256 text
  after_sha256 text
  status text not null
  created_at timestamptz not null default now()
```

### 6.4 分发和分享

```sql
resource_distribution_plans
  id uuid primary key
  candidate_id uuid not null references resource_candidates(id)
  asset_set_id uuid not null references resource_asset_sets(id)
  source_ref jsonb not null
  publish_policy text not null check (publish_policy in ('ANY_READY', 'ALL_READY'))
  idempotency_key text not null unique
  state text not null
  created_at timestamptz not null default now()
  updated_at timestamptz not null default now()

resource_distribution_targets
  id uuid primary key
  plan_id uuid not null references resource_distribution_plans(id) on delete cascade
  provider text not null
  storage_account_id uuid not null references storage_accounts(id)
  target_folder text not null
  transfer_mode text not null
  transfer_task_id text not null
  state text not null
  provider_task_id text
  provider_item_id text
  provider_parent_id text
  provider_revision text
  file_count integer
  total_size_bytes bigint
  content_fingerprint text
  verified_at timestamptz
  last_error_code text
  last_error text
  retry_count integer not null default 0
  lease_token uuid
  lease_expires_at timestamptz
  created_at timestamptz not null default now()
  updated_at timestamptz not null default now()

resource_share_links
  id uuid primary key
  target_id uuid not null references resource_distribution_targets(id) on delete cascade
  provider text not null
  share_id text not null
  share_url text not null
  extraction_code text
  share_revision text
  state text not null
  last_checked_at timestamptz
  last_check_error text
  created_at timestamptz not null default now()
  revoked_at timestamptz
```

目标唯一性为 `plan_id + provider + storage_account_id + target_folder`。分享唯一性为 `provider + share_id + share_revision`，可空的 `share_revision` 用 PostgreSQL `UNIQUE NULLS NOT DISTINCT` 防止无版本分享重复。目标按账号、状态和更新时间索引；分享通过 `target_id` 关联账号，按状态和 `last_checked_at` 调度健康检查。

## 7. 状态转换

### 7.1 处理任务

```text
QUEUED → RUNNING
RUNNING → SCANNING
SCANNING → WAITING_APPROVAL
SCANNING → CLEANING
WAITING_APPROVAL → CLEANING
CLEANING → INSERTING
CLEANING → READY
INSERTING → VERIFYING
VERIFYING → READY
任何可重试失败 → RETRY_WAITING
任何不可重试失败 → FAILED
```

状态转换由数据库事务保护。每次转换检查当前状态，旧 `execution_generation` 不允许更新新执行结果。

### 7.2 分发目标

```text
WAITING → TRANSFERRING
TRANSFERRING → TRANSFERRED
TRANSFERRED → VERIFYING
VERIFYING → CREATING_SHARE
CREATING_SHARE → READY（已确认 shareId 且独立健康检查通过）
READY → BROKEN
BROKEN → CREATING_SHARE
```

可重试失败进入 `FAILED_RETRYABLE`，只返回原阶段；不可重试失败进入 `FAILED_FINAL`。写入结果不明、提交超时或缺少确认 ID 时优先进入 `UNKNOWN_REQUIRES_RECONCILIATION`，禁止普通重试。只有对账明确确认未写入才可再次写入；已有任务、文件或分享则分别恢复轮询、校验或健康检查。

启用处理策略时，分发目标只能引用 `CLEANED` 或 `BRANDED` 资产集合。远程转存只能用于 `ORIGINAL` 且处理策略关闭的计划。

## 8. 内容清洗和广告处理

### 8.1 文件扫描

输入必须包含 `assetSetId` 和策略快照。扫描只读文件清单，不删除内容。匹配规则按以下顺序执行：

1. allowlist 排除。
2. exact 文件名或路径匹配。
3. contains 大小写不敏感匹配。
4. regex 匹配，正则执行时间和长度有上限。
5. 扩展名和目录深度限制。

扫描结果写入 `resource_processing_items`，每条记录包含命中规则、原始资产 ID 和建议动作。扫描结果必须带 `scanVersion`，确认删除时校验版本，防止依据旧列表误删新文件。

### 8.2 清洗确认

默认流程为：

```text
scan → preview → reviewer confirms → quarantine or delete → manifest rebuild
```

隔离目录必须位于受控临时目录，不能与正式资产目录混用。永久删除前检查资源引用、进行中的上传、处理任务和分享状态。

### 8.3 目录级广告植入

目录级植入只复制已经登记的 `AD_INSERT` 资产。支持：

- `selection = ALL` 或 `RANDOM`
- `count` 上限
- `maxDepth`
- 目录关键词过滤
- `SKIP`、`RENAME` 和 `REPLACE` 冲突策略

目标目录中的每次复制都记录输入广告资产 ID、目标相对路径和结果文件 ID。植入成功后重新生成 manifest 和内容指纹。

### 8.4 视频级广告植入

视频任务分为四步：

1. `ffprobe` 检查视频流、音频流、时长和尺寸。
2. 生成并保存片段预览计划。
3. Worker 使用参数数组启动 FFmpeg，将输出写入唯一临时文件。
4. 重新执行 `ffprobe`，校验输出后登记新的 `file_id`。

输出文件存在时不得覆盖。取消任务需要终止子进程、清理临时文件和释放任务租约。自动识别视频广告不在第一期范围内。

## 9. API 实现规格

所有路由使用现有认证中间件和 `Cache-Control: no-store`。请求头支持 `X-Request-Id` 和 `Idempotency-Key`。兼容现有 `{ error: string }` 响应，同时新增 `code`、`retryable` 和 `requestId` 字段。

### 9.1 创建分发计划

`POST /api/resource-distributions`

请求必须包含 `candidateId`、`assetSetId`、`sourceRef`、至少一个目标和 `idempotencyKey`。服务端检查候选为 `approved`、资产集合为 `READY`、目标账号存在且 provider 能力满足策略。

响应 `201`：

```json
{
  "planId": "uuid",
  "state": "QUEUED",
  "targets": [
    { "targetId": "uuid", "transferTaskId": "resource-distribution:uuid", "state": "WAITING" }
  ],
  "idempotent": false,
  "requestId": "uuid"
}
```

重复幂等键返回原计划和 `200`，不能创建新目标。

### 9.2 查询计划和目标

`GET /api/resource-distributions/{planId}`

返回计划、目标进度、处理版本、文件摘要、分享健康状态、错误码和下一次重试时间。禁止返回账号 Cookie、Token、物理路径和对象存储 key。

### 9.3 处理接口

- `POST /api/resource-distributions/{planId}/ad-scan`
- `POST /api/resource-distributions/{planId}/ad-clean`
- `POST /api/resource-distributions/{planId}/ad-insert`
- `POST /api/resource-processing/{taskId}/pause`
- `POST /api/resource-processing/{taskId}/resume`
- `POST /api/resource-processing/{taskId}/cancel`

处理接口必须返回 `processingTaskId`、状态和策略快照。清洗确认请求携带 `scanVersion` 和明确的资产 ID 列表，不能接受“删除所有命中项”这种无版本请求。

### 9.4 发布到 Halo

区分本地 Outbox 快照和插件请求。自动分发快照保留 provider、share ID、文件 ID、分享 URL、可选提取码和健康状态；人工登记快照使用 `MANUALLY_CONFIRMED`、登记版本和到期时间，不伪造远端 ID。当前插件请求只传 `externalKey`、内容与访问字段、下载来源及 `Idempotency-Key` 请求头，不等同于以下目标契约。

目标契约：Halo 返回资源名、已应用的单调发布版本、文章名和已接受的来源版本。失败响应必须区分鉴权、参数、重复版本、过期版本、运营锁、临时不可用和永久拒绝。现有资源名、同步结果和幂等标志不足以证明版本一致。

## 10. Worker 执行算法

每个 Worker 循环执行以下步骤：

1. 事务内选择一个 `QUEUED` 或租约已过期的任务。
2. 写入新的 `leaseToken`、`leaseExpiresAt` 和 `executionGeneration`。
3. 提交事务后执行 provider、文件系统或 FFmpeg I/O。
4. 每个阶段开始前检查取消标记和磁盘保留空间。
5. 阶段成功后用 `WHERE id = ? AND execution_generation = ? AND lease_token = ?` 更新状态。
6. provider 返回不确定状态时写入 reconciliation，不创建第二个上传。
7. 任务完成后释放租约，更新 `transfer_tasks` 和领域表。
8. 达到发布策略后由管理员确认，写入 `resource_halo_publish_outbox`，不在分发 Worker 内直接调用 Halo。

网络调用使用固定超时、有限重试和指数退避。每个 provider、账号和目标目录都有并发上限。

## 11. 测试规格

### 11.1 单元测试

- 所有输入字段的长度、格式、路径和 UUID 校验。
- 状态机合法和非法转换。
- 幂等键重复提交和并发提交。
- Provider 错误码到统一错误的映射。
- 关键词 exact、contains、regex、allowlist 和深度限制。
- manifest 排序、目录指纹和 SHA-256。
- 目录广告植入的随机数量和冲突策略。
- FFmpeg 参数生成、取消和输出校验。

### 11.2 集成测试

- 数据库迁移从当前 schema 到新 schema。
- fake provider 远程转存和跨平台分片上传。
- provider 任务超时、限流、认证失效和未知状态。
- Worker 终止后租约接管。
- 清洗后目标资产不包含删除项。
- 两个目标并行完成，单个目标失败不污染另一个目标。
- 分享创建、失效、重新创建和 Halo 发布。
- Outbox 重试不重复创建 Halo 资源。

### 11.3 真实账号验收

真实账号只用于隔离测试目录和小文件。验收记录保存 provider 请求摘要、响应字段、任务 ID、文件 ID、分享 ID、耗时和错误码，不保存完整 Cookie 或 Token。

## 12. 可独立交付的任务清单

### D-001 固定契约和 fake provider

依赖：无。

交付：Provider 类型、统一错误、fake provider、状态机测试。

完成条件：能模拟成功、限流、超时、未知远端状态和分享失效。

状态：Provider 契约、错误映射、双网盘 fake 和目标状态机已交付；未知写入先对账由离线及数据库测试覆盖。

### D-002 数据库迁移

依赖：D-001。

交付：资产集合、资产、处理策略、处理任务、分发计划、目标和分享表，迁移测试和 schema 快照。

完成条件：迁移可重复执行，唯一约束和 CHECK 状态约束生效。

状态：迁移和 schema 快照已生成；空库初始化、约束和重复检查，以及旧镜像拒绝未知迁移均有 PostgreSQL 16 测试。

### D-003 资产和 manifest 服务

依赖：D-002。

交付：原始文件引用、目录清单、排序规则、SHA-256 和内容指纹。

完成条件：相同文件集合产生稳定指纹，顺序变化不会改变指纹，文件变化会改变指纹。

状态：路径规范化、manifest v1、稳定 SHA-256 指纹和取消友好的流式哈希已交付。支持查询本地索引和当前资产，批量导入最多 100 个文件、合计 64 MiB，可指定相对路径。

### D-004 广告扫描和清洗

依赖：D-003。

交付：扫描、预览、确认、隔离、删除、版本链和处理明细。

完成条件：旧扫描结果不能删除新版本文件，原始版本保持可访问，重复执行不产生重复删除。

当前进度：已完成 READY 资产集只读扫描、受限匹配规则、稳定 `scanVersion`、快照持久化、当前清单重新核对和页面确认。支持选择隔离或明确保留全部，确认创建新的 `CLEANED` READY 资产集并保留原资产集，不做文件物理移动或删除。同步 API 每次限 2,000 个资产；扫描任务的租约、暂停/取消、完整审计和大任务恢复尚未实现。

### D-005 目录广告植入

依赖：D-003、D-004。

交付：广告资产登记、目录筛选、复制、冲突策略和 manifest 重建。

完成条件：`ALL`、`RANDOM`、深度、关键词和 `RENAME` 策略均有测试。

当前已支持单独登记 `AD_INSERT` 素材、`ALL`/`RANDOM` 选择、目录筛选、冲突决策、持久化规划和幂等请求。确认时校验版本、当前清单和明确批准的替换资产，复用文件引用生成 `BRANDED` 资产集及 manifest。物理文件复制和大任务调度待接入。

### D-006 视频处理

依赖：D-003。

交付：FFmpeg 运行时检查、FFprobe、预览计划、视频合成和取消恢复。

完成条件：输出流可读取、时长可验证、失败不覆盖输入、临时文件可清理。

已使用真实 FFmpeg 验证含音轨的测试视频插入无声广告后的画面顺序、时长、尺寸与音轨。支持同候选的单个清洗后 MP4 和单个广告 MP4，分别不超过 120 秒和 30 秒，合计不超过 64 MiB。后台按租约执行，可取消，验证成功后通过硬链接发布并登记 `BRANDED` 资产版本。失败和取消时清理临时文件，进程崩溃后的残留文件回收待实现。

### D-007 百度 Provider

依赖：D-001、D-002。

交付：来源解析、远程转存、任务查询、目标确认、分享和健康检查。

完成条件：真实测试账号完成小文件闭环，所有成功结果有 provider ID。

### D-008 夸克 Provider

依赖：D-001、D-002。

交付：来源解析、分片上传、断点续传、目标确认、分享和健康检查。

完成条件：真实测试账号完成小文件和中断恢复闭环。

### D-009 分发协调器

依赖：D-003、D-007、D-008。

交付：多目标计划、任务领取、处理策略选择、并行目标、校验和分享。

完成条件：百度来源可同时生成百度和夸克目标，单目标失败可独立重试。

已提供认证的计划创建及详情查询。创建要求已批准候选和当前 READY 资产集。`REMOTE_COPY` 只接受根目录单文件及 `sourceRef.fileId`；`STAGED_TRANSFER` 支持 1–2,000 个关联 `file_id` 的文件，保留相对路径，逐项记录操作和进度，全部校验后统一分享。`processDistributionStep` 使用 `transfer_tasks` 租约和执行代次，领取和回写复核版本，撤审或换版后取消过期计划。模拟双目标、部分成功、取消、回执丢失和过期接管测试通过。隔离站已接入按账号调度、限流退避、健康巡检和过期重建，真实 Provider 待接入。

### D-010 Halo 发布和对账

依赖：D-009。

交付：多来源 payload、发布 Outbox、幂等、失败重试、版本对账和失效来源处理。

完成条件：重复发布不重复创建资源，失效分享不会继续展示。

已验证版本化 Outbox、稳定幂等键、`SKIP LOCKED` 领取、过期快照过滤、重试和失效租约拒绝。HTTP 适配器映射插件 DTO，使用 `tg-vault:candidate:<UUID>` 区分不同来源。后台投递需要显式启用。插件侧版本对账和失效来源隐藏待完成。

- `POST /api/resource-publish/outbox` 只接收 `{candidateId}`。旧 POST 根路径指向同一操作，不再接受自定义快照和幂等键；旧 GET 根路径仅查询历史队列。
- `GET /api/resource-publish/outbox?candidateIds=<UUID>,<UUID>&limit=100` 按候选返回最近一次请求的回执，最多 100 个 ID；不带 `candidateIds` 则查询事件历史。响应含 `workerEnabled`，不返回投递正文、租约或服务令牌。
- `POST /api/resource-publish/outbox/:id/retry` 只允许当前快照的 `failed` 或 `dead` 事件。重复请求、状态冲突或过期快照返回 409，不覆盖已成功或在途事件。

### D-011 管理端和运维

依赖：D-004、D-005、D-009。

交付：计划、目标、处理任务、失败详情、重试、健康检查和审计页面。

完成条件：管理员可以不接触凭据完成任务管理，所有关键操作有审计记录。

资源候选页支持批量导入、清洗、植入、视频处理及取消、创建模拟分发计划、查询双目标进度和错误码、检查或修复受管分享、发布入队、状态刷新和失败重试。完整的任务管理、审计页面及生产监控待接入。

### D-012 端到端验收和恢复演练

依赖：D-010、D-011。

交付：隔离环境脚本、测试数据、备份、恢复、故障注入和验收报告。

完成条件：数据库、文件、任务、分享和 Halo 资源可以恢复，恢复后不会重复创建远端副本。

已完成[本机隔离部署、样例分发和恢复验证](local-distribution-acceptance.md)。真实网盘和 Halo 联合恢复尚未验证。

## 13. 其他 AI 的执行协议

其他 AI 开始每个任务前必须输出：

1. 当前代码盘点和涉及文件。
2. 任务依赖是否满足。
3. 数据库、API、Provider 和安全影响。
4. 计划新增的测试。
5. 失败和回滚路径。

完成任务时必须输出：

1. 修改文件列表。
2. 数据库迁移和回滚说明。
3. 测试命令及结果。
4. 未完成项和已知限制。
5. 是否需要真实账号或人工验收。

其他 AI 不得把“编译通过”当作任务完成，也不得把 provider HTTP 200、文件写入本地或任务进入队列当作业务成功。
