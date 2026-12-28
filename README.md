# minicall

[English](README.md) · [简体中文](README.zh-CN.md) · [Documentation](docs/README.md)

Private, two-person voice calls in the browser. Dial a browser-generated number or share a one-time room link. No account, database or native app is required.

A Vue 3 client encrypts Opus frames before WebRTC sends them. A single Rust process coordinates calls in memory. Browsers try a direct connection and can relay encrypted traffic through your coturn server. Read the [trust model](docs/SECURITY.md) before hosting calls for others.

## Run locally

Install Docker with Compose v2.24.4 or later and Python 3.9+. In the project root, run the following commands in a terminal. The initializer asks twice for a new diagnostic inbox password and preserves existing settings.

```sh
python3 deploy/diagnostic-auth.py --init
docker compose --env-file .env config --quiet
docker compose up -d --build
```

On Linux with rootful Docker, set [secret file ownership](docs/DEPLOYMENT.md) before starting the containers. The default Compose file publishes ports on the host. Use a trusted development machine and restrict inbound access. Open [localhost on port 9443](https://localhost:9443/) and trust the local Caddy CA on the test device. Microphone access requires a secure context. Run `docker compose down` to stop the stack and keep its certificate volumes.

## Make a call

1. Open the site in two separate browser profiles with microphone permission. Keep the receiving page in the foreground. Tabs in one profile share a number.
2. Choose **Copy Number** on the receiver. On the caller, select **Dial Number**, enter the 16 characters and accept the incoming call on the receiver. Unanswered calls end after 30 seconds.
3. Alternatively, choose **Invite to Call** and share the link privately. Anyone holding it can join while the host is waiting. Both parties must agree before an anonymous call shares numbers.
4. Save a contact from **Recents** or enter a number and a label under **Contacts**. For sensitive calls compare all 52 fingerprint characters over an independent trusted channel.

The browser stores your private key, contacts and the latest 200 call records on this origin. Changing browser, profile, host or port changes the identity you see. Clearing site data can permanently erase it. There is no offline ringing, cloud recovery or server-side call history. The app follows the primary browser language, using Chinese for `zh` locales and English otherwise.

## Guides

| Task | Reference |
| --- | --- |
| Deploy with Caddy or Nginx, configure TURN and monitor usage | [Deployment](docs/DEPLOYMENT.md) |
| Investigate silent, noisy or interrupted calls | [Diagnostics](docs/DIAGNOSTICS.md) |
| Understand identity, limits and private reporting | [Security](docs/SECURITY.md) |
| Explore the code and the decisions behind it | [Architecture](docs/ARCHITECTURE.md) · [Decisions](docs/ADR.md) |
| Test a change or prepare a release | [Contributing](docs/CONTRIBUTING.md) · [Acceptance checklist](docs/RELEASE_CHECKLIST.md) · [Conduct](docs/CODE_OF_CONDUCT.md) |

## License

minicall is source-available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). The identifier is `LicenseRef-MITNC-1.0`. This license restricts the parties defined in Section 2, including Anthropic and its affiliates, and falls outside the OSI Open Source Definition.

Section 2(c) allows independent users to choose their tools for their own non-Anthropic purposes. Redistribution must retain the notices and Section 2 restrictions. Third-party components retain their own licenses. See the [upstream 1.0 text](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE).
