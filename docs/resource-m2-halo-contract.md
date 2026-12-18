# M2 实施契约四　TG Vault 与 Halo 的发布、隐藏、撤回与恢复

本文细化[总方案](automated-resource-operations-platform-plan.md) §11。M1 固定身份、兼容策略和协议，M2 在隔离站实现并验证。以下命令、读接口、字段与状态是双方联合评审草案，当前插件尚未提供这些能力。现有导入接口继续服务未接管的旧资源。

## 1. 写入所有权与存量身份

TG Vault 决定资源交付内容、来源集合、策略版本和业务意图，持久化发布绑定、快照、Outbox 和步骤收据。Halo 持有站点实际状态、站长字段锁和人工下架记录，负责在最终改变文章可见性及下载权限时校验请求。TG Vault 用回读核对结果。

| 关键值 | 约束 |
| --- | --- |
| `bindingId` | UUID，唯一对应 `(siteKey, masterId)`。不同发行版本、来源切换及重新分享沿用同一绑定 |
| `externalKey` | 存量保留 `tg-vault:candidate:<旧候选UUID>`，新建采用 `tg-vault:master:<主档UUID>`。迁移后保存实际生效键，`legacy_external_key` 仅用于追溯 |
| `articleName, resourceName, slug, canonicalUrl` | 分开存储。以实际回执和站点回读为准，不能根据新候选重新推算旧页面。`halo_name` 在新绑定中专指 `articleName` |
| `sourceKey` | 绑定内下载入口的稳定 ID，关联发行版本、目标账号及逻辑副本。换 URL 或提取码保持该 ID 并递增 `shareRevision`。重新绑定另一份内容需显式核对 |
| `publishRevision` | TG Vault 在绑定行锁内分配，从 1 递增。允许跳号。旧库未核验前的 0 仅表示未建立水位 |
| `remoteVersion` | Halo 返回的不透明并发令牌，覆盖文章、ResourceItem 和绑定的相关版本。受管字段、可见性或关联改变时令牌变化 |
| `manualLockVersion` | Halo 持久化的人工操作代次。人工下架、锁定字段、显式解除都递增。不能由 TG Vault 自行清零 |

同站点外部键、别名、文章名及资源名分别有唯一所有者。存量旧键和新键必须在同一键空间校验，可用 `resource_publication_keys(site_key, key, binding_id, role)` 的 `(site_key, key)` 主键处理。发现一个页面被多条绑定声明时暂停相关写入，出示双方证据供运营选择。历史页面规则和合并回退见[迁移契约](resource-m1-migration-contract.md)。

## 2. 发布事件与快照

### 2.1 本地事务

1. 先验证调用人权限、格式和业务请求幂等键。重试相同意图返回原事件，异参返回 `409 IDEMPOTENCY_CONFLICT`。新意图锁定绑定，比较本地预期版本，读取最新远端令牌及人工锁。远端网络回读在本事务前完成，最终并发条件由 Halo 执行。
2. 按操作矩阵检查冻结、站点策略和可用来源。新增或扩大曝光时逐项核验[网盘契约](resource-m2-distribution-contract.md)的授权、受众、清单和分享有效期。收缩曝光时只允许删除或关闭入口，不夹带新增来源、文案修改或重新上线。
3. 分配新 `publishRevision`，写入不可变操作快照和完整目标入口集合、Outbox、必要步骤、审计以及业务请求收据。整笔提交或回滚。版本不回退，补偿也分配新版本。
4. [现有 Outbox](../backend/src/services/resource/haloPublishOutbox.ts) 按候选生成快照、领取互斥及淘汰旧事件。新版按绑定领取和排序。新增 `protocol_version, binding_id, publish_revision, operation, payload_digest, execution_generation`。对新版约束 `UNIQUE(binding_id, publish_revision)`，快照保护触发器同时保护新增身份字段。
5. 旧版 `candidate_id, candidate_version, asset_set_version, source_revision` 等必填字段不能表达无候选撤回。迁移时按协议版本做条件必填校验，存量事件默认旧版，新版使用绑定及入口快照，禁止伪造候选或资产编号。旧领取 SQL 必须明确排除新版事件，不能再用内连接候选判断新版能否执行。

### 2.2 幂等、摘要和顺序

