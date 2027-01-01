# Quality gates

[English](QUALITY.md) · [简体中文](QUALITY.zh-CN.md) · [Documentation](README.md)

Score one candidate built from a fresh extraction. Each gate earns 10 points only when all its checks pass. A missing result, skip, failed attempt or retry earns zero for that gate. After a fix, rerun the full set on the new candidate. The acceptance threshold is 100/100.

| Gate | Evidence required |
| --- | --- |
| 1. Public source | The allowlist matches the Git working tree. Two ZIP builds are byte-identical. Extracted sources pass the file, link, translation pair and loading-style CSP checks. |
| 2. API | Rust formatting passes, Clippy reports no warnings on all targets and at least 32 locked tests pass, including room ownership and limits. |
| 3. Client and setup | At least 10 Node tests and 16 Python tests pass, including Unicode passphrase limits, repeat initialization and rejecting incomplete or duplicate results. |
| 4. Configuration | Default, reverse proxy and isolated Compose files resolve using sample values. The isolated API health check passes. The HTTPS homepage matches the deployed test image’s entry file. |
| 5. Distribution | Build the production web assets and image without test hooks. Verify the loading style against the CSP. Compare the licenses in the web build, release image and both running service images with the repository license, byte for byte. |
| 6. Phone UI | At least 10 preview and 20 phone tests cover languages, layout, contacts and dialing. The initial HTML, JS and CSS must fit in 150 KiB raw and 54 KiB with Brotli. Check caching, lazy loading, one local read transaction and large-list search. |
| 7. Session lifecycle | Run each of at least 12 session cases three times in preview. Cover concurrent dialing, cancellation, delayed permission, browser locks and timeouts. |
| 8. Calls and cleanup | At least 17 call cases pass. In forced TURN invitations and direct calls, both ends of the selected ICE pair must be relays on each peer. An ambiguous nomination cannot prove relay use. Joins and forwarded signals are nonzero. All counters start at zero. All rooms close after each browser suite. WebKit adds and releases one room. No active or pending connections, capacity rejections, rate limiting or dropped signals remain. |
| 9. Audio and reports | At least 14 audio and 3 inbox cases pass, including playback recovery and encrypted report delivery with a disposable passphrase. |
| 10. Browser integration | Run all 66 or more Chromium cases together in one isolated environment and complete a WebKit touch call. Both peers decrypt at least three frames. Web Audio connects to the output, the sender track mutes and resumes, and both sides release tracks and return to the dialer. |

## Reproduce the result

Follow the [setup instructions](CONTRIBUTING.md). From the Git working tree, run the same command as [CI](../.github/workflows/ci.yml).

```sh
python3 -B tools/verify.py
```

The [runner](../tools/verify.py) starts with an empty scorecard. It packages the current sources twice, then builds and tests a fresh extraction with disposable credentials. It checks that the working tree, extracted files and archive are still the same at the end. No earlier test report is an input. The [result checker](../tools/quality.py) matches individual records against the test totals and each Playwright run against an independent `--list` inventory. Every run must exit successfully. Duplicate executions, invalid times, absent runs, skipped tests and retries fail verification. Chromium totals must match the sum across suites, and the preview session count must match three runs per case.

Review `dist/quality.json` alongside `dist/minicall-source.zip`. The score applies only to that ZIP's SHA-256. Look for `status: passed` and a successful exit. A failed run stops early and gives no credit for incomplete gates. An interrupted run may leave a `running` report. To test the checker itself, the unit suite removes each measurement in turn, supplies invalid counters, breaks package contents and feeds in a successful message from a failing process.

These checks use synthetic audio, simulated touch and an isolated Docker bridge. They cannot establish sound quality on a particular phone, browser or carrier. Follow the [release checklist](RELEASE_CHECKLIST.md) for real devices, deployment, rights and human review. The score conveys no independent audit or license approval. [MITNC-1.0](../LICENSE) has use restrictions.
