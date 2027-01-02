const { test, expect } = require("@playwright/test");

function attachDebug(page, name) {
  page.on("console", (message) => {
    if (message.type() === "error") {
      console.log(`[${name} console]`, message.text());
    }
  });
  page.on("pageerror", (error) => {
    console.log(`[${name} pageerror]`, error.message);
  });
}

async function contextWithMic(browser) {
  return browser.newContext({
    locale: "zh-CN",
    ignoreHTTPSErrors: true,
    permissions: ["microphone", "clipboard-read", "clipboard-write"]
  });
}

async function inviteLink(room, secret, query = "?debug=1") {
  const { packInvite } = await import("../../web/src/rtc/e2ee.js");
  return `${test.info().project.use.baseURL}/${query}#${packInvite(room, secret)}`;
}

async function inviteFromPage(page) {
  const { unpackInvite } = await import("../../web/src/rtc/e2ee.js");
  const token = await page.evaluate(() => location.hash.slice(1));
  const invite = unpackInvite(token);
  expect(invite).not.toBeNull();
  expect(invite.room).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  expect(invite.secret).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  return invite;
}

async function diagramColors(page) {
  return page.evaluate(() => {
    const persons = [...document.querySelectorAll(".presence .person")];
    return {
      left: getComputedStyle(persons[0]).borderTopColor,
      right: getComputedStyle(persons[1]).borderTopColor,
      line: getComputedStyle(document.querySelector(".presence .line"))
        .backgroundColor
    };
  });
}

async function createHost(page, query = "") {
  await page.goto(`/${query}`);
  await page.getByRole("button", { name: "邀请通话" }).click();
  await expect(page.getByText("等待对方加入")).toBeVisible();
  await expect(page.locator(".presence .online")).toHaveText("1/2");
  await expect(page.locator(".presence .person.active")).toHaveCount(1);
  expect(await diagramColors(page)).toEqual({
    left: "rgb(31, 163, 90)",
    right: "rgb(209, 209, 201)",
    line: "rgb(213, 213, 206)"
  });
  expect(await page.evaluate(() => location.hash)).toMatch(/^#[1-9A-HJ-NP-Za-km-z]{30}$/);
  const invite = await inviteFromPage(page);
  await expect(page.locator(".field")).toHaveCount(0);
  await expect(page.getByText(invite.room, { exact: true })).toHaveCount(0);
  await expect(page.getByText(invite.secret, { exact: true })).toHaveCount(0);
  return invite;
}

async function waitForEncryptedMedia(page) {
  await expect(page.getByText("端到端加密已建立")).toBeVisible();
  await page.waitForFunction(
    () => {
      const state = window.__mimiimDebug?.getState();
      return Boolean(state && state.secure && state.pc === "connected" && state.decryptedFrames > 0);
    },
    null,
    { timeout: 30000 }
  );
  await expect
    .poll(
      () => page.evaluate(() => window.__mimiimDebug.stats().then((s) => s?.codecs || [])),
      { timeout: 30000 }
    )
    .toEqual(["audio/opus"]);
}

async function assertIconsFit(page) {
  const icons = await page.locator(".call:visible svg, .control svg").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      const parent = node.parentElement.getBoundingClientRect();
      return {
        width: box.width,
        height: box.height,
        inside:
          box.left >= parent.left - 1 &&
          box.top >= parent.top - 1 &&
          box.right <= parent.right + 1 &&
          box.bottom <= parent.bottom + 1,
        display: getComputedStyle(node).display
      };
    })
  );
  expect(icons.length).toBeGreaterThan(0);
  for (const icon of icons) {
    expect(icon.display).toBe("block");
    expect(icon.width).toBeGreaterThanOrEqual(24);
    expect(icon.height).toBeGreaterThanOrEqual(24);
    expect(icon.inside).toBe(true);
  }
}

async function frameMetrics(page) {
  await page.waitForTimeout(30);
  return page.evaluate(() => {
    const box = (selector) => {
      const element = [...document.querySelectorAll(selector)].find(node => node.getClientRects().length);
      if (!element) {
        return null;
      }
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height
      };
    };
    return {
      screen: box(".screen"),
      call: box(".call"),
      toast: box(".toast"),
      presence: box(".presence"),
      online: box(".presence .online"),
      controls: box(".control"),
      hangup: box(".control.danger")
    };
  });
}

