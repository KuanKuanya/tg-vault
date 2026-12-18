# 自动运营实现蓝图

状态：实现前契约，2026-12-15。本文把[自动运营设计](ai-operations-design.md)收敛为数据库、接口、状态、页面和验收约定。下文新增的表、接口和测试均为拟议要求，尚未实施。A1 只对原业务只读，允许写独立的策略、评估和案例记录；不接入后台 AI、真实网盘写入或自动发布。

> 2026-12-16 更新：A1 作为 [自动化资源运营平台总方案](automated-resource-operations-platform-plan.md) §15 中 M0 的收尾项保留；A2 及之后的总体顺序与新增域设计以总方案为准，本文 A1 契约与幂等/隔离门禁继续有效。

## 1. 目标与边界

目标是让程序处理证据明确、规则确定的工作，把会改变结果的冲突交给人工。AI 只在获准范围内提取事实和提出建议。网盘和 Halo 的真实状态以各自的回执或回读为准。

第一条生产试点固定为：**一个具备书面授权的来源、一种小体积且无需解压的文件、一个真实目标网盘账号、一个隔离 Halo 站点**。试点不追溯历史候选，不自动处理压缩包、可执行文件、视频重编码或授权不清的转载内容。

**任何阶段都不得**把模型分数当授权，不得让模型直接调用网盘、删除、植入、发布或撤回工具；不得把超时当作远端未执行；不得覆盖运营者或 Halo 管理员明确锁定的字段或下架决定。

## 2. 端到端通路

```text
Telegram 新消息
    ↓
现有解析 → 单候选事务：原文、候选去重与保存
    └── 命中试点且输入变化 → 同事务写快照、A1 本地评估、必要的案例关联
             ↓
整批候选提交后推进资源采集游标。A1 到此结束，无下游投递。

后续独立放行的执行路径（不消费 A1 建议作为命令）：
重新验证当前输入、授权和执行开关
             ↓
A2 获准模型提取和单网盘私有转存
             ↓
文件清单核对 → 清洗 / 植入授权检查 → 成品版本核验
             ↓
A3 隔离 Halo 版本化发布、回读、更新和撤回
             ↓
A4 按来源分批开放，监控结果并可暂停/补偿
```

A2 与 A3 是两条独立验收线，不能因为模型或转存验收通过，就自动启用 Halo 投递。

### 2.1 采集接入与提交边界

选择**同步、纯本地、每个候选一个事务**。A1 不做网络调用、全库匹配或异步补写。代价是试点写库故障会阻塞该来源的资源游标；不能以吞错换进度。现有调用链见 [订阅扫描](../backend/src/services/telegramChannelJobs.ts)、[资源采集](../backend/src/services/resource/telegramResourceCollection.ts)、[候选服务](../backend/src/services/resource/resourceService.ts) 和 [事务封装](../backend/src/db/transaction.ts)。

1. `collectTelegramResourceCandidates` 在事务外完成过滤、拆条、可选封面采集；由内部采集入口传递可信的 `subscriptionId`、`messageId`、拆条序号和解析器版本。普通 `POST /api/resource-candidates`、人工编辑和审核不进入 A1，不能靠客户端传 `kind` 或 `normalizedData` 冒充采集。
2. `createResourceCandidate` 在 `transaction(database, client => …)` 中沿用来源校验、原文 upsert、锁定旧候选与指纹比较。核对来源与订阅绑定、采集开关及 §3.1 的门禁。按原逻辑完成候选保存、重审及旧产物失效；**在非幂等分支末尾、返回候选前**，用同一 `PoolClient` 写 §3.2 快照、执行纯函数评估、写结果并维护 §3.3 案例。禁止另取连接或在提交后发内存事件。
3. 仅纳入开关开启且消息 ID 大于来源启用水位的新建候选，及已纳入候选此后满足同一条件的内容变更。水位是运营者确认的频道消息 ID 下界，不是本地时间或普通下载游标；首次设定须覆盖已知历史积压，不能确认时保持关闭。未纳入的旧候选即使首次补指纹也不自动纳入。相同采集指纹不追加修订、不重开案例；策略变更不触发扫库。现有增量扫描不会主动发现已越过游标的消息编辑。
4. 每个候选提交后才处理下一条；整批成功才按现有逻辑更新 `telegram_channel_subscriptions.resource_last_message_id`。任一写入或规则执行异常须抛出并回滚该候选全部改动，订阅扫描只记脱敏错误，不推进资源游标。已提交兄弟项不回滚；下轮从原资源游标重扫，同输入跳过，未提交项重新执行。提交成功但客户端丢回执、写游标前崩溃也按此恢复。普通下载 `last_message_id` 不是评估完成证明。

