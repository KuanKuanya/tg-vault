# Halo resource-download 插件改造计划

## 1. 目标与范围

本计划面向 Halo 的 `resource-download` 插件，目标是把资源导入、更新、发布和下载能力统一到插件内部，同时接入 TG Vault 的文件索引和下载能力。插件负责资源元数据、来源编排、发布审计、访问授权和管理端。文件内容继续由实际来源或存储提供，插件不复制 TG Vault 文件二进制。

本次只定义改造方案，不修改现有 TG Vault 代码。实现阶段应以目标 Halo 版本的插件 API 和现有管理端组件为准，必要时把文档中的包名映射到项目实际命名空间。

> **2026-12-16 说明**：本文继续作为插件领域模型、导入/下载 API、RBAC、幂等和下载凭证设计的背景依据；发布绑定、单调版本、字段锁、人工下架保护、无来源撤回/恢复、分步回执与站长操作并发条件以 [总方案 §11](automated-resource-operations-platform-plan.md) 和 [M2 发布契约](resource-m2-halo-contract.md) 为准。两者不一致时按总方案与契约执行，本文旧接口/迁移阶段不再单独作为实现排期。

现有 TG Vault 的能力映射如下。

| 现有 TG Vault 能力 | 插件侧目标对象 | 说明 |
| --- | --- | --- |
| `files` 表和 `/api/files` | `ResourceItem` | 资源索引、文件名、大小、媒体类型、来源和存储账号信息 |
| `transfer_tasks`、`telegram_background_jobs` | `DownloadRecord`、`ResourceDownloadTask` | 下载任务、进度、失败信息和恢复状态 |
| `telegram_channel_subscriptions` | `ResourceSourceBinding` | 频道订阅、日期范围、标签、类型筛选和目标目录 |
| `telegram_download_items` | `SourceObjectRef` | Telegram 来源消息、频道消息 ID、文件名、分组和下载状态 |
| `telegram_download_attempts` | `DownloadAttempt` | 账号级尝试、租约、冷却和错误审计 |
| `/api/files/:id/download-url`、签名 URL | `DownloadGrant` | 短时下载凭证和兼容旧客户端的跳转 |
| TG Vault Web 管理端文件、任务、订阅、设置页面 | Halo 管理端资源、发布、来源、记录页面 | 新增插件页面，保留 TG Vault 原管理端职责边界 |
| API Key 和 Web Session | `PluginPrincipal`、`ResourcePermissionEvaluator` | 外部导入调用和管理端用户调用分别鉴权 |

## 2. 设计原则

1. `ResourceItem` 只保存可检索、可发布和可审计的元数据，二进制对象由来源适配器按需读取。
2. 发布状态和下载状态分离。资源可以已发布但暂时无法下载，也可以下载完成但尚未发布。
3. 所有写接口支持 `Idempotency-Key`。重复请求返回第一次请求的结果或明确的冲突，不重复创建资源、发布记录和下载记录。
4. 动态来源通过 SPI 接入。TG Vault、Halo 内部附件和 `CustomEndpoint` 都实现同一套来源接口。
5. 临时下载凭证只授予单个资源和单个用途，默认一次使用、短时有效，并可撤销。原始来源凭据不得下发给用户端。
6. 兼容现有用户端的路径和响应字段。新增能力通过插件命名空间提供，避免覆盖 TG Vault 既有 `/api/files` 路由。

## 3. 插件模块与 Java 包结构

建议插件使用 Spring Boot 风格分层，包名以 `run.halo.resource.download` 为根。

