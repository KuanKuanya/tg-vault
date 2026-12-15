# Halo 与 tg-vault 部署、数据库迁移和联调计划

本文用于指导 Halo 与 tg-vault 的并行部署、联调，以及 Halo 从 MySQL 8 迁移到 PostgreSQL 的最终切换。计划以当前项目的 Docker Compose 结构为基线，tg-vault 使用 PostgreSQL 16，Halo 在过渡期继续使用 MySQL 8。

## 1. 目标与边界

### 1.1 目标

- 先保持 Halo MySQL 8 和 tg-vault PostgreSQL 16 并行运行，降低一次性迁移风险。
- tg-vault 始终使用自己的 PostgreSQL 数据库和 `/data` 持久化目录。
- Halo 与 tg-vault 通过 HTTP/HTTPS API 联调，应用之间不直接读写对方数据库。
- 在完成演练、备份、数据核对和业务验收后，将 Halo 迁移到 PostgreSQL，并保留可执行的回滚路径。
- 全部操作可在维护窗口内重复执行，关键步骤有检查点、证据和负责人。

### 1.2 数据所有权

| 数据 | 过渡期所有者 | 最终所有者 | 迁移方式 |
| --- | --- | --- | --- |
| Halo 文章、用户、设置、附件索引 | Halo MySQL 8 | Halo PostgreSQL | 使用当前 Halo 版本支持的官方迁移工具或经验证的迁移脚本 |
| tg-vault 用户、会话、存储配置、任务状态 | tg-vault PostgreSQL 16 | tg-vault PostgreSQL 16 | 保持原数据库和 `DB_PASSWORD`，按 tg-vault 迁移流程升级 |
| tg-vault 本地文件、缩略图、预览、分片、内部密钥 | tg-vault `/data` | tg-vault `/data` | 文件系统或 Docker volume 备份恢复，不能只迁移数据库 |
| Halo 上传文件 | Halo 文件存储 | Halo 文件存储 | 按 Halo 的文件存储配置单独备份和校验 |
| API 凭证、OAuth 密钥、Telegram 凭证 | 对应应用 | 对应应用 | 使用密钥清单和安全传递方式迁移，禁止写入 Git |

禁止建立 Halo 与 tg-vault 之间的共享表、跨库外键或双向数据库写入。跨系统数据需要同步时，使用 API、Webhook 或明确的单向同步任务，并记录幂等键和失败重试状态。

## 2. 当前部署基线

### 2.1 tg-vault

当前 Compose 文件包含以下关键服务。

- `postgres` 使用 PostgreSQL 16 镜像，数据库名和用户均为 `tgvault`。
- `db-migrate` 独立执行数据库迁移，成功后 `backend` 才启动。
- `backend` 通过 `postgres:5432` 连接数据库，默认宿主机 API 端口为 `51947`。
- `frontend` 使用宿主机回环地址发布 Web 端口 `47832`。
- `file-storage` 和 `postgres-data` 为持久化数据卷。
- 后端健康检查使用 `/readyz`，存活检查使用 `/livez`。
- Docker 网络名为 `tg-vault-network`，数据库没有发布到宿主机端口。

部署或升级前执行以下检查。

```bash
cd /opt/tg-vault
docker compose config --quiet
docker compose ps --all
docker compose logs --tail=100 postgres db-migrate backend
curl -fsS http://127.0.0.1:51947/livez
curl -fsS http://127.0.0.1:51947/readyz
```

### 2.2 Halo

在迁移前登记 Halo 的实际版本、部署方式、容器名、Compose 项目名、访问域名、MySQL 8 版本、字符集、排序规则、数据库名、数据库用户、附件目录和反向代理配置。文档中的 `<HALO_*>` 是待替换的现场值，不能直接作为生产配置。

至少确认以下信息。

