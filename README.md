# ServerStatus 中文版

ServerStatus 是一个轻量的服务器探针和云监控面板，支持多节点在线状态、资源占用、三网延迟、服务监测、SSL 证书检查、Watchdog 告警、HTTP API 和 Web 配置管理。

在线演示：https://tz.cloudcpp.com

[![Go](https://img.shields.io/badge/Go-1.25%2B-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![CI](https://github.com/cppla/ServerStatus/actions/workflows/ci.yml/badge.svg)](https://github.com/cppla/ServerStatus/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-4EB1BA.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-2.0.2-red)](https://github.com/cppla/ServerStatus/releases/tag/2.0.2)

![ServerStatus WebUI](https://dl.cpp.la/Archive/serverstatus_2_0_0.webp)


## 一、服务端

```bash
# Docker Compose，本地构建加：--build
ADMIN_TOKEN='your-strong-token' docker compose -f docker-compose-server.yml up -d    
```

```bash
# Docker Run
wget -qO ~/serverstatus-config.json \
  --header='Accept: application/vnd.github.raw' \
  'https://api.github.com/repos/cppla/ServerStatus/contents/server/config.json?ref=main'
mkdir -p ~/serverstatus-data

docker run -d --restart=always --name=serverstatus-server \
  -e ADMIN_TOKEN='your-strong-token' \
  -v ~/serverstatus-config.json:/app/config/config.json \
  -v ~/serverstatus-data:/app/data \
  -p 8080:80 -p 35601:35601 \
  cppla/serverstatus:server
```

启动后访问：

- WebUI：http://127.0.0.1:8080/
- 健康检查：http://127.0.0.1:8080/api/health
- API 描述：http://127.0.0.1:8080/api/schema
- OpenAPI 3.1：http://127.0.0.1:8080/api/openapi.json
- 客户端上报端口：`35601/tcp`

`ADMIN_TOKEN` 不设置时，监控页面仍可读取，管理 API 返回 `503`，WebUI 的“配置”页不能修改数据。

## 二、客户端

```bash
# Docker Compose，本地构建加：--build
SERVER=127.0.0.1 USER=s01 PASSWORD=USER_DEFAULT_PASSWORD \
docker compose -f docker-compose-client.yml up -d --force-recreate
```

客户端 Compose 默认将 Linux 宿主机的 `/etc/os-release` 只读挂载到容器内的 `/run/host/os-release`，用于在面板显示宿主机发行版。

```bash
# Docker Run
docker run -d --restart=always --name=serverstatus-client \
  --network=host --pid=host \
  --mount type=bind,source=/etc/os-release,target=/run/host/os-release,readonly \
  -e SERVER=127.0.0.1 \
  -e USER=s01 \
  -e PASSWORD=USER_DEFAULT_PASSWORD \
  cppla/serverstatus:client
```

如果宿主机缺少 `/etc/os-release`，容器会因挂载失败而无法启动。可以将 `source` 改为宿主机上已有的发行版文件（例如 `/usr/lib/os-release`），也可以移除该挂载（`docker run` 省略 `--mount` 行），让客户端上报镜像内的 Alpine。

```bash
# Shell Run
wget -qO client-linux.py --header='Accept: application/vnd.github.raw' \
  'https://api.github.com/repos/cppla/ServerStatus/contents/clients/client-linux.py?ref=main'
nohup python3 client-linux.py SERVER=127.0.0.1 USER=s01 PASSWORD=USER_DEFAULT_PASSWORD >/dev/null 2>&1 &
```

`USER` 是常见的宿主机环境变量名。如果没有显式传递或传递方式错误，Compose 可能会把系统中的 `$USER` 解析成本机用户名，而不是默认的 `s01`。推荐优先级：

1. 运行命令显式传递 `USER=s01`
2. 修改 `docker-compose-client.yml` 中的 `USER` 默认值
3. Docker 或系统环境中的 `USER`

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER` | `127.0.0.1` | Go 服务端地址 |
| `USER` | `s01` | 客户端用户名，必须匹配服务端配置 |
| `PORT` | `35601` | Agent TCP 上报端口 |
| `PASSWORD` | `USER_DEFAULT_PASSWORD` | 客户端密码，必须匹配服务端配置 |
| `INTERVAL` | `1` | 状态采样间隔，单位为秒，取正整数。长间隔（如 `21`、`30`）使用带连接保活的客户端 |
| `TRAFFIC_INTERFACES` | 空，自动选择 | 按网卡统计收费流量时，填写实际计费出口的完整接口名。多个独立出口用逗号分隔，如 `eth0,eth1`。同一路径只选一层。 |
| `PROBEPORT` | `80` | 三网 TCP 探测端口 |
| `PROBE_PROTOCOL_PREFER` | `ipv4` | 探测协议偏好，可选 `ipv4`、`ipv6` |
| `PING_PACKET_HISTORY_LEN` | `100` | 丢包历史窗口 |
| `CU` | `cu.tz.cloudcpp.com` | 联通探测地址 |
| `CT` | `ct.tz.cloudcpp.com` | 电信探测地址 |
| `CM` | `cm.tz.cloudcpp.com` | 移动探测地址 |
| `CLIENT` | `psutil` | 客户端实现，可选 `psutil`、`linux` |

长间隔采样期间，客户端会发送心跳维持连接。首份完整指标在首次采样完成后显示。未升级的旧客户端不发送心跳，采样和上报耗时达到 Go 服务端的 20 秒空闲超时就会断开。

服务页的 HTTP、HTTPS 和 TCP 监测都测量到目标端口的 TCP 建连耗时，支持 `https://[IPv6]:端口/路径`。新版客户端区分待探测、连接失败和成功；不足一毫秒的成功显示为 `<1ms`。旧客户端上报的裸 `0` 可能表示成功或失败，新页面将其显示为“状态未知”。

### Docker 客户端的宿主磁盘容量

在 Linux 上保留基础配置中的 `pid: host` 或 `--pid=host`。两个客户端读取 PID 1 的挂载表，优先访问宿主挂载点。权限受限时，会用设备号匹配容器内同一文件系统的挂载点。若仍有磁盘无法统计，日志会列出缺失的挂载点和设备号。此时新版面板会标记“部分”，容量和使用率只包含成功读取的磁盘。

例如宿主机的第二块盘挂在 `/data`，可以只映射该盘上的一个空文件。先在宿主机运行 `touch /data/.serverstatus-disk`，将下面内容保存为 `disk-markers.yml`。

```yaml
services:
  serverstatus-client:
    volumes:
      - type: bind
        source: /data/.serverstatus-disk
        target: /run/host/disks/data
        read_only: true
        bind:
          create_host_path: false
```

启动时在原 Compose 命令中加入 `-f disk-markers.yml`。使用 `docker run` 时可加 `--mount type=bind,source=/data/.serverstatus-disk,target=/run/host/disks/data,readonly`。每个缺失文件系统只需一个文件，客户端通过这个只读挂载查询整盘容量。

执行 `docker logs serverstatus-client 2>&1 | grep 'Host disk metrics incomplete'` 可以排查漏盘。同一组缺盘只在首次发现时记录。重新创建容器后，用下面的命令读取当前容量和已用空间（MiB），与宿主机 `df -B1 / /data` 的不同文件系统逐个核对。

```bash
docker exec serverstatus-client python3 -c "import runpy; print(runpy.run_path('/app/client-psutil.py')['get_hdd']())"
```

## 服务端参数

Docker 镜像中的默认路径为：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CONFIG_PATH` | `/app/config/config.json` | 主配置文件 |
| `STATS_PATH` | `/app/data/stats.json` | 月流量与状态持久化文件；每 60 秒写入，关键操作与正常退出时立即写入 |
| `WEB_DIR` | `/app/web` | WebUI 静态文件目录 |
| `HTTP_ADDR` | `:80` | WebUI 与 HTTP API 监听地址 |
| `AGENT_ADDR` | `:35601` | 客户端 TCP 上报监听地址 |
| `ADMIN_TOKEN` | 空 | 管理 API Bearer Token；为空时禁用管理接口 |
| `ADMIN_CORS_ORIGIN` | 空 | 可选的 API CORS Origin |
| `INSECURE_CALLBACK_TLS` | `false` | 是否允许 Watchdog/证书回调使用不可信 TLS 证书 |
| `VERBOSE` | `false` | 输出 Gin HTTP 请求日志 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

对应命令行参数：

```text
--config, -c     config.json 路径
--stats          stats.json 路径
--web-dir, -d    WebUI 目录
--http           HTTP 监听地址
--agent          Agent TCP 监听地址
--verbose, -v    详细请求日志
--version        输出构建版本
```

旧参数 `--bind/-b` 和 `--port/-p` 仍可用于设置 Agent TCP 监听地址。

## HTTP 管理 API

管理接口使用 Bearer Token：

```http
Authorization: Bearer <ADMIN_TOKEN>
```

无需认证：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 进程、Agent TCP、版本和配置路径状态 |
| `GET` | `/api/schema` | 机器可读的端点与配置集合描述 |
| `GET` | `/api/openapi.json` | 可供 AI Agent 直接导入的 OpenAPI 3.1 文档 |
| `GET` | `/json/stats.json` | WebUI 使用的实时状态快照 |

需要认证：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET/PUT` | `/api/config` | 读取或整体替换配置 |
| `GET/POST` | `/api/servers` | 查询或新增节点 |
| `PUT/DELETE` | `/api/servers/{username}` | 修改或删除节点 |
| `POST` | `/api/servers/{username}/reset-traffic` | 将当前流量设为本月基线 |
| `GET/POST` | `/api/monitors` | 查询或新增服务监测 |
| `PUT/DELETE` | `/api/monitors/{index-or-name}` | 修改或删除服务监测 |
| `GET/POST` | `/api/sslcerts` | 查询或新增证书监测 |
| `PUT/DELETE` | `/api/sslcerts/{index-or-name}` | 修改或删除证书监测 |
| `GET/POST` | `/api/watchdog` | 查询或新增 Watchdog |
| `PUT/DELETE` | `/api/watchdog/{index-or-name}` | 修改或删除 Watchdog |
| `POST` | `/api/reload` | 从磁盘重新读取配置 |
| `POST` | `/api/restart` | 在进程内重启采集运行时 |

配置修改采用“校验 → 备份 → 持久化 → 原子切换”的顺序。成功后现有 Agent 连接会被关闭，Python 客户端约 3 秒后自动重连并获取新的 `monitors`。`/api/restart` 不退出 Go 进程，因此 Docker 和手动运行方式具有一致语义。

管理页保存、删除配置或重置节点月流量时会校验配置版本。配置被替换、热重载或服务进程重启后，需要刷新页面中的配置并重新选择条目。API 调用方可从 `GET /api/config` 取得 `revision`，在配置写入和流量重置请求中携带 `X-Config-Revision` 请求头。过期版本返回 `412`，状态文件写入失败的流量重置返回 `500`。

常用调用：

```bash
TOKEN='请替换为 ADMIN_TOKEN'

curl http://127.0.0.1:8080/api/health

curl -H "Authorization: Bearer ${TOKEN}" \
  http://127.0.0.1:8080/api/config

curl -X POST http://127.0.0.1:8080/api/servers \
  -H "Authorization: Bearer ${TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"username":"s05","name":"node5","type":"kvm","host":"host5","location":"SG","password":"change-me","monthstart":1}'

curl -X DELETE \
  -H "Authorization: Bearer ${TOKEN}" \
  http://127.0.0.1:8080/api/servers/s05
```

请求体最大为 `1 MiB`。AI Agent 可直接导入 `/api/openapi.json`；轻量客户端也可以先读取 `/api/schema`，再根据返回的集合字段调用 CRUD 接口。

## 配置文件

```json
{
  "servers": [
    {
      "username": "s01",
      "name": "node1",
      "type": "kvm",
      "host": "host1",
      "location": "CN",
      "password": "USER_DEFAULT_PASSWORD",
      "monthstart": 1,
      "disabled": false
    }
  ],
  "monitors": [
    {
      "name": "example",
      "host": "https://example.com",
      "interval": 600,
      "type": "https"
    }
  ],
  "sslcerts": [
    {
      "name": "example",
      "domain": "https://example.com",
      "port": 443,
      "interval": 7200,
      "callback": "https://example.net/push?message="
    }
  ],
  "watchdog": [
    {
      "name": "offline warning",
      "rule": "online4=0&online6=0",
      "interval": 600,
      "callback": "https://example.net/push?message="
    }
  ]
}
```

约束：

- `servers.username` 必须唯一。
- 同名服务监测按配置顺序分配显示名称，例如两个 `web` 分别显示为 `web` 和 `web (2)`。显式配置的名称优先保留。
- `monthstart` 是节点按服务端本地时区计算的月结日，默认 `1`，可设为 `1–28`。接收和发送分别计量。两次有效上报跨过结算日时，两次读数之间可确认的全部增量计入后一次上报所在的账期。例如结算日前累计上行 1,000 GB，新账期首报 1,012 GB，新账期即记 12 GB。离线跨过多个账期时也按同一规则处理。首次接入的节点从第一条有效读数建立基线。
- 本期累计按收发方向分别记录。节点离线时保留最后一次读数及本期用量。服务端根据上一次读数的时间和主机运行时间判断期间是否重启。即使新计数已追平或超过旧值，确认重启后也会计入该次启动以来的流量。旧状态缺少观测时间时，累计读数与运行时间同时回落也可识别重启。仅累计读数下降时，保留此前已观测的用量并从新读数继续统计。接口增删期间的流量和重启前尚未上报的字节无法从两次采样还原。
- `month_network_in` 和 `month_network_out` 是本期已观测的收、发字节数，也可用于 Watchdog。旧公式 `network_out - last_network_out` 仍可使用。网卡重置后，若本期累计已超过网卡当前读数，对应的 `last_network_*` 偏移值可以为负。
- Linux 客户端在网桥所有端口都已有计数时去掉网桥。例如，`br0` 只有 `eth0` 一个端口时只统计 `eth0`。如果 `br0` 同时挂有 `eth0` 和被过滤的 `veth`，则沿用原口径，保留 `br0` 和 `eth0`，以覆盖经 `veth` 网关出站的流量。这种混合网桥上，经 `br0` 和 `eth0` 的同一笔流量仍可能重复计入。
- 同一账期内，新版客户端和服务端使用逐接口读数。接口集合变化时，持续可见的出口仍按前后差额入账。自动模式还会保留由直接成员完全覆盖的网桥读数，以便网桥成员变化时核对增量。新进入统计的网卡从首次可比读数开始，已有的历史字节不会整笔算入账单。
- 收费节点先升级服务端，再升级客户端。可在 Compose 的 `.env` 中用 `TRAFFIC_INTERFACES=eth0` 指定合同约定的出口（将 `eth0` 换成本机实际接口）。选定的任一接口缺失时暂停上报流量，其他指标继续更新。接口恢复且计数连续时，从上次有效读数补记到恢复上报时的账期。
- 例如，只按 `vethGuest` 的出站字节收费时，填写 `TRAFFIC_INTERFACES=vethGuest`。宿主机向该接口发包、另一端口又同时向它转发时，仅凭网桥和另一端口的累计值无法分清两路流量。把转发路径两端同时填入也会改变计量口径。
- 节点详情的“待核对”对应公开 JSON 中的 `traffic_needs_review: true`。当前计费接口不可用、混合网桥计数重叠或出现无法完整比较的读数时，请核对出口记录后收费。旧快照只留下上期起点、无法确定上期最后一次读数时，新账期首报建立基线并提示核对。升级切换口径、接口销毁或宿主机重启前未采到的字节也可能无法还原。
- 旧版 `stats.json` 按文件中的 `updated` 时间推断已有基线的周期。缺少该时间时会保留已有的非零基线。从 2.0.1 升级时，如果快照只保存了账期起点，离线节点的本期用量可能暂显为 0。同一账期内，客户端再次上报连续的累计读数后，面板会显示从该起点算起的用量。主文件缺失或损坏时，服务端会尝试读取旧版留下的 `stats.json~`。旧文件已混入上期流量时，升级无法还原准确的月初读数。
- `sslcerts.port` 自动限制在 `1-65535`。新增或修改服务监测时，支持的类型是 `http`、`https`、`tcp`，地址中指定的端口须在 `1–65535` 范围内。
- `interval` 最小为 1 秒；Watchdog 中表示通知冷却时间，不是客户端采集间隔。
- 配置写入前会创建 `config.json.bak-*`，最多保留 10 份。
- Docker 单文件 bind mount 无法被 `rename` 覆盖时，服务端会在完成备份后安全地写回原 inode。

使用 Docker 单文件挂载时，配置备份位于容器 `/app/config` 的可写层；如需长期保留历史版本，建议同时在宿主机备份 `server/config.json`。

### Watchdog 表达式

`rule` 由 Go `expr` 引擎执行，并兼容旧版 Exprtk 的常用写法。Go 服务会把字符串外的单个操作符自动转换：

```text
&  -> &&
|  -> ||
=  -> ==
```

例如以下两种写法等价：

```text
cpu>90&load_1>5&username!='s01'
cpu>90 && load_1>5 && username!='s01'
```

字符串值支持中文、Emoji 和其他 Unicode 字符，例如：

```text
username='节点一号'&name='上海节点'&location='中国 🇨🇳'&type='云主机'
```

字段名必须使用系统定义的英文名称。可用字段包括：`username`、`name`、`type`、`host`、`location`、`load_1`、`load_5`、`load_15`、`cpu`、`memory_total`、`memory_used`、`swap_total`、`swap_used`、`hdd_total`、`hdd_used`、`network_rx`、`network_tx`、`network_in`、`network_out`、`last_network_in`、`last_network_out`、`month_network_in`、`month_network_out`、`ping_10010`、`ping_189`、`ping_10086`、`time_10010`、`time_189`、`time_10086`、`tcp_count`、`udp_count`、`process_count`、`thread_count`、`io_read`、`io_write`、`online4`、`online6`。

客户端断开 25 秒后仍未重连，服务端才计算离线规则。热重载会保留已开始的等待时间。服务重启时，对于已记录为在线或正在等待恢复的节点，会重新留出 25 秒供客户端连接。禁用节点不会触发离线通知。

每个节点、每条规则分别记录通知冷却时间。服务端在发送回调前将通知时间写入 `stats.json`，重启或调整规则顺序后仍沿用该时间。修改规则名称、条件或回调地址会启用新的通知记录。

### SSL 证书

证书检查使用 Go `crypto/tls`。服务端记录签发机构、到期时间、剩余天数和域名匹配状态。证书页显示 Google、ZeroSSL、Let's Encrypt 等已识别的品牌名。其他签发机构显示组织名，缺少组织名时显示通用名。7、3、1 天三个到期提醒档位各有 20 小时冷却，域名不匹配提醒有 24 小时冷却。通知时间随 `stats.json` 保存，重启后会重新检查证书并沿用已有冷却时间。

回调默认校验 HTTPS 证书。仅在必须兼容自签名回调服务时设置：

```bash
INSECURE_CALLBACK_TLS=true
```

## 源码编译和运行

需要 Go `1.25` 或更高版本：

```bash
cd server
go mod download
go test ./...
go build -trimpath -ldflags='-s -w' -o serverstatus .
```

从 `server/` 目录启动：

```bash
ADMIN_TOKEN='请替换为高强度随机字符串' \
./serverstatus \
  --config=config.json \
  --stats=../web/json/stats.json \
  --web-dir=../web \
  --http=:8080 \
  --agent=:35601
```

访问 http://127.0.0.1:8080/。发送 `SIGHUP` 可以重新读取配置：

```bash
kill -HUP "$(pgrep -x serverstatus)"
```

在使用 systemd 的 Linux 上，运行 `sudo bash status.sh s` 管理原生服务端，运行 `sudo bash status.sh c` 管理客户端。直接运行 `bash status.sh` 会打开客户端菜单。安装目录是 `/usr/local/ServerStatus`，两个组件可在同一台机器上分别管理。原生服务端需要能构建 `server/go.mod` 的 Go 工具链，当前最低为 Go 1.25.0。

首次安装服务端会为 `s01` 生成随机密码，保存在 `server/config.json`。管理令牌保存在 `server/config.conf`。菜单 3 卸载服务端时会保留这两个文件和 `web/json` 中的月流量数据，重新安装时继续使用。只需更改面板显示名称时，请使用服务端菜单 7 中的“修改名称”。用户名同时用于探针登录和标识流量账本。

## 构建和测试

Go 测试需要 Go `1.25+`；WebUI 行为测试需要 Node.js `20+` 和 pnpm。

```bash
# Go 单元、协议、API、TLS 和回调测试
cd server
go test ./...
go test -race ./...
go vet ./...

# Python 客户端指标、参数与平台识别测试
cd ..
python3 -m unittest discover -s clients -p 'test_*.py'

# WebUI Chromium 行为测试
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm test:webui

# Docker 镜像
docker build -f Dockerfile.server -t cppla/serverstatus:server .
docker build -f Dockerfile.client -t cppla/serverstatus:client .

# 服务端与客户端真实连接、认证和指标上报
SERVER_IMAGE=cppla/serverstatus:server \
CLIENT_IMAGE=cppla/serverstatus:client \
tests/docker-smoke.sh

# Compose 配置
docker compose -f docker-compose-server.yml config
docker compose -f docker-compose-client.yml config
```

发布客户端镜像时，使用 Buildx 一次构建并推送三个架构。

```bash
docker buildx build --pull --platform linux/amd64,linux/arm64,linux/arm/v7 \
  -f Dockerfile.client -t cppla/serverstatus:client --push .
```

Docker 联通测试在 Linux Docker Engine 上覆盖客户端的 `host` 网络和 `pid` 模式。在 Docker Desktop 上，测试使用独立的 bridge 网络验证客户端上报。

CI 还会运行 Chromium 行为测试、Docker 服务端/客户端联通测试，并验证客户端镜像可同时构建为 AMD64、ARM64 和 ARMv7。

## 从旧服务端迁移

1. 备份原来的 `config.json` 和 `web/json/stats.json`。
2. 原配置结构和客户端账号无需转换。
3. Docker 挂载目标改为 `/app/config/config.json` 和 `/app/data`。
4. 删除旧的 nginx、`manage_api.py`、`sergate` 启动或监督配置。
5. 启动 Go 服务端后检查 `/api/health`，再观察客户端自动重连。

`stats.json` 现在按客户端登录用户名恢复月流量，允许重排节点或修改显示名称和位置。升级旧文件时，旧记录与当前配置的 `name/type/host/location` 必须一一对应才能迁移。信息重复的节点会从下一次上报重新开始统计。


## 致谢

- BotoX：https://github.com/BotoX/ServerStatus
- mojeda：https://github.com/mojeda/ServerStatus
