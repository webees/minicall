# 贡献指南

[English](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md) · [文档索引](README.zh-CN.md)

请先阅读[行为准则](CODE_OF_CONDUCT.zh-CN.md)和[架构](ARCHITECTURE.zh-CN.md)。分发改动前确认[MITNC-1.0 许可条款](../LICENSE)。涉及用户体验或协议的变更请先与维护者讨论。提案保持小范围，说明要改变的原行为。

## 本地开发

准备含 rustfmt、Clippy 的稳定版 Rust 工具链、OpenSSL 开发库、Node.js 22.12 或更新版本、npm、Python 3.9 以上和 Docker Compose v2.24.4 以上。以下命令从项目根目录执行。Debian 需安装 `build-essential pkg-config libssl-dev`。macOS 的 Homebrew 找不到 libcrypto 时，安装 `openssl@3` 并执行 `export LIBRARY_PATH="$(brew --prefix openssl@3)/lib"`。

```sh
(cd api && cargo fmt --check && cargo test --locked && cargo clippy --locked --all-targets -- -D warnings)
python3 tests/unit/setup_test.py
python3 tools/source.py
npm --prefix web ci
npm --prefix tests ci
npm --prefix tests run test:unit
npm --prefix web run build
(cd tests && npx playwright install chromium)
npm --prefix tests run test:ui
```

`test:ui` 用回环端口 4173 预览构建结果，检查语言和排版，无需真实通话。可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定现有浏览器。快速调整 UI 时运行 `npm --prefix web run dev`。Vite 提供 `/` 和 `/debug`，将 `/ws` 转发到单独启动的本机 8080 后端。Compose 不发布该端口，通话测试请使用[完整服务](DEPLOYMENT.zh-CN.md)。

## 集成测试

使用独立测试机、本地默认值和临时凭据。请勿在共享部署执行。测试构建会开放测试接口，可能替换容器，并使用模拟麦克风。测试组之间会等待 IP 限频窗口重置。

```sh
python3 deploy/diagnostic-auth.py --init
VITE_ENABLE_TEST_HOOKS=1 docker compose up -d --build
npm --prefix tests test
```

可选 WebKit 冒烟测试执行 `(cd tests && npx playwright install webkit && node e2e/webkit.mjs)`。收件测试请在本地环境安全提供 `DIAGNOSTIC_TEST_PASS` 后执行 `npm --prefix tests run test:inbox`。缺少变量时跳过受保护的流程。不要使用生产收件密码。即便测试失败也要执行 `VITE_ENABLE_TEST_HOOKS=0 docker compose up -d --build` 恢复正式构建。

## 提交变更建议

- 说明复现步骤、已做测试、受影响的浏览器、部署影响和未确认项。使用合成数据，敏感问题按[安全政策](SECURITY.zh-CN.md)私下反馈。
- 保持凭据格式、协议标签和 IndexedDB 兼容。迁移及决策写入[架构决策记录](ADR.zh-CN.md)。默认英文文档和对应简体中文文档同步更新。
- 依赖改动同时提交锁文件，说明新增依赖的必要性。禁止提交凭据、证书、诊断数据和本地运行产物。
- 新公开文件加入[源码包检查脚本](../tools/source.py)的明确清单。核对[发布清单](RELEASE_CHECKLIST.zh-CN.md)。CI 检查源码清单、配置、单元测试、正式构建和 Chromium 界面。端到端通话及真机验收单独执行。
