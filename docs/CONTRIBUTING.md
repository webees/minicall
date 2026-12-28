# Contributing

[English](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md) · [Documentation](README.md)

Read the [code of conduct](CODE_OF_CONDUCT.md) and [architecture](ARCHITECTURE.md). Check the [MITNC-1.0 license](../LICENSE) before distributing any changes. Discuss user-visible or protocol changes with the maintainer before implementation. Keep proposals small and describe the behavior they replace.

## Work locally

Use a current stable Rust toolchain with rustfmt and Clippy, OpenSSL development libraries, Node.js 22.12 or later, npm, Python 3.9+ and Docker Compose v2.24.4+. Start in the repository root. On Debian install `build-essential pkg-config libssl-dev`. If Homebrew cannot locate libcrypto on macOS, install `openssl@3` and run `export LIBRARY_PATH="$(brew --prefix openssl@3)/lib"`.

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

`test:ui` previews the built site on loopback port 4173 and checks language and layout without an active call. You can set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to an installed browser. For fast UI iteration run `npm --prefix web run dev`. Vite serves `/` and `/debug` and forwards `/ws` to a separately started local backend on port 8080. Compose does not publish that port. Use [the complete stack](DEPLOYMENT.md) to test calls.

## Integration tests

Use an isolated machine with local defaults and disposable credentials. Do not run this on a shared deployment. The test build exposes hooks, may replace containers and uses a fake microphone. Allow time for per-IP limits to reset between suites.

```sh
python3 deploy/diagnostic-auth.py --init
VITE_ENABLE_TEST_HOOKS=1 docker compose up -d --build
npm --prefix tests test
```

For the optional WebKit smoke test run `(cd tests && npx playwright install webkit && node e2e/webkit.mjs)`. For inbox tests supply `DIAGNOSTIC_TEST_PASS` securely in the local environment and run `npm --prefix tests run test:inbox`. Without that variable the suite skips protected flows. Never use a live inbox credential. Restore the regular build even on failure with `VITE_ENABLE_TEST_HOOKS=0 docker compose up -d --build`.

## Propose a change

- Include reproduction steps, tests, affected browsers, deployment impact and remaining uncertainty. Use synthetic data. Follow the [private reporting policy](SECURITY.md) for sensitive issues.
- Preserve credential formats, protocol labels and IndexedDB compatibility. Document migrations and decisions in [ADR](ADR.md). Update default English and corresponding Simplified Chinese documentation together.
- Commit lockfiles alongside dependency changes. Explain new dependencies. Keep credentials, certificates, diagnostics and generated assets from local runs out of changes.
- Add public files to the explicit list in [the package checker](../tools/source.py). Review the [release checklist](RELEASE_CHECKLIST.md). CI checks the source list, configuration, unit tests, production build and Chromium UI. End-to-end calling and real-device checks are separate.
