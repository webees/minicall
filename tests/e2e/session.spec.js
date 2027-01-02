const { test, expect } = require("@playwright/test");
const { generateKeyPairSync } = require("node:crypto");

const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const call = "a".repeat(32);
const next = "b".repeat(32);
const incoming = id => ({ type: "ringing", incoming: true, call: id, key });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const online = page => expect(page.locator(".home")).toHaveAttribute("data-line", "online");

async function openLine(page, onCreate = reply => reply({ type: "room_full" })) {
  let line;
  await page.routeWebSocket("**/ws", socket => {
    const reply = message => socket.send(JSON.stringify(message));
    socket.onMessage(payload => {
      const message = JSON.parse(payload);
      if (message.type === "hello") {
        line = reply;
        reply({ type: "online" });
      }
      if (message.type === "accept") reply({ type: "answered", call: message.call });
      if (message.type === "create") onCreate(reply);
    });
  });
  await page.goto("/");
  await online(page);
  return message => line(message);
}

async function delayCaller(page, send) {
  await page.evaluate(() => {
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    crypto.subtle.importKey = async (...args) => {
      if (args[0] === "spki" && !window.resumeCaller) {
        await new Promise(resolve => { window.resumeCaller = resolve; });
      }
      return importKey(...args);
    };
  });
  send(incoming(call));
  await page.waitForFunction(() => window.resumeCaller);
}

async function enterNumber(page) {
  await button(page, "拨打号码").click();
  await page.getByLabel("号码", { exact: true }).fill("0000000000000000");
}

test("a cancelled call never rings after delayed caller identification", async ({ page }) => {
  const send = await openLine(page);
  await delayCaller(page, send);
  send({ type: "ended", call, reason: "cancelled" });
  send(incoming(next));
  await expect(button(page, "接听")).toBeVisible();
  await page.evaluate(() => window.resumeCaller());
  send({ type: "ended", call: next, reason: "cancelled" });
  await expect(page.locator(".dial")).toBeVisible({ timeout: 2500 });
});

test("an incoming call being identified wins over a simultaneous dial", async ({ page }) => {
  const send = await openLine(page);
  await enterNumber(page);
  await delayCaller(page, send);
  await button(page, "呼叫").click();
  await page.evaluate(() => window.resumeCaller());
  await expect(button(page, "接听")).toBeVisible({ timeout: 2500 });
});

test("an unanswered dial request cannot strand the dialer", async ({ page }) => {
  await page.clock.install();
  await openLine(page);
  await enterNumber(page);
  await button(page, "呼叫").click();
  await expect(button(page, "取消")).toBeVisible();
  await page.clock.fastForward(35100);
  await expect(page.locator(".dial")).toBeVisible({ timeout: 2500 });
});

test("an invite can wait indefinitely but negotiation has a deadline", async ({ page }) => {
  await page.clock.install();
  let notify;
  await openLine(page, reply => {
    notify = reply;
    reply({ type: "created", room: "00000001" });
  });
  await button(page, "邀请通话").click();
  await expect(button(page, "复制链接")).toBeEnabled();
  await page.clock.fastForward(3600000);
  await expect(button(page, "复制链接")).toBeEnabled();
  notify({ type: "guest_joined" });
  await expect(page.locator(".toast")).toHaveText("正在协商端到端密钥", { timeout: 2500 });
  await expect(page.locator(".presence .online")).toHaveText("1/2");
  await page.clock.fastForward(45100);
  await expect(page.locator(".dial")).toBeVisible({ timeout: 2500 });
});

for (const action of ["cancel", "timeout", "peer hangup"]) {
  test(`the next call rings while permission is pending after ${action}`, async ({ page }) => {
    await page.clock.install();
    const send = await openLine(page);
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
        const track = { readyState: "live", stop() { this.readyState = "ended"; } };
        window.lateTrack = track;
        window.allowMic = () => resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
      });
    });
    send(incoming(call));
    await button(page, "接听").click();
    await page.waitForFunction(() => !!window.allowMic);
    if (action === "cancel") await button(page, "取消").click();
    if (action === "timeout") await page.clock.fastForward(30100);
    if (action === "peer hangup") send({ type: "ended", call, reason: "ended" });
    await online(page);
    await expect(page.locator(".dial")).toBeVisible();
    send(incoming(next));
    await expect(button(page, "接听")).toBeVisible({ timeout: 2500 });
    send({ type: "ended", call, reason: "ended" });
    await page.evaluate(() => window.allowMic());
    await expect.poll(() => page.evaluate(() => window.lateTrack.readyState)).toBe("ended");
    await expect(button(page, "接听")).toBeVisible();
  });
}