保证范围是**成功提交且命中试点的输入**，不是 Telegram 消息永久可重取。重试前消息被编辑或删除时，未提交原版无法从数据库恢复；仅处理实际重新取得的输入，不伪造快照。持续故障告警并暂停该来源排查；若显式关停影子后恢复采集，停用期没有快照，必须显示覆盖缺口，不宣称已补评。

## 3. 数据契约

实现使用新增关系表保存需要检索、约束和审计的字段；JSON 只保存可扩展证据，不替代状态、版本和唯一键。迁移名称和最终类型可在编码时遵循现有迁移风格，但以下唯一性和不可变语义必须保留。

### 3.1 来源策略修订

`resource_source_policy_revisions` 只保存策略内容。保存即追加一个版本，**不改变运行状态**；没有可变的 `state` 列。未绑定的版本可供预览。A1 单站点固定 `siteKey=default`，不是 Halo 地址或访问令牌。

| 字段 | 约束与用途 |
| --- | --- |
| `id` | UUID 主键 |
| `source_id` | 关联 `resource_sources`；一来源可以有多个修订 |
| `revision` | 来源内单调递增整数；唯一 `(source_id, revision)` |
| `scope` | `siteKey`、资源类型集合、有效区间 `[validFrom, validUntil)`；目标账号与文件预算在 A2 前扩展 |
| `actions` | `analyzeLocal`、`sendToModel`、`copy`、`modify`、`insertAds`、`redistribute`、`commercialUse` 的 `allow`、`deny` 或 `review`；缺项按 `review` |
| `rights_evidence` | 不可变授权材料版本引用、覆盖动作和有效期；不得存凭据。A1 只检查声明，不核发真实执行许可 |
| `created_by`、`created_at` | 修改者及创建时间；策略只追加，不编辑历史行 |

**运行开关另存。** `resource_automation_gate_events` 只追加，主键 `(scope_key, gate_version)`。键依次为 `global`、`site:default`、`source:<来源 UUID>`。每条保存完整新值 `mode`（`paused` 或 `shadow`）、来源专用 `policy_revision_id` 和 `after_message_id`，以及前一版本、操作者、理由、请求 ID、数据库时间。无记录视为版本 0、暂停。`resource_automation_gate_heads` 每键一行，外键指向该键当前事件；首写先原子建空头，锁头比较 `expectedGateVersion`，追加事件并更新指针，同事务提交。首次创建并发同样只能一方成功。

- 暂停、恢复、切换修订、回退均增加开关版本，不生成策略修订；回退是新事件指向旧内容，不倒退水位。来源暂停保留绑定和水位；恢复或切换时显式提交不小于旧值和当前资源游标的水位。全局/站点恢复沿用各来源水位，未入库积压可能纳入，需排除时先提高来源水位。开关只约束 A1，不控制现有采集、手工发布或撤回。A1 拒绝 `active`。
- 保存策略按来源串行比较最新 `expectedRevision`（首版 0）；切换开关只比较自身版本，绑定必须属于同一来源和站点。按全局→站点→来源顺序读取并共享锁定开关头至事务结束，写开关排他锁对应头；缺头即关闭。每次评估冻结三个事件版本及数据库判定时刻。暂停提交后不得再提交旧门禁下的新评估。
- 三层均为 `shadow` 且来源启用才可接入。来源可显式绑定 `null` 做缺配置诊断，此时只保留最少标识和原因 `POLICY_MISSING`，不分析正文。未配置开关不是未配置策略。显式拒绝优先；不在范围或禁止本地分析则停止，缺项、证据不覆盖或过期不得判允许。暂停时只允许查看历史和管理配置，不执行预览、评估或回放。首次没有快照时可直接保存并启用影子观察；这不授权执行。以后预览和回放也须检查当前本地分析权限，缺权限拒绝，不能以历史允许代替当前许可。

### 3.2 输入修订与影子评估

`resource_source_revisions` 只追加，UUID 主键，唯一 `(candidate_id, revision)`。持有候选行锁时按候选递增；内容 A→B→A 是三次变化，不能全局按摘要去重。存来源、消息 ID、拆条序号、采集指纹、解析器与快照格式版本、数据库判定时间、三层开关版本、绑定策略 ID 和评估器版本。取本次规范化采集输入，不从人工编辑后的行反推。快照只保留规则所需的类型枚举、标题/简介是否存在、支持的网盘种类与链接数量、冲突标志及字段出处；不落原文、原链、提取码、用户标识或凭据。禁止本地分析时只留必要审计标识与阻断原因，不能借回放补取字段。

