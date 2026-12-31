const { test, expect } = require("@playwright/test");

const passcode = process.env.DIAGNOSTIC_TEST_PASS;
const options = { locale: "zh-CN", ignoreHTTPSErrors: true, viewport: { width: 360, height: 740 }, isMobile: true, permissions: ["microphone"] };

test("diagnostic inbox counts Unicode code points without truncation", async ({ page }) => {
  await page.goto("/debug");
  await page.getByText("诊断分析").click();
  const field = page.getByLabel("诊断密码");
  const confirm = page.getByRole("button", { name: "确认", exact: true });
  const boundary = "📞".repeat(128);
  await expect(confirm).toBeDisabled();
  await field.fill(boundary);
  await expect(field).toHaveValue(boundary);
  await expect(confirm).toBeEnabled();
  await field.fill(boundary + "a");
  await expect(field).toHaveValue(boundary + "a");
  await expect(confirm).toBeDisabled();
  await expect(page.getByRole("status")).toContainText("128");
  await field.fill("a");
  await expect(confirm).toBeEnabled();
});

test("guided diagnosis includes a timed encrypted call without manual dialing", async ({ browser, baseURL }) => {
  test.skip(!passcode, "Requires local DIAGNOSTIC_TEST_PASS");
  test.setTimeout(90000);
  const admin = await browser.newPage(options), customer = await browser.newPage(options);
  try {
    await admin.goto(baseURL + "/debug");
    await admin.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async value => { window.invite = value; }
    } }));
    await admin.getByText("诊断分析").click();
    await admin.getByLabel("诊断密码").fill(passcode);
    await admin.getByRole("button", { name: "确认", exact: true }).click();
    await admin.getByText("邀请测试通话").click({ timeout: 8000 });
    await admin.getByText("复制诊断链接").click();
    const invite = await admin.evaluate(() => window.invite);
    expect(invite.startsWith(baseURL + "/debug#call=")).toBe(true);
    const sockets = [];
    customer.on("websocket", socket => sockets.push(socket));
    await customer.goto(invite);
    await expect(customer.getByText(/20 秒.*通话/)).toBeVisible();
    expect(sockets).toHaveLength(0);
    await customer.getByText("开始诊断").click();
    await expect(customer.getByText(/请和对方正常交谈/)).toBeVisible({ timeout: 45000 });
    await expect(customer.getByText("发送诊断报告")).toBeVisible();
    await expect(admin.locator(".entry")).toHaveCount(0);
    await expect(admin.getByText("邀请测试通话")).toBeVisible();
    await customer.getByText("发送诊断报告").click();
    await expect(customer.getByText("已送达", { exact: true })).toBeVisible();
    await admin.locator(".entry").click();
    const report = JSON.parse(await admin.getByLabel("收到的诊断报告").inputValue());
    expect(report.test.status).toBe("done");
    expect(report.test.encrypted.reverse.decrypted).toBe(true);
    expect(report.lastCall.timelineMs.playing).toBeGreaterThanOrEqual(report.lastCall.timelineMs.firstDecrypted);
    expect(report.lastCall.timelineMs.decryptAttached).toBeLessThanOrEqual(report.lastCall.timelineMs.remoteTrack);
    expect(report.lastCall).toMatchObject({ authenticated: true, decrypted: true });
    expect(report.lastCall.elapsedSeconds).toBeGreaterThanOrEqual(19);
    expect(report.lastCall.received).toBeGreaterThan(0);
    expect(report.lastCall.sent).toBeGreaterThan(0);
    expect(JSON.stringify(report).includes(invite.split("#")[1])).toBe(false);
    await admin.getByText("返回列表").click();
    await customer.goto("about:blank");
    await customer.goto(invite);
    await customer.getByText("开始诊断").click();
    await expect(customer.getByText("测试通话未接通，仍可发送自测报告")).toBeVisible();
    await expect(customer.getByText("发送诊断报告")).toBeVisible();
    expect(JSON.parse(await customer.getByLabel("诊断报告", { exact: true }).inputValue()).lastCall).toBeNull();
    await expect(admin.locator(".entry")).toHaveCount(1);
  } finally { await customer.close(); await admin.close(); }
});

test("diagnostic inbox requires login and delivers only while online", async ({ browser, baseURL }) => {
  test.skip(!passcode, "Requires local DIAGNOSTIC_TEST_PASS");
  const target = process.env.DIAGNOSTIC_TEST_URL || baseURL;
  const customer = await browser.newPage(options), admin = await browser.newPage(options);
  const visit = page => page.goto(target + "/debug");
  const send = customer.getByText("发送诊断报告", { exact: true });
  const reports = admin.getByLabel("收到的诊断报告");
  const login = async (page, value) => {
    await page.getByLabel("诊断密码").fill(value);
    await page.getByRole("button", { name: "确认", exact: true }).click();
  };
  await customer.addInitScript(() => {
    const send = WebSocket.prototype.send;
    window.sentTypes = [];
    WebSocket.prototype.send = function (data) {
      window.sentTypes.push(data instanceof Blob ? "binary" : JSON.parse(data).type);
      return send.call(this, data);
    };
  });
  try {
    await Promise.all([visit(admin), visit(customer)]);
    await admin.getByRole("button", { name: "诊断分析" }).click();
    await expect(reports).toHaveCount(0);
    await customer.getByText("开始诊断").click();
    await login(admin, "incorrect-test-value");
    await expect(admin.getByText("诊断密码错误")).toBeVisible({ timeout: 8000 });
    await expect(customer.getByText("复制诊断报告")).toBeVisible({ timeout: 40000 });
    await expect(send).toHaveCount(0);
    const payload = await customer.getByLabel("诊断报告", { exact: true }).inputValue();
    await login(admin, passcode);
    await expect(admin.getByText(/在线接收中/)).toBeVisible({ timeout: 9000 });
    await expect(send).toBeVisible();
    const second = await browser.newPage(options);
    await visit(second);
    await second.getByRole("button", { name: "诊断分析" }).click();
    await login(second, passcode);
    await expect(second.getByText("已有接收页面在线")).toBeVisible({ timeout: 8000 });
    await second.close();
    await admin.waitForTimeout(12500);
    await expect(admin.locator(".entry")).toHaveCount(0);
    expect(await customer.evaluate(() => window.sentTypes)).toEqual(["diagnostic_watch"]);
    await send.click();
    await expect(customer.getByText("已送达", { exact: true })).toBeVisible({ timeout: 15000 });
    expect(await customer.evaluate(() => window.sentTypes)).toEqual(["diagnostic_watch", "binary"]);
    await admin.locator(".entry").first().click();
    expect((await reports.inputValue()) === payload).toBe(true);
    await admin.getByText("返回列表").click();
    await admin.getByText("清空报告").click();
    await expect(admin.locator(".entry")).toHaveCount(0);
    await customer.getByText("查看完整报告").click();
    await customer.getByLabel("系统固件版本（选填）").fill("test-version");
    await expect(send).toBeVisible();
    await admin.getByText("退出接收").click();
    await expect(send).toHaveCount(0, { timeout: 8000 });
    await expect(customer.getByText("复制诊断报告")).toBeVisible();
  } finally { await admin.close(); await customer.close(); }
});
