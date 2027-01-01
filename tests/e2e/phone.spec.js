const { test, expect } = require("@playwright/test");
const button = (page, name) => page.getByRole("button", { name, exact: true });
const tap = (page, name) => button(page, name).click({ timeout: 4500 });
const number = page => page.locator(".number").innerText();
const online = page => expect(page.locator(".home")).toHaveAttribute("data-line", "online", { timeout: 7000 });

async function openHome(page) {
  if (process.env.MINICALL_PREVIEW === "1") {
    await page.routeWebSocket("**/ws", socket => socket.onMessage(payload => {
      if (JSON.parse(payload).type === "hello") socket.send(JSON.stringify({ type: "online" }));
    }));
  }
  await page.goto("/");
}

async function phone(browser, query = "?debug=1") {
  const context = await browser.newContext({ locale: "zh-CN", permissions: ["microphone"], ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.on("pageerror", error => console.log(error.message));
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.tracks = [];
    navigator.mediaDevices.getUserMedia = async options => {
      const media = await capture(options);
      window.tracks.push(...media.getTracks());
      return media;
    };
  });
  await page.goto("/" + query);
  await online(page);
  return page;
}
for (const [locale, chinese] of [["zh-TW", true], ["zh-Hans", true], ["en-GB", false], ["fr-FR", false], ["ja-JP", false]]) {
  test(`phone language follows the primary locale ${locale}`, async ({ browser }) => {
    const page = await browser.newPage({ locale, ignoreHTTPSErrors: true, viewport: { width: 320, height: 640 } });
    try {
      await openHome(page);
      const name = chinese ? "电话" : "Phone";
      await expect(page.locator("html")).toHaveAttribute("lang", chinese ? "zh-CN" : "en");
      await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", name);
      await expect(button(page, chinese ? "拨打号码" : "Dial Number")).toBeVisible();
      const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel="manifest"]').href)).json());
      expect(manifest).toMatchObject({ name, short_name: name, start_url: "/" });
      if (chinese) return;
      const action = button(page, "Copy Number");
      expect(await action.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element.lastChild);
        return range.getClientRects().length;
      })).toBe(1);
      await expect(page.locator("nav button")).toHaveText(["Recents", "Contacts", "Dial"]);
      await tap(page, "Contacts");
      await tap(page, "Add Contact");
      await page.getByLabel("Number", { exact: true }).fill("ABCD");
      await tap(page, "Save");
      await expect(page.locator(".toast")).toHaveText("Enter a 16-character number");
      await page.goto("/debug");
      await expect(button(page, "Start Diagnostics")).toBeVisible();
      const bars = await page.locator(".steps progress").evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
      expect(new Set(bars).size).toBe(1);
      await tap(page, "Report Inbox");
      await expect(page.getByLabel("Diagnostic password")).toBeVisible();
      await expect(button(page, "Confirm")).toBeDisabled();
      expect(await page.locator("body").innerText()).not.toMatch(/[一-龥]/);
    } finally {
      await page.close();
    }
  });
}