`resource_shadow_assessments` 只追加。**原评估和回放分两种唯一性**，不靠变更评估器版本区分重试。回放只复算原决定；换策略用预览，不冒充原结果。

| 类型 | PostgreSQL 唯一约束 | 产生方式 |
| --- | --- | --- |
| 采集原评估 | `UNIQUE (source_revision_id) WHERE replay_batch_id IS NULL`（部分唯一索引） | 每个快照恰好一条，即使策略为 NULL |
| 显式回放 | `UNIQUE (replay_batch_id, source_revision_id) WHERE replay_batch_id IS NOT NULL`（部分唯一索引） | 每个成功的新回放请求生成一个批次，每批每输入一条，原结果永不修改 |

`resource_shadow_replay_batches` 保存服务端 UUID、请求记录外键（唯一）、来源、操作者、理由、快照 ID 集合与时间。批次、结果和 §5 幂等回执同事务，任一失败整批回滚。同键重试返回原批次；不同键可在相同输入、策略和评估器下新增批次。回放从原快照读取当时的策略、时间和规则实现版本，用当前开关和访问限制判断是否准许回放，不以今天的时间重算当时的有效期。原始快照或评估器不可用时拒绝，不读当前候选补齐。回放不产生案例、改变当前建议或进入实时统计。

| 字段 | 约束与用途 |
| --- | --- |
| `candidate_id` | 关联候选；删除策略与现有审计保留要求一致 |
| `source_revision_id` | 对应不可变输入快照修订 |
| `input_fingerprint` | 与输入修订一致；无快照的历史候选不属于 A1 回放范围，不回填旧指纹 |
| `policy_revision_id` | 使用的精确策略版本；无策略时为空且明确记录未配置 |
| `evaluator_version` | 本地规则实现版本 |
| `action_results` | 每项动作的 `allow`、`deny`、`review`、`not_applicable` 和原因码 |
| `evidence` | 规则引用的字段名、摘要和来源位置，不放秘密值 |
| `summary` | `blocked`、`needs_review`、`eligible_for_next_gate`；`not_evaluated` 是查询时无原评估的展示值，不是结果行 |
| `created_at` | 评估时间 |

`eligible_for_next_gate` 只表示本次策略和元数据检查通过，**不代表**授权已齐全、文件已存在、分享可用或可以发布。A1 中它仍不触发任何外部动作。

### 3.3 聚合例外

只聚合**采集原评估**中会改变下一步处置的原因。`resource_review_cases` 表示一次发生周期，`resource_review_case_members` 按 `(case_id, assessment_id)` 唯一，存候选 ID，通过外键校验归属。结果行可命中多个不同原因；一个原因只挂一次。影响数为该周期 `COUNT(DISTINCT candidate_id)`，不是消息数、命中次数或实时待审核数。详情按候选展示该周期最新的证据和当前输入是否已变化；原证据不覆盖。

**键格式**：`case_key = sha256:` 加以下固定顺序数组的 UTF-8 紧凑 JSON 的 SHA-256 小写十六进制。UUID 为小写带连字符，策略缺失用 JSON `null`，枚举按表中大小写。用服务端生成的范围，不接收客户端自由文本、时间、规则说明、链接或提取码做键。

```text
["v1", "default", sourceId, policyRevisionId, reasonCode, action, scopeKind, scopeId]
```

| 原因 | `action` | `scopeKind` / `scopeId` | 处置 |
| --- | --- | --- | --- |
| `POLICY_MISSING` | `all` | `source` / 来源 UUID | 一条来源配置项，不按动作重复派单 |
| `ACTION_UNSET`（缺项）、`REVIEW_REQUIRED`（显式 review）、`EVIDENCE_MISSING`（含范围不符）、`EVIDENCE_EXPIRED` | 实际动作名 | `source` / 来源 UUID | 同来源同策略每动作每原因一个案例 |
| `SHARE_CODE_CONFLICT` | `copy` | `candidate` / 候选 UUID | 仅同候选聚合；同链接不合并不同作品 |
| `OUT_OF_SCOPE`、`ACTION_DENIED`、`DESCRIPTION_MISSING` | 按动作记录 | 不建案例 | 前两项停止对应动作，最后一项只提示 |

