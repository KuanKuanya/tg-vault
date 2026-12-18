# 自动运营 A1 开发进度

本文记录 [自动运营实现蓝图](automation-implementation-blueprint.md) 的实际代码交付。功能完成、验收通过和阶段完成分别标记；设计文档或待实现测试不算交付。更新项须附相关代码、验证结果、提交标识和未解决问题。

状态：开发中。当前工作在 `dev` 分支；开发基线已本地提交，A1 功能变更仍在开发中。更新日期：2026-12-18。

| 编号 | 交付内容 | 状态 | 验证 / 备注 |
| --- | --- | --- | --- |
| A0 | 只读基线 SQL、数据快照与设计调研 | 已完成 | `docs/automation-baseline.sql`；快照数字记于 `docs/ai-operations-design.md` |
| A1-00 | 冻结实现契约与隔离验收矩阵 | 已完成 | `docs/automation-implementation-blueprint.md` §2–§8；仅为设计完成 |
| A1-01 | 影子策略、三级开关、快照、评估、案例、回放和幂等台账迁移 | 已完成 | `2026121506_resource_automation.sql`；PG16 隔离迁移重放及生成快照通过；数据库测试包含迁移完整性 |
| A1-02 | 纯函数确定性评估与脱敏输入构造 | 已完成 | `shadowEvaluator.ts`；61 项离线及数据库集合中含评估器用例，脱敏与 fail-closed 已断言 |
| A1-03 | Telegram 采集的事务内影子评估接入 | 功能完成，待对照验收 | `createResourceCandidate` 同一事务捕获内部订阅上下文；试点关闭保持原路径；采集数据库测试通过 |
| A1-04 | 来源策略、三级开关、预览及门禁 API | 已完成 | HTTP 覆盖窄类型策略预览成功、门禁范围外拒绝、门禁写入与版本冲突；修复窄范围策略误报 403 |
| A1-05 | 评估分页、有限回放、案例查询与处置 API | 已完成 | HTTP 覆盖分页、有限回放、回放批次筛选和案例处置版本冲突/成功；修复评估列表 replayBatchId UUID 查询错误 |
| A1-06 | 案例周期、并发聚合和审计事件 | 功能完成 | 隔离 PG16 测试覆盖案例合并、版本冲突、关闭和重新开周期 |
| A1-07 | 管理页、策略视图、影子建议与案例操作 | 功能完成，非空操作待样例数据验收 | 中文、英文、俄文；修正 UTC 本地时间往返偏移和评估依据字段显示；桌面及 390×844 窄屏空态/响应式验收通过；修正小屏案例筛选/策略下拉布局；无横向溢出、控制台错误或警告；隔离库没有来源或样本，因此 UI 写入/预览操作保持禁用，API 写入流程由 HTTP 集成用例覆盖 |
| A1-08 | API、状态机、错误和并发回归测试 | 已完成 | 服务层 61/61 通过；HTTP 集成用例 1/1 通过，覆盖鉴权、分页、写入、幂等回放/冲突、策略预览边界、回放与筛选、案例版本冲突/成功和非法分页；修复预览权限判断与回放批次查询问题；CORS 允许 `Idempotency-Key` 预检并暴露 `Idempotency-Replayed` |
| A1-09 | 候选业务数据及既有队列零副作用对照 | 已完成 | 隔离 PG16 对照用例 3/3 通过：普通/影子采集的候选、原文、审核、资产、队列和 Outbox 状态一致；触发器证明两侧仅将 pending/failed 标记 superseded，无插入，succeeded 不变。受限角色下 preview/replay/case 仍成功，业务表全行快照不变，Outbox 零权限且无触发记录 |
| A1-10 | 前端、数据库隔离与整体验收 | 进行中（待非空 UI 和 schema 快照校验） | 前端 lint/TypeScript/生产构建通过；桌面与 390×844 窄屏空态/响应式验收通过，前端控制台无错误/警告；HTTP 集成 1/1、PG16 自动化隔离 3/3、`schema:check-dist` 通过；隔离 UI 库无来源或样本，写入交互未在浏览器触发；`schema:check` 因本机没有 `pg_dump`（`spawnSync pg_dump ENOENT`）未能运行，未修改生成文件 |
| A1 | 影子评估阶段 | 待验收 | A1-10 的 schema 快照校验完成前不标记阶段完成；默认开关仍关闭 |

## M1 资源核心模型开发进度（2026-12-16）

依据[自动化资源运营平台总方案](automated-resource-operations-platform-plan.md) §15 的 M1 阶段、[M1 实施契约一](resource-m1-migration-contract.md) 与[实施契约二](resource-m1-ingest-contract.md)。本节只记录已落库、已实测的交付；未实现部分列在“未解决问题”。

| 编号 | 交付内容 | 状态 | 验证 / 备注 |
| --- | --- | --- | --- |
| M1-01 | 采集侧核心迁移：来源游标、采集任务、内容寻址快照、不可变修订、消息头、解析任务、拆条映射；`resource_candidates` 追加应用水位与人工状态列 | 已完成 | `backend/src/db/migrations/2026121601_resource_core_ingest.sql`；隔离 PostgreSQL 16 实跑通过；A→B→A 保留 3 条修订、2 份内容快照；仅提取码变化追加观察修订且不新增快照 |
| M1-02 | 主档、发行版本、绑定、重复聚类与三类阶段指针迁移；`resource_asset_sets` 追加发行版本归属与内容形态 | 已完成 | `backend/src/db/migrations/2026121602_resource_master_edition.sql`；隔离 PostgreSQL 16 实跑通过；绑定组合外键拒绝跨主档发行版本，阶段指针三列外键拒绝错误种类与错误归属 |
| M1-03 | 采集修订与异步解析服务：内容寻址摘要、受限字段带密钥观察摘要、来源顺序判定、事务 A 收件与游标 CAS、事务 B 领取与提交判定 | 已完成 | `backend/src/services/resource/rawRevisionService.ts`；纯函数单元测试 8/8 通过；隔离 PostgreSQL 集成用例 6/6 通过（覆盖游标版本不符整批回滚、租约令牌与执行代次校验、旧修订判定 superseded、人工锁定字段不被覆盖） |
| M1-04 | 主档、发行版本与确定性去重服务 | 已完成 | `masterService.ts`、`editionService.ts`、`dedupService.ts`；纯函数单测 20/20 通过（分享链接规范化与提取码分离、标题规范化、内容指纹、重复关系判定、候选聚类、缺集比对、主档键推导）；隔离 PostgreSQL 集成用例 6/6 通过（主档与 default 发行版本同事务建立、乐观并发拒绝过期预期版本、跨主档发行版本拒绝、归并预览失效返回 409、自合并只允许预览、归并只改绑定不删候选） |
| M1-05 | M1 数据库验收用例 | 已完成 | `backend/src/services/resource/resourceCoreDbTest.ts` 9/9、`backend/src/services/resource/rawRevisionServiceDbTest.ts` 6/6、`backend/src/services/resource/masterServiceDbTest.ts` 6/6，均在隔离 PostgreSQL 16 上实跑通过；已并入 `npm run test:distribution-db`，全量数据库回归 87/87 通过 |
| M1-06 | 生成快照重新生成与校验 | 已完成 | `backend/src/db/schema.sql`、`backend/src/db/snapshot.json`、根目录 `init.sql` 按 `npm run schema:generate` 等价流程重新生成；空库安装回放 46 个迁移后 `current=true`，public 表 85 张、M1 新表 16 张齐备；本机无 `pg_dump` 的限制通过容器内 `pg_dump` 消除，A1-10 的 `schema:check` 阻塞随之解除 |
| M1-07 | 统一审计事件表 | 已完成 | `backend/src/db/migrations/2026121603_resource_audit_events.sql`；总方案 §4.1 列出但 §4.3 未给出 DDL，本次按服务实际写入补齐（实体类型、动作、操作者类型、前后摘要、请求 ID、数据库时间），供主档、发行版本与绑定变更留痕 |

### M1 未解决问题

1. 尚未接入真实采集链路：`telegramResourceCollection.ts` 仍走原有候选写入路径，`ingestRawBatch` 尚未成为收件入口，切换时点由 M2 决定。
2. 存量迁移（`resource_migration_batches`、`resource_migration_mappings`）与切换/回退演练未开始；`resource_asset_sets.edition_id` 目前全部为空，未匹配资产需按异常清单处理。
3. 发布绑定协议、分步台账与旧发布键映射属于 M1 末～M2 初的前置项，已在 M2 交付（见下节 M2-01、M2-03）；旧发布键到新键空间的映射仍未回填。
4. 管理页面（主档、发行版本、重复归并）尚未交付，日常处置仍不能全程在浏览器完成。
5. `claimParseJobs` 的 `now` 参数仅保留接口形状，时限判定一律使用数据库时钟；回填、预览、`previewParse`/`reparseCurrent`/`retryParse`/`resolveParts` 命令未实现。
6. 集成测试暴露并已修复两处跨制品不一致：`resource_candidate_parts.mapping_state` 的 CHECK 取值集合与解析服务写入的映射状态不一致；`resource_audit_events` 被服务层写入但计划未给出 DDL。后续新增服务时必须以数据库集成用例验证表结构，不能只做静态检查。

## M2 最小运营闭环开发进度（2026-12-16）

依据[自动化资源运营平台总方案](automated-resource-operations-platform-plan.md) §15 的 M2 阶段、[M2 发布绑定契约](resource-m2-halo-contract.md) 与[M2 网盘执行契约](resource-m2-distribution-contract.md)。本轮只交付"发布绑定协议"和"网盘执行所有权"两块可独立验收的底座：协议、结构、服务与测试全部落库实测，不含管理页、真实网盘账号试点与隔离 Halo 站点联调。

| 编号 | 交付内容 | 状态 | 验证 / 备注 |
| --- | --- | --- | --- |
| M2-01 | 发布绑定协议迁移：发布绑定表、站点键空间、分步台账、步骤尝试追加、对账阻塞、下架单；`resource_halo_publish_outbox` 协议版本化 | 已完成 | `backend/src/db/migrations/2026121604_halo_publication_binding.sql`；隔离 PostgreSQL 16 实跑通过；同站点同主档唯一、键空间唯一、分步台账按事件与步骤唯一、尝试记录只追加、同一事件仅允许一个未决阻塞、下架单号唯一 |
| M2-02 | 网盘执行所有权迁移：执行路由（代次与状态）、共用外部操作（效果键与操作键）、操作尝试 | 已完成 | `backend/src/db/migrations/2026121605_distribution_execution_routes.sql`；路由代次单调；效果键部分唯一只覆盖 reserved/sending/unknown/reconciling；操作尝试按操作、代次与序号唯一 |
| M2-03 | 发布绑定服务：版本分配、规范化载荷与摘要、幂等键、发布意图、分步台账、手工下架保护、对账阻塞与回读 | 已完成 | `backend/src/services/resource/haloPublicationBindingService.ts`；纯函数单测 28/28 通过，其中载荷摘要精确复现契约 §3 联调样例的 386 字节规范化输入与 `sha256:e3afd92d6dd2fd1fa1279b6209990fe1ed6bac653dbcbb36c1fd5e4b314a50bf` |
| M2-04 | 网盘执行服务：效果键与操作键、授权判定、租约与代次、未知结果分类、对账阻塞与确认释放 | 已完成 | `backend/src/services/resource/distributionExecutionService.ts`；纯函数单测 20/20 通过，覆盖效果键不受 worker、候选与队列名影响，安全处置不被缺发布许可、缺预算或队列暂停拒绝，客户端声明不参与放行，决定过期，未知结果分类与已确认操作复用条件 |
| M2-05 | M2 数据库验收用例 | 已完成 | `backend/src/services/resource/m2PublicationDbTest.ts` 9/9、`backend/src/services/resource/distributionExecutionDbTest.ts` 7/7，均在隔离 PostgreSQL 16 上实跑通过；已并入 `npm run test:distribution-db`，全量数据库回归 103/103 通过 |
| M2-06 | 旧发布路径与新协议隔离 | 已完成 | `backend/src/services/resource/haloPublishOutbox.ts` 的旧领取、旧重试与旧列表显式排除 `protocol_version >= 2` 事件，旧 worker 不会捡走新协议事件；旧路径遇新版事件抛 `NOT_LEGACY_EVENT` 409 |
| M2-07 | 生成快照重新生成与校验 | 已完成 | `backend/src/db/schema.sql`、`backend/src/db/snapshot.json`、根目录 `init.sql` 按 `npm run schema:generate` 等价流程重新生成；`schema:check` 等价校验三项 MATCH；空库安装回放 48 个迁移后 `current=true`，public 表 94 张 |

### M2 未解决问题

1. 本轮只交付底座，未接入真实执行链路：`submitPublishIntent` 与 `reserveOperation` 尚未被调度器、API 或 worker 调用，没有端到端的真实联调证据。
2. 未做真实网盘账号试点与隔离 Halo 站点联调；HAL-10 的联调样例目前只以契约给定字节复现，没有真实站点的发布回读与下架验证。
3. 对账阻塞与未知结果目前只能靠人工处置接口收敛，没有对账巡检任务与超时告警。
4. `resource_halo_publish_outbox` 的旧协议列（`candidate_id`、`candidate_version`、`asset_set_version`、`source_revision`）已改为可空并受协议条件约束；清理历史旧行前必须确认旧 worker 全部下线。
5. 集成测试暴露并已修复两处跨制品不一致：`2026121605` 的租约约束原为双向等价，与状态机冲突（领取阶段在 reserved 上分配租约即违反），改为单向蕴含；`2026121604` 需补发快照不可变触发器，把协议版本、绑定、发布版本、操作与摘要纳入保护范围。
6. `npm run test:media` 原因本机缺少 FFmpeg 无法运行（`spawn ffmpeg ENOENT`），属既有环境限制；经授权用 winget 安装 FFmpeg 9.1 后重跑 1/1 通过，与 M2 交付无关。

## M2 续：协议跑通、执行接线与工作台读模型（2026-12-16）

M2 底座（发布绑定协议 + 网盘执行所有权）之上继续推进总方案 §15.1 M2 的剩余项：Halo 插件侧协议、TG Vault 侧新版发布链路、分发执行接线，以及工作台侧的发布读模型与接口。本节与上一节共同构成 M2 阶段。

| 编号 | 交付内容 | 状态 | 验证 / 备注 |
| --- | --- | --- | --- |
| M2-08 | Halo 插件侧发布协议实现 | 已完成 | `D:\github_project\halo-plugin-resource-download`：`PublicationBinding`、`PublicationCommand` 两个扩展模型与 `PublicationEndpoint`（`GET /publication-capabilities`、`POST /publication-bindings/{bindingId}/commands`、`GET /publication-bindings/{bindingId}`、`GET /publication-bindings/{bindingId}/commands/{publishRevision}`）；Java 单测 23/23、全仓 32/32 通过（离线 Gradle + JDK 21）；同版同摘要返回原收据不重复执行、同版异摘要 409 `REVISION_DIGEST_CONFLICT`、旧版本 409 `STALE_REVISION`、人工下架后自动发布被拒、站长锁字段不被覆盖、`applied_revision` 只在回读一致后推进 |
| M2-09 | TG Vault 侧 Halo 发布客户端与新版 worker | 已完成 | `haloPublicationClient.ts`（4 个冻结接口、HTTPS 强制、拒绝重定向、响应体上限、远端 message 只取稳定错误码、明确未受理/未知/冲突/临时四类分类）与 `haloBindingPublishWorker.ts`（按绑定分组领取、同绑定只允许一个在途、最低发布版本优先、有未决对账阻塞不得领取、未知结果落持久化阻塞、成功且回读一致才单调推进 `applied_revision`）；离线单测 18/18、数据库用例 12/12；旧 `protocol_version = 1` 路径一行未改；已接入 `HaloSyncManager` 启动链 |
| M2-10 | 分发执行链路接线与分享独立核验 | 已完成 | `executionPipeline.ts`：创建意图 → 领取 → 发送前复核 → 远端写入（由调用方注入）→ 保存结果 → 独立只读核验 → 确认的七步编排；`distributionWorker` 的转存与建分享在被接管来源上改走共用操作台账，建分享后必须独立核验才可标记成功；写入前强制阻塞检查（managed 与旧路径都算）；离线单测 9/9、数据库用例 12/12，既有分发与转存用例 12/12、6/6 未回归 |
| M2-11 | 工作台发布读模型：发布绑定、对账阻塞、下架工单与共用执行台账的只读视图 | 已完成 | `backend/src/services/resource/publicationConsoleService.ts`；隔离 PostgreSQL 16 实跑 9/9 通过：版本水位与人工下架/冻结标记、未回读时下载组件保持「未知」、未决对账阻塞与未决远端写入排在最前、下架工单不含联系方式密文、逐次尝试按操作与代次排序 |
| M2-12 | 工作台发布 HTTP 接口 | 已完成 | `backend/src/routes/resourcePublication.ts`（挂载 `/api/resource-publication`）；HTTP 验收 1/1 通过：未授权 401、`Cache-Control: no-store`、请求体白名单拒绝未定义字段、人工下架后发布意图被拒、解除下架必须携带当前锁代次、读模型不含网盘链接与联系方式密文 |
| M2-13 | 工作台「分发与发布」区块（中文 / English / Русский） | 已完成 | `frontend/src/components/pages/ResourceOperationsPage.tsx` 与 `ResourceOperationsPage.css`；前端 TypeScript 构建与 ESLint 通过（0 error）；模块读取失败时其余模块照常可用，失败模块单独提示「数据暂不可用」，未知数量显示「未知」而不是 0 |

### 本轮修复的跨制品缺陷

两端独立实现后暴露出 6 处不一致，全部以契约为准修复并补了回归用例：