- 对外 `Idempotency-Key` 为 `halo:<siteKey>:<bindingId>:<publishRevision>:<operation>`。不同调用尝试使用不同 `requestId`。若拆为独立远端命令，步骤键另加 `:<step>`，共享同一业务事件收据。一次网络重试不分配新版本。
- `payloadDigest` 使用 `sha256:` 加小写十六进制。双方先移除顶层 `payloadDigest` 和尝试级 `requestId`，对 `sources` 按 `sourceKey` 升序排列，对 `removeSourceKeys` 升序排列，两组各自拒绝重复键。其余数组保持顺序，区分缺失和空值。用 RFC 8785 规范化 JSON，取无 BOM、无尾部换行的 UTF-8 字节。摘要覆盖版本、操作、期望令牌、锁代次、受管字段及入口版本。`protocolVersion` 为整数，业务版本及代次以十进制字符串传输，按整数比较。
- 凭据不进请求。只向授权插件提供下载所需的受限字段或可解析的版本化引用。普通响应、日志、审计和管理列表不返回完整链接或提取码。下例使用受控引用，具体传输方式在联合评审时确认。
- 每个绑定常规写一次只允许一个事件在途。未发送的普通更新可由更高版本的完整意图替代。不得自动跳过人工下架、冻结、撤回、未知写入或待确认恢复。紧急关闭先提交 Halo 侧阻断，优先于普通发布队列，保留旧请求的核对记录。

## 3. 双方接口草案

下列路径相对于插件受保护的管理 API 根路径。身份沿用服务端认证和最小权限。路径和权限变更需双方评审，本文件不改变现有公开 API。

| 方法与路径 | 请求 | 结果 |
| --- | --- | --- |
| `GET /publication-capabilities` | 指定站点 | 支持的协议、操作、并发比较、手工下架保护、入口禁用和回读能力。缺必要能力时对已接管资源停止自动写入 |
| `POST /publication-bindings/{bindingId}/commands` | `Idempotency-Key`、`X-Request-Id` 和下述命令 | 200 已确认或原收据，202 已登记待完成，409 冲突，其他错误按 §6 处理 |
| `GET /publication-bindings/{bindingId}` | 绑定 ID | 当前文章、资源、可见性、下载开关、有效入口摘要、人工锁、版本水位和处理中的命令 |
| `GET /publication-bindings/{bindingId}/commands/{publishRevision}` | 绑定 ID 和业务版本 | 受理摘要、执行中步骤、已完成步骤、失败原因及是否可继续。用于超时核对 |

以下联调样例隐藏失效来源 `entry-a`，保留已确认入口 `entry-b`。规范化后摘要输入共 386 字节。调整 JSON 缩进、键顺序和请求追踪号不应改变结果，改变 `shareRevision` 应导致摘要不同。

```json
{
  "protocolVersion": 1,
  "siteKey": "default",
  "bindingId": "40000000-0000-4000-8000-000000000001",
  "externalKey": "tg-vault:master:40000000-0000-4000-8000-000000000002",
  "publishRevision": "12",
  "operation": "HIDE_SOURCE",
  "expectedRemoteVersion": "rv-31",
  "manualLockVersion": "4",
  "removeSourceKeys": ["entry-a"],
  "sources": [{"sourceKey": "entry-b", "shareRevision": "3", "shareRef": "verified-share-b-v3"}],
  "payloadDigest": "sha256:e3afd92d6dd2fd1fa1279b6209990fe1ed6bac653dbcbb36c1fd5e4b314a50bf"
}
```

| 响应字段 | 含义 |
| --- | --- |
| `bindingId, operation, publishRevision, payloadDigest, receiptId` | 和本次事件逐项匹配。已受理但未完成时仍可按版本查询 |
| `status, steps[], errorCode` | `accepted / applying / applied / blocked / failed`，每步有状态、受限引用和最近一次尝试时间 |
| `highestAcceptedRevision, appliedRevision, appliedDigest` | 最高受理版本与已应用版本分开。部分成功不能提前报告已应用 |
| `remoteVersion, manualLockVersion, manualUnpublished, lockedFields` | 站长操作后的最新并发条件。旧事件收据不能当作当前可见状态 |
| `articleName, resourceName, slug, canonicalUrl, visible, downloadEnabled, sourceDigest` | 用于验证页面身份和实际展示结果。来源摘要按有效入口 ID、分享修订及内容标识计算 |

## 4. 操作矩阵