**并发和周期**：为 `open` / `snoozed` 建 `case_key` 部分唯一索引，另有 `UNIQUE(case_key, cycle)`。按键升序串行化同键写入和人工关闭（同一事务级 advisory lock，再锁案例行）。首次 `cycle=1`；活动期间仅新增成员成功才更新末次时间并递增 `version`，暂缓不因新成员提前解除。到 `until` 自动按 `open` 展示，下一次更新时按已到期处理。每次处置在 `resource_review_case_events` 追加前后状态、版本、操作者、原因、时间和请求 ID。

`resolved` / `dismissed` 均为该周期终态；新原评估再命中同键才新建 `cycle+1`，`reopened_from_id` 指向上一周期。重复处理同一原评估不得跨周期重挂（成员另加 `UNIQUE(case_key, assessment_id)` 并校验案例键）。新策略用新键；旧策略案例标记非当前绑定，默认待决策视图只计当前绑定下未暂缓的活动周期，历史可查。人工操作只作用于所见版本的这一周期，不批准候选、不改变授权。与采集并发时，先增加成员则旧版关闭返回 409，先关闭则新命中另开周期。

## 4. 状态与重试约定

### 4.1 影子评估

没有独立排队状态。一次采集提交后要么没有命中试点，要么快照、原评估和必要案例同时可见。查询只取最新原修订，再比对采集指纹和三层开关版本；任一不同只展示为历史建议，不向前查找碰巧同摘要的结果。保存策略、暂停、回放均不重写历史。缺快照不等于评估通过。

汇总只看试点需要的 `analyzeLocal` 和 `copy`：明确禁止或超范围优先 `blocked`，否则任一缺证据、未配置或冲突为 `needs_review`，其余为 `eligible_for_next_gate`。必要动作已被禁止时不再派无意义的缺项工单；未试点动作标 `not_applicable`，缺简介只提示。无策略只报 `POLICY_MISSING`；本地分析未放行时不检查链接；缺少可支持的分享路径按 `OUT_OF_SCOPE` 停止，不把 `copy` 建议解释为可下载证明。决策摘要、逐动作结果和原因码排序须确定，回放比较不含数据库 ID、批次号和写入时间。

### 4.2 有副作用的任务

下面是**业务语义**，不是通用数据库枚举。禁止把下表直接写入各表 `state` / `status`。按阶段分工：

| 阶段 | 表和职责 | 是否扩展 |
| --- | --- | --- |
| A1 | §3 的专用记录和 §5 请求台账；同步评估和有限回放不领取任务 | 不改 `transfer_tasks`、`resource_distribution_*`、`resource_publish_queue` 或 `resource_halo_publish_outbox` 及其触发器、索引和 worker |
| A2 网盘 | [分发 worker](../backend/src/services/resource/distributionWorker.ts) 使用 `transfer_tasks` 的 `source_type=resource_distribution`、`lease_token`、`execution_generation` 和过期时间；`resource_distribution_targets.state` 承载 `UNKNOWN_REQUIRES_RECONCILIATION`，非 `transfer_tasks.status` | 复用已有逐文件记录；真实账号上线前补足远端证据、对账次数上限与停止调度标记，关联运维案例。不是 A1 迁移 |
| A3 Halo | [发布 Outbox](../backend/src/db/migrations/2026121404_halo_publish_outbox.sql) 独立保管不可变快照、幂等键、`attempts`、可领取时间和租约；只用 `pending / processing / succeeded / failed / dead / superseded` | 版本绑定、远端回读和对账阻塞记录另行扩展。未知时按事件 ID 持久化阻塞，领取、租约回收、人工重试和重新入队均须检查；先回读再决定是否重发。不得当普通 `failed` 自动重投 |

现有 [Halo worker 领取逻辑](../backend/src/services/resource/haloPublishOutbox.ts) 会回收过期 `processing`。A3 必须在外呼前落发送意图，已发送但未确认的过期租约也进入对账分支。`unknown`、`manual_review` 不写进 Outbox，不修改旧快照；撤回生成独立的更高版本事件，不经过网盘任务表。没有这些扩展前不能宣称已支持未知结果恢复。

