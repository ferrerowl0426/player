# 能学慧吉他课堂 · 生产运维手册

> 面向第一次接手服务器的运维同事。请先完整阅读一次，再执行命令。
>
> 本手册只适用于生产服务器，不适用于本地 Docker 试用。生产数据必须保留；任何清理、迁移、恢复、回滚操作都要先确认目标。

## 1. 先记住这些信息

| 项目 | 当前值 |
|---|---|
| 服务器 | `150.158.122.193` |
| 项目目录 | `/root/player` |
| Compose 项目名 | `video_player` |
| 主站 | `https://nxhguitar.com` |
| API | `https://api.nxhguitar.com` |
| 服务器代码远端 | `gitee`，分支 `main` |
| PostgreSQL 容器 | `video_player_postgres` |
| 后端容器 | `video_player_backend` |
| 前端容器 | `video_player_frontend` |
| MinIO 容器 | `video_player_minio` |
| PostgreSQL 数据卷 | `video_player_postgres_data` |
| MinIO 数据卷 | `video_player_minio_data` |

### 1.1 每条生产命令的固定前缀

先进入服务器，再进入项目目录：

```bash
ssh root@150.158.122.193
cd /root/player
```

生产 Compose 命令必须完整使用三份文件，且顺序不能变：

```bash
docker compose -p video_player \
  -f docker-compose.yml \
  -f docker-compose.local.yml \
  -f docker-compose.production.yml
```

上面的命令只有公共前缀，不能单独执行。后文所有可执行示例都写出完整三文件组合，不需要自行替换；例如查看容器：

```bash
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml ps
```

## 2. 每天巡检：照着做即可

每天首次登录服务器后，按顺序执行以下 6 组命令。正常结果是：容器为 `Up`，健康接口返回 JSON，网页返回 `200`，磁盘使用率没有持续逼近 90%。

### 第一步：查看容器状态

```bash
cd /root/player
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml ps
```

重点看：

- `backend`、`frontend`、`postgres`、`minio` 是否为 `Up`。
- 是否出现 `Restarting`、`Exited`、`unhealthy`。
- `minio-init` 执行完成后退出通常是正常的；持续重启才需要排查。

### 第二步：检查后端、前端和域名

```bash
curl --fail http://127.0.0.1:3000/api/health
curl -I http://127.0.0.1:3001
curl --fail https://api.nxhguitar.com/api/health
curl -I https://nxhguitar.com
```

正常一般包含：

- 后端健康接口 HTTP 200。
- 前端本机检查 HTTP 200 或正常重定向。
- 主站 HTTPS 不应出现 502、503、504。

### 第三步：确认生产环境没有误跑 development

```bash
docker exec video_player_backend printenv NODE_ENV
docker exec video_player_backend printenv CONTENT_PRIVACY_MODE
```

第一条必须输出：

```txt
production
```

### 第四步：查看最近错误日志

```bash
docker logs --tail=100 video_player_backend
docker logs --tail=100 video_player_frontend
sudo tail -n 100 /var/log/nginx/error.log
```

只看到启动时的连接重试不一定是故障；如果持续出现 `Error`、数据库连接失败、崩溃重启、502 对应报错，再进入第 8 节排查。

### 第五步：检查磁盘和内存

```bash
df -h /
free -h
docker system df
```

建议阈值：

- 根分区低于 80%：正常观察。
- 80%～90%：安排清理和备份检查。
- 超过 90%：停止发布，优先按第 9 节处理。
- 超过 95%：视为紧急故障，避免数据库继续写满磁盘。

### 第六步：确认备份并记录巡检结果

确认受控备份目录里有最近一次**成功**备份，检查异机副本复制状态。若要求每天备份但未配置定时任务，每天按第 4.1 节手工执行；磁盘紧张时不要盲目继续堆积备份，先升级处理。没有当日备份或收到失败告警，应当天处理，不能只写“巡检正常”。

在团队运维记录中写下：日期、执行人、容器状态、健康检查、磁盘使用率、是否有异常日志。不要把密码、JWT 密钥、COS 密钥或数据库连接串写入工单。

## 3. 每周检查

每周至少做一次；有多人使用时建议周一执行。

