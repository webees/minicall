# Contributing

[English](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md) · [Documentation](README.md)

Read the [code of conduct](CODE_OF_CONDUCT.md) and [architecture](ARCHITECTURE.md). Check the [MITNC-1.0 license](../LICENSE) before distributing any changes. Discuss user-visible or protocol changes with the maintainer before implementation. Keep proposals small and describe the behavior they replace.

## Work locally

Run commands from the root of the Git working tree. Use stable Rust with rustfmt and Clippy, OpenSSL development libraries, Node.js 22.12+, npm, Python 3.9+, curl 7.71+ and Docker Compose v2.24.4+. On Debian install `build-essential pkg-config libssl-dev curl`. If macOS cannot locate libcrypto, install Homebrew `openssl@3` and run `export LIBRARY_PATH="$(brew --prefix openssl@3)/lib"`.

Prepare the host browsers once, then repeat after changing Playwright versions.

```sh
npm --prefix tests ci
(cd tests && npx playwright install chromium webkit)
```

On a fresh Debian or Ubuntu host, run `(cd tests && npx playwright install --with-deps chromium webkit)` in place of the browser install command to include system libraries.

To use existing host browsers, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` and `PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` to their executable paths.

## Full verification

Use Docker on Linux or OrbStack on macOS. Keep ports `4173` and `19443` free and reserve the bridge subnets `172.29.0.0/29` and `192.0.2.0/29` from [the test configuration](../tests/compose.smoke.yml). Run one verification at a time.

```sh
python3 -B tools/verify.py
```

The [verifier](../tools/verify.py) writes `dist/quality.json` and `dist/minicall-source.zip`. It builds and runs browser tests from a fresh temporary extraction. Integration tests use a randomly named Compose project. Chromium runs on an isolated bridge with coturn and the web service. WebKit runs on the host. See the [quality gates](QUALITY.md) for acceptance criteria and real-device checks.

A complete local run requires macOS WebKit with encoded media transforms. Playwright WebKit on Linux lacks this API. CI runs the WebKit call against an isolated Rust API and web preview on macOS loopback. The Ubuntu job matches the commit, workflow run, attempt and source file digest before combining WebKit measurements with Docker and Chromium checks. Rerun the entire workflow to keep both jobs on the same attempt.

## Quick checks

Run only the checks relevant to your change. For web development install dependencies with `npm --prefix web ci`, then start Vite with `npm --prefix web run dev`. Vite serves `/` and `/debug` and forwards `/ws` to a separately started API on local port `8080`. Compose keeps that port internal.

```sh
(cd api && cargo fmt --check && cargo test --locked && cargo clippy --locked --all-targets -- -D warnings)
python3 -B -m unittest discover -v -s tests/unit -p '*_test.py'
python3 -B tools/source.py
npm --prefix tests run test:unit
npm --prefix web run build
npm --prefix tests run test:ui
npm --prefix tests run test:session -- --repeat-each=3
```

The UI and session checks preview the web build on port `4173`. Rebuild after changing web code.

## Propose a change

- Include reproduction steps, tests, affected browsers, deployment impact and remaining uncertainty. Use synthetic data. Follow the [private reporting policy](SECURITY.md) for sensitive issues.
- Preserve credential formats, protocol labels and IndexedDB compatibility. Document migrations and decisions in [ADR](ADR.md). Update default English and corresponding Simplified Chinese documentation together.
- Commit lockfiles alongside dependency changes. Explain new dependencies. Keep credentials, certificates, diagnostics and generated assets from local runs out of changes.
- Add public files to the explicit list in [the package checker](../tools/source.py). Review the [release checklist](RELEASE_CHECKLIST.md).