- Halo 当前版本是否同时支持 MySQL 8 和 PostgreSQL，以及目标 PostgreSQL 版本是否在该版本的官方支持范围内。
- Halo 是否使用了自定义插件、主题或扩展表，迁移工具是否能处理这些表。
- MySQL 数据库的字符集、排序规则、时区、SQL 模式和存储引擎。
- Halo 附件是本地目录、对象存储还是其他外部存储。
- 是否有定时发布、评论、Webhook、搜索索引、缓存和后台任务。
- 反向代理是否把 `/api`、登录 Cookie、上传请求体和 WebSocket 或 SSE 请求正确转发。

## 3. 网络与安全设计

### 3.1 Docker 网络

过渡期采用两个独立的应用栈。

```text
外部用户
   |
反向代理 / HTTPS
   |-------------------- halo.example.com
   |-------------------- cloud.example.com
                         api.example.com

Halo Compose 项目
   halo-app ---- halo-mysql:3306

tg-vault Compose 项目
   frontend ---- backend ---- postgres:5432
```

执行规则如下。

1. Halo MySQL 8 只加入 Halo 自己的 Docker 网络，禁止对公网开放 3306。
2. tg-vault PostgreSQL 16 只加入 `tg-vault-network`，继续使用 Compose 服务名 `postgres` 连接。
3. 默认不把两个应用的内部网络互相连接。联调优先使用反向代理暴露的 HTTPS API 域名。
4. 如果必须使用容器内直连 API，在两个 Compose 项目中声明一个名称固定的外部网络，例如 `app-integration`，只将 Halo 应用容器和 tg-vault `backend` 加入该网络，数据库容器不加入。
5. 不通过宿主机暴露数据库端口来实现联调。临时开放管理端口时必须绑定 `127.0.0.1`，操作结束立即关闭。
6. 修改网络后执行 `docker network inspect`，确认只有预期容器加入网络，并核对容器内 DNS 解析和端口连通性。

示例检查命令如下，实际服务名按现场 Compose 配置替换。

```bash
docker network inspect tg-vault-network
docker network ls
docker compose exec backend getent hosts postgres
docker compose exec backend sh -c 'nc -vz postgres 5432'
```

### 3.2 密钥管理

分别建立 Halo 和 tg-vault 的密钥清单，记录名称、用途、保存位置、负责人、轮换日期和恢复方式。密钥值只存放在密码管理器、受限权限的 `.env` 或应用要求的 secrets 目录中。

tg-vault 至少保留以下值。

| 配置 | 用途 | 迁移要求 |
| --- | --- | --- |
| `DB_PASSWORD` | PostgreSQL 数据库密码 | 现有部署必须原值保留；密码含特殊字符时同步生成正确的 `DB_PASSWORD_URI` |
| `SESSION_SECRET` | 文件链接签名和 TOTP 加密 | 必须随原数据库和 `/data` 一起保留 |
| `STORAGE_CREDENTIALS_SECRET` | 存储及敏感配置加密 | 必须随原数据库和 `/data` 一起保留 |
| `TG_VAULT_SECRET_DIR` 下的文件 | 内部密钥和敏感状态 | 备份完整 `/data`，不得只备份数据库 |
| `TELEGRAM_*` | Telegram Bot、个人账号和代理 | 迁移期间保持原配置，日志中脱敏 |
| OAuth 客户端密钥 | 第三方登录和存储回调 | 切换域名时核对回调地址和密钥版本 |

Halo 的 MySQL 密码、PostgreSQL 密码、应用密钥、对象存储密钥和 OAuth 密钥单独登记。禁止把 Halo 的数据库密码写入 tg-vault 的 `DATABASE_URL`，也禁止在日志、工单或聊天中粘贴完整连接串。

### 3.3 环境变量基线

生产环境从受控模板生成 `.env`，不要直接修改仓库中的 `.env.example`。部署前将实际值与下表逐项核对。