test("dial buttons start without list formatting and reuse a single database snapshot", async ({ page }) => {
  await page.addInitScript(() => {
    window.reads = [];
    window.formats = 0;
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (names, mode, options) {
      const tx = transaction.call(this, names, mode, options);
      if (this.name === "mimiim" && tx.mode === "readonly") window.reads.push([...tx.objectStoreNames]);
      return tx;
    };
    const DateFormat = Intl.DateTimeFormat;
    Intl.DateTimeFormat = class extends DateFormat {
      constructor(locale, options) {
        super(locale, options);
        if (options?.hour && options?.month) window.formats++;
      }
    };
  });
  await openHome(page);
  await expect(button(page, "拨打号码")).toBeEnabled();
  const original = await number(page);
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("mimiim");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction(["calls", "contacts"], "readwrite");
      for (let index = 0; index < 256; index++) {
        const number = String(index).padStart(16, "0");
        tx.objectStore("contacts").add({ name: "Person " + String(index).padStart(3, "0"), number, fingerprint: number });
        if (index < 200) tx.objectStore("calls").add({ start: index + 1, seconds: 0, result: "已取消", number });
      }
      tx.oncomplete = () => { request.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  await page.reload();
  await expect(button(page, "拨打号码")).toBeEnabled();
  expect(await number(page)).toBe(original);
  expect(await page.evaluate(() => window.reads)).toEqual([["calls", "contacts", "identity"]]);
  expect(await page.evaluate(() => window.formats)).toBe(0);
  await tap(page, "联系人");
  const rows = page.locator(".row");
  await expect(rows).toHaveCount(256);
  await expect(rows.first()).toContainText("Person 000");
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows.last()).toContainText("Person 255");
  const search = page.getByRole("searchbox");
  await search.fill(" PeRsOn 042 ");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Person 042");
  await search.fill("0000 0000-0000 0123");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Person 123");
  await search.fill("");
  await expect(rows).toHaveCount(256);
  await tap(page, "最近通话");
  await expect(rows).toHaveCount(200);
  await expect(rows.first()).toContainText("Person 199");
  expect(await page.evaluate(() => window.formats)).toBe(1);
});

test("Caddy serves a compact dialer and only caches versioned assets long-term", async ({ page }) => {
  const responses = [];
  page.on("response", response => {
    if (new URL(response.url()).pathname.startsWith("/assets/")) responses.push(response);
  });
  const home = await page.goto("/");
  await expect(button(page, "拨打号码")).toBeVisible();
  expect(home.status()).toBe(200);
  expect(home.headers()["cache-control"]).toContain("no-cache");
  expect(responses.map(response => response.request().resourceType()).sort()).toEqual(["script", "stylesheet"]);
  for (const response of [home, ...responses]) {
    expect(response.headers()["content-encoding"]).toBe("br");
    expect(response.headers().vary.toLowerCase()).toContain("accept-encoding");
    if (response !== home) expect(response.headers()["cache-control"]).toContain("immutable");
  }
  const sizes = await page.evaluate(() => performance.getEntriesByType("navigation")
    .concat(performance.getEntriesByType("resource").filter(item => new URL(item.name).pathname.startsWith("/assets/")))
    .map(item => item.encodedBodySize));
  expect(sizes).toHaveLength(3);
  expect(Math.min(...sizes)).toBeGreaterThan(0);
  const stale = await page.evaluate(async () => {
    const response = await fetch("/assets/app-missing0.js");
    return [response.status, response.headers.get("cache-control") || ""];
  });
  expect(stale[0]).toBe(404);
  expect(stale[1]).not.toContain("immutable");
});

test("diagnostic bundle loads on demand and keeps the progress indicator", async ({ page }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const requests = [];
  await page.route("**/assets/Diagnostics-*.js", async route => {
    requests.push(route.request().url());
    await gate;
    await route.continue();
  });
  try {
    await openHome(page);
    await expect(button(page, "拨打号码")).toBeVisible();
    expect(requests).toHaveLength(0);
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect.poll(() => requests.length).toBe(1);
    await expect(page.locator(".boot .progress")).toBeVisible();
  } finally {
    release();
  }
  await expect(button(page, "开始诊断")).toBeVisible();
  await expect(page.locator(".boot")).toHaveCount(0);
});

test("interface text stays unselectable while phone inputs remain editable", async ({ page }) => {
  await openHome(page);
  const number = page.locator(".number");
  await expect(number).toBeVisible();
  await number.dblclick();
  expect(await page.evaluate(() => window.getSelection().toString())).toBe("");
  await tap(page, "完整指纹");
  const fingerprint = page.locator(".fingerprint-value");
  await fingerprint.dblclick();
  expect(await page.evaluate(() => window.getSelection().toString())).toBe("");
  await page.reload();
  await tap(page, "联系人");
  await tap(page, "添加联系人");
  const input = page.getByLabel("号码", { exact: true });
  await input.fill("ABCD");
  await input.selectText();
  await page.keyboard.insertText("EFGH");
  await expect(input).toHaveValue("EFGH");
});