1. **显式恢复不可用**：插件侧 `RESTORE` 要求一次性恢复凭据，客户端此前不携带，命令必然被拒。客户端改为按冻结口径 `hex(HMAC-SHA256(服务凭据, site\nbinding\nlock\nRESTORE\nrevision))` 计算并携带，版本与锁代次按整数比较；离线用例固定住该口径（`haloPublicationClientTest.ts` 新增 2 例）。
2. **文章元数据无来源**：协议冻结体含受管字段 `fields`，插件侧 DTO 漏收，标题/简介/封面/分类/标签永远写不进去，文章会退化成占位标题。插件侧补 `fields` 通道并按站长锁逐字段跳过；TG Vault 侧在工作台接口按绑定候选自动派生受管字段。
3. **存量接管必然失败**：`mapLegacyTaskToOperation` 写 `route_generation = 0`，与迁移的 `CHECK (route_generation > 0)` 冲突；尝试表的 `execution_generation = 0` 同样违规。改为取该来源当前路由代次（无记录时退回 1）。
4. **尝试流水写 NULL**：`recordAttemptResult` 把 `response_summary / remote_ref / verification` 写成 NULL，而这些列是 `NOT NULL DEFAULT '{}'`，迟到证据分支尤其容易触发。统一写 `{}`。
5. **事务客户端被误判为连接池**：`isPool()` 用 `typeof db.connect === 'function'` 判断，但 pg 的 `PoolClient` 也有 `connect()`，传入事务客户端会报「Client has already been connected」。改为同时用 `release()` 区分，6 个服务统一修正。
6. **重新入队可绕过对账阻塞**：发布契约 §6 要求未解除的对账阻塞阻止重新入队。`submitPublishIntent` 补阻塞检查；安全处置（下架、关闭下载、隐藏入口）仍允许提交 —— 阻塞是写入侧的保护，不能因为上一次写入结果未知就放弃收缩曝光。

### M2 续未解决问题

1. **真实隔离站与真实网盘账号尚未联调**：HAL-01～10 的隔离站路径、PAN-01～08 的真实账号路径都还没有真实回执；目前只有插件单测、TG Vault 假服务与隔离库断言。
2. **新协议写不了下载链接**：冻结的入口集合只带受限引用（`sourceKey` / `shareRevision` / `shareRef`），不带真实链接与提取码；插件侧因此仍依赖旧的 `/resources/import` 写 `ResourceItem`，并靠 `sourceKey` 与下载入口名对齐才能逐条撤销。要在协议内闭环，需要引入双方约定的「可解析版本化引用」机制，属于协议变更，需联合评审。
3. **对账核对器未自动运行**：现在只有人工凭证据解除（工作台接口）。没有自动核对任务、超时巡检与告警。
4. **转存与分享之外的路径未接台账**：`cloudSaveWorker` 与 `ownShareWorker` 仍不查共用操作台账，同一账号与目标路径上可能与分发链路并发远端写入。
5. **插件侧并发能力未经真实站点验证**：Halo 2.27 对 Post 的条件更新、人工操作识别与多实例互斥只做了插件内验证，未在真实站点验证；契约 §5.1 明确该能力未验证前不得放开自动恢复。
6. **插件扩展类型注册方式偏离文档**：`extension-definitions.yaml` 在 Halo 2.27 的 `ExtensionDefinition` 规范里无法承载自定义资源类型，实际注册在 `ResourceDownloadPlugin.start()` 的 `SchemeManager`。
7. **工作台只覆盖「分发与发布」一个功能组**：任务与异常、资源管理、来源管理等其余六个功能组，以及 OPS-05～09 的完整浏览器验收尚未完成。

## M3 自动维护开发进度（2026-12-16）

按总方案 §15.1 M3 的七块内容推进：分享健康检查与重建、失效入口隐藏与修复；`resource_editions` 连载追更 / 缺集比对 / 断更提醒；分发周期对账；冻结与投诉下架闭环；生命周期统一视图；`StorageManager` 配额预留 / 高水位暂停 / 临时与成品清理 / 孤立文件扫描；业务指标看板。本节交付口径为「迁移 + 服务 + 测试 + 全量回归」，真实网盘账号与隔离 Halo 站点的端到端联调不在本轮范围。

| 编号 | 交付内容 | 状态 | 验证 / 备注 |
| --- | --- | --- | --- |
| M3-01 | 存储治理迁移 `2026121606_storage_manager.sql` 与 `storageGovernanceService.ts` | 已完成 | 7 张表（配置 / 卷观测 / 预留 / 清理批次 / 清理条目 / 孤立扫描 / 孤立文件）；高水位（默认使用率 ≥ 85%）只关新写入闸门，撤回、下架、清理、对账不受影响；降回安全线（默认 75%）不自动恢复，必须人工确认；预留按幂等键占位，容量不足 / 额度不足 / 超总配额分别返回不同错误码；清理只出 dry-run 清单并保护活跃分发、当前版本、已上线、争议与保留期内对象；孤立扫描只报告无引用文件。离线单测 7/7、隔离库用例 7/7 |
| M3-02 | 分享健康迁移 `2026121607_share_health.sql`、`shareHealthService.ts` 与 `reconciliationService.ts` | 已完成 | 3 张表（健康状态 / 检查流水 / 对账批次与差异）；七类检查结论区分终态失效（链接失效、文件被删、提取码错误、会话失效）与可重试（服务临时不可用、结果未知）；健康周期 24 小时起，失败按 24h→48h→96h→168h 指数退避；入口失效只隐藏对应下载入口，不改分发目标状态、不删发布入口记录；重建只产出意图，不自行发远端写请求；周期对账只产出差异与补偿建议，不静默改历史。离线单测 8/8、隔离库用例 11/11 |
| M3-03 | 连载追更迁移 `2026121608_edition_tracking.sql` 与 `editionTrackingService.ts` | 已完成 | 4 张表（追更配置 / 追更事件 / 跨来源覆盖 / 断更提醒）；状态变化必须有证据（来源记录 / 人工确认 / 来源声明 / 跨来源差异），仅凭多日无更新不得宣告完结；新增集数只产生变化文件差异；跨来源缺集按「并非每个来源都提供」计算，30 集 / 28 集时顶层缺集为 [29,30]，不把缺失静默当作完整；断更只把状态转 stale 并生成一条提醒，不删内容、不动发布绑定。离线单测 27/27、隔离库用例 13/13 |
| M3-04 | 生命周期只读派生视图 `resourceLifecycleService.ts` 与 `GET /api/resource-lifecycle` | 已完成 | 按 §12.4 判定十档阶段并给出稳定原因码与阻塞项；`applied_revision < publish_revision` 时并列给出线上版本与本次进度；未回读时 `readbackVerified` 保持 null（未知不等于可见）；只读派生，调用前后 11 张领域表行数一致；入口可用性改用 `resource_share_health_states` 权威台账 |
| M3-05 | 冻结与投诉下架闭环迁移 `2026121609_takedown_closure.sql` 与 `takedownClosureService.ts` | 已完成 | 3 张表（冻结记录 / 逐项处置台账 / 闭环指标）；同一对象同时只有一条有效冻结；冻结主档同步冻结发布绑定，M2 的 `submitPublishIntent` 因此被 `FROZEN` 拒绝；解冻必须显式确认并带原因，且 `restoration_required` 仍为 true —— 解除冻结不等于自动重新上线；逐项处置结果未知单列 `unknown`，不计成功；记录受理到冻结 / 下架时长。离线单测 12/12、隔离库用例 11/11 |
| M3-06 | 运维事件台账迁移 `2026121610_operations_events.sql` 与 `operationIncidentService.ts` | 已完成 | 事件按根因指纹合并，未关闭周期内同一指纹只有一条；恢复后再次发生开启新周期并关联上一周期；恢复必须带核验证据，服务端不接受「标记成功」式操作；操作收据按 `receipt_key` 幂等，重复点击返回原收据，可离开后凭原键继续查看进度 |
| M3-07 | 业务指标看板 `operationsMetricsService.ts` | 已完成 | §12.3 的八项业务运营指标（每日有效新增、跨来源重复率、自动处理成功率、发现到上线耗时、有效入口占比、失效链接平均修复时间、每资源人工处理时间、每资源存储成本）+ 六组技术指标；分母为 0 或数据源不可用时取值 null 并标 `unavailable`，禁止用 0 冒充正常；单指标失败只影响该指标；可按天固化快照 |
| M3-08 | 工作台只读接口 `/api/resource-operations` 与 `/api/resource-lifecycle` | 已完成 | 概览 / 事件 / 事件详情 / 接手 / 确认恢复 / 操作收据 / 指标快照 / 存储压力 / 清理批次 / 孤立扫描 / 分享健康 / 对账差异 / 下架闭环 13 个端点 + 生命周期 2 个端点；统一 `no-store`、脱敏与错误码；HTTP 验收 1/1 通过 |
| M3-09 | 工作台「自动维护与指标」区块（中文 / English / Русский） | 已完成 | `ResourceOperationsPage.tsx` 与 `.css`；指标看板、生命周期、运维事件、分享健康与存储压力；模块读取失败时其余模块照常可用；未知数量显示「未知」而不是 0；接手与确认恢复必须先填核验依据；前端 TypeScript 构建与 ESLint 通过（0 error） |
| M3-10 | M3 回归接线与生成文件同步 | 已完成 | `test:m3-unit` 61/61、`test:m3-db` 47/47、`test:operations-http` 1/1；全量数据库回归 183/183；`schema.sql` / `snapshot.json` / `init.sql` 重新生成并三项 MATCH，空库引导 53 个迁移、116 张表 |

### 本轮修复的跨制品缺陷

1. **隔离迁移助手漏掉历史迁移链**：`withScratchDatabaseVersions` 最初只复制显式列出的迁移文件，导致 `relation "resource_sources" does not exist` —— M1/M2 的资源表由更早的历史迁移创建。改为「稳定前缀（baseline 之后至 2026121605 的全部迁移）+ 显式声明版本」，既修复了缺陷，也保留了并行开发互不干扰的隔离语义。
2. **生命周期视图拿不到真实入口状态**：连载子任务为避免跨迁移依赖，只从 `resource_share_links` 与 `resource_distribution_targets` 推导入口健康度，`entry_hidden` 恒为 0，「部分失效 / 全部失效 / 修复」三档因此拿不到权威数据。集成阶段改为直接读 `resource_share_health_states`（2026121607），并把 `rebuild_required` 计入「需要修复」。
3. **修复类事件丢失「坏在哪」**：生命周期判定在命中「修复 / 下架 / 归档」时提前返回，只留 `REPAIR_REQUIRED` 等原因码，失效分享与被隐藏入口的证据被吞掉。改为在修复分支一并追加 `PARTIAL_TARGET_FAILURE` / `SHARE_BROKEN` / `ENTRY_HIDDEN`，运营才知道要修什么。
4. **事件台账 SQL 缺表别名**：`RETURNING` 列表带 `i.` 前缀，用在 `INSERT` / `UPDATE` 上直接报 `missing FROM-clause entry for table "i"`。拆成带别名与不带别名两份列清单。
5. **事件读模型的 UUID 正则写错**：版本段写成 `[1-8][0-9a-f]{4}`（5 位），任何合法 UUID 都匹配不上，所有事件处置接口一律 400。改为 `[1-8][0-9a-f]{3}`。
6. **指标快照日期按时区偏移**：用 `new Date(date).toISOString()` 读 `date` 列，在东八区会退一天，快照读回的日期与写入日期不一致。改为 `snapshot_date::text`。
7. **事件成员数未回填**：写成员后直接返回读模型，`memberCount` 恒为 0，工作台「影响几项」显示不出来。返回前补一次计数。
8. **生成文件与版本钉死未同步**：`resourceDistributionDbTest.ts` 把最新迁移钉死在 `2026121605`，M3 新增五段迁移后空库引导用例失败。同步更新版本钉死与 74 张资源表清单。

### M3 未解决问题

1. **保留期与存储阈值仍是默认值**：§16.3 第 7 条的高水位阈值（85%）、安全线（75%）、总配额（未设）、单任务预留（1 GiB）、临时 / 成品 / 原始保留期（3 / 30 / 90 天）、清理窗口（03:00–05:00）与孤立扫描周期（7 天）全部是占位默认值，已集中导出为 `DEFAULT_STORAGE_CONFIG` 并在代码注释中标明，待运营确认后调整。
2. **磁盘观测没有采样器**：服务只接受外部上报的容量快照，没有定时采样器；高水位闸门因此要等调用方喂数据才会生效。
3. **清理与孤立删除只出清单**：`planCleanup` / `planOrphanScan` 只产出 dry-run 报告与可删清单，真正删除文件必须由调用方经 `StorageManager` 执行，服务层不碰文件系统。
4. **重建分享没有接共用外部操作台账**：`planShareRebuild` 只产出意图，重建发起方需要把意图转成 `resource_external_operations` 的一次预留动作（效果键按分享维度互斥），再走领取 → 发送 → 核验；未接之前不可自动重建。
5. **入口隐藏与 Halo 侧不同步**：`hideShareEntry` 只改本地健康状态，对应的 `HIDE_SOURCE` / `DISABLE_DOWNLOAD` 发布意图仍需发布侧显式提交，本轮未接线。
6. **下架动作需要真实凭据验收**：`HIDE_HALO_ARTICLE` / `WITHDRAW_HALO_SOURCE` / `DISABLE_DOWNLOAD` 需要 Halo 站点管理凭据并回读；`REVOKE_SHARE` / `DELETE_PAN_COPY` 需要真实网盘账号会话并回读；`CLEAR_PUBLIC_PREVIEW` 需要对象存储 / CDN 缓存清理能力。本轮只以假执行器做库级验收。
7. **周期对账与分享健康检查没有调度器**：两者的服务能力齐备，但定时巡检、到期检查驱动与告警尚未接入后台任务。
8. **追更结果未接交付清单**：`recordEpisodeUpdate` 返回的变化文件差异尚未接到分发与 Halo 更新链路，「只传差异文件」还停留在服务层。
9. **工作台仍只覆盖两个功能组**：「自动维护与指标」与既有的「分发与发布」，任务与异常、资源管理、来源管理等其余功能组与 OPS-10～12 的完整浏览器验收尚未完成。
10. **真实隔离站与真实网盘账号联调仍未做**：与 M2 相同的限制，本轮 M3 的端到端验收只到隔离库断言级。




## 收敛阶段（2026-12-16）：实施矩阵与第一批硬约束修正

> 阶段目标：不横向扩展 M4～M7、不新增非必要数据表；先把 M1～M3 已建成的 47 张表收敛到「真实接线」。

### 47 表实施矩阵

完整逐表矩阵见 **[`docs/resource-implementation-matrix.md`](resource-implementation-matrix.md)**（业务职责 / 事实来源 / 生产写入入口 / 读取入口 / Worker / 调度器 / API / 页面 / 测试 / 验收状态）。

口径：只有 Service + 单测 **不算**已交付。

| 阶段 | 表数 | 已交付 | 半交付 | 未交付 |
| --- | --- | --- | --- | --- |
| M1 资源核心模型 | 16 | 1 | 7 | 8 |
| M2 发布与执行 | 9 | 2 | 3 | 4 |
| M3 自动维护与指标 | 22 | 0 | 9 | 13 |
| **合计** | **47** | **3** | **19** | **25** |

**M3 的 22 张表没有一张达到已交付**：读模型全部到位，写入口全部缺失。

三条根因：① 服务层与接线层分离，服务无生产调用者；② `index.ts` 只启动 5 个 worker，M3 零 worker、零定时巡检；③ 前置断点向下传染——`resource_masters`/`resource_editions` 无生产创建入口 → `getOrCreateBinding` 必抛 `MASTER_NOT_FOUND` → M2/M3 的发布绑定、生命周期、下架闭环全部拿不到输入行。

### 本轮修正的缺陷（11 处）

| # | 缺陷 | 修正 |
| --- | --- | --- |
| 1 | Halo 未知结果可凭人工说明解除 | `resolveReconciliationBlock` 强制注入核验器；核验器回读 Halo 绑定视图与命令视图；证据不足一律保留阻塞（409） |
| 2 | 解除阻塞后事件立即重发远端 | 核验结论决定事件去向：远端已应用 → 事件按成功收口；确认未应用 → 退避 15 分钟后才可重发 |
| 3 | 紧急撤回被低版本发布挡住 | 安全处置（UNPUBLISH/HIDE_SOURCE/DISABLE_DOWNLOAD）优先领取且不受最低版本限制 |
| 4 | 回读不校验入口完整性 | `verifyRemoteOutcome` 增加 `expected.sourceKeys ⊆ view.sources` 比对，缺失产出 `PUBLISHED_SOURCE_MISSING` |
| 5 | 网盘路由四态生产不可达 | 新增三态闸门 `assertRouteAllowsWrite`（draining/paused/legacy 各自错误码，安全处置不受阻）+ `POST/GET /api/resource-distributions/execution-routes/...` 生产入口 |
| 6 | 投诉范围一律爬到主档全量扩张 | 范围类型严格决定影响面；`master` 才是聚合范围，`edition` 只取实际发布过该版本的绑定 |
| 7 | 空动作工单可被判为已下架 | `completeTakedownRequest` 增加「动作集合非空」守卫（409 `TAKEDOWN_ACTIONS_EMPTY`） |
| 8 | 事件恢复靠手填说明 | `markIncidentRecovered` 强制注入真实核验器；按环节回读领域表；核验未通过保持未恢复；状态守卫限定 `open/acknowledged/handling/verifying` |
| 9 | 健康台账为空时对账全量误报 critical | 「没有证据不是坏证据」：无健康记录按未知上报，不判 `SHARE_MISSING` critical |
| 10 | 人工分享从不对账 | `loadLocalShares` 纳入 `resource_manual_shares` |
| 11 | 绑定 `state` 永不变 `active` | `advanceAppliedRevision` 在 `pending`/`failed` 时推进为 `active`，frozen/unpublished/hidden 原样保留 |

新增测试：`convergenceHardeningTest.ts`（16 例）+ `convergenceHardeningDbTest.ts`（7 例）。

### 重复职责审计结论（不重复建设状态机）

