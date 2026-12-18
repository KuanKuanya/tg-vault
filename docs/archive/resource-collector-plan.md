# tg-vault 资源采集域二开计划

## 目标

在现有 `tg-vault` 的 Telegram 订阅、后台任务、文件索引和存储能力之上，增加资源采集域。采集域负责把 Telegram、网站、RSS、JSON 和手工导入的内容整理成资源候选，经过审核后交给 Halo 发布。

第一期优先实现 Telegram 来源，不新建第二套 Telegram 账号、下载队列或存储抽象。

## 复用现有能力

| 现有能力 | 复用方式 |
| --- | --- |
| `telegram_channel_subscriptions` | 作为 Telegram 持续采集来源配置 |
| `telegram_background_jobs` | 作为频道扫描和下载执行层，资源任务通过关联 ID 追踪 |
| `telegram_download_items` | 作为消息媒体和媒体组的来源对象 |
| `files` | 作为归档文件索引，资源候选保存 `file_id` 引用 |
| `storage_accounts` | 作为归档目标存储 |
| 账号调度和 FloodWait 冷却 | 直接沿用现有 Telegram 运行时 |
| 广告过滤和文件类型过滤 | 作为候选生成前的过滤条件 |
| 迁移、租约和任务恢复 | 沿用现有数据库迁移和 worker 恢复机制 |

## 新增领域对象

### `resource_sources`

统一描述采集来源。Telegram 来源可以关联现有订阅，网站来源保存适配器配置，手工来源用于导入。

关键字段包括 `id`、`kind`、`name`、`enabled`、`config`、`schedule`、`last_run_at`、`last_error` 和 `created_by`。敏感配置单独加密保存，不进入普通日志。

### `resource_collection_tasks`

表示一次采集任务，保存来源、参数快照、状态、租约、统计、错误和时间。

状态建议为 `queued`、`running`、`paused`、`succeeded`、`failed`、`cancelled`。任务必须带 `request_id` 和稳定的幂等键，重试不能重复生成候选。

### `resource_raw_contents`

保存原始消息或页面快照的引用和摘要。Telegram 内容至少保存来源标识、频道标识、消息 ID、媒体组 ID、原始文本、媒体元数据和抓取时间。大文件和原始附件保存到现有文件或存储系统，不把二进制写入 PostgreSQL。

### `resource_candidates`

保存标准化后的资源草稿，包括标题、简介、封面、类型、分类建议、标签建议、年份、版本、平台、来源键、解析置信度和状态。

候选状态建议为 `draft`、`reviewing`、`approved`、`rejected`、`duplicate`、`published`、`publish_failed`。

### `resource_candidate_assets`

保存候选与 `files`、Telegram 消息或外部链接的关系。一个候选可以关联多个文件、封面和下载来源。

### `resource_reviews`

保存审核人、审核动作、修改摘要、拒绝原因和审核时间，确保标题、分类和下载来源的变更可追溯。

### `resource_halo_publish_outbox`

保存发往 Halo 的版本化发布快照、幂等键、尝试次数、错误码和返回的 Halo 资源名。旧 `resource_publish_queue` 只保留历史，不再写入。

## 适配器接口

建议定义统一接口，具体实现只负责读取和转换来源数据。

```ts
interface ResourceCollectorAdapter {
  readonly kind: string;
  collect(input: CollectionInput, context: CollectionContext): AsyncIterable<CollectedItem>;
}

interface CollectedItem {
  externalKey: string;
  rawContent: RawContent;
  assets: CollectedAsset[];
  source: SourceIdentity;
}
```

第一期实现 `TelegramCollectorAdapter`。后续再增加 `WebsiteCollectorAdapter`、`RssCollectorAdapter`、`JsonCollectorAdapter` 和 `ManualImportAdapter`。采集器不能直接写 Halo，也不能绕过候选和审核状态。

## Telegram 采集链路

```text
已有订阅或一次性来源
        ↓
现有频道扫描和媒体组聚合
        ↓
resource_raw_contents
        ↓
标题、封面、标签、网盘链接解析
        ↓
resource_candidates
        ↓
去重和统一审核（现行人工，后续策略分流）
        ↓
resource_halo_publish_outbox
        ↓
Halo 导入接口
```

Telegram 外部键使用 `telegram:{source_peer}:{message_id}`。媒体组需要使用稳定的媒体组键并保存成员消息 ID，避免一组文件被拆成多条资源。

解析器需要保留原始文本，并把推断结果和人工修改分开保存。自动解析失败不直接发布。后续按 [AI 自动运营设计](../ai-operations-design.md) 区分系统重试、来源暂停、自动跳过和人工决策，解析完整度不能当作模型审核可信度。

## 去重和更新

去重顺序如下：

1. 精确匹配来源类型和 `externalKey`。
2. 匹配规范化后的下载链接或文件指纹。
3. 标题、年份、版本和平台组合匹配。
4. 相似标题只生成“疑似重复”审核项，不自动合并。

资源更新需要生成候选版本，审核通过后再更新 Halo。历史发布记录不能被覆盖。

## 后端目录

```text
backend/src/
├── routes/
│   ├── resourceSources.ts
│   ├── resourceCollectionTasks.ts
│   ├── resourceCandidates.ts
│   └── resourcePublish.ts
├── services/resource/
│   ├── collector.ts
│   ├── adapters/
│   ├── normalizer.ts
│   ├── parser.ts
│   ├── deduplicator.ts
│   ├── reviewService.ts
│   ├── publishOutbox.ts
│   └── haloClient.ts
└── db/migrations/
    └── <timestamp>_resource_collection.sql
```

采集任务应该接入现有任务中心，复用现有的租约、暂停、恢复、取消、失败明细和重试表现。资源任务的领域状态需要和底层 Telegram 下载状态分开保存。

## 前端页面

第一期增加以下页面：

- 采集来源列表和配置
- 采集任务列表、进度和失败明细
- 待审核资源列表
- 资源候选编辑页
- 重复资源处理页
- 发布队列和同步日志

候选编辑页必须能查看原始消息、归档文件、解析字段、来源链接和历史审核记录。

## 测试计划

- 适配器契约测试，验证所有适配器输出同一标准对象。
- Telegram 文本、媒体组、网盘链接和提取码解析测试。
- 外部键、文件指纹和相似标题去重测试。
- 任务租约过期、重试和重复请求测试。
- 数据库迁移和索引测试。
- 候选审核状态流转测试。
- 发布队列失败重试和幂等测试。
- 使用合成消息完成 Telegram 到 Halo 的端到端联调。

## 分阶段执行

### A. 基础模型

- 增加迁移和查询类型。
- 增加来源、候选、原始内容和发布队列服务。
- 建立资源任务与现有 Telegram 任务的关联。

### B. Telegram 闭环

- 从现有订阅生成原始内容。
- 完成标题、封面、网盘链接和附件解析。
- 完成候选审核和重复判断。

### C. Halo 发布

- 接入 Halo 导入接口。
- 支持创建、更新、失败重试和发布记录。
- 完成一条资源从 Telegram 到用户端的验证。

### D. 其他来源

- 增加 RSS、JSON 和网站适配器。
- 增加定时采集和来源健康检查。
- 增加批量审核和批量发布。