function expectSameBox(actual, expected) {
  expect(actual).not.toBeNull();
  expect(Math.abs(actual.top - expected.top)).toBeLessThan(0.75);
  expect(Math.abs(actual.left - expected.left)).toBeLessThan(0.75);
  expect(Math.abs(actual.width - expected.width)).toBeLessThan(0.75);
  expect(Math.abs(actual.height - expected.height)).toBeLessThan(0.75);
}

test("cancel while microphone permission is pending releases the late stream", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (options) => {
      window.delayedStream = await capture(options);
      await new Promise((resolve) => { window.finishCapture = resolve; });
      return window.delayedStream;
    };
  });
  const create = page.getByRole("button", { name: "邀请通话" });
  await create.click();
  await page.waitForFunction(() => Boolean(window.finishCapture));
  await page.getByRole("button", { name: "取消" }).click({ timeout: 3000 });
  await page.evaluate(() => window.finishCapture());
  await expect.poll(() => page.evaluate(() => window.delayedStream.active)).toBe(false);
  await expect(create).toBeEnabled();
  expect(await page.evaluate(() => location.hash)).toBe("");
});

test("a microphone request timeout releases capture and ignores late permission", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 30000 ? 900 : ms, ...args);
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      window.finishCapture = () => {
        const track = { readyState: "live", stop() { this.readyState = "ended"; } };
        window.delayedStream = {
          getTracks: () => [track], getAudioTracks: () => [track],
          get active() { return track.readyState === "live"; }
        };
        resolve(window.delayedStream);
      };
    });
  });
  const create = page.getByRole("button", { name: "邀请通话" });
  await create.click();
  await expect(page.locator(".toast")).toContainText("麦克风申请超时", { timeout: 3500 });
  await expect(create).toBeEnabled();
  await page.evaluate(() => window.finishCapture());
  await expect.poll(() => page.evaluate(() => window.delayedStream.active)).toBe(false);
  await expect(create).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe("");
});

test("copy link stays in place until the invitation is ready", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/");
  await page.evaluate(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      await new Promise(resolve => { window.allowMic = resolve; });
      return capture(options);
    };
  });
  await page.getByRole("button", { name: "邀请通话" }).click();
  await page.waitForFunction(() => !!window.allowMic);
  const copy = page.getByRole("button", { name: "复制链接" });
  await expect(copy).toBeVisible({ timeout: 1500 });
  await expect(copy).toBeDisabled();
  await expect(copy.locator(".icon")).toHaveCSS("background-color", "rgb(232, 235, 239)");
  const before = await frameMetrics(page);
  await page.evaluate(() => window.allowMic());
  await expect(copy).toBeEnabled();
  await expect(copy.locator(".icon")).toHaveCSS("background-color", "rgb(31, 163, 90)");
  const after = await frameMetrics(page);
  expectSameBox(after.controls, before.controls);
  expectSameBox(after.hangup, before.hangup);
  await page.getByRole("button", { name: "结束" }).click();
});

test("mobile touch targets stay on screen in portrait and landscape", async ({ browser }) => {
  const context = await browser.newContext({ locale: "zh-CN", isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
    });
    await page.goto("/");
    for (const [width, height] of [[320, 568], [390, 844], [412, 915], [568, 320]]) {
      await page.setViewportSize({ width, height });
      const create = page.getByRole("button", { name: "邀请通话" });
      await expect(create).toHaveCSS("touch-action", "manipulation");
      await page.touchscreen.tap(18, height - 18);
      await page.touchscreen.tap(18, height - 18);
      await page.getByRole("button", { name: "拨号", exact: true }).tap();
      await create.tap();
      const cancel = page.getByRole("button", { name: "取消" });
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("status")).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => [visualViewport.scale, document.documentElement.scrollWidth])).toEqual([1, width]);
      await cancel.tap();
    }
  } finally {
    await context.close();
  }
});

