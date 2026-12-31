import assert from "node:assert/strict";
import { webkit, expect } from "@playwright/test";

const base = process.env.MINICALL_WEBKIT_PREVIEW === "1" ? "http://127.0.0.1:4173"
  : `https://localhost:${process.env.MINICALL_TEST_PORT || 9443}`;
const browser = await webkit.launch({ executablePath: process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH });
const tap = (page, name) => page.getByRole("button", { name, exact: true }).tap();
const foreign = new Set();
let summary;
async function create() {
  const page = await browser.newPage({ locale: "zh-CN", ignoreHTTPSErrors: true, isMobile: true, hasTouch: true,
    permissions: ["microphone"], viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.protocol.startsWith("http") && url.origin !== base) foreign.add(url.host);
  });
  await page.goto(`${base}/?debug=1`);
  assert.ok(await page.evaluate(() => isSecureContext && typeof RTCRtpScriptTransform === "function"),
    "This WebKit lacks encoded media transforms. Run the encrypted call on macOS WebKit.");
  await page.waitForSelector("[data-line=online]");
  await page.evaluate(() => {
    const add = RTCPeerConnection.prototype.addTrack;
    RTCPeerConnection.prototype.addTrack = function (...args) {
      const sender = add.apply(this, args);
      window.callPeer = this;
      return sender;
    };
  });
  return page;
}
try {
  const caller = await create(), guest = await create();
  for (const [width, height] of [[390, 844], [320, 568], [568, 320]]) {
    await caller.setViewportSize({ width, height });
    await caller.touchscreen.tap(8, 60);
    await caller.touchscreen.tap(8, 60);
    const dimensions = await caller.evaluate(() => [document.body.scrollWidth, document.body.scrollHeight, visualViewport.scale]);
    assert.deepEqual(dimensions, [width, height, 1]);
    const buttons = caller.locator("button:visible");
    assert.ok(await buttons.count() > 0);
    assert.ok(await buttons.evaluateAll(items => items.every(item => item.offsetWidth >= 44 && item.offsetHeight >= 44)));
  }
  await tap(caller, "拨打号码");
  await caller.getByLabel("号码", { exact: true }).fill(await guest.locator(".number").innerText());
  await tap(caller, "呼叫");
  await tap(guest, "接听");
  const decryptedFrames = [];
  for (const page of [caller, guest]) {
    await page.waitForFunction(() => window.__mimiimDebug?.getState().decryptedFrames > 2);
    decryptedFrames.push(await page.evaluate(() => window.__mimiimDebug.getState().decryptedFrames));
    const sending = await page.evaluate(() => {
      window.localTracks = window.callPeer.getSenders().map(sender => sender.track);
      return window.localTracks.map(track => [track.kind, track.readyState, track.enabled]);
    });
    assert.deepEqual(sending, [["audio", "live", true]]);
    await expect(page.locator(".toast")).toHaveText("端到端加密已建立");
    await expect(page.locator("audio")).toHaveJSProperty("paused", false);
    assert.equal(await page.evaluate(() => document.body.scrollWidth === innerWidth && document.body.scrollHeight <= innerHeight), true);
  }
  await expect(caller.getByText("切换音频")).toHaveCount(0);
  await caller.locator("audio").evaluate(audio => audio.pause());
  await expect(caller.locator("audio")).toHaveJSProperty("paused", false);
  await expect(caller.locator("audio")).toHaveJSProperty("muted", false);
  await caller.locator("audio").evaluate(audio => {
    window.AudioContext = class extends AudioContext {
      constructor(...args) { super(...args); window.output = this; }
      createMediaStreamSource(stream) {
        const source = super.createMediaStreamSource(stream);
        const connect = source.connect.bind(source);
        source.connect = (target, ...args) => {
          const output = connect(target, ...args);
          if (target === this.destination) window.outputConnected = true;
          return output;
        };
        return source;
      }
    };
    audio.dispatchEvent(new Event("error"));
  });
  await caller.waitForFunction(() => window.output?.state === "running");
  await expect(caller.locator("audio")).toHaveJSProperty("muted", true);
  const outputConnected = await caller.evaluate(() => window.outputConnected);
  assert.equal(outputConnected, true);
  const enabled = () => caller.evaluate(() => {
    const [sender] = window.callPeer.getSenders();
    if (sender.track !== window.localTracks[0] || sender.track.readyState !== "live") throw new Error("Sender changed");
    return sender.track.enabled;
  });
  const senderEnabled = [await enabled()];
  await tap(caller, "静音");
  await guest.waitForSelector(".mute-mark");
  senderEnabled.push(await enabled());
  await tap(caller, "取消静音");
  await expect(guest.locator(".mute-mark")).toHaveCount(0);
  senderEnabled.push(await enabled());
  assert.deepEqual(senderEnabled, [true, false, true]);
  await tap(guest, "结束");
  const releasedTracks = [];
  let dialPages = 0;
  for (const page of [caller, guest]) {
    await expect(page.locator(".dial")).toBeVisible();
    dialPages += await page.locator(".dial:visible").count();
    const states = await page.evaluate(() => window.localTracks.map(track => track.readyState));
    assert.deepEqual(states, ["ended"]);
    assert.equal(await page.evaluate(() => window.callPeer.signalingState), "closed");
    releasedTracks.push(states.length);
  }
  assert.equal(dialPages, 2);
  await caller.waitForFunction(() => window.output.state === "closed");
  assert.equal(foreign.size, 0);
  summary = { browser: browser.browserType().name(), decryptedFrames, senderEnabled, releasedTracks, dialPages, outputConnected };
} finally {
  await browser.close();
}
console.log(JSON.stringify(summary));
