# 百度网盘与夸克网盘多目标分发技术方案与实现计划

企业级生产要求和 AI 开发交接条件见 [enterprise-readiness-and-ai-handoff.md](enterprise-readiness-and-ai-handoff.md)。

实现级数据库、接口、状态机、Provider 类型和任务拆分见 [multi-pan-distribution-implementation-spec.md](multi-pan-distribution-implementation-spec.md)。

自动审核、资源主档、发行版本与例外处理按 [自动化资源运营平台总方案](automated-resource-operations-platform-plan.md) 的 M0～M7 分阶段落地（[AI 自动运营设计](ai-operations-design.md) 作为 A1/放行门禁背景参考）。本文中的人工确认步骤是现行路径或验收操作，不要求未来每条资源都由人点击。自动化门槛未通过验收前，不能移除现行审核要求。

> **2026-12-16 说明**：本文继续作为分发领域模型、Provider 接口、状态机、校验与分享对账的详细依据；但 §11 的 `externalKey + candidateVersion` 发布示例、§14 的阶段顺序和 §17 的第一批任务清单已被后续方案更新。涉及 Halo 发布/撤回请看 [总方案 §11](automated-resource-operations-platform-plan.md) 与 [M2 发布契约](resource-m2-halo-contract.md)，涉及执行授权/旧任务接管请看 [M2 网盘契约](resource-m2-distribution-contract.md)，实施顺序以总方案 §15 的 M0～M7 及实施契约为准；旧段落只作历史背景。

## 1. 文档目的

本文定义 `tg-vault` 如何把同一个逻辑资源保存到多个自有网盘，并在每个网盘副本完成校验和分享创建后，将多个分享链接发布到 Halo 资源站。

第一期目标网盘为：

- 百度网盘
- 夸克网盘

第一期来源以 Telegram 采集结果和人工提交的网盘分享为主。其他网站、RSS、JSON 和手工 URL 适配器沿用现有资源采集规划，等多网盘分发和清洗闭环稳定后接入。

自有账号不等于内容授权。按取得、修改、植入、分发和商业使用分别校验授权；未知范围暂停相应动作，按范围集中补证，不自动发布。

## 2. 核心结论

一个资源站资源是一个逻辑对象，可以关联多个自有网盘副本和多个公开分享入口。

```text
一个逻辑资源
  ├── 自有百度网盘副本
  │     └── 百度分享链接
  └── 自有夸克网盘副本
        └── 夸克分享链接
```

采集到百度网盘资源后，任务协调器为目标账号生成两条独立任务：

```text
原始百度分享
  ├── 无需内容处理：百度 → 自有百度，优先使用百度原生远程转存
  └── 需要清洗或植入广告：物理机处理后分别上传到百度和夸克
```

两条任务独立记录状态、进度、错误和重试次数。一个目标失败不会回滚另一个已经完成的目标。

云服务器只运行 Halo 资源站。采集、下载、转存、上传、校验、账号凭据和分享创建全部运行在物理机的 `tg-vault` 上。

广告处理位于资源分发前的内容处理层。来源中的广告可以被扫描、审核后删除，也可以在清洗完成后植入自己的广告文件或视频片段。处理后的文件必须生成新的版本和内容指纹，不能覆盖原始来源记录。

## 3. 现有能力复用边界

不新建第二套通用任务系统、存储账号系统或文件上传系统。第一期直接复用 `tg-vault` 现有能力。

| 现有能力 | 复用方式 |
| --- | --- |
| `resource_candidates` | 保存资源逻辑对象、版本、人工审核状态和来源信息 |
| 资源候选与文件关联 | 现有候选模型只有标准化字段，本阶段增加资产关联和目录清单表 |
| `resource_halo_publish_outbox` | 在所有发布条件满足并经人工确认后向 Halo 推送资源及多个分享来源 |
| `storage_accounts` | 保存百度和夸克账号配置、启用状态、探活结果和账号范围 |
| `transfer_tasks` | 复用任务租约、执行代次、暂停、取消、重试、失败分类和进度展示 |
| 分片上传 | 作为跨网盘传输的本地暂存上传通道，避免一次性把大文件读入内存 |
| 文件索引与 reconciliation | 记录暂存文件、远端写入确认和索引补偿状态 |
| provider capability | 判断目标网盘是否支持远程转存、分片上传、分享、提取码和分享有效期 |
| 现有任务控制器 | 复用 worker 领取、租约过期恢复和并发限制 |
| Telegram 订阅广告过滤 | 复用来源文本和消息级广告规则，作为第一层候选过滤 |
| FFmpeg/FFprobe 运行时 | 在物理机执行视频探测、预览计划和视频广告合成，输出由后端校验后再进入分发 |