| 状态 | 含义 | 自动动作 |
| --- | --- | --- |
| `pending` | 等待可执行 | 到期后领取 |
| `running` | 当前租约持有者执行中 | 定期检查取消、暂停和版本 |
| `retry_wait` | 明确可重试失败 | 有上限的指数退避；尊重 Provider 限流时间 |
| `unknown` | 远端结果不能确认 | 先查操作回执或目标清单，不重发写操作 |
| `manual_review` | 对账仍无法定论或数据冲突 | 暂停该操作，展示证据和影响范围 |
| `succeeded` | 有远端确认且通过本地验证 | 进入下一道独立门禁 |
| `failed` | 明确不可重试失败 | 关闭当前尝试，保留可人工重建入口 |
| `cancelled` | 用户取消或版本已过期 | 不再产生新副作用；执行暂停只阻止新写，不等于取消或撤回已完成操作 |

租约过期只允许新 worker 接手**检查和对账**。旧租约写入必须被拒绝。若远端不能查询某操作且目标清单也无法证明结果，状态保持 `manual_review`，不切换账号或传输模式重做。

### 4.3 Halo 发布绑定

每个站点和资源主档绑定一个单调递增的 `publishRevision`。相同版本、相同摘要返回原回执；相同版本、不同摘要冲突；低版本拒绝。发布变更、来源隐藏和撤回均保留版本水位。Halo 管理员锁定的字段与人工下架状态优先于自动同步。

## 5. 服务端接口

本节只定义拟新增的 TG Vault 管理接口，不改变现有审核接口。沿用 [`requireAuth`](../backend/src/routes/auth.ts)（未初始化 428、未登录或过期 401）和 `Cache-Control: no-store`。现有 Web 会话仅能证明共享管理身份，A1 由服务端记 `actor=web-admin`，不声称可追溯到个人；不接受请求体声明身份，不记录会话令牌。未获管理授权 403。细粒度个人审计是开放多人写权限前置条件。

### 5.1 查询与预览

路径均以 `/api` 开头。列表用 `limit`（默认 20，1–100）、`offset`（默认 0，0–1,000,000），按创建时间、UUID 倒序，返回 `{items,total,limit,offset}`。查询只返回脱敏证据和内部引用，不返回正文、分享信息、凭据或授权材料原文。预览、回放按 §3.1 同样锁定开关头至事务结束；没有当前本地分析权限返回 403，已暂停返回 409。原样本缺字段时预览计入证据不足，不从当前候选补取。

| 方法与路径（省略 `/api`） | 参数与成功响应（200） |
| --- | --- |
| `GET /resource-sources/:id/automation-policy` | 策略历史分页，附 `latestRevision`、`boundPolicyRevisionId`、`gates`（三层键、模式、版本和来源水位） |
| `GET /resource-automation/gates` | 按 `scopeKey` 查询当前头及事件历史分页（开关版本倒序） |
| `GET /resource-shadow-assessments` | 可选 `sourceId,candidateId,summary,reasonCode,from,to,replayBatchId`；时间左闭右开；默认只列原评估，指定批次只列该批。项含 `id,sourceRevisionId,candidateId,policyRevisionId,evaluatorVersion,summary,actionResults,evidence,createdAt`，另附 `replayBatchId` 和 `isCurrent`（回放恒为 false） |
| `GET /resource-review-cases` | 可选 `sourceId,reasonCode,state,currentOnly`，`currentOnly` 默认 true；项含 `id,cycle,version,state,reasonCode,action,affectedCount,firstSeenAt,lastSeenAt,until,reopenedFromId` |
| `GET /resource-review-cases/:id` | 案例详情、当前版本及成员分页，附历史处置记录引用 |
| `POST /resource-sources/:id/automation-policy/preview` | `{policy,sourceRevisionIds}`，只用本来源已有脱敏快照；返回 `{sampleCount,summaryCounts,reasonCounts,insufficientCount}`，证据不足不猜测。不落库、不需幂等键，无快照时页面显示“暂无样本”，不得扫候选表替代 |

### 5.2 写请求与返回

只收 JSON 对象，拒绝未知字段、跨来源引用、空数组、重复 ID、非整数版本。`expected*` 为非负安全整数，ID 为 UUID；时间用带 `Z` 的 UTC RFC 3339，最多三位小数，`reason` 为去空白后 1–200 字的非敏感说明。`sourceRevisionIds` 限同一来源 1–50 个不同快照，按集合处理。下表字段除注明外必填。

