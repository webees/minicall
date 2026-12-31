# Release checklist

[English](RELEASE_CHECKLIST.md) · [简体中文](RELEASE_CHECKLIST.zh-CN.md) · [Documentation](README.md)

Use this checklist for each candidate. Record the revision, tool versions, operating systems, browser versions, results, skipped checks and known limitations. A listed check does not imply a passing result.

## Distribution

- [ ] Confirm ownership of code, translations and phone artwork. Include the [MITNC-1.0 license](../LICENSE) and applicable notices with distributions. Verify the copyright attribution and both README files. Review third-party terms for source, bundles and images separately.
- [ ] Enable a private reporting channel, document it, assign maintainers and configure protected branches and required CI checks in the hosting service.
- [ ] Review the exact public file list, any Git history and media metadata for private information. Run `python3 tools/source.py --zip`. Inspect `dist/minicall-source.zip` and record the printed SHA-256. Packaging creates a local artifact only.
- [ ] Use a clean extraction to repeat the [contributor checks](CONTRIBUTING.md). Review dependency updates, run `cargo audit` when installed, and run `npm audit` in both npm projects against an approved registry. Publish only with explicit approval.

## Functional acceptance

- [ ] Run the [ten quality gates](QUALITY.md) on the same extracted source. Record the revision, archive SHA-256, environment and any failures. Separately verify two-way calls, echo and interruption recovery on two real phones.

- [ ] On two fresh profiles test calling, rejection, cancellation, busy and offline handling. Confirm first-use pinning, a fingerprint conflict, contact deletion and the 200-record bound. Verify only one tab receives calls.
- [ ] Test invitation joining, a third participant being refused, expired links and wrong credentials. Verify consent before number exchange. Confirm session cleanup and a second call.
- [ ] Test microphone denial, cancellation, automatic audio recovery, remote mute, network interruption, reconnection and a call lasting longer than the TURN credential lifetime. Confirm authenticated encrypted media for direct and relay paths.
- [ ] Test both languages on desktop Chromium, WebKit, Android Chrome, iOS Safari and relevant embedded browsers. Check keyboard focus, small screens, accessibility, touch, system permission prompts and real earpiece output.
- [ ] Check guided diagnostics, offline receiver behavior, explicit send, receipt and clearing. Do not attach real reports to public artifacts.

## Operations

- [ ] Validate both front proxy configurations, TLS renewal, internal endpoints, origin handling, limits and the [rollback procedure](DEPLOYMENT.md). Use a dedicated test environment. Confirm that production assets omit test hooks.
- [ ] Document release changes, compatibility, upgrade instructions, known gaps and artifact digests in English and Chinese.
