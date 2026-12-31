# Security policy

[English](SECURITY.md) · [简体中文](SECURITY.zh-CN.md) · [Documentation](README.md)

## Report privately

For a private report, use **Security → Advisories → Report a vulnerability** on the project's GitHub repository if enabled. Otherwise contact the deployment operator through an established private channel. If neither route exists, withhold sensitive details until a maintainer publishes one. Never put credentials, invitation URLs, diagnostic exports or personal data in a public issue. Include the affected revision, environment, observed impact and a minimal sanitized description. No supported release series or response deadline has been announced.

## Trust model

The client requires a secure context, Web Crypto, Opus and encoded transforms in both directions. It uses `RTCRtpScriptTransform` or compatible sender and receiver `createEncodedStreams()` interfaces. The call ends if these protections cannot be established. The relay transports encrypted media. Participants and their devices can still hear or record a call. Trust the app origin and its delivered scripts. A compromised endpoint, extension or malicious frontend can access clear audio.

Signaling reveals metadata such as addresses, timing, public keys and routing information. Peers may learn network addresses through ICE. Anonymous room mode does not provide network anonymity. Compare full device fingerprints independently before trusting new contacts. A matching short number alone cannot confirm a person's identity. IndexedDB uses origin isolation. Local history is readable to scripts on that origin.

## Session protection

- A random eight-character room ID and a browser-generated 26-character Crockford Base32 secret form an invitation. A URL fragment stays outside the HTTP request but can be copied, synced or read by page scripts. Treat it as a bearer credential. The signaling service receives a derived value and stores a second SHA-256 verifier in memory.
- Peers use ephemeral P-256 ECDH, HKDF-SHA-256, fresh nonces and role-specific authentication. The authenticated transcript includes the room, roles, both ephemeral keys, nonces and SDP fingerprints. Number calls additionally use ECDSA device signatures. The public number is never a shared password.
- The worker encrypts Opus frames with directional AES-256-GCM keys. Each 12-byte nonce contains a direction marker and a 64-bit counter. Receivers check the direction and a 256-frame replay window. ICE restarts preserve the authenticated DTLS fingerprints.
- A diagnostic inbox uses a salted PBKDF2-SHA-256 verifier with 600,000 iterations and a challenge bound to its public key. Protect the verifier like a credential. Reports use separate ECDH, HKDF and AES-GCM. The sender relies on the service to route to the correct inbox. Downloaded reports are sensitive.

## Default controls

| Scope | Limit |
| --- | --- |
| Rooms | Two participants, one hosted room per address, 20 rooms globally. A new invitation can replace only an empty waiting invitation at the same address. Ringing, negotiating and active calls stay in place. |
| Rate | 10 creates and 30 joins per IP per minute, 20 creates globally per minute |
| Wrong invitation credentials | Five in a rolling 24 hours lead to a 24-hour ban. A missing room does not count. A wrong secret leaves the room intact. |
| WebSocket | 256 connections, four per IP, 40 slots reserved from pending authentication, three seconds for initial authentication, 32 KiB messages |
| Diagnostics | One receiver, 24 watcher permits subject to connection limits, five login attempts and ten sends per IP per minute |
| TURN | Credentials issued to paired peers, renewed while active. Ending a call does not instantly revoke an existing allocation. |

IPv6 accounting groups by `/64`. WebSocket origin checks rely on a trusted proxy. Forwarded headers are accepted only from the configured peer. Keep the backend private. TLS protects transport. The Caddy policies restrict scripts, frames, referrers and device access. Do not enable test hooks on public builds. A restart clears in-memory limits. See [deployment](DEPLOYMENT.md) and [diagnostics](DIAGNOSTICS.md). These are design properties, with no claim of independent security certification.
