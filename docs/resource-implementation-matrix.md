# M1～M7 实施矩阵（65 张新增表逐表接线状态）

> 建立日期：2026-12-16 ｜ 依据：`docs/automated-resource-operations-platform-plan.md`（总方案）§15 阶段计划
> 取证方式：全量静态检索（表名 / SQL 写入点 / import 归属 / 路由挂载 / 前端调用 / 测试引用），非运行时追踪。
> **2026-12-17 更新**：M1 真实链路 8 步接管已落地（§1 全部重判，§6.1 标记完成）。
> **2026-12-18 更新**：M2 最小真实链路 5 步（§6.2 第 9～13 项）与 M3 逐项启用 10 步（§6.3 第 14～23 项）全部落地并通过浏览器三类验收；§6.2 / §6.3 逐行补验收结论，§7 按实际重写。
> **2026-12-18 更新（M4）**：M4 内容加工落地，新增 1 张表并扩 4 张既有表，判定见 §8。§0 的 M1～M3 表级数字仍保持 2026-12-17 原值。
> **2026-12-18 更新（M5）**：M5 AI 辅助落地，新增 3 张表，判定见 §9。
> **2026-12-18 更新（M6）**：M6 多来源与图片落地，新增 7 张表并扩 2 张既有表，判定见 §10。
> **2026-12-18 更新（M6 续）**：图片三层生产写入入口补齐（`imageIngestService` + 采集后触发 + `POST /api/resource-images/ingest` + 迁移 1620 `review_version`），`resource_image_blobs` / `resource_image_usages` / `resource_image_analyses` 三表由**半交付/未交付**改判**已交付**，判定见 §10.1 与 §10.3。
> **2026-12-18 更新（M7）**：M7 规模化运营落地，新增 7 张表并扩 1 张既有表，判定见 §11。

## 0. 判定口径与总览

**口径（硬性）**：只有 Service 函数 + 单元测试 **不算**已交付。一张表要判为「已交付」，必须同时具备：

1. 生产写入入口（会被真实调用的函数或 worker，不是只有测试在调）；
2. 至少一个读取入口（API 或页面）；
3. 数据库集成测试覆盖。

| 判定 | 含义 |
| --- | --- |
| **已交付** | 有生产写入入口 + 有 API/页面 + 有数据库集成测试 |
| **半交付** | 有写入入口但缺 API/页面，或只有读没有真实写入触发 |
| **未交付** | 只有 Service + 单测，没有任何生产触发路径（事实上的死表） |

**表数量口径**：M1～M7 共新增 **65** 张表（M1 16 + M2 9 + M3 22 + M4 1 + M5 3 + M6 7 + M7 7）。`2026121507_resource_cloud_saves.sql` 与 `2026121508_cloud_shares_halo_sync.sql` 属 A1 阶段，不计入本矩阵。

### 总览（2026-12-18 更新后）

| 阶段 | 表数 | 已交付 | 半交付 | 未交付 |
| --- | --- | --- | --- | --- |
| M1 资源核心模型 | 16 | 13 | 3 | 0 |
| M2 发布与执行 | 9 | 2 | 3 | 4 |
| M3 自动维护与指标 | 22 | 0 | 9 | 13 |
| M4 内容加工（2026-12-18 追加） | 1 | 1 | 0 | 0 |
| M5 AI 辅助（2026-12-18 追加） | 3 | 3 | 0 | 0 |
| M6 多来源与图片（2026-12-18 追加，同日续） | 7 | 7 | 0 | 0 |
| M7 规模化运营（2026-12-18 追加） | 7 | 4 | 3 | 0 |
| **合计** | **65** | **30** | **18** | **17** |

**结论（更新）**：M1 的 16 张表里 **13 张已端到端可用**，仅重复聚类 2 张与统一审计 1 张仍为半交付；M1 链路 A～F 六个断点全部解除。M2 与 M3 未在本轮动，按用户要求继续保持受控。M6 的三张图片表在补齐生产写入入口后全部达标。M7 的 7 张表里 4 张已交付，3 张因「缺生产埋点 / 缺管理端写入口」判半交付（见 §11.4）。

> **2026-12-18 说明（不冒充已交付）**：M1～M3 的「逐表」重判仍未重新取证，因此这三段的已交付 / 半交付 / 未交付数量保持 2026-12-17 原值，不因接线落地而擅自改数。逐表重判需按「生产写入入口 + 读取入口 + 数据库集成测试」三条件重新取证，是下一轮的工作项。


**M1 断点根因与解除方式**：

1. **服务层与接线层分离** → 本轮把 `collectionScheduler` / `parseWorker` 接入 `index.ts` 启动链，四个新路由挂到 `/api` 下。
2. **入口缺失** → 新增 `POST /api/resource-collection/tasks`（手动采集）、`POST /api/resource-masters`（主档）、`POST /api/resource-masters/:id/bindings`（绑定）、`POST /api/resource-delivery/selections`（交付选择）。
3. **前置断点向下传染** → 资产导入与广告成品集现在写 `edition_id` 并 UPSERT `resource_asset_heads`，`executionPipeline.ts:720` 的 JOIN 恢复可达；`resource_delivery_selections` 有真实写入后，下游三个消费点不再必然 404。


---

## 1. M1 资源核心模型（16 张表）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `resource_source_cursors` | 每来源+采集流的水位游标 | `advanceCursor` `rawRevisionService.ts` ← `ingestRawBatch` ← `runCollectionTaskWithItems` ← Telegram 采集 / 手动采集 | `readCursor`（调度器、链路总览） | ✅ ParseWorker 间接 | ✅ collectionScheduler | `GET /api/resource-chain/overview` | 主链路工作台 | m1ChainDbTest / rawRevisionServiceDbTest | **已交付** |
| 2 | `resource_collection_tasks` | 一次采集执行（代次+租约+幂等键） | `createCollectionTask` ← `POST /api/resource-collection/tasks` + Telegram 采集建任务 | `listCollectionTasks` / `getCollectionTask` / `claimCollectionTask` | ✅ | ✅ `startCollectionScheduler` | `GET/POST /api/resource-collection/tasks`、`/tasks/:id/run`、`/tasks/:id/cancel`、`/tasks/recover-leases` | 主链路工作台（正常/异常/恢复） | m1ChainDbTest / resourceChainHttpTest | **已交付** |
| 3 | `resource_raw_snapshots` | 内容寻址的共享正文/结构 | `upsertSnapshot` ← `ingestRawBatch` ← 采集链路 | `loadParseInput`（ParseWorker） | ✅ ParseWorker 读 | ✅ | `GET /api/resource-chain/overview`（修订视图） | 主链路工作台 | m1ChainDbTest | **已交付** |
| 4 | `resource_raw_revisions` | 原始消息不可变变化序列 | `insertRevision` ← `ingestRawBatch`；`legacyBaselineService.ensureBaseline`（`origin='legacy_baseline'`） | 链路总览、ParseWorker | ✅ | ✅ | `GET /api/resource-chain/overview` | 主链路工作台 | m1ChainDbTest | **已交付** |
| 5 | `resource_raw_heads` | 每条消息的应用水位 | `lockRawHeads` / 修订推进 / `commitParseOutcome` 应用水位推进 / backfill 建基线 | 链路总览、ParseWorker 判序 | ✅ | ✅ | `GET /api/resource-chain/overview` | 主链路工作台 | m1ChainDbTest | **已交付** |
| 6 | `resource_parse_jobs` | 解析任务队列 | `enqueueParseJob` ← `ingestRawBatch` | `claimParseJobs`、链路总览、解析任务列表 | ✅ **ParseWorker**（`parseWorker.ts`） | ✅ | `GET /api/resource-collection/parse-jobs`、`POST /parse-jobs/:id/retry` | 异常与恢复场景（失败任务重试） | m1ChainDbTest / resourceChainHttpTest | **已交付** |
| 7 | `resource_candidate_parts` | 拆条↔候选映射历史 | `commitParseOutcome`（解析事务内写映射）+ backfill（`mapping_state='confirmed'`） | `GET /api/resource-masters/:id/candidates` | ✅ | ✅ | 同左 | 主链路工作台 | m1ChainDbTest | **已交付** |
| 8 | `resource_masters` | 作品主档稳定身份 | `createMasterWithDefaultEdition` ← `POST /api/resource-masters` + backfill 建基线主档 | 链路总览、`resourceLifecycleService.ts` | — | — | `GET/POST /api/resource-masters` | 主链路工作台（建主档） | m1ChainDbTest / resourceChainHttpTest | **已交付** |
| 9 | `resource_editions` | 主档内可独立展示/分发的一版 | 同上（主档同事务建 default 版） | `executionPipeline.ts:720` JOIN（**不再必然无行**）、交付就绪视图 | — | — | `GET /api/resource-masters/:id`、`GET /api/resource-delivery/editions/:editionId` | 主链路工作台 | m1ChainDbTest | **已交付** |
| 10 | `resource_master_bindings` | 候选归属发行版本 | `bindCandidateToEdition` ← `POST /api/resource-masters/:id/bindings` + backfill | 链路总览、`resourceLifecycleService.ts` | — | — | `POST /api/resource-masters/:id/bindings` | 主链路工作台（绑定发行版本） | m1ChainDbTest / resourceChainHttpTest | **已交付** |
| 11 | `resource_duplicate_clusters` | 重复线索聚类 | **生产零写**（本轮范围外） | `operationsMetricsService.ts:124` | ❌ | ❌ | `/overview` | 指标 | ❌ 无专项 | **半交付**（只读无写） |
| 12 | `resource_duplicate_cluster_members` | 聚类内成员 | **生产零写**（本轮范围外） | `resourceLifecycleService.ts:604` | ❌ | ❌ | 生命周期 | 生命周期 | ❌ 无专项 | **半交付** |
| 13 | `resource_asset_heads` | edition 级阶段指针 | `attachAssetSetToEdition`（`masterReadService.ts`）← `localAssetImport.ts` 导入、`adInsertionPersistenceService.ts` 成品集 | 交付就绪视图、链路总览 | — | — | `GET /api/resource-delivery/editions/:editionId` | 主链路工作台（资产指针） | m1ChainDbTest | **已交付** |
| 14 | `resource_delivery_selections` | 站点选定交付版本 | `upsertDeliverySelection` ← `POST /api/resource-delivery/selections` | `distributionExecutionService.ts:1420`、`:1827`、`executionPipeline.ts:729` | distributionWorker | distributionScheduler（**仍受 acceptance demo 门控**） | `GET/POST/DELETE /api/resource-delivery/selections` | 主链路工作台（写交付选择） | m1ChainDbTest / resourceChainHttpTest | **已交付** |
| 15 | `resource_publication_items` | 每次发布的完整入口集合 | `writeTargetSourceSet` `haloPublicationBindingService.ts` ← `submitPublishIntent` ← `POST /bindings/:id/intents` | `reconciliationService.ts:539`、`takedownClosureService.ts:1290` | haloBindingPublishWorker | haloSyncManager | intents + `/reconciliation` + `/takedown-closure` | 对账/下架区块 | m2PublicationDbTest 等 | **已交付**（上游断点导致端到端不可达） |
| 16 | `resource_audit_events` | 资源域统一审计 | haloPublicationBindingService `:867`、shareHealthService `:667`、storageGovernanceService `:911`、takedownClosureService `:655`、distributionExecutionService `:2446`、masterService `appendAudit` | **生产零读取** | ✅ | ✅ | ❌ 无查询端点 | ❌ | 多个 *DbTest | **半交付**（写完不可查） |

