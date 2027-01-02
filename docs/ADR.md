# Architecture decision records

[English](ADR.md) · [简体中文](ADR.zh-CN.md) · [Documentation](README.md)

## ADR-001 Keep the service in memory

One Rust process owns rooms, presence and limits. Restarting discards all three. Replicas would need shared coordination.

## ADR-002 Encode the invitation

Pack 40 room bits and 130 secret bits into 30 Base58 characters in the fragment. This avoids manual entry. Anyone with a copy can use it.

## ADR-003 Authenticate both roles

Derive separate invitation authentication keys for each role and cover both nonces, ephemeral keys and DTLS fingerprints. The peer validates the opposite role before enabling media.

## ADR-004 Keep audio only

Negotiate Opus and disable video. A single codec and two endpoints keep the media paths small. Unsupported clients must stop.

## ADR-005 Bound resource use

Limit hosting per address and total concurrent rooms. A bad credential counts against the requester and leaves the room available. Clients sharing an address share limits.

## ADR-006 Run coturn separately

Direct connections save relay bandwidth. A separate relay supports restrictive networks and handles ciphertext. Temporary credentials can outlive the call.

## ADR-007 Bind calls to browser identities

A non-exportable signing key proves possession. Web Locks choose the active tab. Anonymous calls disclose the number to a peer only with mutual consent.

## ADR-008 Keep contacts on the device

IndexedDB isolates records by origin. Names live in contacts. A key available to the same page would not protect local history from compromised scripts.

## ADR-009 Separate measurements from diagnosis

Local probes produce measurements and error codes. A completed test alone cannot establish audible quality. Transfer requires a user action.

## ADR-010 Guide the diagnostic call

Reuse the call components on the diagnostic page. Keep measurements and the live inbox independent of room teardown so a caller can send after hanging up.

## ADR-011 Install transforms before negotiation

Immediately after addTrack, attach both transforms to the same transceiver. Keep the microphone disabled until authentication succeeds and both local audio workers report ready. Start playback and show `2/2` only after the connection delivers a verified first audio frame. Packet counts measure transport activity and cannot establish decryption failure.

In normal calls, authentication starts a separate 25-second audio deadline. A worker error still ends the call immediately. On timeout, the report distinguishes worker startup, a missing first frame and an incomplete media connection.

## ADR-012 Recover output automatically

Try Web Audio when native playback stalls despite incoming packets. Mute the original element but preserve decoding. Ignore silent volume, background pages and peer mute as switch triggers. Ask for a tap only when recovery needs user interaction.

## ADR-013 Isolate asynchronous work per call

Give each call its own signaling queue. Cancellation, guest departure and hangup can interrupt a pending microphone or identity request. The next call can ring immediately. Dialing has a 35-second fallback. Answering starts a separate negotiation deadline. A host waiting for an anonymous guest has no room timer.

## ADR-014 Preserve existing calls at a shared address

Allow one hosted room per address. A new invitation may replace a waiting anonymous room with no guest. While a call rings, negotiates or carries audio, reject new rooms without charging creation quota. Other devices behind the same address must wait for that call to end.

## ADR-015 Retry an interrupted invitation once

If a guest loses signaling before connecting, wait for any pending microphone request to finish and retry the same invitation once after 900 ms. Keep the microphone disabled and start fresh negotiation. Cancellation stops the retry. An explicit end, invalid invitation, denied permission or ended call never retries. A guest who cannot join may reuse the invitation while the host is still waiting.