test("keeps the call frame stable across interface changes", async ({ browser }) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  await host.goto("/?debug=1");
  await host.evaluate(() => {
    window.__layoutShifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__layoutShifts.push(entry.value);
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  const idle = await frameMetrics(host);

  await host.getByRole("button", { name: "邀请通话" }).click();
  await expect(host.getByText("等待对方加入")).toBeVisible();
  const waiting = await frameMetrics(host);
  expectSameBox(waiting.screen, idle.screen);

  const { room, secret } = await inviteFromPage(host);
  await guest.goto(await inviteLink(room, secret));
  await waitForEncryptedMedia(host);
  const live = await frameMetrics(host);
  await expect(host.locator(".presence .person.active")).toHaveCount(2);
  expectSameBox(live.screen, waiting.screen);
  expect(Math.abs(live.toast.top - waiting.toast.top)).toBeLessThan(0.75);
  expect(Math.abs(live.toast.height - waiting.toast.height)).toBeLessThan(0.75);
  expectSameBox(live.presence, waiting.presence);
  expectSameBox(live.online, waiting.online);
  expectSameBox(live.controls, waiting.controls);
  expectSameBox(live.hangup, waiting.hangup);

  await host.getByRole("button", { name: "结束" }).click();
  await expect(host.getByRole("button", { name: "邀请通话" })).toBeVisible();
  const ended = await frameMetrics(host);
  expectSameBox(ended.screen, idle.screen);
  expectSameBox(ended.call, idle.call);
  const layoutShift = await host.evaluate(() =>
    window.__layoutShifts.reduce((sum, value) => sum + value, 0)
  );
  expect(layoutShift).toBe(0);
  expect(await host.evaluate(() => location.hash)).toBe("");

  await hostContext.close();
  await guestContext.close();
});

test("creates a room and joins with the link, then returns on host exit", async ({
  browser
}) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  attachDebug(host, "host");
  attachDebug(guest, "guest");

  const { room, secret } = await createHost(host, "?debug=1");
  await assertIconsFit(host);
  const link = await inviteLink(room, secret);
  const token = link.split("#")[1];

  await host.getByRole("button", { name: "复制链接" }).click();
  await expect(host.getByText("已复制", { exact: true })).toBeVisible();
  const copied = await host.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(link.replace("?debug=1", ""));
  expect(new URL(copied).hash).toMatch(/^#[1-9A-HJ-NP-Za-km-z]{30}$/);
  expect(copied).not.toMatch(/[?&#](?:r|p)=/);

  await guest.goto(link);
  expect(await guest.evaluate(() => location.hash)).toBe(`#${token}`);

  await expect(guest.locator(".presence .online")).toHaveText("2/2");
  await expect(host.locator(".presence .online")).toHaveText("2/2");
  await expect(host.locator(".presence .person.active")).toHaveCount(2);
  expect(await diagramColors(host)).toEqual({
    left: "rgb(31, 163, 90)",
    right: "rgb(31, 163, 90)",
    line: "rgb(31, 163, 90)"
  });
  await waitForEncryptedMedia(host);
  await waitForEncryptedMedia(guest);
  const hostFrames = await host.evaluate(
    () => window.__mimiimDebug.getState().decryptedFrames
  );
  const guestFrames = await guest.evaluate(
    () => window.__mimiimDebug.getState().decryptedFrames
  );
  await host.evaluate(() => window.__mimiimDebug.refreshTurn());
  await guest.evaluate(() => window.__mimiimDebug.refreshTurn());
  await expect
    .poll(
      () => host.evaluate(() => window.__mimiimDebug.getState().iceRestarts),
      { timeout: 30000 }
    )
    .toBe(1);
  await expect
    .poll(
      () => host.evaluate(() => window.__mimiimDebug.getState().decryptedFrames),
      { timeout: 30000 }
    )
    .toBeGreaterThan(hostFrames);
  await expect
    .poll(
      () => guest.evaluate(() => window.__mimiimDebug.getState().decryptedFrames),
      { timeout: 30000 }
    )
    .toBeGreaterThan(guestFrames);
  await expect(host.getByRole("button", { name: "复制链接" })).toHaveCount(0);
  await expect(host.getByRole("button", { name: "静音" })).toBeVisible();
  await host.getByRole("button", { name: "静音" }).click();
  await expect(host.getByRole("button", { name: "取消静音" })).toBeVisible();
  await expect(host.locator(".control svg use").first()).toHaveAttribute(
    "href",
    "#i-mic-off"
  );
  expect(
    await host.locator(".control.muted").evaluate((element) => ({
      label: getComputedStyle(element).color,
      iconColor: getComputedStyle(element.querySelector(".icon")).color,
      iconBackground: getComputedStyle(element.querySelector(".icon"))
        .backgroundColor,
      badgeColor: getComputedStyle(document.querySelector(".mute-mark")).color
    }))
  ).toEqual({
    label: "rgb(196, 60, 60)",
    iconColor: "rgb(196, 60, 60)",
    iconBackground: "rgb(251, 233, 233)",
    badgeColor: "rgb(196, 60, 60)"
  });
  await expect(
    host.locator(".presence .person").nth(0).locator(".mute-mark")
  ).toBeVisible();
  await expect(
    guest.locator(".presence .person").nth(0).locator(".mute-mark")
  ).toBeVisible();
  await host.getByRole("button", { name: "取消静音" }).click();
  await expect(host.getByRole("button", { name: "静音" })).toBeVisible();
  await expect(host.locator(".control svg use").first()).toHaveAttribute(
    "href",
    "#i-mic"
  );
  await expect(guest.locator(".presence .mute-mark")).toHaveCount(0);
  await guest.getByRole("button", { name: "静音" }).click();
  await expect(guest.getByRole("button", { name: "取消静音" })).toBeVisible();
  await expect(
    host.locator(".presence .person").nth(1).locator(".mute-mark")
  ).toBeVisible();
  await expect(
    guest.locator(".presence .person").nth(1).locator(".mute-mark")
  ).toBeVisible();
  await guest.getByRole("button", { name: "取消静音" }).click();
  await expect(host.locator(".presence .mute-mark")).toHaveCount(0);
  await assertIconsFit(host);
  await assertIconsFit(guest);

  await hostContext.close();
  await expect(guest.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(guest.getByText("房间已解散")).toHaveCount(0);
  expect(await guest.evaluate(() => location.hash)).toBe("");
  await guestContext.close();
});

test("ending a call returns both sides to the create screen", async ({
  browser
}) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const { room, secret } = await createHost(host, "?debug=1");

  await guest.goto(await inviteLink(room, secret));
  await waitForEncryptedMedia(host);
  await host.getByRole("button", { name: "结束" }).click();

  await expect(host.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(host.getByText("房间已解散")).toHaveCount(0);
  await expect(guest.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(guest.getByText("房间已解散")).toHaveCount(0);
  expect(await guest.evaluate(() => location.hash)).toBe("");
  await assertIconsFit(host);
  await assertIconsFit(guest);

  await hostContext.close();
  await guestContext.close();
});

test("a dropped connection shows a top notice and returns to create", async ({ browser }) => {
  const context = await contextWithMic(browser);
  await context.addInitScript(() => {
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = Reflect.construct(target, args);
        (window.__testSockets ??= []).push(socket);
        return socket;
      }
    });
  });
  const page = await context.newPage();
  await createHost(page, "?debug=1");
  await page.evaluate(() => window.__testSockets.at(-1).close());
  await expect(page.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(page.locator(".toast")).toContainText("连接已断开");
  await expect(page.getByRole("button", { name: "创建新房间" })).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe("");
  await context.close();
});

test("a stale microphone permission result is stopped after the call ends", async ({
  browser
}) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  await guest.addInitScript(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices
    );
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await getUserMedia(constraints);
      window.__delayedMicStream = stream;
      window.__micRequested = true;
      await new Promise(resolve => { window.releaseMic = resolve; });
      return stream;
    };
  });

  const { room, secret } = await createHost(host, "?debug=1");
  await guest.goto(await inviteLink(room, secret));
  await expect
    .poll(() => guest.evaluate(() => window.__micRequested === true))
    .toBe(true);
  await expect(guest.locator(".toast.connecting")).toBeVisible();
  await expect.poll(() => host.evaluate(() => window.__mimiimDebug.getState().pc)).not.toBeNull();
  expect(await guest.evaluate(() => window.__mimiimDebug.getState().secure)).toBe(false);
  expect(await host.locator(".presence .online").innerText()).toBe("1/2");
  await host.getByRole("button", { name: "取消" }).click();
  await expect(guest.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(guest.locator(".toast")).toHaveText("对方已结束邀请，请让对方重新邀请");
  await guest.evaluate(() => window.releaseMic());
  await expect
    .poll(() => guest.evaluate(() =>
      window.__delayedMicStream.getAudioTracks().map(track => track.readyState)
    ), { timeout: 5000 })
    .toEqual(["ended"]);

  await hostContext.close();
  await guestContext.close();
});