### M1 链路断点（本轮已解除）

| 链路 | 状态 | 接管点 |
| --- | --- | --- |
| A 真实采集 | 🟢 已接通 | `telegramResourceCollection.ts` 改为「建采集任务 → `runCollectionTaskWithItems` → `ingestRawBatch`」；手动采集走 `POST /api/resource-collection/tasks` + `/tasks/:id/run`。快照/修订/解析任务/游标在同一事务提交。 |
| B 异步解析 | 🟢 已接通 | `parseWorker.ts`（`claimParseJobs` → 计算片段 → `commitParseOutcome`），`index.ts` 常驻启动；崩溃由租约过期回收，失败按尝试次数退避重试（`failParseJob` / `retryParseJob`）。 |
| C 主档 | 🟢 已接通 | `routes/resourceMasters.ts` 提供创建主档/发行版本与绑定候选；`masterService.getMasterBundle` 供页面读取。 |
| D 资产指针 | 🟢 已接通 | `localAssetImport.ts` 导入后按候选活动绑定写 `edition_id` 并 UPSERT `resource_asset_heads`（ORIGINAL）；广告植入成品集写 BRANDED 指针。`executionPipeline.ts:720` 的 JOIN 现在有数据。 |
| E 交付选择 | 🟢 已接通 | `routes/resourceDelivery.ts` + `deliverySelectionService.ts` 写 `resource_delivery_selections`，校验资产集归属/就绪/清单摘要；下游三个消费点可达。 |
| F 存量迁移 | 🟢 已接通 | `legacyBaselineService.backfillLegacyBaseline` + `scripts/backfill-m1.ts`（`status|plan|run`）：存量候选 → 基线修订（`origin='legacy_baseline'`）+ 映射 + 基线主档与绑定；可重复执行不产生重复映射。 |

### M1 新旧双轨（本轮收敛后）

| 新模型 | 旧模型（仍在生产使用） | 接管结论 |
| --- | --- | --- |
| `resource_raw_snapshots` + `resource_raw_revisions` | `resource_raw_contents`（最新投影） | **已接管**：新采集只写新表；`resource_raw_contents` 降级为消息级投影，存量由 backfill 转基线 |
| `resource_parse_jobs` + `resource_candidate_parts` | `resource_source_revisions` + `candidates.ingest_fingerprint` 幂等 | **已接管**：实时采集只排 `resource_parse_jobs`；旧 `resource_source_revisions` 保留给 A1 影子评估与既有发布台账 |
| `resource_asset_heads`（edition 级指针） | `resource_asset_sets.is_current`（candidate 级指针） | **已接管**：candidate 级 `is_current` 保留为「该候选的当前资产集」，edition 级指针表达「该发行版本当前生效的一版」 |
| `resource_asset_sets.edition_id` | `resource_asset_sets.candidate_id` | **已打通**：两者并存，归属由 `resource_master_bindings` 决定 |
| `resource_masters` / `resource_editions` / `resource_master_bindings` | `resource_candidates.*` + `resource_publication_bindings.candidate_id` | **已打通**：候选经主档绑定进入发行版本；旧绑定路径暂未废弃（发布链路仍按候选） |
| `resource_delivery_selections` | `resource_distribution_plans.asset_set_id` | **已打通**：交付选择固定选版与清单摘要，分发计划仍按资产集，二者由选版校验保持一致 |
| `resource_duplicate_clusters` | `dedupService.ts`（**纯函数，零数据库访问**） | 聚类表仍为空（不在本轮范围） |


---

## 2. M2 发布与执行（9 张表）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `resource_publication_bindings` | 站点-主档-文章稳定绑定与水位 | `getOrCreateBinding` `:961`、`submitPublishIntent` `:1167`、`advanceAppliedRevision` `:1610` ← HTTP + worker | publicationConsoleService `:168`、lifecycle `:590`、takedown `:702` 等 | haloBindingPublishWorker | haloSyncManager（仅站点启用时） | `/api/resource-publication/bindings*` | 发布区块 | haloPublicationBindingServiceTest 等 | **已交付** |
| 2 | `resource_publication_keys` | 站点级键空间唯一所有权 | `mirrorPublicationKey` `:889` ← `getOrCreateBinding` | 仅函数内部 | — | — | 隐式 | ❌ | m2PublicationDbTest | **半交付**（无读取出口；`legacy_external_key` 生产从不被写） |
| 3 | `resource_halo_publish_steps` | 分步台账当前状态 | `recordStepAttempt` `:1510` ← worker | worker `:583`、console `:165` | ✅ | ✅ | `/bindings/:id` | pendingSteps 标签 | haloBindingPublishWorkerDbTest | **已交付** |
| 4 | `resource_halo_publish_step_attempts` | 步骤级尝试流水 | 同上 | **生产零读取** | ✅ | ✅ | ❌ | ❌ | 同上 | **半交付** |
| 5 | `resource_halo_reconciliation_blocks` | 未知写入的持久化阻塞 | `openReconciliationBlock` `:1841` ← worker `openBlock` | console `:249`/`:295`、metrics `:504`、worker `:144` | ✅ | ✅ | `/reconciliation-blocks` | 阻塞列表 | 多个 | **半交付**（无自动核对器，`next_check_at` 索引从未被用） |
| 6 | `resource_takedown_requests` | 投诉工单主表 | **生产零 INSERT**；6 个 UPDATE 函数只有测试调用 | console `:368`、lifecycle `:595`、metrics `:577` | ❌ | ❌ | GET `/takedown-requests` | ❌（前端 API 已定义但无组件调用） | 多个 | **未交付** |
| 7 | `resource_execution_routes` | 执行归属与代次 | `acquireRoute`/`lockRoute` 只在 managed 分支可达；`switchRoute` **无生产调用方** | `readRoute` ← distributionWorker `:203` | distributionWorker | distributionScheduler（**demo 门控**） | ❌ | ❌ | distributionExecutionDbTest | **未交付**（永远停在 legacy） |
| 8 | `resource_external_operations` | 共用外部操作台账 | `reserveOperation` `:1307`、`claimOperation` `:1610` 等，全部在 managed 分支 | console `:524`/`:570` | distributionWorker | 同上 | `/api/resource-publication/operations` | 操作列表 | 多个 | **未交付**（代码完备但生产不可达） |
| 9 | `resource_operation_attempts` | 逐次发送尝试流水 | `recordAttemptResult` `:1919`（同受 managed 门禁） | console `:590` | distributionWorker | 同上 | 间接 | ❌ | 同上 | **未交付** |

### M2 P0 缺陷（本轮已修部分见 §5）

| P0 | 缺陷 | 位置 |
| --- | --- | --- |
| Halo 未知结果解除阻塞 | 只凭自由文本 `resolution` + 任意 `evidenceRef` 即可解除，**无任何远端核验**；无核对者角色 | `haloPublicationBindingService.ts:1887`、`routes/resourcePublication.ts:275` |
| 解除后自动重发 | 未知事件 settle 为 `failed` 且 **backoff=0** → `available_at=now()` → 解除阻塞后立即被重新领取并再次下发远端命令 | `haloBindingPublishWorker.ts:455`、`:808`、`:238` |
| 紧急撤回领取 | 安全操作与常规发布同队列同优先级；同一绑定只允许一个在途事件，紧急撤回会被同绑定其它在途事件堵住 | `haloBindingPublishWorker.ts:168-178` |
| 发布入口回读校验 | `verifyRemoteOutcome` 算出了 `expected.sourceKeys`，却只用来判断 `downloadEnabled === false`，**从不比对 `view.sources` 是否包含全部期望入口** → 漏挂入口不会被发现 | `haloBindingPublishWorker.ts:297-352` |
| 网盘 draining/paused 路由 | `route_state` 枚举支持四态，但 `'draining'` 生产零读取、`'paused'` 无人读写；`switchRoute` 无生产调用方 → 路由永远停在 `legacy` | `distributionExecutionService.ts:38`/`:1089` |
| 空动作工单完成 | `completeTakedownRequest` 无「至少一个动作」守卫、无「必须先 plan」守卫、不要求当前状态 → 可从 `open` 直接跳到 `taken_down` 且零动作零回执 | `takedownClosureService.ts:1563` |

### M2 新旧双轨

| 维度 | 旧路径（protocol_version = 1） | 新路径（protocol_version ≥ 2） |
| --- | --- | --- |
| 生产者 | `syncApprovedResources` 自动入队（`index.ts:391`） | **只有 HTTP** `POST /bindings/:id/intents`；无任何自动/调度生产者 |
| 消费者 | `processOneHaloPublishEvent`（v1 谓词） | `claimHaloBindingPublishEvent`（v≥2 谓词） |
| 入口集合事实 | 旧路径**不写** `resource_publication_items` | 新路径写 |
| 隔离 | 共用同一张 `resource_halo_publish_outbox`，靠 `protocol_version` 列互斥领取 | 同左 |

---

## 3. M3 自动维护与指标（22 张表）