| 范围 | 变量或配置 | 过渡期要求 | 最终要求 |
| --- | --- | --- | --- |
| tg-vault 地址 | `VITE_API_URL`、`CORS_ORIGIN`、`OAUTH_CALLBACK_BASE_URL`、`OAUTH_FRONTEND_ORIGIN` | 使用实际 HTTPS origin，不能带路径或末尾 `/` | 切换域名时保持不变，或在维护窗口内一起更新并验证 |
| tg-vault 数据库 | `DB_PASSWORD`、Compose 生成的 `DATABASE_URL` | 连接 `postgres:5432/tgvault` | 继续使用 tg-vault PostgreSQL 16 |
| tg-vault 数据与密钥 | `UPLOAD_DIR`、`THUMBNAIL_DIR`、`PREVIEW_DIR`、`CHUNK_DIR`、`TG_VAULT_SECRET_DIR` | 全部位于持久化 `/data` | 恢复时与数据库使用同一备份时间点 |
| tg-vault 安全 | `SESSION_SECRET`、`STORAGE_CREDENTIALS_SECRET`、`COOKIE_SECURE`、`TRUST_PROXY` | 复用原值，HTTPS 下保持安全 Cookie | 不因 Halo 迁移而重置 |
| Halo MySQL | `<HALO_DB_HOST>`、`<HALO_DB_PORT>`、`<HALO_DB_NAME>`、`<HALO_DB_USER>`、`<HALO_DB_PASSWORD>` | 保持现有连接，冻结迁移期间的变更 | 切换后改为经过演练的 PostgreSQL 连接 |
| Halo PostgreSQL | `<HALO_PG_HOST>`、`<HALO_PG_PORT>`、`<HALO_PG_NAME>`、`<HALO_PG_USER>`、`<HALO_PG_PASSWORD>` | 仅用于隔离演练和验证 | 切换后作为唯一 Halo 主库 |

环境变量变更后执行 `docker compose config --quiet`，同时检查容器实际环境和应用启动日志。不要用 `docker inspect` 或日志输出完整密钥。

## 4. 分阶段实施步骤

### 阶段 0：准备、盘点和冻结条件

**输出物**

- 一份包含版本、域名、容器、卷、数据库、附件和密钥责任人的清单。
- 一份当前数据量、表数量、附件大小、每日写入量和可接受停机时间的基线。
- 一份维护窗口、值班人员、回滚负责人和业务验收人的通讯录。

**步骤**

1. 确认 Halo 当前版本与目标 PostgreSQL 版本的官方兼容性。
2. 记录 Halo MySQL 8 的数据库大小、表清单、字符集、排序规则和最大表行数。
3. 记录 tg-vault PostgreSQL 16 的数据库大小、迁移版本、卷大小和 `/data` 文件数量。
4. 记录前端、API、Halo、对象存储、OAuth、Telegram 和反向代理的域名关系。
5. 统计现有后台任务，至少包括 Halo 定时发布、搜索索引、Webhook，tg-vault 上传、缩略图、Telegram 和存储同步任务。
6. 设定验收阈值，例如数据库导入成功率 100%、关键表行数差异为 0、附件抽样校验通过、核心 API 成功率 100%、无新增高优先级错误。
7. 确认所有维护人员可以访问备份目录、Docker 主机、数据库管理工具和日志平台。

**风险控制**

- 发现 Halo 版本或插件不支持目标 PostgreSQL 时暂停迁移，先升级或为该插件制定单独迁移方案。
- 发现附件目录未纳入备份时暂停，先补齐完整文件备份。
- 在没有完成恢复演练前，不安排正式停机迁移。

### 阶段 1：并行部署 tg-vault PostgreSQL 16

1. 准备独立的 tg-vault 主机目录、Docker volume 或绑定目录，确认磁盘剩余空间满足数据库、完整 `/data` 和备份临时空间需求。
2. 生成或保留 tg-vault `.env`，至少填写 `DB_PASSWORD`、`VITE_API_URL`、`CORS_ORIGIN` 和生产密钥。已有部署必须保留原 `DB_PASSWORD`、`SESSION_SECRET`、`STORAGE_CREDENTIALS_SECRET`。
3. 校验 Compose 配置并拉取固定版本镜像。

```bash
cd /opt/tg-vault
docker compose config --quiet
docker compose pull backend frontend db-migrate
docker compose up -d --no-build --pull never --wait
```