test("an invitation survives a lost socket during microphone permission", async ({ browser }) => {
  const host = await browser.newPage({ permissions: ["microphone"] });
  const guest = await browser.newPage({ permissions: ["microphone"] });
  try {
    const { room, secret } = await createHost(host, "?debug=1");
    await guest.addInitScript(() => {
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.captures = 0;
      navigator.mediaDevices.getUserMedia = async options => {
        window.captures++;
        await new Promise(resolve => { window.allowMic = resolve; });
        return capture(options);
      };
    });
    let drop;
    await guest.routeWebSocket("**/ws", socket => {
      const server = socket.connectToServer();
      drop = () => Promise.all([socket.close({ code: 1012 }), server.close()]);
    });
    await guest.goto(await inviteLink(room, secret));
    await guest.waitForFunction(() => !!window.allowMic, null, { timeout: 5000 });
    await drop();
    await expect(host.locator(".toast")).toHaveText("对方未接通，仍可使用原链接", { timeout: 5000 });
    await expect(guest.locator(".presence")).toBeVisible({ timeout: 1500 });
    await guest.evaluate(() => window.allowMic());
    await Promise.all([waitForEncryptedMedia(host), waitForEncryptedMedia(guest)]);
    expect(await guest.evaluate(() => window.captures)).toBe(1);
    await expect(guest.locator(".presence .online")).toHaveText("2/2");
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
});

test("when a guest refuses the microphone the host can still use the same invite", async ({ browser }) => {
  const host = await browser.newPage({ permissions: ["microphone"] });
  const guest = await browser.newPage();
  try {
    const { room, secret } = await createHost(host, "?debug=1");
    const link = await inviteLink(room, secret);
    await guest.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
    });
    await guest.goto(link);
    await expect(guest.locator(".toast")).toContainText("麦克风");
    await expect(host.locator(".toast")).toHaveText("对方未接通，仍可使用原链接");
    await expect(host.locator(".presence .online")).toHaveText("1/2");
    await expect(host.getByRole("button", { name: "复制链接" })).toBeEnabled();
    const retry = await browser.newPage({ permissions: ["microphone"] });
    try {
      await retry.goto(link);
      await Promise.all([waitForEncryptedMedia(host), waitForEncryptedMedia(retry)]);
    } finally {
      await retry.close();
    }
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
});