```text
run.halo.resource.download
├── ResourceDownloadPlugin.java
├── config
│   ├── ResourceDownloadProperties.java
│   ├── ResourceDownloadWebConfig.java
│   ├── ResourceDownloadSecurityConfig.java
│   └── ResourceDownloadJacksonConfig.java
├── domain
│   ├── ResourceItem.java
│   ├── ResourceRevision.java
│   ├── ResourcePublishRecord.java
│   ├── DownloadRecord.java
│   ├── DownloadAttempt.java
│   ├── DownloadGrant.java
│   ├── ResourceSource.java
│   ├── ResourceSourceBinding.java
│   ├── SourceObjectRef.java
│   ├── CustomEndpoint.java
│   ├── PostContent.java
│   ├── IdempotencyRecord.java
│   └── AuditEvent.java
├── application
│   ├── ResourceImportService.java
│   ├── ResourceUpdateService.java
│   ├── ResourcePublishService.java
│   ├── ResourceQueryService.java
│   ├── DownloadGrantService.java
│   ├── DownloadRecordService.java
│   ├── SourceBindingService.java
│   ├── CustomEndpointService.java
│   ├── IdempotencyService.java
│   └── ResourcePermissionService.java
├── source
│   ├── ResourceSourceProvider.java
│   ├── ResourceSourceResolver.java
│   ├── HaloAttachmentSourceProvider.java
│   ├── TgVaultSourceProvider.java
│   ├── CustomEndpointSourceProvider.java
│   ├── PostContentHandler.java
│   ├── PostContentHandlerRegistry.java
│   ├── TelegramPostContentHandler.java
│   └── SourceCredentialResolver.java
├── persistence
│   ├── ResourceItemRepository.java
│   ├── ResourceRevisionRepository.java
│   ├── ResourcePublishRecordRepository.java
│   ├── DownloadRecordRepository.java
│   ├── DownloadAttemptRepository.java
│   ├── DownloadGrantRepository.java
│   ├── ResourceSourceRepository.java
│   ├── ResourceSourceBindingRepository.java
│   ├── CustomEndpointRepository.java
│   ├── IdempotencyRecordRepository.java
│   └── AuditEventRepository.java
├── web
│   ├── publicapi
│   │   ├── ResourceQueryController.java
│   │   ├── DownloadController.java
│   │   └── DownloadGrantController.java
│   ├── admin
│   │   ├── ResourceAdminController.java
│   │   ├── PublishAdminController.java
│   │   ├── SourceAdminController.java
│   │   ├── CustomEndpointAdminController.java
│   │   ├── DownloadRecordAdminController.java
│   │   └── PermissionAdminController.java
│   └── dto
│       ├── ResourceImportRequest.java
│       ├── ResourceUpdateRequest.java
│       ├── ResourceResponse.java
│       ├── PublishRequest.java
│       ├── DownloadGrantRequest.java
│       ├── SourceBindingRequest.java
│       ├── CustomEndpointRequest.java
│       └── ApiErrorResponse.java
├── security
│   ├── PluginPrincipal.java
│   ├── PluginAuthenticationFilter.java
│   ├── ResourcePermissionEvaluator.java
│   ├── DownloadGrantVerifier.java
│   └── RateLimitService.java
├── task
│   ├── ResourceImportTask.java
│   ├── DynamicSourceRefreshTask.java
│   ├── DownloadTaskDispatcher.java
│   ├── DownloadTaskWorker.java
│   └── LeaseRecoveryTask.java
└── migration
    └── ResourceDownloadMigrationRunner.java
```

`ResourceDownloadPlugin` 只负责插件生命周期、路由注册、定时任务注册和迁移入口。业务逻辑放在 `application` 层，控制器不直接访问仓储层。

## 4. 核心领域模型

### 4.1 `ResourceItem`

`ResourceItem` 是对外展示和发布的稳定资源身份。

| 字段 | 类型 | 约束与用途 |
| --- | --- | --- |
| `id` | `UUID` | 插件内部主键 |
| `siteId` | `String` | Halo 站点或租户标识，单站点部署也保留字段 |
| `slug` | `String` | 对外稳定标识，站点内唯一 |
| `title` | `String` | 展示标题 |
| `description` | `String` | 资源说明，可来自文章内容或手工编辑 |
| `fileName` | `String` | 下载时的建议文件名 |
| `mimeType` | `String` | MIME 类型 |
| `size` | `Long` | 字节数，未知时允许为空 |
| `contentHash` | `String` | 可选 SHA-256，用于去重和来源变更判断 |
| `sourceType` | `ResourceSourceType` | `HALO_ATTACHMENT`、`TG_VAULT`、`CUSTOM_ENDPOINT`、`POST_CONTENT` |
| `sourceRef` | `String` | 来源对象稳定引用，不保存临时 URL |
| `sourceVersion` | `String` | 来源版本、消息 ID 或 ETag |
| `metadata` | `JsonNode` | 扩展元数据，禁止存放明文密钥 |
| `status` | `ResourceStatus` | `DRAFT`、`PUBLISHED`、`UNPUBLISHED`、`ARCHIVED`、`BROKEN` |
| `version` | `Long` | 乐观锁版本 |
| `createdBy`、`updatedBy` | `String` | Halo 用户或外部调用方标识 |
| `publishedAt` | `Instant` | 最近一次发布成功时间 |
| `createdAt`、`updatedAt` | `Instant` | 审计时间 |
| `deletedAt` | `Instant` | 软删除时间 |

资源唯一性使用 `(site_id, source_type, source_ref)`。当调用方明确提供 `slug` 时，再增加 `(site_id, slug)` 唯一约束。更新必须携带 `expectedVersion` 或 `If-Match`，防止管理端覆盖他人修改。