4. 验证 `postgres` 健康、`db-migrate` 成功、`backend` 就绪、`frontend` 可访问。
5. 通过反向代理配置 Web 和 API。生产环境建议使用同一主域下的 HTTPS origin，确保 Cookie、CORS 和 `Origin` 校验一致。
6. 限制首次管理员初始化入口，使用强密码创建管理员，再开放普通访问。
7. 记录镜像摘要、Compose 配置摘要、迁移日志和健康检查结果。

**阶段出口**

- tg-vault 的 `/livez` 和 `/readyz` 连续通过至少 3 次。
- Web 登录、管理员操作、上传、下载和存储探测通过。
- PostgreSQL 备份和 `/data` 备份已生成并完成校验。

### 阶段 2：Halo MySQL 8 与 tg-vault 的 API 联调

#### 2.1 联调原则

- 两个应用各自使用自己的数据库。
- API 调用使用稳定的 HTTPS 域名和专用服务账号或 Token。
- 服务间调用设置连接超时、读取超时、重试上限和幂等键。
- 重试只用于网络错误、连接重置和明确的 5xx。对 4xx 先修正请求或权限，不进行无界重试。
- API 响应中不得返回数据库密码、OAuth secret、Telegram session 或内部存储凭证。
- 联调日志记录请求 ID、接口、状态码、耗时和脱敏错误，禁止记录完整 Cookie、Authorization 和文件内容。

#### 2.2 联调顺序

1. **网络和 TLS**：从调用方容器验证 DNS、证书链、SNI、代理和目标端口。
2. **健康检查**：验证 Halo 健康接口和 tg-vault `/livez`、`/readyz`。
3. **认证**：使用专用账号验证登录、Token 或 Cookie 生命周期、权限拒绝和过期行为。
4. **只读接口**：先验证列表、详情、分页、筛选、状态码和响应字段类型。
5. **写入接口**：验证创建、更新、删除、重复请求、超时重试和幂等行为。
6. **文件接口**：验证上传、分片上传、断点续传、下载、范围请求、缩略图和大文件超时。
7. **异步任务**：验证任务提交、状态查询、失败重试、取消、清理和服务重启后的恢复。
8. **回调和事件**：验证 OAuth、Webhook、反向代理回调、签名校验和重复投递。
9. **异常场景**：临时停止目标 API、断开数据库、注入过期凭证，确认调用方能在超时后恢复且不重复写入。

#### 2.3 最小联调命令

```bash
curl -fsS https://api.example.com/livez
curl -fsS https://api.example.com/readyz
curl -fsS https://halo.example.com/actuator/health
docker compose exec backend getent hosts api.example.com halo.example.com
```

Halo 的健康接口路径以实际版本为准。如果版本没有公开健康接口，使用反向代理可访问性、应用日志和只读 API 组合验证。

#### 2.4 联调记录

每个接口记录以下字段。

| 字段 | 要求 |
| --- | --- |
| 调用方和被调用方 | 容器名、环境、域名 |
| 请求 | 方法、路径、必要 Header、请求体样例摘要 |
| 认证 | 服务账号或 Token 名称，不记录凭证值 |
| 预期结果 | 状态码、响应字段、业务状态 |
| 实际结果 | 状态码、耗时、请求 ID、日志位置 |
| 重试与幂等 | 最大重试次数、幂等键、重复调用结果 |
| 结论 | 通过、阻塞或需修复 |

### 阶段 3：数据库备份和恢复演练

#### 3.1 tg-vault 备份

tg-vault 的协调备份必须同时包含 PostgreSQL dump、完整文件存储和 `.env`。优先使用仓库已有脚本。

```bash
cd /opt/tg-vault
BACKUP_DIR=/srv/secure-backups ./deploy/backup.sh
./deploy/restore-verify.sh /srv/secure-backups/<timestamp>
```

备份目录应位于独立磁盘或受控对象存储，限制访问权限，开启加密和生命周期策略。备份完成后核对归档清单、校验和、数据库 dump 可读性、文件归档可解压性和备份时间点。

正式恢复时遵循 `deploy/DEPLOY.md` 的隔离恢复流程。恢复副本不得直接使用生产附件目录、生产 OAuth 回调或生产 Telegram 会话。隔离环境启动前关闭外部写入和后台同步。

