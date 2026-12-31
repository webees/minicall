# Architecture

[English](ARCHITECTURE.md) · [简体中文](ARCHITECTURE.zh-CN.md) · [Documentation](README.md)

## Boundaries

| Component | Responsibility |
| --- | --- |
| [Vue client](../web/src/App.vue) | Call state, media permissions, signaling and teardown |
| [Call session](../web/src/call/session.js) · [Invitation signaling](../web/src/call/signaling.js) | Serialize messages per call, cancel deadlines on teardown and discard late events from older calls. |
| [Phone](../web/src/phone/PhoneHome.vue) · [Phone line](../web/src/phone/line.js) · [Book](../web/src/phone/book.js) · [Device](../web/src/phone/device.js) | Local identity, contacts, history and tab ownership |
| [Session keys](../web/src/rtc/e2ee.js) · [Media worker](../web/src/rtc/e2ee-worker.js) · [Playback](../web/src/rtc/playback.js) | Peer authentication, encoded frames and local output |
| [Diagnostics](../web/src/diagnostics/Diagnostics.vue) · [Report transport](../web/src/diagnostics/reportLink.js) | Local probes and explicit delivery to a live inbox |
| [Rust service](../api/src/main.rs) | Axum/Tokio WebSockets, routing, in-memory limits, TURN credentials and aggregate metrics |
| [Caddy](../web/Caddyfile) · [coturn](../deploy/turnserver.conf) | Browser entry point and optional media relay |

## Layout and dependencies

- The [web entry point](../web/src/main.js) mounts the phone or diagnostics view. The `phone/` modules own the number, contacts and call views. Reusable components and translations live under `shared/`.
- The `rtc/` modules handle media and encryption. Calls and self-tests share the [microphone lock and constraints](../web/src/rtc/microphone.js). The `diagnostics/` modules collect call statistics and load the self-test and report screens on demand.
- `api/src/main.rs` remains a single-file service. [Rust unit tests](../api/src/tests.rs) compile only for tests. The `tests/unit/` directory holds JavaScript and Python tests and `tests/e2e/` covers browser flows.
- The `deploy/` directory groups credential initialization, Nginx and coturn configuration. Use `tools/` to check and package public sources.

## Call lifecycle

The browser registers a public key and signs a fresh challenge. A Web Lock selects a receiving tab. Other tabs can take over after it closes. BroadcastChannel updates local views. An anonymous invitation instead uses a separate room credential. Both paths converge on a two-peer session over `/ws`.

The browser installs both encoded frame transforms before negotiation. Authentication binds the session to DTLS fingerprints. Playback starts after authentication, connection and successful decryption. The signaling process never decodes audio. Closing a room releases its in-memory state. Restarting the service interrupts calls, presence and rate limits. Run one instance.

## Compatibility

A short number is the first 16 characters of the 52-character Base32 SHA-256 fingerprint of the SPKI public key. The first verified call can pin a full fingerprint. An identity reset keeps records and contacts while replacing the local number. Deleting all local data removes both. One browser origin owns one local data set.

Preserve the legacy `mimiim` database, channel, protocol labels and metric prefix across upgrades. Renaming a deployment alone must not strand identities. See [decisions](ADR.md) and [security](SECURITY.md).