### 4.2 `DownloadRecord` 和 `DownloadAttempt`

`DownloadRecord` 表示用户对一个资源发起的一次完整下载请求，`DownloadAttempt` 表示该请求中的一次来源读取或重试。

`DownloadRecord` 至少包含 `id`、`resourceId`、`principalId`、`requestId`、`idempotencyKey`、`status`、`bytesTransferred`、`grantId`、`clientType`、`userAgentHash`、`ipHash`、`startedAt`、`completedAt`、`failureCode` 和 `failureMessage`。状态为 `REQUESTED`、`AUTHORIZED`、`STREAMING`、`SUCCEEDED`、`FAILED`、`CANCELLED` 或 `EXPIRED`。

`DownloadAttempt` 至少包含 `id`、`downloadRecordId`、`provider`、`sourceRef`、`leaseToken`、`status`、`retryCount`、`startedAt`、`finishedAt` 和结构化错误。状态为 `RUNNING`、`SUCCEEDED`、`FAILED`、`RETRYABLE` 或 `CANCELLED`。同一 `DownloadRecord` 可有多个尝试，但只有一个成功结算。

### 4.3 `ResourceRevision` 和 `ResourcePublishRecord`

每次导入或更新先产生 `ResourceRevision`，保存请求摘要、字段快照、内容哈希、变更人和变更原因。`ResourcePublishRecord` 记录发布动作，至少包含 `resourceId`、`revisionId`、`action`、`fromStatus`、`toStatus`、`operatorId`、`requestId`、`result`、`errorCode` 和时间。

发布动作限定为 `PUBLISH`、`UNPUBLISH`、`ARCHIVE` 和 `RESTORE`。只有通过校验的修订版本可以发布。发布记录不可更新，只允许追加补偿记录。

### 4.4 `CustomEndpoint`

`CustomEndpoint` 用于动态来源和外部导入，字段包括 `id`、`code`、`name`、`baseUrl`、`httpMethod`、`requestTemplate`、`responseMapping`、`credentialRef`、`connectTimeoutMs`、`readTimeoutMs`、`cacheTtlSeconds`、`enabled`、`lastCheckedAt`、`lastError`、`createdBy` 和时间字段。

`credentialRef` 只指向 Halo Secret、插件加密配置或外部密钥管理器中的凭据。管理端回显时只返回凭据是否已配置，不返回原值。模板引擎必须限制可访问变量、禁止执行代码和禁止通过模板读取环境变量。

### 4.5 来源接口与 `PostContentHandler`

```java
public interface ResourceSourceProvider {
    ResourceSourceType supports();

    SourceMetadata resolve(SourceObjectRef ref, SourceResolveContext context);

    ResourceContent open(SourceObjectRef ref, DownloadOpenContext context);

    Optional<SourceVersion> checkVersion(SourceObjectRef ref, SourceCheckContext context);
}
```

`TgVaultSourceProvider` 负责调用 TG Vault 文件索引、申请下载 URL 和读取流。`HaloAttachmentSourceProvider` 负责 Halo 本地附件或对象存储。`CustomEndpointSourceProvider` 负责受限 HTTP 请求。

```java
public interface PostContentHandler {
    String handlerId();

    boolean supports(PostContent content, HandlerContext context);

    List<ResourceCandidate> extract(PostContent content, HandlerContext context);
}
```

`TelegramPostContentHandler` 处理 Telegram 消息中的文件链接、频道来源、消息 ID、媒体组和 caption。处理器只生成待确认的 `ResourceCandidate`，不直接写数据库。`PostContentHandlerRegistry` 按优先级执行处理器，并对同一个 `sourceRef` 去重。

## 5. TG Vault 文件来源设计

### 5.1 接入方式

新增 `TgVaultSourceProvider` 和 `TgVaultClient`，初版使用现有 TG Vault HTTP 接口，不改变 TG Vault 用户端。

| 用途 | TG Vault 接口 | 插件行为 |
| --- | --- | --- |
| 查询文件 | `GET /api/files` | 按文件 ID、来源、文件夹或关键字定位资源 |
| 查询单文件 | `GET /api/files/{id}` | 读取文件名、类型、大小、来源和存储信息 |
| 申请临时下载地址 | `GET /api/files/{id}/download-url` 或 `POST /api/auth/sign-url` | 插件服务端调用，用户端只接收插件自己的凭证 |
| 读取流 | `GET /api/files/{id}/download` 或返回的签名地址 | 插件流式转发，支持 Range、Content-Length 和 ETag |
| 任务与失败信息 | `GET /api/tasks`、失败详情接口 | 管理端展示导入或下载失败原因 |