### 3.1 存储治理（7 张）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `resource_storage_config` | 每卷治理参数 | `updateStorageConfig` `:822`（**仅测试**） | `getStorageConfig` `:785` | ❌ | ❌ | 仅间接读 | ❌ | storageGovernanceDbTest | **未交付**（迁移无种子行，生产永远走默认值） |
| 2 | `resource_storage_volumes` | 容量观测 + 写入闸门 | `observeVolume` `:944`（仅测试）；`resumeVolume` `:1071` ← `/storage/resume` | `getStoragePressure` `:990`、metrics `:523` | ❌ | ❌ | `GET /storage` | 存储压力行 | 同上 | **半交付**（**无磁盘采样器**；resume 要求已有观测行否则必 404） |
| 3 | `resource_storage_reservations` | 任务写入前的空间占位 | `reserveStorage` `:1145` 等（仅测试） | `getStoragePressure` | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |
| 4 | `resource_storage_cleanup_runs` | 清理批次记录 | `planCleanup` `:1421`（仅测试） | `listCleanupRuns` `:1649` ← `/storage/cleanup-runs` | ❌ | ❌ | GET | ❌ 前端未接 | 同上 | **半交付** |
| 5 | `resource_storage_cleanup_items` | 单文件判定结果 | `planCleanup` `:1506`（仅测试） | 内部 | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |
| 6 | `resource_storage_orphan_scans` | 引用核对结果 | `planOrphanScan` `:1739`（仅测试） | `listOrphanScans` `:1846` ← `/storage/orphan-scans` | ❌ | ❌ | GET | ❌ 前端未接 | 同上 | **半交付** |
| 7 | `resource_storage_orphan_files` | 无引用文件清单 | `planOrphanScan` `:1773`（仅测试） | metrics `:560` | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |

### 3.2 分享健康与周期对账（4 张）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 8 | `resource_share_health_states` | 分享可用性台账 + 退避 + 隐藏/重建意图 | `recordShareHealthCheck` `:518`、`hideShareEntry` `:681`、`markRebuildRequired` `:757`（**全部仅测试**） | `listShareHealthStates` `:847` ← `/share-health`；lifecycle `:583`（权威）；metrics `:194` | ❌ | ❌ `listDueShareHealthChecks` `:826` 仅测试 | GET | 分享健康区块 | shareHealthDbTest | **半交付**（读侧全通，写侧零入口 → 生产恒空；lifecycle `:706` 静默回落旧推导） |
| 9 | `resource_share_health_checks` | 检查流水 + 退避节奏 | `recordShareHealthCheck` `:630`（仅测试） | metrics `:214` | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |
| 10 | `resource_reconciliation_runs` | 对账执行记录 | `runReconciliation` `:375`（仅测试） | 内部 | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |
| 11 | `resource_reconciliation_findings` | 漂移与补偿建议 | `runReconciliation` `:597`、`resolveReconciliationFinding` `:682`（仅测试） | `listReconciliationFindings` `:654` ← `/reconciliation`；metrics `:461` | ❌ | ❌ | GET | ❌ 前端未接 | 同上 | **半交付** |

### 3.3 连载追更（4 张）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 12 | `resource_edition_tracking_config` | 断更阈值三级配置 | `upsertTrackingConfig` `:997`（**无任何调用方**） | 仅内部 | ❌ | ❌ | ❌ | ❌ | editionTrackingDbTest | **未交付** |
| 13 | `resource_edition_episode_updates` | 集数/状态不可变事实 | `recordEpisodeUpdate` `:535`（无调用方） | **全库无 SELECT** | ❌ | ❌ | ❌ | ❌ | 同上 | **未交付** |
| 14 | `resource_edition_source_coverage` | 来源覆盖与缺集底座 | `upsertSourceCoverage` `:800`（无调用方） | `resourceLifecycleService.ts:572` | ❌ | ❌ | `GET /api/resource-lifecycle` | missingEpisodes 标签 | 同上 | **半交付**（有读有页面，写入端无触发） |
| 15 | `resource_stale_episode_alerts` | 断更提醒 | `evaluateStaleness` `:1051`（无调用方） | 仅内部 | ❌ | ❌ 无巡检 | ❌ | ❌ | 同上 | **未交付** |

### 3.4 冻结与下架闭环（3 张）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 16 | `resource_freeze_records` | 冻结事实 | `applyFreeze` `:886` ← `freezeScope` `:946` / `verifyTakedownRequest` `:982`（**均无调用方**） | `listTakedownClosure` `:1787`；metrics `:599` | ❌ | ❌ | GET `/takedown-closure` | 一个标签 | takedownClosureDbTest | **未交付** |
| 17 | `resource_takedown_actions` | 逐项处置台账 | `planTakedownExecution` `:1355`、`executeTakedownAction` `:1437`（均无调用方；**执行器需注入，仓库无生产实现**） | `listTakedownClosure` `:1791`；metrics `:588` | ❌ | ❌ | 同上 | ❌ | 同上 | **未交付** |
| 18 | `resource_takedown_metrics` | 受理→冻结/下架时长与失败码 | `verifyTakedownRequest` `:1027`、`completeTakedownRequest` `:1601`（无调用方） | metrics `:244` SUM | ❌ | ❌ | 间接 | 指标区块 | 同上 | **未交付**（分子恒 0/NULL） |

### 3.5 运维事件与指标（4 张）

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 19 | `resource_operation_incidents` | 按根因聚合的运维事件 | `recordIncident` `:261`（**无任何调用方**） | `listIncidents` `:421`、`getIncident` `:452` | ❌ | ❌ | GET `/incidents` | 事件区块 | operationsReadModelDbTest | **半交付**（HTTP 测试靠直接 INSERT 造数） |
| 20 | `resource_operation_incident_members` | 受影响对象清单 | `attachIncidentMembers` `:383`（只被 `recordIncident` 内部调用 → 递归为空） | `getIncident` `:464` | ❌ | ❌ | 间接 | 事件详情 | 同上 | **未交付** |
| 21 | `resource_operation_action_receipts` | 页面动作受理凭据 | `createActionReceipt` `:577`（无调用方） | `getActionReceipt` `:670` | ❌ | ❌ | GET `/actions` | ❌（前端未封装） | 同上 | **半交付** |
| 22 | `resource_operational_metric_snapshots` | 按天固化指标分母 | `snapshotOperationsMetrics` `:692`（无调用方） | `listMetricSnapshots` `:727` | ❌ | ❌ 无固化任务 | GET `/metric-snapshots` | ❌ | 同上 | **半交付** |

---

## 4. 重复职责审计（存储治理 / 断更提醒 / 指标 / 分享健康 / 下架动作）

用户要求：能复用现有事实和统一异常中心的，不要重复建设状态机。

### 4.1 存储治理 ↔ 既有存储事实：**重复，且口径不同**

| 项 | 既有事实 | 新建事实 | 风险 | 收敛方向 |
| --- | --- | --- | --- | --- |
| 容量 | `routes/storage.ts:168 GET /api/storage/stats` 每次请求实时算，不落库 | `resource_storage_volumes` 有表**无采样器** | 两套永不交叉；页面 `factDiskUsage` 恒为未知 | 新表只保留闸门状态（`write_paused`/`high_watermark`），容量数值由**同一个**采样器喂入 |
| 孤儿文件 | `services/orphanCleanup.ts:134` 真删文件，只比对 `files` 表 | `resource_storage_orphan_scans`/`orphan_files` 只出报告 | **引用口径不同**：旧的更宽松，会把新表判为「被引用」的文件真删掉 | 旧的删除前调用新口径 `hasReference`（`storageGovernanceService.ts:1697`），新表只做台账 |
| 文件元数据 | `resource_assets`（`file_id`/`relative_path`/`size_bytes`/`sha256`） | `resource_storage_cleanup_items` 抄了一份 `path_ref`/`size_bytes`/`sha256` | 同一份元数据两份拷贝，必然漂移 | 条目表只存**判定**（kind/decision/skip_reason），元数据一律引用 `resource_assets` |

### 4.2 分享健康 ↔ 既有分享事实：**重复，同一事实两份台账**

- 语义一一对应：`resource_share_links.state`（CHECKING/READY/BROKEN/EXPIRED/REVOKED）↔ `resource_share_health_states.state`（HEALTHY/DEGRADED/BROKEN/EXPIRED/REVOKED/UNKNOWN）。
- 写者不同且互不校正：旧的 `distributionHealth.checkDistributionShare:74` → `UPDATE resource_share_links`（**生产在跑**）；新的 `shareHealthService.recordShareHealthCheck:518` → 只写新表（**零生产调用者**）。
- 打架点：`resourceLifecycleService.ts:583` 以新表为权威、`:564` 以旧表推导，`:696-716` 合并时**新表非空即整体覆盖旧推导**。一旦新表开始写而旧链路不同步，页面与 worker 会各说各话。
- 第三、四份：`resource_cloud_shares.state`（创建流水线状态）、`resource_manual_shares.verified_at/expires_at`。
- 既有修复通道：`distributionHealth.queueShareRepair:103` 与 M3 的 `planShareRebuild:795` 重复且未接通。
- **收敛方向**：`resource_share_health_states` 作唯一可用性权威（它多出 `entry_hidden`/`rebuild_required`/`consecutive_failures`/`next_check_at`）；`distributionHealth` 改为「执行 provider 检查 → 结果统一写 `recordShareHealthCheck`」；`resource_share_links.state` 退化为链接本体。

### 4.3 周期对账 ↔ 既有对账：**两套并存，边界需单向化**

| | M2 `resource_halo_reconciliation_blocks` | M3 `resource_reconciliation_runs`/`_findings` |
| --- | --- | --- |
| 粒度 | 单事件 | 跨对象漂移体检 |
| 语义 | **写操作闸门** | **只读体检**（不改历史） |
| 解除 | 必须凭证据 | `state='accepted'` 可接受漂移 |
| 是否在跑 | ✅ 在跑 | ❌ 没跑 |

- 重叠：`PUBLICATION_MISMATCH`/`RESYNC_PUBLICATION` 指向同一类问题；`SHARE_INVALID`/`REBUILD_SHARE` 与 `queueShareRepair` 指向同一类问题。
- 越权风险：用 M3 findings 去解除 M2 blocks 会绕过「必须凭证据」的约束。
- **收敛方向**：保留两套，**单向边界**——M2 blocks 是发布写入闸门，M3 findings 是只读体检；M3 的 `resolveReconciliationFinding` 不得用于解除 M2 阻塞。

### 4.4 断更提醒 ↔ 统一异常中心：**确为两套并行状态机**

- 断更侧：`resource_stale_episode_alerts.state ∈ (open, acknowledged, resolved)` + `resource_editions.update_status='stale'`。
- 异常中心侧：`resource_operation_incidents.state ∈ (open, acknowledged, handling, verifying, recovered, closed)`。
- **无任何关联**：`evaluateStaleness`（`:1051`）全程未 import 也未调用 `recordIncident`；迁移注释写「生成运维事件提醒」，实现只写 alert 表 + 审计表——**注释承诺与代码不符**。
- 第三个写者：`editionService.ts:250 updateEditionProgress` / `:376 markEditionUpdateStatus` 写集数与状态却不追加 `resource_edition_episode_updates` 事实，追更事实链从根上就是断的。
- **收敛方向**：`resource_editions.update_status` + `resource_edition_episode_updates` 作唯一业务事实；`resource_stale_episode_alerts` 降级为异常中心的投影；`evaluateStaleness` 内部调 `recordIncident`。