| POST 路径（省略 `/api`） | 请求体 | 成功响应 |
| --- | --- | --- |
| `/resource-sources/:id/automation-policy` | `{expectedRevision,policy,reason}`；保存不启用 | 201 `{policyRevisionId,revision}` |
| `/resource-automation/gates` | `{scopeKey,expectedGateVersion,mode,reason}`；仅来源切到 `shadow` 时额外必填 `policyRevisionId`（可为 null）、`afterMessageId`（非负整数）。统一代替旧稿 `/:revision/shadow` | 201 `{scopeKey,gateVersion,mode,policyRevisionId,afterMessageId}`，不适用值为 null |
| `/resource-shadow-assessments/replay` | `{sourceId,sourceRevisionIds,reason}`；不接受策略、模型或评估器覆盖 | 201 `{replayBatchId,count,assessmentIds}`，按快照 ID 升序对应 |
| `/resource-review-cases/:id/resolve` | `{expectedVersion,decision,reason}`；`decision` 为 `resolve`、`dismiss`、`snooze`，仅暂缓必填 `until`（未来且不超过 30 天） | 200 `{id,cycle,state,version,until}`，仅活动周期可操作 |

`policy` 结构如下。`resourceTypes` 限不重复的 `影视、课程、游戏、小说、软件、通用资源`；`actions` 仅允许 §3.1 键值，显式 `review` 和缺项均不放行。`rightsEvidence` 可为 `null`，非空时 `ref` 为材料版本 UUID，`actions` 为上述动作名的非空去重集合。两个时间区间均须起点早于终点，评估取交集。示例只展示输入结构，不是授权证明。

```json
{
  "scope": {"siteKey":"default","resourceTypes":["课程"],"validFrom":"2026-12-01T00:00:00Z","validUntil":"2027-01-01T00:00:00Z"},
  "actions": {"analyzeLocal":"allow","copy":"review","redistribute":"deny"},
  "rightsEvidence": {"ref":"12345678-1234-4123-8123-123456789abc","actions":["analyzeLocal"],"validFrom":"2026-12-01T00:00:00Z","validUntil":"2027-01-01T00:00:00Z"}
}
```

### 5.3 幂等、并发和错误

1. 写请求必带 `Idempotency-Key`（UUID，每次业务意图一个，重试沿用）。每次 HTTP 尝试由服务端生成 `X-Request-Id`，它不参与幂等。鉴权及静态格式校验先于查重，动态门禁、版本和时间检查在查重之后，避免成功重试因版本已递增而报冲突。
2. `resource_automation_requests` 唯一 `(actor,idempotency_key)`，存首个请求 ID、方法、规范路径（含目标 ID）、请求摘要、响应状态、脱敏响应 JSON 和提交时间。摘要为规范化 `[method,path,body]` 紧凑 UTF-8 JSON 的 SHA-256；对象键递归排序，UUID 小写，集合升序，时间统一到 UTC 毫秒，包含预期版本和理由，不含请求头。A1 不自动清理已提交键，禁止按日复用。
3. 一个事务内先占键（唯一索引，冲突等待后重读），再锁定业务对象、校验并写业务和回执。同键同摘要返回原状态及正文，附 `Idempotency-Replayed: true`，不重复执行；异摘要即使换路径也返回 409。失败全事务回滚，不缓存失败；锁等待超时返回 503，同键可重试。断线后必须用原键确认，不能另发新键试探。
4. 业务错误格式 `{error,code,requestId,retryable}`，版本冲突另带 `currentVersion`。400 `INVALID_INPUT`（含缺键、超限），403 `FORBIDDEN`，404 `NOT_FOUND`（含引用不属于该来源），409 `IDEMPOTENCY_CONFLICT`、`REVISION_CONFLICT`、`GATE_VERSION_CONFLICT`、`CASE_VERSION_CONFLICT`、`CASE_CLOSED`、`GATE_PAUSED`、`WATERMARK_REGRESSION` 或 `REPLAY_UNAVAILABLE`（已知修订的快照过期或评估器不可用），503 `LOCK_TIMEOUT`。仅 503 可自动重试；409 必须刷新或更正请求，不覆盖旧决定。认证中间件保留原 401/428 响应。

例如将来源 `12345678-1234-4123-8123-123456789abc` 从开关版本 2 切到影子观察，绑定修订 7 对应的 UUID。这里的 `expectedGateVersion` 是 **2 而不是 7**。以下为合同示例，不是当前可调用的接口。

```http
POST /api/resource-automation/gates HTTP/1.1
Content-Type: application/json
Idempotency-Key: 00000000-0000-4000-8000-000000000001

{"scopeKey":"source:12345678-1234-4123-8123-123456789abc","expectedGateVersion":2,"mode":"shadow","policyRevisionId":"00000000-0000-4000-8000-000000000007","afterMessageId":1200,"reason":"小文件试点"}
```