- **存储治理**：`resource_storage_volumes` 与既有 `GET /api/storage/stats` 是两套容量事实（后者不落库）；`resource_storage_cleanup_items` 抄了 `resource_assets` 的文件元数据；既有 `orphanCleanup.ts` 会真删文件且引用口径比新表更宽松。→ 新表只保留闸门状态与判定，元数据一律引用 `resource_assets`，删除前统一走 `hasReference`。
- **分享健康**：`resource_share_links.state` 与 `resource_share_health_states.state` 语义一一对应但写者互不校正（旧的 `distributionHealth` 在生产跑，新的零调用者），而生命周期视图以新表为权威 → 必须收敛到新表单一权威，否则页面与 worker 各说各话。
- **周期对账 vs 发布阻塞**：M2 blocks 是写操作闸门，M3 findings 是只读体检。→ 单向边界：M3 不得用于解除 M2 阻塞。
- **断更提醒 vs 异常中心**：两套并行 open/ack 状态机且零关联，迁移注释承诺的「生成运维事件提醒」未实现；另有第三个写者 `editionService.ts` 直接写 `resource_editions.update_status` 却不追加追更事实。→ 收敛到异常中心 + 唯一业务事实。
- **下架动作 vs M2 工单**：冻结同时写两张表；生命周期视图只读 M2 工单、指标却读 M3 冻结表，同一事实两个模块读两张表。→ 冻结事实只保留 `resource_freeze_records`。
- **指标三处来源**：不是三套算法，是「一套算法 + 一张事实表 + 一份无触发副本」；但快照 `scope_key` 语义与表注释不一致，且有 `minutes_to_freeze` 事实却无对应指标。
- **统一异常中心**：五类异常（分享失效 / 断更 / 下架失败 / 存储高水位 / 对账差异）**全都没有归进去**，「按根因合并为一个事件」在生产中从不执行。

### 收敛接管顺序（下一阶段）

1. **M1 真实链路**（8 步）：采集任务创建与调度器 → 生产采集切到 `ingestRawBatch` → ParseWorker → 候选晋升 → 主档管理 API → asset→edition 归属与资产指针 → 交付选择写入 → 存量 backfill 脚本。
2. **M2 最小真实链路**（5 步）：解除 `DISTRIBUTION_ACCEPTANCE_DEMO` 单一门控 → 下架工单创建入口与真实执行器 → 外部操作租约续租与过期回收 → 回读失败落阻塞 → 键空间与步骤尝试读取出口。
3. **逐项启用 M3**（10 步）：存储采样器 → 存储治理写端点 → 统一孤儿扫描 → 预留接入真实链路 → 分享健康单一权威 → 巡检调度器 → 追更事实链 → 断更巡检 worker → 异常中心统一接线 → 指标固化与页面补齐。

**受控原则**：M1/M2 最小真实链路完成并通过浏览器验收前，真实自动写入保持受控；已实施的 47 张表不删不改写，后续结构调整一律走前向修正迁移。

### 本阶段未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 真实网盘账号与隔离 Halo 站点联调 | 需真实凭据 |
| 下架六类动作的真实执行 | `TakedownExecutor` 仍无生产实现 |
| 浏览器端正常/异常/恢复三类演示 | 依赖真实链路接线；当前页面大量区块因写入端缺失而恒空 |
| 存储保留期与阈值（§16.3 第 7 条） | 仍为占位默认值，待运营确认 |

---

## 收敛阶段（2026-12-17）：M1 真实链路 8 步接管 + 浏览器三类验收

### 已打通的链路（总方案 §5.2 统一采集管线）

采集任务 → 事务化收件 → 异步解析 → 候选晋升 → 主档/发行版本 → 资产指针 → 交付选择 → 存量转基线，8 步全部落地并有生产入口：

| # | 环节 | 落地物 |
| --- | --- | --- |
| 1 | 采集任务与调度器 | 新建 `services/resource/collectionScheduler.ts`：创建/领取/收口/取消/过期租约回收 + `startCollectionScheduler` 常驻调度；`index.ts:387` 注册 |
| 2 | 生产采集切到新链路 | `telegramResourceCollection.ts` 改为「建采集任务 → `runCollectionTaskWithItems` → `ingestRawBatch`」；新增 `telegramMessageKey`（`telegram:{peer}:{messageId}`）与 `telegramStreamKey`；候选键按拆条序号派生，与总方案 §5.3 一致 |
| 3 | ParseWorker | 新建 `services/resource/parseWorker.ts`：领取 → 事务外计算片段 → `commitParseOutcome`；`index.ts:388` 启动；失败退避重试（`failParseJob`），人工恢复（`retryParseJob`） |
| 4 | 候选晋升 | `rawRevisionService.promoteCandidate`：`mapping_state='created'` 且无候选时在候选提交事务内 INSERT `resource_candidates`；内容变化时 `invalidateCandidateOutputs` 使旧批准不再授权新交付；可信 Telegram 实时采集的 A1 影子评估回到同一事务 |
| 5 | 主档管理 | 新建 `routes/resourceMasters.ts` + `services/resource/masterReadService.ts`：建主档/发行版本、绑定候选、读主档候选与资产指针 |
| 6 | 资产归属与指针 | `attachAssetSetToEdition` ← `localAssetImport.ts` 导入与 `adInsertionPersistenceService.ts` 成品集；写 `edition_id` 并 UPSERT `resource_asset_heads`（ORIGINAL / BRANDED） |
| 7 | 交付选择 | 新建 `routes/resourceDelivery.ts` + `services/resource/deliverySelectionService.ts`：校验资产集归属、就绪状态与清单摘要后写 `resource_delivery_selections`，并给出交付就绪视图与阻塞原因 |
| 8 | 存量转基线 | 新建 `services/resource/legacyBaselineService.ts` + `scripts/backfill-m1.ts`（`status|plan|run`）：存量候选 → 基线修订（`origin='legacy_baseline'`）+ 片段映射 + 基线主档与绑定；可重复执行不产生重复修订或重复映射 |

### 浏览器三类验收（实跑结论）

验收环境：本地后端 `127.0.0.1:51948`（生产构建）+ vite dev `127.0.0.1:5178` + 隔离 PostgreSQL 16 `127.0.0.1:5434`，来源「浏览器验收来源」`2c762d98-616a-41b8-bcd9-5a6835fedf04`，已索引文件 `acceptance.txt`。全部动作走浏览器，不查库不手工改数据。

- 新建 `routes/resourceChain.ts`：`GET /api/resource-chain/overview` 一次返回采集任务、原始修订、解析任务、候选、主档归属、资产指针、交付选择与七个计数器。
- 新建前端「资源主链路」工作台（`/resource-chain`），分**正常 / 异常 / 恢复**三个场景。
- 新建 `routes/resourceCollection.ts`：采集任务与解析任务的手工入口（创建/执行/取消/重试/回收租约/存量回填）。

| 场景 | 浏览器实际操作 | 后端事实 |
| --- | --- | --- |
| 正常 | 投递手动采集（外部键 `manual:0c90fe61-…`） | 采集任务 `succeeded`、新增原始修订 1、解析任务 `succeeded`、候选「浏览器验收正常场景-2026」`reviewing` |
| 正常 | 建主档 | 主档 `1501a410-…`、发行版本 `5c99eec5-…` |
| 正常 | 批准候选 | 候选 `reviewing → approved` |
| 正常 | 绑定发行版本 | 绑定 `fedf313e-…`，主档/发行版本计数器转正常 |
| 正常 | 导入资产（已索引文件 `acceptance.txt`） | 资产集 `40f8b8a4-…`、写 `edition_id` 归属、状态 `READY`、资产指针计数器转正常 |
| 正常 | 写入交付选择 | 交付选择版本 1、清单摘要 `sha256:35da2483…`、交付就绪=已就绪、阻塞项为空 |
| 异常 | 投递缺外部键的采集 | 后端真实返回 `400 INVALID_INPUT`（请求 ID `1daae735-…`），并落成失败采集任务 `COLLECTION_FAILED`／「外部键 无效」 |
| 异常 | 投递指向不存在资产集的交付选择 | 后端真实返回 `404 ASSET_SET_NOT_FOUND`（请求 ID `5541cb09-…`） |
| 异常 | 越界年份导致解析失败 | 解析任务 `failed`、错误码 `22003`、`value "99999999999" is out of range for type integer`，在「失败的解析任务」中可见 |
| 恢复 | 重试失败解析任务 | `failed → pending`，Worker 重新领取后按尝试次数退避 |
| 恢复 | 环境修复后重试 `dead` 任务 | `dead → pending → succeeded`，候选落库且 `release_year` 按缺失写库，原始修订应用水位推进、候选计数器转 2 |
| 恢复 | 回收过期采集租约 | `已回收 0 个过期采集租约`（当时确无过期租约，接口真实调用） |
| 恢复 | 重新选择交付版本 | 交付选择重写为版本 2，交付就绪=已就绪、无阻塞项 |
| 恢复 | 存量迁移预演 | 扫描 0 条且不写库（本轮候选已在新基线，为幂等表现） |
| 恢复 | 存量迁移执行 | 存量迁移已执行 |

### 浏览器验收发现并修复的缺陷（2 处后端 + 2 处前端表述）

| 缺陷 | 现象 | 修复 |
| --- | --- | --- |
| 解析器缺少数据库字段范围守卫 | 来源载荷里的越界年份（`99999999999`）或置信度写入 `release_year integer` / `confidence numeric(5,4)` 时 PostgreSQL 抛 `22003`，整条解析任务失败、候选永不生成，一条脏数据打挂整个来源 | `rawRevisionService` 新增 `int4OrNull` / `numeric54OrNull` 范围守卫，越界按缺失写库；`parseWorker` 的年份同样按 int4 取值；新增 CHAIN-09 用例覆盖 |
| 退避耗尽转 `dead` 的解析任务无法人工重试 | 契约 §5 要求「修复原环境可人工重试当前任务」，但 `retryParseJob` 只接受 `failed`；任务被自动退避耗尽转 `dead` 后，页面把 `dead` 列为失败项却无法重试，数据永久卡死 | `retryParseJob` 同时接受 `failed` 与 `dead` 并重置尝试预算（否则下一次失败立刻再次转 `dead`）；自动退避领取仍只取 `pending/failed`，`dead` 不会被自动复活；新增用例覆盖 |

前端表述修正：解析任务已失败时不再提示「仍在排队」，改为给出真实失败状态与错误码；原「写交付选择」按钮实际执行的是读取发行版本交付状态，改名为「读取交付状态」，真正写入仍由「写入交付选择」执行。

### 前向修正迁移

`2026121611_m1_chain_takeover.sql`：只加索引不改语义——采集任务领取索引、资产集按发行版本反查索引、候选按应用修订反查索引、解析任务按来源流观察索引。

### 回归结论（本轮实跑）

| 项 | 结果 |
| --- | --- |
| 后端类型检查 | 0 错误 |
| M1 / M2 / M3 单测 | 28/28 · 75/75 · 77/77 |
| M1 / M2 / M3 数据库 | 36/36 · 49/49 · 54/54 |
| 全量数据库回归 | **205/205**（新增 M1 链路 15 例） |
| HTTP 集成 | 既有 4 套全绿 + 新增 M1 链路套件 1/1 |
| pan / cloud-save | 65/65 · 6/6 |
| 后端生产构建 | 通过 |
| 前端 build / lint | 通过 / 0 error（1 个既有 warning：`HaloSyncSettings.tsx:60`） |
| 三语词条键位校验 | 163 键 × 3 语言，无缺失、无多余、无空值 |
| schema 等价校验 | 三项 MATCH（schema.sql / snapshot.json / init.sql 未因本轮改动而变化） |
| 空库引导 | 54 迁移 / 116 表（M1 新表 15/15 齐全） |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| M2 最小真实链路 5 步 | 按用户「先完成 M1」的要求，本轮未动；`DISTRIBUTION_ACCEPTANCE_DEMO` 门控保持 |
| M3 的 10 步逐项启用 | 本轮未动；M3 写入口仍缺失 |
| 真实网盘账号与隔离 Halo 站点联调 | 需真实凭据 |
| 下架六类动作的真实执行 | `TakedownExecutor` 仍无生产实现 |
| 存储保留期与阈值（§16.3 第 7 条） | 仍为占位默认值 |
| 重复聚类表（`resource_duplicate_clusters` 及其成员）写入 | 不在 M1 8 步范围，仍为半交付 |

---

## 收敛阶段（2026-12-18）：M2 最小真实链路 5 步 + M3 逐项启用 10 步 + 浏览器三类验收

### 本轮口径

本轮完成矩阵 §6.2 第 9～13 项、§6.3 第 14～23 项共 **15 项接线**，并做浏览器端正常 / 异常 / 恢复三类实跑。

- **未新增迁移、未新增数据表**：全部目标表已在 M1～M3 迁移中落地，本轮补的是**生产写入入口 + API/页面出口 + 缺口函数**，一律不改已实施迁移、不新增表。
- **服务层与执行层分离**：服务层只记账与流转状态，真实外部动作放集成层（`takedownExecutor.ts`），依赖注入。
- **没有证据不是坏证据**：缺提供方能力时**明确失败**（`HALO_CLIENT_UNAVAILABLE` / `PAN_PROVIDER_UNAVAILABLE` / `PAN_COPY_DELETE_UNSUPPORTED`），绝不静默返回成功。

### 已落地的 15 项改动

| # | 改动 | 落地物 |
| --- | --- | --- |
| 9 | 解除 `DISTRIBUTION_ACCEPTANCE_DEMO` 单一门控 | 新建 `services/pan/productionPanProvider.ts`（`registerPanProviderFactory` / `resolveProductionDistributionAccounts`）；`index.ts` 改为「按可用账号解析」：验收站 `prepareAcceptanceAccounts`（mode=demo）、生产站 `resolveProductionDistributionAccounts`（mode=active）、无可用账号时 mode=disabled；**调度器恒启动**（无账号时只跑租约回收，不发起远端写入）；`workerStatus` 增加 `distributionMode` |
| 10 | 下架工单创建入口 + 真实执行器 | `takedownClosureService.createTakedownRequest`（幂等、工单号 `TD-{YYYYMMDD}-{8位}`、不写 `contact_ciphertext`）；新建 `services/resource/takedownExecutor.ts`（8 类动作真实处置，`DELETE_PAN_COPY` 明确失败 `PAN_COPY_DELETE_UNSUPPORTED`）；`routes/resourcePublication.ts` 新增 5 个工单端点（受理/核实/执行/拒绝/关闭） |
| 11 | 外部操作租约续租与过期回收 | `distributionExecutionService` 新增 `renewOperationLease` / `reclaimExpiredOperations`；`distributionScheduler` 每 15 秒按账号循环回收；`executionPipeline` 接入续租心跳（租约默认 120 秒，心跳 = 租约/3，租约丢失 → outcome 强制 `unknown`）。回收语义：`reserved` 过期 → 可再领取（递增 `execution_generation`）；`sending` 过期 → `unknown`（绝不直接重发） |
| 12 | 回读失败按「结果不可信」落阻塞 | `haloBindingPublishWorker` 的「回读异常」与「回读结果不符」两条路径改走 `openBlock`；`openBlock` 落库失败则事件置 `dead`，不回可领取队列 |
| 13 | 键空间与步骤尝试读取出口 | `publicationConsoleService` 新增 `listPublicationKeys` / `listPublishSteps` / `listPublishStepAttempts`；`routes/resourcePublication.ts` 新增 3 个读端点 |
| 14 | 存储采样器 | 新建 `services/resource/storageVolumeSampler.ts`（`collectVolumeSources` / `resolveVolumeObservation` / `sampleStorageVolume` / `buildStorageStatsPayloadFromSample`）；`routes/storage.ts` 的 `GET /stats` 复用同一份采样结果并补 `volume` / `governance` 字段；采样成功即落 `resource_storage_volumes` |
| 15 | 存储治理写端点 | `routes/resourceOperations.ts` 新增 `PUT /storage/config`、`POST /storage/cleanup-runs`、`POST /storage/cleanup-runs/:id/execute`、`POST /storage/orphan-scans`、`POST /storage/reservations` |
| 16 | 统一孤儿扫描 | `storageGovernanceService` 导出 `hasReference`；`orphanCleanup` 删除前先判定引用，有引用则跳过并计入 `skippedCount`；扫描结果落 `planOrphanScan` / `releaseOrphanFiles` |
| 17 | 预留接入真实链路 | `distributionWorker`（幂等键 `distribution:<targetId>:<generation>`）与 `cloudSaveWorker`（`distribution:cloud-save:<taskId>:<generation>`）领取前 `assertWriteAllowed('distribution')` + `reserveStorage`，READY → commit，否则 release |
| 18 | 分享健康单一权威 | `shareHealthService` 新增 `classifyShareCheckOutcome`；`distributionHealth` 状态事务提交后写 `recordShareHealthCheck`；`ownShareWorker.release()` 作为唯一失败出口统一落健康结论，成功路径落 `HEALTHY` |
| 19 | 巡检调度器 | 新建 `services/resource/inspectionScheduler.ts`（`startInspectionScheduler` / `stopInspectionScheduler` / `runInspectionCycle`）：到期分享检查 + `runReconciliation`（**注入 checker**），按 `dist:` / `cloud:` / `manual:` 前缀分派 |
| 20 | 追更事实链 | `editionService.updateEditionProgress` 改委托 `recordEpisodeUpdate`（保留 `EditionProgress` 返回契约 + 主档版本递增与审计）；`editionTrackingService` 保留集数列结构化形状；`masterService.bindCandidateToEdition` 提交后触发 `recordBoundCandidateEpisodes`（幂等） |
| 21 | 断更巡检 worker | 新建 `services/resource/editionTrackingWorker.ts`（`startEditionTrackingWorker` / `stopEditionTrackingWorker` / `runEditionTrackingCycle`），`evaluateStaleness` 判定断更 → `recordIncident(stage='EDITION_TRACKING')` |
| 22 | 异常中心统一接线 | 分享失效（`distributionHealth` → `recordIncident(stage='SHARE_HEALTH')`）、高水位暂停（`observeVolume` 仅在**进入暂停的跃迁**登记 `STORAGE_HIGH_WATERMARK`）、下架失败（`executeTakedownAction` catch → `recordIncident(stage='TAKEDOWN')`）三处接线；生命周期冻结推导改读 `resource_freeze_records`（新增 `scopeFrozen` 字段 + `FREEZE_ACTIVE` 原因码） |
| 23 | 指标固化 + 页面补齐 | `operationsMetricsService` 新增 `takedown_minutes_to_freeze`；`snapshotOperationsMetrics` 的 `scope_key` 固定为 `'global'`（指标口径是全站，与表默认值一致）；`index.ts` 新增 `ensureDailyMetricsSnapshot()`（数据库 UTC 日，每日一次，启动即跑 + 每小时检查）；前端 `resourceApi` 新增 3 个方法与 3 个类型、`ResourceOperationsPage` 补 `/takedown-closure`、`/metric-snapshots`、`/actions` 三区块、三语各补 13 个 key |

### 浏览器三类验收（实跑结论）