`MCP` 文件操作接口可以用于管理员手工操作和诊断。业务转存流程直接调用内部 provider 服务，不把 MCP 当作长期业务协议。

## 4. 总体架构

```mermaid
flowchart LR
    S[Telegram / 网站 / RSS / 手工提交] --> C[tg-vault 采集器]
    C --> R[资源候选与原始来源]
    R --> T[内容清洗与广告处理]
    T --> O[分发计划协调器]
    O --> B[Baidu Provider]
    O --> Q[Quark Provider]
    B --> BD[(自有百度网盘)]
    Q --> QD[(自有夸克网盘)]
    BD --> BV[文件校验与分享创建]
    QD --> QV[文件校验与分享创建]
    BV --> P[发布队列]
    QV --> P
    P --> H[Halo 导入 API]
    H --> W[资源站页面]
```

物理机上的组件如下：

- `tg-vault` API 和 PostgreSQL
- 资源采集器
- 分发计划协调器
- 内容清洗和广告处理 worker
- 百度和夸克 provider
- 下载、暂存、上传和校验 worker
- 分享健康检查任务

公网服务器上的组件如下：

- Nginx
- Halo
- Halo 数据库

Halo 不访问 `tg-vault` 数据库，不保存网盘 Cookie、Token、API Key、物理路径、对象存储 key 或长期下载地址。

## 5. 领域模型

### 5.1 逻辑资源

继续使用 `resource_candidates` 作为资源候选的主对象。资源候选版本通过现有审核和发布状态管理。

建议在资源候选资产中增加稳定的文件集合引用：

```text
resource_candidate
  external_key
  candidate_version
  title
  description
  status

resource_asset_set
  manifest_version
  file_count
  total_size
  content_fingerprint

resource_asset
  asset_set_id
  relative_path
  file_name
  size
  sha256
```

单文件资源可以只有一条 `resource_asset`。多文件资源必须保存目录树和文件清单，不能只保存压缩包名称。

### 5.2 分发计划

每个资源版本创建一个分发计划。分发计划描述需要建立哪些目标副本，不直接保存账号凭据。

```text
resource_distribution_plans
  id
  candidate_id
  candidate_version
  source_ref
  desired_targets
  status
  idempotency_key
  created_at
  updated_at
```

计划状态：

```text
DRAFT
QUEUED
RUNNING
PARTIAL_READY
READY_FOR_REVIEW
PUBLISHED
FAILED
```

### 5.3 目标副本

每个目标网盘账号对应一条目标记录。目标副本使用 `storage_accounts.id` 关联账号，账号凭据只由 provider 在物理机读取。

```text
resource_distribution_targets
  id
  plan_id
  provider              -- baidu 或 quark
  storage_account_id
  target_folder
  transfer_mode         -- REMOTE_COPY 或 STAGED_TRANSFER
  transfer_task_id      -- 关联现有 transfer_tasks
  state
  provider_item_id
  provider_parent_id
  provider_revision
  file_count
  total_size
  content_fingerprint
  verified_at
  last_error_code
  last_error_message
  retry_count
  created_at
  updated_at
```

目标状态：

```text
WAITING
SCANNING_ADS
WAITING_CLEAN_APPROVAL
CLEANING_ADS
INSERTING_ADS
TRANSFERRING
TRANSFERRED
VERIFYING_TRANSFORM
VERIFYING
CREATING_SHARE
READY
FAILED_RETRYABLE
FAILED_FINAL
BROKEN
REVOKED
```

唯一性建议为：

```text
plan_id + provider + storage_account_id + target_folder + asset_set_version
```

重复提交同一计划时，返回现有目标记录和 `transfer_task_id`，不重新创建远端副本。

### 5.4 分享链接

分享链接必须和网盘副本分开保存。分享可能被撤销、重建或更换提取码，不能用分享 URL 作为文件唯一身份。

```text
resource_share_links
  id
  target_id
  provider
  share_id
  share_url
  extraction_code
  share_revision
  state
  last_checked_at
  last_check_error
  created_at
  revoked_at
```

分享状态：

```text
READY
CHECKING
BROKEN
EXPIRED
REVOKED
CHECK_FAILED
```

内部文件身份使用：

```text
provider + storage_account_id + provider_item_id + provider_revision
```

资源内容身份使用文件清单、大小和内容指纹。分享 URL 只作为发布给用户的下载入口。

### 5.5 内容版本和广告处理策略

原始文件、清洗后的文件和植入广告后的文件必须作为不同版本保存。原始版本用于追溯，处理版本用于生成网盘副本和公开分享。

