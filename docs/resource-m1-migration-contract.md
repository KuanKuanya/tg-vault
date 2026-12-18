# M1 实施契约一　数据库迁移、资产版本与存量兼容

本文细化[总方案](automated-resource-operations-platform-plan.md) §4、§6、§7.5、§11.6。下文的新增字段、表和切换步骤均为设计，尚未执行。表名和约束名用于实现及评审，迁移编号由实施时的仓库分配。

## 1. 交付边界

M1 要能在隔离 PostgreSQL 16 中从空库安装，也能从现有库升级、重复回填、校验和暂停切换。迁移进程只能读写本地数据库。远端盘点通过单独的只读任务取得，迁移不调用网盘写接口、模型或 Halo 发布接口。候选审核状态、人工字段、原始证据、既有分享、旧 Outbox 快照及 A1 历史评估均保持原义。

| 现有约束或行为 | 变更影响 | 负责改造的入口 |
| --- | --- | --- |
| [基线 schema](../backend/src/db/schema.sql) 中 `resource_asset_sets_current_idx` 只允许每候选一行 `is_current` | 一个候选可拆多个发行版本，同一版本有不同加工阶段 | [导入](../backend/src/services/resource/localAssetImport.ts)、[资产查询](../backend/src/services/resource/localAssetQueries.ts)、[导出](../backend/src/services/resource/assetExport.ts) |
| `UNIQUE(candidate_id, version)` 与 `(candidate_id, parent_set_id)` 外键 | `version` 继续按候选分配，新增发行版本不能重用已有编号 | [清洗](../backend/src/services/resource/adScanPersistenceService.ts)、[植入](../backend/src/services/resource/adInsertionPersistenceService.ts)、[视频加工](../backend/src/services/resource/videoBrandingWorker.ts) |
| `resource_distribution_plans` 校验 `(candidate_id, asset_set_id, asset_kind)` | 交付选择必须落实到一条具体且已验证的资产集 | [建计划](../backend/src/services/resource/distributionPlanService.ts)、[调度](../backend/src/services/resource/distributionScheduler.ts)、[执行](../backend/src/services/resource/distributionWorker.ts)、[健康检查](../backend/src/services/resource/distributionHealth.ts) |
| 旧查询按候选连接当前资产，再取 `rows[0]` | 同时存在清洗版、植入版或多个发行版本时会选错来源 | [发布来源](../backend/src/services/resource/publishSources.ts)、[Outbox](../backend/src/services/resource/haloPublishOutbox.ts)、[人工分享](../backend/src/services/resource/manualShare.ts) |
| 来源变化会使候选产出失效 | 需要精确区分待交付的工作和仍在线的历史快照 | [候选服务](../backend/src/services/resource/resourceService.ts)、[分发资格](../backend/src/services/resource/distributionEligibility.ts) |

实施时检索所有 `is_current` 读写、`candidate_id` 范围失效更新、`resource_cloud_shares` 兜底查询及所有发布入口。上述列表用于定位，交付时附实际检索结果和逐项处理方式。

## 2. 必须保持的身份关系

| 对象 | 稳定键及约束 | 变化规则 |
| --- | --- | --- |
| 消息与候选 | 消息按来源和消息键排序，候选保留原 UUID 与来源内拆条键 | 遵循[采集契约](resource-m1-ingest-contract.md)，原始修订序号不与 A1 修订序号混用 |
| 主档 | `master_key` 唯一且创建后不变，`version` 单调递增 | 标题、别名、主来源变化均不能改键。合并禁止自己指向自己和形成环 |
| 发行版本 | `UNIQUE(master_id, edition_key)`，`UNIQUE(id, master_id)` | 新主档与 `default` 版同事务建立。名称、进度、清晰度修正不重建身份 |
| 绑定 | `(edition_id, master_id)` 组合外键，活动 `PRIMARY` 按 `(edition_id, scope_key)` 唯一 | 同一候选片段出现两个未确认的目标时进审核。候选内部片段键应映射到发行版本内统一的范围键，不能依靠来源各自的序号认定为同一集 |
| 资产集 | 保留候选、编号、父集、种类、指纹，新增 `edition_id` 和 `content_kind` | 已确认的资产集归属不可就地改写。派生集必须与父集同候选、同发行版本。跨来源组合另建有逐文件出处的新清单 |
| 站点页面 | `UNIQUE(site_key, master_id)`，外部键按站点唯一 | 新页固定 `tg-vault:master:<masterUUID>`，同一主档新增发行版本只更新原页。旧页沿用原键，见[发布契约](resource-m2-halo-contract.md) |