test("a link can resume negotiation once without requesting the microphone twice", async ({ page }) => {
  const { packInvite } = await import("../../web/src/rtc/e2ee.js");
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.captures = 0;
    navigator.mediaDevices.getUserMedia = async options => {
      window.captures++;
      return capture(options);
    };
  });
  let joins = 0, closeFirst, second;
  await page.routeWebSocket("**/ws", socket => socket.onMessage(payload => {
    const { type, room } = JSON.parse(payload);
    if (type !== "join") return;
    joins++;
    if (joins === 1) closeFirst = () => socket.close({ code: 1012 });
    else second = socket;
    socket.send(JSON.stringify({ type: "joined", room }));
  }));
  await page.goto("/#" + packInvite("00000001", "A".repeat(26)));
  await expect(page.locator(".toast")).toHaveText("正在协商端到端密钥");
  await closeFirst();
  await expect.poll(() => joins).toBe(2);
  await expect(page.locator(".toast")).toHaveText("正在协商端到端密钥");
  expect(await page.evaluate(() => window.captures)).toBe(1);
  second.send(JSON.stringify({ type: "dissolved" }));
  await expect(page.locator(".dial")).toBeVisible();
  await expect(page.locator(".toast")).toHaveText("对方已结束邀请，请让对方重新邀请");
});

for (const cancel of [false, true]) {
  test(cancel ? "cancelling an invite stops pending reconnection" : "an invite retries a dropped socket only once", async ({ page }) => {
    await page.clock.install();
    const { packInvite } = await import("../../web/src/rtc/e2ee.js");
    let joins = 0;
    await page.routeWebSocket("**/ws", socket => socket.onMessage(payload => {
      const { type } = JSON.parse(payload);
      if (type === "hello") socket.send(JSON.stringify({ type: "online" }));
      if (type === "join") {
        joins++;
        socket.close({ code: 1012, reason: "restart" });
      }
    }));
    await page.goto("/#" + packInvite("00000001", "A".repeat(26)));
    await expect(page.locator(".toast")).toHaveText("网络不稳定，正在重连", { timeout: 3000 });
    if (cancel) await button(page, "取消").click();
    await page.clock.fastForward(2000);
    await expect(page.locator(".dial")).toBeVisible({ timeout: 3000 });
    await page.clock.fastForward(5000);
    expect(joins).toBe(cancel ? 1 : 2);
    expect(await page.evaluate(() => location.hash)).toBe("");
  });
}

test("direct negotiation expires even when the other phone stays online", async ({ page }) => {
  await page.clock.install();
  const send = await openLine(page);
  send(incoming(call));
  await button(page, "接听").click();
  await expect(page.locator(".toast")).toHaveText("正在协商端到端密钥");
  await page.clock.fastForward(45100);
  await expect(page.locator(".dial")).toBeVisible({ timeout: 2000 });
  send(incoming(next));
  await expect(button(page, "接听")).toBeVisible();
});

test("diagnostics still request the microphone when browser locks are disabled", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.locks.request = async () => { throw new DOMException("", "SecurityError"); };
    navigator.mediaDevices.getUserMedia = () => {
      window.requestedMic = true;
      return new Promise(() => {});
    };
  });
  await page.goto("/debug#call=" + "1".repeat(30));
  await button(page, "开始诊断").click();
  await expect.poll(() => page.evaluate(() => window.requestedMic), { timeout: 3000 }).toBe(true);
});

test("a media lock held by another tab still blocks an invitation", async ({ page }) => {
  await openLine(page);
  await page.evaluate(() => new Promise(resolve => {
    navigator.locks.request("mimiim-media", () => {
      resolve();
      return new Promise(() => {});
    });
  }));
  await button(page, "邀请通话").click();
  await expect(page.locator(".toast")).toHaveText("其他标签页正在通话");
});

test("a denied browser lock leaves anonymous invitations usable without retry loops", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.requests = 0;
    navigator.locks.request = () => {
      if (++window.requests > 3) return new Promise(() => {});
      return Promise.reject(new DOMException("Lock disabled", "SecurityError"));
    };
  });
  await page.routeWebSocket("**/ws", socket => socket.onMessage(payload => {
    if (JSON.parse(payload).type === "create") socket.send(JSON.stringify({ type: "created", room: "00000001" }));
  }));
  await page.goto("/");
  await expect(page.locator(".home")).toHaveAttribute("data-line", "offline", { timeout: 2000 });
  expect(await page.evaluate(() => window.requests)).toBe(1);
  await button(page, "邀请通话").click();
  await expect(button(page, "复制链接")).toBeEnabled({ timeout: 3000 });
  await button(page, "结束").click();
  expect(errors).toEqual([]);
});

test("an occupied network shows a busy notice and returns to the dialer", async ({ page }) => {
  await openLine(page);
  await button(page, "邀请通话").click();
  await expect(page.locator(".toast")).toHaveText("当前网络已有通话，请稍后重试", { timeout: 3500 });
  await online(page);
  await expect(page.locator(".dial")).toBeVisible();
});