test("list titles stay top aligned and keyboard focus stays inside the bottom bar", async ({ page }) => {
  await openHome(page);
  for (const [width, height] of [[480, 620], [360, 740], [320, 480]]) {
    await page.setViewportSize({ width, height });
    for (const title of ["最近通话", "联系人"]) {
      const tab = button(page, title);
      await tab.focus();
      await tab.press("Enter");
      await expect(tab).toHaveAttribute("aria-current", "page");
      const heading = await page.getByRole("heading", { name: title }).boundingBox();
      expect(heading.y).toBeLessThanOrEqual(24);
      expect(heading.x).toBe(18);
      await expect(tab).toHaveCSS("outline-style", "none");
      await expect(tab).toHaveCSS("text-decoration-line", "underline");
    }
  }
});

test("dial buttons stay separated on mobile without small viewport units", async ({ page }) => {
  await openHome(page);
  await expect(button(page, "复制号码")).toBeEnabled();
  await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule.style?.gap.includes("svh")) rule.style.removeProperty("gap");
      }
    }
  });
  for (const [width, height] of [[428, 830], [360, 740], [320, 568], [360, 480], [640, 360]]) {
    await page.setViewportSize({ width, height });
    const [copy, details, direct, invite, nav] = await Promise.all([
      ...["复制号码", "完整指纹", "拨打号码", "邀请通话"].map(name => button(page, name)), page.locator("nav")
    ].map(locator => locator.boundingBox()));
    expect(details.x - copy.x - copy.width).toBeGreaterThanOrEqual(8);
    if (width < height) expect(direct.y - details.y - details.height).toBeGreaterThanOrEqual(20);
    else expect(direct.x - details.x - details.width).toBeGreaterThanOrEqual(12);
    expect(invite.y - direct.y - direct.height).toBeGreaterThanOrEqual(12);
    expect(nav.y - invite.y - invite.height).toBeGreaterThanOrEqual(8);
  }
});

async function dial(page, to) {
  await tap(page, "拨打号码");
  await page.getByLabel("号码", { exact: true }).fill(to);
  await tap(page, "呼叫");
}
async function live(page) {
  await expect(page.locator(".toast")).toHaveText("端到端加密已建立", { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => window.__mimiimDebug.getState().decryptedFrames)).toBeGreaterThan(0);
}
async function fingerprint(page) {
  await tap(page, "完整指纹");
  const value = await page.locator(".fingerprint-value").innerText();
  await tap(page, "返回");
  return value;
}

test("persistent non-exportable identity, deterministic avatar and tab transfer", async ({ browser }) => {
  const page = await phone(browser);
  const avatar = await page.locator(".avatar").innerHTML();
  const original = await number(page);
  await page.reload();
  await online(page);
  expect(await number(page)).toBe(original);
  expect(await page.locator(".avatar").innerHTML()).toBe(avatar);
  const other = await page.context().newPage();
  await other.goto("/");
  await expect(other.locator(".number")).toHaveText(original);
  await expect(other.locator(".home")).toHaveAttribute("data-line", "secondary");
  await page.close();
  await online(other);
  await tap(other, "完整指纹");
  other.once("dialog", dialog => dialog.accept());
  await tap(other, "更换本机号码");
  await expect(other.locator(".number")).not.toHaveText(original);
  await online(other);
  await other.close();
});