`CustomEndpoint` 中保存 TG Vault 的 `baseUrl` 和 API Key 引用。调用 `TgVaultClient` 时使用连接池、超时、重试和熔断。API Key 通过 `X-API-Key` 发送，禁止写入日志。插件只保存 `tgVaultFileId`、源系统版本、文件哈希和必要元数据。

### 5.2 导入流程

1. 管理端或外部调用方提交 TG Vault 文件 ID、目标 slug、标题覆盖值和 `Idempotency-Key`。
2. `ResourceImportService` 校验 `CustomEndpoint`，读取 TG Vault 文件元数据并规范化文件名、MIME 类型和大小。
3. 以 `(siteId, TG_VAULT, fileId)` 查询 `ResourceItem`。不存在时创建资源和第一条 `ResourceRevision`，存在时按 `updateMode` 执行更新或返回冲突。
4. 事务内写入 `IdempotencyRecord`、资源、修订版本和导入审计事件。事务提交后再执行可选的来源可读性检查。
5. 需要立即发布时调用 `ResourcePublishService`。发布失败只保留草稿和失败发布记录，不回滚已经成功的导入。

### 5.3 下载流程

1. 用户调用插件下载接口，`DownloadGrantService` 校验资源状态、站点权限、来源可用性和频率限制。
2. 插件写入 `DownloadRecord`，创建只绑定一个资源的 `DownloadGrant`。
3. `TgVaultSourceProvider` 服务端申请 TG Vault 临时 URL，校验返回的文件名、MIME 类型和大小后开始流式转发。
4. 插件支持 Range 请求。来源返回 301、302 或签名地址时只在服务端跟随，避免把 TG Vault API Key 暴露给浏览器。
5. 流结束后结算 `DownloadRecord`。网络中断、上游 5xx、签名过期和速率限制分别映射为可重试错误，权限失败和资源不存在映射为不可重试错误。

## 6. 动态来源与发布策略

`ResourceSource` 描述来源配置，`ResourceSourceBinding` 描述来源和资源之间的关联。来源绑定字段包括 `sourceId`、`resourceId`、`externalKey`、`refreshMode`、`refreshCron`、`lastVersion`、`lastCheckedAt`、`lastError` 和 `enabled`。

支持以下来源模式。

- `STATIC` 只使用当前 `sourceRef`，适合单文件导入。
- `POLLING` 由 `DynamicSourceRefreshTask` 按 Cron 拉取 `CustomEndpoint` 或 TG Vault 查询结果。
- `WEBHOOK` 接收外部系统的变更通知，通知本身只触发异步刷新。
- `POST_CONTENT` 由 `PostContentHandler` 从文章、Telegram caption 或 Halo 内容中提取候选资源。

刷新采用“发现、比较、生成修订、按策略发布”四步。默认只自动更新草稿，自动发布必须由资源级 `autoPublish` 和操作者权限同时允许。来源删除或不可见时把绑定标记为 `BROKEN`，保留已发布资源和历史版本，避免外部短暂故障导致页面内容消失。

## 7. API 设计

插件 API 统一使用 `/apis/resource-download/v1`。响应包含 `requestId`，错误使用 `code`、`message`、`details` 和 `retryable` 字段。分页使用 `page`、`size` 和 `total`，管理端列表应支持稳定排序和游标扩展。

### 7.1 用户端 API

| 方法与路径 | 权限 | 作用 |
| --- | --- | --- |
| `GET /resources` | `resource:read` | 查询已发布资源，支持 `q`、`sourceType`、`mimeType`、`tag` 和分页 |
| `GET /resources/{resourceId}` | `resource:read` | 查询资源详情、可用状态和版本信息 |
| `POST /resources/{resourceId}/download-grants` | `resource:download` | 创建临时下载凭证 |
| `GET /downloads/{grantToken}` | `resource:download` 或凭证本身 | 消费临时凭证并流式下载 |
| `GET /resources/{resourceId}/download` | `resource:download` | 兼容无凭证客户端，服务端先签发并立即消费一次凭证 |
| `GET /resources/{resourceId}/preview` | `resource:preview` | 图片、音视频和文档预览，复用下载授权校验 |

`POST /resources/{resourceId}/download-grants` 请求体支持 `purpose`、`filenameMode`、`expiresInSeconds` 和 `clientRequestId`。服务端把有效期限制在 60 秒到 3600 秒，默认 300 秒。响应返回 `grantToken`、`downloadUrl`、`expiresAt`、`resourceId`、`fileName`、`mimeType` 和 `size`。响应中不返回 TG Vault URL、API Key、存储账号 ID 或内部路径。

