# M1 实施契约二　采集修订、异步解析与幂等

本文细化[总方案](automated-resource-operations-platform-plan.md) §4.3.1、§5、§6.1。以下是拟实施的接口语义和验收条件。首次接入 Telegram 时复用已有订阅、账号、限频和扫描水位。历史候选接入见[迁移契约](resource-m1-migration-contract.md)。

## 1. 先区分五种身份

| 对象 | 身份 | 作用 |
| --- | --- | --- |
| 来源流 | `(source_id, stream_key)` | 独立的游标、任务代次、限频和暂停范围 |
| 原始消息 | `(source_id, external_key)` | Telegram 单条消息用 `telegram:<peer>:<messageId>`。同一消息跨流观察仍用同一键，其他适配器若仅流内唯一须把流键编码到外部键 |
| 原始修订 | `(source_id, external_key, revision)` | 从 1 递增，记录被接受的真实变化。`snapshot_id` 指向可复用内容 |
| 解析请求 | `(raw_revision_id, parse_generation)` | 初次为 1。显式重解析递增。网络重试、租约回收只增加执行代次 |
| 候选片段 | `(source_id, candidate_external_key)` | 保留 `telegram:<peer>:<messageId>:<index>` 和候选 UUID。片段经确认的对应关系独立存储，位置变化不能转移审核、锁和资产 |

[现有采集器](../backend/src/services/resource/telegramResourceCollection.ts) 使用拆条序号构造候选键。[现有候选服务](../backend/src/services/resource/resourceService.ts) 同时使用此键写原文和候选。新增原始消息层之后，解析器从不可变修订读取输入，旧候选仍通过原有 `raw_content_id` 读取片段投影。整条消息和拆条投影不得互相覆盖。历史拆条不能无损重组时仅保留映射，等实际重新采集再建整条修订。

Telegram 媒体组保留组键、成员消息键、顺序及完整性。组装窗口未结束或缺成员时记录不完整，不以单次缺席推断作者删除。窗口关闭后迟到成员产生新组修订。增量扫描越过水位后不承诺自动发现旧消息编辑，只有实际拿到的编辑事件、定向重采或授权回填才进入比较。

## 2. 数据约束与版本

| 表 | 在总方案草案上落实的字段和约束 |
| --- | --- |
| `resource_source_cursors` | `(source_id, stream_key)` 主键，`cursor_version` 每次成功提交加一。首次建行时用唯一约束处理并发，失败方重读 |
| `resource_collection_tasks` | 运行中 `(source_id, stream_key)` 至多一个任务，记录 `lease_token, lease_expires_at, execution_generation`。旧任务释放租约后再交接 |
| `resource_raw_snapshots` | 内容摘要按确定性编码计算。仅放可安全共享的正文、结构和媒体内容标识。来源专属地址、提取码、下载凭据及私有媒体访问引用留在受限来源记录 |
| `resource_raw_revisions` | 增加 `origin, observation_digest, source_order, evidence_ref`。`source_order` 由适配器提供可比较的编辑序号或时间，缺失时允许为空。`evidence_ref` 指向同来源受限证据，普通查询不返回 |
| `resource_raw_heads` | 主键 `(source_id, external_key)`，记录 `latest_revision, latest_raw_revision_id, desired_parse_generation, applied_revision, applied_parse_generation, applied_job_id`。首次接收即建行，未应用时已应用序号为 0 |
| `resource_parse_jobs` | `parser_version` 必填。唯一键 `(raw_revision_id, parse_generation)`，另存 `mode, execution_generation, request_id, requested_by, reason`。`mode` 取 `live` 或 `preview`，任务引用的来源和外部键必须与修订一致 |
| `resource_candidate_parts` | 保存 `raw_revision_id, parse_generation, part_key, part_index, candidate_id, part_digest, mapping_state`。一次解析内 `part_key` 唯一。历史映射只追加。未匹配的片段允许空候选并交人工确认 |
| `resource_candidates` | 记录 `applied_raw_revision_id, applied_parse_generation, locked_fields` 和审核版本。旧候选可无修订引用。候选指纹用于识别业务内容变化，顺序比较使用消息头和修订号 |

`revision` 仅在一条消息内比较。`parse_generation` 标识一次业务解析，`execution_generation` 标识某个 Worker 的一次领取，二者不得互换。`parser_version` 为精确版本标签，不按字符串大小排序。任务和候选引用可通过组合外键或同事务校验保证属于同一消息。

### 2.1 摘要和重放