### 3.1 检查容器重启次数和日志大小

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.RunningFor}}'
docker inspect --format '{{.Name}} restart={{.RestartCount}}' video_player_backend video_player_frontend video_player_postgres video_player_minio
sudo du -sh /var/lib/docker/containers 2>/dev/null
sudo journalctl --disk-usage
```

### 3.2 检查日志轮转是否生效

```bash
docker inspect video_player_backend --format '{{json .HostConfig.LogConfig}}'
docker inspect video_player_frontend --format '{{json .HostConfig.LogConfig}}'
docker inspect video_player_postgres --format '{{json .HostConfig.LogConfig}}'
docker inspect video_player_minio --format '{{json .HostConfig.LogConfig}}'
```

四个服务都应看到：

```json
{"Type":"json-file","Config":{"max-file":"3","max-size":"50m"}}
```

如果配置为空，不能只 restart。由负责人核对服务器上的 production 文件并批准维护窗口后，为四个服务补齐如下覆盖配置；不要覆盖其中已有的安全端口、卷或数据库连接设置：

```yaml
services:
  backend:
    environment:
      NODE_ENV: production
      CONTENT_PRIVACY_MODE: business
    logging: &player_logging
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
  frontend:
    logging: *player_logging
  postgres:
    logging: *player_logging
  minio:
    logging: *player_logging
