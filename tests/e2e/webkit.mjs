import assert from "node:assert/strict";
import { webkit, expect } from "@playwright/test";

const host = `localhost:${process.env.MINICALL_TEST_PORT || 9443}`;
const browser = await webkit.launch({ executablePath: process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH });
const tap = (page, name) => page.getByRole("button", { name, exact: true }).tap();
const foreign = new Set();
async function create() {
  const page = await browser.newPage({ locale: "zh-CN", ignoreHTTPSErrors: true, isMobile: true, hasTouch: true,
    permissions: ["microphone"], viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.protocol.startsWith("http") && url.host !== host) foreign.add(url.host);
  });
  await page.goto(`https://${host}/?debug=1`);
  await page.waitForSelector("[data-line=online]");
  return page;
}
try {
  const caller = await create(), guest = await create();
  for (const [width, height] of [[390, 844], [320, 568], [568, 320]]) {
    await caller.setViewportSize({ width, height });
    await caller.touchscreen.tap(8, 60);
    await caller.touchscreen.tap(8, 60);
    const dimensions = await caller.evaluate(() => [document.body.scrollWidth, document.body.scrollHeight,
      visualViewport.scale, [...document.querySelectorAll("button")].every(button => button.offsetWidth >= 44 && button.offsetHeight >= 44)]);
    assert.deepEqual(dimensions, [width, height, 1, true]);
  }
  await tap(caller, "拨打号码");
  await caller.getByLabel("号码", { exact: true }).fill(await guest.locator(".number").innerText());
  await tap(caller, "呼叫");
  await tap(guest, "接听");
  for (const page of [caller, guest]) {
    await page.waitForFunction(() => window.__mimiimDebug?.getState().decryptedFrames > 2);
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
    };
    audio.dispatchEvent(new Event("error"));
  });
  await caller.waitForFunction(() => window.output?.state === "running");
  await expect(caller.locator("audio")).toHaveJSProperty("muted", true);
  await tap(caller, "静音");
  await guest.waitForSelector(".mute-mark");
  await tap(guest, "结束");
  await caller.waitForSelector(".dial");
  await caller.waitForFunction(() => window.output.state === "closed");
  assert.equal(foreign.size, 0);
  console.log("WebKit mobile layout, touch, encrypted audio, mute and hangup passed");
} finally {
  await browser.close();
}