验收环境：后端 `127.0.0.1:51948`（生产构建 `dist/index.js`）+ vite dev `127.0.0.1:5178` + 隔离 PostgreSQL 16 `127.0.0.1:5434`；管理员会话由浏览器 cookie 携带（`credentials: include`）；来源「浏览器验收来源」`2c762d98-616a-41b8-bcd9-5a6835fedf04`。全部动作由浏览器发起（页面内 `fetch` 走同一会话），不查库不手工改数据。

| 场景 | 浏览器实际操作 | 后端事实 |
| --- | --- | --- |
| 正常 | 打开「运营工作台」 | 全部模块可用：指标看板、指标快照 31 项（`scope_key='global'`）、生命周期、分享健康、下架闭环、操作收据；无「数据暂不可用」 |
| 正常 | `GET /api/storage/stats` | `observed=true`、`capacitySource='local_disk'`、`usageRatio=0.2813`；控制面 `GET /api/resource-operations/storage` 回读**同一读数**（`dataStatus=fresh`） |
| 正常 | `PUT /api/resource-operations/storage/config` | 200，配置版本 1；非法值被拒（`安全水位阈值必须低于高水位阈值`） |
| 正常 | `POST /storage/reservations`（同幂等键提交两次） | 两次均 200 且**返回同一条预留**（`reserved=2 GiB`）→ 幂等成立 |
| 正常 | `POST /storage/orphan-scans`（2 个文件：有引用 1 + 孤立 1） | `scanned=2 / orphaned=1`：有引用的被跳过，孤立项入报告（`NO_REFERENCE`） |
| 正常 | `POST /storage/cleanup-runs` | 批次 `PLANNED`，候选 1 条（dry-run 不删文件） |
| 正常 | `GET /publication-keys` / `/publish-steps` / `/publish-step-attempts` | 三端点均 200（当前库内无键空间数据） |
| 正常 | `GET /api/resource-distributions` | `mode=disabled`、`workerEnabled=false`（无可用账号 → **不假装能分发**），页面显示「真实分发服务或目标账号尚未就绪 · 0 个账号」 |
| 正常 | `POST /api/resource-candidates` → `POST /takedown-requests` → `/verify` → `/execute` | 候选 201；工单 `TD-20261217-C8A7415F` 受理 201 → 核实 200（工单 `frozen`，冻结记录带工单号）→ 执行 200（`FREEZE` succeeded）→ 闭环 `taken_down` |
| 正常 | 读「投诉下架闭环」区块 | `freezeState='frozen'`、受理到冻结 0 分钟、受理到下架 0 分钟、`FREEZE：完成 1 · 失败 0 · 未完成 0` |
| 异常 | 对**未配置 Halo 站点**的发布绑定执行下架 | `HIDE_HALO_ARTICLE` 失败 `HALO_CLIENT_UNAVAILABLE`；接口 409 `TAKEDOWN_ACTIONS_INCOMPLETE`「还有 1 项下架动作未完成」；再次执行仍 409（失败动作保留 failed 态，**不重发**） |
| 异常 | 读「运维事件」区块 | 出现 `下架处置失败：HIDE_HALO_ARTICLE`（stage=TAKEDOWN、category=TAKEDOWN_ACTION_FAILED、reasonCode=`HALO_CLIENT_UNAVAILABLE`、成员 `takedown_request`=工单 ID） |
| 异常 | 调低阈值（`highWatermarkRatio=0.1` / `safeWatermarkRatio=0.05`）后重新采样 | `writePaused=true`、`pausedReason='HIGH_WATERMARK'`；`POST /storage/reservations` 被闸门拦（409 `STORAGE_HIGH_WATERMARK`）；页面出现红色「高水位暂停中」；异常中心出现 `存储高水位已暂停新写入`（stage=STORAGE、成员 `storage_volume`） |
| 异常 | 停掉后端后刷新页面 | 页面明确显示「暂时无法确认登录状态，请检查网络和服务后重试」+「重试」，**不显示 0 假象** |
| 恢复 | 复原阈值（版本 2）+ `POST /storage/resume {confirmed:true}` | `writePaused=false`、`highWatermark=false`；页面「高水位暂停中」消失 |
| 恢复 | 运维事件「接手」→「确认恢复」（填备注） | 服务端回读核验通过（写入闸门已关、占用率低于安全线）→ 事件变「警告**已恢复**」，未决运维事件 2 → 1 |
| 恢复 | 对**下架失败**事件「确认恢复」 | 核验器判定工单未闭环（`HIDE_HALO_ARTICLE` 仍失败）→ 页面「操作失败，请刷新后重试。」，事件仍为「已接手」：**人工说明不能代替真实核验** |
| 恢复 | 重启后端后刷新页面 | 数据全部回来（磁盘 28.0%、未决运维事件 1），无登录态未知提示 |

### 浏览器验收发现并修复的缺陷（1 处后端记账缺口）

| 缺陷 | 现象 | 修复 |
| --- | --- | --- |
| 下架闭环三处记账缺口 | ① 工单受理时**不建** `resource_takedown_metrics` 行 → 未闭环工单的失败码无处落账（实测：下架失败的工单 `failure_codes` 为空）；② 执行器冻结的记录**不带工单号** → 闭环视图看不到「已冻结」；③ 「受理→冻结时长」只在核实环节记账，「未核实即执行」的路径永远为「未知」 | `createTakedownRequest` 受理即建立指标行（`accepted_at`）；`executeTakedownAction` 成功分支在 `FREEZE` 动作成功后把冻结记录挂上工单号，并按**冻结真实发生时间**记 `minutes_to_freeze`；新增数据库用例 M3-11 覆盖「受理即建行 → 执行器冻结归属工单 → 失败码落账 → 闭环视图可见冻结状态」 |

### 回归结论（本轮实跑）

| 项 | 结果 |
| --- | --- |
| 后端类型检查 | 0 错误 |
| M1 / M2 / M3 单测 | 28/28 · 75/75 · 84/84 |
| M1 / M2 / M3 数据库 | 36/36 · 67/67 · 72/72（新增 M3-11 一例） |
| M3 存储治理接线 | 17/17 |
| 全量数据库回归 | **206/206** |
| HTTP 集成 5 套 | publication（下架套件）2/2 · operations 1/1 · resource-automation 4/4 · cloud-save 4/4 · resource-chain 1/1 |
| pan / cloud-save | 65/65 · 6/6 |
| 后端生产构建 | 通过 |
| 未重跑的套件 | 前端 build/lint、三语键位、schema 等价校验、空库引导：本轮**未改动前端与 schema**（无新增迁移、无新增表），上一轮（2026-12-17）实跑全绿，不冒充本轮已验证 |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 分发自动写入（demo 模式） | `prepareAcceptanceAccounts` 只允许 `DATABASE_URL=postgres:5432/acceptance` 的独立本机验收站；本轮通用站实测 `mode=disabled` |
| 分享健康巡检、分享失效事件 | 需真实分享对象与网盘提供方 |
| Halo 回读失败 → 对账阻塞 | 需真实 Halo 站点回读失败样本 |
| 断更巡检实际触发、租约过期回收 | 需 `ongoing` 发行版本 + 追更追踪开启 / 真实远端写入产生的过期租约 |
| 真实网盘账号与隔离 Halo 站点联调 | 需真实凭据 |
| 浏览器端「单模块读取失败、其余模块照常可用」的降级形态 | 自动化用例覆盖；浏览器端实测的是整体失联形态 |
| 指标「全量聚合 + 支持下钻」专项改造 | 当前为每日固化快照 + 看板读数 |
| 存储保留期与阈值（§16.3 第 7 条） | 仍为占位默认值（本轮临时改为 0.1 / 0.05 制造异常，已复原为 0.85 / 0.75，配置版本 1→2） |
| 重复聚类表（`resource_duplicate_clusters` 及其成员）写入 | 不在本轮范围，仍为半交付 |
| M2 9 张 + M3 22 张表的逐表重判 | 矩阵 §0 的表级取证结论保持 2026-12-17 原值，逐表重判是下一轮工作项 |

---

## M4 内容加工开发进度（2026-12-18）

按总方案 §15.1 M4 的七块内容推进：三层广告治理、品牌资产库、版本化免责声明模板、通用植入计划、BRANDED 成品校验、ORIGINAL → CLEANED → BRANDED 三者分离、配额与临时空间闸门。本节交付口径为「迁移 + 服务 + 路由 + 前端 + 测试 + 浏览器三类验收」；M5（AI 辅助）不属本阶段。

### 本轮口径

- **不另建状态机**：植入计划复用 `resource_ad_insertion_plans` / `resource_ad_insertion_items`（扩列），成品校验结果落 `resource_asset_sets` 新增校验列，品牌素材二进制复用既有 `files` 表。
- **服务层与执行层分离**：服务层只记账与流转状态；声明文件落盘、文件读写交给 `disclaimerFileService`，模型调用不在本阶段。
- **没有证据不是坏证据**：红线命中、快照变化、校验未通过一律**明确失败**并给稳定错误码，不静默放行。
- **只增不改**：M4 只新增一段迁移 `2026121612_m4_brand_assets.sql`，不改 M1～M3 已实施迁移。

### 已落地的改动

| # | 改动 | 落地物 |
| --- | --- | --- |
| 1 | 品牌资产库（新表） | `backend/src/db/migrations/2026121612_m4_brand_assets.sql` 建 `resource_brand_assets`：`asset_key` / `version` / `role` / `language` / `title` / `content_template` / `file_id`→`files(id)` / `relative_path` / `file_name` / `sha256` / `mime_type` / `size_bytes` / `scope` jsonb / `enabled` / `effective_from` / `effective_until` / `created_by`；`UNIQUE(asset_key, version)`；部分唯一索引保证**同一 `asset_key` 同时最多一个启用版本**；CHECK 约束要求文本类（`DISCLAIMER` / `AD_TEXT`）必须有 `content_template` 且无 `file_id`、二进制类（`AD_IMAGE` / `AD_VIDEO` / `LOGO`）必须有 `file_id` 且无 `content_template` |
| 2 | 通用植入计划三态 | `resource_ad_insertion_plans` 扩 `plan_kind`（`AD_INSERT` / `DISCLAIMER_INSERT` / `MIXED`）、`brand_asset_id` / `brand_asset_version` / `brand_asset_sha256` / `disclaimer_template_version` / `rendered_disclaimer_sha256` / `target_folder` / `output_set_id` / `validation_state` / `validation_detail` / `validated_at` / `staled_at`；`ad_asset_set_id` 由 NOT NULL 改可空（纯免责声明计划不需要广告素材集）；绑定 CHECK 显式命名 `resource_ad_insertion_plans_plan_kind_binding_check`（`ADD COLUMN` 内联 CHECK 会自动生成 `<table>_<column>_check`，重名会报 `constraint already exists`） |
| 3 | 植入条目区分角色 | `resource_ad_insertion_items` 扩 `insert_role`（`AD` / `DISCLAIMER`）、`brand_asset_id` / `expected_sha256`；`source_asset_set_id` / `source_asset_id` 改可空 + 新 CHECK 约束 `resource_ad_insertion_items_source_check`（声明条目来自品牌资产，没有源资产集）；AD 条目 `expected_sha256` 保持 NULL，避免既有在途计划因 token 变化整体失效 |
| 4 | 成品校验落库 | `resource_asset_sets` 扩 `validation_state` / `validation_summary` / `validated_at` + 索引；`resource_assets.role` 的 CHECK 扩展为含 `'DISCLAIMER'` |
| 5 | 品牌资产纯函数服务 | 新建 `backend/src/services/resource/brandAssetService.ts`：角色枚举、受控占位符白名单（`{site_name}` / `{contact_channel}` / `{source_kinds}` / `{template_version}` / `{generated_at}`）、红线判定、渲染、括号编码、落点规划。**模板级占位符校验先于站点配置校验**，避免配置缺失掩盖模板问题 |
| 6 | 品牌资产持久层 | 新建 `backend/src/services/resource/brandAssetPersistenceService.ts`：版本**只增**、启用唯一、启停、受限站点配置读写（站点名 / 公开联系渠道 / 站点键），联系渠道不得含提取码或口令 |
| 7 | 免责声明落盘 | 新建 `backend/src/services/resource/disclaimerFileService.ts`：把渲染文本写入上传根目录 `resource-disclaimers/<候选 id>/disclaimer-<sha 前 32>.txt`，建 `files` 行（内容寻址复用），并作为 `resource_assets` 行（`role='DISCLAIMER'`）进入 BRANDED 清单；校验时从磁盘读回并比对 sha256 |
| 8 | BRANDED 成品校验 | 新建 `backend/src/services/resource/brandedValidationService.ts`（纯函数）与 `backend/src/services/resource/brandedValidationGate.ts`（闸门 + `assertBrandedValidationPassed`）：每个 INSERT/REPLACE 目标路径在 BRANDED 清单存在、SHA-256 一致、无路径穿越 / 重复冲突、括号编码文件名正确、广告与声明数量位置符合策略、声明文件可读且不含敏感凭据 |
| 9 | 校验闸门接入分发与发布 | `distributionPlanService`（分发计划创建前）与 `haloPublicationBindingService`（发布入口集合写入前）各接一道 BRANDED 校验闸门；未通过则阻断，错误码 `BRANDED_VALIDATION_FAILED`。闸门先只读 `kind` 判断是否 BRANDED（避免触碰校验列）；校验列不可用（42703，仅应用部分迁移的库）时**失败关闭** |
| 10 | 存储闸门接入植入 | `adInsertionPersistenceService`：规划前 `assertWriteAllowed('processing')`，产出前 `reserveStorage(ownerType:'processing')`（按 `max(outputBytes, perTaskReservationBytes - inputBytes)` 补足单任务额度），产出后 `commitReservation`，失败 `releaseReservation` |
| 11 | 快照冻结与失效 | 规划时把 `generated_at` 冻结进计划快照，确认时按同一时间戳重渲染，保证计划可复现；站点配置或品牌资产版本变化 → 409「植入快照已变化，请重新规划」（安全失败） |
| 12 | 品牌资产库 HTTP 入口 | 新建 `backend/src/routes/resourceBrandAssets.ts`（`requireAuth` + `Cache-Control: no-store` + `{ error, code }` 错误信封）：列表、站点配置读写、渲染预览、新建版本、启用 / 停用；`backend/src/index.ts` 挂载 `/api/resource-brand-assets` |
| 13 | 前端品牌资产库区块 | 新建 `frontend/src/services/resourceBrandAssetsApi.ts` 与 `frontend/src/components/pages/BrandAssetsPanel.tsx`，挂在 `ResourceCandidatesPage` 页面级；`ResourceAdProcessing` 增加植入类型下拉、免责声明品牌资产下拉、免责声明落点列表、成品校验状态展示；`ResourceProcessingDialog` 修正入参门槛（仅 ORIGINAL 拦截，使纯免责声明计划可达） |
| 14 | 高水位人工恢复出口 | 运营工作台补「恢复写入」入口：`resourceApi.resumeStorageWrites` → `POST /api/resource-operations/storage/resume {confirmed:true}`；`ResourceOperationsPage` 增加按钮 + 提示 + 结果展示，失败直接展示服务端返回文案（不臆造结论），三语补 `resourceAutomation.maintenance.storageErrors.*`（`STORAGE_STILL_HIGH` / `STORAGE_RESUME_NOT_CONFIRMED` / `STORAGE_VOLUME_NOT_FOUND`）。此前该恢复动作**只有后端 API、没有页面出口**，人工确认无法在界面完成 |

### 浏览器三类验收（实跑结论）

验收环境：后端 `127.0.0.1:51948`（生产构建 `dist/index.js`）+ vite dev `127.0.0.1:5178` + 隔离 PostgreSQL 16 `127.0.0.1:5434`；候选「浏览器验收正常场景-2026」`d9e2cffd…`；全部动作由浏览器发起，不手工改库。

| 场景 | 浏览器实际操作 | 后端事实 |
| --- | --- | --- |
| 正常 | 候选页渲染「品牌资产库」区块 | 资产库区块与候选列表同页可用 |
| 正常 | 新建 `site.disclaimer` v1（角色=免责声明 / zh-CN / 三行模板 / 勾选启用） | 「已创建版本 1」；版本列表显示「版本 1 已启用」 |
| 正常 | 保存站点信息（站点名称 / 公开联系渠道 / 站点键） | 「已保存」；红字「尚未配置免责声明站点信息」消失 |
| 正常 | 预览渲染 | 正文含「本站（示例站点）仅收录公开可访问的资源…声明模板版本 1，生成时间 2026-12-18T03:51:39.096Z。」；sha256 `12e4ede52949a89a058b1e0fb3196259f955f504f96de5d8e5547b1f0528fb58`；字节数 222；占位符 5 个 |
| 正常 | 广告清洗：扫描预览 0 匹配 → 「确认全部保留并生成清洗版本」 | 已生成资产版本 2 / 已清洗 |
| 正常 | 目录植入：植入类型自动为「仅免责声明」（无广告素材集时 `AD_INSERT` / `MIXED` 隐藏）→ 品牌资产自动选中 `site.disclaimer` v1 → 预览 → 确认植入 | 已生成资产版本 3 / 已植入 / 2 个文件 · 264 B（`acceptance.txt` 36 B + `免责声明.txt` 228 B） |
| 正常 | 回到目录植入页 | 显示「成品校验通过」；`resource_asset_sets` v3 `validation_state=PASSED` |
| 异常 | 新建 `redline.disclaimer` v1，模板含「已获授权」→ 预览 | 页面显示「免责声明不得声称已获授权、正版或官方授权（请求 ID：f492cc98-…）（`DISCLAIMER_CLAIMS_AUTHORIZATION`）」——**红线命中明确失败，不静默渲染** |
| 异常 | 把验收卷置为高水位（`usage_ratio=0.9159`、`write_paused=true`、`paused_reason=HIGH_WATERMARK`）→ 目录植入预览 | `POST /api/resource-processing/ad-insertion` 返回 **409**；页面显示「磁盘处于高水位，已暂停新的清洗与植入写入。请先在运营工作台降回安全水位并人工确认恢复。」（`STORAGE_HIGH_WATERMARK`） |
| 异常 | 上述 409 在对话框里的呈现 | 发现并修复：原 409 被折叠成通用「文件、资产版本或审核状态可能已变化」，掩盖真实原因；三语补 `resourceReview.processing.errors.*`（`STORAGE_HIGH_WATERMARK` / `PLAN_KIND_MISMATCH` / `PLAN_KIND_INVALID` / `BRAND_ASSET_*` / `DISCLAIMER_*` / `BRANDED_VALIDATION_FAILED`） |
| 恢复 | 观测值回落（`usage_ratio=0.28112`）→ 运营工作台「恢复写入」 | 人工确认后 `write_paused=false`、`paused_reason=NULL`、`high_watermark=false`；审计表 `resource_audit_events` 落 `resume_storage_writes` / `entity_type=storage_volume` / `actor_type=operator`；页面提示「已恢复写入，当前磁盘使用率 28.1%。」 |
| 恢复 | 回到目录植入 → 预览植入计划 → 确认植入 | 预览成功（落点「免责声明 (2).txt 已改名」，重名按选定策略处理）；确认后「已生成资产版本 4。」/ 已植入 / 3 个文件 · 492 B；`resource_asset_sets` v4 `kind=BRANDED`、`validation_state=PASSED`，`validation_summary` 为 `insertItems=1 / disclaimerItems=1 / manifestFileCount=3`，`failureCodes` / `sha256Mismatches` / `unsafePaths` / `duplicatePaths` / `invalidParenNames` / `policyViolations` / `unreadableDisclaimers` 全空 |