```text
resource_asset_versions
  id
  candidate_id
  parent_version_id
  kind                  -- ORIGINAL、CLEANED、BRANDED
  manifest_version
  content_fingerprint
  processing_policy_id
  status
  created_at

resource_processing_policies
  id
  clean_enabled
  clean_rules
  insert_enabled
  insert_rules
  review_required
  created_by
  created_at

resource_processing_items
  id
  version_id
  path
  action                -- KEEP、REMOVE、INSERT、REENCODE、SKIP、REVIEW
  reason_code
  rule_id
  before_fingerprint
  after_fingerprint
  status
```

广告清洗分为三层：

1. **来源文本清洗**。复用 Telegram 订阅已有的广告过滤和规则匹配，清理 caption、标题、描述、外部推广链接和联系方式。原文保留在 `resource_raw_contents`，标准化结果单独保存。
2. **文件和目录清洗**。扫描文件名、路径、扩展名、目录名和已确认的广告模板，生成待删除清单。扫描默认先预览，删除或隔离操作需要人工确认，稳定规则可以在分发策略中自动执行。
3. **媒体内容处理**。对视频使用 FFprobe 读取时长、流和关键帧，按预览计划切除广告片段或插入自己的广告片段。输出写入新文件，原文件不覆盖。图片水印和 OCR 识别放到后续阶段，第一期不把无法稳定判断的内容自动删除。

SyncPan 现有广告清理行为主要覆盖文件和目录扫描、匹配及删除，视频模块覆盖媒体探测和广告片段合成。第一期的视频清除只接受人工标记的时间段或明确的处理计划，不承诺自动识别视频内广告并切除。

自己的广告植入支持两种模式：

- **目录级植入**。将自己的广告文件复制到目标目录或每个资源目录，可设置关键词筛选、最大深度、数量、顺序或随机模式和冲突策略。
- **视频级植入**。将广告视频作为片段插入源视频的指定时间点，使用 FFmpeg 合成临时输出，重新探测时长和流，校验通过后再上传目标网盘。

处理策略需要记录清理规则、植入资产、执行人、时间、输入版本和输出版本。没有通过校验的处理结果不能进入转存和发布流程。

## 6. Provider 接口

provider 只负责网盘协议和账号会话，不负责资源审核、Halo 发布和业务去重。

```ts
interface PanProvider {
  readonly name: 'baidu' | 'quark';
  readonly capabilities: ProviderCapabilities;

  authorize(accountId: string): Promise<AccountStatus>;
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

`ProviderCapabilities` 至少包括：

```text
remoteCopy
multipartUpload
resumeUpload
share
sharePassword
shareExpiration
providerHash
```

业务层先读取能力，再选择传输模式。不能因为接口返回 HTTP 200 就把任务标记为成功，必须校验网盘返回的任务 ID、文件 ID、数量或其他明确确认字段。

## 7. 传输路径

### 7.1 同平台远程转存

```text
原始百度分享 → 自有百度网盘
原始夸克分享 → 自有夸克网盘
```

优先调用 provider 的原生远程转存能力。转存请求提交后，保存 provider task ID，worker 通过轮询或事件等待完成，再读取目标目录确认文件 ID、数量、大小和版本。

### 7.2 跨平台暂存传输

```text
来源分享 → 物理机临时目录 → 目标网盘分片上传 → 目标文件确认
```

物理机只保存临时文件和清洗产物。任务完成后按保留策略清理。大文件使用现有分片上传和断点续传能力，上传过程限制并发、速度和临时空间占用。

只要启用了文件清洗、目录级广告植入或视频级广告植入，就必须使用暂存传输，或者先完成目标网盘副本后再扫描和修改自有目标目录。含有视频重编码或内容替换的任务不能直接使用远程转存，因为远程转存无法证明处理后的内容指纹。

第一期组合如下：

| 来源 | 目标 | 模式 |
| --- | --- | --- |
| 百度 | 自有百度 | `REMOTE_COPY` |
| 百度 | 自有夸克 | `STAGED_TRANSFER` |
| 夸克 | 自有夸克 | `REMOTE_COPY` |
| 夸克 | 自有百度 | `STAGED_TRANSFER`，第二期验收 |

如果平台暂时不支持稳定的远程转存或返回字段不足以确认结果，自动降级到暂存传输，或者进入人工处理队列。不能把未知状态当作成功。

## 8. 任务状态和恢复

分发计划和目标副本采用两层状态。计划描述整体结果，目标记录描述每个网盘的独立结果。

```text
WAITING
  ↓
SCANNING_ADS
  ↓
CLEANING_ADS
  ↓
INSERTING_ADS
  ↓
TRANSFERRING
  ↓
TRANSFERRED
  ↓
VERIFYING_TRANSFORM
  ↓
VERIFYING
  ↓
CREATING_SHARE
  ↓
