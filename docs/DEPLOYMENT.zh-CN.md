# 部署

[English](DEPLOYMENT.md) · [简体中文](DEPLOYMENT.zh-CN.md) · [文档索引](README.zh-CN.md)

使用独立主机。在项目根目录运行 `python3 deploy/diagnostic-auth.py --init`。脚本只会补齐缺少的文件，重复运行会保留已有设置和密钥。不要将 `.env`、`.secrets` 或 Caddy 数据卷加入版本控制。请用密码管理器生成并保存独立随机的诊断收件密码，长度上限为 128 个 Unicode 码点。

## 启动前

从旧版升级时，Compose 服务名已从 `frontend`、`backend` 改为 `web`、`api`。先用旧配置确认没有活跃房间并停止旧服务，再用新配置启动，以免端口冲突。保留原证书卷。同步更新自定义代理、监控和部署命令。旧版 `MINICALL_FRONTEND_IMAGE` 和 `MINICALL_BACKEND_IMAGE` 设置仍可读取，旧镜像内的代理地址也需要匹配新服务名，请重新构建。

后端和 coturn 使用 UID/GID `65532:65532`。Compose 按路径挂载密钥文件，父目录应保持私有。初始化后、首次启动容器前，使用普通 root 模式 Docker 的 Linux 主机执行以下命令。Rootless Docker 请改用映射后的宿主机 ID。OrbStack 共享文件的权限处理方式可能不同。

```sh
sudo chown 65532:65532 .secrets/turn_secret .secrets/diagnostic_auth
sudo chmod 400 .secrets/turn_secret .secrets/diagnostic_auth
```

前端使用 10001。默认网桥 `172.31.0.0/29` 和 `172.30.0.0/29` 不能与现有网络重叠。调整时同步更新静态地址、`TRUSTED_PROXY_IP` 和 coturn 的外部地址映射。

## 公网主机

将域名 A 记录指向公网 IPv4。仅在整条链路支持 IPv6 时添加 AAAA 记录。编辑 `.env`，把示例中的域名、邮箱和公网 IPv4 替换为实际值。

```dotenv
SITE_ADDRESS=https://voice.example.com
DEFAULT_SNI=voice.example.com
HTTP_PORT=80
HTTPS_PORT=443
CADDY_TLS=ops@example.com
HSTS_MAX_AGE=0
TURN_HOST=voice.example.com
TURN_EXTERNAL_IP=203.0.113.10
TURN_TLS=0
```

| 端口 | 用途 |
| --- | --- |
| TCP 80、443 | HTTP 验证与跳转、HTTPS 和 WSS。本地默认 9080、9443。 |
| TCP 与 UDP 3478 | STUN 和 TURN 客户端 |
| UDP 49160–49223 | 中继媒体，穿过 NAT 时保持端口号不变。 |
| TCP 8080 | 仅供内部后端使用，禁止对外发布。 |

在服务商和宿主机两处允许公网端口。TURN 使用纯 DNS 解析。Docker 发布端口可能绕过宿主机防火墙默认策略，请从预期网络确认实际可达性。局域网部署时，站点、SNI、TURN 主机和对外 IP 使用局域网地址，保留 HTTPS 端口，设备信任本机 CA。

### Caddy 独占 443

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Caddy 自动管理证书。HSTS 包含子域名，确认 HTTPS 和续期正常后再开启。保留数据和配置卷。已有部署可通过 `CADDY_VOLUME_PREFIX` 和 `CADDY_VOLUMES_EXTERNAL` 复用旧卷。

### 已有 Nginx 或 Caddy 占用 443

[代理配置](../docker-compose.proxy.yml)只将前端 HTTP 端口绑定到 `127.0.0.1:10080`，由外层代理负责 HTTPS。将 `DEFAULT_SNI` 设为公网域名。外层代理必须保留 Host 和 WebSocket 升级头，覆盖 `X-Forwarded-For` 和 `X-Forwarded-Proto`，并禁止客户端直接访问上游。

使用支持 `http2 on` 的新版 Nginx，按 [Nginx 示例](../deploy/nginx.conf.example)替换域名和路径。先配置 HTTP 验证并取得证书，再启用 TLS 段。配置续期，`nginx -t` 通过后重载。宿主机 Caddy 可使用 `reverse_proxy 127.0.0.1:10080`。若外层代理在容器里，把 `PROXY_BIND` 设为该代理可达的宿主机网桥地址，例如原部署使用的 `172.18.0.1`，并限制为仅该代理可访问。不要绑定到所有网卡。

```sh
docker compose -f docker-compose.yml -f docker-compose.proxy.yml up -d --build
```

### 使用本地预构建镜像

预构建与代理可独立选择。镜像已导入时，在 `.env` 增加以下设置。前端镜像须匹配入口模式，直接提供 HTTPS 用默认构建，外接代理用 `CADDYFILE=Caddyfile.proxy` 构建。

```dotenv
MINICALL_API_IMAGE=minicall-api:prod
MINICALL_WEB_IMAGE=minicall-web:prod
MINICALL_COTURN_IMAGE=minicall-coturn:prod
MINICALL_PULL_POLICY=never
```

沿用所选的 Compose 文件，把 `up -d --build` 换成 `up -d --no-build`，缺失镜像时会停止。升级旧部署时把原来的 Nginx 或 Caddy 覆盖文件改为 `docker-compose.proxy.yml`，删除命令中的预构建覆盖文件参数。后续所有命令沿用相同文件组合。

### 中继和运维

`TURN_TLS=1` 会告知客户端 TLS 端点。需要单独配置 coturn 证书、私钥、TLS 监听和 TCP 5349 映射。完成前保持关闭。TURN 凭证默认有效 600 秒，服务端为活跃房间提前续期。修改有效期后须复测长通话。日志仅限内部使用。

```sh
docker compose exec -T web wget -qO- http://api:8080/healthz
docker compose exec -T web wget -qO- http://api:8080/metrics
```

预期返回 `ok`，以及 `mimiim_active_rooms`、`mimiim_auth_failures_total` 等汇总指标。验证首页、`/debug`、`/ws` 升级和跨网络通话。502 时检查上游主机、Compose 覆盖配置、代理头与后端状态。连接后无声请参考[诊断](DIAGNOSTICS.zh-CN.md)。

替换后端前等待活跃房间归零。回滚时用兼容的配置一起部署上次验证过的前后端。内存状态不会保留。轮换密钥时私下准备新文件，在维护窗口一并重建使用相应文件的容器。除非明确要丢弃证书，否则避免 `down -v`。
