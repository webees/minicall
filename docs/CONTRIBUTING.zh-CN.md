# 贡献指南

[English](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md) · [文档索引](README.zh-CN.md)

请先阅读[行为准则](CODE_OF_CONDUCT.zh-CN.md)和[架构](ARCHITECTURE.zh-CN.md)。分发改动前确认[MITNC-1.0 许可条款](../LICENSE)。涉及用户体验或协议的变更请先与维护者讨论。提案保持小范围，说明要改变的原行为。

## 本地开发

从 Git 工作树根目录执行命令。准备含 rustfmt、Clippy 的稳定版 Rust 工具链、OpenSSL 开发库、Node.js 22.12 以上、npm、Python 3.9 以上、curl 7.71 以上和 Docker Compose v2.24.4 以上。Debian 需安装 `build-essential pkg-config libssl-dev curl`。macOS 找不到 libcrypto 时，用 Homebrew 安装 `openssl@3` 并运行 `export LIBRARY_PATH="$(brew --prefix openssl@3)/lib"`。

首次使用或更换 Playwright 版本后，先在宿主机安装测试依赖和浏览器。

```sh
npm --prefix tests ci
(cd tests && npx playwright install chromium webkit)
```

全新 Debian 或 Ubuntu 环境请将浏览器安装命令换成 `(cd tests && npx playwright install --with-deps chromium webkit)`，同时安装系统依赖。

使用已安装的浏览器时，可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 和 `PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` 指定宿主机上的可执行文件路径。

## 完整验收

使用 Linux 上的 Docker 或 macOS 上的 OrbStack。请预留 `4173`、`19443` 端口，以及[测试配置](../tests/compose.smoke.yml)指定的 `172.29.0.0/29` 和 `192.0.2.0/29` 网桥子网。同一时间只运行一次验收。

```sh
python3 -B tools/verify.py
```

[验收脚本](../tools/verify.py)生成 `dist/quality.json` 和 `dist/minicall-source.zip`。构建和浏览器测试均在全新解压的临时目录运行。集成测试使用随机命名的 Compose 项目。Chromium、coturn 和网页服务共用隔离网桥，WebKit 在宿主机运行。通过条件和真机复核要求见[质量门槛](QUALITY.zh-CN.md)。

本地完整验收需使用支持媒体帧转换的 macOS WebKit。Linux 版 Playwright WebKit 缺少此接口。CI 在 macOS 上通过回环地址运行独立的 Rust API 和网页预览，验证加密通话。Ubuntu 作业核对提交、工作流运行编号、执行次数和源码文件摘要后，合并 WebKit 实测结果与 Docker、Chromium 检查。请重跑整个工作流，避免混用不同次数的结果。

## 快速检查

开发时可按改动选择检查项。调整网页前，先用 `npm --prefix web ci` 安装依赖，再运行 `npm --prefix web run dev` 启动 Vite。Vite 提供 `/` 和 `/debug`，将 `/ws` 转发到独立启动的本机 `8080` 端口上的 API。Compose 默认只在内部开放该端口。

```sh
(cd api && cargo fmt --check && cargo test --locked && cargo clippy --locked --all-targets -- -D warnings)
python3 -B -m unittest discover -v -s tests/unit -p '*_test.py'
python3 -B tools/source.py
npm --prefix tests run test:unit
npm --prefix web run build
npm --prefix tests run test:ui
npm --prefix tests run test:session -- --repeat-each=3
```

界面和会话测试都通过 `4173` 端口预览构建结果。修改网页后需先重新构建。

## 提交变更建议

- 说明复现步骤、已做测试、受影响的浏览器、部署影响和未确认项。使用合成数据，敏感问题按[安全政策](SECURITY.zh-CN.md)私下反馈。
- 保持凭据格式、协议标签和 IndexedDB 兼容。迁移及决策写入[架构决策记录](ADR.zh-CN.md)。默认英文文档和对应简体中文文档同步更新。
- 依赖改动同时提交锁文件，说明新增依赖的必要性。禁止提交凭据、证书、诊断数据和本地运行产物。
- 新公开文件加入[源码包检查脚本](../tools/source.py)的明确清单。核对[发布清单](RELEASE_CHECKLIST.zh-CN.md)。