test("contact, authenticated relay call, mute, history, callback and clear", async ({ browser }) => {
  const caller = await phone(browser, "?debug=1&relay");
  const guest = await phone(browser, "?debug=1&relay");
  try {
    const short = await number(guest);
    const id = await fingerprint(guest);
    await tap(caller, "联系人");
    const add = async value => {
      await tap(caller, "添加联系人");
      await caller.getByLabel("号码", { exact: true }).fill(value);
      await caller.getByLabel("备注").fill("小夏");
      await tap(caller, "保存");
    };
    expect(id.replaceAll(" ", "").slice(0, 16)).toBe(short.replaceAll(" ", ""));
    await add(id);
    await expect(caller.locator(".toast")).toHaveText("请输入 16 位号码");
    await tap(caller, "返回");
    await add(short.toLowerCase());
    await add(short);
    await expect(caller.locator(".toast")).toContainText("已存在");
    await tap(caller, "返回");
    await caller.locator(".summary").click();
    await expect(caller.locator(".contact-number")).toHaveText(short);
    await expect(caller.locator("summary")).toHaveCount(0);
    await caller.getByLabel("备注").fill("小林");
    await tap(caller, "保存");
    await caller.getByLabel("搜索").fill("小夏");
    await expect(caller.locator(".row")).toHaveCount(0);
    await caller.getByLabel("搜索").fill("林");
    await tap(caller, "呼叫 小林");
    await expect(button(guest, "接听")).toBeVisible({ timeout: 4000 });
    for (const page of [caller, guest]) expect(await page.evaluate(() => window.tracks.length)).toBe(0);
    await tap(guest, "接听");
    await Promise.all([live(caller), live(guest)]);
    const audioStates = page => page.evaluate(() => window.tracks.filter(track => track.kind === "audio").map(track => track.readyState));
    for (const page of [caller, guest]) {
      expect(await audioStates(page)).toEqual(["live"]);
      await expect.poll(() => page.evaluate(() => window.__mimiimDebug.stats())).toMatchObject({
        pair: { state: "succeeded", localType: "relay", remoteType: "relay" }
      });
    }
    await tap(caller, "静音");
    await expect(guest.locator(".mute-mark")).toBeVisible();
    await tap(caller, "取消静音");
    await expect(guest.locator(".mute-mark")).toHaveCount(0);
    await expect(caller.locator(".profile span")).not.toHaveText("00:00");
    await tap(guest, "结束");
    await expect(caller.locator("h1")).toHaveText("联系人");
    for (const page of [caller, guest]) await expect.poll(() => audioStates(page)).toEqual(["ended"]);
    await caller.locator(".summary").click();
    await expect(caller.locator(".contact-number")).toHaveText(short);
    await expect(caller.locator(".fingerprint-value")).toBeHidden();
    await caller.getByText("核对身份指纹").click();
    await expect(caller.locator(".fingerprint-value")).toHaveText(id);
    await tap(caller, "删除联系人");
    await tap(caller, "最近通话");
    await expect(caller.locator(".summary")).toContainText(await number(guest));
    await tap(guest, "最近通话");
    await guest.locator(".summary").click();
    await tap(guest, "添加联系人");
    await guest.getByLabel("备注").fill("小秋");
    await tap(guest, "保存");
    await tap(guest, "呼叫 小秋");
    await tap(caller, "拒绝");
    await expect(guest.locator(".row")).toHaveCount(2);
    await guest.locator(".summary").first().click();
    await tap(guest, "删除记录");
    await expect(guest.locator(".row")).toHaveCount(1);
    guest.once("dialog", dialog => dialog.accept());
    await tap(guest, "清空");
    await expect(guest.locator(".row")).toHaveCount(0);
    await tap(guest, "联系人");
    await expect(guest.locator(".row")).toHaveCount(1);
  } finally { await caller.close(); await guest.close(); }
});