```

先检查配置语法（不要公开输出完整配置，其中可能有密钥）：

```bash
cd /root/player
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml config --quiet
```

备份成功、允许短暂停站后再重建；postgres/minio 重建会中断连接，不能当普通无停机发布：

```bash
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml up -d --no-deps --force-recreate postgres minio backend frontend
```

检查原数据卷仍挂载、四个服务日志配置、`pg_isready` 和主站/API 健康。本机仓库当前没有 production 文件，换机时须从受控配置备份恢复，不可假定 Git 拉取后自动具备。

### 3.3 检查 HTTPS 证书和 Nginx

```bash
sudo nginx -t
sudo systemctl is-active nginx
sudo certbot certificates
```

证书临近到期、Nginx 配置检查失败或服务不是 `active` 时，先暂停发布并联系有权限的同事处理。

### 3.4 检查数据库是否能连接

```bash
docker exec video_player_postgres pg_isready -U postgres -d video_player
docker exec video_player_postgres psql -U postgres -d video_player -c 'SELECT now();'
```

正常应包含 `accepting connections`，SQL 能返回当前时间。

### 3.5 观察应用资源

```bash
docker stats --no-stream
nproc
```

如果 CPU 长时间接近满载、内存持续不足、容器频繁重启，不要通过反复重启掩盖问题，应记录时间、容器和日志后升级处理。

## 4. 备份：发布或迁移前必须做

### 4.1 创建 PostgreSQL 备份

仅在正在运行的生产主机执行；若 production 文件缺失，命令会提前停止，请负责人先找回受控配置。换机恢复不应先跑这一发布前备份流程。

以下命令会把备份放到服务器受控目录；目录不要提交 Git，也不要放在网站公开目录。

```bash
(
  set -e
  umask 077
  cd /root/player
  test -f docker-compose.production.yml
  df -h /
  STAMP=$(date +%Y%m%d_%H%M%S)
  BACKUP_DIR="/root/player-backups/$STAMP"
  mkdir -p "$BACKUP_DIR"
  docker exec video_player_postgres pg_dump -U postgres -d video_player -Fc > "$BACKUP_DIR/video_player.dump"
  test -s "$BACKUP_DIR/video_player.dump"
  docker exec -i video_player_postgres pg_restore --list < "$BACKUP_DIR/video_player.dump" > "$BACKUP_DIR/dump-list.txt"
  cp .env docker-compose.yml docker-compose.local.yml docker-compose.production.yml "$BACKUP_DIR/"
  git rev-parse HEAD > "$BACKUP_DIR/code-commit.txt"
  docker inspect --format '{{.Name}} {{.Image}}' video_player_backend video_player_frontend > "$BACKUP_DIR/image-ids.txt"
  (cd "$BACKUP_DIR" && sha256sum video_player.dump > SHA256SUMS)
  ls -lh "$BACKUP_DIR"
)
```

整个括号内命令任一步失败都会停止；若有报错，不得继续发布。只有非零文件还不够：`pg_restore --list` 能读取目录仅证明归档可读，真正可恢复须做副本恢复演练。记录输出的备份目录，另保存一份到加密、受控的异机存储；同盘备份不能抵御系统盘损坏。`pg_dump` 不会备份 MinIO/COS 文件。

### 4.2 每月做一次隔离恢复演练

由负责人批准后在**独立测试 PostgreSQL 16 实例**恢复，不使用生产 postgres 容器；不要把测试后端连接到生产 COS 执行写入。下面使用测试实例的连接串，命令内不会覆盖生产库：

```bash
# 仅在隔离演练机器执行。交互输入密码，不把密码写进命令历史。
read -r -p '已批准的测试数据库连接串（不含密码）：' TEST_DATABASE_URL
read -r -p '待验证 dump 的绝对路径：' DUMP_FILE
pg_restore --list "$DUMP_FILE"
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$TEST_DATABASE_URL" "$DUMP_FILE"
psql "$TEST_DATABASE_URL" -c 'SELECT count(*) FROM users;'
```

先创建空的隔离库、确认连接串不是生产目标，再执行；不要增加 `--clean`。使用受控 `.pgpass` 或交互密码处理认证。演练需检查学员、作业、备注行数和关键业务读取，记录时间、备份时间点、耗时、结果与负责人；数据库逻辑备份不包含集群角色/权限，换机时还需恢复角色配置。建议默认每日备份一次、保留最近 7 个日备份及 4 个周备份，最终周期按业务允许丢失的数据时间窗确定；每周人工备份不能满足每日新增数据保护。

本手册不会自动安装定时任务。设置定时备份时必须加失败告警、空间检查和异机复制校验；备份保留清理先列出精确文件再批准，不提供自动批量删除命令。

### 4.3 文件存储备份边界

- 生产视频、封面、PDF、附件主要在腾讯云 COS；确认 COS 的版本保护、跨地域复制或定期离线备份策略。
- 本地 MinIO 数据在 `video_player_minio_data` 卷，不能删卷、不能用 `down -v`。
- 数据库恢复不会自动恢复 COS/MinIO 对象。
- 业务私密是应用权限，不等于已知 COS/CDN 直链的文件级保密。

## 5. 普通代码发布

只适用于没有数据库 schema 变更、没有新增正式迁移脚本的普通代码更新。

### 5.1 发布前

```bash
cd /root/player
git status --short
git rev-parse HEAD
```

如果工作区有本地改动，不要直接覆盖；先截图或记录并联系项目负责人。

先按第 4 节做数据库备份，然后拉取代码：

```bash
git pull --ff-only gitee main
git rev-parse HEAD
```

### 5.2 构建并重建前后端

```bash
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml build backend frontend
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml up -d --no-deps --force-recreate backend frontend
```

不要省略 `docker-compose.production.yml`。生产覆盖文件必须最后加载，否则 local 中的 `NODE_ENV=development` 可能生效。

### 5.3 发布后验收

```bash
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml ps
docker exec video_player_backend printenv NODE_ENV
curl --fail http://127.0.0.1:3000/api/health
curl -I http://127.0.0.1:3001
curl --fail https://api.nxhguitar.com/api/health
curl -I https://nxhguitar.com
docker logs --tail=150 video_player_backend
```

至少确认：容器稳定运行、环境为 production、健康检查通过、首页不是 502、没有持续崩溃日志。未做浏览器和小程序真机验收时，不要在记录中写“全量验收通过”。

## 6. 数据库迁移发布

只要新版本新增或修改 schema、并带有 `backend/scripts/migrate-*.js` 正式迁移脚本，就不能按普通发布处理。

固定顺序：

1. 备份数据库。
2. 拉取并构建新版镜像。
3. 在隔离数据库副本演练迁移。
4. 核对迁移结果和派生数据。
5. 获得负责人明确批准。
6. 在正式库执行一次性迁移。
7. 重建 backend/frontend。
8. 做健康和业务验收。

当前常见的一次性迁移命令示例：

```bash
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml run --rm --no-deps backend node scripts/migrate-content-visibility.js --apply
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml run --rm --no-deps backend node scripts/migrate-auth-version.js --apply
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml run --rm --no-deps backend node scripts/migrate-user-admin-notes.js --apply
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml run --rm --no-deps backend node scripts/migrate-assignment-teacher-snapshot.js --apply
```

不要因为“脚本幂等”就每次重复执行。先确认本次版本是否需要该脚本；确认一次性任务连接的是正式目标还是隔离副本。新后端启动前必须完成它依赖的 schema 迁移，否则可能出现 `VISIBILITY_SCHEMA_REQUIRED` 和 Nginx 502。

## 7. 回滚

### 7.1 普通代码故障

普通代码故障可以回到已经记录、且与当前数据库 schema 兼容的提交。不要使用 `reset --hard` 覆盖服务器本地配置；先停发布、保留现场并联系负责人。由负责人确认提交后，再构建并重建服务。

### 7.2 数据库迁移故障

Git 回滚不会撤销数据库迁移。数据库恢复会丢失备份之后的新写入，必须单独审批，并先确认影响范围。恢复前停止写入服务、确认备份文件、记录当前状态；禁止没有备份就执行覆盖恢复。

## 8. 常见故障处理

### 8.1 网站 502 / 503

```bash
cd /root/player
docker compose -p video_player -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.production.yml ps
docker logs --tail=300 video_player_backend
docker logs --tail=100 video_player_postgres
docker exec video_player_postgres pg_isready -U postgres -d video_player
sudo tail -n 200 /var/log/nginx/error.log
```

如果 backend 是 `Restarting`，先看第一条真实错误。常见原因是数据库未完成迁移、数据库未接受连接、环境变量错误或容器启动异常，不要先反复 restart。

### 8.2 PostgreSQL 不接受连接

```bash
docker exec video_player_postgres pg_isready -U postgres -d video_player
df -h /
docker logs --tail=300 video_player_postgres
```

如果日志出现 `No space left on device`：

1. 立即停止发布和大文件上传。
2. 保存日志和 `df -h` 输出。
3. 按第 9 节只清理已确认安全的缓存和历史日志。
4. 不删除数据库卷，不删除 MinIO 卷。
5. 磁盘恢复后重新检查 `pg_isready`。

### 8.3 前端更新后仍使用旧 API 地址

`NEXT_PUBLIC_API_BASE_URL` 是前端构建期变量。修改根 `.env` 后，必须重新 build 并重建 frontend，单纯 restart 不会改变已经构建进镜像的地址。

### 8.4 视频播放失败或海外访问慢

先分别检查 COS 源和 CDN 地址的 HTTP 状态、文件 key、档位和响应头。媒体 CDN `media.nxhguitar.com` 与主站/API 是不同入口；不要因页面业务私密而盲目把整桶 COS 改成私有。海外访问慢优先检查 CDN 加速区域是否为“全球”、HTTPS、回源和跨境链路，再观察账单与命中率。

## 9. 磁盘满：安全处理顺序

**不要在没有确认的情况下运行 `docker system prune -a`、删除 Docker 卷、删除日志目录或清理 pnpm 全局 store。**

先看占用：

```bash
df -h /
docker system df
sudo journalctl --disk-usage
sudo du -xhd1 /var/lib/docker 2>/dev/null | sort -h
sudo du -xhd1 /root 2>/dev/null | sort -h
```

通常可以在确认后清理：

```bash
sudo journalctl --vacuum-size=500M
npm cache clean --force --cache=/root/.npm
```

清理后复查：

```bash
df -h /
sudo journalctl --disk-usage
docker system df
```

journal 长期限制文件应保持：

```txt
/etc/systemd/journald.conf.d/99-player-log-limits.conf
```

内容包括 `SystemMaxUse=500M`、`SystemKeepFree=2G`、`SystemMaxFileSize=64M`、`MaxRetentionSec=14day`。修改 systemd 配置后需谨慎重启 journald，并检查 `systemd-analyze cat-config systemd/journald.conf`。

## 10. 明确禁止的操作

以下操作未经项目负责人和备份确认，禁止执行：

```bash
docker compose down -v
docker volume rm video_player_postgres_data
docker volume rm video_player_minio_data
docker system prune -a
git reset --hard
git clean -fd
npm run test:reset
node test-data/clean.mjs
```

还禁止：

- 把生产 `.env` 提交 Git 或发到群里。
- 用 `NODE_ENV=development` 绕过生产问题。
- 把生产库当测试库执行 seed、reset、clean。
- 不备份就执行 schema 迁移或数据库恢复。
- 把 pg_dump 当成视频和附件备份。
- 以“容器能启动”代替真实网页、视频、上传和小程序验收。
- 在公开工单中粘贴密码、JWT、COS 密钥、回调 token 或带签名 URL。

## 11. 容量与 500 人使用观察

“500 个学生”是否稳定，不只取决于磁盘容量。视频若主要走 COS/CDN，服务器磁盘压力主要来自 PostgreSQL、日志、构建缓存和本地 MinIO；同时在线人数、视频回源、CPU、内存、带宽和数据库连接数才决定并发能力。

每周记录一次：

```bash
df -h /
free -h
nproc
docker stats --no-stream
```

建议提前设置云服务器磁盘、CPU、内存、带宽和数据库健康告警。根分区长期超过 80% 就安排扩容或清理；不要等到 95% 才处理。扩容后必须在系统内确认：

```bash
lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINTS
df -h /
```

云平台套餐显示 60GB，不代表 Linux 根分区已经自动扩展；以 `df -h /` 的实际结果为准。

### 11.1 每月安全与费用检查

- 云控制台检查系统盘/CPU/内存/带宽告警是否有人接收，余额和 COS/CDN/转码费用是否异常增长。
- 查看腾讯云安全组及宿主机防火墙。对公网通常只需业务 80/443；SSH 22 限定管理来源。数据库 15432、MinIO 9000/9001、前后端 3000/3001 不应直接对全网开放。
- 仓库基础 Compose 的端口映射与数据库密码是开发默认值，不能据此认定生产安全。Docker 发布端口可能绕过部分主机防火墙规则，必须在云安全组和实际公网测试中确认；修改前由负责人核对 Nginx 回源和现有依赖，禁止直接复制开发配置覆盖生产。
- 确认 PostgreSQL/MinIO 及管理员密码不使用开发默认值。修改 PostgreSQL 的 `POSTGRES_PASSWORD` 环境变量不会自动修改已有数据卷里的数据库用户密码，必须安排数据库角色改密和后端连接同步维护。
- 检查 Nginx 访问/错误日志的 logrotate，Docker 和 journald 限制不覆盖 Nginx 日志。
- 确认 Certbot 续期任务存在；经批准可执行 `sudo certbot renew --dry-run` 检查续期。系统/镜像升级先快照和演练，不直接在线升级 PostgreSQL 大版本。
- 用受控账号检查登录、教师昵称/头像菜单、备注保存、作业读取、视频播放、附件下载和小程序真机；日常巡检不在真实学生数据上做新增/删除测试。

## 12. 故障上报模板

发生异常时复制下面模板填写：

```txt
发现时间：2026-  -  :
发现人：
影响范围：主站 / API / 登录 / 视频 / 上传 / 小程序 / 部分用户
现象：
最近一次发布时间：
当前提交：
容器状态：
健康接口结果：
根分区使用率：
PostgreSQL pg_isready：
最近 100 行 backend 日志摘要：
是否出现 No space left on device：是 / 否
已执行的命令：
是否有备份及路径：
是否已停止发布或上传：是 / 否
需要负责人决定：
```

## 13. 接手检查清单

新同事第一次接手时，必须确认并记录：

- [ ] 能 SSH 登录服务器，知道项目目录 `/root/player`。
- [ ] 能执行三文件 Compose 的 `ps`、健康检查和日志查看。
- [ ] 已确认生产覆盖文件存在，且 backend 的 `NODE_ENV=production`。
- [ ] 已确认四个服务的 Docker 日志轮转配置。
- [ ] 已知道 PostgreSQL 和 MinIO 卷名称，理解不能删卷。
- [ ] 已找到最近一次 pg_dump 备份及其校验文件。
- [ ] 已确认 COS/CDN 媒体文件不包含在 pg_dump 中。
- [ ] 已知道普通发布与 schema 迁移发布的区别。
- [ ] 已知道磁盘满时不能执行哪些命令。
- [ ] 已验证 Nginx、HTTPS 证书和主站/API 地址。
- [ ] 已完成一次非生产环境的备份文件检查或恢复演练。
- [ ] 已把服务器、域名、备份、云平台告警和负责人联系方式登记在团队受控文档中。

如本手册与实际服务器配置冲突，先停止操作，记录差异并由项目负责人确认；不要为了“让命令跑通”直接改生产配置。
