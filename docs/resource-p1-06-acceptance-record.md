# P1-06 真实环境联合验收记录

本记录登记「单真实网盘、隔离 Halo、真实 Ollama」联合验收的实跑证据、过程中暴露的组合缺陷、
已修复项与仍未闭环项。所有结论均来自真实环境的实际调用结果，不含推断。

## 1. 验收环境

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| Halo 站点 | `http://127.0.0.1:8090`（容器 `halo-fork-mysql`） | 真实站点，MySQL 8.0，用户 `tgvault` + 角色 `tgvault-halo-sync` |
| Halo 插件 | `halo-plugin-resource-download` 0.1.0 | 本轮重建并部署（原 jar 缺 `PublicationEndpoint`） |
| TG Vault 后端 | `http://127.0.0.1:51948`（`tgvault_dev` 库） | 生产构建 `dist/index.js` |
| TG Vault 前端 | `http://127.0.0.1:5178` | dev server |
| Ollama | `http://127.0.0.1:11434` | `qwen3.5:9b`（文本）、`qwen3-vl:8b-instruct`（视觉） |
| 真实网盘 | 夸克「卡布奇诺」、百度「小宽宽呦」 | `identify` 实调成功，凭据有效 |

## 2. 本轮暴露并修复的组合缺陷

这批缺陷单看每个模块都有实现，组合起来必然失败。

| # | 现象 | 根因 | 修复 |
| --- | --- | --- | --- |
| 1 | `/publication-capabilities` 返回 Halo 登录页 HTML | 部署的插件 jar 是发布协议之前的旧构建，根本没有 `PublicationEndpoint` | 重建插件 jar 并部署；备份 `resource-download-0.1.0.jar.bak` 保留 |
| 2 | 能力闸门恒定拒绝自动发布 | 插件上报 `supportsManualUnpublishProtection`，TG Vault 读 `supportsManualUnpublishedProtection`，恒为 false | `parseCapabilities` 同时接受两种拼写（两种都缺失时仍按不支持处理） |
| 3 | 发布请求被 302 重定向到登录页 | Halo 的 `/apis/**` 受平台鉴权保护，只带服务凭据到不了插件端点 | 客户端补发站点平台令牌；登录重定向单独识别为 `AUTH_REQUIRED` |
| 4 | 命令体缺 `expectedRemoteVersion`，插件 400 | TG Vault 把期望令牌当可选，插件必填且要求与远端当前值完全一致 | 创建发布意图前先回读远端绑定，令牌进入命令体并纳入摘要 |
| 5 | 远端从未受理的命令永远卡死 | 核验器把「远端无该版本收据(404)」当成读不出来 → 恒判证据不足 → 自身 open 阻塞又挡住重发 | 404 判为确定未受理（`REMOTE_COMMAND_NOT_ACCEPTED`），允许重发；网络/5xx 仍证据不足 |
| 6 | 绑定视图与命令路径算出的远端令牌不一致 | 绑定 `spec.resourceName` 为空时，读取路径不派生资源条目名，命令路径却派生 → 必然 409 | 导入后回填远端锚点（文章名 + 资源条目名），两侧口径一致 |

> 缺陷 6 的长期修法在插件侧：`liveRemoteVersion` 应与命令路径用同一套名称解析；
> 且 TG Vault 需要在导入成功后自动预置 Halo 侧绑定（插件当前不创建绑定，RBAC 也不允许创建）。

## 3. 实跑证据（真实 Halo）

1. **能力查询**：带平台令牌 + 服务令牌 → `GET /apis/api.resource.halo.run/v1alpha1/publication-capabilities`
   返回 200 JSON，`protocolVersion=1`，6 个操作，`supportsConditionalUpdate / supportsManualUnpublishProtection /
   supportsDownloadDisable / supportsReadback / supportsSourceRemoval` 全为 true。
   经 TG Vault 客户端解析后 `evaluateCapabilities(PUBLISH) = {allowed: true, reasonCodes: []}`。

2. **真实导入**：`POST /apis/api.resource.halo.run/v1alpha1/resources/import` → 201，
   插件真实创建资源条目 `resource-import-external-9e7517e1…`。

3. **发布意图**：`POST /api/resource-publication/bindings/{id}/intents` → 201，
   载荷含 `expectedRemoteVersion`（远端当前令牌），摘要 `sha256:44a19d61…`。

4. **命令下发与回读**（发布版本 3，`DISABLE_DOWNLOAD`）：事件一次成功，两步台账均 `succeeded`
   （远端步骤 `done`）。

   | 三要素 | 远端回报 | 本地期望 | 结论 |
   | --- | --- | --- | --- |
   | 版本 | `appliedRevision = 3` | `publishRevision = 3` | 一致 |
   | 摘要 | `appliedDigest = sha256:44a19d61…` | `sha256:44a19d61…` | 完全一致 |
   | 曝光 | `downloadEnabled = false`（`visible = PUBLIC`） | 收缩曝光 | 符合 |

   本地绑定水位同步推进：`publish_revision = 3`、`applied_revision = 3`、`applied_digest` 与远端一致，
   `last_readback_result` 记录了远端文章名、资源条目名、`canonicalUrl`、`sourceDigest`、远端令牌等完整投影。

5. **对账闭环**：远端未受理的命令（404）经真实核验后判定未受理 → 阻塞解除 → 事件可重发，
   随后新发布版本一次下发成功。

## 4. 真实网盘环节：账号可用，但新建分享受网络阻断

- 夸克、百度两个真实账号 `identify` 均成功（真实凭据有效）。
- 通过 TG Vault 自带原生驱动新建真实分享时卡在夸克上传环节：当前夸克接口返回
  `upload_url = http://pds.quark.cn`（绝对地址），而仓库实现按阿里云 OSS 主机名形式拼装，
  判定 `Invalid upload endpoint`；本机到 `pds.quark.cn` 经代理返回 502/503，无法验证改写后的协议。
- 按「无证据不能当好证据」原则，**未提交未经验证的上传协议改写**；该处保持原实现并显式失败。
- 因此本轮 Halo 发布腿使用的入口为验收夹具素材，**真实网盘分享新建环节尚未实跑闭环**。

## 5. 仍未闭环项

| 项 | 状态 | 阻塞原因 |
| --- | --- | --- |
| 真实网盘新建分享 → 转存 → 分发 | 未跑通 | 夸克上传端点在本机不可达；协议改写无法验证 |
| Halo 侧发布绑定自动预置 | 手工完成 | 插件不创建绑定；RBAC 原先不允许 create/update（本轮已在插件角色补上） |
| 插件端命令返回 200 空响应体 | 待修 | 绑定的资源条目不存在时，插件 `resolveResource` 返回空 Mono，端点返回 200 空体（TG Vault 正确判为 INVALID_RESPONSE） |
| 读取路径与命令路径的远端令牌口径 | 手工规避 | 插件 `liveRemoteVersion` 未按命令路径派生资源条目名 |