首个成功请求返回 201 和 `gateVersion: 3`。相同请求原键重试仍返回 201 和版本 3；原键改水位返回 `IDEMPOTENCY_CONFLICT`；新键仍提交版本 2 返回 409：

```json
{"error":"开关已变化，请刷新后确认","code":"GATE_VERSION_CONFLICT","requestId":"00000000-0000-4000-8000-000000000003","retryable":false,"currentVersion":3}
```

## 6. AI 调用契约

AI 接入在 A1 之后单独交付。服务端只发送策略明确允许的数据字段；先替换分享 URL、提取码、用户名、联系方式和文件 ID，再依据字段来源最小化输入。不得发送原始二进制、登录 Cookie、Telegram session、网盘令牌或 Halo API Key。

模型仅返回带 JSON Schema 约束的事实建议：字段值、证据片段索引、缺失字段、冲突和 `abstain` 原因。服务端验证证据确实存在、数值和枚举合法、没有秘密或站外链接泄漏。无法解析、超时、预算耗尽或证据不匹配都不放行，只记原因并按策略等待或交人工。

模型不拥有写工具。批准发布、修改权限或删除内容的操作必须由独立规则服务根据版本化策略执行；模型输出不能覆盖人工锁、授权状态、当前资产版本或站点发布状态。

## 7. 管理页面

沿用现有「资源审核」页面和共享筛选、状态样式，不增加独立菜单堆叠。页面逐阶段开放对应区块：

| 页面区域 | 默认展示 | 运营者操作 |
| --- | --- | --- |
| 资源概览 | 24 小时采集数、影子评估数、阻塞原因数、待决策数、最老未解决时间 | 按来源和原因下钻；暂停新自动动作 |
| 资源列表 | 当前审核状态、来源、输入修订、评估摘要和已发布版本 | 查看原文/证据、刷新、进入详情；影子建议不能替代现有审核按钮 |
| 来源策略抽屉 | 当前修订、覆盖资源范围、动作权限、授权有效期和每日预算 | 影响预览、保存为新修订、灰度启用影子模式、暂停或回滚 |
| 待决策队列 | 合并后的原因、影响候选数量、最近样本、自动处理进度和阻塞原因 | 保留/纠正/拆分/暂缓；说明本次决定还是提出新规则 |
| 系统异常 | 根因、关联任务、重试时间、远端是否未知、账号和磁盘影响 | 恢复账号、重试可安全重试任务、请求对账或转人工复核 |
| 单资源时间线 | 来源修订、人工编辑、评估、原件、处理资产、网盘回执、Halo 回读 | 锁字段、冻结资源、撤回或恢复；恢复必须创建新版本 |

影子评估页显示“建议结果”和“依据”，不显示可误认为已发布的成功标记。影响大量历史记录的操作必须在确认框中展示数量、范围、策略版本和回滚方式。

## 8. 阶段和验收

| 阶段 | 开发范围 | 验收完成条件 | 停止条件 |
| --- | --- | --- | --- |
| A0 基线 | 只读现状 SQL、基线快照、行为调研 | 查询只返回汇总；无历史写入；数据口径注明时间 | 查询可能暴露正文、链接、密码或用户信息 |
| A1 影子评估 | 输入/策略版本、确定性评估、分页查询、案例聚合、现有页面展示与管理操作 | 默认关闭；同键幂等、新批次留历史；通过 §8.1 的业务隔离对照 | 影子逻辑额外修改业务数据、触发网盘或 Halo，或命中试点后出现半提交 |
| A2 AI 与网盘私有验证 | 脱敏模型提取；真实授权来源；一个目标账号的小文件转存、清单和分享回读 | 在隔离账号验证过期登录、限流、超时成功、容量不足、进程重启；未知结果不重复写；模型故障不放行 | 无法确认授权、官方操作方式或远端实际结果 |
| A3 隔离站闭环 | Halo 版本拒旧、字段锁、来源隐藏、撤回、用户路径回读 | 注入旧版本迟到、站长修改、撤回后重放、最后来源失效；所有结果可回读并可补偿 | Halo 不能原子比较版本或不能确认撤回状态 |
| A4 小流量 | 一个新数据来源和一个资源类型，限定每日数量与预算 | 达到批准的抽样门槛；记录唯一可下载交付率、误自动放行、遗漏率、人工分钟和单位成本；一键暂停和回滚可用 | 任一严重错配、未经授权分发、源链接泄漏或人工下架被覆盖 |
| A5 扩展 | 更多来源、目标、分片续传、大文件和可选广告加工 | 每个动作单独灰度；新来源不自动继承许可；备份恢复和补偿操作通过演练 | 账号、磁盘、模型费用或人工队列超过预算 |