### 7.2 导入与更新 API

| 方法与路径 | 权限 | 作用 |
| --- | --- | --- |
| `POST /admin/resources:import` | `resource:import` | 从 Halo 附件、TG Vault 文件或外部端点导入资源 |
| `PUT /admin/resources/{resourceId}` | `resource:update` | 更新标题、说明、slug、来源引用和展示元数据 |
| `POST /admin/resources/{resourceId}:refresh` | `resource:update` | 立即刷新动态来源 |
| `GET /admin/resources/{resourceId}/revisions` | `resource:read` | 查询资源修订历史 |
| `POST /admin/resources/{resourceId}:publish` | `resource:publish` | 发布或更新已发布版本 |
| `POST /admin/resources/{resourceId}:unpublish` | `resource:publish` | 下线资源 |
| `POST /admin/resources/{resourceId}:archive` | `resource:delete` | 归档资源 |

`ResourceImportRequest` 至少包含 `sourceType`、`sourceRef`、`title`、`description`、`slug`、`tags`、`updateMode`、`publishMode`、`expectedVersion` 和可选 `metadata`。`updateMode` 为 `CREATE_ONLY`、`UPSERT` 或 `REPLACE_SOURCE`。`CREATE_ONLY` 遇到同一来源返回 409，`UPSERT` 只更新允许变更的字段，`REPLACE_SOURCE` 需要 `resource:update-source` 权限并新建修订版本。

### 7.3 来源和 `CustomEndpoint` 管理 API

| 方法与路径 | 权限 | 作用 |
| --- | --- | --- |
| `GET /admin/sources` | `source:read` | 查询来源和健康状态 |
| `POST /admin/sources` | `source:manage` | 创建 TG Vault、Halo 附件或自定义来源 |
| `PATCH /admin/sources/{sourceId}` | `source:manage` | 更新地址、策略和刷新配置 |
| `POST /admin/sources/{sourceId}:test` | `source:manage` | 测试连通性和最小权限 |
| `GET /admin/endpoints` | `endpoint:read` | 查询 `CustomEndpoint`，脱敏凭据 |
| `POST /admin/endpoints` | `endpoint:manage` | 创建受限动态端点 |
| `PATCH /admin/endpoints/{endpointId}` | `endpoint:manage` | 更新模板、映射、超时和启用状态 |
| `POST /admin/endpoints/{endpointId}:rotate-secret` | `endpoint:manage-secret` | 轮换密钥引用 |

### 7.4 发布记录和下载记录 API

| 方法与路径 | 权限 | 作用 |
| --- | --- | --- |
| `GET /admin/publish-records` | `audit:read` | 按资源、操作者、结果和时间范围查询发布记录 |
| `GET /admin/resources/{resourceId}/publish-records` | `audit:read` | 查询单资源发布历史 |
| `GET /admin/download-records` | `download:audit` | 查询下载请求、来源、状态和失败原因 |
| `GET /admin/download-records/{recordId}` | `download:audit` | 查看单次下载及尝试详情 |
| `POST /admin/download-records/{recordId}:retry` | `download:retry` | 对可重试失败创建新的尝试 |
| `POST /admin/download-grants/{grantId}:revoke` | `resource:grant-revoke` | 撤销尚未消费的临时凭证 |

## 8. 临时下载凭证

`DownloadGrant` 存储 `id`、`tokenHash`、`resourceId`、`principalId`、`purpose`、`issuedAt`、`expiresAt`、`consumedAt`、`revokedAt`、`maxUses`、`usedCount`、`requestId` 和 `createdBy`。数据库只存令牌哈希。令牌使用高熵随机值，URL 中使用不透明令牌，不把资源 ID、用户 ID 或来源信息编码到令牌中。

凭证校验顺序如下。

1. 校验令牌格式、哈希、有效期、撤销状态和使用次数。
2. 加载资源并确认状态为 `PUBLISHED`，执行资源级权限判断。
3. 使用数据库原子更新占用凭证，防止并发双消费。需要 Range 重试时按 `maxUses` 设为短期多次使用，并绑定同一个 `DownloadRecord`。
4. 创建或关联 `DownloadRecord`，然后调用来源提供器打开流。
5. 完成、失败或取消时写入终态和审计事件。

兼容 TG Vault 的签名 URL 时，`TgVaultSourceProvider` 只把 TG Vault 签名 URL 保存在短生命周期内存对象中，不落库。插件返回自己的 `downloadUrl`。旧客户端继续访问原 TG Vault `/api/files/{id}/download`，不经过插件。

