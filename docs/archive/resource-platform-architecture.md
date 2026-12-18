# TG Vault 与 Halo 资源平台整体架构设计

## 1. 目标与现状

本文定义 `tg-vault` 与 Halo `resource-download` 插件组成资源平台后的系统边界、数据流、服务接口、幂等、失败恢复、安全边界，以及资源与文件的引用关系。

现有系统分工如下：

- `tg-vault` 使用 TypeScript、Express、React、PostgreSQL，负责 Telegram Bot 与用户账号、频道订阅扫描、下载任务、文件索引、文件预览、分片上传和多种存储适配。
- Halo 插件使用 `ResourceItem` 保存资源标题、描述、封面、访问策略、启用状态和下载来源，使用 `DownloadRecord` 记录授权下载审计。
- 插件通过 `reactive-post-content-handler` 将文章中的 `<resource-download resource="..." />` 渲染为下载组件。当前端点为 `GET /apis/resource.halo.run/v1alpha1/resources/{name}` 和 `POST /apis/api.resource.halo.run/v1alpha1/resources/{name}/downloads`。
- `tg-vault` 已有 `/api/files`、`/api/tasks`、`/api/subscriptions`、`/api/storage`、`/api/chunked`，并已有 API Key、签名 URL、任务租约和 reconciliation 能力。

本文将面向用户发布的逻辑产品称为“资源”，将已经写入目标存储并在 `tg-vault.files` 建立索引的对象称为“文件”。

## 2. 总体架构与系统边界

采用双系统协作、单向引用、按需授权下载的架构。

- Halo 是内容与发布入口，负责文章、资源展示、访问策略、登录态和下载授权审计。
- `tg-vault` 是采集与文件系统，负责 Telegram 订阅、下载和重试、目标存储、文件元数据、预览、下载流和文件生命周期。
- Halo 不直连 `tg-vault` 数据库，不保存物理路径、存储对象 key、存储凭据或长期签名 URL。
- `tg-vault` 不管理 Halo 文章、主题和用户目录，只接受经过 Halo 授权的服务请求。
- 两套系统各自拥有 PostgreSQL 和迁移，跨系统一致性由稳定 ID、幂等键、状态查询和补偿任务实现。

```mermaid
flowchart LR
    U[访客或登录用户] --> HWeb[Halo 主题页面]
    A[管理员] --> HAdmin[Halo 管理端]
    A --> TgWeb[tg-vault React 控制台]
    HWeb --> Plugin[resource-download 插件]
    HAdmin --> Plugin
    Plugin --> HDB[(Halo PostgreSQL)]
    Plugin -->|资源查询与授权| Adapter[资源平台适配层]
    TgWeb --> TgAPI[tg-vault Express API]
    Adapter -->|内网 HTTPS + 服务凭据| TgAPI
    TgAPI --> TgDB[(tg-vault PostgreSQL)]
    TgAPI --> Tasks[任务协调器]
    TgAPI --> FileAPI[文件与签名 URL]
    Tasks --> TG[Telegram Bot / User Client]
    Tasks --> Store[本地盘或云存储]
    FileAPI --> Store
```

推荐把部署划分为公开访问区、应用服务区和数据存储区。Halo 到 `tg-vault` 走内网 HTTPS。浏览器只访问 Halo 页面或短时下载地址，不持有 `tg-vault` 管理 API Key。

| 组件 | 负责内容 | 边界 |
| --- | --- | --- |
| Halo 核心 | 登录、文章、主题、用户会话 | 不负责 Telegram 和文件传输 |
| `resource-download` | `ResourceItem`、`DownloadRecord`、资源查询、授权下载 | 不访问 `tg-vault` 数据库 |
| `tg-vault` API | 文件、任务、订阅、上传、存储账户 | 不管理 Halo 文章 |
| Telegram 运行时 | Bot、用户账号、频道扫描、媒体下载和限流 | 不决定 Halo 资源是否公开 |
| worker 与协调器 | 扫描、下载、上传、派生、重试、租约和恢复 | 不渲染公开页面 |
| PostgreSQL | 事务状态、索引、审计和任务数据 | 不存放大文件内容 |
| 本地盘或云存储 | 原文件、缩略图、预览、临时分片 | 不保存资源访问策略 |

## 3. 领域模型和资源文件关系

`tg-vault` 现有核心实体如下：