test("a stale link returns to create without entering", async ({ browser }) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const { room, secret } = await createHost(host, "?debug=1");
  const link = await inviteLink(room, secret);
  await hostContext.close();

  await guest.goto(link);
  await expect(guest.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(guest.locator(".toast")).toHaveText("邀请已失效，请让对方重新邀请");
  await expect(guest.getByText("房间已解散")).toHaveCount(0);
  expect(await guest.evaluate(() => location.hash)).toBe("");
  await guestContext.close();
});

test("an invalid link uses a top notice instead of an error page", async ({ browser }) => {
  const context = await contextWithMic(browser);
  const page = await context.newPage();
  await page.goto("/#invalid");
  await expect(page.getByRole("button", { name: "邀请通话" })).toBeVisible();
  const toast = page.locator(".toast");
  await expect(toast).toHaveText("无效的邀请链接");
  const position = await toast.evaluate((element) => ({
    position: getComputedStyle(element).position,
    top: element.getBoundingClientRect().top
  }));
  expect(position.position).toBe("fixed");
  expect(position.top).toBeLessThan(100);
  await expect(page.getByRole("button", { name: "创建新房间" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "返回" })).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe("");
  await context.close();
});

test("a third participant sees room full and does not disturb the call", async ({
  browser
}) => {
  const hostContext = await contextWithMic(browser);
  const firstGuestContext = await contextWithMic(browser);
  const secondGuestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const firstGuest = await firstGuestContext.newPage();
  const secondGuest = await secondGuestContext.newPage();
  const { room, secret } = await createHost(host, "?debug=1");
  const link = await inviteLink(room, secret);

  await firstGuest.goto(link);
  await waitForEncryptedMedia(host);
  await secondGuest.goto(link);
  await expect(secondGuest.locator(".toast")).toHaveText("房间已满");
  await expect(
    secondGuest.getByRole("button", { name: "邀请通话", exact: true })
  ).toBeVisible();
  await expect(
    secondGuest.getByRole("button", { name: "创建新房间" })
  ).toHaveCount(0);
  await expect(secondGuest.getByRole("button", { name: "返回" })).toHaveCount(0);
  await expect(host.locator(".presence .online")).toHaveText("2/2");

  await hostContext.close();
  await firstGuestContext.close();
  await secondGuestContext.close();
});

