# Call diagnostics

[English](DIAGNOSTICS.md) · [简体中文](DIAGNOSTICS.zh-CN.md) · [Documentation](README.md)

## A guided call

1. The operator opens `/debug`, selects **Report Inbox**, enters the diagnostic passphrase and selects **Confirm**. Keep this page open. Choose **Invite to Test Call**, then **Copy Test Link** and share it privately with one person.
2. The caller opens that link, chooses **Start Diagnostics** and allows microphone access. Follow the prompts for quiet, three seconds of speech and the audible test. The guided flow includes a short encrypted call of about 20 seconds.
3. The caller reviews the report and chooses **Send Report** while the inbox is online. **Delivered** indicates a receipt. The operator can download a report before leaving. One inbox holds up to 20 reports in page memory. Closing, reloading, signing out or losing the connection can clear them.

## Local checks

Opening `/debug` directly runs a self-test after a click. Use the copy option when no receiver is available. To include statistics from a normal call, hang up and open **Fingerprint → Call Diagnostics** in the same page, without refreshing. A new tab cannot recover them. Microphone denial can still allow synthetic loopback checks. Some unsupported browsers provide only environmental data.

- Capture compares requested and applied constraints for echo cancellation, noise suppression and gain control. Higher dBFS values indicate louder samples. Inspect clipping, silence and frequency bands alongside each other.
- After microphone capture stops, synthetic 750 Hz, 2250 Hz and silence probes compare local Opus with the encrypted worker path. These probes need no room or TURN. Local tests cannot demonstrate that a physical speaker played sound or replicate a remote network.
- With report schema `call-audio/5`, compare `test.encrypted.reverse`, `test.serial` and `lastCall.timelineMs`. A `done` status means a measurement finished. Real-call data can include loss, jitter, concealed samples, decryption, output recovery, timing, end phase and close code. Missing fields mean the browser did not supply the measurement. Scheduling, backgrounding and power saving can affect timing.
- Reports include potentially identifying device, system, browser and network characteristics. The app does not include audio recordings in reports. Share them only with a trusted operator. Avoid posting full reports, invitation links or other identifiers in issues.

## Silence or noise on mobile

Check microphone permissions in the host app and browser, media volume, Bluetooth routing and mute status. Keep the app visible. The client tries automatic playback recovery before asking for a tap. Use headphones on both sides in separate rooms. Compare the same call in the system browser and the embedded browser. Switching browsers changes local identity. If the embedded browser lacks encoded transforms, use a supported browser. Record the affected direction and versions, then compare both endpoints before drawing conclusions.