主档合并、拆分或新增绑定时，在同一短事务锁定涉及的主档、发行版本和绑定，按对象类型再按 UUID 升序。所有会改变预览结果的写入都递增相应主档及发行版本的 `version`。提交须携带全部受影响对象的预期版本和预览摘要。任一不符返回 `409 MERGE_PREVIEW_STALE`，重新预览。只靠被保留主档的版本不足以识别另一侧的并发编辑。

## 3. 三类版本分别选取

每个指针变更都要有前值、后值、理由、操作者、请求 ID 和数据库时间。在同一事务比较指针版本，更新指针并追加审计。所有指针只引用 `READY` 且清单验证通过的资产集。冻结、过期和授权另行校验，指针存在本身不放行。

| 逻辑表 | 主键和必要字段 | 谁能推进 |
| --- | --- | --- |
| `resource_asset_heads` | 主键 `(edition_id, kind)`，`asset_set_id, version, updated_at` | 加工服务校验完整输出后，按预期输入版本推进同种类指针。旧任务迟到保留历史产物 |
| `resource_delivery_selections` | 主键 `(site_key, edition_id)`，`asset_set_id, manifest_digest, policy_revision_id, version` | 交付服务显式选定一版并创建不可变计划。计划固定当时选择版本、资产 ID、证据和完整清单摘要 |
| `resource_publication_items` | 主键 `(binding_id, publish_revision, source_key)`，记录 `edition_id, asset_set_id, manifest_digest, share_ref, share_revision` | 发布服务为每次发布保存完整入口集合。线上读取绑定的 `applied_revision` 所对应集合，移除所有入口的事件可以为空 |

给 `resource_asset_sets` 增加可供组合引用的唯一键 `(edition_id, id, kind)` 和 `(edition_id, id)`。阶段指针以三列外键校验种类和归属，交付及线上引用以两列校验归属。新写入还须校验有效候选绑定、清单所列每个来源的许可和目标站点的一致性。历史未匹配资产先留空 `edition_id` 并列入异常清单。旧线上条目若缺可证实的资产或分享映射，单独保存只读存量快照，禁止伪造 `READY` 和资产 ID。

`is_current` 在兼容期保持原来每候选最多一行的约束，仅服务尚未切换的旧读写路径。新读写统一走显式指针。已切换范围拒绝旧接口写入，不向旧调用方任意返回一个版本。新表建成后无需放宽旧唯一索引。全部消费者迁移并完成回退演练后，另行评审是否清理旧列和索引。

### 3.1 连载和替换示例

1. 线上 v3 共 30 集。新增 5 集时，创建 v4 完整清单，逐项引用 30 个不可变旧文件，增加 5 个新文件。按相对路径、大小、字节摘要和确定性排序计算完整清单摘要。硬链接只可引用只读文件，任何修改都写新文件。
2. 能证明旧文件与新清单吻合的目标可只传增量。使用独立暂存目录或新版本目录，避免修改正在被旧分享暴露的文件。提供方无法安全复用时构建完整新副本并重新核算预算。
3. 对外声称 35 集的每个入口必须验证全部 35 集。只含 28 集的副本只能按策略标为不完整并列出缺集，不能借用另一网盘的验证结果。删除、改名、同路径换内容也纳入差异校验。
4. v4 交付、分享或发布失败，v3 在仍有授权且链接健康时继续服务。成功回读后同事务推进 `applied_revision` 和线上视图。若 v3 权利被撤销或分享失效，立即走隐藏或撤回，不能因 v4 未完成而延迟。
5. 旧集只有在无阶段、计划、在线、补偿、争议和保留期引用时才能清理。执行删除前再次锁定引用记录并核对文件身份。下载中或有新引用则跳过。清单与审计继续保留。