### 回归结论

| 项 | 结果 | 轮次 |
| --- | --- | --- |
| 后端类型检查 | 0 错误 | M4 实施轮 |
| M1 / M2 / M3 / M4 单测 | 28/28 · 75/75 · 84/84 · **7/7** | M4 实施轮 |
| M1 / M2 / M3 / M3-storage-wiring / M4 数据库 | 36/36 · 67/67 · 72/72 · 17/17 · **5/5** | M4 实施轮 |
| 全量数据库回归 | **206/206** | M4 实施轮 |
| HTTP 集成 6 套 | publication 2/2 · operations 1/1 · resource-automation 4/4 · cloud-save 4/4 · resource-chain 1/1 · **M4 3/3** | M4 实施轮 |
| pan / cloud-save | 65/65 · 6/6 | M4 实施轮 |
| 后端生产构建 | 通过 | M4 实施轮 |
| schema 等价校验 | `schema.sql` / `snapshot.json` / `init.sql` 三项 MATCH（55 个迁移 / 117 表） | M4 实施轮 |
| 前端 TypeScript / lint / 生产构建 | 0 错误 / 0 error（1 条既有 warning 在 `HaloSyncSettings.tsx:60`，非本次改动）/ 通过 | M4 实施轮；恢复出口改动后于本轮复跑 tsc + lint 仍为 0 |
| 三语键位对齐 | `resourceChain` 各 250 键、`resourceAutomation` 各 418 键，missing=0 extra=0 empty=0 | M4 实施轮；恢复出口补 8 键后本轮复跑仍 PARITY OK |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 真实网盘账号与隔离 Halo 站点联调 | 需真实凭据；BRANDED 成品当前只到暂存上传，端到端验收到库级断言为止 |
| 媒体内容处理（视频内广告只接受人工标记片段） | 总方案 §M4-1 第三层，本轮只落地来源文本清洗、文件与目录清洗两层 |
| 三层治理的「目录清洗默认先预览」清单 `KEEP/REMOVE/QUARANTINE/REVIEW` | 既有 `adScanService` 已提供扫描预览，本轮未新增隔离区落点分类 |
| 浏览器端「单模块读取失败、其余模块照常可用」的降级形态 | 自动化用例覆盖；浏览器端实测的是整体失联形态 |
| 指标「全量聚合 + 支持下钻」专项改造 | 当前为每日固化快照 + 看板读数，属 M7 范围 |
| 存储保留期与阈值（§16.3 第 7 条） | 仍为占位默认值（本轮为制造异常临时改为 0.1 / 0.05，已复原为 0.85 / 0.75） |
| 重复聚类表（`resource_duplicate_clusters` 及其成员）写入 | 不在本轮范围，仍为半交付 |
| M2/M3 共 31 张表的逐表重判 | 矩阵 §0 的表级取证结论保持 2026-12-17 原值，逐表重判是下一轮工作项 |

---

## M5 AI 辅助内容理解开发进度（2026-12-18）

按总方案 §15.1 M5 与 §13（本地 Ollama AI 平台设计）推进：配置与主机白名单、脱敏输入构造、输出 Schema 校验、推理缓存与业务任务分表、权限入队与发送前二次校验、评测原型。本节交付口径为「迁移 + 服务 + 路由 + 前端 + 测试」；真实 Ollama、来源灰度与自动应用不在本轮范围。

### 本轮口径

- **默认关闭零请求**：`enabled=false` 是默认值；关闭时不入队、不领取任务、不发起任何 HTTP 请求（HTTP 层有专门用例断言）。
- **AI 没有写工具**：模型只产出建议；采纳由服务端在校验后写入 `draft` / `reviewing` 候选，且不覆盖人工锁定字段；模型不发布、不删除、不改分享/权限/资产版本。
- **推理缓存与业务任务分离**：缓存只存模型载荷，业务任务按目标独立保留建议、采纳与审计；缓存命中仍需通过当前目标权限检查。
- **服务层与执行层分离**：模型调用只在 `aiProviderService`；服务层只记账与流转状态；**绝不在数据库事务内调用模型**。

### 已落地的改动

| # | 改动 | 落地物 |
| --- | --- | --- |
| 1 | AI 三表（新表） | `backend/src/db/migrations/2026121613_m5_ai_assist.sql`：`resource_ai_inference_cache`（缓存键含 `model_digest` + 任务 + `prompt_version` / `schema_version` / `redaction_version` / `taxonomy_version` + `input_hash` + `reuse_scope` 八列 UNIQUE）、`resource_ai_jobs`（`UNIQUE(target_type,target_id,target_revision,task,cache_key)` 幂等键；状态 `queued/running/succeeded/failed/dead/cancelled/superseded`；租约 `lease_expires_at`；`input_snapshot` / `input_hash` / `model_digest` / `prompt_eval_count` / `eval_count`）、`resource_ai_suggestions`（`job_id` 外键 **ON DELETE RESTRICT**；`decision ∈ proposed/accepted/rejected/stale`；证据与标记分列） |
| 2 | 配置与默认值 | `aiConfigService`：配置存 `system_settings.resource_ai_config`，默认值逐项对齐 §13.2（`enabled=false`、`provider=ollama`、`baseUrl=http://host.docker.internal:11434`、`concurrency=1`、`timeoutMs=90000`、`maxInputChars=6000`、`dailyJobLimit=200`、`redactionVersion=ai-redact-v1`、`taxonomyVersion=image-taxonomy-v1` 等）；模型名只作配置，不写死 |
| 3 | 主机白名单 | `aiHostPolicy`：**HTTP 与 HTTPS 同校验**（用 https 不能放行任意公网域名）；禁止 URL 内嵌用户名密码、query、hash 与非根路径；IPv6 字面量归一化；额外允许列表同样受 URL 形态约束 |
| 4 | 脱敏输入构造 | `aiRedactionService`：严格按 §13.4 五步顺序（链接→`[链接已移除]`、提取码→`[提取码已移除]`、去 @提及与联系方式并整行丢弃推广行、按行截断并标记、`input_hash=sha256`）；`selectSafeRuleHints` 用**白名单 + 键名黑名单**双重过滤 `normalized_data`；`findForbiddenContent` 用于模型输出校验 |
| 5 | 输出 Schema 校验 | `aiSchemas` + `aiPrompts`：Zod `strict()` 拒绝未知字段；证据行号必须存在且引用与输入行匹配（证据不足整条拒绝）；生成文本含链接/提取码/@用户名/联系方式时**只拒绝该字段并记录原因**；年份必须在原文或证据中存在；分类须命中白名单；新标签短词、去重并受数量上限；图片标签须在词表内；可修复格式错误**最多 1 次修复重试** |
| 6 | Ollama 客户端 | `aiProviderService`：`GET /api/tags` 健康检查（可达性 + 模型清单 + 配置模型是否存在）；`POST /api/chat` 优先传 JSON Schema `format`，服务端不支持对象 format 时回退 `format:"json"` 并缓存能力；`stream:false`；`AbortSignal.timeout`；超时/连接失败/5xx/429 可重试，模型缺失/4xx 不可重试；**不暴露任何 tool/function 调用**；请求体只含白名单字段 |
| 7 | 缓存与任务 | `aiCacheService` + `aiJobService`：`FOR UPDATE SKIP LOCKED` + 租约领取（租约必须大于模型超时）；指数退避并封顶，达上限置 `dead`；不可重试错误直接 `dead` 不自动重试；目标修订号含复核版本与输入修订 |
| 8 | 发送条件二次校验 | `aiPolicyGate`：入队检查一次、**实际发送前再检查一次**；授权撤销/过期、来源暂停、目标冻结、预算不足 ⇒ 不发送并标记取消/`superseded`；来源级开关只是策略允许之上的额外开关，不能覆盖策略拒绝 |
| 9 | 建议与采纳 | `aiSuggestionService`：从模型输出拆成字段级建议（标题/简介/类型/分类/年份/标签/图片字段/标记），标记另存 `field='flags'` 行；**阶段一只允许对 `draft` / `reviewing` 候选采纳**；人工锁定字段不被覆盖；目标版本变化 ⇒ 建议标记 `stale` 且**不可采纳** |
| 10 | Worker 与熔断 | `aiManager`：`runOnce` 先读全局开关（关闭即 `AI_GLOBAL_DISABLED` 跳过，零请求）、再读暂停态、再看熔断状态，然后才领取任务；连续连接失败达阈值熔断并暂停领取；优雅停止会取消在飞请求；模型调用在事务外 |
| 11 | HTTP 入口 | `backend/src/routes/resourceAi.ts` 挂载 `/api/resource-ai`（11 个端点：`config` GET/PUT、`health`、`tasks`、`tasks/batch`、`jobs`、`jobs/:id`、`jobs/:id/accept`、`jobs/:id/reject`、`suggestions`、`pause`）；错误信封 `{ error, code }` |
| 12 | 父会话接线 | `backend/src/index.ts` 挂载 `/api/resource-ai` 并在启动链 `await aiManager.start()`、优雅停止 `aiManager.stop()`；`backend/package.json` 新增 `test:m5-unit` / `test:m5-db` / `test:m5-http` |
| 13 | 前端 AI 辅助区块 | 新建 `frontend/src/services/resourceAiApi.ts`（11 个方法的类型化客户端）、`frontend/src/components/pages/AiAssistPanel.tsx`（按候选列出建议、逐条/批量采纳与拒绝、过期与不可采纳原因可见）、`frontend/src/components/pages/AiSettingsPanel.tsx`（配置读写、连接检查、暂停恢复、批量回填**默认 dry-run**）；两者挂在 `ResourceCandidatesPage` 页面级 |
| 14 | 三语词条 | `frontend/src/locales/{zh-CN,en,ru}/resourceChain.ts` 新增 `resourceReview.ai.*` **177 键 × 3**，含 `errors.*` 映射 12 个后端错误码（`AI_DISABLED` / `AI_HOST_NOT_ALLOWED` / `AI_MODEL_NOT_FOUND` / `AI_SCHEMA_INVALID` / `AI_EVIDENCE_MISMATCH` / `AI_RATE_LIMITED` / `AI_CIRCUIT_OPEN` / `AI_NOT_PERMITTED` / `AI_TARGET_STALE` / `AI_BUDGET_EXCEEDED` / `AI_SUGGESTION_STALE` / `AI_NOT_ADOPTABLE`）；未知码直接显示后端 `error` 文案 |

### 回归结论（本轮实跑）

| 项 | 结果 |
| --- | --- |
| 后端类型检查 | 0 错误 |
| M5 单测（含假 Ollama Provider 与评测原型） | **41/41** |
| M5 数据库 | **7/7** |
| M5 HTTP | **7/7**（含「默认关闭时入队被拒绝且不发起外部请求」） |
| 前端 TypeScript / lint / 生产构建 | 0 错误 / 0 error（1 条既有 warning 在 `HaloSyncSettings.tsx:60`）/ 通过 |
| 三语键位对齐 | `resourceChain` 各 427 键、`resourceAutomation` 各 418 键，missing=0 extra=0 empty=0 |

### 本轮修复的缺陷

| 缺陷 | 现象 | 修复 |
| --- | --- | --- |
| 采纳没有真正写入候选字段 | 数据库用例断言采纳后候选字段仍为 `null` | 补齐采纳写入路径（值按字段类型落列、复核版本同事务递增） |
| 过期建议仍可被采纳 | 数据库用例断言 `stale` 建议采纳未被拒绝 | 采纳前复核目标当前修订与 `review_version`，过期即拒绝并返回稳定原因码 |
| 前后端 `flags` 形状不一致 | 后端 `flags` 列是 JSON **对象**，模型标记实际存在 `field='flags'` 的独立建议行（`value` 为数组）；前端按数组声明 | 前端放宽类型并加防御式读取器（数组走 `map`、对象走 `entries`、其余返回空），同时合并同 `jobId` 的 `flags` 兄弟行；**任何情况下不对非数组调用数组方法** |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 真实 Ollama 联调 | 本机 `127.0.0.1:11434` 未探测到服务；本轮以**进程内假 Ollama** 覆盖契约与评测原型 |
| 来源灰度与自动应用 | 总方案要求「M2/M3 稳定后按来源灰度」；本轮只到「建议 + 人工采纳」 |
| 评测门槛的实测结论 | 评测原型用假模型跑通指标与门槛判定，**不等于真实模型达到 §13.7 的门槛**；真实门槛须在真实模型 + 真实标注集上复跑 |
| 图片视觉打标 | `image_analyze` 的 Schema 与词表校验已就位，但图片管线本身属 M6，M5 未接 |
| 推理缓存保留期清理 | 表结构与保留期字段已就位；定时清理任务未实现 |

---

## M6 多来源与图片开发进度（2026-12-18）

按总方案 §15.1 M6 与 §5（多来源采集体系）、§9（图片资源全链路）推进：RSS/网站/Webhook 适配器、来源健康与限频配额、死信队列、图片三层模型（blob/usages/analyses）、安全预处理、pHash 去重、图集整理与受限公开预览。本节交付口径为「迁移 + 服务 + 路由 + 前端 + 测试 + 浏览器三类验收」。

### 本轮口径

- **新来源类型默认关闭**：`resource_collector_source_kinds.enabled` 默认 `false`；只有 `telegram` / `manual` 为 `true`。启用是逐类型灰度的 DB 级动作，**没有**管理 API（不在固定接口面内）。
- **没有适配器就明确失败**：`api` / `qq_group` / `tieba` / `netdisk_share` 注册为**显式失败桩**（`SOURCE_ADAPTER_NOT_IMPLEMENTED`），`webhook` 为推送专用（`SOURCE_ADAPTER_PUSH_ONLY`）。**绝不静默成功**。
- **服务层与执行层分离**：来源服务只记账与流转状态；**绝不在数据库事务内发起网络请求或调用模型**。
- **图片三层**：同一张物理图片只存一份 blob（sha256 UNIQUE），但每一处使用单独保存授权与审核状态——审核一处不推断另一处。
- **公开预览双闸门**：`/thumbnails` 必须「文件名正则白名单 **且** 库内 active + authorized + usage approved」，数据库异常一律失败关闭。

### 已落地的改动

| # | 改动 | 落地物 |
| --- | --- | --- |
| 1 | M6 迁移（7 张新表 + 2 张扩列） | `backend/src/db/migrations/2026121614_m6_multisource_images.sql`（322 行、48 个显式命名约束、无重名）：新表 `resource_collector_source_kinds`（kind PK + adapter_key + display_name + enabled 默认 false + requires_credentials）、`resource_collection_dead_letters`、`resource_webhook_receipts`、`resource_image_blobs`（sha256 UNIQUE）、`resource_image_usages`（含 asset_id → `resource_assets`、approved_analysis_id）、`resource_image_analyses`、`resource_image_public_previews`（public_token CHECK `^resource_[0-9a-f]{24}$`）；`resource_sources` 扩 15 列（限频/配额/health_state/consecutive_failures/circuit_open_until/next_run_at/ai_enabled 等）+ 8 个命名 CHECK + 2 索引；`resource_collection_tasks.source_kind` FK ON DELETE RESTRICT + 索引；`CREATE UNIQUE INDEX storage_accounts_type_name_idx` |
| 2 | 来源类型登记表与种子 | `resource_collector_source_kinds` 种子：telegram/manual=true，rss/website/webhook/api/qq_group/tieba/netdisk_share=false；存量 `resource_sources.kind` 回填为 disabled（**存量来源不因迁移自动获得执行能力**） |
| 3 | 适配器注册表（按 source_kind 索引） | `services/resource/adapters/`：`collectorTypes`（统一契约）、`collectorRegistry`、`adapterUtil`、`httpFetchGuard`（SSRF 安全抓取）、`htmlUtil`、`rssAdapter`、`websiteAdapter`、`webhookAdapter`、`manualAdapter`、`unavailableAdapter`（显式失败桩）、`index`。`task_kind` 保留为触发模式（manual/scheduled/backfill），与**来源类型**解耦 |
| 4 | 来源注册与健康服务 | `sourceRegistryService`（类型校验、启用校验、配置解密）、`sourceHealthService`（连续失败、熔断打开、限频命中、事件登记） |
| 5 | 采集编排 | `collectorRunService`（门禁顺序：类型受支持 → 类型已启用 → 来源已启用 → 熔断未打开 → 并发未超限 → 速率未超限 → 适配器存在；手动/回填恒有 `limit` 上限与 `dryRun`；写审计） |
| 6 | 死信队列 | `collectionDeadLetterService`；`routes/resourceCollection.ts` 增死信三端点（列表 / 重试 / 丢弃） |
| 7 | Webhook 推送入口 | `routes/resourceCollectorWebhooks.ts` 挂载 `/api/resource-webhooks`，**不走 `requireAuth`**（用 `express.raw` + HMAC 校验 + 重放保护），且**必须挂在 `express.json()` 之前** |
| 8 | 图片三层服务 | `imagePreprocessService`（魔数判真实格式、像素预算、EXIF 方向纠正、剥离 EXIF/GPS、受控派生图、pHash）、`imageAssetService`（blob 按 sha256 复用、usage 逐条独立、analyses 版本化）、`imageDedupService`（pHash 汉明距离聚类）、`galleryService`（IMAGE_GALLERY 资产集与清单）、`imagePublicPreviewService`（签发/撤销/公开门禁） |
| 9 | 图片 API | `routes/resourceImages.ts` 挂载 `/api/resource-images`（13 端点：blobs 列表/详情、usages 列表/详情/审核/封面/预览、previews 撤销、analyses 列表/采纳、galleries 创建/清单、duplicates） |
| 10 | 来源 API 重写 | `routes/resourceSources.ts` 改为前端契约 + code 信封（kinds / 列表 / 创建 / 详情 / 更新 / 测试连接 / 立即采集 / 暂停 / 恢复 / 健康 / 死信，11 端点） |
| 11 | 公开预览路由加固 | `backend/src/index.ts`：`/thumbnails` 中间件改为**文件名白名单 + 库内 active+authorized+usage approved 双重校验**，任何异常失败关闭（异常时回落到 `requireAuth`）；不再仅凭文件名放行 |
| 12 | 调度器按来源类型派发 | `collectionScheduler.ts`：按 `source_kind` 派发适配器 + 死信 + dry-run；**Telegram 路径不变**（`runCollectionTaskWithItems` 行为保持，调度器不抢 Telegram 租约） |
| 13 | 下架范围收敛 | `takedownClosureService.ts`：图片下架按 usage 范围撤销该 usage；image_blob 范围隔离 blob 并撤销其预览但**不动各 usage 的 review_state**；两者都**不扩张**到候选/绑定 |
| 14 | 前端 | 新建 `services/resourceSourcesApi.ts`、`services/resourceImagesApi.ts`、`components/pages/ResourceSourcesPage.tsx` + `.css`、`components/pages/ResourceImagesPage.tsx` + `.css`、`locales/{zh-CN,en,ru}/resourceSources.ts`（**135 键 × 3**）、`locales/{zh-CN,en,ru}/resourceImages.ts`（**160 键 × 3**）；修改 `services/appRoute.ts`、`components/layout/AppLayout.tsx`、`components/App.tsx`、`components/pages/ResourceChainPage.tsx`（三个 M6 场景步骤） |
| 15 | 父会话接线 | `backend/src/index.ts`：导入并挂载 `resourceImagesRouter` / `resourceCollectorWebhooksRouter`（**后者必须在 `express.json()` 之前**）；`backend/package.json` 新增 `test:m6-unit` / `test:m6-db` / `test:m6-http`；`frontend/src/locales/{zh-CN,en,ru}/index.ts` 合并 `resourceSources` / `resourceImages` 目录 |

