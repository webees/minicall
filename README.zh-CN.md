# minicall

[English](README.md) · [简体中文](README.zh-CN.md) · [文档索引](docs/README.zh-CN.md)

在浏览器里进行双人语音通话。可以拨打浏览器生成的号码，也可以私下分享临时房间链接。无需注册、数据库或原生应用。

Vue 3 客户端先加密 Opus 帧，再由 WebRTC 传输。单个 Rust 进程在内存中协调通话。浏览器优先直连，必要时通过自建 coturn 中继密文。为他人提供通话服务前，请先阅读[信任边界](docs/SECURITY.zh-CN.md)。

## 本地运行

准备 Docker、Compose v2.24.4 或更新版本，以及 Python 3.9 以上版本。在项目根目录的交互式终端执行以下命令。首次初始化会要求输入两次新的诊断收件密码，已有设置会保留。

```sh
python3 deploy/diagnostic-auth.py --init
docker compose --env-file .env config --quiet
docker compose up -d --build
```

Linux 上以 root 运行 Docker 时，请在启动前设置[密钥文件归属](docs/DEPLOYMENT.zh-CN.md)。默认 Compose 会发布宿主机端口，请在可信开发机上限制入站访问。用测试设备信任本机 Caddy CA，再打开 [localhost 的 9443 端口](https://localhost:9443/)。使用麦克风需要安全上下文。执行 `docker compose down` 停止服务并保留证书卷。

## 拨打电话

1. 用两个独立浏览器配置打开网站，允许使用麦克风，接听页面保持在前台。同一浏览器配置下的标签页共用号码。
2. 接听方点「复制号码」。拨打方点「拨打号码」，输入 16 位号码，等待对方接听。30 秒无人接听会自动结束。
3. 也可点「邀请通话」，私下发送链接。主持人等待期间，拿到链接的人都能加入。匿名通话需要双方同意才能交换号码。
4. 从「最近通话」保存联系人，或在「联系人」输入号码和备注。重要通话前，双方通过独立可信渠道比对完整的 52 位指纹。

浏览器按来源保存私钥、联系人和最近 200 条记录。更换浏览器、用户配置、主机或端口会看到不同身份。清除站点数据可能导致身份永久丢失。服务没有离线来电、云端恢复和服务端通话记录。浏览器首选语言为 `zh` 系列时显示中文，其他语言显示英文。

## 使用指南

| 任务 | 文档 |
| --- | --- |
| 使用 Caddy 或 Nginx 部署、配置 TURN、监控运行 | [部署](docs/DEPLOYMENT.zh-CN.md) |
| 排查无声、杂音和断线 | [诊断](docs/DIAGNOSTICS.zh-CN.md) |
| 了解身份、限制和私密报告方式 | [安全](docs/SECURITY.zh-CN.md) |
| 理解代码与设计取舍 | [架构](docs/ARCHITECTURE.zh-CN.md) · [决策记录](docs/ADR.zh-CN.md) |
| 验证改动或准备发布 | [贡献指南](docs/CONTRIBUTING.zh-CN.md) · [验收清单](docs/RELEASE_CHECKLIST.zh-CN.md) · [行为准则](docs/CODE_OF_CONDUCT.zh-CN.md) |

## 许可证

minicall 采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)，标识为 `LicenseRef-MITNC-1.0`。该许可证对第 2 条定义的特定主体（包括 Anthropic 及其关联方）限制授权，属于源码可用许可，不符合 OSI 的开源定义。

第 2(c) 条允许独立用户为自身与 Anthropic 无关的目的选择工具。再分发时须保留版权及许可声明，并延续第 2 条的限制。第三方组件遵循各自的许可证。具体条款以根目录英文许可文本为准，另见[上游 1.0 原文](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE)。