#### 3.2 Halo MySQL 8 备份

在 Halo 维护窗口或低写入时段执行一致性备份。示例参数需按实际容器名、数据库名和版本调整。

```bash
docker exec <HALO_MYSQL_CONTAINER> sh -c \
  'mysqldump --single-transaction --routines --events --triggers --hex-blob \
  -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' \
  > /srv/secure-backups/<timestamp>/halo-mysql.sql
sha256sum /srv/secure-backups/<timestamp>/halo-mysql.sql \
  > /srv/secure-backups/<timestamp>/halo-mysql.sql.sha256
```

如果 Halo 使用的表包含非事务引擎，或备份包含大对象、插件表和外部附件索引，需按照 Halo 和 MySQL 版本的官方建议补充锁表或停写步骤。备份必须包含 Halo 附件目录或对象存储清单。

#### 3.3 Halo PostgreSQL 演练库

1. 创建独立的 PostgreSQL 目标实例或 Docker Compose 项目，使用不与生产冲突的数据库名、网络、卷和端口。
2. 仅导入 Halo MySQL 备份和附件副本，不连接生产域名，不发送真实 Webhook，不运行定时任务。
3. 使用当前 Halo 版本官方迁移命令或迁移工具完成 MySQL 8 到 PostgreSQL 的导入。
4. 记录迁移日志、失败表、字符转换、主键序列、索引、约束、插件表和附件引用。
5. 执行行数、抽样内容、时间字段、中文内容、富文本、用户权限、文章状态和附件链接核对。
6. 启动 Halo PostgreSQL 演练实例，执行登录、发文、编辑、发布、评论、搜索、附件上传和管理操作。
7. 重复至少两次演练，并记录导入耗时、停机估算和人工修复步骤。

**演练通过条件**

- 同一份输入备份可以重复导入，结果一致或差异有明确解释。
- 关键业务表行数与源库一致，允许差异的表有清单和负责人。
- 文章、用户、权限、设置、插件配置和附件引用抽样全部通过。
- 没有未解决的高优先级迁移错误。
- 迁移耗时、回滚耗时和备份恢复耗时满足维护窗口。

### 阶段 4：正式迁移 Halo 到 PostgreSQL

#### 4.1 切换前检查

1. 发布维护通知，明确开始时间、预计时长、暂停功能和回滚截止时间。
2. 提前降低 DNS TTL，并确认所有外部回调、OAuth、Webhook 和对象存储地址。
3. 完成 tg-vault 当日协调备份和 Halo MySQL 8 一致性备份。
4. 关闭 Halo 写入入口，停止发布、评论、后台任务、Webhook 消费和搜索索引写入。保留只读页面时，必须确认应用不会产生后台写入。
5. 记录源库行数、最大 ID、最后更新时间、附件数量和业务关键样本。
6. 关闭或隔离会修改 Halo 数据的插件和外部同步程序。
7. 验证 PostgreSQL 目标实例为空或处于本次演练确认的初始状态。

#### 4.2 迁移与切换

1. 使用正式维护窗口内生成的 Halo MySQL 备份执行迁移。
2. 保存完整迁移日志和命令输出摘要，遇到结构、编码、约束或插件错误立即暂停。
3. 执行序列、索引、约束、扩展、时区和排序规则检查。
4. 将 Halo 配置切换到 PostgreSQL 连接，使用独立的 PostgreSQL 用户和最小权限。
5. 仅启动一个 Halo 应用实例，避免旧 MySQL 实例和新 PostgreSQL 实例同时处理写入。
6. 先执行本机健康检查，再通过反向代理执行只读 API、管理员登录和文章预览检查。
7. 通过验收后开放发文、编辑、评论和附件上传，观察错误率、数据库连接、慢查询、任务队列和反向代理日志。
8. 在回滚窗口结束前保留 MySQL 原库、备份、原配置和旧容器，但禁止旧实例继续对外提供写入服务。

#### 4.3 迁移后核对