- `telegram_channel_subscriptions` 是持续扫描计划，包含来源频道、游标、文件过滤、目标存储和下次扫描时间。
- `telegram_background_jobs` 是一次扫描或下载作业，包含扫描状态、下载状态、冷却、暂停、取消和统计计数。
- `telegram_download_items` 是消息中的待下载文件，包含 `source_peer`、`message_id`、文件名、分类、尝试次数和状态。
- `telegram_download_attempts` 记录账号、来源、作用域、租约、状态和错误。
- `transfer_tasks` 提供上传、Telegram 下载和其他传输任务的统一展示状态。
- `files` 是文件索引，包含 `id`、文件名、存储名、类型、大小、路径、来源、媒体派生状态和 `storage_account_id`。
- `storage_accounts` 保存存储提供方配置、启用状态和 probe 结果。
- 分片上传和 Telegram 写入 reconciliation 表示对象已写入但索引结果尚未确认的补偿状态。

Halo 插件的 `ResourceItem.metadata.name` 是稳定资源标识，`spec` 包含 `title`、`description`、`cover`、`accessPolicy`、`enabled` 和 `sources`。每个 `DownloadSource` 当前有 `name`、`type`、`url` 和可选 `extractionCode`。`DownloadRecord` 记录资源名、用户名、来源名、IP、User-Agent、时间和 `AUTHORIZED` 或 `DENIED`。

资源与文件采用逻辑多对多关系。当前插件的来源更适合表达一个来源对应一个下载入口，因此第一阶段以单文件或单压缩包实现，多文件资源通过 manifest 或压缩包暴露。

```mermaid
erDiagram
    RESOURCE_ITEM ||--o{ RESOURCE_SOURCE : contains
    RESOURCE_SOURCE }o--o{ TG_FILE_REF : points_to
    TG_FILE_REF }o--|| TG_FILE : references
    TG_FILE }o--|| STORAGE_ACCOUNT : stored_in
    TG_FILE_REF }o--o| TELEGRAM_ITEM : originated_from
    RESOURCE_ITEM ||--o{ DOWNLOAD_RECORD : audits

    RESOURCE_ITEM { string halo_name PK string access_policy boolean enabled }
    RESOURCE_SOURCE { string source_name string source_type string resource_key string manifest_version }
    TG_FILE_REF { uuid file_id FK string role string snapshot }
    TG_FILE { uuid id PK string name string path uuid storage_account_id FK string status }
    STORAGE_ACCOUNT { uuid id PK string type boolean is_active }
    TELEGRAM_ITEM { uuid id PK string source_peer int message_id string status }
    DOWNLOAD_RECORD { string resource_name FK string username string result datetime created_at }
```

约束如下：

- `ResourceItem` 只引用 `file_id`、`resourceKey` 或 manifest 版本，不引用 `files.path`、`stored_name` 或云存储 key。
- `file_id` 是 `tg-vault` 内部稳定身份。移动文件、切换默认存储和刷新签名 URL都不改变它。
- 文件可以被多个资源复用。资源下架、标题修改和来源解绑默认只解除引用，不删除文件。
- 文件删除前必须检查资源引用、活跃任务、上传会话、存储账户租约和正在进行的下载。
- Telegram 消息是来源证据，不是公开下载身份。重复消息以订阅、来源 peer 和 message ID 去重，公开访问以 `file_id` 和资源绑定版本为准。

## 4. 主要数据流

### 4.1 Telegram 订阅到文件

1. 管理员通过 `/api/subscriptions` 创建订阅，配置频道、文件类型、图片尺寸、广告规则和目标存储。
2. 扫描器读取频道历史，以 `subscription_id + source_peer + message_id` 去重并推进游标。
3. 消息文件进入 `telegram_download_items`，由任务协调器分配 Telegram 账号、目标存储和执行租约。
4. 下载尝试写入 `telegram_download_attempts`。租约和执行代次防止旧 worker 覆盖新结果。
5. 目标存储写入成功后，再提交 `files` 索引并记录来源和存储账户。媒体派生失败只影响缩略图或预览状态，不应回滚已确认的原文件。
6. 任务汇总写入 `telegram_background_jobs` 和 `transfer_tasks`，前端与 Bot 读取统一任务视图。

### 4.2 文件发布为 Halo 资源

1. 运营人员选择状态为 ready 的 `tg-vault` 文件。
2. 适配层只读取显示元数据和可发布状态，不读取路径和存储凭据。
3. Halo 创建或更新 `ResourceItem`。托管来源保存 `provider=TG_VAULT`、`resourceKey`、`fileId` 或 manifest 版本。
4. 发布前调用文件校验接口，确认文件存在、存储账户可用、远端写入 reconciliation 已完成。
5. 页面公开资源元数据和来源名称。下载 URL 在用户点击并通过授权后生成。