## 9. RBAC 与鉴权

插件定义以下权限，并在 Halo 管理端以权限码注册。

| 权限 | 作用 |
| --- | --- |
| `resource:read` | 查看已发布资源和允许范围内的草稿 |
| `resource:import` | 创建导入请求 |
| `resource:update` | 修改资源元数据和刷新来源 |
| `resource:update-source` | 替换来源引用 |
| `resource:publish` | 发布、下线和恢复资源 |
| `resource:delete` | 归档资源 |
| `resource:download` | 下载已发布资源 |
| `resource:preview` | 预览资源 |
| `resource:grant-revoke` | 撤销临时凭证 |
| `source:read` | 查看来源配置的非敏感字段 |
| `source:manage` | 创建和修改来源 |
| `endpoint:read` | 查看自定义端点的脱敏配置 |
| `endpoint:manage` | 修改自定义端点 |
| `endpoint:manage-secret` | 写入或轮换来源凭据 |
| `download:audit` | 查看下载记录和失败详情 |
| `download:retry` | 重试可恢复的下载 |
| `audit:read` | 查看发布和安全审计 |

默认角色建议如下。

- `resource-viewer` 拥有 `resource:read`、`resource:download` 和 `resource:preview`。
- `resource-editor` 额外拥有 `resource:import`、`resource:update` 和 `source:read`。
- `resource-publisher` 额外拥有 `resource:publish`、`audit:read` 和 `download:audit`。
- `resource-admin` 拥有插件全部权限，但凭据轮换仍写入独立审计事件。

管理端请求沿用 Halo 会话认证。外部自动化调用使用插件专用 API Token 或 Halo 个人访问令牌，令牌只映射到权限集合和可选来源范围。不要复用 TG Vault Web Session。TG Vault API Key 只由服务端 `TgVaultClient` 使用。

## 10. 幂等、并发和一致性

### 10.1 幂等键规则

所有 `POST` 写接口要求或自动生成请求幂等键。`IdempotencyRecord` 使用 `(principalId, endpoint, idempotencyKey)` 唯一约束，保存请求体 SHA-256、响应状态、响应摘要、资源 ID、创建时间和过期时间。

- 相同键、相同请求摘要返回原响应，状态码保持一致。
- 相同键、不同请求摘要返回 `409 IDEMPOTENCY_KEY_REUSED`。
- 正在执行的相同请求返回 `202` 和原 `requestId`，调用方可查询任务。
- 幂等记录默认保留 7 天，发布和审计关联记录保留周期更长。

### 10.2 资源更新

`ResourceItem.version` 使用乐观锁。导入和更新在同一事务内锁定资源唯一键对应的行或使用数据库唯一约束兜底。发布操作必须绑定 `revisionId`，不能直接发布管理端当前未确认的字段集合。

### 10.3 下载结算

下载记录采用状态机和租约。工作线程领取 `DownloadAttempt` 时写入 `leaseToken` 和 `leaseExpiresAt`。租约过期后由 `LeaseRecoveryTask` 把 `RUNNING` 恢复为 `RETRYABLE` 或 `FAILED`。来源对象已经写入但索引更新失败时，追加补偿任务，避免重复下载和重复发布。

### 10.4 动态来源刷新

同一个 `ResourceSourceBinding` 同时只能有一个刷新租约。Webhook 和定时任务都先写入 `RefreshRequest` 的幂等事件，再由队列合并短时间内的重复刷新。来源版本未变化时不创建新修订版本。

## 11. 数据库表与索引

插件使用独立迁移脚本，表名建议统一使用 `rd_` 前缀，避免与 Halo 核心表和未来插件冲突。

| 表 | 关键字段与索引 |
| --- | --- |
| `rd_resource_item` | `(site_id, source_type, source_ref)` 唯一、`(site_id, slug)` 唯一、状态、更新时间和全文检索索引 |
| `rd_resource_revision` | `resource_id, version` 唯一，创建时间索引 |
| `rd_resource_publish_record` | `resource_id, created_at`，`request_id` 唯一 |
| `rd_download_record` | `resource_id, created_at`、`principal_id, created_at`、`status, created_at` |
| `rd_download_attempt` | `download_record_id, created_at`、`status, lease_expires_at` |
| `rd_download_grant` | `token_hash` 唯一、`expires_at`、`resource_id, revoked_at` |
| `rd_resource_source` | `code` 唯一、`type, enabled` |
| `rd_resource_source_binding` | `(source_id, external_key)` 唯一、`next_refresh_at`、`status` |
| `rd_custom_endpoint` | `code` 唯一、启用状态和健康检查时间 |
| `rd_idempotency_record` | `(principal_id, endpoint, idempotency_key)` 唯一、`expires_at` |
| `rd_audit_event` | `event_type, created_at`、`actor_id, created_at` |