- Halo 首页、文章列表、文章详情、草稿、发布状态和分页结果正确。
- 管理员登录、普通用户权限、角色权限、密码重置和会话失效正确。
- 文章标题、正文、Markdown 或富文本、中文、Emoji、时区和发布时间正确。
- 主题、插件、菜单、标签、分类、设置和自定义字段正确。
- 附件列表、图片链接、下载链接和对象存储引用正确。
- 定时任务、搜索、Webhook、RSS 或其他订阅功能按计划恢复。
- MySQL 源库只读保留，PostgreSQL 目标库成为唯一写入源。

### 阶段 5：稳定观察和收尾

1. 观察至少一个完整业务高峰，重点查看 5xx、数据库连接耗尽、慢查询、锁等待、任务积压和附件失败。
2. 每日核对 Halo PostgreSQL 的备份、tg-vault PostgreSQL 的备份和 `/data` 备份。
3. 完成一次从 Halo PostgreSQL 和 tg-vault PostgreSQL 的隔离恢复演练。
4. 在回滚窗口结束后，按保留策略归档 Halo MySQL 原库和迁移证据，不立即删除。
5. 更新值班手册、环境变量清单、备份位置、恢复步骤和责任人。
6. 只有在业务负责人确认、恢复演练通过且保留期满足后，才安排清理旧 MySQL 容器和卷。

## 5. 回滚方案

### 5.1 触发条件

出现以下任一情况时暂停放量并评估回滚。

- Halo PostgreSQL 启动失败或健康检查持续不通过。
- 关键表数据缺失、乱码、权限错误或附件不可访问。
- 登录、发布、编辑、评论或关键 API 持续失败。
- 数据库锁等待、连接耗尽、错误率或延迟超过验收阈值。
- 插件、Webhook、搜索或定时任务产生不可接受的副作用。

### 5.2 切换前回滚

1. 维持 Halo 写入冻结，保留 PostgreSQL 目标库现场。
2. 恢复 Halo MySQL 容器、原配置和原附件引用。
3. 通过健康检查、只读业务和管理员操作验证 MySQL 恢复。
4. 切回反向代理或负载均衡到 Halo MySQL 实例。
5. 解除写入冻结，观察日志和业务指标。

### 5.3 切换后回滚

切换到 PostgreSQL 后一旦产生新写入，不能简单把流量切回 MySQL，否则会丢失 PostgreSQL 新数据。应按以下顺序处理。

1. 立即冻结 Halo 写入并保留 PostgreSQL 现场。
2. 判断是否能够在维护窗口内修复 PostgreSQL 问题。优先修复目标库，避免数据分叉。
3. 如果必须回退到 MySQL，先导出 PostgreSQL 切换后新增或修改的数据，形成单独的差异清单。
4. 由业务负责人决定差异数据的人工重放、暂不恢复或延后处理，并留下审计记录。
5. 仅在差异处理方案可接受且已验证时，恢复 MySQL、切回流量并解除冻结。

回滚不包括删除 PostgreSQL 目标库、删除 MySQL 原库、删除备份或覆盖生产附件目录。所有破坏性清理操作延后到回滚窗口结束后执行。

## 6. 风险控制表

| 风险 | 预防 | 发现信号 | 处理 |
| --- | --- | --- | --- |
| Halo 版本不支持目标 PostgreSQL | 迁移前核对官方兼容矩阵并完成演练 | 启动失败、迁移工具拒绝版本 | 暂停，升级 Halo 或调整目标版本 |
| MySQL 到 PostgreSQL 类型或编码差异 | 预演、字符集检查、关键字段抽样 | 乱码、时间偏移、布尔值或 JSON 异常 | 保留源库，修正映射后重新演练 |
| 插件表未迁移 | 盘点插件表并逐个验证 | 插件启动错误、设置丢失 | 禁用插件或编写独立迁移步骤 |
| 附件未同步 | 数据库和文件同一时间点备份 | 图片 404、下载失败 | 恢复对应附件并重新校验引用 |
| 两个数据库同时写入 | 写入冻结和单实例切换 | 数据计数分叉、重复事件 | 立即冻结，按差异方案处理 |
| 密钥变更导致不可解密 | 保留原 `.env` 和 `/data/secrets` | TOTP、存储凭证或签名失效 | 恢复原密钥，禁止随机替换 |
| Docker 网络暴露数据库 | 数据库不发布端口，审计网络成员 | 外部可连接 3306 或 5432 | 立即关闭端口并轮换暴露过的凭证 |
| 备份不可恢复 | 定期隔离恢复演练和校验和 | dump 损坏、归档缺文件 | 停止迁移，修复备份流程 |
| API 重试造成重复写入 | 幂等键、有限重试和写入日志 | 重复文章、重复任务或重复文件 | 停止重试，按请求 ID 排查和清理 |
| 迁移超出维护窗口 | 使用生产规模演练并记录耗时 | 导入未完成、业务等待过长 | 回滚到源库，优化迁移后重排窗口 |