## 4. 存量迁移操作顺序

### 4.1 盘点和扩展

1. 在隔离库使用脱敏副本，保存基线版本、当前迁移号、备份标识、恢复验证结果。按来源统计候选和拆条、按候选统计资产和当前集、按状态统计分发、分享及 Outbox，导出冲突 ID。禁止在报告中导出明文链接、口令或原始正文。
2. 从旧回执和 Halo 管理回读取得实际 `externalKey`、文章名、资源名、slug、URL、可见性、字段摘要与人工改动。总方案提到的两篇文章仅作为回归样例。按现场集合逐条比对，包括已下架和仅部分创建的记录。
3. 使用追加迁移先建新表、可空关联、索引及不可变保护，保留旧唯一键、外键和 Outbox 触发器。新消费者和真实副作用开关保持关闭。大表约束先检查存量冲突，再按迁移工具支持的方式分批验证。不要在事务内运行要求事务外执行的建索引操作。
4. 保存 `resource_migration_batches` 的 `id, scope, mode, state, checkpoint, started_at, finished_at, counts, report_digest`。`mode` 取 `dry_run` 或 `apply`。预演只输出报告，不改业务表、游标、任务、绑定和外部对象。

### 4.2 回填与重跑

| 顺序 | 输入与写入规则 | 异常处理 |
| --- | --- | --- |
| 1 | 固定批次范围和高水位，按稳定主键分页。按来源记录切换前后写入的差异，在切换窗口停旧写后补扫 | UUID 排序只用于分页，不能假定新 UUID 总在水位之后。以最终逐键对账补漏 |
| 2 | `resource_migration_mappings` 按 `(entity_type, legacy_id, scope_key)` 全局唯一，记录 `batch_id, target_id, input_digest, decision, reason_code`。每批对象、映射和断点同事务提交 | 同输入重跑复用原映射。摘要改变则重读并列差异，禁止覆盖人工选择或跳过失败页 |
| 3 | 复用已有明确主档映射。没有确定关联的候选按其 UUID 建独立临时主档及 `default` 发行版本，键固定为 `legacy-candidate-<UUID>` | 同名、同链及相似标题仅生成待确认关联。多作品拆条无法定位时隔离，不自动分配到其他主档 |
| 4 | 只有现存最新原文可证实时建立基线修订，记录 `origin=legacy_baseline` 和原始时间可信度，不生成实时解析、A1 评估或 AI 任务 | 历史快照缺失或拆条不能复原整条消息时保留原记录及缺口，按采集契约建立候选映射，不推断不存在的历史 |
| 5 | 校验资产父链、候选、来源、哈希和清单，逐集补关联。只将可证实的原当前集设为对应阶段指针 | 旧 `is_current` 无法证明当前线上版本。多来源竞争、父链异常或归属不清时等待人工选择，禁止按最大编号自动上线 |
| 6 | 按真实回执回填发布绑定和已知入口。分开记录旧私有转存、自动分享、人工确认和未知结果 | 旧链接无法映射到成品时仅保留观察，不生成自动交付选择。远端有页本地无回执、同键多页、同页多键都须单独核对 |

每批结束核对 `输入对象数 = 已映射 + 已明确排除 + 待处理`，三组互斥，另列新增目标数和复用数。异常只阻断受影响范围。失败重跑从最后一次成功提交的断点继续，跳页须保存明确的异常 ID 与原因。验收要求同一批次再次执行新增映射、文章、分享和外部写入均为 0。