- `content_hash` 对规范化内容计算 SHA-256。统一 UTF-8、换行和 JSON 对象键顺序，保留有意义的数组顺序。抓取时钟、会话、临时签名、游标及重试次数不参与。相同内容可引用同一快照，读取时仍需从已授权的来源修订进入。
- `observation_digest` 覆盖内容摘要、稳定的附件身份及受限字段的变化标识。提取码等低熵值使用服务端带密钥摘要或受控版本引用，避免公开可枚举摘要。标明算法和密钥版本，轮换时按旧版对比后迁移，避免批量误判变化。
- `input_fingerprint` 覆盖解析后的业务事实和匹配关系。链接凭据变化必须重验入口，若脱敏文本没变，可复用许可范围内的推理结果。AI 任务按目标修订独立创建。
- 对同一消息只与最新有效观察比较。A→A→B→A 最终为 3 条修订、2 份内容快照。重复消息更新统计及最后观察时间，不新增实时任务。
- 有可靠来源顺序时，先判序再比较摘要。较旧事件只留历史观察，同序异内容进入 `SOURCE_ORDER_CONFLICT`。无可比顺序的回填或历史导出默认只做预览，不能按本机收件时间把旧输入升为最新。经确认的更正创建新修订，记录原观察及理由。

## 3. 事务 A　收件和游标

1. 调度器按流领取任务，保存游标及预期版本，领取时递增 `execution_generation` 并产生独立租约令牌。在事务外请求来源，按有界页面读取。空页也允许返回明确的下一游标。
2. 在短事务内先锁流及任务，检查仍为 `running`、租约有效、令牌和执行代次匹配、来源仍可采集。批内消息按稳定外部键顺序加锁，同一键内按可靠来源顺序处理。首次出现的键先占位再锁定。
3. 验证条目后，按上节判序、复用快照或追加修订。更新消息头、消息最新投影，为每个新实时修订写 `live` 任务。受限证据和媒体引用必须已经持久化。外部文件下载如需异步完成，保存待取引用及状态，未经核验不得视作完整文件。
4. 按 `source_id + stream_key + cursor_version` 条件推进游标并递增版本，同事务更新批次计数与断点。受影响行数不为 1，或提交时任务租约已失效，整批回滚，重新读取水位。不得仅提交快照或单独移动游标。
5. 仅提交已耐久接收的连续前缀。分页令牌仅在整页有效时必须整页提交。单条坏数据需持久化受限隔离记录、来源键、原因、恢复引用后才能越过，否则停在上一成功水位。回填使用独立断点，不改变实时游标。

游标提交后即使进程中止，解析请求也已持久化。暂停采集时不再推进该流，未完成的解析任务按解析开关处理。取消后已提交批次保留，未提交批次整体回滚。

## 4. 事务 B　解析与候选提交

### 4.1 领取与计算

使用 `FOR UPDATE SKIP LOCKED` 领取到期 `pending/failed` 或租约过期的 `processing`，递增执行代次并设置令牌和截止时间。计算时只读取指定快照、受限证据及指定解析器版本，记录候选审核版本、人工锁和片段映射版本。数据库事务外计算全部片段，网络访问不持锁。缺解析器版本、证据不完整或无许可时记录明确原因，不以当前候选补造原输入。

### 4.2 提交判定

提交时按消息头、任务、映射、候选 UUID 的固定顺序锁定。所有时间判断使用数据库时间。一个消息的新增、更新、缺失片段和业务审计在同一个短事务提交。

| 判断顺序 | 条件 | 结果 |
| --- | --- | --- |
| 1 | 租约令牌、代次、状态或期限不匹配 | `LEASE_LOST`，不更新任何业务行，原 Worker 也不能改任务状态 |
| 2 | `mode=preview` | 仅保存脱敏差异，完成预览。不得推进实时水位、入队模型或产生外部操作 |
| 3 | 输入修订不是当前 `latest_raw_revision_id`，或代次小于当前目标代次 | `superseded`，记录 `STALE_REVISION` 或 `STALE_PARSE_GENERATION`，不得改候选及审核 |
| 4 | 同一修订和代次已提交 | 返回原收据。相同键输出摘要不同则记录 `NONDETERMINISTIC_PARSE`，禁止覆盖 |
| 5 | 候选审核版本、锁或片段映射在计算期间变化 | 重新读取并按当前锁重新合并。无法确认对应关系则记录冲突，保留人工内容 |
| 6 | 输入可提交 | 按片段处理后，以最新修订和目标代次为条件推进应用水位、保存结果及审计，标记 `succeeded`。条件更新未命中则整笔回滚 |

即使最新任务失败也不能将旧结果自动提升为最新。保留最后已确认内容，并显示 `latest_revision > applied_revision` 或同修订有更新解析待完成。受影响资源暂停新增分发和发布，已上线入口按权利、健康及撤回策略处理。

### 4.3 拆条、人工锁与业务副作用

