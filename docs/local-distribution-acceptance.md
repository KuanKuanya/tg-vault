# 本机隔离验收

测试站使用独立的 Compose 项目、PostgreSQL 16、数据卷和镜像名称。只有前端绑定 `127.0.0.1:47842`。数据库使用固定的本机测试配置，不要把这个 Compose 文件用于公网部署。不要在测试站填写真实网盘或 Telegram 凭据。

## 部署与复测

在 `tg-vault` 仓库根目录运行，需要 Docker Compose v2 或更新版本。首次构建会从镜像源和 npm 下载依赖。使用 `-p` 固定项目名，避免继承本机其他项目的名称。

```powershell
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml build backend frontend checks
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml up --no-build -d --wait
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml run --rm --no-deps checks
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml run --rm --no-deps demo
```

1. `db-migrate` 应以代码 0 退出，`postgres`、`backend`、`frontend` 应为 `healthy`。`checks` 运行离线测试和数据库测试，后者创建并清理随机数据库。
2. `demo` 生成两份样例：「双网盘模拟分发样例」含模拟百度远程复制和夸克中转上传的已有计划；「多文件处理验收样例」含已审核候选和三份索引文件，供手动操作。记下终端输出的 `Demo plan` UUID。重复执行不会重置处理进度。
3. 打开 [测试站](http://127.0.0.1:47842)，首次访问设置独立测试密码。进入[资源审核](http://127.0.0.1:47842/resource-candidates)，点「分发进度」，选择最近计划中的「双网盘模拟分发样例」，也可输入刚才的 UUID。计划应为 `READY_FOR_REVIEW`，两个目标均为 100%，分享健康状态均为 `READY`。
4. 关闭分发弹窗，确认页面提示「Halo 自动投递未启用」。点「发布」应显示「等待投递」，刷新仍保留；重复点击同一快照复用同一个事件，不应出现「已发布至 Halo」。失败事件可点「重试发布」，快照过期需核对后重新入队。
5. 重新执行 `up` 和 `demo`，应返回同一计划。上述已有计划使用脚本内存模拟账号，只保留任务与检查结果，不能实时巡检。要测试调度和分享检查，请使用下面的多文件样例。所有模拟分享使用 `.invalid` 域名，不可下载。
6. 在装有 FFmpeg、ffprobe 和后端开发依赖的环境中执行 `npm --prefix backend run test:media`，检查视频、音轨和广告插入位置。输出目录应支持硬链接。

## 多文件处理和后台分发

1. 在「资源审核」搜索「多文件处理验收样例」，打开「资源处理」。勾选 `guide.txt` 和 `promo.txt` 导入正文，不要同时导入 `自有说明.txt`。导入后自动打开「广告清洗」，也可直接切换到其他操作。
2. 广告清洗输入 `promo` 并预览，只勾选 `promo.txt`，确认隔离 1 项。原文件不被删除。
3. 在广告素材中单独登记 `自有说明.txt`，预览并确认植入。当前版本应包含正文和自有说明，不含 `promo.txt`。
4. 新建分发，勾选两个模拟账号并创建计划。等两个目标均为 100%，执行分享检查，确认状态为 `READY`。关闭弹窗后点击「发布」，预期仅为「等待投递」。

验收后端通过 `DISTRIBUTION_ACCEPTANCE_DEMO=true` 只调度指定的两个模拟账号，不允许同时启用 Halo 投递。模拟器读取本地文件校验哈希，在测试库 `pan_demo.receipts` 保存回执以便重启后对账，不保存远端文件副本。健康分享每 6 小时巡检，检查失败 10 分钟后复查；确认过期可自动重建，已撤销的分享不会自动恢复。

可选：运行下列命令，在随机临时库中复测导入、清洗、植入、分发和 Outbox 入队，不修改页面样例。

```powershell
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml run --rm --no-deps checks node --import tsx scripts/processing-smoke.ts
```

## 历史候选与自有分享（普通部署）

普通部署不启用 `DISTRIBUTION_ACCEPTANCE_DEMO`。此时「新建分发」用于人工登记，**不会替你登录、下载、转存或创建网盘分享**。隔离站的同一入口仍演示自动分发。首次验证选一条有授权的小资源，不要批量操作历史库。

1. 在「资源审核 → 查看详情」核对百度、夸克原分享和提取码。原分享仅供查阅，不是本站下载地址。展开「预览文案清洗」，核对标题与简介后应用、保存并通过审核。原文不改写。
2. 从原分享取得授权文件，在「资源处理」点「上传到本地并选中」，或选择本地索引。每批最多 100 个文件、共 64 MiB；核对相对路径后一次性导入。上传和导入是两步，关闭弹窗不会删除已上传的文件。压缩包要先解压，扫描不读取压缩包内部或视频内容。
3. 「广告清洗」可添加常见广告词，预览后仅勾选要隔离的文件。确认后创建新版本，不删除原件。按需登记自有广告素材，在「目录植入」预览并确认，或使用符合页面限制的视频片段合成。
4. 检查「当前文件」并下载成品 ZIP。仅支持当前已清洗或已植入的本地版本，最多 2,000 个文件、共 256 MiB。解压核对后，上传到自己的网盘并创建新分享。用其他会话确认链接、提取码与实际文件。
5. 「新建分发」填写百度、夸克各最多一条 `https://pan.baidu.com/s/<ID>` 或 `https://pan.quark.cn/s/<ID>`。四位提取码填在独立字段或 `?pwd=` 中，二选一。保存前核对账号、成品和授权。系统会阻止同一候选的已知原链，但无法证明其他链接的所有权、可用性或内容。
6. 关闭窗口，回列表点「发布」。人工核对有效期 24 小时，超时需重新核对保存、再提交。版本变更、撤回或替换会使旧的待投递事件失效；已在投递时不能替换。已发布的资源不会因过期或撤回自动下架，需在 Halo 和网盘分别处理。

## 发布开关与历史数据

本机验收 Compose 不启用投递。普通部署使用本次源码构建的后端镜像时，默认 `HALO_PUBLISH_ENABLED=false`。启用前先检查当前 Outbox 的积压；开启后会处理已有待投递和可重试事件。仅在独立联调环境配置 HTTPS 站点根地址 `HALO_ORIGIN`、平台服务令牌 `HALO_PLATFORM_TOKEN` 和独立插件令牌 `HALO_IMPORT_TOKEN`，设置 `HALO_PUBLISH_ENABLED=true` 并重建后端容器。缺少配置、令牌相同或地址不合规会阻止启动。禁止把实际令牌写进仓库；普通投递拒绝 `.invalid` 模拟来源。

后台按候选串行投递，临时错误自动退避，单轮最多 8 次。手动重试复核当前快照并重置本轮次数。关闭开关并重建后端容器可停止自动投递，不清空队列；已发出的请求不会被远端撤回。旧 `resource_publish_queue` 保留历史，只读、不自动补发。审核撤销和资产切换不会自动下架已在 Halo 发布的内容。

## 真实 Halo 插件与模拟网盘联调

在同级 `halo-plugin-resource-download` 仓库构建 `build/libs/plugin-resource-download-0.1.0.jar`。本机需已有 `halo-fork:2.28.0-snapshot`、`tg-vault-acceptance-backend:local` 和 `postgres:16-alpine` 镜像，以及 `tar`、Node.js 和后端开发依赖。运行下面的命令。

```powershell
Set-Location backend
node --import tsx scripts/halo-acceptance.ts
```

脚本启动无外部网络的临时 Halo H2 实例、PostgreSQL 和测试客户端。通过临时管理员申请 5 分钟有效的测试 PAT，并独立设置插件令牌。FFmpeg 将 1 秒广告插入 2 秒测试视频。客户端把 3 秒成片登记为本次测试的本地输入，模拟百度转存和夸克上传，创建两条健康分享，再由 Outbox 调用插件。首次导入应返回 201，重放返回 200，公开详情返回 200 且只展示来源元数据。脚本退出时删除这三个临时容器。测试站上的样例计划和数据不会发往 Halo。

该脚本通过实际 Halo 发布 worker 消费 Outbox，成片由脚本登记为新输入。随后再生成已清洗版本，以测试用的人工分享更新同一资源，检查公开详情只剩新来源且不返回链接和提取码。所有链接均为虚构测试值，不代表实际网盘与 Halo 已完成联合验收。

## 真实账号验收前提

- 百度的[分享服务接入指南](https://pan.baidu.com/union/doc/基础网盘服务/文件分享服务新/接入指南/)要求企业开发者开通对应权限，并完成应用授权。还需核实平台任务回执丢失后的对账方式。
- 夸克仍需确认官方开放接口、分享与上传能力以及测试应用授权。当前仓库没有可直接启用的真实网盘适配器。
- Halo 的隔离测试使用一次性管理员权限。生产前需验证服务账号的最小权限、来源版本拒绝策略、失效链接处置与长期运行表现。已有旧标识的资源还需建立与本地候选 UUID 的对应关系。

## 停止与恢复

```powershell
docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml down
```

此命令保留测试卷。再次执行 `up --no-build -d --wait` 可以恢复服务。不要附加 `-v`，除非确定要清空测试库和文件。需要排查时执行 `docker compose -p tg-vault-acceptance -f docker-compose.acceptance.yml ps -a`，再检查对应服务日志。

本轮恢复验证使用 `pg_dump -Fc` 导出测试库，`pg_restore --exit-on-error` 恢复到另一个空库。核对计划、两个目标、对应任务和分享状态，另将样例文件归档解压后与 `resource_assets.sha256` 对比。真实账号、远端文件恢复、Halo 版本回滚和生产备份仍需单独演练。