READY
```

如果策略要求人工确认，`SCANNING_ADS` 之后进入 `WAITING_CLEAN_APPROVAL`。清洗和植入可以按策略关闭，关闭时任务直接进入传输阶段。

失败状态按可恢复性分类：

```text
FAILED_RETRYABLE
  网络超时、限流、临时服务错误、任务轮询超时

FAILED_FINAL
  分享失效、目标空间不足、文件不存在、账号无权限、参数无效
```

复用 `transfer_tasks` 的以下机制：

- worker 租约和过期回收
- `execution_generation` 防止旧 worker 覆盖新结果
- 暂停、恢复、取消和重试
- 每个阶段的进度和失败明细
- provider 冷却和账号级并发限制
- 写入不确定时的 reconciliation

进程崩溃后按以下顺序恢复：

1. 查询清洗任务是否已经生成输出文件和处理清单。
2. 如果清洗输出存在但索引未完成，则重新计算摘要并补建版本记录。
3. 查询目标 provider 是否已经创建文件或远程转存任务。
4. 如果有明确 provider item ID，则补建本地目标记录。
5. 如果只有未完成任务 ID，则继续轮询。
6. 如果 provider 无法确认远端状态，则进入人工核对或清理流程。
7. 确认目标副本后再创建分享，避免重复公开分享。

## 9. 校验策略

每个目标网盘独立校验，不使用源网盘的“提交成功”替代目标确认。

单文件至少校验：

- provider 文件 ID
- 文件名
- 文件大小
- 目标路径
- provider 返回的哈希或版本字段
- 本地 SHA-256，适用于暂存传输

多文件目录至少校验：

- 文件数量
- 相对路径集合
- 总大小
- 每个文件的大小
- 可获取时的每个文件哈希
- 目录或 manifest 指纹

内容处理还需要校验：

- 清洗规则和植入规则的版本
- 删除项确实位于目标版本，不能误删原始版本
- 植入广告资产的文件指纹和来源
- 视频输出时长、视频流、音频流和关键帧是否可读取
- 输出文件可以被完整读取，不能只根据 FFmpeg 进程退出码判断成功

来源没有可用哈希时，先保存来源元数据，再在物理机下载后计算 SHA-256。校验失败的目标不能进入 `READY`，也不能推送到 Halo。

## 10. 分享创建和链接健康检查

副本校验通过后执行分享创建：

1. 使用目标 provider item ID 创建分享。
2. 保存 provider share ID、URL、提取码和分享版本。
3. 使用独立的健康检查请求验证 URL、提取码和文件存在性。
4. 健康检查通过后将目标置为 `READY`。

健康检查周期建议从每天一次开始。失败后按指数退避重试，并区分以下情况：

```text
链接失效
文件被删除
提取码不匹配
账号会话失效
网盘服务临时不可用
```

分享失效时，Halo 侧隐藏对应下载入口，但保留资源和目标副本记录，方便重新创建分享。一个网盘失效不影响其他网盘入口。

## 11. Halo 发布契约

> 历史草案提示：本节按旧候选版本发布模型编写，现已被总方案 §11 与 [M2 发布契约](resource-m2-halo-contract.md) 取代；存量外部键、主档绑定、单调 `publishRevision`、字段锁与手动下架保护按新契约执行。

`tg-vault` 只有在目标分享满足发布策略且审核有效时才能向 Halo 发布。现行审核由人工完成；目标流程由策略引擎核验证据并自动决策，不能确定时才交由人工。下列字段是拟议契约，不能视为现有插件已支持版本拒收、手工锁和下架。

第一期兼容 Halo 现有 `DownloadSource` 字段，同时在 `metadata` 或扩展字段保存内部关联信息：

```json
{
  "externalKey": "telegram:channel:message-or-group",
  "candidateVersion": 3,
  "title": "资源标题",
  "description": "资源简介",
  "category": "软件",
  "tags": ["Windows", "工具"],
  "assetVersion": {
    "kind": "BRANDED",
    "contentFingerprint": "sha256:...",
    "processingPolicyId": "uuid"
  },
  "sources": [
    {
      "name": "百度网盘",
      "type": "PAN_SHARE",
      "provider": "BAIDU",
      "url": "https://pan.baidu.com/s/...",
      "extractionCode": "abcd",
      "shareId": "provider-share-id",
      "driveItemId": "provider-file-id",
      "status": "READY"
    },
    {
      "name": "夸克网盘",
      "type": "PAN_SHARE",
      "provider": "QUARK",
      "url": "https://pan.quark.cn/s/...",
      "extractionCode": "",
      "shareId": "provider-share-id",
      "driveItemId": "provider-file-id",
      "status": "READY"
    }
  ]
}
```

发布请求必须带：

- `Idempotency-Key`
- `externalKey`
- `candidateVersion`
- 资源内容指纹或 manifest 版本
- 每个目标分享的 provider、share ID、文件 ID 和健康状态

Halo 根据 `externalKey + candidateVersion` 去重。更新时生成新的候选版本，不能覆盖历史发布记录。

第一期可以只把 URL 和提取码展示给用户。后续在 Halo 插件中增加 `provider`、`shareId`、`driveItemId`、`status` 和 `lastCheckedAt` 的正式字段。

## 12. API 草案

### 创建分发计划

`POST /api/resource-distributions`

```json
{
  "candidateId": "uuid",
  "candidateVersion": 3,
  "sourceRef": {
    "provider": "BAIDU",
    "shareUrl": "https://pan.baidu.com/s/...",
    "extractionCode": "abcd"
  },
  "targets": [
    { "provider": "BAIDU", "storageAccountId": "uuid", "folder": "/resources" },
    { "provider": "QUARK", "storageAccountId": "uuid", "folder": "/resources" }
  ],
  "idempotencyKey": "candidate-uuid-v3-baidu-quark"
}
```

响应返回 `planId`、每个 `targetId` 和已关联的 `transferTaskId`。

### 扫描广告

`POST /api/resource-distributions/{planId}/ad-scan`

```json
{
  "versionId": "uuid",
  "rules": {
    "keywords": ["公众号", "加群", "推广"],
    "matchMode": "contains",
    "maxDepth": 3,
    "extensions": [".txt", ".jpg", ".png", ".mp4"],
    "dryRun": true
  }
}
```

返回匹配的文件、路径、规则、命中原因和建议动作。扫描阶段不删除文件。

### 确认清洗和删除

`POST /api/resource-distributions/{planId}/ad-clean`

请求携带扫描结果版本、选中的文件 ID、处理方式和幂等键。处理方式可以是 `QUARANTINE` 或 `DELETE`。默认先进入隔离目录，确认结果和备份策略满足要求后才允许永久删除。

### 植入广告

`POST /api/resource-distributions/{planId}/ad-insert`

```json
{
  "versionId": "uuid",
  "mode": "DIRECTORY_COPY",
  "sourceAssetIds": ["uuid"],
  "targetDir": "/resources/example",
  "maxDepth": 3,
  "selection": "ALL",
  "conflictPolicy": "RENAME"
}
```

视频植入使用 `mode=VIDEO_SEGMENT`，另外提交广告视频资产、时间点或插入策略。服务端先生成预览计划，再执行 FFmpeg，输出新版本并校验后才进入目标网盘传输。

### 清洗任务控制

`POST /api/resource-processing/{taskId}/pause`

`POST /api/resource-processing/{taskId}/resume`

`POST /api/resource-processing/{taskId}/cancel`

清洗和广告植入任务沿用 `transfer_tasks` 的租约、进度、暂停、恢复、取消和重试语义。

### 查询分发计划

`GET /api/resource-distributions/{planId}`

响应包含计划状态、每个目标状态、进度、失败码、重试时间、目标文件摘要和分享健康状态。响应禁止返回账号 Cookie、Token、物理路径和对象存储 key。

### 重试单个目标

`POST /api/resource-distributions/{planId}/targets/{targetId}/retry`

只允许重试 `FAILED_RETRYABLE`、`BROKEN` 或人工确认后的不确定状态。请求必须带幂等键。

### 健康检查

`POST /api/resource-shares/{shareId}/check`

返回分享状态、文件存在性、提取码校验结果、provider 错误码和下一次检查时间。

## 13. 开源项目复用策略

### 13.1 优先复用本项目已有代码

第一优先级是 `tg-vault` 已有的：

- storage provider 抽象
- `storage_accounts` 账号模型
- `transfer_tasks` 任务模型
- 分片上传和断点续传
- worker 租约和恢复
- provider 探活、限流和错误分类
- 文件索引与 reconciliation

这样可以避免第二套任务、账号和上传实现造成状态不一致。

### 13.2 `syncpan-replica-analysis`

该项目适合作为 provider 行为、转存状态机、账号选择、冲突处理、分享创建、恢复流程以及广告清理和广告植入流程的参考。广告相关资料包括关键词扫描、匹配模式、最大目录深度、预览后删除、目录级广告文件复制、任务暂停恢复取消，以及 FFmpeg 视频探测、预览计划和合成输出。相关行为可以对照 `features/`、`replica/syncpan-replica/crates/syncpan-app/src/commands/domain_f.rs` 和 `domain_e_media.rs`。

其本地目录当前可见的资料没有足以证明可以直接复制进 `tg-vault` 的独立许可证文件，因此在许可证和代码来源确认前：

- 可以参考其公开的行为文档、接口边界和测试思路。
- 可以参考广告清理扫描、人工确认、目录级植入和视频处理的状态及参数设计。
- 可以在隔离分支中做功能对照和契约测试。
- 不直接复制其实现代码到 `tg-vault`。
- 不把反编译证据或原版二进制内容作为新代码来源。

如果后续确认某个模块具有明确的兼容许可证，再按该许可证保留版权声明、NOTICE 和修改记录，并通过独立适配层接入。

### 13.3 `rclone`

`rclone` 适合参考统一远端对象操作、校验、重试和目录遍历模型。它可以作为未来通用存储或兼容存储的外部工具，但不能假设它已经稳定支持百度网盘和夸克网盘的业务转存与分享接口。

第一期不把 `rclone` 强行接入百度和夸克 provider。需要使用时优先通过独立进程或适配器调用，并固定版本、记录许可证和验证输出，不让其凭据进入 Halo。

### 13.4 OpenList

OpenList 可作为独立的多网盘访问层进行技术验证。它采用 AGPL-3.0。第一期不把 OpenList 代码嵌入 `tg-vault`，也不让 Halo 直接依赖其管理接口。若以后部署为独立服务，需单独评估网络边界、账号凭据和 AGPL 履行要求。

### 13.5 BullMQ、Temporal 和 RSSHub

- `FFmpeg` 和 `FFprobe` 适合承担视频探测、切片和合成。FFmpeg 的许可证取决于构建选项和启用的组件，使用现成 GPL 构建包时必须记录版本、来源和许可证，发布软件或随产品分发二进制前需要单独完成许可证履行。
- `BullMQ` 的队列能力与当前 `tg-vault` 任务系统重叠，第一期不引入第二套队列。
- `Temporal` 适合长流程编排，但当前单机物理机部署会增加基础设施和运维成本，第一期继续使用现有租约任务模型。
- `RSSHub` 可用于后续网站和 RSS 来源适配研究，但资源来源仍需进入 `resource_candidates` 和统一审核流程，不能绕过策略直接发布。引入前先确认许可证、部署边界和站点授权。

### 13.6 许可证执行规则

每个外部依赖或复制片段进入仓库前必须记录：

```text
项目名称
来源 URL
版本或 commit
许可证
使用方式
修改内容
版权声明和 NOTICE 位置
```

许可证不明确的代码只作为行为参考，不直接复制。新增依赖必须经过仓库既有依赖和许可证检查。

### 13.7 参考资料

- 自动化资源运营平台总方案：[automated-resource-operations-platform-plan.md](automated-resource-operations-platform-plan.md)
- `tg-vault` 早期总体架构（已归档，历史参考）：[archive/resource-platform-architecture.md](archive/resource-platform-architecture.md)
- `tg-vault` 采集域初版计划（已归档，历史参考）：[archive/resource-collector-plan.md](archive/resource-collector-plan.md)
- `tg-vault` Halo 集成计划：[halo-integration-plan.md](halo-integration-plan.md)
- 本地 SyncPan 行为和 provider 参考：[syncpan-replica-analysis/README.md](../../syncpan-replica-analysis/README.md)
- SyncPan 广告清理和目录级植入契约：[domain_f.rs](../../syncpan-replica-analysis/replica/syncpan-replica/crates/syncpan-app/src/commands/domain_f.rs) 和 [ipc_contracts.json](../../syncpan-replica-analysis/replica/syncpan-replica/specs/ipc_contracts.json)
- SyncPan 视频广告处理：[features/media-tools/README.md](../../syncpan-replica-analysis/features/media-tools/README.md) 和 [domain_e_media.rs](../../syncpan-replica-analysis/replica/syncpan-replica/crates/syncpan-app/src/commands/domain_e_media.rs)
- rclone：[github.com/rclone/rclone](https://github.com/rclone/rclone)
- OpenList：[github.com/OpenListTeam/OpenList](https://github.com/OpenListTeam/OpenList)
- RSSHub：[github.com/DIYgod/RSSHub](https://github.com/DIYgod/RSSHub)
- BullMQ：[github.com/taskforcesh/bullmq](https://github.com/taskforcesh/bullmq)
- Temporal：[github.com/temporalio/temporal](https://github.com/temporalio/temporal)

外部项目的许可证和版本应在真正引入或复制代码时重新核对，不能只依据本文记录。

## 14. 实现计划

> 历史计划提示：本阶段顺序早于总方案 M0～M7，仅作背景；当前实施顺序与门禁以 [总方案 §15](automated-resource-operations-platform-plan.md) 和五份实施契约为准。

### 阶段 0：契约和真实账号验证

交付物：provider 契约、数据库草案、测试账号和小文件测试集。

- 固定 `BAIDU`、`QUARK` provider 名称和能力枚举。
- 固定分发计划、目标、副本和分享状态。
- 确定文件指纹、目录 manifest 和版本规则。
- 为百度、夸克各准备一个专用测试账号和测试目录。
- 用单个小文件确认登录、列举、转存、上传、查询、分享和分享检查的真实回包。
- 记录 provider 返回的确认 ID、错误码、限流和过期行为。
- 为每个真实能力建立 provider contract test。

完成标准：不依赖本地 HTTP 200，能够证明目标文件和分享确实存在。

### 阶段 1：分发领域模型和任务接入

交付物：数据库迁移、服务层、任务视图和幂等测试。

- 增加分发计划、目标、副本和分享表。
- 将每个目标映射到现有 `transfer_tasks`。
- 接入现有 worker 租约、执行代次、失败分类和重试。
- 实现同一幂等键重复提交只生成一个计划和一组目标。
- 实现进程中断、租约过期和不确定写入的恢复路径。
- 增加资源候选到资产集合的引用和 manifest 版本。

完成标准：不接真实网盘时，使用 provider fake 可以完整跑通状态机和恢复测试。

### 阶段 1.5：内容清洗和广告处理基础

交付物：来源清洗、文件广告扫描、目录级植入和处理版本闭环。

- 复用 Telegram 来源的广告过滤规则，分别保存原始文本和清洗后的标题、描述、caption。
- 增加资源处理策略、处理版本和处理明细表。
- 实现文件名、路径、扩展名、关键词和正则匹配扫描。
- 实现扫描预览、人工确认、隔离和删除，默认不直接永久删除。
- 实现目录级广告文件复制，支持全部目录、关键词目录、最大深度、数量、顺序或随机模式和冲突策略。
- 为广告清理和广告植入接入现有任务租约、暂停、恢复、取消和失败恢复。
- 在物理机安装并探测 FFmpeg/FFprobe，完成视频输入探测和输出校验。
- 实现视频广告植入的预览计划和临时输出，保留原始视频版本。

完成标准：同一个资源可以生成 `ORIGINAL`、`CLEANED` 或 `BRANDED` 版本，所有删除项和植入项可追溯，处理后的 manifest 和内容指纹可复现。

### 阶段 2：百度来源到自有百度

交付物：百度 `REMOTE_COPY` 闭环。

- 实现百度来源分享解析和文件清单读取。
- 实现百度原生远程转存。
- 轮询转存任务并确认目标文件 ID、文件数量和大小。
- 对启用清洗或广告植入的计划强制走暂存传输，不能把远程转存结果当作处理后版本。
- 创建百度分享并执行健康检查。
- 实现目标副本重复检测和同名冲突策略。
- 将已确认的百度分享加入人工审核页。

完成标准：一个百度来源可以稳定产生一个自有百度副本和一个可访问分享，重试不会产生重复目标。

### 阶段 3：百度来源到自有夸克

交付物：跨网盘暂存传输闭环。

- 实现百度下载或直链获取，并严格校验响应和文件大小。
- 在上传夸克前完成清洗、目录级植入或视频级植入，并保存处理版本。
- 复用本地暂存目录、断点续传、分片上传和临时文件清理。
- 实现夸克分片上传和目标文件确认。
- 实现夸克分享创建和健康检查。
- 增加磁盘空间预估、限速和并发控制。
- 百度目标和夸克目标分别显示进度和错误。

完成标准：一个百度来源可以同时生成百度和夸克两个自有副本，其中一个目标失败时另一个目标仍可发布。

### 阶段 4：多来源发布到 Halo

交付物：一个资源页面展示多个可用网盘来源。

- 扩展发布队列 payload，使其支持 `sources[]`。
- 根据 `externalKey + candidateVersion` 幂等创建或更新 Halo 资源。
- 第一阶段兼容现有 `DownloadSource` 的 URL、名称、类型和提取码字段。
- 保存 provider、share ID、目标文件 ID 和健康状态的扩展元数据。
- 实现部分目标完成时的发布策略。
- 实现 Halo 侧失效来源隐藏和重新发布。

`publishPolicy` 只决定需要一个还是全部目标 `READY`。达到该条件不能替代审核、授权和站点放行校验。

### 阶段 5：运营和健康检查

交付物：可持续运行的管理页面和告警。

- 增加按计划、provider、账号和状态筛选任务。
- 增加目标级失败详情、重试和人工确认。
- 增加分享健康检查定时任务。
- 增加账号会话过期、空间不足、限流和链接失效告警。
- 增加资源副本清理和孤儿目标扫描。
- 增加发布后链接失效反馈到修复队列。

### 阶段 6：夸克到百度和其他来源

交付物：反向跨网盘转存和更多采集适配器。

- 验收夸克到百度的下载、上传、校验和分享。
- 接入 RSS、JSON、网站 Sitemap、详情页和人工 URL 适配器。
- 所有来源继续进入统一候选、去重、审核和发布队列。
- 评估更多网盘 provider，不为每个网盘复制一套业务流程。

## 15. 代码目录建议

```text
backend/src/
├── routes/
│   ├── resourceDistributions.ts
│   └── resourceShares.ts
├── services/resource/
│   ├── distributionService.ts
│   ├── distributionStateMachine.ts
│   ├── manifestService.ts
│   ├── processingPolicyService.ts
│   ├── adCleanService.ts
│   ├── adInsertService.ts
│   └── distributionPublisher.ts
├── services/media/
│   ├── ffmpegRuntime.ts
│   ├── mediaProbe.ts
│   └── videoComposer.ts
├── services/pan/
│   ├── panProvider.ts
│   ├── panProviderRegistry.ts
│   ├── baiduProvider.ts
│   ├── quarkProvider.ts
│   ├── remoteTransfer.ts
│   ├── stagedTransfer.ts
│   ├── verification.ts
│   └── shareHealth.ts
├── workers/
│   ├── resourceDistributionWorker.ts
│   ├── resourceProcessingWorker.ts
│   └── shareHealthWorker.ts
└── db/migrations/
    └── <timestamp>_resource_distribution.sql
