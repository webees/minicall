# 系统架构

[English](ARCHITECTURE.md) · [简体中文](ARCHITECTURE.zh-CN.md) · [文档索引](README.zh-CN.md)

## 组件边界

| 组件 | 职责 |
| --- | --- |
| [Vue 客户端](../web/src/App.vue) | 通话状态、媒体权限、信令与资源释放 |
| [会话](../web/src/call/session.js) · [邀请信令](../web/src/call/signaling.js) | 每次通话独立处理消息和计时。挂断或取消后清理计时器，晚到的旧消息失效。 |
| [电话](../web/src/phone/PhoneHome.vue) · [接听线路](../web/src/phone/line.js) · [本机数据](../web/src/phone/book.js) · [设备](../web/src/phone/device.js) | 本机身份、联系人、记录和标签页归属 |
| [会话密钥](../web/src/rtc/e2ee.js) · [媒体 Worker](../web/src/rtc/e2ee-worker.js) · [播放](../web/src/rtc/playback.js) | 对端认证、编码帧与本机输出 |
| [诊断](../web/src/diagnostics/Diagnostics.vue) · [报告传输](../web/src/diagnostics/reportLink.js) | 本机自测和用户主动投递在线收件页 |
| [Rust 服务](../api/src/main.rs) | Axum/Tokio WebSocket、路由、内存限额、TURN 凭证与汇总指标 |
| [Caddy](../web/Caddyfile) · [coturn](../deploy/turnserver.conf) | 网页入口和可选媒体中继 |

## 目录与依赖

- [Web 入口](../web/src/main.js)挂载电话或诊断页。`phone/` 管理号码、通讯录和通话视图，`shared/` 存放通用界面组件与翻译。
- `rtc/` 封装媒体与加密。通话与自测共用[麦克风互斥锁和采集约束](../web/src/rtc/microphone.js)。`diagnostics/` 保存通话统计，用户打开诊断页时再加载自测与报告界面。
- `api/src/main.rs` 保持单文件运行入口，[Rust 单元测试](../api/src/tests.rs)仅用于测试构建。`tests/unit/` 放置 JavaScript 和 Python 单元测试，`tests/e2e/` 覆盖浏览器流程。
- `deploy/` 集中维护密钥初始化、Nginx 示例和 coturn 配置。`tools/` 负责生成、检查公开源码包。

## 通话流程

浏览器注册公钥并签署一次性挑战。Web Lock 选出接听标签页，关闭后由等待页接管。BroadcastChannel 同步本机视图。匿名邀请使用独立房间凭据，两条流程最终通过 `/ws` 建立双人会话。

浏览器在协商前安装双向编码帧处理器。身份认证绑定 DTLS 指纹。认证和连接成功、首帧成功解密后才播放。信令进程不解码语音。房间关闭后释放内存状态，服务重启会中断通话并清空在线和限流状态。只运行单实例。

## 兼容性

对 SPKI 公钥做 SHA-256 后编码为 52 位 Base32 指纹，前 16 位是短号。首次验证通话可绑定完整指纹。「更换本机号码」替换本机身份并保留联系人和记录。「删除全部本地数据」会将它们一并清除。各浏览器来源的数据相互独立。

升级时保留历史 `mimiim` 数据库名、频道名、协议标签和指标前缀，避免部署改名导致旧身份不可用。另见[决策记录](ADR.zh-CN.md)与[安全说明](SECURITY.zh-CN.md)。