### 8.1 A1 隔离验收矩阵

以下是待实现的测试要求，不是测试报告。使用隔离 PostgreSQL 16，关闭外部 worker，使用合成输入。先运行现有 `candidateReviewDbTest.ts`，再按下表增加测试。断言不得仅比较行数。

| 场景与操作 | 必须观察到的结果 |
| --- | --- |
| 同一消息拆三条，在第二条分别注入快照、评估和案例写失败；另测末条提交后、资源游标更新前崩溃 | 前者只有第一条提交，第二条原文和候选也回滚；后者三条均提交。游标均未前移，重试后恰好三组快照和原评估，成员不重复，游标才前移 |
| 并发提交相同输入、仅浏览量变化、A→B→A、人工编辑后回放、历史缺指纹 | 相同输入和遥测不追加；A→B→A 三个修订，回放按原快照复算；缺快照的历史项不回填、不重采 |
| 三层任一关闭、消息等于水位、绑定 null、过期、动作缺项、拒绝、提示注入、切换及回退、暂停与采集竞争 | 关闭或水位内无评估；显式空绑定每来源一个配置案例；禁止/缺证据不放行。快照、日志、响应无诱饵链接和提取码。旧开关版本可追溯，暂停提交后无旧门禁新写入 |
| 相同回放请求双击、提交后断线重试、同键换体、新键重放、批中一项失败 | 依次为同批次、原回执、409、新批次、整批回滚；原结果及案例统计始终不变。批量 0、51、跨来源、未登录均拒绝 |
| 两候选同根因并发命中、重复成员、关闭与新成员竞争、关闭后再次命中 | 一个活动周期，两个不同候选；重复不增版本；按 §3.3 返回冲突或新周期；历史周期成员不被重写 |
| 单独执行策略、预览、回放和案例处置 | 比较业务表全行前后快照，含 `resource_candidates`、`resource_raw_contents`、`resource_reviews`、资产与分发各表、`transfer_tasks`、两套发布表。测试角色撤销这些表的写权限；对 `resource_halo_publish_outbox` 再禁读，操作仍成功 |
| 采集对照：两份相同夹具分别关/开影子，覆盖新建、重复、已批准候选变更，预置待投递、失败及成功事件 | 排除随机 ID 和墙钟时间后，所有原业务变化一致。变更重采本就可能使待投递事件 `superseded`，不能误报。用测试触发器比较 Outbox 写入类型、次数、目标和前后值，回放及新建零写入；影子模块不得导入投递、分发或外部客户端，外呼计数为零 |

前端检查桌面与窄屏、空结果、分页、错误提示、键盘关闭及中英俄文案；409 保留用户输入，展示最新版本并要求重新确认。验证摘要标签与实际审核状态分栏，重放不能点亮“已通过”或“已发布”。

## 9. 仍需现场确认的生产事实

以下事实不会阻塞 A1，但进入真实账号或正式发布前必须取得证据并写入验收记录：

1. 来源权利人和允许的取得、修改、广告植入、地域、期限及再分发范围。
2. 目标网盘允许采用的官方接口或自动化方式、账号配额、限流规则和操作回执能力。
3. 现有 Halo 插件能否实现原子版本比较、字段锁、单来源隐藏、最终撤回以及匿名/登录用户路径测试。
4. 实际 AI 服务的输入保留、训练用途、地域、费用、超时、JSON 结构化输出和删除能力；如不满足要求，先使用本地规则。
5. 物理机可用磁盘和备份空间、可承受的并发与单日人工复核预算。

未拿到这些事实时，界面和任务只能标记为“待验证”，不能把模拟 Provider 的结果标成真实网盘验收通过。

## 10. 相关资料

- [自动运营设计](ai-operations-design.md)：业务目标、权利门禁、资源身份、AI 数据边界和初始风险门槛。
- [自动化参考评审](automation-reference-review.md)：MoviePilot 和其他开源项目的固定版本、借鉴点与边界。
- [多网盘分发实现规格](multi-pan-distribution-implementation-spec.md)：Provider、任务、文件清单和分发验收。
- [Halo 接入计划](halo-integration-plan.md)：插件模型、接口、权限、发布及下载。
- [企业级开发交接](enterprise-readiness-and-ai-handoff.md)：现有实现状态、部署、备份、恢复和安全边界。