### 回归结论（本轮实跑）

| 项 | 结果 |
| --- | --- |
| 后端类型检查 | 0 错误 |
| M6 单测 | **44/44** |
| M6 数据库 | **2/2** |
| M6 HTTP | **8/8** |
| 前端 TypeScript / lint | 0 错误 / 0 error（1 条既有 warning 在 `HaloSyncSettings.tsx:60`） |
| 三语键位对齐 | `resourceSources` 各 135 键、`resourceImages` 各 160 键，missing=0 extra=0 empty=0 |
| schema 等价校验 | 三项 MATCH（56 个迁移 / 127 表） |

### 浏览器三类验收（实跑结论）

| 类别 | 实跑结果 |
| --- | --- |
| 正常 | `/resource-sources` 页面渲染完整：来源类型登记表 9 类、来源列表含健康/积压/限频配额、新建来源表单、立即采集默认预演、暂停来源、死信队列显示「没有死信」 |
| 异常 | 新建 `kind=rss` 来源被拒：页面显示「来源类型 rss 尚未启用（请求 ID：fe96accd-…）SOURCE_KIND_DISABLED / 该来源类型尚未启用，不能执行采集。」——**错误码与后端 `error` 文案都显示出来，未被折叠成通用文案** |
| 恢复 | 在 DB 把 `resource_collector_source_kinds.enabled` 置 true 后**同一操作成功**：提示「已创建来源 RSS 灰度验收源」，来源出现在列表（类型 rss、已停用、动作含测试连接/立即采集/恢复/编辑，并提示「该来源类型尚未启用，不能执行采集。」） |

### 本轮修复的缺陷

| 缺陷 | 现象 | 修复 |
| --- | --- | --- |
| `index.ts` 重复导入与重复挂载 | M6 子代理遗留的重复 `resourceSourcesRouter` 导入与重复 `app.use('/api/resource-sources', ...)`，导致 `test:pan` / `test:distribution-db` 编译报 TS2300 Duplicate identifier | 父会话删除重复导入与重复挂载 |
| `storage_accounts (type,name)` 唯一索引撞车 | M6 迁移新建的 `storage_accounts_type_name_idx` 使两个既有 DB 测试 fixture 同名，`distributionPlanDbTest.ts` 与 `haloPublishOutboxDbTest.ts` 报唯一冲突 | 两个 fixture 改名；回归 206/206 通过 |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 图片三层的生产写入入口 | **已在本轮后续补齐**（见下方「M6 续：图片三层生产写入入口补齐」）：`registerImageBlob` / `registerImageUsage` 此前只有 `m6ImageDbTest.ts` 在调用、无生产写路径，按矩阵 §0 口径「只有 Service + 单测不算已交付」，`resource_image_blobs` / `resource_image_usages` / `resource_image_analyses` 三表在本节口径下曾判为**未交付**；现已补上图片入库服务 + 采集后触发 + HTTP 入口 + 视觉分析登记，三表改判**已交付** |
| 视觉识别任务接线 | `image_analyze` 的 Schema 与词表校验（M5）已就位，但 M5 未把视觉任务接入 M6 图片管线；真实模型离线/超时不影响图片入库与分发这条路径未跑通 |
| QQ 群 / 贴吧 / API / 网盘分享来源 | 按合规路径要求保持「授权导出 / 人工导入」，未接入真实爬取；注册为显式失败桩，调用时明确失败 |
| 真实网站与 RSS 站点联调 | 本轮用隔离环境 + 假适配器验证契约，未对真实站点发起持续抓取 |
| `resource_sources.kind` 未加 CHECK | 存量可能脏；改由来源类型登记表 + 运行时 `NO_ADAPTER` 兜底 |
| 重复聚类表 `resource_duplicate_clusters` | 图片层 pHash 聚类已在 `imageDedupService` 实现并可读，但生产写入入口（跨来源候选聚类）仍未做，属 M6/M1 交界 |

### M6 续：图片三层生产写入入口补齐（2026-12-18）

上一节把「图片三层的生产写入入口」判为硬缺口（只有 DB 测试在调 `registerImageBlob` / `registerImageUsage`）。本续节补齐该入口，三张图片表由**未交付**改判**已交付**。

| # | 改动 | 落地物 |
| --- | --- | --- |
| 1 | 图片入库服务 | `backend/src/services/resource/imageIngestService.ts`：受控字节 → `preprocessImage` → `registerImageBlob` → `registerImageUsage` → `resource_image_analyses` pending 登记；角色映射、幂等（同一 `source_id + media_ref` 不产生第二条使用关系）、单条失败隔离 |
| 2 | 前向修正迁移 | `2026121620_m6_image_usage_revision.sql`：`resource_image_usages` 增 `review_version integer NOT NULL DEFAULT 1` + 命名 CHECK + 触发器 `resource_image_usages_review_version_bump_trg`（仅当 `review_state` / `approved_analysis_id` / `authorization_scope` 实质变化时递增）；并给 `resource_image_usages` 增 `media_ref` 列 + `(source_id, media_ref)` 部分唯一索引。checksum `7de7c9c7a1bbc1bacdb13d4a7aacb5ac274bf5970d77a32eca06b4207f95c56a` |
| 3 | 生产触发点 | `collectionScheduler.ts`：`ingestRawBatch` 提交后（**事务外**）调用 `ingestCollectedImages()`，新增 `imagesIngested` / `imagesFailed` 统计 |
| 4 | HTTP 入口 | `POST /api/resource-images/ingest`（`routes/resourceImages.ts`，父会话无需再挂载 `index.ts`） |
| 5 | 字节来源安全边界 | 只接受 `files` 表登记文件 / 上传目录内相对路径 / 走 `httpFetchGuard` 的远端副本；任意本地绝对路径拒绝（`IMAGE_MEDIA_REF_NOT_ALLOWED`）；远端存储账号文件明确失败（`IMAGE_FILE_REMOTE_STORAGE_UNSUPPORTED`）；远端地址只以 `url:<sha256>` 落库，**不落原始地址** |
| 6 | M5 修订号缺陷修复 | `aiJobService.loadAiTargetRevision` 改为「表存在 + 列存在」双重守卫，读 `review_version` + `source_revision_id`，查不到返回 `null`（**不放宽成返回 1**），消除 M5 消费 `image_usage` 目标时的 `42703` |

**回归结论（本轮实跑）**：`imageIngestServiceTest.ts` 12/12、`m6ImageIngestDbTest.ts` 2/2（含「采集任务收件后自动写入图片三层」的生产触发点断言）、`m6ImageUsageRevisionDbTest.ts` 2/2、`resourceImagesHttpTest.ts` +1 例；M6 单测合计 **56/56**、M6 数据库 **6/6**、M6 HTTP **9/9**；后端类型检查 0 错误。

**浏览器三类验收（实跑结论，本轮在运行中的后端上完成）**：

| 类别 | 实跑结果 |
| --- | --- |
| 正常 | 登记一张 1×1 PNG 到 `files` 后调用 `POST /api/resource-images/ingest` 返回 `registered=1 / usagesCreated=1 / analysesCreated=1`，图片管理页渲染出该使用关系（来源 manual、授权范围 `purpose=CONTENT · territory=CN`、角色 UNKNOWN、审核态待审核、1 份物理内容 / 1 处使用）；点「通过」后提示「已更新审核状态：已通过」，库内 `review_state=approved`、`review_version` 由触发器从 1 递增到 2 |
| 异常 | 修复前图片页在有数据时**整页白屏**（React #31：把 `authorization_scope` 这个 jsonb **对象**直接当 React 子节点渲染）——此前空态验收未覆盖到；已修（前端类型放宽 + `scopeText()` 统一转文本） |
| 恢复 | 同一入库请求重复调用返回 `usagesReused=1 / usagesCreated=0 / analysesCreated=0`、`reused=true`，**幂等成立不重复建使用关系** |

---

## M7 规模化运营开发进度（2026-12-18）

按总方案 §15.1 M7 推进：多网盘/多账号、大文件流式与断点、视频处理、自动审批灰度、多来源历史批次、成本优化与持续评测。分 6 个子项（S1 灰度 / S2 多账号 / S3 成本 / S4 回放门槛 / S5 批次 / S6 视频配额与流式骨架），本节交付口径与 M4～M6 一致：**迁移 + 服务 + 路由 + 前端 + 测试 + 浏览器三类验收**。

### 本轮口径

- **每类动作单独灰度**：四档 `off → shadow → limited → full`；`limited` 按 targetId **确定性哈希**分桶（不用随机数/时间）；黑名单优先；**新来源不继承全局许可**（没有自己的灰度档时上限压到 shadow）。
- **灰度与回放门槛强绑定**：推进到 `limited` / `full` 前必须通过对应 AI 任务的回放评测；`inconclusive`（样本不足）等同「无证据」，**视为未通过**。
- **配额读不到就明确失败**：视频处理配额与账号配额读库失败一律抛稳定错误码，**绝不静默回落默认值**——没有证据不是好证据。
- **服务层与执行层分离**：服务层只记账与流转状态；**绝不在数据库事务内调用模型或发起外部网络**。
- **批次是汇总视图不是新状态机**：来源健康度仍在 `resource_sources.health_state`，采集任务状态仍在 `resource_collection_tasks`；批次失败不阻塞其它来源，也不阻塞后续新采集。
- **不冒充生产实现**：`baiduNative` / `quarkNative` 不满足 `PanProvider` 契约 → **拒绝注册**并记 `PROVIDER_NOT_IMPLEMENTED`，不静默跳过。

### 已落地的改动

| # | 改动 | 落地物 |
| --- | --- | --- |
| 1 | M7-S1 灰度骨架 | 迁移 `2026121616_m7_gray_release.sql`（新表 `resource_action_gray_releases` + 放宽 `resource_automation_gate_events.scope_key` 与 `mode` CHECK）；`grayReleaseService.ts`（四档 + 确定性分桶 + 黑名单优先 + 作用域继承链 global → site → source）；`shadowEvaluator.ts`（`siteKey` 改为普通 string，校验 `^[a-z0-9][a-z0-9_-]{0,63}$`，策略站点与请求站点不一致 → `OUT_OF_SCOPE`）；`automationGates.ts`（`mode` 扩为 `paused\|shadow\|limited\|full`，按 scope × action 判定）；路由 `GET/POST/DELETE /api/resource-automation/gray-releases` |
| 2 | M7-S2 多账号与多目标 | 迁移 `2026121618_m7_multi_account.sql`（`storage_accounts` 扩 10 列 quota/used/daily_quota/status/priority/max_concurrent_targets + 新表 `resource_account_quota_ledger`）；`distributionPlanService.ts` 目标数上限由硬编码 2 放开为 `MAX_DISTRIBUTION_TARGETS = 8`（env `DISTRIBUTION_MAX_TARGETS`，1–64，非法 → 500 `INVALID_DISTRIBUTION_CONFIG`；超限 → 400 `DISTRIBUTION_TARGET_LIMIT_EXCEEDED`）；`storageAccountQuotaService.ts` 账号挑选（type → status=active → priority → 容量剩余 → 当日流量剩余）、原子预留/释放、每日配额重置，错误码 `ACCOUNT_NOT_FOUND` / `ACCOUNT_DISABLED` / `ACCOUNT_DRAINING` / `ACCOUNT_QUOTA_EXHAUSTED` / `ACCOUNT_DAILY_QUOTA_EXHAUSTED` / `ACCOUNT_TARGET_LIMIT_EXCEEDED` / `NO_PROVIDER_ACCOUNT` / `INVALID_QUOTA_REQUEST`；`productionPanProviderRegistration.ts` **拒绝注册**不满足契约的 provider |
| 3 | M7-S3 成本台账与指标下钻 | 迁移 `2026121617_m7_cost_metrics.sql`（append-only 事实表 `resource_cost_entries` + `resource_scale_budgets`）；`costAccountingService.ts` 记账（金额服务端算 `quantity × unit_price`）、预算读写、预算闸门、台账分页、总览聚合；**`limit_amount = 0` 是显式止损**，不是「无上限」；period 窗口按 UTC 切分（daily = 当日 00:00Z 起，monthly = 当月 1 日 00:00Z 起）；`operationsMetricsService.ts` 下钻维度扩展（scopeType/scopeKey/sourceId/accountId/costKind）+ 新增 `cost_per_verified_resource`(cny) 与 `manual_minutes_per_verified_resource`(minutes)；快照 `scope_key` 不再恒为 `global`（历史 `global` 行保留并标 `legacyGlobal`）；路由 `routes/resourceCosts.ts` 4 端点 |
| 4 | M7-S4 回放门槛 | 迁移 `2026121619_m7_evaluation_replay.sql`（新表 `resource_evaluation_runs`）；`evaluationReplayService.ts`（幂等 `run_key`；门槛不达标 → `failed` + `EVALUATION_GATE_FAILED`；样本不足 → `inconclusive` + `EVALUATION_INCONCLUSIVE`，**绝不判 passed**；回放失败 → `failed` + `EVALUATION_RUN_FAILED`）；`upsertGrayRelease` 推进到 limited/full 前必须通过回放；`automationGates.resolveActionGate` 在 allow 前校验，未通过降级 `review` + `EVALUATION_REPLAY_REQUIRED` / `EVALUATION_REPLAY_FAILED`；路由 `GET/POST /resource-automation/evaluation-runs` 与 `GET /resource-automation/evaluation-runs/:id` |
| 5 | M7-S5 多来源历史批次 | 迁移 `2026121621_m7_scale_batches.sql`（新表 `resource_scale_batches`）；`scaleBatchService.ts`（批次键幂等、计数口径 success+failure+skipped=source_count、`state='running'` 当且仅当 `finished_at IS NULL`、失败摘要只按稳定原因码聚合且**不含凭据/分享链接/提取码**）；`collectorRunService.runScheduledScaleBatch`（**采集在事务外**，单来源失败只记原因码并继续下一个来源）；`routes/resourceCollection.ts` 增 `GET/POST /scale-batches` 与 `GET /scale-batches/:id`（写操作记审计） |
| 6 | M7-S6 视频配额 + FFmpeg 定位统一 + 大文件流式骨架 | 迁移 `2026121622_m7_video_quota.sql`（新表 `resource_video_processing_limits`，UNIQUE (scope_type, scope_key) + 全部命名 CHECK）；`videoBrandingLimits.ts`（作用域链 account → source → global；库内配额 > 环境变量 > 内置默认；读库失败 → `VIDEO_QUOTA_LOOKUP_FAILED`、行非法 → `VIDEO_QUOTA_INVALID_ROW`，**不静默回落**）；`videoBranding.ts` / `videoBrandingFiles.ts` 的硬编码（64 MiB / 120 秒 / 30 秒 / 151 秒）改为读生效配额（默认值与原值一致，不引入行为回归）；`utils/ffmpegPath.ts` 统一 FFmpeg/ffprobe 定位（`mediaControl.ts` / `thumbnail.ts` / `previewCache.ts` / `videoComposer.ts` 四处接入）；`largeFileTransferService.ts`（先算账再开工、按块流式切分+断点续传、拼回校验 sha256） |
| 7 | M7 前端 | 新建 `services/resourceScaleApi.ts`、`components/pages/ResourceScalePage.tsx` + `.css`（四区块：动作级灰度分档 / 成本预算 / 多来源历史批次 / 成本总览）、`locales/{zh-CN,en,ru}/resourceScale.ts`（**106 键 × 3**）；接线 `services/appRoute.ts`、`components/App.tsx`、`components/layout/AppLayout.tsx`（侧栏「规模化运营」入口 + `ShieldAlert` 图标）、`locales/{zh-CN,en,ru}/index.ts` |
| 8 | 父会话接线 | `backend/src/index.ts`：导入并挂载 `resourceCostsRouter`（`/api/resource-costs`）；启动链生产分支在 `resolveProductionDistributionAccounts(pool)` **之前**调用 `registerProductionPanProviders()`；`backend/package.json` 新增/扩充 `test:m7-unit` / `test:m7-db` / `test:m7-http` |