### 4.3 切换与回退

1. 以来源和站点划定切换范围。共用同一主档、账号目标或发布绑定的对象一起检查，不能让同一对象由两个执行器写。设置范围为 `draining`，停旧调度和写入口，等待租约结束。已发出请求无回执的一律先对账。
2. 在停写窗口补扫差异，对比旧读与新读的候选 ID、资产指纹、可用分享、文章标识、锁与冻结状态。验证所有新外键、唯一约束和触发器。对每项差异记录预期原因，未解释对象不切换。
3. 在一个短事务切换该范围的路由和执行代次，保留旧表只读。先启用新读、解析与影子核对，再按[网盘契约](resource-m2-distribution-contract.md)及[发布契约](resource-m2-halo-contract.md)分别授权真实动作。旧进程必须已停或能识别切换代次。
4. 发现漏映射、授权错配、URL 漂移或异常外部写入时，暂停新增写入，保留对账和撤回。尚无新写时可退回旧读。发生新写后只允许对已验证可无损表示的对象回退旧读，无法表示的对象保持只读。禁止同时恢复两套执行器。
5. 不删除新修订、不降低发布水位、不用旧备份覆盖远端结果。已经发布的错误由更高版本隐藏、撤回或补偿。数据库恢复后先比较远端最大版本和在途记录，再决定恢复范围。

## 5. 主档合并与拆分

预览返回 `previewDigest`、所有主档与发行版本的预期版本、候选片段映射、资产及分享引用、每站保留页、其他页处理方式、预期新增与撤回动作、冲突项。不同授权来源保留独立证据。没有明确保留页或遇到冻结冲突，只允许保存预览。

确认后在本地事务保存变更前后映射及审计，旧绑定关闭，新绑定建立。保留被合并主档及发行版本作为历史引用，已交付资产归属不原地迁移。需要跨主档交付时为目标发行版本建立可追溯的新清单并重新验证。远端隐藏、别名或重定向逐站记录结果，不能静默新建第三页。

拆分按保存的映射做反向预览。若发生后续编辑或发布，先显示差异并重新确认。恢复绑定使用新版本事件，已撤销的分享、授权和站长锁分别重新核验。支持一站成功、另一站失败时按站点继续对账。

## 6. 验收记录

| 编号 | 操作 | 通过条件 |
| --- | --- | --- |
| MIG-01 | 空库安装、旧库升级、同批重跑、中断后重启 | 最终 schema 一致，无重复身份、漏页和外部调用 |
| MIG-02 | 同一候选拆两部作品，同一作品保留两个清晰度版本 | 显式选版，清洗其中一版不影响其他版及已上线入口 |
| MIG-03 | 交付 v4 在清单校验、分享、发布各处分别失败 | 仍合法的 v3 可用，v4 未被标为线上版本，旧文件未清理 |
| MIG-04 | 预览后另一人更改任一来源绑定，再提交合并 | 返回 409，映射与外部队列均未改变 |
| MIG-05 | 旧文章、手工下架页、部分创建资源、重名页一起迁移 | 正常页 URL 不变，未发布页不恢复，歧义有报告，无新文章 |
| MIG-06 | 切换时旧进程持有租约，随后恢复旧备份 | 旧代次不能提交，未核对远端水位前无新发布 |
| MIG-07 | 通过错误的候选、发行版本或种类引用资产 | 外键或同事务校验拒绝，旧接口不能跨范围切换指针 |

交付物包括迁移文件、按仓库流程生成的 `schema.sql`、隔离 PG 测试、两次回填差异报告、实际切换范围和回退演练记录。使用 [backend/package.json](../backend/package.json) 中的 `schema:check`、`schema:check-dist`、`typecheck` 和 `test:distribution-db` 验证对应实现，执行数据库脚本前确认连接指向隔离库。