### 4.5 下架动作 ↔ M2 下架工单：**M3 另起一套，M2 表反而无生产写入**

- 边界本身合理（工单=意图，M3=执行明细），但**状态被重复表达**：冻结同时写 `resource_takedown_requests.state='frozen'` 与 `resource_freeze_records.state='frozen'`。
- **最硬的冲突**：`resourceLifecycleService.ts:594-600` 推导「是否被下架」时**只读 M2 的 `resource_takedown_requests`**，完全不读 `resource_freeze_records`；而指标 `operationsMetricsService.ts:599` 却读 M3 的 `resource_freeze_records`。同一个「被冻结」事实，两个模块读两张不同的表。
- 更严重：`resource_takedown_requests` **生产无 INSERT**，M3 的核实/冻结链路实际没有输入行。
- **收敛方向**：冻结事实只保留 `resource_freeze_records`，工单 state 退化为流程标记；生命周期视图改读 `resource_freeze_records`；补工单创建入口。

### 4.6 指标三处来源：**一套算法 + 一张事实表 + 一份无触发副本**（不是三套算法）

1. `resource_takedown_metrics`：事实表（`minutes_to_freeze`/`minutes_to_takedown`/`failure_codes`）。
2. `resource_operational_metric_snapshots`：逐日副本（UNIQUE `(snapshot_date, metric_key, scope_key)`）。
3. `operationsMetricsService.getOperationsOverview`：实时计算——**它读的是 1**（`manual_minutes_per_valid_resource` 直接 SUM 第 1 张表）。

- 冲突点：① 快照的 `scope_key` 实际写入 `overview.siteKey`，而表注释写「默认 global」——同名字段两种语义。② 有 `minutes_to_freeze` 但**没有对应指标**，看板看不到「受理到冻结」时长。③ 快照无固化任务、页面无入口，是死存储；而实时计算每次全表重算，正是快照想消除的口径漂移来源——目的与手段都没接上。
- **收敛方向**：`getOperationsOverview` 作唯一算法源；`resource_takedown_metrics` 保留为事实表；快照表加每日固化任务 + 页面入口，并统一 `scope_key` 语义；补 `minutes_to_freeze` 指标。

### 4.7 统一异常中心：**不统一，五类异常全都没归进去**

| 异常类别 | 事实表与状态机 | 进事件中心 |
| --- | --- | --- |
| 分享健康失效 | `resource_share_health_states` | ❌ |
| 断更 | `resource_stale_episode_alerts` + `resource_editions.update_status` | ❌ |
| 下架失败 | `resource_takedown_actions.state='failed'/'unknown'` | ❌ |
| 存储高水位 | `resource_storage_volumes.write_paused` | ❌ |
| 对账差异 | `resource_reconciliation_findings.state='open'` | ❌ |

工作台契约 §4.1 承诺的「按根因合并为一个事件」在生产中**从不执行**：`fingerprint` 聚合、`recovery_cycle` 递增、`previous_incident_id` 关联全是空转代码。

---

## 5. 本轮已修复的缺陷（收敛阶段第一批）

| # | 缺陷 | 修复 | 文件 |
| --- | --- | --- | --- |
| 1 | Halo 未知结果可凭人工说明解除 | `resolveReconciliationBlock` 必须注入核验器；核验上下文由服务层从「阻塞行+Outbox 事件+绑定行」读出；核验器回读 Halo 绑定视图与命令视图；证据不足（远端不可读/仍在处理中）一律保留阻塞并返回 409 | `services/resource/reconciliationVerification.ts`（新）、`haloPublicationBindingService.ts`、`routes/resourcePublication.ts` |
| 2 | 解除阻塞后事件被立即重发远端 | 核验结论决定事件去向：远端已应用 → 事件按成功收口不再下发；远端确认未应用 → 允许重发但先退避 15 分钟 | `haloPublicationBindingService.ts` |
| 3 | 紧急撤回被低版本发布挡住 | 安全处置操作（UNPUBLISH/HIDE_SOURCE/DISABLE_DOWNLOAD）**优先领取且不受最低版本限制** | `haloBindingPublishWorker.ts` |
| 4 | 回读不校验入口完整性 | `verifyRemoteOutcome` 增加 `expected.sourceKeys ⊆ view.sources` 集合比对，缺失产出 `PUBLISHED_SOURCE_MISSING` | `haloBindingPublishWorker.ts` |
| 5 | 网盘路由四态在生产不可达 | 新增 `assertRouteAllowsWrite` 三态闸门（draining/paused/legacy 各自错误码），安全处置不受阻；新增 `POST /api/resource-distributions/execution-routes/:sourceType/:sourceId/:action/switch` 与 GET 查询端点，接上 `switchRoute` 生产入口 | `distributionExecutionService.ts`、`routes/resourceDistributions.ts` |
| 6 | 投诉范围一律爬到主档全量扩张 | 范围类型严格决定影响面：`master` 才是聚合范围；`edition` 只取该版本实际发布过的绑定（`resource_publication_items.edition_id`）；`publication` 只取该绑定；候选/来源/分享/资产集只取对应候选的绑定 | `takedownClosureService.ts` |
| 7 | 空动作工单可被判为已下架 | `completeTakedownRequest` 增加「动作集合非空」守卫，无任何处置动作时返回 409 `TAKEDOWN_ACTIONS_EMPTY` | `takedownClosureService.ts` |
| 8 | 事件恢复靠手填说明 | `markIncidentRecovered` 必须注入真实核验器；按事件环节回读领域表（分享健康台账 / 发布绑定水位与未决阻塞 / 下架动作 / 存储闸门 / 发行版本状态）；核验未通过保持未恢复；状态守卫限定 `open/acknowledged/handling/verifying`；客户端 `verified` 不再作为依据 | `services/resource/incidentRecoveryVerification.ts`（新）、`operationIncidentService.ts`、`routes/resourceOperations.ts` |
| 9 | 健康台账为空时对账把每条分享判为 critical 失效 | 「没有证据不是坏证据」：无健康记录时状态为未知，只按未知上报，不判为 `SHARE_MISSING` critical | `reconciliationService.ts` |
| 10 | 人工分享从不对账 | `loadLocalShares` 纳入 `resource_manual_shares` | `reconciliationService.ts` |
| 11 | 绑定 `state` 永不变 `active` | `advanceAppliedRevision` 在 `pending`/`failed` 时推进为 `active`；frozen/unpublished/hidden 原样保留 | `haloPublicationBindingService.ts` |

---

## 6. 收敛接管顺序（未完成项）

### 6.1 第一优先：M1 真实链路（用户第 3、8 条）—— ✅ 本轮已全部完成

| # | 改动 | 文件 / 函数 | 解除 |
| --- | --- | --- | --- |
| 1 | 采集任务创建 + 调度器 | 新建 `services/resource/collectionScheduler.ts`（`createCollectionTask` / `claimCollectionTask` / `completeCollectionTask` / `failCollectionTask` / `cancelCollectionTask` / `recoverExpiredCollectionTasks` / `startCollectionScheduler`）；`index.ts:387` 注册 | `resource_collection_tasks` 死表；链路 A 断点 1 |
| 2 | 生产采集切到新链路 | `telegramResourceCollection.ts` → `createCollectionTask` + `runCollectionTaskWithItems` → `ingestRawBatch`；新增 `telegramMessageKey` / `telegramStreamKey` | 链路 A 断点 2；7 张采集表 |
| 3 | ParseWorker | 新建 `services/resource/parseWorker.ts`：`claimParseJobs` → 计算片段 → `commitParseOutcome`；`index.ts:388` 启动；失败走 `failParseJob`，人工恢复走 `retryParseJob` | 链路 B；`resource_parse_jobs` |
| 4 | 候选晋升 | `rawRevisionService.promoteCandidate`：`mapping_state='created'` 且无候选时在候选提交事务内 INSERT `resource_candidates`；候选指纹变化时 `invalidateCandidateOutputs` | 链路 A 断点 3；`resource_candidate_parts` |
| 5 | 主档管理 API | 新建 `routes/resourceMasters.ts`（`GET/POST /api/resource-masters`、`GET /api/resource-masters/:id/candidates`、`POST /api/resource-masters/:id/bindings`）+ `masterReadService.ts` | 链路 C；`resource_masters`/`resource_editions`/`resource_master_bindings` |
| 6 | asset→edition 归属 + 资产指针 | `masterReadService.attachAssetSetToEdition` ← `localAssetImport.ts` 导入、`adInsertionPersistenceService.ts` 成品集 | 链路 D；`resource_asset_heads`；解除 `executionPipeline.ts:720` 的 404 |
| 7 | 交付选择写入 | 新建 `routes/resourceDelivery.ts` + `services/resource/deliverySelectionService.ts`（写 `resource_delivery_selections`，校验归属/就绪/清单摘要） | 链路 E；`resource_delivery_selections` |
| 8 | 存量 backfill | 新建 `services/resource/legacyBaselineService.ts` + `scripts/backfill-m1.ts`（`status|plan|run`）；浏览器端 `GET/POST /api/resource-collection/backfill` | 链路 F |

**浏览器验收支撑**：新建 `routes/resourceChain.ts`（`GET /api/resource-chain/overview` 一次返回采集任务/原始修订/解析任务/候选/资产指针/交付选择与计数器）+ 前端「资源主链路」工作台（`/resource-chain`，正常 / 异常 / 恢复三类场景）。

**浏览器实跑结论（2026-12-17）**：M1 三类场景全部实跑通过——正常场景 8 步（采集任务 `succeeded` → 原始修订 1 → 解析任务 `succeeded` → 候选 `reviewing→approved` → 主档 `1501a410-…` / 发行版本 `5c99eec5-…` / 绑定 `fedf313e-…` → 资产集 `40f8b8a4-…` `READY` → 交付选择版本 1、清单摘要 `sha256:35da2483…`、交付就绪无阻塞）；异常场景由后端真实返回 `400 INVALID_INPUT`、`404 ASSET_SET_NOT_FOUND` 与 `22003` 越界字段溢出；恢复场景完成解析任务重试（`failed→pending`）、`dead` 任务修复后重试（`dead→pending→succeeded`）、过期租约回收、重新选版（交付选择版本 2）与存量迁移预演/执行。验收过程暴露并修复 2 处后端缺陷（解析器缺少数据库字段范围守卫；`dead` 任务无法人工重试，与契约 §5 冲突）与 2 处前端表述缺陷。


### 6.2 第二优先：M2 最小真实链路