test("wrong link secret is rejected without destroying the room", async ({
  browser
}) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const nextGuestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const nextGuest = await nextGuestContext.newPage();
  attachDebug(host, "host");
  attachDebug(guest, "guest");
  attachDebug(nextGuest, "next-guest");

  const { room, secret } = await createHost(host, "?debug=1");
  const wrongSecret = `${secret.slice(0, -1)}${secret.endsWith("0") ? "1" : "0"}`;
  await guest.goto(await inviteLink(room, wrongSecret, ""));

  await expect(guest.getByRole("button", { name: "邀请通话" })).toBeVisible();
  await expect(host.getByText("等待对方加入")).toBeVisible();
  await expect(host.locator(".presence .online")).toHaveText("1/2");
  await expect(guest.getByText("房间已解散")).toHaveCount(0);
  await expect(host.getByText("房间已解散")).toHaveCount(0);
  expect(await guest.evaluate(() => location.hash)).toBe("");
  expect(await host.evaluate(() => location.hash)).toMatch(
    /^#[1-9A-HJ-NP-Za-km-z]{30}$/
  );

  await nextGuest.goto(await inviteLink(room, secret));
  await waitForEncryptedMedia(host);
  await waitForEncryptedMedia(nextGuest);

  await hostContext.close();
  await guestContext.close();
  await nextGuestContext.close();
});

test("English and Chinese callers can talk and keep local labels", async ({ browser }) => {
  const open = locale => browser.newPage({ locale, ignoreHTTPSErrors: true, permissions: ["microphone"] });
  const host = await open("fr-FR"), guest = await open("zh-TW");
  try {
    await host.goto("/");
    await host.getByRole("button", { name: "Invite to Call" }).click();
    await expect(host.getByRole("button", { name: "Copy Link" })).toBeEnabled();
    await guest.goto(host.url());
    await expect(host.locator(".toast")).toHaveText("End-to-end encrypted");
    await expect(guest.locator(".toast")).toHaveText("端到端加密已建立");
    await host.getByRole("button", { name: "Mute", exact: true }).click();
    await expect(guest.locator(".mute-mark")).toBeVisible();
    await host.getByRole("button", { name: "Unmute" }).click();
    await host.getByRole("button", { name: "End", exact: true }).click();
    await host.getByRole("button", { name: "Recents" }).click();
    await expect(host.locator(".summary")).toContainText("Outgoing");
    await host.locator(".summary").click();
    await expect(host.getByText("Call Details")).toBeVisible();
    expect(await host.locator("body").innerText()).not.toMatch(/[一-龥]/);
  } finally {
    await host.close();
    await guest.close();
  }
});