| 操作 | 允许条件 | 预期效果与回读 |
| --- | --- | --- |
| `PUBLISH` | 首次发布，允许展示，至少一个独立验证通过的入口，满足计划的 `ANY_READY` 或 `ALL_READY` | 文章和资源唯一，指定受众可访问，未授权访客得不到下载秘密 |
| `UPDATE` | 已上线、未冻结，字段归属和版本一致。仅文案更新必须保留原入口，不得顺带开启已关闭组件 | 同页修改，保留手工锁定值。自动修复入口须通过新验证并确认此前仅因健康问题关闭 |
| `HIDE_SOURCE` | 指定已绑定入口，可在暂停、冻结、候选拒绝或授权过期时收缩 | 只能移除指定入口及其下载授权。剩余来源须为当前集合的子集，不能替换成不同链接。若剩余为空，同步关闭组件 |
| `DISABLE_DOWNLOAD` | 可无可用分享，允许冻结时执行 | `sources=[]`、`downloadEnabled=false`，文章原有可见性不变。直接下载接口也拒绝已撤销入口 |
| `UNPUBLISH` | 有下架权限及理由，可无候选、资产和分享 | 同时关闭下载、隐藏文章、保留绑定与版本。检查直接下载、公开预览及站点缓存，剩余曝光单独跟踪 |
| `RESTORE` | 显式解除人工下架和所有相关冻结，重新审核授权、当前内容及分享，使用新版本和有效恢复凭据 | 仍用原页。旧任务、普通更新或分享恢复均不能替代显式恢复 |

事件内的 `sources` 表示变更后的完整集合，未指定表示字段不变，仅允许在纯文案更新中省略。最后一个来源失效可以直接发 `DISABLE_DOWNLOAD`，无需先构造空来源的普通导入。旧 [TG Vault 发布适配器](../backend/src/services/resource/haloImportPublisher.ts) 和 `ResourceImportEndpoint.java` 的非空来源检查继续限制普通导入，安全处置命令走独立处理分支。

## 5. 并发保护和部分成功

### 5.1 Halo 最终写入条件

1. 认证后查同绑定同版本收据。同版同摘要返回原收据或处理进度，不能再次执行已完成步骤。同版异摘要返回 `409 REVISION_DIGEST_CONFLICT`。没有历史收据且低于最高受理版本返回 `409 STALE_REVISION`。已接管绑定拒绝旧版无版本写入。
2. 普通新写要求 `expectedRemoteVersion`、`manualLockVersion` 和当前状态一致。首次创建只允许明确的未绑定条件，若存在同键页面先进入盘点。条件满足后持久化命令、最高受理水位和步骤进度，保留可见状态与已应用版本。
3. **人工下架和自动发布使用同一个最终并发条件。** 站长通过 Halo 控制台、API 或插件改变文章时，必须在最终可见性写入处比较文章实际版本和人工保护状态。人工下架原子记录禁止自动恢复的标记并递增锁代次。自动发布按预期版本条件写，冲突后停止。禁止捕获版本冲突后以最新文章无条件重试。
4. 人工下架先完成时，在途发布的旧条件必然失效。若发布先完成，随后人工下架仍关闭文章和下载。站点通知或定期轮询用于更新 TG Vault 本地投影，不能作为唯一保护。插件无法覆盖某种站长入口、无法保护最终发布操作或无法拦截直接下载时，该站点保持人工发布并报告缺失能力。
5. 多个对象的更新分别按对应版本执行，每个可能扩大曝光的步骤重新检查最高受理水位、人工锁及对象版本。紧急关闭先设置持久化阻断并拒绝旧步骤，再修正文章、资源、相关缓存。条件失配的关闭请求先回读当前绑定，仍有风险时生成新的收缩事件，禁止按过期来源列表覆盖远端。
6. 最终核对实际状态与目标一致，才写 `appliedRevision/appliedDigest`。撤回后即使文章已不存在也保留绑定、最高受理版本和人工下架标记。重新上线需站长或授权运营显式确认，恢复凭据绑定站点、绑定 ID、当前锁代次和请求意图，单次消费并可幂等查询原收据。

**联合评审要验证的能力**包括 Halo 当前版本对 Post 的条件更新、人工操作识别、插件对下载校验的控制范围和多实例间的持久化互斥。若无法在最终写入处保证上述条件，禁止退回 TG Vault 直接调用旧 `PUT .../publish` 自动恢复文章的路径。该能力尚未在实际站点验证。

### 5.2 TG Vault 分步台账

`resource_halo_publish_steps` 以 `(outbox_event_id, step)` 保存当前进度。一个 `HIDE_SOURCE` 步骤携带排序去重的来源列表。每次尝试另存追加记录，含 `execution_generation, attempt, request_id, request_digest, receipt_ref, error_code, started_at, finished_at`。同一远端命令可包含多步，TG Vault 按收据同步进度，不重复调用插件内部已完成的操作。