## 7. 验收清单

### 基础设施

- [ ] Halo MySQL 8、Halo PostgreSQL 目标库、tg-vault PostgreSQL 16 的版本和宿主机已记录。
- [ ] Halo 和 tg-vault 的 Compose 项目、容器名、卷、网络和端口没有冲突。
- [ ] 数据库没有对公网开放，Docker 网络成员符合设计。
- [ ] 反向代理 HTTPS、DNS、证书、请求体大小和超时配置已验证。
- [ ] `docker compose config --quiet`、容器健康检查和服务日志检查通过。

### 数据与备份

- [ ] Halo MySQL 8 一致性备份已完成，校验和已保存。
- [ ] Halo 附件或对象存储清单已备份并完成抽样恢复。
- [ ] tg-vault `deploy/backup.sh` 已完成，包含 PostgreSQL dump、完整 `/data` 和必要配置。
- [ ] `deploy/restore-verify.sh` 已通过，且至少完成一次隔离恢复。
- [ ] 恢复后的 Halo 和 tg-vault 均能使用原密钥解密会话、TOTP 和存储凭证。

### Halo 迁移

- [ ] Halo 版本、插件和目标 PostgreSQL 版本兼容性已确认。
- [ ] MySQL 到 PostgreSQL 已完成至少两次隔离演练。
- [ ] 关键表行数、主键序列、索引、约束、字符、时间和附件引用已核对。
- [ ] 正式维护窗口、停写时间、预计迁移时间和回滚截止时间已确认。
- [ ] PostgreSQL 切换后的健康检查、登录、发布、编辑、评论、搜索和附件验收通过。
- [ ] MySQL 已变为只读保留源，系统不存在双写。

### API 联调

- [ ] Halo 和 tg-vault 的健康检查、TLS、DNS 和反向代理连通。
- [ ] 认证、权限、Cookie 或 Token 过期、CORS 和 `Origin` 校验通过。
- [ ] 只读、写入、文件、异步任务和回调接口按清单验证。
- [ ] 超时、5xx、重复请求和重试行为符合幂等约定。
- [ ] 日志包含请求 ID 和耗时，且没有泄露凭证、Cookie、Token 或文件内容。

### 运行与收尾

- [ ] 迁移后至少观察一个完整业务高峰，错误率和延迟在阈值内。
- [ ] 定时备份、监控、告警、日志轮转和磁盘空间告警已验证。
- [ ] 回滚步骤由值班人员在隔离环境执行过。
- [ ] 维护记录包含时间线、命令摘要、备份位置、验收结果、异常和责任人。
- [ ] 业务负责人确认迁移完成，旧库和旧卷的删除时间已单独审批。

## 8. 现场记录模板

```text
实施日期：
维护窗口：
实施负责人：
回滚负责人：
业务验收人：

Halo 旧 MySQL：版本 / 主机 / 容器 / 数据库 / 备份路径
Halo 新 PostgreSQL：版本 / 主机 / 容器 / 数据库 / 迁移日志
tg-vault PostgreSQL：版本 / Compose 项目 / 备份路径
tg-vault /data：挂载类型 / 宿主机路径或 volume / 备份路径

停写开始时间：
备份完成时间：
迁移开始时间：
迁移完成时间：
切流时间：
回滚窗口结束时间：

关键核对结果：
异常与处理：
最终验收结论：
```