```

provider 只处理协议。`distributionService` 负责业务状态和幂等，`transfer_tasks` 负责执行租约和任务控制，`distributionPublisher` 负责 Halo 发布。

## 16. 测试和验收标准

### 单元与契约测试

- provider 能力矩阵和参数校验。
- 来源分享解析、提取码处理和文件清单标准化。
- 目录 manifest 和内容指纹生成。
- 远程转存成功、失败、超时和重复提交。
- 分片上传中断、断点恢复和目标确认。
- 分享创建、链接检查、撤销和重新创建。
- 广告关键词的 `exact`、`contains` 和 `regex` 匹配，以及大小写和路径边界。
- 广告扫描预览不会删除文件，确认删除只影响选中的目标版本。
- 清洗、隔离、恢复和重复执行的幂等性。
- 目录级广告植入的数量、随机选择、最大深度和冲突策略。
- FFprobe 无效媒体、FFmpeg 合成失败、取消和输出校验。
- 同一计划重复提交不重复创建任务。
- 一个目标失败不污染其他目标状态。

### 集成测试

- 百度来源 → 自有百度 → 百度分享。
- 百度来源 → 自有夸克 → 夸克分享。
- 含来源广告文件的资源经过扫描和确认后，目标副本不包含被删除项。
- 资源目录按策略植入自有广告文件，两个网盘副本的 manifest 一致。
- 视频植入后时长、音视频流和内容指纹符合处理版本记录。
- 两个目标并行运行，分别完成。
- 一个目标失败，另一个目标成功并进入发布队列。
- worker 崩溃后租约恢复，不重复创建远端文件。
- Halo 发布请求重试，不重复创建资源或下载来源。
- 分享失效后隐藏对应来源，修复后重新显示。

### 生产验收

- 真实账号凭据只存在物理机的密钥存储或受限配置中。
- Halo 数据库不出现 Cookie、Token、物理路径、临时下载地址或对象存储 key。
- 服务器重启后任务可以恢复，且不会丢失目标状态。
- 每个已发布链接都可以通过健康检查确认。
- 存储空间、并发、限速、失败重试和告警可观察。
- 资源来源经过有效审核，发布记录能区分人工与策略决策并追溯对应证据。
- 原始版本、清洗版本和植入版本可以独立查看和回滚。

## 17. 第一批开发任务清单

> 历史任务清单提示：以下任务为早期拆分，现以总方案 §15 与实施契约的验收编号（MIG/ING/PAN/HAL/OPS）为准。

1. 固定 provider 接口和能力矩阵。
2. 增加分发计划、目标、副本、分享的数据库迁移。
3. 将目标记录接入现有 `transfer_tasks` 和 worker 租约。
4. 使用 fake provider 跑通多目标状态机、幂等和恢复测试。
5. 增加广告清洗和广告植入策略、版本和处理明细。
6. 完成文件广告扫描、预览、隔离或删除的任务闭环。
7. 完成目录级广告文件植入和冲突处理。
8. 接入 FFmpeg/FFprobe，完成视频广告植入预览和输出校验。
9. 接入百度真实账号，完成百度远程转存闭环。
10. 接入夸克真实账号，完成分片上传和分享闭环。
11. 完成百度来源同时分发到百度和夸克。
12. 使用 `resource_halo_publish_outbox`，向 Halo 推送多个分享来源。
13. 加入分享健康检查和失效修复队列。
14. 完成一条经过人工审核、清洗和广告植入的端到端资源验收。