### 回归结论（本轮实跑）

| 项 | 结果 |
| --- | --- |
| 后端类型检查 | 0 错误 |
| M7 单测 | **71/71**（灰度 18 + 成本 8 + 账号配额 9 + 回放 7 + 批次 14 + 视频配额 8 + FFmpeg 定位 5 + 流式传输 10） |
| M7 数据库 | **34/34**（多账号 6 + 成本 6 + 回放 5 + 批次 8 + 视频配额 9） |
| M7 HTTP | 1/1（`resourceCostsHttpTest.ts`） |
| 全量数据库回归 | `test:distribution-db` **208/208**（含 `videoBrandingDbTest.ts` 走新的配额路径） |
| pan 回归 | `test:pan` **68/68**（含 `videoComposerTest.ts`） |
| M6 / M5 / M3 回归 | M6 单测 56/56 · M6 数据库 6/6 · M6 HTTP 9/9；M5 单测 43/43；M3 单测 84/84 · M3 数据库 72/72 |
| HTTP 集成 | `test:resource-automation-http` 5/5 · `test:operations-http` 1/1 · `test:m7-http` 1/1 |
| 前端 TypeScript / lint | 0 错误 / 0 error（1 条既有 warning 在 `HaloSyncSettings.tsx:60`） |
| 三语键位对齐 | `resourceScale` 各 106 键，missing=0 extra=0 empty=0 |
| 迁移台账 | 1621 `m7_scale_batches`（`cafff59f…fdd96d59`）、1622 `m7_video_quota`（`a81b4b89…7927bcae`）已应用并写台账 |
| schema 等价校验 | 三项 MATCH（`schema.sql` / `snapshot.json` / `init.sql` 重新生成后 `--check` 全 MATCH） |

### 浏览器三类验收（实跑结论）

环境：后端 51948（生产构建 `dist/index.js`）+ 前端 5178 + PG16 5434，迁移 1621/1622 已应用。

| 类别 | 实跑结果 |
| --- | --- |
| 正常 | `/resource-scale` 四区块全部渲染。灰度档保存成功：提示「灰度档已保存。」，`analyzeLocal` 卡片回显「只读观察 / global / M7 灰度验收 / 撤销」。预算保存成功：提示「预算已保存。」，预算表出现 `global / ai_inference / monthly / 120 / 0 / 生效中`。批次落库：提示「批次已触发：扫描 1 个来源，成功 0，失败 1，跳过 0。」，批次表出现 3 行（来源数 / 任务数 / 成功 / 失败 / 跳过 / 条目数 / 开始时间） |
| 异常 | 批次窗口结束早于开始 → 后端 400：页面显示「批次时间窗无效（请求 ID：64d5edae-3d9b-41ef-aec3-e6fc1a0fc84d）」+ 错误码 `INVALID_INPUT` + 本地映射「后端拒绝了这次请求的参数。」——**后端原文与错误码都显示出来，未被折叠成通用文案** |
| 恢复 | 修正窗口后**同一操作成功**：提示「批次已触发：扫描 1 个来源…」，批次表新增一行（17:12:31）。空批次也诚实失败并给稳定原因码（`failure_summary = {"BATCH_NO_SOURCE": 1}`、`{"INVALID_INPUT": 1}`），**不谎报成功** |

**M7 浏览器验收发现并修复的缺陷（2 处）**：

| 缺陷 | 现象 | 修复 |
| --- | --- | --- |
| M7 灰度档写接口**完全不可用** | 页面点「保存灰度档」返回 400「Idempotency-Key 必须是 UUID（请求 ID：…）」——`/api/resource-automation` 的写入口走幂等闸门，要求 `Idempotency-Key` 是 UUID，而前端 `resourceScaleApi` 从未发送该头 | 前端新增 `newIdempotencyKey()`（`crypto.randomUUID` + 非安全上下文的等价回落）与 `postIdempotent` / `removeIdempotent`，灰度档新建与撤销均带上 UUID 幂等键；**修复后同一操作成功** |
| 批次「预演」提示与真实批次不可区分 | 预演（dry-run）不写批次台账，但提示文案与真实批次完全一样，运营会以为批次已落库 | 提示分流：`batch.result`（已触发）/ `batch.dryRunResult`（预演完成，未写入批次台账） |

### 本轮未完成（不冒充已交付）

| 项 | 原因 |
| --- | --- |
| 成本记账无生产埋点 | `recordCostEntry` 目前只有 DB 测试在调用；转存 / 推理 / 转码三条真实链路**未接入**成本记账，因此 `resource_cost_entries` 在真实运行中为空，成本总览显示「没有记录时显示为空，不以 0 冒充」。按矩阵 §0 口径该表判为**半交付** |
| 灰度闸门未接生产动作链路 | `automationGates.resolveActionGate`（读 `resource_action_gray_releases` 的唯一闸门入口）**目前只在测试中被调用**；生产动作链路（`automationCases` → `lockShadowGates`）仍读既有 `resource_automation_gates` 表。因此「每类动作单独灰度」目前**只在写入与读取层成立，尚未在真实动作执行前生效** |
| 批次未接自动调度 | `runScheduledScaleBatch` 目前只由 `POST /api/resource-collection/scale-batches`（页面 / 接口人工触发）调用；`collectionScheduler` **不会自动跑批次**，历史批次需人工触发才会产生 |
| 账号配额服务未接分发链路 | `storageAccountQuotaService.reserveAccountQuota` / `releaseAccountQuota` 未接 `distributionScheduler` / `distributionWorker`，`resource_account_quota_ledger` 暂无生产写入，判为**半交付** |
| 视频处理配额无管理端写入口 | `resource_video_processing_limits` 只有读路径（库内配额 > 环境变量 > 默认），**没有写入入口**（管理 API 与页面都未做），当前只能靠直接改库设置，判为**半交付** |
| `storage_accounts.status` / `priority` 无管理端入口 | 账号挑选已按 status/priority 排序，但前端没有账号管理页可改这两个字段 |
| 网盘 Provider 生产实现 | `baiduNative` / `quarkNative` 不满足 `PanProvider` 契约（缺条目级流式上传/下载、sha256 校验、撤销分享、转存轮询），**拒绝注册**并记 `PROVIDER_NOT_IMPLEMENTED`；补齐真实适配层后只需在 `PROVIDER_CANDIDATES` 加 `factory` |
| 真实网盘账号与隔离 Halo 站点联调 | 仍需真实凭据与真实站点，本轮未做 |
| 真实 Ollama 实测结论 | M5 / M7-S4 均以**进程内假 Ollama** 覆盖契约与评测原型；§13.7 门槛的真实模型实测结论尚不存在（本机 `127.0.0.1:11434` 未探测到服务） |
| §13.7 门槛的防泄漏与分层抽样 | `resource_evaluation_runs` 的清理/保留策略未定义；防泄漏与分层抽样要求未实现 |
| 批次中 `manual` 类来源的采集 | `manual` 适配器的原始条目来自任务参数（浏览器端手工投喂），批次编排不带 `items`，因此 `manual` 来源在批次里**必然失败**（`INVALID_INPUT`「手动采集任务缺少原始条目」）。批次如实记录该失败且不阻塞其它来源；如需把手动投喂纳入批次，需另立入口 |
| 存储保留期与阈值（§16.3 第 7 条） | 仍为占位默认值 |
| 重复聚类表 `resource_duplicate_clusters` | 生产写入未做（沿用 M6 结论） |
| M2/M3 逐表重判 | 31 张表的「生产写入入口 + 读取入口 + 数据库集成测试」三条件重新取证仍未做（沿用 2026-12-17 结论） |

---

## 开发基线

- 开始时分支：`dev`，HEAD `3c1ec27`；远端未配置 `origin/dev`。基线提交：`d230d15`（已提交到本地，未推送）。
- 已有资源平台及自动运营设计的变更原先暂存于索引，包含 173 个文件。未改动原有暂存区；通过临时索引生成审阅树 `3e6d8700160e72310438df58d2cfe5c4b43446b0`，并据此建立本地基线提交。
- 基线检查：后端类型检查通过；后端离线测试 55/55 通过；隔离 PostgreSQL 数据库集成测试 58/58 通过；前端 TypeScript 和 ESLint 检查通过；Git 差异格式检查通过。
- A1 数据库工作使用独立临时 PostgreSQL 16 容器 `tgv-a1-pg-1215`，端口绑定 loopback；禁止连接或迁移任何现有应用数据库。

## 变更记录