test("history retains 200 entries containing call metadata only", async ({ browser }) => {
  const page = await phone(browser);
  try {
    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open("mimiim");
      request.onsuccess = () => {
        const tx = request.result.transaction("calls", "readwrite");
        const store = tx.objectStore("calls");
        for (let index = 0; index < 200; index++) {
          store.add({ start: index + 1, end: index + 2, seconds: 0, result: "已取消", number: "", fingerprint: "", outgoing: true });
        }
        tx.oncomplete = () => { request.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    }));
    await page.evaluate(() => {
      const NativeSocket = WebSocket;
      const send = NativeSocket.prototype.send;
      NativeSocket.prototype.send = function (text) {
        if (JSON.parse(text).type !== "dial") return send.call(this, text);
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "unavailable", reason: "offline" }) }));
      };
    });
    await dial(page, "0000000000000000");
    await expect(page.locator(".toast")).toHaveText("对方离线", { timeout: 3000 });
    await tap(page, "最近通话");
    await expect(page.locator(".row")).toHaveCount(200);
    await expect(page.locator(".row").first()).toContainText("对方离线");
    const fields = await page.evaluate(() => new Promise(resolve => {
      const request = indexedDB.open("mimiim");
      request.onsuccess = () => {
        const records = request.result.transaction("calls").objectStore("calls").getAll();
        records.onsuccess = () => resolve(Object.keys(records.result.at(-1)).sort());
      };
    }));
    expect(fields).toEqual(["end", "fingerprint", "id", "number", "outgoing", "result", "seconds", "start", "verified"]);
  } finally { await page.close(); }
});

test("busy, cancel, short-number callback and offline", async ({ browser }) => {
  const caller = await phone(browser), guest = await phone(browser), third = await phone(browser);
  try {
    const to = await number(guest);
    await dial(caller, to);
    await expect(button(guest, "接听")).toBeVisible({ timeout: 4000 });
    await dial(third, to);
    await expect(third.locator(".toast")).toHaveText("对方忙线", { timeout: 4000 });
    await tap(caller, "取消");
    await expect(guest.locator(".toast")).toHaveText("未接来电");
    await guest.close();
    await dial(caller, to);
    await expect(caller.locator(".toast")).toHaveText("对方离线");
  } finally { await caller.close(); await guest.close(); await third.close(); }
});

test("anonymous invite only shares numbers after mutual consent", async ({ browser }) => {
  const host = await phone(browser), guest = await phone(browser);
  try {
    const caller = await number(host), receiver = await number(guest);
    await tap(host, "邀请通话");
    await expect(button(host, "复制链接")).toBeEnabled({ timeout: 4000 });
    await guest.goto(host.url());
    await Promise.all([live(host), live(guest)]);
    await tap(host, "交换号码");
    await expect(button(guest, "同意交换号码")).toBeVisible({ timeout: 4000 });
    for (const page of [host, guest]) await expect(page.locator(".profile strong")).toHaveText("匿名通话");
    await tap(guest, "同意交换号码");
    await expect(host.locator(".profile strong")).toHaveText(receiver, { timeout: 4000 });
    await expect(guest.locator(".profile strong")).toHaveText(caller, { timeout: 4000 });
    await tap(host, "结束");
    await tap(guest, "最近通话");
    await expect(guest.locator(".summary")).toContainText(caller);
  } finally { await host.close(); await guest.close(); }
});

test("unanswered calls end at thirty seconds without capture", async ({ browser }) => {
  const caller = await phone(browser), guest = await phone(browser);
  try {
    const start = Date.now();
    await dial(caller, await number(guest));
    await expect(button(guest, "接听")).toBeVisible({ timeout: 3000 });
    await expect(caller.locator(".toast")).toHaveText("无人接听", { timeout: 34000 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(30000);
    for (const page of [caller, guest]) {
      await expect(page.locator(".dial")).toBeVisible();
      expect(await page.evaluate(() => window.tracks.length)).toBe(0);
    }
  } finally { await caller.close(); await guest.close(); }
});

test("permission denial ends the call and releases the other side", async ({ browser }) => {
  const caller = await phone(browser), guest = await phone(browser);
  try {
    await guest.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("denied", "NotAllowedError"); }; });
    await dial(caller, await number(guest));
    await tap(guest, "接听");
    await expect(guest.locator(".toast")).toHaveText("请允许浏览器使用麦克风", { timeout: 3000 });
    await expect(caller.locator(".dial")).toBeVisible({ timeout: 3000 });
  } finally { await caller.close(); await guest.close(); }
});