| # | 改动 | 文件 / 函数 | 验收结论（2026-12-18） |
| --- | --- | --- | --- |
| 9 | 解除 `DISTRIBUTION_ACCEPTANCE_DEMO` 单一门控 | `index.ts` 改为 `services/pan/productionPanProvider.ts` 的 `resolveProductionDistributionAccounts`（mode=active）与 `prepareAcceptanceAccounts`（mode=demo），`workerStatus` 增加 `distributionMode` | ✅ 已落地并实测：无网盘账号时 `GET /api/resource-distributions` 返回 `mode=disabled`、`workerEnabled=false`，页面显示「真实分发服务或目标账号尚未就绪 · 0 个账号」；调度器**恒启动**（只回收租约，不发起远端写入）。`active` 分支需真实 `storage_accounts` + 生产提供方注册，本轮无凭据，未实测 |
| 10 | 下架工单创建入口 + 真实执行器 | `routes/resourcePublication.ts` 新增 `POST /takedown-requests`；新建 `services/resource/takedownExecutor.ts` 实现 `TakedownExecutor`（Halo 隐藏/撤回接 `haloPublicationClient`，撤分享接 `panProvider.revokeShare`） | ✅ 已落地并实测：受理 → 核实（冻结并归属工单）→ 执行 → 闭环全链路在浏览器跑通，工单 `taken_down`；缺能力时**明确失败**：`HIDE_HALO_ARTICLE` → `HALO_CLIENT_UNAVAILABLE`，接口 409 `TAKEDOWN_ACTIONS_INCOMPLETE`，失败动作保留 failed 态且重复执行不重发 |
| 11 | 外部操作租约续租与过期回收 | `distributionExecutionService.ts` 新增 `renewOperationLease` / `reclaimExpiredOperations`；`distributionScheduler` 调用 | ✅ 已落地（`executionPipeline` 接入续租心跳，租约丢失即 outcome 强制 `unknown`）；本轮浏览器环境无真实远端写入，**未产生过期租约样本**，行为由自动化用例覆盖 |
| 12 | 回读失败按「结果不可信」落阻塞 | `haloBindingPublishWorker.ts:504-508` 改走 `openBlock` | ✅ 已落地；浏览器端**无法触发**（需真实 Halo 站点回读失败），行为由自动化用例覆盖 |
| 13 | 键空间与步骤尝试的读取出口 | `publicationConsoleService.ts` 新增 `listPublicationKeys` / 步骤尝试读取 + 对应端点 | ✅ 已落地并实测：浏览器内 `GET /publication-keys`、`/publish-steps`、`/publish-step-attempts` 均 200（当前库内无键空间数据） |

### 6.3 第三优先：逐项启用 M3

| # | 改动 | 文件 / 函数 | 验收结论（2026-12-18） |
| --- | --- | --- | --- |
| 14 | 存储采样器 | 新建 `services/resource/storageVolumeSampler.ts`；`GET /api/storage/stats` 复用同一份采样结果 | ✅ 已落地并实测：`/api/storage/stats` 返回 `observed=true`、`capacitySource=local_disk`、`usageRatio=0.2813`，控制面 `/api/resource-operations/storage` 回读同一读数（`dataStatus=fresh`） |
| 15 | 存储治理写端点 | `routes/resourceOperations.ts`：`PUT /storage/config`、`POST /storage/cleanup-runs`、`POST /storage/cleanup-runs/:id/execute`、`POST /storage/orphan-scans`、`POST /storage/reservations` | ✅ 已落地并实测：配置更新 200（版本 1→2）、清理批次 `PLANNED`、孤儿扫描出报告、预留返回 200；配置非法值被拒（`安全水位阈值必须低于高水位阈值`） |
| 16 | 统一孤儿扫描 | `services/orphanCleanup.ts:134` 删除前调用 `hasReference`，扫描结果落新表 | ✅ 已落地并实测：2 个文件入扫，有引用的 1 个被跳过、孤立 1 个进报告（`NO_REFERENCE`），`scanned=2 / orphaned=1` |
| 17 | 预留接入真实链路 | `distributionWorker.ts`、`cloudSaveWorker.ts` 领取前 `assertWriteAllowed` + `reserveStorage` | ✅ 已落地并实测：卷进入高水位后，`POST /storage/reservations` 被闸门拦下（409 `STORAGE_HIGH_WATERMARK`）；幂等键重复提交返回同一条预留 |
| 18 | 分享健康单一权威 | `distributionHealth.ts:74` 结果统一写 `recordShareHealthCheck`；`ownShareWorker.ts:126` 写完同步健康状态 | ✅ 已落地；浏览器端**无法触发**（需真实分享对象），行为由自动化用例覆盖 |
| 19 | 巡检调度器 | 新建定时任务调用 `listDueShareHealthChecks` 与 `runReconciliation`（**必须注入 checker**） | ✅ 已落地；本轮库内无到期分享，巡检空转（行为由自动化用例覆盖） |
| 20 | 追更事实链 | `editionService.ts:250` 改走 `recordEpisodeUpdate`；上游触发点接在采集入库成功后 | ✅ 已落地（集数结构两种形状兼容、幂等触发）；浏览器端无新增集样本，行为由自动化用例覆盖 |
| 21 | 断更巡检 worker | 新建 `services/resource/editionTrackingWorker.ts`，`evaluateStaleness` 时调 `recordIncident` | ✅ 已落地；浏览器端**无法触发**（需 `ongoing` 发行版本且追更追踪开启），行为由自动化用例覆盖 |
| 22 | 异常中心统一接线 | 分享失效/高水位暂停/下架失败三处失败路径调 `recordIncident`；生命周期视图冻结推导改读 `resource_freeze_records` | ✅ 落地并**部分实测**：高水位（`STORAGE_HIGH_WATERMARK`）与下架失败（`TAKEDOWN_ACTION_FAILED`）两条路径在浏览器实测出现于异常中心，成员分别为 `storage_volume` 与 `takedown_request`；分享失效路径需真实分享，未实测。生命周期冻结推导实测显示「修复/下架/归档」 |
| 23 | 指标固化 + 页面补齐 | `index.ts` 每日 `snapshotOperationsMetrics`；补 `minutes_to_freeze` 指标；前端补 `/takedown-closure`、`/metric-snapshots`、`/actions` 三个区块 | ✅ 已落地并实测：启动即固化当日 31 项快照（`scope_key='global'`），页面「指标快照」区块逐项列出；`takedown_minutes_to_freeze` 已由下架闭环回填（受理到冻结 0 分钟 · 受理到下架 0 分钟）；`scope_key` 固定为 `global`（指标口径是全站） |

### 6.4 第四优先：M4 内容加工

| # | 改动 | 文件 / 函数 | 验收结论（2026-12-18） |
| --- | --- | --- | --- |
| 24 | 品牌资产库（版本只增 + 启用唯一 + 受限站点配置） | 新增迁移 `2026121612_m4_brand_assets.sql` 建 `resource_brand_assets`；`brandAssetService` / `brandAssetPersistenceService`；`routes/resourceBrandAssets.ts` 挂载 `/api/resource-brand-assets`；前端 `BrandAssetsPanel` | ✅ 已落地并实测：新建 `site.disclaimer` v1 →「已创建版本 1」「版本 1 已启用」；站点信息保存后「尚未配置免责声明站点信息」消失；同 `asset_key` 的启用版本唯一由部分唯一索引保证 |
| 25 | 版本化免责声明模板（受控占位符 + 红线 + 渲染哈希） | `brandAssetService` 的占位符白名单 / 红线 / 渲染 / 括号编码 / 落点规划；`disclaimerFileService` 落盘 + `files` 行 + `resource_assets` 行 | ✅ 已落地并实测：预览渲染输出模板版本与生成时间 + sha256 + 字节数 + 5 个占位符；含「已获授权」的模板被明确拒绝（400 `DISCLAIMER_CLAIMS_AUTHORIZATION`），页面原样显示后端文案与请求 ID |
| 26 | 通用植入计划三态 + 存储闸门 + 快照冻结 | `resource_ad_insertion_plans.plan_kind`（`AD_INSERT`/`DISCLAIMER_INSERT`/`MIXED`）、`resource_ad_insertion_items.insert_role`；`adInsertionPersistenceService` 接 `assertWriteAllowed` / `reserveStorage` / `commitReservation` / `releaseReservation`；`generated_at` 冻结进计划快照 | ✅ 已落地并实测：无广告素材集时植入类型自动为「仅免责声明」且隐藏 `AD_INSERT`/`MIXED`；高水位下预览被 409 `STORAGE_HIGH_WATERMARK` 拦截且页面显示真实原因（修掉了原先把 409 折叠成通用文案的缺陷）；恢复后同一计划成功生成资产版本 4 |
| 27 | BRANDED 成品校验 + 分发 / 发布双闸门 | `brandedValidationService` / `brandedValidationGate`（`assertBrandedValidationPassed`）；`distributionPlanService` 与 `haloPublicationBindingService` 各接一道闸门 | ✅ 已落地并实测：资产版本 3 与 4 的 `validation_state=PASSED`，`validation_summary` 的 `failureCodes` / `sha256Mismatches` / `unsafePaths` / `duplicatePaths` / `invalidParenNames` / `policyViolations` / `unreadableDisclaimers` 全空；未通过校验的成品以 `BRANDED_VALIDATION_FAILED` 阻断分发与发布 |
| 28 | 高水位人工恢复的页面出口 | `resourceApi.resumeStorageWrites` → `POST /api/resource-operations/storage/resume {confirmed:true}`；`ResourceOperationsPage` 补按钮 + 提示 + 结果展示；`resourceAutomation.maintenance.storageErrors.*` 三语 | ✅ 已落地并实测：观测回落（`usage_ratio=0.28112`）→ 工作台「恢复写入」→ `write_paused=false`、审计落 `resume_storage_writes` / `actor_type=operator` → 重新植入成功。此前该人工确认动作**只有后端 API、没有页面出口** |

---

## 7. 本阶段尚未处理（按用户要求保留受控）