建议使用 `created_at`、`updated_at` 的 UTC 时间。大表按月份或按时间范围分区应在压测确认后实施，不在第一版引入。所有索引和唯一约束必须在并发导入、重复 Webhook 和双击发布测试下验证。

## 12. 管理端改造

新增一个 `resource-download` 管理菜单，包含资源列表、导入、资源详情、修订历史、发布记录、来源、端点和下载审计。

- 资源列表支持按状态、来源类型、MIME 类型、更新时间和关键字筛选，显示来源健康状态和最近下载状态。
- 导入弹窗支持 Halo 附件、TG Vault 文件 ID、批量来源引用和 `PostContentHandler` 预览。确认前展示去重结果、字段变更和发布动作。
- 资源详情支持查看当前版本、修订差异、来源绑定、发布历史和下载统计。
- 来源页面支持 TG Vault 连接测试、权限范围、刷新计划和最近错误。凭据字段只支持重新配置，不支持回显。
- 下载审计页面支持按资源、操作者、客户端、状态和时间范围查询。失败详情显示可重试判断和脱敏的上游错误码。
- 所有破坏性操作使用 Halo 管理端确认组件，并在按钮禁用期间阻止重复提交。

管理端 API 客户端应集中在 `resource-download` 插件前端模块，使用统一错误处理和 `requestId` 展示。现有 TG Vault Web 管理端页面继续管理 TG Vault 文件、Telegram 账号、订阅和存储配置，插件页面只引用其公开状态，不复制其管理功能。

## 13. 测试计划

### 13.1 单元测试

- `ResourceImportServiceTest` 覆盖新建、`CREATE_ONLY` 冲突、`UPSERT`、来源替换、字段规范化和哈希去重。
- `ResourcePublishServiceTest` 覆盖发布、下线、归档、恢复、版本冲突和失败记录追加。
- `TgVaultSourceProviderTest` 使用 WireMock 或等价 HTTP Stub 覆盖元数据读取、签名 URL、Range、重定向、超时、401、404、429 和 5xx。
- `PostContentHandlerRegistryTest` 覆盖处理器优先级、候选去重、无效来源和媒体组。
- `DownloadGrantServiceTest` 覆盖过期、撤销、重复消费、并发消费、用途不匹配和资源下线。
- `IdempotencyServiceTest` 覆盖相同请求重放、请求摘要冲突、并发首次请求和过期清理。
- `ResourcePermissionServiceTest` 覆盖角色、个人令牌、来源范围和资源状态组合。

### 13.2 数据库和集成测试

- 使用 Testcontainers PostgreSQL 执行全部 `rd_` 迁移，验证唯一约束、乐观锁、租约恢复和清理任务。
- 使用 WebTestClient 或 Halo 测试工具验证公开 API、管理 API、错误响应、分页和权限码。
- 模拟 TG Vault 的 `/api/files`、`download-url` 和流式下载，核对插件不向响应体或日志泄露 API Key。
- 并发提交 20 个相同 `Idempotency-Key` 的导入请求，要求只生成一个资源、一个修订版本和一个导入审计事件。
- 并发消费同一个下载凭证，要求只允许配置的使用次数，且只产生一个主下载记录。

### 13.3 兼容和端到端测试

- 用现有 TG Vault Web 客户端验证 `/api/files` 列表、预览、原始文件、下载 URL、Range 和签名 URL 仍按旧响应工作。
- 用插件客户端验证资源列表、下载凭证、流式下载、失败重试和资源下线。
- 验证 TG Vault 临时 URL 过期、TG Vault API Key 轮换、来源不可用和恢复后刷新。
- 验证管理员、资源编辑者、发布者、只读用户和外部自动化调用方的最小权限。
- 验证管理端刷新、重复点击、分页切换、长文件名、中文文件名、超大文件和移动端布局。

### 13.4 性能与安全测试

- 对资源列表、下载凭证签发和下载记录查询执行带索引与无索引基线测试。
- 对大文件执行 Range 并发下载，确认插件采用流式传输且不会把完整文件读入堆内存。
- 对自定义端点执行 SSRF、模板注入、响应体过大、重定向到内网和异常 MIME 测试。
- 对凭证执行重放、猜测、过期边界、撤销竞态和日志脱敏测试。
- 对来源刷新执行重复 Webhook、长时间上游阻塞、租约过期和进程重启恢复测试。

## 14. 迁移与发布步骤