当前插件保留外链来源兼容性。新增托管来源时，`url` 不应保存长期地址，而由适配层在授权响应中动态生成。

### 4.3 用户下载

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant H as Halo 插件
    participant HD as Halo DB
    participant T as tg-vault 集成 API
    participant TD as tg-vault DB
    participant S as 目标存储
    B->>H: GET /resources/{name}
    H->>HD: 读取 ResourceItem
    H-->>B: 标题、来源和访问策略
    B->>H: POST /resources/{name}/downloads
    H->>HD: 校验 enabled、accessPolicy、来源
    H->>T: POST /integration/v1/download-authorizations
    T->>TD: 校验 resourceKey、fileId、文件状态
    T->>T: 生成短时票据或签名 URL
    T-->>H: authorizationId、url、expiresAt
    H->>HD: 创建 DownloadRecord
    H-->>B: 下载地址
    B->>T: GET 短时下载地址
    T->>S: 读取文件或跳转云存储签名地址
    S-->>B: 文件内容
```

本地盘或小文件可以由 `tg-vault` 代理流并支持 Range。云存储优先返回提供方短时签名 URL。两种方式都必须绑定 `file_id`、下载类型、过期时间和权限范围。

### 4.4 上传和导入

人工上传使用现有普通上传或分片上传。大文件使用 `/api/chunked/init`、`/api/chunked/chunk`、`/api/chunked/complete`，完成后以 `completed_file_id` 作为发布候选。对象已写入但索引失败时进入 reconciliation，不能用同名文件直接认领或重复创建逻辑文件。

## 5. 服务间 API

以下为目标集成 API。第一阶段可以由 Halo 适配层组合现有 `/api/files`、`/api/tasks` 和 API Key，稳定后实现专用 `/api/integration/v1` 路由。现有管理 API 不作为 Halo 的长期内部协议。

### 5.1 通用约定

- 内网 HTTPS，服务身份使用专用 API Key，后续可升级 mTLS。
- API Key 只授予 `resource:read`、`resource:authorize`、`file:read` 和 `file:download` 所需的最小权限。
- 请求带 `X-Request-Id`。所有状态变更请求带 `Idempotency-Key`。
- 响应统一包含 `requestId`、`code`、`message` 和 `retryable`。
- 使用 ISO 8601 UTC。`expiresAt` 由 `tg-vault` 服务端计算。

### 5.2 文件接口

`GET /api/integration/v1/files/{fileId}` 返回发布校验所需的稳定元数据：

```json
{
  "fileId": "uuid",
  "name": "example.zip",
  "mimeType": "application/zip",
  "size": 123456,
  "source": "telegram",
  "status": "ready",
  "storageAccountId": "uuid",
  "downloadable": true,
  "updatedAt": "2026-11-26T10:00:00Z"
}
```

禁止返回路径、存储密钥、原始 Telegram 引用和长期 URL。

`POST /api/integration/v1/resources/validate` 用于 Halo 发布前批量校验引用，逐项返回 `ready`、`missing`、`storage_unavailable`、`reconciliation_pending` 或 `forbidden`。校验失败时资源不得公开。

`POST /api/integration/v1/download-authorizations` 由 Halo 在访问策略通过后调用：

```json
{
  "resourceKey": "halo-resource-name",
  "sourceName": "主下载",
  "fileIds": ["uuid"],
  "principal": {"type": "halo-user", "id": "user-name"},
  "requestId": "uuid"
}
```

响应包含 `authorizationId`、`sourceName`、`downloadMode`、`url`、`expiresAt` 和文件摘要。相同幂等键在保留期内返回相同授权结果。授权成功不等于文件已下载完成。

`GET /api/integration/v1/files/{fileId}/download-url` 作为兼容接口复用现有 `/api/files/:id/download-url` 语义，但必须按服务身份和资源绑定校验范围，普通用户凭据不能调用。

### 5.3 任务和绑定接口

- `GET /api/integration/v1/tasks/{taskId}` 返回阶段、计数、字节数、错误和 `retryable`。
- `POST /api/integration/v1/tasks/{taskId}/retry` 只重试可重试项，必须带幂等键。
- `POST /api/integration/v1/resource-bindings` 创建或更新 `resourceKey`、来源名、`fileIds` 和 `manifestVersion` 的引用快照。
- `DELETE /api/integration/v1/resource-bindings/{bindingId}` 只解除引用，不删除文件。

## 6. 幂等、并发和一致性

| 场景 | 幂等键或去重依据 | 结果 |
| --- | --- | --- |
| 订阅消息入队 | `subscription_id + source_peer + message_id` | 重试返回原下载项 |
| Telegram 下载 | `download_item_id + execution_generation` | 旧 worker 不能覆盖新结果 |
| 分片完成 | `upload_id + completion_token` | 重复完成返回已有 `file_id` |
| 资源绑定 | `resourceKey + sourceName + manifestVersion` | 重试更新同一快照 |
| 下载授权 | `Idempotency-Key` 或 `requestId` | 返回原授权结果 |
| 下载审计 | `authorizationId` | 一次授权最多一条成功记录 |
| 远端写入补偿 | `operation_id` | 恢复索引或确认清理 |

一致性规则如下：

- PostgreSQL 事务只覆盖索引、任务和状态变更，不把 Telegram 或对象存储网络请求放入长事务。
- 远端对象写入成功后再提交 `files`。无法确认时进入 reconciliation。
- worker 使用租约、过期时间和执行代次。重启后由恢复流程决定重试或人工核对。
- 资源绑定使用 manifest 版本或乐观版本号，旧同步不能覆盖新发布内容。
- 删除分为解除引用、逻辑删除候选和物理删除。物理删除必须确认无引用、无活跃任务和无租约。

## 7. 失败、重试和补偿

可重试错误包括 Telegram 限流、网络超时、临时连接失败、存储 5xx 和云端 token 暂时失效。使用指数退避和随机抖动，默认基准 5 秒、最大 15 分钟。Telegram 冷却时间以服务端返回为准，任务处于 `cooldown_until` 时不主动轮询。

不可重试错误包括文件不存在、来源不存在、访问拒绝、存储配置无效、文件过滤和签名参数非法。返回明确业务错误，修复后由用户操作重试或创建新执行代次。

跨系统补偿流程如下：

1. Halo 授权调用超时，使用同一幂等键重试查询或重新请求。
2. `tg-vault` 已生成授权但 Halo 未写入 `DownloadRecord`，按 `authorizationId` 补写或由对账任务处理。
3. 资源已绑定但文件后来不可用时，返回 `resource_unavailable`，隐藏下载动作并保留资源编辑能力。
4. 存储账户不可用时不自动改写 Halo 资源。恢复后重新执行发布校验。
5. 对象已写入但索引未知时由 reconciliation 处理，不能通过同名对象自动认领。

## 8. 安全边界

- Halo 用户身份只在 Halo 内验证。`tg-vault` 接收经过 Halo 授权的服务请求和最小化用户标识。
- 集成 API 使用独立 API Key，服务 Key 不下发浏览器。API Key 按权限、来源网段和轮换策略管理。
- `PUBLIC`、`LOGIN_REQUIRED`、`DISABLED` 是 Halo 发布策略。`tg-vault` 仍校验文件状态和调用方权限。
- 路径、对象 key、Telegram token、OAuth refresh token 和存储配置不进入 `ResourceItem`、前端响应或普通日志。
- 签名 URL 绑定文件 ID、下载类型、过期时间和签名版本，建议有效期 1 至 5 分钟。原文件、预览和缩略图使用不同签名类型。
- Range 下载在建立响应前仍需完成签名校验和文件权限校验。
- `resourceKey`、`sourceName`、`fileId` 和 `taskId` 严格校验，拒绝路径穿越和任意 URL 重定向。托管来源 URL 只能由服务端生成。
- Halo 到 `tg-vault` 设置超时、重试上限和熔断。错误响应不得暴露 PostgreSQL、Telegram 或存储提供方内部细节。
- 沿用现有 Helmet、速率限制、会话和签名 URL中间件。生产环境强制 HTTPS并限制 CORS 来源。

## 9. 可观测性和运维

跨系统请求记录 `requestId`、`authorizationId`、`resourceKey`、`fileId`、`taskId` 和结果码，不记录凭据和完整下载 URL。重点监控 Telegram 扫描延迟、下载成功率、重复项、失败项、reconciliation 等待时长、存储 probe 失败、授权成功率、集成延迟和签名过期失败率。

健康检查继续区分存活和就绪。`/livez` 只表示进程存活，`/readyz` 和 `/deepz` 反映 PostgreSQL、存储初始化、Telegram Bot 和用户账号运行时状态。Halo 页面不能把 `readyz` 失败直接解释为资源不存在。

## 10. 阶段性落地顺序

### 阶段一：引用规范和单文件闭环

1. 固定 `resourceKey`、`fileId`、来源名和 manifest 版本格式。
2. 在 `DownloadSource` 扩展数据中区分 `EXTERNAL_URL` 和 `TG_VAULT`，保留现有外链兼容性。
3. 增加发布前文件校验，禁止绑定不存在、未完成或待补偿文件。
4. 先用现有 `files`、`download-url` 和 API Key 完成单文件下载闭环。

### 阶段二：专用集成 API

1. 增加 `/api/integration/v1` 和最小权限 API Key。
2. 实现文件查询、批量校验、下载授权、任务查询和引用解绑。
3. 用 `authorizationId` 关联 Halo `DownloadRecord`，增加对账任务。
4. 固定幂等键保留期、错误码、超时和重试策略。

### 阶段三：Telegram 自动发布候选

1. 订阅完成后提供候选文件列表或事件。
2. 运营规则决定更新资源、创建草稿或仅通知，不自动公开未知来源。
3. 用 `telegram_download_items` 与 `files` 的源信息生成可审计绑定。
4. 对重复消息、文件替换和资源版本更新使用 manifest 版本。

### 阶段四：多文件资源和运营能力

1. 引入资源清单，支持多个文件、版本和校验值。
2. 对大批量资源提供压缩包或清单下载，减少前台授权请求。
3. 增加下架、文件替换、引用扫描、孤儿文件报告和手工补偿入口。

## 11. 关键决策

1. **Halo 不直连 `tg-vault` 数据库。** 两套系统迁移和权限模型不同，直连会暴露 `files.path`、存储配置和 Telegram 内部状态。服务 API 与稳定 ID 足够支持资源管理。
2. **下载地址按需生成。** 资源和文章生命周期长于签名 URL，长期地址会造成过期、泄露和存储迁移问题。
3. **资源下架不等于文件删除。** 文件可能被多个资源复用，解除引用和物理删除必须分开。
4. **采用远端写入加本地索引的补偿一致性。** PostgreSQL 事务不能覆盖 Telegram 和各种存储提供方，reconciliation 是重启和网络异常下的事实来源。
5. **先兼容现有插件模型，再扩展 manifest。** 先用单文件或单压缩包打通链路，再支持真正的多文件资源。

## 12. 验收标准

- 重复扫描不会重复产生文件任务或资源绑定。
- 同一授权请求重试不会重复产生业务结果，并能关联审计记录。
- Halo 资源中没有物理路径、存储凭据、Telegram token 和长期签名 URL。
- 远端写入与索引不一致时可恢复或明确标记待处理。
- 资源下架不会误删其他资源引用的文件。
- Telegram 限流、存储不可用或跨系统超时时，状态可查询、可重试、可补偿。
- `PUBLIC`、`LOGIN_REQUIRED`、`DISABLED` 语义符合预期。
- 普通浏览器请求不能调用 `tg-vault` 管理接口，也不能通过篡改 `fileId` 访问未授权文件。

## 13. 相关现有代码位置

- `backend/src/routes/files.ts`：文件查询、预览、下载、签名地址和文件操作。
- `backend/src/routes/subscriptions.ts`：Telegram 订阅配置和管理。
- `backend/src/routes/tasks.ts`：统一任务、失败、暂停、继续、取消和重试。
- `backend/src/routes/storage.ts`：存储账户和连接测试。
- `backend/src/routes/chunkedUpload.ts`：分片上传和补偿入口。
- `backend/src/middleware/apiKey.ts`：API Key 验证和权限检查。
- `backend/src/middleware/signedUrl.ts`：预览、缩略图和下载签名 URL。
- `backend/src/db/schema.sql`：`files`、`storage_accounts`、Telegram、订阅和 reconciliation 表。
- `halo-plugin-resource-download/src/main/java/com/kuankuanya/resourcedownload/model/ResourceItem.java`：资源模型。
- `halo-plugin-resource-download/src/main/java/com/kuankuanya/resourcedownload/model/DownloadRecord.java`：下载审计模型。
- `halo-plugin-resource-download/src/main/java/com/kuankuanya/resourcedownload/endpoint/ResourceDownloadEndpoint.java`：资源查询和授权端点。