| 步骤 | 核心断言 | 部分成功后的恢复 |
| --- | --- | --- |
| `ENSURE_ARTICLE` | 首次创建草稿或沿用确定的文章名，旧页 slug 不变 | 查询绑定和文章。未发布状态不能直接推断为允许发布 |
| `IMPORT_RESOURCE` | 资源归属同一绑定，来源有稳定 ID | 按资源名、来源摘要和命令收据核对，避免重复创建 |
| `SYNC_METADATA` | 只提交允许写的字段，保留站长锁 | 回读标题、分类、标签和封面。遇人工修改生成差异，不能用旧快照覆盖 |
| `PUBLISH_ARTICLE`、`RESTORE` | 远端条件更新成功，下载授权和可见状态符合目标 | 超时读当前命令、文章、锁和实际入口，禁止直接重发发布请求 |
| `HIDE_SOURCE`、`DISABLE_DOWNLOAD`、`UNPUBLISH` | 指定来源或全部下载已拒绝，撤回时文章不可见 | 按残留曝光逐项补偿，分开记录网盘撤分享和预览清理 |
| `READBACK` | 管理回读与用户路径结果分开记录，核对绑定、版本、摘要、权限和下载状态 | 只读检查失败时继续核验。已知成功的步骤不重做，错误曝光立即阻断 |

## 6. 错误和恢复

| 结果 | TG Vault 处理 |
| --- | --- |
| 200 且身份、摘要和目标全部匹配 | 完成回读后，在持有当前租约及绑定行锁时单调推进本地 `applied_revision`。迟到的旧回执仅追加历史，不能推进新事件或清除冻结 |
| 202、超时、断线、无效响应、写入后 5xx、`running` 租约过期 | 步骤记 `unknown` 或处理中，按事件持久化对账阻塞，只轮询收据和实际状态。不得按普通 `failed` 重新发送 |
| 409 版本过旧、人工锁变化、远端并发修改 | 保留原因并回读。确认被更高版本替代才记 `superseded`，字段冲突进入审核，禁止单纯加一再发 |
| 400、403 或同版异摘要 | 终止当前意图并告警。更正输入时生成新意图。认证失效先暂停受影响站点 |
| 明确未受理且临时失败 | 按 `Retry-After` 或有上限退避重试同一请求。无法证明未执行时保持未知 |

保留既有 Outbox 状态集合。以 `resource_halo_reconciliation_blocks(outbox_event_id, reason, next_check_at, resolved_at, evidence_ref)` 阻止常规领取、过期回收、人工重试和重新入队绕过核对。只有核对器能凭证据解除阻塞。收据不存在且远端不可达时不能按失败处理。临时重试耗尽进入人工队列，冻结与撤回告警持续存在。

灾备恢复时先暂停新的曝光操作，读取远端最高受理和已应用版本、锁及未结束命令。远端领先时导入可证实收据并提高本地分配水位，保留缺口。相同版本摘要不一致或远端落后时暂停该绑定、人工核对。禁止降低版本、重放全部旧 Outbox 或恢复已取消的分享。

## 7. 隔离站验收

| 编号 | 场景 | 通过条件 |
| --- | --- | --- |
| HAL-01 | 存量候选键、同主档两个发行版本和多来源依次更新 | 文章及资源各一个，存量 URL 不变，不因增加版本创建第二页 |
| HAL-02 | 同版本同摘要、同版本异摘要、旧版无版本请求 | 原收据、不重复写，冲突明确拒绝，受管资源不被旧调用方覆盖 |
| HAL-03 | 暂停在最终发布前，站长在控制台下架，再恢复旧请求 | 文章与下载均关闭，旧条件失败，本地收到人工锁，后续重试不能恢复 |
| HAL-04 | 发布先成功再人工下架，随后收到旧成功回执 | 旧回执保留为历史，实际下架状态不倒退 |
| HAL-05 | 导入成功后元数据失败，或发布成功后回执丢失 | 核对已完成步骤，只有未完成步骤继续，无重复文章或来源 |
| HAL-06 | 两个入口先后失效，最后候选也被拒绝 | 第一次只移除失效来源，第二次组件关闭，直接下载也拒绝，文章保留 |
| HAL-07 | 冻结时无健康分享、普通队列暂停、已有未知写入 | 可设置阻断和撤回，所有残留入口有核验记录，不自动恢复 |
| HAL-08 | 解除冻结后用相同内容恢复两次 | 首次显式恢复产生更高版本，同意图重试只返回原收据，旧版本仍无效 |
| HAL-09 | 恢复旧数据库，远端版本更高或同版异摘要 | 对账前零新增曝光，确认后水位不倒退，冲突有人工记录 |
| HAL-10 | 关闭 AI，从 Telegram 采集到同页更新、失效隐藏和撤回 | 单账号、隔离站走通，模型调用 0，未授权用户无法获得原链和提取码 |

验收报告需区分插件单测、TG Vault 假服务、隔离站真实路径。记录请求 ID、绑定和版本、逐步收据、站长操作顺序、用户角色、实际页面及直接下载结果。生产站点数据和真实凭据不能放进测试夹具。