| 项 | 状态 | 原因 |
| --- | --- | --- |
| 真实网盘账号与隔离 Halo 站点联调 | 未做 | 需要真实凭据；本轮浏览器验收止于隔离库与模拟提供方 |
| 下架动作的真实执行（动作枚举实际 8 值：`FREEZE`、`HIDE_HALO_ARTICLE`、`WITHDRAW_HALO_SOURCE`、`DISABLE_DOWNLOAD`、`REVOKE_SHARE`、`DELETE_PAN_COPY`、`QUARANTINE_ASSET`、`CLEAR_PUBLIC_PREVIEW`） | 部分完成 | `FREEZE`、`QUARANTINE_ASSET`、`CLEAR_PUBLIC_PREVIEW` 可在库内闭环并已实测；`HIDE_HALO_ARTICLE`、`WITHDRAW_HALO_SOURCE`、`DISABLE_DOWNLOAD` 需真实 Halo 站点，`REVOKE_SHARE` 需生产 `PanProvider`，`DELETE_PAN_COPY` 提供方无此能力——四者当前在缺能力时**明确失败**（`HALO_CLIENT_UNAVAILABLE` / `PAN_PROVIDER_UNAVAILABLE` / `PAN_COPY_DELETE_UNSUPPORTED`），已在浏览器实测。文档旧称「六类」，以枚举 8 值为准 |
| 浏览器端正常/异常/恢复三类演示 | **M1 与 M2/M3 均已实跑通过** | M1 在「资源主链路」工作台完成；M2/M3 在「运营工作台」完成：正常 10 项、异常 4 项、恢复 4 项（详见台账 `docs/automation-development-progress.md`）。仍无法在浏览器触发的：分发自动写入（需隔离验收站 demo 模式）、分享健康巡检与分享失效事件、Halo 回读失败→对账阻塞、断更巡检实际触发（均需真实提供方或特定数据） |
| 分发自动写入（demo 模式） | 未实测 | `prepareAcceptanceAccounts` 只允许 `DATABASE_URL=postgres:5432/acceptance` 的独立本机验收站；本轮通用站实测 `mode=disabled`（无提供方能力不假装能分发） |
| 浏览器端「单模块读取失败、其余模块照常可用」的降级形态 | 未单独触发 | 自动化用例覆盖；本轮浏览器实测的是整体失联（页面显示「暂时无法确认登录状态」而非 0 假象） |
| 存储保留期与阈值（总方案 §16.3 第 7 条） | 仍为默认值 | 待运营确认；已集中导出为 `DEFAULT_STORAGE_CONFIG`。本轮为制造异常临时改为 `highWatermarkRatio=0.1 / safeWatermarkRatio=0.05`，并已复原为 0.85 / 0.75（配置版本 1→2） |
| 指标「全量聚合 + 支持下钻」专项改造 | 未做 | 当前指标为每日固化快照 + 看板读数，无逐维下钻 |
| 重复聚类表（`resource_duplicate_clusters` 及其成员）写入 | 未做 | 不在 M1/M2/M3 范围，仍为半交付 |
| 媒体内容处理（视频内广告只接受人工标记片段） | 未做 | 总方案 §M4-1 第三层；M4 本轮只落地来源文本清洗、文件与目录清洗两层 |
| BRANDED 成品的真实网盘上传与隔离 Halo 站点联调 | 未做 | 需真实凭据；本轮 BRANDED 只到暂存上传，验收止于库级断言 |
| 高水位人工恢复的页面出口 | **M4 已补** | M4 前只有后端 `POST /api/resource-operations/storage/resume`，前端无出口，人工确认无法在界面完成；M4 已在运营工作台补「恢复写入」按钮、三语错误码映射，并实测「观测回落 → 人工确认恢复 → 重新植入成功」 |

**受控原则（更新）**：真实自动写入不再由单一环境变量开关——分发按「可用账号」解析（`active` = 生产账号、`demo` = 隔离验收站模拟账号、`disabled` = 无可用账号），**没有提供方能力就不发起任何远端写入**，调度器仍然常驻以回收租约。M3 写入口已全部开放并受存储治理闸门（高水位、预留额度、治理开关）约束。

---

## 8. M4 内容加工（1 张新表 + 4 张扩列）

M4 的判定口径与 §0 相同（生产写入入口 + 读取入口 + 数据库集成测试）。M4 **不另建状态机**：植入计划复用 `resource_ad_insertion_plans` / `resource_ad_insertion_items`，成品校验结果落 `resource_asset_sets` 的新增校验列，品牌素材二进制复用既有 `files` 表。

### 8.1 新增表

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 48 | `resource_brand_assets` | 版本化品牌资产（广告图 / 广告视频 / 广告文案 / 免责声明 / 站点标识），同 `asset_key` 版本只增、启用版本唯一 | `brandAssetPersistenceService.createBrandAssetVersion` / `enableBrandAssetVersion` / `disableBrandAssetVersion`（经 `POST /api/resource-brand-assets`、`POST /api/resource-brand-assets/:id/enable|disable`） | `listBrandAssets` / `getBrandAsset`（`GET /api/resource-brand-assets`）、`getDisclaimerSiteConfig`（`GET /api/resource-brand-assets/disclaimer-config`） | ❌ 不需要（版本只增与启停是人工动作） | ❌ | GET / POST / PUT | ✅ `BrandAssetsPanel`（候选页页面级）+ 免责声明落点与校验态在 `ResourceAdProcessing` | `brandAssetDbTest` 5/5 · `brandAssetServiceTest` 7/7 · `resourceBrandAssetsHttpTest` 3/3 | **已交付** |

### 8.2 M4 扩列的既有表（不重判 §1～§3 的整体结论）

| 表名 | M4 扩列 | 生产写入入口 | 读取入口 | 验收 |
| --- | --- | --- | --- | --- |
| `resource_ad_insertion_plans` | `plan_kind`（`AD_INSERT` / `DISCLAIMER_INSERT` / `MIXED`）、`brand_asset_id` / `brand_asset_version` / `brand_asset_sha256`、`disclaimer_template_version`、`rendered_disclaimer_sha256`、`target_folder`、`output_set_id`、`validation_state` / `validation_detail` / `validated_at` / `staled_at`；`ad_asset_set_id` 由 NOT NULL 改可空 | `adInsertionPersistenceService` 规划与确认两条路径 | `POST /api/resource-processing/ad-insertion`（入参 `planKind` / `brandAssetId`） | 扩列随 M4 迁移落库并实测：库内计划 `plan_kind=DISCLAIMER_INSERT`、`state=APPROVED`、`validation_state=PASSED`；该表整体判定仍按 §2 原值 |
| `resource_ad_insertion_items` | `insert_role`（`AD` / `DISCLAIMER`）、`brand_asset_id`、`expected_sha256`；`source_asset_set_id` / `source_asset_id` 改可空 + `resource_ad_insertion_items_source_check` | 同上 | 同上 | 声明条目来源是品牌资产、没有源资产集，由新 CHECK 约束保证；AD 条目 `expected_sha256` 保持 NULL（避免既有在途计划因 token 变化整体失效） |
| `resource_asset_sets` | `validation_state` / `validation_summary` / `validated_at` + 索引 | `brandedValidationGate.assertBrandedValidationPassed` | `distributionPlanService` 与 `haloPublicationBindingService` 两处闸门 + 候选页「成品校验」展示 | 实测资产版本 3 / 4 均 `PASSED`，`validation_summary` 各失败数组全空 |
| `resource_assets` | `role` 的 CHECK 扩展为含 `'DISCLAIMER'` | `disclaimerFileService` 落声明行 | `manifestService`（`ManifestEntry.role` 增 `'DISCLAIMER'`） | 声明文件真实落盘并作为 `resource_assets` 行进入 BRANDED 清单，校验时从磁盘读回比对 sha256 |

### 8.3 M4 的表外产物（不计入表数量）

| 产物 | 说明 |
| --- | --- |
| `resource_disclaimer_config`（受限站点配置） | 存 `system_settings`，只含站点名称 / 公开联系渠道 / 站点键；不进 AI、不进日志 |
| 声明文件 | 落在上传根目录 `resource-disclaimers/<候选 id>/disclaimer-<sha 前 32>.txt`，建 `files` 行（内容寻址复用） |
| BRANDED 校验闸门 | 校验列不可用（42703，仅应用部分迁移的库）时**失败关闭**，不静默放行 |

---

## 9. M5 AI 辅助（3 张新表）

M5 的判定口径与 §0 相同。**AI 没有写工具**：模型只产出建议；采纳由服务端在校验后写入 `draft` / `reviewing` 候选，且不覆盖人工锁定字段。

### 9.1 新增表

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 49 | `resource_ai_inference_cache` | 推理缓存：只存模型载荷，缓存键含模型真实摘要与全部版本维度 | `aiCacheService.putAiCacheEntry`（`aiManager` 处理成功后） | `aiCacheService.getAiCacheEntry`（命中后仍需当前目标权限检查） | ✅ `aiManager` | ✅ `aiManager` 轮询 | 间接 | ❌ 无独立出口（属内部缓存） | `aiDbTest`、`aiProviderServiceTest` | **已交付** |
| 50 | `resource_ai_jobs` | 业务任务：每个目标、每个修订、每个任务、每个缓存键一条；含租约、尝试、退避、统计 | `aiJobService.enqueueAiJob`（`POST /api/resource-ai/tasks`、`/tasks/batch`）、`claimNextAiJob` / `markAiJob*` | `aiJobService.listAiJobs`（`GET /api/resource-ai/jobs`） | ✅ `aiManager` | ✅ `aiManager` 轮询 | GET / POST | ✅ `AiAssistPanel` | `aiDbTest`、`aiJobServiceTest`、`resourceAiHttpTest` | **已交付** |
| 51 | `resource_ai_suggestions` | 字段级建议 + 证据 + 标记 + 人工决策（`proposed/accepted/rejected/stale`） | `aiSuggestionService.createAiSuggestions`（任务完成后）、`acceptAiSuggestions` / `rejectAiSuggestions` | `aiSuggestionService.listAiSuggestions`（`GET /api/resource-ai/suggestions`、`/jobs/:id`） | ✅ `aiManager` | ✅ `aiManager` 轮询 | GET / POST | ✅ `AiAssistPanel`（采纳 / 拒绝 / 过期原因） | `aiDbTest`、`resourceAiHttpTest` | **已交付** |

### 9.2 M5 的表外产物（不计入表数量）

| 产物 | 说明 |
| --- | --- |
| `system_settings.resource_ai_config` | AI 配置（JSON）；默认 `enabled=false`，关闭时**零外部请求**（HTTP 层有专项用例断言） |
| `resource_ai_suggestions.job_id` 外键 | **ON DELETE RESTRICT**——任务、建议与审计长期保留，不得级联删除 |
| 评测原型 | 进程内**假 Ollama** 跑通回放与 §13.7 门槛判定；真实模型达标须另行复跑，本轮不冒充已达标 |

---

## 10. M6 多来源与图片（7 张新表 + 2 张扩列）

M6 的判定口径与 §0 相同。**M6 不另建状态机**：来源健康复用 `resource_sources` 的扩列与既有事件中心；采集任务复用 `resource_collection_tasks`；图片三层按总方案 §4.3.3 与 §9.3 的 blob / usages / analyses 分层。