- 原候选先按已有稳定片段映射匹配。唯一且无冲突的强证据可确认位置移动。消息插入、移除、交换片段时不得只靠 `index` 继承别人的候选、授权或审核。新增片段占用旧序号时分配从未使用过的候选键并留映射，旧候选永不改键。
- 匹配不唯一时保存整组差异、标记 `PART_MAPPING_REVIEW`，冻结受影响片段的新动作。缺失片段记录 `missing` 和最后一次出现的修订，交人工或明确删除策略处理，不删除证据或据此自动归并。
- 指纹相同只推进应用水位与关联，不重置审核、不重复创建评估和下游任务。指纹改变时保留锁定字段，来源新值另存差异。影响交付的变化使旧批准不再授权新交付，进入复核并使旧待执行计划失效。已上线快照按[迁移契约](resource-m1-migration-contract.md)维护。
- 命中 A1 试点的可信 Telegram 实时采集，在候选提交事务内执行[原有 A1 契约](automation-implementation-blueprint.md)的输入修订、确定性评估和案例写入。保留可信订阅、消息 ID、拆条号和开关版本。历史回填、人工导入和预览不能伪装成实时试点。A1 写入失败回滚候选提交，解析任务可重试。
- 获准的 AI 任务只入队，模型调用按总方案 §13 二次检查。解析事务不调用 `queueNewTelegramShares`、真实网盘或 Halo。新动作交由[统一执行门禁](resource-m2-distribution-contract.md)决定，原路径切换前先完成旧任务盘点。

## 5. 重解析、重试和人工处置

以下是拟议内部命令语义，实际路由与权限沿用管理端接口评审流程。写命令携带操作者、理由、业务幂等键和 `expectedRevision`。同键同请求返回原收据，同键异参返回 `409 IDEMPOTENCY_CONFLICT`。

| 命令 | 参数 | 生效范围 |
| --- | --- | --- |
| `previewParse` | `rawRevisionId, parserVersion` | 历史及当前修订均可预览，保存单独任务代次，不改变 `desired_parse_generation` |
| `reparseCurrent` | `rawRevisionId, parserVersion, expectedGeneration, force=true` | 锁消息头，确认仍是最新修订且当前目标代次一致，分配下一未用代次并更新目标。已有在途任务完成时须重新判定 |
| `retryParse` | `jobId, expectedExecutionGeneration` | 只允许重试仍有效的失败任务，沿用解析代次，下一次领取才增加执行代次。旧修订仅可预览 |
| `resolveParts` | `jobId, expectedMappingVersion, decisions[]` | 逐项确认片段和候选关系，重新比较当前修订及人工版本。确认后重新运行当前解析，不直接触发发布 |

解析代次在修订锁内按所有请求的最大值加一分配，含预览。不同修订从 1 开始。请求记录与入队同事务保存。修订或代次不符返回 `409 REVISION_CHANGED`，权限不足返回 403。支持限量批次 `dryRun`，只返回计数、样例 ID 和预计冲突。

临时故障进入 `failed`，记录 `attempts, available_at, last_error_code`，采用有上限的退避。超限或确定性不可恢复输入转 `dead`，按来源和原因聚合。修复原环境可人工重试当前任务，升级解析器需新代次。监控待解析最老年龄、死信数、过期租约、迟到丢弃数和未处理的片段冲突。

## 6. 验收记录

| 编号 | 注入条件 | 数据库及外部断言 |
| --- | --- | --- |
| ING-01 | A→A→B→A，另加仅提取码变化 | 前四次 3 个修订、2 个内容快照。提取码变化另记观察修订并重验入口，无明文日志 |
| ING-02 | 写完快照未提交时崩溃，或事务提交后未启动解析就崩溃 | 前者游标、修订和任务均未提交，后者有可领取任务，最终只应用一次 |
| ING-03 | 修订 2 先提交，修订 1 后返回。再让修订 3 失败 | 旧任务不能覆盖修订 2，修订 3 显示待处理，无旧授权驱动的新交付 |
| ING-04 | 同修订执行两次 `force`，前一代迟到，同键重复发请求 | 只应用最新实时代次，同键只产生一条请求，预览不改变实时水位 |
| ING-05 | 两个 Worker 抢同一流、租约过期、旧 Worker 返回 | 只有当前代次和游标版本能提交，统计无重复 |
| ING-06 | 两部作品调换顺序、插入第三部、删除一条、标题相同 | 已确认 UUID 保持，歧义转审核，旧锁和已发布 URL 不串用 |
| ING-07 | 人工在解析中途改标题，随后模拟 A1 写入失败 | 人工标题保留，失败事务无半条候选或评估，成功重试不重复建案例 |
| ING-08 | 回填旧导出、收到旧编辑事件、同序异内容、缺失媒体成员 | 不回退实时游标或错误提升历史内容，冲突可定位，外部写入为 0 |