### 阶段 0：契约冻结

1. 确认目标 Halo 版本、插件 SDK、数据库类型、认证方式和管理端扩展入口。
2. 固化 `ResourceItem`、`DownloadRecord`、`CustomEndpoint`、`PostContentHandler` 的字段、状态枚举和错误码。
3. 记录现有 TG Vault API 的版本、响应样例、签名 URL 有效期上限和 API Key 权限。

### 阶段 1：插件骨架和只读查询

1. 创建 `ResourceDownloadPlugin`、配置、迁移和只读资源接口。
2. 创建 `rd_` 表和索引，运行空库迁移与回滚验证。
3. 完成管理端资源列表和资源详情，只展示插件已导入的数据。

### 阶段 2：来源适配器

1. 实现 `ResourceSourceProvider`、`TgVaultClient`、`TgVaultSourceProvider` 和 Halo 附件来源。
2. 实现 `CustomEndpoint` 校验、凭据引用、超时、限流、熔断和健康检查。
3. 实现 `PostContentHandlerRegistry` 与首个 `TelegramPostContentHandler`，先输出候选，不自动发布。

### 阶段 3：导入、更新和发布

1. 实现 `ResourceImportService`、`ResourceUpdateService`、`ResourceRevision` 和幂等记录。
2. 实现发布状态机、发布记录和管理端确认流程。
3. 先开放手工导入，再开放 `UPSERT` 和动态刷新。每一步都保留审计记录。

### 阶段 4：下载凭证和兼容路径

1. 实现 `DownloadGrantService`、`DownloadGrantVerifier`、`DownloadController` 和 `DownloadRecordService`。
2. 接入 TG Vault 服务端临时 URL，完成 Range、错误映射和流式转发。
3. 对既有 TG Vault 用户端做契约回归。插件不替换原 `/api/files` 路由，不修改已有下载 URL 结构。

### 阶段 5：RBAC、动态刷新和任务恢复

1. 注册权限码和默认角色映射，加入来源范围限制。
2. 上线 `DynamicSourceRefreshTask`、`DownloadTaskWorker` 和 `LeaseRecoveryTask`。
3. 开启 Webhook 和定时刷新，默认仍只生成草稿，按站点逐步启用自动发布。

### 阶段 6：灰度、回填和正式发布

1. 选择少量 TG Vault 文件执行回填，按文件 ID 建立 `ResourceItem`，不复制二进制。
2. 对重复来源、缺少大小、无 MIME、来源已删除和无法访问的文件生成迁移报告。
3. 观察导入成功率、凭证失败率、上游延迟、重复请求率、来源刷新延迟和凭证撤销量。
4. 完成备份、回滚演练和审计数据保留策略后扩大资源范围。

## 15. 回滚与运维要求

插件关闭时先停止刷新任务和新下载凭证签发，等待进行中的流完成或超时，再停用来源适配器。停用插件不删除 `rd_` 表、不删除 TG Vault 文件、不撤销既有 TG Vault API Key。重新启用后先执行租约恢复和来源健康检查，再恢复定时任务。

必须提供以下运维指标和日志字段。

- 指标包括导入数量、导入失败数量、发布成功率、下载成功率、下载延迟分位数、凭证拒绝数量、来源刷新延迟和租约恢复数量。
- 日志统一包含 `requestId`、`resourceId`、`downloadRecordId`、`sourceId`、`principalId` 和 `retryable`。
- 日志禁止包含 API Key、下载令牌、TG Vault 签名 URL、Halo Secret 原文和完整客户端 IP。
- 管理端提供来源健康、失败任务、过期凭证清理和审计保留状态。

## 16. 验收标准

1. 可以从 TG Vault 文件 ID 幂等导入资源，重复导入不产生重复资源或重复修订。
2. 可以更新资源并查看修订历史，可以发布、下线、归档和恢复，并且每个动作都有不可变发布记录。
3. 可以通过 TG Vault 来源生成短时下载凭证，用户端只能拿到插件 URL，Range 和大文件流式下载正常。
4. TG Vault 文件不可用、API Key 轮换、上游超时和任务租约过期都有明确状态、错误码和恢复路径。
5. 动态来源和 `PostContentHandler` 可以生成候选资源，刷新具备版本比较、幂等和失败重试能力。
6. RBAC 能区分查看、导入、更新、发布、凭据管理、下载审计和重试权限。
7. 现有 TG Vault 用户端的文件列表、预览、原始文件、下载、签名 URL 和管理端文件操作回归通过。
8. 所有测试、迁移、回滚、日志脱敏和指标检查在发布流水线中可重复执行。