### 10.1 新增表

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 52 | `resource_collector_source_kinds` | 来源类型登记表：类型是否启用、适配器键、是否需要凭据 | 迁移种子（telegram/manual=true，其余 false）+ **DB 级启用操作**（不在固定接口面内，无管理 API） | `sourceRegistryService.validateSourceKind` / `assertSourceEnabled`；`GET /api/resource-sources/kinds` | ✅ `collectorRunService` 读 | ✅ `collectionScheduler` 按 kind 派发 | GET | ✅ `ResourceSourcesPage`（来源类型登记表 9 类） | `m6MultiSourceDbTest`、`resourceSourcesHttpTest` | **已交付** |
| 53 | `resource_collection_dead_letters` | 单条采集失败进死信，不阻塞整批；可重试 / 丢弃 | `collectionDeadLetterService`（`collectorRunService` 捕获逐条失败后写） | `GET /api/resource-collection/dead-letters`、来源级 `GET /api/resource-sources/:id/dead-letters` | ✅ `collectorRunService` | ✅ `collectionScheduler` | GET / POST（retry / discard） | ✅ `ResourceSourcesPage`（死信队列） | `m6MultiSourceDbTest`、`resourceSourcesHttpTest` | **已交付** |
| 54 | `resource_webhook_receipts` | Webhook 推送回执与重放保护 | `webhookIngestService`（HMAC 校验通过后写） | Webhook 内部消费；对外不暴露敏感字段 | ✅ | ✅ | `POST /api/resource-webhooks/:sourceKey`（**不走 requireAuth**，express.raw + HMAC） | ❌ 无独立页面（推送专用入口） | `resourceWebhookHttpTest` | **已交付** |
| 55 | `resource_image_blobs` | 图片物理内容，按 sha256 唯一，跨来源只存一份 | `imageAssetService.registerImageBlob`，由 **`imageIngestService`** 调用（**M6 续已补生产写入入口**：`POST /api/resource-images/ingest` + `collectionScheduler` 采集后触发） | `GET /api/resource-images/blobs`、`/blobs/:blobId` | ✅ `collectionScheduler`（采集收件后 `ingestCollectedImages`） | ✅ `collectionScheduler` | GET | ✅ `ResourceImagesPage`（物理内容区块） | `m6ImageDbTest`、`m6ImageIngestDbTest`、`resourceImagesHttpTest` | **已交付**（M6 续补齐生产写入入口后改判） |
| 56 | `resource_image_usages` | 使用关系：来源/候选/发行版本/授权范围/角色/排序/审核状态，**逐条独立** | `imageAssetService.registerImageUsage`（同上游 `imageIngestService`）；`reviewImageUsage` / `adoptImageAnalysis` / `setCoverUsage`（经 API 有生产写入） | `GET /api/resource-images/usages`、`/usages/:usageId` | ✅ `collectionScheduler` | ✅ `collectionScheduler` | GET / POST（review / cover / preview） | ✅ `ResourceImagesPage`（使用关系 + 详情 + 批量审核） | `m6ImageDbTest`、`m6ImageIngestDbTest`、`m6ImageUsageRevisionDbTest`、`resourceImagesHttpTest` | **已交付**（M6 续补齐登记写入 + `review_version` 修订号列与递增触发器） |
| 57 | `resource_image_analyses` | 版本化视觉分析结果（模型/提示词/Schema/词表版本） | `imageIngestService` 登记 **pending** 分析行（含模型标识）；`imageAssetService.adoptImageAnalysis`（经 API 有生产写入） | `GET /api/resource-images/analyses`、usage 详情内 | ✅ `collectionScheduler`（pending 登记） | ✅ `collectionScheduler` | GET / POST（adopt） | ✅ `ResourceImagesPage`（识别结果 + 采纳） | `m6ImageDbTest`、`m6ImageIngestDbTest`、`resourceImagesHttpTest` | **已交付**（写入与读取入口齐备；**真实视觉模型任务仍未接线**，见 §10.3 缺口行） |
| 58 | `resource_image_public_previews` | 受限公开预览签发与撤销（按 usage 授权） | `imagePublicPreviewService.issuePublicPreview` / `revokePublicPreview`（**有生产写入**，经 API） | `GET /api/resource-images/usages/:usageId`（预览列表）；公开路由 `assertPreviewPublic` | ❌ | ❌ | POST / DELETE | ✅ `ResourceImagesPage`（预览签发与撤销） | `m6ImageDbTest`、`resourceImagesHttpTest`、`imagePublicPreviewServiceTest` | **已交付** |

### 10.2 M6 扩列的既有表（不重判 §1～§3 的整体结论）

| 表名 | M6 扩列 | 生产写入入口 | 读取入口 | 验收 |
| --- | --- | --- | --- | --- |
| `resource_sources` | 15 列：`max_concurrency`、`rate_limit_per_minute`、`max_batch_items`、`max_item_bytes`、`max_retries`、`backoff_seconds`、`ai_enabled`、`health_state`、`consecutive_failures`、`last_success_at`、`last_error_code`、`last_latency_ms`、`last_rate_limited_at`、`circuit_open_until`、`next_run_at` + 8 个命名 CHECK + 2 索引 | `sourceHealthService`（成功/失败/限频/熔断）、`collectorRunService`（运行后写 `last_run_at`）、`sourceRegistryService`（创建来源） | `GET /api/resource-sources`、`/:id/health`；`collectorRunService` 的并发与速率门禁 | 实测：来源列表回读健康状态/积压/限频配额；暂停来源置 `enabled=false` + `health_state='paused'`，恢复重新启用并清熔断 |
| `resource_collection_tasks` | `source_kind`（FK → `resource_collector_source_kinds` ON DELETE **RESTRICT**）+ 索引 | `collectorRunService.createCollectionTask` | `GET /api/resource-collection/tasks` | Telegram 路径不变（`runCollectionTaskWithItems` 行为保持），调度器按 `source_kind` 派发且不抢 Telegram 租约 |

### 10.3 M6 的表外产物与已知缺口（不计入表数量）

| 产物 / 缺口 | 说明 |
| --- | --- |
| 适配器注册表（按 **source_kind** 索引） | `services/resource/adapters/`；`task_kind` 保留为触发模式（manual/scheduled/backfill），与来源类型解耦 |
| 显式失败桩 | `api` / `qq_group` / `tieba` / `netdisk_share` 注册为失败桩（`SOURCE_ADAPTER_NOT_IMPLEMENTED`），`webhook` 为推送专用（`SOURCE_ADAPTER_PUSH_ONLY`）——**杜绝静默成功** |
| 公开预览双闸门 | `/thumbnails` 必须「文件名正则白名单 **且** 库内 active + authorized + usage approved」，数据库异常一律失败关闭 |
| 图片下架口径 | 按 usage 撤销该 usage；按 blob 隔离 blob 并撤销其预览但**不动各 usage 的 review_state**；两者都**不扩张**到候选/绑定 |
| **已关闭：图片三层生产写入入口** | **M6 续已补齐**：`services/resource/imageIngestService.ts`（受控字节 → 预处理 → 登记 blob → 登记 usage → 视觉分析 pending 登记；幂等 + 单条失败隔离）+ 生产触发点 `collectionScheduler.ts` 的 `ingestRawBatch` 提交后（**事务外**）+ HTTP 入口 `POST /api/resource-images/ingest` + 前向修正迁移 `2026121620_m6_image_usage_revision.sql`（`review_version` 列 + 递增触发器 + `media_ref` 唯一索引）。字节来源只接受 `files` 登记文件 / 上传目录内相对路径 / 走 `httpFetchGuard` 的远端副本 |
| 缺口：视觉任务接线 | M5 的 `image_analyze` Schema 与词表校验已就位，但未接 M6 图片管线；「模型离线/超时不影响图片入库与分发」这条路径未跑通（**表已交付，真实模型任务未接线**） |
| 缺口：真实来源联调 | QQ 群/贴吧/API/网盘分享保持「授权导出 / 人工导入」；未对真实网站与 RSS 站点发起持续抓取 |
| 缺口：`resource_sources.kind` 无 CHECK | 存量可能脏；改由来源类型登记表 + 运行时 `NO_ADAPTER` 兜底 |


## 11. M7 规模化运营（7 张新表 + 1 张扩列）

M7 的判定口径与 §0 相同。**M7 不另建状态机**：灰度档独立成表但判定仍复用 `automationGates`；成本台账是 append-only 事实表；批次是**汇总视图**（来源健康度仍在 `resource_sources.health_state`、采集任务状态仍在 `resource_collection_tasks`）；视频配额只提供上限，不接管既有视频处理状态机。

### 11.1 新增表