test("failed identity verification fails closed", async ({ browser }) => {
  const caller = await phone(browser), guest = await phone(browser);
  try {
    await caller.evaluate(() => { crypto.subtle.verify = async () => false; });
    const short = await number(guest);
    await tap(caller, "联系人");
    await tap(caller, "添加联系人");
    await caller.getByLabel("号码", { exact: true }).fill(short);
    await caller.getByLabel("备注").fill("测试");
    await tap(caller, "保存");
    await tap(caller, "呼叫 测试");
    await tap(guest, "接听");
    await expect(caller.locator(".toast")).toContainText("身份认证失败", { timeout: 5000 });
    await caller.locator(".summary").click();
    await expect(caller.locator(".contact-number")).toHaveText(short);
    await expect(caller.locator("summary")).toHaveCount(0);
    await expect(guest.locator(".dial")).toBeVisible({ timeout: 3000 });
    expect(await caller.evaluate(() => window.tracks.filter(track => track.readyState === "live").length)).toBe(0);
  } finally { await caller.close(); await guest.close(); }
});

test("invalid invite, restored page, changed pin, swipe delete and local erase", async ({ browser }) => {
  const caller = await phone(browser), guest = await phone(browser);
  try {
    const sockets = [];
    caller.on("websocket", socket => sockets.push(socket));
    await caller.goto("/#invalid");
    await expect(caller.locator(".toast")).toHaveText("无效的邀请链接");
    await online(caller);
    const originalNumber = await number(caller);
    const socket = sockets.at(-1);
    expect(socket.isClosed()).toBe(false);
    await caller.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await expect(caller.locator(".home")).toHaveAttribute("data-line", "offline");
    await expect.poll(() => socket.isClosed()).toBe(true);
    await caller.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await online(caller);
    expect(sockets.at(-1)).not.toBe(socket);
    expect(sockets.at(-1).isClosed()).toBe(false);
    expect(await number(caller)).toBe(originalNumber);
    const id = (await fingerprint(guest)).replaceAll(" ", "");
    await dial(caller, id);
    await expect(caller.locator(".toast")).toHaveText("请输入 16 位号码");
    await caller.evaluate(value => new Promise((resolve, reject) => {
      const request = indexedDB.open("mimiim");
      request.onsuccess = () => {
        const tx = request.result.transaction("contacts", "readwrite");
        tx.objectStore("contacts").add({ number: value.slice(0, 16), name: "已保存联系人",
          fingerprint: value.slice(0, 16) + (value[16] === "A" ? "B" : "A") + value.slice(17) });
        tx.oncomplete = () => { request.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    }), id);
    await caller.reload();
    await online(caller);
    await dial(caller, id.slice(0, 16));
    await expect(caller.locator(".toast")).toContainText("指纹已更改", { timeout: 4000 });
    await tap(caller, "最近通话");
    const row = caller.locator(".row").first();
    await row.evaluate(node => {
      for (const [type, clientX] of [["touchstart", 250], ["touchend", 60]]) {
        const touch = new Touch({ identifier: 1, target: node, clientX });
        node.dispatchEvent(new TouchEvent(type, { touches: [touch], changedTouches: [touch] }));
      }
    });
    await tap(caller, "删除");
    await expect(caller.locator(".row")).toHaveCount(0);
    await tap(caller, "拨号");
    const original = await number(caller);
    await tap(caller, "完整指纹");
    caller.once("dialog", dialog => dialog.accept());
    await tap(caller, "删除全部本地数据");
    await online(caller);
    await expect(caller.locator(".number")).not.toHaveText(original);
  } finally { await caller.close(); await guest.close(); }
});