test("loading indicator animates before CSS and JS and lasts until both are ready", async ({ page }) => {
  let releaseCss, releaseJs;
  const css = new Promise(resolve => { releaseCss = resolve; });
  const js = new Promise(resolve => { releaseJs = resolve; });
  await page.route("**/assets/app-*.css", async route => { await css; await route.continue(); });
  await page.route("**/assets/app-*.js", async route => { await js; await route.continue(); });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const progress = page.locator(".boot .progress");
    await expect(progress).toBeVisible({ timeout: 2500 });
    const animation = () => progress.evaluate(element => getComputedStyle(element, "::after").animationName);
    expect(await animation()).toBe("loading");
    await page.waitForFunction(() => document.getAnimations().some(animation =>
      animation.animationName === "loading" && animation.currentTime > 100), null, { timeout: 2500 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await animation()).toBe("none");
    releaseJs();
    await page.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith(".js")));
    await expect(progress).toBeVisible();
  } finally {
    releaseCss();
    releaseJs();
  }
  await expect(page.getByText("邀请通话")).toBeVisible();
  await expect(page.locator(".boot")).toHaveCount(0);
});

test("a one-sided disconnect restarts ICE and mute survives a new guest", async ({ browser }) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  try {
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    await guest.addInitScript(() => {
      delete window.AudioContext;
      delete window.webkitAudioContext;
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(options) {
          super(options);
          window.testPeer = this;
          this.addEventListener("track", event => { window.audioEvent = event; }, { once: true });
        }
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (!window.allowPlay) return Promise.reject(new DOMException("blocked", "NotAllowedError"));
        return play.call(this);
      };
    });
    const { room, secret } = await createHost(host, "?debug=1");
    const invite = await inviteLink(room, secret);
    await guest.goto(invite);
    const resume = guest.getByRole("button", { name: "轻点播放" });
    await expect(resume).toBeVisible();
    await guest.evaluate(() => { window.allowPlay = true; });
    await resume.click();
    await expect(resume).toBeHidden();
    await Promise.all([waitForEncryptedMedia(host), waitForEncryptedMedia(guest)]);
    const continued = await guest.evaluate(() => {
      window.testPeer.dispatchEvent(window.audioEvent);
      return window.__mimiimDebug.getState().phase;
    });
    expect(continued).toBe("live");
    await guest.evaluate(() => {
      Object.defineProperty(window.testPeer, "connectionState", { configurable: true, value: "disconnected" });
      window.testPeer.dispatchEvent(new Event("connectionstatechange"));
    });
    await expect(guest.getByRole("status")).toContainText("正在重连");
    await expect.poll(() => host.evaluate(() => window.__mimiimDebug.getState().iceRestarts)).toBe(1);
    await guest.evaluate(() => {
      delete window.testPeer.connectionState;
      window.testPeer.dispatchEvent(new Event("connectionstatechange"));
    });
    await waitForEncryptedMedia(guest);
    await host.getByRole("button", { name: "静音", exact: true }).click();
    await guest.getByRole("button", { name: "离开" }).click();
    await expect(host.getByRole("button", { name: "复制链接" })).toBeVisible();
    await guest.goto(invite);
    await expect(host.getByRole("button", { name: "取消静音" })).toBeVisible();
    await expect(guest.locator(".person").first().locator(".mute-mark")).toBeVisible();
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("forced TURN relay still establishes E2EE", async ({ browser }) => {
  const hostContext = await contextWithMic(browser);
  const guestContext = await contextWithMic(browser);
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  attachDebug(host, "relay-host");
  attachDebug(guest, "relay-guest");

  await host.goto("/?debug=1&relay=1");
  await host.getByRole("button", { name: "邀请通话" }).click();
  await expect(host.getByText("等待对方加入")).toBeVisible();
  const { room, secret } = await inviteFromPage(host);

  await guest.goto(
    await inviteLink(room, secret, "?debug=1&relay=1")
  );
  await waitForEncryptedMedia(host);
  await waitForEncryptedMedia(guest);
  const hostStats = await host.evaluate(() => window.__mimiimDebug.stats());
  const guestStats = await guest.evaluate(() => window.__mimiimDebug.stats());
  const candidateTypes = [
    hostStats?.pair?.localType,
    hostStats?.pair?.remoteType,
    guestStats?.pair?.localType,
    guestStats?.pair?.remoteType
  ];
  console.log("relay candidate types", candidateTypes);
  expect(candidateTypes).toEqual(["relay", "relay", "relay", "relay"]);

  await hostContext.close();
  await guestContext.close();
});