| 日期 | 内容 |
| --- | --- |
| 2026-12-15 | 建立 A1 交付与验收进度台账；并行完成功能初版、连接 API 和采集事务；PG16 套件及前端构建检查通过，整体验收继续进行。 |
| 2026-12-15 | 修复管理 API 浏览器请求的 CORS 幂等请求头预检及响应头暴露；HTTP 级和完整隔离验收仍待完成。 |
| 2026-12-15 | 完成 HTTP 集成用例（1/1）及后端类型检查；修复管理页 UTC 时间往返偏移和评估依据字段显示；前端构建与 lint 通过，浏览器验收仍待完成。 |
| 2026-12-15 | 隔离 PG16 采集 OFF/ON 全表对照、Outbox 触发器，以及受限权限下的 preview/replay/case 副作用验证全部通过 3/3；业务表快照不变、Outbox 零访问。 |
| 2026-12-15 | 完成 preview/replay/case HTTP 覆盖并修复窄范围策略误拒与 replayBatchId UUID/text 比较缺陷；目标 HTTP 测试 1/1、后端类型检查通过。 |
| 2026-12-15 | 完成桌面与 390×844 窄屏空态/响应式浏览器验收；修复案例筛选与策略结果下拉的小屏布局并复测无横向溢出；隔离库无来源或样本，非空 UI 操作待样例数据；`schema:check-dist` 通过，`schema:check` 因缺少本机 `pg_dump` 未运行。 |
| 2026-12-16 | 完成 M1 资源核心模型首批交付：两个核心迁移与统一审计表、主档/发行版本/绑定/阶段指针结构、采集修订与解析服务、主档与去重服务；隔离 PostgreSQL 16 实跑验证，数据库回归 87/87、类型检查与生产构建通过；用容器内 `pg_dump` 重新生成 `schema.sql`/`snapshot.json`/`init.sql`，`schema:check` 阻塞解除。 |
| 2026-12-16 | 完成 M2 最小运营闭环底座交付：发布绑定协议与网盘执行所有权两个迁移、对应两个服务与四组测试；旧发布路径按协议版本隔离；隔离 PostgreSQL 16 实跑，数据库回归 103/103、M2 单测 48/48、M2 数据库用例 16/16、类型检查与生产构建通过；三份生成文件重新生成且 `schema:check` 等价校验三项 MATCH。 |
| 2026-12-16 | 完成 M2 续：Halo 插件侧发布协议（4 个接口 + 2 个扩展模型，Java 32/32）、TG Vault 侧协议客户端与新版发布 worker（单测 18/18、数据库 12/12）、分发执行接线与分享独立核验（单测 9/9、数据库 12/12）、工作台发布读模型与接口（9/9 + HTTP 1/1）与三语「分发与发布」区块；修复 6 处跨制品不一致（恢复凭据、受管字段通道、路由代次与尝试流水非空列、事务客户端误判、对账阻塞重新入队）；全量数据库回归 136/136，插件 Java 32/32，前后端构建与 lint 通过。 |
| 2026-12-16 | 完成 M3 自动维护与指标交付：存储治理（配额预留、高水位暂停、临时/成品清理、孤立文件扫描）、分享健康检查与重建、连载追更与缺集比对、分发周期对账、冻结与投诉下架闭环、生命周期只读统一视图（`GET /api/resource-lifecycle`）、业务指标看板共 5 段迁移（2026121606～2026121610）与 8 个服务；只读 API `/api/resource-operations` 14 个端点接入工作台「自动维护与指标」区块与三语文案；M3 单测 61/61、数据库 47/47、全量数据库回归 183/183、HTTP 集成 4 套全绿、类型检查与前后端构建通过；修复 8 处跨制品缺陷（隔离库版本前缀、生命周期入口数据源、修复类事件缺项、`RETURNING` 表别名、UUID 正则、快照日期时区、成员数回填、版本钉死与表清单）；三份生成文件重新生成且等价校验三项 MATCH，空库引导 53 迁移 / 116 表。 |
| 2026-12-16 | 进入实施收敛阶段：暂停 M4～M7 横向扩展与新增非必要数据表；对 M1～M3 的 47 张表建立逐表实施矩阵（业务职责 / 事实来源 / 生产写入入口 / 读取入口 / Worker / 调度器 / API / 页面 / 测试 / 验收状态），判定只有 Service + 单测不算已交付——**47 张表中仅 3 张已交付、19 张半交付、25 张未交付，M3 的 22 张表无一张达标**（读模型齐备、写入口全缺）；修正 11 处缺陷（Halo 未知结果解除阻塞改为强制真实远端核验且按结论决定事件去向、紧急撤回优先领取且不受最低版本限制、发布入口回读增加来源集合完整性校验、网盘路由 draining/paused 三态闸门与生产切换入口、投诉影响范围按范围类型收敛不再扩张到整个主档、空动作工单不得判为已下架、事件恢复改为服务端按环节回读业务事实核验且状态守卫、健康台账为空不再全量误报 critical、人工分享纳入对账、绑定 state 推进为 active）；完成存储治理 / 断更提醒 / 指标 / 分享健康 / 下架动作五类重复职责审计并给出收敛方向；新增收敛硬约束测试 16 + 7 例；全量数据库回归 190/190、HTTP 集成 4 套全绿、M3 单测 77/77 与数据库 54/54、类型检查与前后端构建通过，schema 等价校验三项 MATCH、空库引导 53 迁移 / 116 表；已实施的迁移一律不删不改，后续结构调整走前向修正迁移。 |
| 2026-12-17 | 完成 M1 真实链路 8 步接管（采集任务与调度器 → 生产采集切 `ingestRawBatch` → ParseWorker 异步解析 → 候选晋升与 A1 影子评估回接 → 主档管理 API → asset→edition 归属与 `resource_asset_heads` 资产指针 → 交付选择写入 → 存量转基线 `backfill-m1.ts`）：新增 `collectionScheduler` / `parseWorker` / `masterReadService` / `deliverySelectionService` / `legacyBaselineService` / `chainReadModel` 与 `routes/resourceMasters.ts`、`resourceDelivery.ts`、`resourceCollection.ts`、`resourceChain.ts`，前向修正迁移 `2026121611_m1_chain_takeover.sql`；新增前端「资源主链路」工作台与三语文案；新增数据库集成用例 13 例、HTTP 集成用例 1 例；全量数据库回归 203/203，M1/M2/M3 单测 28/28 · 75/75 · 77/77，数据库 34/34 · 49/49 · 54/54，HTTP 集成 4 套 + 新增 1 套全绿，类型检查与前后端构建、lint 通过，schema 等价校验三项 MATCH，空库引导 54 迁移 / 116 表；浏览器正常 / 异常 / 恢复三类验收在本地隔离环境（后端 51948 / 前端 5178 / PG16 5434）全部实跑通过，并据此修复 2 处后端缺陷（解析器缺少数据库字段范围守卫导致越界年份触发 `22003` 打挂整条解析链路；退避耗尽转 `dead` 的任务无法人工重试，与契约 §5「修复原环境可人工重试当前任务」冲突）与 2 处前端表述缺陷（解析失败仍提示「仍在排队」、「写交付选择」按钮实际执行读取操作）；全量数据库回归 205/205、M1/M2/M3 数据库 36/36 · 49/49 · 54/54、M1/M2/M3 单测 28/28 · 75/75 · 77/77、HTTP 集成 5 套全绿、pan/cloud-save 65/65 · 6/6、类型检查与前后端构建通过、前端 lint 0 error、三语词条 163 键对齐、schema 等价校验三项 MATCH、空库引导 54 迁移 / 116 表。 |
| 2026-12-17 | 完成 M2 最小真实链路 5 步（矩阵 §6.2 第 9～13 项）：解除 `DISTRIBUTION_ACCEPTANCE_DEMO` 单一门控（新建 `services/pan/productionPanProvider.ts`，按可用账号解析 active/demo/disabled 三态，调度器恒启动、无账号时只回收租约不发起远端写入，`workerStatus` 增加 `distributionMode`）；下架工单创建入口 `createTakedownRequest` + 真实执行器 `services/resource/takedownExecutor.ts`（8 类动作，`DELETE_PAN_COPY` 明确失败 `PAN_COPY_DELETE_UNSUPPORTED`，`REVOKE_SHARE` 必须先建立库内 id → 提供方账号/分享标识映射）；外部操作租约续租与过期回收（`renewOperationLease` / `reclaimExpiredOperations` + `executionPipeline` 续租心跳，租约丢失强制 outcome `unknown`）；回读失败按「结果不可信」落对账阻塞（`openBlock`，落库失败置 `dead` 不回可领取队列）；键空间与步骤尝试读取出口（`publication-keys` / `publish-steps` / `publish-step-attempts`）。**本轮未新增迁移、未新增数据表**，全部目标表已在 M1～M3 落地。 |
| 2026-12-18 | 完成 M3 逐项启用 10 步（矩阵 §6.3 第 14～23 项）：存储采样器（`storageVolumeSampler`，`GET /api/storage/stats` 复用同一份采样结果）；存储治理写端点（`PUT /storage/config`、`cleanup-runs`、`orphan-scans`、`reservations`）；统一孤儿扫描（删除前 `hasReference` 判定，有引用即跳过并计入 `skippedCount`）；预留接入真实链路（分发与云存 worker 领取前 `assertWriteAllowed` + `reserveStorage`）；分享健康单一权威（`classifyShareCheckOutcome` + `recordShareHealthCheck`）；巡检调度器（`inspectionScheduler`，对账必须注入 checker）；追更事实链（`updateEditionProgress` 委托 `recordEpisodeUpdate`，集数结构两种形状兼容）；断更巡检 worker（`editionTrackingWorker` → `recordIncident(stage='EDITION_TRACKING')`）；异常中心统一接线（分享失效 / 高水位跃迁 / 下架失败三处 → `recordIncident`，生命周期冻结推导改读 `resource_freeze_records`）；指标固化与页面补齐（每日 `snapshotOperationsMetrics`，`scope_key='global'`，新增 `takedown_minutes_to_freeze`，前端补下架闭环 / 指标快照 / 操作收据三区块与三语 13 键）。 |
| 2026-12-18 | 完成 M2/M3 浏览器端正常 / 异常 / 恢复三类验收实跑（本地隔离环境：后端 51948 生产构建 + 前端 5178 + PG16 5434，全部动作由浏览器会话发起）：正常 10 项（运营工作台全模块加载、存储采样与控制面回读一致、存储治理四个写端点、预留幂等、孤儿扫描有引用即跳过、清理批次 dry-run、键空间三个读出口 200、分发模式 `mode=disabled` 不假装能分发、下架工单受理→核实→执行→闭环 `taken_down` 且闭环显示「已冻结 / 受理到冻结 0 分钟 / 受理到下架 0 分钟」、闭环读模型回读一致）；异常 4 项（缺 Halo 站点时 `HIDE_HALO_ARTICLE` 明确失败 `HALO_CLIENT_UNAVAILABLE` → 409 `TAKEDOWN_ACTIONS_INCOMPLETE` 且重复执行不重发、异常中心登记 `TAKEDOWN_ACTION_FAILED`、高水位暂停使预留被闸门拦 409 `STORAGE_HIGH_WATERMARK` 且页面显示「高水位暂停中」、后端失联时页面显示「暂时无法确认登录状态」而非 0 假象）；恢复 4 项（阈值复原 + `storage/resume` 关闸、事件「接手」→「确认恢复」经服务端回读核验通过后转「已恢复」、下架失败事件的「确认恢复」被核验器拒绝且事件仍为已接手（人工说明不代替真实核验）、后端重启后页面数据全回）。并据此修复 1 处后端记账缺口：工单受理不建 `resource_takedown_metrics` 行导致失败码丢失、执行器冻结记录不归属工单导致闭环看不到冻结状态、「受理→冻结时长」在未核实即执行路径不记账——改为受理即建行、`FREEZE` 动作成功后把冻结记录挂上工单号并按冻结真实发生时间记 `minutes_to_freeze`，新增数据库用例 M3-11。回归：类型检查 0 错误、M1/M2/M3 单测 28/28 · 75/75 · 84/84、M1/M2/M3 数据库 36/36 · 67/67 · 72/72、M3 存储治理接线 17/17、全量数据库回归 206/206、HTTP 集成 5 套全绿（publication 2/2 · operations 1/1 · resource-automation 4/4 · cloud-save 4/4 · resource-chain 1/1）、pan/cloud-save 65/65 · 6/6、后端生产构建通过；前端 build/lint、三语键位、schema 等价校验与空库引导本轮未改动相应路径、沿用 2026-12-17 实跑结论（不冒充本轮已验证）。矩阵 §6.2/§6.3 逐行补验收结论、§7 按实际重写、§0 表级数字保持 2026-12-17 原值并注明逐表重判是下一轮工作项。 |
| 2026-12-18 | 完成 M4 内容加工交付：新增迁移 `2026121612_m4_brand_assets.sql`（新表 `resource_brand_assets`；扩 `resource_ad_insertion_plans` 的 `plan_kind` 三态与品牌资产 / 模板版本 / 渲染哈希 / 校验列，扩 `resource_ad_insertion_items` 的 `insert_role` / `brand_asset_id` / `expected_sha256`，扩 `resource_asset_sets` 的 `validation_state` / `validation_summary` / `validated_at`，`resource_assets.role` 增 `DISCLAIMER`）；新建 `brandAssetService`（受控占位符白名单 + 红线 + 渲染 + 括号编码 + 落点规划）、`brandAssetPersistenceService`（版本只增 / 启用唯一 / 启停 / 受限站点配置）、`brandedValidationService` + `brandedValidationGate`（BRANDED 成品校验与分发、发布双闸门）、`disclaimerFileService`（声明文本真实落盘 + `files` 行 + `resource_assets` 行）、`routes/resourceBrandAssets.ts`（挂载 `/api/resource-brand-assets`）；植入链路接入存储闸门（`assertWriteAllowed` → `reserveStorage` → `commit/release`）与快照冻结（`generated_at` 冻结、配置 / 版本变化 → 409）；前端新增 `BrandAssetsPanel` 区块 + 植入类型 / 品牌资产下拉 / 落点列表 / 校验状态展示 + 三语词条；运营工作台补高水位「恢复写入」人工确认出口（此前只有后端 API、无页面出口）；M4 单测 7/7、数据库 5/5、HTTP 3/3，全量数据库回归 206/206、M1/M2/M3 单测 28/28 · 75/75 · 84/84、M1/M2/M3 数据库 36/36 · 67/67 · 72/72、M3 存储治理接线 17/17、HTTP 集成 6 套全绿、pan/cloud-save 65/65 · 6/6、类型检查与前后端构建通过、前端 lint 0 error、三语 `resourceChain` 250 键 / `resourceAutomation` 418 键对齐、schema 等价校验三项 MATCH（55 迁移 / 117 表）；浏览器正常 / 异常 / 恢复三类验收实跑通过（红线「已获授权」被拒 400 `DISCLAIMER_CLAIMS_AUTHORIZATION`；高水位 409 `STORAGE_HIGH_WATERMARK` 且对话框曾把 409 折叠成通用文案已修复；恢复路径「观测回落 → 工作台人工确认恢复 → 重新植入 → 资产版本 4 BRANDED/PASSED」）。媒体内容处理（视频内广告人工标记片段）、真实网盘与隔离 Halo 联调、指标下钻专项改造仍不在本轮范围。 |
| 2026-12-18 | 完成 M5 AI 辅助内容理解交付：新增迁移 `2026121613_m5_ai_assist.sql`（`resource_ai_inference_cache` 缓存键含 `model_digest` + 任务 + `prompt_version`/`schema_version`/`redaction_version`/`taxonomy_version` + `input_hash` + `reuse_scope` 八列 UNIQUE；`resource_ai_jobs` 按 `(target_type,target_id,target_revision,task,cache_key)` 幂等并带租约与退避；`resource_ai_suggestions` 的 `job_id` 外键 **ON DELETE RESTRICT**）；新建 12 个服务（配置与默认值、主机白名单、脱敏输入、输出 Schema、提示词、Ollama 客户端、缓存、任务、发送条件闸门、建议与采纳、Worker 与熔断、评测原型）；`backend/src/routes/resourceAi.ts` 挂载 `/api/resource-ai`（11 个端点），`index.ts` 启动/停止 `aiManager`；前端新增 `AiAssistPanel`（按候选采纳/拒绝建议、过期与不可采纳原因可见）与 `AiSettingsPanel`（配置、连接检查、暂停恢复、批量回填默认 dry-run）+ 三语 `resourceReview.ai.*` 177 键 × 3；M5 单测 41/41、数据库 7/7、HTTP 7/7（含「默认关闭时入队被拒绝且不发起外部请求」），后端类型检查 0 错误、前端 tsc/lint/build 通过、三语 `resourceChain` 427 键 / `resourceAutomation` 418 键 / `resourceSources` 135 键 / `resourceImages` 160 键全部对齐。修复 3 处缺陷：采纳未真正写入候选字段、过期建议仍可被采纳、前后端 `flags` 形状不一致（后端为对象、模型标记在 `field='flags'` 的独立建议行，前端改为防御式读取并合并兄弟行）。真实 Ollama、来源灰度与自动应用、推理缓存保留期清理不在本轮范围。 |
| 2026-12-18 | 完成 M6 多来源与图片交付：新增迁移 `2026121614_m6_multisource_images.sql`（7 张新表 `resource_collector_source_kinds` / `resource_collection_dead_letters` / `resource_webhook_receipts` / `resource_image_blobs` / `resource_image_usages` / `resource_image_analyses` / `resource_image_public_previews`；`resource_sources` 扩 15 列限频/配额/健康/熔断列；`resource_collection_tasks.source_kind` FK ON DELETE RESTRICT；`storage_accounts(type,name)` 唯一索引）；新建 `services/resource/adapters/` 统一适配器契约与注册表（按 source_kind 索引，rss/website/webhook/manual 可用，api/qq_group/tieba/netdisk_share 注册为**显式失败桩** `SOURCE_ADAPTER_NOT_IMPLEMENTED`，webhook 推送专用 `SOURCE_ADAPTER_PUSH_ONLY`）、`sourceRegistryService` / `sourceHealthService` / `collectorRunService`（八道门禁 + 限次 + dry-run + 审计）/ `collectionDeadLetterService` / `webhookIngestService` / `imagePreprocessService` / `imageAssetService` / `imageDedupService` / `galleryService` / `imagePublicPreviewService`；`routes/resourceSources.ts` 重写为 11 端点前端契约、`routes/resourceImages.ts` 挂载 `/api/resource-images`（13 端点）、`routes/resourceCollectorWebhooks.ts` 挂载 `/api/resource-webhooks`（**不走 requireAuth，express.raw + HMAC，且必须挂在 express.json() 之前**）；`/thumbnails` 公开预览改为**文件名白名单 + 库内 active+authorized+usage approved 双闸门**，异常一律失败关闭；下架范围收敛为按 usage / 按 blob 两种口径且不扩张到候选绑定；前端新增「资源来源」与「图片管理」两页 + 三语 `resourceSources` 135 键 / `resourceImages` 160 键 × 3；M6 单测 44/44、数据库 2/2、HTTP 8/8，后端类型检查 0 错误、前端 tsc/lint 通过、三语键位全部对齐、schema 等价校验三项 MATCH（56 迁移 / 127 表）；浏览器三类验收实跑通过（正常：`/resource-sources` 全模块渲染含 9 类来源登记表与限频配额与死信空态；异常：新建 rss 来源被拒「来源类型 rss 尚未启用 SOURCE_KIND_DISABLED」且错误码与后端文案都透出；恢复：DB 启用该来源类型后同一操作成功「已创建来源 RSS 灰度验收源」）。修复 2 处缺陷：`index.ts` 重复导入与重复挂载 `resourceSourcesRouter`（TS2300 Duplicate identifier）、`storage_accounts(type,name)` 唯一索引撞车（两个 DB fixture 改名，回归 206/206 通过）。**本轮未完成**：图片三层的生产写入入口（`registerImageBlob` / `registerImageUsage` 此前只有单测在调用，按矩阵口径不能判为已交付，已派单补齐）、视觉识别任务接线、QQ 群/贴吧/API/网盘分享真实来源、真实网站与 RSS 站点联调、`resource_sources.kind` 未加 CHECK、跨来源候选重复聚类生产写入。 |
| 2026-12-18 | 补齐 M6 图片三层生产写入入口（关闭上条记录的硬缺口）：新增 `services/resource/imageIngestService.ts`（受控字节 → 预处理 → 登记 blob → 登记 usage → 视觉分析 pending 登记；幂等 + 单条失败隔离）与前向修正迁移 `2026121620_m6_image_usage_revision.sql`（`resource_image_usages` 增 `review_version` + 命名 CHECK + 递增触发器，并加 `media_ref` 与 `(source_id, media_ref)` 部分唯一索引）；生产触发点接在 `collectionScheduler.ts` 的 `ingestRawBatch` 提交后（**事务外**）；HTTP 入口 `POST /api/resource-images/ingest`；字节来源只接受 `files` 登记文件 / 上传目录内相对路径 / 走 `httpFetchGuard` 的远端副本（本地绝对路径拒 `IMAGE_MEDIA_REF_NOT_ALLOWED`，远端存储账号文件拒 `IMAGE_FILE_REMOTE_STORAGE_UNSUPPORTED`，远端地址只以 `url:<sha256>` 落库）。同时修复 M5 消费 `image_usage` 目标时的 `42703` 缺陷：`aiJobService.loadAiTargetRevision` 改为「表存在 + 列存在」双重守卫并读 `review_version` + `source_revision_id`，查不到返回 `null`（不放宽成返回 1）。回归：`imageIngestServiceTest` 12/12、`m6ImageIngestDbTest` 2/2（含「采集任务收件后自动写入图片三层」的生产触发点断言）、`m6ImageUsageRevisionDbTest` 2/2、`resourceImagesHttpTest` +1 例，M6 单测 56/56 · 数据库 6/6 · HTTP 9/9，M5 单测 43/43，类型检查 0 错误。浏览器三类验收在运行中的后端上实跑：正常（登记 PNG 后入库返回 `registered=1/usagesCreated=1/analysesCreated=1`，图片管理页渲染该使用关系，点「通过」后 `review_state=approved` 且 `review_version` 由触发器从 1 递增到 2）、异常（修复前图片页在有数据时整页白屏：React #31 把 `authorization_scope` 这个 jsonb **对象**直接当 React 子节点渲染——已改为前端统一 `scopeText()` 转文本）、恢复（同一入库请求重复调用 `usagesReused=1 / usagesCreated=0`、`reused=true`，幂等成立）。三张图片表判定由**未交付**改判**已交付**。 |
| 2026-12-18 | 完成 M7 规模化运营交付（6 个子项）：**S1 灰度骨架**（迁移 1616 新表 `resource_action_gray_releases`；四档 `off/shadow/limited/full`，`limited` 按 targetId 确定性哈希分桶，黑名单优先，新来源不继承全局许可；`shadowEvaluator` 的 `siteKey` 改为普通 string 并做 `^[a-z0-9][a-z0-9_-]{0,63}$` 校验、站点不一致 → `OUT_OF_SCOPE`）；**S2 多账号与多目标**（迁移 1618：`storage_accounts` 扩 10 列 + 新表 `resource_account_quota_ledger`；目标数上限由硬编码 2 放开为 8（env `DISTRIBUTION_MAX_TARGETS`，非法 → 500 `INVALID_DISTRIBUTION_CONFIG`，超限 → 400 `DISTRIBUTION_TARGET_LIMIT_EXCEEDED`）；`storageAccountQuotaService` 账号挑选 / 原子预留释放 / 每日配额重置，错误码 `ACCOUNT_*`；`baiduNative`/`quarkNative` 不满足 `PanProvider` 契约 → **拒绝注册**并记 `PROVIDER_NOT_IMPLEMENTED`，不再静默跳过）；**S3 成本台账与指标下钻**（迁移 1617 新表 `resource_cost_entries` + `resource_scale_budgets`；金额服务端算、**`limit_amount = 0` 是显式止损而非无上限**、period 按 UTC 切分、指标新增 `cost_per_verified_resource` 与 `manual_minutes_per_verified_resource`、快照 `scope_key` 不再恒为 `global`；路由 `/api/resource-costs` 4 端点）；**S4 回放门槛**（迁移 1619 新表 `resource_evaluation_runs`；样本不足 → `inconclusive` 视为未通过、绝不判 passed；灰度推进到 limited/full 前必须通过回放，未通过降级 `review` + `EVALUATION_REPLAY_REQUIRED`/`EVALUATION_REPLAY_FAILED`）；**S5 多来源历史批次**（迁移 1621 新表 `resource_scale_batches`；批次是汇总视图不是新状态机，失败摘要只按稳定原因码聚合且不含凭据/分享链接/提取码，采集在事务外，单来源失败只记原因码并继续下一个来源；`POST /api/resource-collection/scale-batches` 写操作记审计）；**S6 视频配额 + FFmpeg 定位统一 + 大文件流式骨架**（迁移 1622 新表 `resource_video_processing_limits`，UNIQUE (scope_type, scope_key) + 全部命名 CHECK；`videoBrandingLimits` 作用域链 account→source→global，库内 > 环境变量 > 默认（默认值与原硬编码一致），读库失败 → `VIDEO_QUOTA_LOOKUP_FAILED`、行非法 → `VIDEO_QUOTA_INVALID_ROW`，**不静默回落**；`videoBranding.ts`/`videoBrandingFiles.ts` 的 64 MiB / 120 秒 / 30 秒 / 151 秒改为读生效配额；`utils/ffmpegPath.ts` 统一 FFmpeg/ffprobe 定位并接入 `mediaControl`/`thumbnail`/`previewCache`/`videoComposer` 四处；`largeFileTransferService.ts` 提供「先算账再开工 + 按块流式切分与断点续传 + 拼回校验 sha256」骨架）。前端新增「规模化运营」页（四区块：动作级灰度分档 / 成本预算 / 多来源历史批次 / 成本总览）与三语 `resourceScale` 106 键 × 3；`index.ts` 挂载 `resourceCostsRouter` 并在启动链生产分支先调 `registerProductionPanProviders()`。回归：M7 单测 71/71 · 数据库 34/34 · HTTP 1/1，`test:distribution-db` 208/208、`test:pan` 68/68、M6 单测 56/56 · 数据库 6/6 · HTTP 9/9、M5 单测 43/43、M3 单测 84/84 · 数据库 72/72、HTTP 集成 5/5 · 1/1 · 1/1 全绿，后端类型检查 0 错误、前端 tsc/lint 0 error、三语键位对齐、迁移 1621/1622 已应用并写台账、schema 三份产物重新生成后等价校验三项 MATCH。浏览器三类验收实跑通过：正常（灰度档保存成功并回显、预算保存成功并出现表格行、批次落库 3 行）、异常（批次窗口非法 → 400「批次时间窗无效（请求 ID：…）」+ `INVALID_INPUT` + 本地映射，**后端原文与错误码都显示出来**）、恢复（修正窗口后同一操作成功并新增批次行；空批次诚实失败并给 `BATCH_NO_SOURCE`）。**本轮修复 2 处前端缺陷**：M7 灰度档写接口因从未发送 UUID 幂等键而**完全不可用**（400「Idempotency-Key 必须是 UUID」）——已补 `newIdempotencyKey()` 与 `postIdempotent`/`removeIdempotent`；批次「预演」提示与真实批次不可区分——已分流 `batch.result` / `batch.dryRunResult`。**本轮未完成（不冒充已交付）**：成本记账无生产埋点（`resource_cost_entries` 判半交付）、账号配额服务未接分发链路（`resource_account_quota_ledger` 判半交付）、视频处理配额无管理端写入口（`resource_video_processing_limits` 判半交付）、`storage_accounts.status`/`priority` 无管理端入口、网盘 Provider 生产实现、真实网盘与 Halo 联调、真实 Ollama 实测结论、§13.7 防泄漏与分层抽样、批次中 `manual` 类来源的采集入口、存储保留期阈值、M2/M3 逐表重判。 |