| # | 表名 | 业务职责 | 生产写入入口 | 读取入口 | Worker | 调度器 | API | 页面 | 测试 | 验收 |
|---|---|---|---|---|---|---|---|---|---|---|
| 59 | `resource_action_gray_releases` | 每类动作的灰度档（scope × action → 档位 / 放量比例 / 黑白名单 / 有效期） | `grayReleaseService.upsertGrayRelease` / `revokeGrayRelease`（经 API，页面可写） | `automationGates.resolveActionGate`、`shadowEvaluator`；`GET /api/resource-automation/gray-releases` | ❌ `resolveActionGate` **尚无生产动作路径调用**（见 §11.4 缺口） | ❌ | GET / POST / DELETE | ✅ `ResourceScalePage`（动作级灰度分档） | `grayReleaseServiceTest`、`automationGatesDbTest`、`m7EvaluationDbTest` | **已交付**（按 §0 三条件：生产写入 ✅ + 读取入口 ✅ + DB 集成测试 ✅；**但闸门尚未接入生产动作链路**，见 §11.4） |
| 60 | `resource_cost_entries` | append-only 成本事实（作用域 / 成本类别 / 数量 / 单价 / 金额 / 幂等键） | `costAccountingService.recordCostEntry` —— **目前只有 DB 测试在调用**，转存 / 推理 / 转码三条真实链路**未接入埋点** | `GET /api/resource-costs/entries`、`/overview` | ❌ | ❌ | GET | ✅ `ResourceScalePage`（成本总览） | `costAccountingServiceTest`、`m7CostDbTest` | **半交付**（有 API/页面/DB 测试，缺生产埋点 → 真实运行中该表为空，总览显示「没有记录」而不是冒充 0） |
| 61 | `resource_scale_budgets` | 按作用域 + 成本类别 + 周期的预算上限与止损状态 | `costAccountingService.setBudget`（经 API） | `costAccountingService.assertBudgetAvailable`（闸门）；`GET /api/resource-costs/budgets` | ❌ | ❌ | GET / PUT | ✅ `ResourceScalePage`（成本预算） | `costAccountingServiceTest`、`m7CostDbTest`、`resourceCostsHttpTest` | **已交付** |
| 62 | `resource_account_quota_ledger` | 网盘账号的容量 / 当日流量预留流水（原子预留与释放） | `storageAccountQuotaService.reserveAccountQuota` / `releaseAccountQuota` —— **目前只有 DB 测试在调用**，`distributionScheduler` / `distributionWorker` **未接入** | `storageAccountQuotaService` 挑选与判定 | ❌ | ❌ | ❌ 无管理端入口（账号 status/priority 也不可改） | ❌ | `storageAccountQuotaServiceTest`、`m7MultiAccountDbTest` | **半交付**（有 Service + DB 测试，缺生产写入触发） |
| 63 | `resource_evaluation_runs` | 模型 / 提示词变更的回放评测台账（门槛结论 + 阻断码） | `evaluationReplayService.runEvaluationReplay`（经 API）；`grayReleaseService.upsertGrayRelease` 推进前强制校验 | `assertReplayGatePassed` / `checkReplayGate`；`GET /api/resource-automation/evaluation-runs` | ❌ | ❌ | GET / POST | ✅ `ResourceScalePage`（灰度档推进前的回放校验提示） | `evaluationReplayServiceTest`、`m7EvaluationDbTest` | **已交付** |
| 64 | `resource_scale_batches` | 多来源历史批次台账（批次窗口 / 涉及来源与任务 / 聚合计数 / 失败原因码摘要） | `scaleBatchService.startScaleBatch` / `recordScaleBatchTask` / `recordScaleBatchSourceOutcome` / `finishScaleBatch`，由 **`collectorRunService.runScheduledScaleBatch`** 调用（经 `POST /api/resource-collection/scale-batches` 人工/页面触发） | `GET /api/resource-collection/scale-batches`、`/:id` | ❌ | ❌ **未接自动调度**（见 §11.4 缺口） | GET / POST | ✅ `ResourceScalePage`（多来源历史批次） | `scaleBatchServiceTest`、`m7ScaleBatchesDbTest` | **已交付** |
| 65 | `resource_video_processing_limits` | 视频处理上限（字节 / 正片 / 广告 / 成片时长 / 分块），按 account → source → global 分级 | **无写入入口**（读路径由 `videoBrandingLimits` 按生效窗口选第一条；管理 API 与页面均未做） | `videoBrandingLimits.resolveVideoBrandingLimits` → `videoBranding.ts` / `videoBrandingFiles.ts` | ✅ `videoBrandingWorker` 读 | ❌ | ❌ 无管理端入口 | ❌ | `videoBrandingLimitsTest`、`m7VideoQuotaDbTest`、`videoBrandingDbTest` | **半交付**（读路径已接入并影响真实行为，写入口缺失只能改库） |

### 11.2 M7 扩列的既有表（不重判 §1～§3 的整体结论）

| 表名 | M7 扩列 | 生产写入入口 | 读取入口 | 验收 |
| --- | --- | --- | --- | --- |
| `storage_accounts` | 10 列：`quota_bytes`、`used_bytes`、`daily_transfer_quota_bytes`、`daily_transfer_used_bytes`、`daily_quota_reset_at`、`max_concurrent_targets`、`status`、`priority` + 6 个命名 CHECK | `storageAccountQuotaService`（预留/释放）；账号创建与 `status`/`priority` **暂无管理端写入口** | `productionPanProvider`（按 status/is_active 过滤）、`distributionPlanService`（目标数与并发上限） | 实测：目标数上限由硬编码 2 放开为 8（env `DISTRIBUTION_MAX_TARGETS`，非法 → 500 `INVALID_DISTRIBUTION_CONFIG`，超限 → 400 `DISTRIBUTION_TARGET_LIMIT_EXCEEDED`）；单账号并发目标超限 → `ACCOUNT_TARGET_LIMIT_EXCEEDED`；**既有安全校验一条未削弱** |

### 11.3 M7 的表外产物（不计入表数量）

| 产物 | 说明 |
| --- | --- |
| 灰度四档与确定性分桶 | `off → shadow → limited → full`；`limited` 按 targetId **确定性哈希**分桶（不用随机数/时间）；黑名单优先；**新来源不继承全局许可**（无自己的灰度档时上限压到 shadow） |
| 灰度 ↔ 回放强绑定 | 推进到 `limited` / `full` 前必须通过对应 AI 任务的回放评测；`inconclusive`（样本不足）等同「无证据」，视为未通过；`automationGates.resolveActionGate` 在 allow 前校验，未通过降级 `review` + `EVALUATION_REPLAY_REQUIRED` / `EVALUATION_REPLAY_FAILED` |
| 账号配额服务 | `storageAccountQuotaService`（账号挑选：type → status=active → priority → 容量剩余 → 当日流量剩余；原子预留/释放；每日配额重置）；稳定错误码 `ACCOUNT_NOT_FOUND` / `ACCOUNT_DISABLED` / `ACCOUNT_DRAINING` / `ACCOUNT_QUOTA_EXHAUSTED` / `ACCOUNT_DAILY_QUOTA_EXHAUSTED` / `ACCOUNT_TARGET_LIMIT_EXCEEDED` / `NO_PROVIDER_ACCOUNT` / `INVALID_QUOTA_REQUEST` |
| 网盘 Provider 不冒充生产实现 | `baiduNative` / `quarkNative` **不满足 `PanProvider` 契约**（缺条目级流式上传/下载、sha256 校验、撤销分享、转存轮询）→ `productionPanProviderRegistration` **拒绝注册**并记 `PROVIDER_NOT_IMPLEMENTED`；`resolveProductionDistributionAccountsWithFailures` 产出可追溯失败记录，不再 `console.warn` 后静默跳过 |
| 成本口径 | 金额服务端算 `quantity × unit_price`；**`limit_amount = 0` 是显式止损**（不是「无上限」）；period 按 UTC 切分（daily = 当日 00:00Z 起，monthly = 当月 1 日 00:00Z 起）；指标新增 `cost_per_verified_resource`(cny) 与 `manual_minutes_per_verified_resource`(minutes)；快照 `scope_key` 不再恒为 `global`（历史 `global` 行保留并标 `legacyGlobal`） |
| 批次台账口径 | 批次键幂等（同键复用既有批次，不新建、不清零计数）；计数不变量 `success + failure + skipped = source_count`；`state='running'` 当且仅当 `finished_at IS NULL`；失败摘要**只按稳定原因码聚合**（如 `{"SOURCE_RATE_LIMITED": 3}`），**不含凭据、完整分享链接或提取码**；批次失败只体现在批次台账，**不阻塞**其它来源与后续新采集 |
| 视频处理配额 | `videoBrandingLimits`：库内配额 > 环境变量 > 内置默认（默认值 64 MiB / 120 秒 / 30 秒 / 151 秒，与原硬编码一致，无行为回归）；作用域链 account → source → global；**读库失败抛 `VIDEO_QUOTA_LOOKUP_FAILED`、行非法抛 `VIDEO_QUOTA_INVALID_ROW`，绝不静默回落**；`videoBranding.ts` / `videoBrandingFiles.ts` 的硬编码上限改为读生效配额 |
| FFmpeg 定位统一 | `utils/ffmpegPath.ts`（`FFMPEG_PATH` / `FFPROBE_PATH`，空值回落命令名；只做路径解析、不做存在性探测，避免把「没装 FFmpeg」和「路径写错」混成同一种失败）；已接入 `mediaControl.ts` / `thumbnail.ts` / `previewCache.ts` / `videoComposer.ts` 四处 |
| 大文件流式骨架 | `largeFileTransferService`：`planLargeFileTransfer`（先算账再开工：预留不足 → `STORAGE_RESERVATION_REQUIRED`，超上限 → `TRANSFER_TOO_LARGE`）、`chunkFileForTransfer`（`createReadStream` + `highWaterMark` 逐块读写，**不整体入内存**；支持断点续传跳过已完成块）、`assembleChunks`（拼回后校验 sha256，不匹配 → `TRANSFER_CHUNK_MISMATCH` 且**不留下半成品**） |
| 前端 | `services/resourceScaleApi.ts`、`components/pages/ResourceScalePage.tsx` + `.css`（四区块：动作级灰度分档 / 成本预算 / 多来源历史批次 / 成本总览）、`locales/{zh-CN,en,ru}/resourceScale.ts`（**106 键 × 3**）；接线 `services/appRoute.ts`、`components/App.tsx`、`components/layout/AppLayout.tsx`（侧栏「规模化运营」入口） |

### 11.4 M7 的已知缺口（不计入表数量）

| 缺口 | 说明 |
| --- | --- |
| 缺口：成本记账无生产埋点 | `recordCostEntry` 只在 DB 测试中被调用；转存 / 推理 / 转码三条真实链路未接入，`resource_cost_entries` 在真实运行中为空 |
| **缺口：灰度闸门未接生产动作链路** | `automationGates.resolveActionGate`（读取 `resource_action_gray_releases` 的唯一闸门入口）**目前只在测试中被调用**；生产动作链路（`automationCases` → `lockShadowGates`）仍读既有的 `resource_automation_gates` 表。因此「每类动作单独灰度」目前**只在写入与读取层成立，尚未在真实动作执行前生效** |
| **缺口：批次未接自动调度** | `runScheduledScaleBatch` 目前只由 `POST /api/resource-collection/scale-batches`（页面 / 接口人工触发）调用；`collectionScheduler` **不会自动跑批次**，历史批次需人工触发才会产生 |
| 缺口：账号配额未接分发链路 | `reserveAccountQuota` / `releaseAccountQuota` 未接 `distributionScheduler` / `distributionWorker`；`storage_accounts.status` / `priority` 也无管理端入口 |
| 缺口：视频配额无写入口 | `resource_video_processing_limits` 只有读路径，当前只能直接改库设置 |
| 缺口：网盘 Provider 生产实现 | 缺真实适配层（条目级流式上传/下载、sha256 校验、撤销分享、转存轮询）；补齐后只需在 `PROVIDER_CANDIDATES` 加 `factory` |
| 缺口：真实网盘与 Halo 联调 | 需真实凭据与真实站点，本轮未做 |
| 缺口：真实 Ollama 实测结论 | M5 / M7-S4 以进程内假 Ollama 覆盖契约与评测原型；§13.7 门槛的真实模型实测结论尚不存在 |
| 缺口：§13.7 防泄漏与分层抽样 | `resource_evaluation_runs` 的清理/保留策略未定义，防泄漏与分层抽样要求未实现 |
| 缺口：批次中的 `manual` 类来源 | `manual` 适配器的原始条目来自任务参数（浏览器手工投喂），批次编排不带 `items`，因此 `manual` 来源在批次里必然失败（`INVALID_INPUT`「手动采集任务缺少原始条目」）；批次如实记录失败且不阻塞其它来源，如需纳入批次要另立入口 |


