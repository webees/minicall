const { test, expect } = require("@playwright/test");

const mobile = { locale: "zh-CN", userAgent: "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/131.0 Mobile MicroMessenger/8.0", hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, permissions: ["microphone"] };

test("diagnostic runs in one tap, releases input and copies only allowed data", async ({ browser }) => {
  const page = await browser.newPage({ ...mobile, userAgent: mobile.userAgent.replace("Android 13)", "Android 13; V2303A Build/example; wv)") + " TBS/046123 XWEB/127 NetType/WIFI" });
  const sockets = [];
  page.on("websocket", socket => sockets.push(socket.url()));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: value => { window.copied = value; } } });
    Object.defineProperty(navigator, "userAgentData", { value: {
      getHighEntropyValues: async () => ({ model: "V2303A", platformVersion: "13.0.0", privateHint: "doNotCopy" })
    } });
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", label: "Bluetooth doNotCopy", deviceId: "doNotCopy" },
      { kind: "audiooutput", label: "私人耳机" }
    ];
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.localPeers = [];
    window.routing = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(options) {
        super(options);
        window.localPeers.push(this);
        window.routing.push(options.iceServers.length);
      }
      addTrack(track, stream) {
        window.routing.push(window.capture.getAudioTracks()[0].readyState, stream === window.capture);
        return super.addTrack(track, stream);
      }
    };
    navigator.mediaDevices.getUserMedia = async options => {
      window.capture = await capture(options);
      return window.capture;
    };
  });
  await page.goto("/debug?private=ignoreThis#secret123");
  const copy = page.getByRole("button", { name: "复制诊断报告" });
  await expect(page.getByRole("button", { name: "诊断分析" })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送诊断报告" })).toHaveCount(0);
  await expect(page.locator("select")).toHaveCount(0);
  expect(await page.evaluate(() => window.capture)).toBeUndefined();
  const positions = () => page.locator(".diagnostic-body").evaluate(body =>
    ["h1", "ol", "button", "small"].map(selector => body.querySelector(selector).getBoundingClientRect().top));
  const initial = await positions();
  await page.getByText("开始诊断").tap();
  await expect(copy).toBeHidden();
  for (const label of ["保持安静", "说话 3 秒", "等待提示音"]) {
    await expect(page.locator('[aria-current="step"]')).toHaveText(label, { timeout: 5500 });
    await expect(page.locator("h1")).toHaveText("通话诊断");
    expect(await positions()).toEqual(initial);
  }
  await expect(page.getByText("说话音量")).toBeVisible({ timeout: 45000 });
  const copyTop = (await copy.boundingBox()).y;
  await copy.click();
  expect((await copy.boundingBox()).y).toBe(copyTop);
  const value = await page.evaluate(() => window.copied);
  const parsed = JSON.parse(value);
  expect(parsed).not.toHaveProperty("findings");
  expect(parsed.system).not.toHaveProperty("versionConfidence");
  expect(value).not.toMatch(/建议复测|音量接近|时钟曾停顿|出现长停顿|需复测/);
  await expect(page.locator(".diagnosis")).not.toContainText(/建议|通过|需复测|异常/);
  await expect(page.getByText("Opus 回环首音")).toBeVisible();
  expect(value).not.toMatch(/doNotCopy|私人耳机|example/);
  expect(parsed).toMatchObject({
    version: "call-audio/5",
    system: { versionSource: "client-hints", model: "V2303A" },
    firmwareManual: null,
    device: { model: "V2303A", webViewMarker: true, wechatNetwork: "WIFI", tbs: "046123", xweb: "127",
      system: { model: "V2303A" }, authorizedAudioDevices: { inputs: ["bluetooth"], outputs: ["headset"] },
      network: { online: true }, apis: { stats: true }, sendCodecs: expect.arrayContaining([expect.stringMatching(/^opus/i)]) },
    test: { stage: "complete", context: { sampleRate: expect.any(Number) }, mic: { state: "live" },
      performance: { maxTimerGapMs: expect.any(Number), clockOffsetMs: expect.any(Number), maxAudioStallMs: expect.any(Number),
        stages: { speech: { clockMs: expect.any(Number) }, loopback: { elapsedMs: expect.any(Number) }, serial: { maxGapMs: expect.any(Number) } } },
      processing: { status: expect.any(String) },
      opus: { status: "done", firstAudioMs: expect.any(Number), rtp: { opus: true } },
      encrypted: { status: "done", decrypted: true, encrypt: { meanMs: expect.any(Number) }, decrypt: { errors: 0 } },
      levelChangeDb: expect.any(Number),
      output: { toneHz: 660 }, levelChangeDb: expect.any(Number), quiet: { blocks: 40 }, speech: { blocks: 60 } }
  });
  expect(Object.values(parsed.test.speech.bandPct).reduce((sum, item) => sum + item, 0)).toBeCloseTo(100, 0);
  expect(value).not.toMatch(/secret123|ignoreThis|deviceId|groupId|fingerprint|userAgent|address|candidate|streamId|label|sdp/i);
  expect(JSON.parse(value)).toMatchObject({ device: { wechat: "8.0" }, test: { status: "done", quiet: { rmsDb: expect.any(Number) }, speech: { peakDb: expect.any(Number) } } });
  expect(await page.evaluate(() => window.capture.getAudioTracks().map(track => track.readyState))).toEqual(["ended"]);
  expect(sockets).toEqual([`wss://${new URL(page.url()).host}/ws`]);
  await expect(page.getByRole("button", { name: "发送诊断报告" })).toHaveCount(0);
  for (const loop of [parsed.test.opus, parsed.test.encrypted, parsed.test.encrypted.reverse]) {
    expect(loop.tones.map(item => item.expectedHz)).toEqual([750, 2250]);
    for (const item of loop.tones) {
      expect(Math.abs(item.peakHz - item.expectedHz)).toBeLessThanOrEqual(50);
      if (item.reference) expect(item.reference.gaps).toBe(0);
    }
  }
  const routing = await page.evaluate(() => window.routing);
  expect(routing.length).toBeGreaterThanOrEqual(16);
  while (routing.length) {
    expect(routing.splice(0, 4)).toEqual([0, 0, "ended", false]);
    if (routing[0] === "ended") expect(routing.splice(0, 2)).toEqual(["ended", false]);
  }
  for (const probe of [parsed.test.encrypted, parsed.test.serial.encrypted]) {
    expect(probe.reverse).toMatchObject({ decrypted: true, firstAudioMs: expect.any(Number) });
    expect(probe.reverse.rtp.received).toBeGreaterThan(0);
    for (const mode of ["encrypt", "decrypt", "reverse-encrypt", "reverse-decrypt"]) {
      expect(probe.timelineMs[mode + "Attached"]).toBeLessThanOrEqual(probe.timelineMs.offer);
    }
  }
  expect(parsed.test.serial).toMatchObject({ opus: { status: "done" }, encrypted: { status: "done", decrypted: true } });
  for (const probe of [parsed.test.encrypted, parsed.test.serial.encrypted]) {
    expect(probe.timelineMs).toMatchObject({ encryptReady: expect.any(Number), decryptImportMs: expect.any(Number),
      decryptInput: expect.any(Number), decryptOutput: expect.any(Number), decodedAudio: expect.any(Number),
      sourceAudio: expect.any(Number), offer: expect.any(Number), track: expect.any(Number) });
    expect(probe.timelineMs.end).toBeGreaterThanOrEqual(probe.timelineMs.decodedAudio);
  }
  const states = await page.evaluate(() => window.localPeers.map(peer => peer.signalingState));
  expect(states.length).toBeGreaterThan(0);
  expect(new Set(states)).toEqual(new Set(["closed"]));
  await page.getByText("查看完整报告").click();
  await page.getByLabel("系统固件版本（选填）").fill("PD2303C_A_test");
  await copy.click();
  expect(await page.evaluate(() => JSON.parse(window.copied).firmwareManual)).toBe("PD2303C_A_test");
  await page.getByText("重新诊断").click();
  await expect.poll(() => page.evaluate(() => window.capture.getAudioTracks()[0].readyState)).toBe("live");
  await page.getByText("停止诊断").click();
  await expect(page.getByText("开始诊断")).toBeVisible();
  expect(await page.evaluate(() => window.capture.getAudioTracks()[0].readyState)).toBe("ended");
  await page.close();
});

test("diagnostic cancellation during loopback closes all local media and workers", async ({ page }) => {
  await page.addInitScript(() => {
    window.peers = [];
    window.activeWorkers = new Set();
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(options) { super(options); window.peers.push(this); }
    };
    window.Worker = class extends Worker {
      constructor(...args) { super(...args); window.activeWorkers.add(this); }
      terminate() { window.activeWorkers.delete(this); super.terminate(); }
    };
  });
  await page.goto("/debug");
  await page.getByText("开始诊断").click();
  await page.waitForFunction(() => window.activeWorkers.size === 4);
  await page.getByText("停止诊断").click();
  await expect(page.getByText("开始诊断")).toBeVisible();
  expect(await page.evaluate(() => window.activeWorkers.size)).toBe(0);
  expect(await page.evaluate(() => window.peers.filter(peer => peer.signalingState === "closed").length)).toBe(4);
  await expect(page.locator("textarea")).toHaveCount(0);
});

test("diagnostic keeps the Opus baseline when encryption is unsupported", async ({ page }) => {
  await page.addInitScript(() => {
    delete window.RTCRtpScriptTransform;
    delete RTCRtpSender.prototype.createEncodedStreams;
    delete RTCRtpReceiver.prototype.createEncodedStreams;
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await getMedia(options);
      const track = stream.getAudioTracks()[0];
      const original = track.getSettings.bind(track);
      let enabled = true;
      track.applyConstraints = async next => { enabled = next.echoCancellation.ideal === true; };
      track.getSettings = () => ({ ...original(), echoCancellation: enabled, noiseSuppression: enabled, autoGainControl: enabled });
      return stream;
    };
  });
  await page.goto("/debug");
  await page.getByText("开始诊断").click();
  const report = JSON.parse(await page.locator("textarea").inputValue({ timeout: 22000 }));
  expect(report.test).toMatchObject({ status: "done", encrypted: { status: "unsupported" },
    opus: { status: "done" }, processing: { status: "off", quietDeltaDb: expect.any(Number),
      off: { echoCancellation: false }, restored: { echoCancellation: true } } });
});

test("diagnostic report survives denied microphone and clipboard permissions", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", { value: { getHighEntropyValues: async () => { throw Error("private detail"); } } });
    navigator.mediaDevices.enumerateDevices = async () => { throw Error("private detail"); };
    navigator.mediaDevices.getUserMedia = () => new Promise((resolve, reject) => {
      window.denyMic = () => reject(new DOMException("private detail", "NotAllowedError"));
    });
    Object.defineProperty(navigator, "clipboard", { value: null });
    document.execCommand = () => false;
  });
  await page.goto("/diagnose");
  await expect(page).toHaveURL("/debug");
  await page.getByText("开始诊断").click();
  await expect(page.getByText("请允许使用麦克风")).toBeVisible();
  await expect(page.getByRole("heading")).toHaveText("通话诊断");
  await page.evaluate(() => window.denyMic());
  await expect(page.getByText("NotAllowedError")).toBeVisible();
  await expect(page.getByText("说话音量")).toHaveCount(0);
  await page.getByText("复制诊断报告").click();
  const report = page.getByLabel("诊断报告", { exact: true });
  await expect(report).toBeVisible();
  expect(await report.inputValue()).toContain("NotAllowedError");
  expect(JSON.parse(await report.inputValue())).not.toHaveProperty("findings");
  expect(JSON.parse(await report.inputValue()).test).toMatchObject({ micError: "NotAllowedError", opus: { status: "done" }, encrypted: { decrypted: true } });
  expect(await report.inputValue()).not.toContain("private detail");
});

test("guided diagnosis keeps a local report if microphone permission is denied", async ({ page }) => {
  await page.addInitScript(() => {
    window.requests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      window.requests++;
      throw new DOMException("", "NotAllowedError");
    };
  });
  const outbound = [];
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => outbound.push(payload)));
  await page.goto("/debug#call=" + "1".repeat(30));
  await expect(page).toHaveURL("/debug");
  expect(await page.evaluate(() => window.requests)).toBe(0);
  await page.getByText("开始诊断").click();
  await expect(page.getByText("复制诊断报告")).toBeVisible();
  const report = JSON.parse(await page.getByLabel("诊断报告", { exact: true }).inputValue());
  expect(report.test.micError).toBe("NotAllowedError");
  expect(report.lastCall).toBeNull();
  await expect.poll(() => outbound.length).toBeGreaterThan(0);
  for (const frame of outbound) expect(JSON.parse(frame)).toEqual({ type: "diagnostic_watch" });
});

test("diagnostic call summary is available after hangup only on this page", async ({ browser }) => {
  const host = await browser.newPage(mobile), guest = await browser.newPage(mobile);
  await guest.addInitScript(() => {
    window.AudioContext = class extends AudioContext {
      resume() { return Promise.reject(new DOMException("blocked", "NotAllowedError")); }
      get state() { return "suspended"; }
    };
    document.addEventListener("click", () => { window.canPlay = true; }, { capture: true });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (window.canPlay) return play.call(this);
      return Promise.reject(new DOMException("denied", "NotAllowedError"));
    };
  });
  await host.goto("/");
  await host.getByText("邀请通话").click();
  await expect(host.locator(".toast")).toHaveText("等待对方加入");
  const invite = host.url();
  await guest.goto(invite);
  await guest.getByRole("button", { name: "轻点播放" }).tap({ timeout: 12000 });
  await expect(guest.locator("audio")).toHaveJSProperty("paused", false);
  await expect(guest.locator("audio")).toHaveJSProperty("muted", false);
  await expect(guest.locator(".call-screen .profile > span")).toHaveText(/0:0[1-9]/, { timeout: 5000 });
  await guest.locator(".control.danger").click();
  await guest.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
  });
  await guest.getByText("邀请通话").click();
  await expect(guest.locator(".toast")).toHaveText("请允许微信和网页使用麦克风");
  await guest.getByRole("button", { name: "完整指纹", exact: true }).click();
  await guest.getByText("通话诊断").click();
  const read = () => guest.locator("textarea").inputValue();
  await expect.poll(async () => JSON.parse(await read()).lastCall?.received, { timeout: 3000 }).toBeGreaterThan(0);
  const report = await read();
  expect(JSON.parse(report).lastCall).toMatchObject({ decrypted: true, authenticated: true, wasBlocked: true, alternate: false });
  expect(JSON.parse(report).lastCall).toMatchObject({ lastFailure: "NotAllowedError", receivedBytes: expect.any(Number),
    alternateHz: expect.any(Number), ice: expect.any(String), transport: expect.any(String) });
  expect(JSON.parse(report).lastCall.elapsedSeconds).toBeGreaterThan(0);
  const call = JSON.parse(report).lastCall;
  expect(call).toMatchObject({ endCause: "local-end", endPhase: "live" });
  expect(call.timelineMs.publicKeySent).toBeLessThanOrEqual(call.timelineMs.keysReady);
  expect(call.timelineMs.keysReady).toBeLessThanOrEqual(call.timelineMs.authenticated);
  expect(call.timelineMs.firstDecrypted).toBeLessThanOrEqual(call.timelineMs.live);
  expect(call.timelineMs.live).toBeLessThanOrEqual(call.timelineMs.ended);
  expect(call.timelineMs).toMatchObject({ authenticated: expect.any(Number), firstDecrypted: expect.any(Number),
    decryptImportMs: expect.any(Number), decryptOutput: expect.any(Number), playing: expect.any(Number) });
  expect(call.samples.length).toBeGreaterThan(0);
  expect(call.samples.length).toBeLessThanOrEqual(20);
  expect(call.events.length).toBeLessThanOrEqual(32);
  expect(report).not.toContain(invite.split("#")[1]);
  expect(report).not.toMatch(/deviceId|groupId|fingerprint|address|candidate|token|secret|sdp|ssrc/i);
  await guest.goto("/debug");
  await expect(guest.getByText("开始诊断")).toBeVisible();
  await expect(guest.locator("textarea")).toHaveCount(0);
  await Promise.all([guest.close(), host.close()]);
});

async function pair(browser, setup, waitForAudio = true) {
  const host = await browser.newPage({ locale: "zh-CN", ignoreHTTPSErrors: true, permissions: ["microphone"] });
  const guest = await browser.newPage(mobile);
  await host.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const tone = context.createOscillator();
      const output = context.createMediaStreamDestination();
      const gain = context.createGain();
      gain.gain.value = 0.08;
      tone.frequency.value = 700;
      tone.connect(gain).connect(output);
      tone.start();
      await context.resume();
      return output.stream;
    };
  });
  await guest.addInitScript(setup);
  await host.goto("/?debug=1");
  await host.getByRole("button", { name: "邀请通话" }).click({ timeout: 4000 });
  await host.waitForSelector(".presence", { timeout: 4000 });
  await expect(host.locator(".toast")).toHaveText("等待对方加入", { timeout: 5000 });
  await guest.goto(host.url());
  if (!waitForAudio) return { host, guest };
  for (const page of [host, guest]) {
    await expect.poll(() => page.evaluate(() => window.__mimiimDebug?.getState().decryptedFrames || 0), { timeout: 8000 }).toBeGreaterThan(0);
  }
  return { host, guest };
}

test("receiver is installed before negotiation and playback waits for decryption", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    window.RTCPeerConnection = class extends RTCPeerConnection {
      setRemoteDescription(description) {
        window.attached = typeof window.RTCRtpScriptTransform === "function"
          ? !!this.getReceivers()[0]?.transform : this.getConfiguration().encodedInsertableStreams;
        return super.setRemoteDescription(description);
      }
    };
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          if (event.data.type !== "audio_ready") return;
          event.stopImmediatePropagation();
          window.releaseAudio = () => this.onmessage(event);
        });
      }
    };
  }, false);
  await guest.waitForFunction(() => !!window.releaseAudio, null, { timeout: 8000 });
  const audio = guest.locator("audio");
  await expect(audio).toHaveJSProperty("srcObject", null, { timeout: 500 });
  await expect(audio).toHaveJSProperty("muted", true);
  expect(await guest.evaluate(() => window.attached)).toBe(true);
  await guest.evaluate(() => window.releaseAudio());
  await expect(audio).toHaveJSProperty("muted", false);
  await expect(audio).toHaveJSProperty("paused", false);
  await guest.close();
  await host.close();
});

test("an invitation keeps the microphone disabled until both audio workers are ready", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await capture(options);
      window.inputTrack = stream.getAudioTracks()[0];
      return stream;
    };
    window.Worker = class extends Worker {
      postMessage(message, ...rest) {
        if (message.type !== "key" || message.mode !== "encrypt") return super.postMessage(message, ...rest);
        window.startSender = () => super.postMessage(message, ...rest);
      }
    };
  }, false);
  try {
    await guest.waitForFunction(() => !!window.startSender, null, { timeout: 8000 });
    await guest.waitForFunction(() => window.__mimiimDebug.getState().secure, null, { timeout: 8000 });
    expect(await guest.evaluate(() => window.inputTrack.enabled)).toBe(false);
    expect(await guest.locator(".presence .online").innerText()).toBe("1/2");
    await guest.evaluate(() => window.startSender());
    for (const page of [host, guest]) {
      await expect(page.locator(".toast")).toHaveText("端到端加密已建立", { timeout: 8000 });
    }
    expect(await guest.evaluate(() => window.inputTrack.enabled)).toBe(true);
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
});

test("a late first decrypted frame notification keeps the same invitation alive", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          if (event.data.type !== "audio_ready") return;
          event.stopImmediatePropagation();
          window.heldAt = performance.now();
          setTimeout(() => {
            window.delayMs = performance.now() - window.heldAt;
            this.onmessage?.(event);
          }, 6200);
        });
      }
    };
  }, false);
  try {
    await guest.waitForFunction(() => window.heldAt > 0, null, { timeout: 8000 });
    await expect(guest.locator("audio")).toHaveJSProperty("srcObject", null);
    await expect(guest.locator(".toast")).toHaveText("端到端加密已建立", { timeout: 10000 });
    expect(await guest.evaluate(() => window.delayMs)).toBeGreaterThanOrEqual(6000);
    await expect(guest.locator("audio")).toHaveJSProperty("paused", false);
    await expect(host.locator(".toast")).toHaveText("端到端加密已建立", { timeout: 2000 });
  } finally {
    await Promise.all([guest.close(), host.close()]);
  }
});

test("receiving packets without decryption stays silent and stops the call", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    window.mediaPlayed = false;
    document.addEventListener("playing", () => { window.mediaPlayed = true; }, true);
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          if (event.data.type === "audio_ready") event.stopImmediatePropagation();
        });
      }
    };
  }, false);
  await expect(guest.locator(".toast")).toContainText("音频连接超时", { timeout: 33000 });
  expect(await guest.evaluate(() => window.mediaPlayed)).toBe(false);
  await expect(guest.locator("audio")).toHaveJSProperty("srcObject", null);
  await expect(guest.locator(".dial")).toBeVisible();
  await guest.close();
  await host.close();
});

test("pending playback prompts a tap and an interrupted stream recovers", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    delete window.AudioContext;
    delete window.webkitAudioContext;
    document.addEventListener("click", () => { window.canPlay = true; }, { capture: true });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!window.canPlay) return new Promise(() => {});
      return play.call(this);
    };
  });
  const audio = guest.locator("audio");
  const retry = guest.getByRole("button", { name: "轻点播放" });
  await expect(retry).toBeVisible({ timeout: 4000 });
  await retry.tap();
  await expect(audio).toHaveJSProperty("paused", false, { timeout: 3000 });
  await expect(retry).toBeHidden({ timeout: 3000 });
  await audio.evaluate(element => element.pause());
  await expect(audio).toHaveJSProperty("paused", false, { timeout: 3000 });
  await host.close();
  await guest.close();
});

test("older encoded streams automatically switch to exclusive Web Audio and recover", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    delete window.RTCRtpScriptTransform;
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(options) { super(options); window.testPC = this; }
    };
    const NativeContext = window.AudioContext;
    window.AudioContext = class extends NativeContext {
      constructor(...args) { super(...args); window.output = this; }
      createMediaStreamSource(stream) {
        const source = super.createMediaStreamSource(stream);
        const connect = source.connect.bind(source);
        source.connect = target => {
          if (target !== this.destination) return connect(target);
          const level = this.createAnalyser();
          connect(level);
          const output = level.connect(target);
          window.level = level;
          return output;
        };
        return source;
      }
    };
  });
  const audio = guest.locator("audio");
  await expect(audio).toHaveJSProperty("paused", false, { timeout: 3000 });
  await expect.poll(() => guest.evaluate(async () => {
    const stats = await window.testPC.getStats();
    return [...stats.values()].find(item => item.type === "inbound-rtp")?.totalAudioEnergy || 0;
  }), { timeout: 5000 }).toBeGreaterThan(0);
  await expect(guest.getByRole("button", { name: "切换音频" })).toHaveCount(0);
  await audio.evaluate(element => element.dispatchEvent(new Event("error")));
  await expect.poll(() => guest.evaluate(() => window.output?.state), { timeout: 4000 }).toBe("running");
  await expect(audio).toHaveJSProperty("muted", true);
  await expect.poll(() => guest.evaluate(() => {
    if (!window.level) return false;
    const samples = new Float32Array(window.level.frequencyBinCount);
    window.level.getFloatFrequencyData(samples);
    const peak = Math.max(...samples);
    const hz = samples.indexOf(peak) * window.output.sampleRate / window.level.fftSize;
    return peak > -65 && Math.abs(hz - 700) < 40;
  }), { timeout: 5500 }).toBe(true);
  await guest.evaluate(() => window.output.suspend());
  await expect.poll(() => guest.evaluate(() => window.output.state)).toBe("running");
  await guest.evaluate(() => window.output.close());
  await expect(audio).toHaveJSProperty("muted", false);
  await expect(audio).toHaveJSProperty("paused", false);
  await expect.poll(() => guest.evaluate(() => window.output.state)).toBe("closed");
  await audio.evaluate(element => element.dispatchEvent(new Event("error")));
  await expect(audio).toHaveJSProperty("muted", true);
  await guest.getByRole("button", { name: "离开" }).tap();
  await expect.poll(() => guest.evaluate(() => window.output.state)).toBe("closed");
  await expect(audio).toHaveJSProperty("srcObject", null);
  await host.close();
  await guest.close();
});

test("a stalled native player switches automatically and late completion cannot unmute it", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.muted) return play.call(this);
      return new Promise(resolve => { window.finishPlayback = resolve; });
    };
    window.AudioContext = class extends AudioContext {
      constructor(...args) { super(...args); window.output = this; }
    };
  });
  await expect.poll(() => guest.evaluate(() => window.output?.state), { timeout: 4500 }).toBe("running");
  await guest.evaluate(() => window.finishPlayback());
  await expect(guest.locator("audio")).toHaveJSProperty("muted", true);
  await expect(guest.getByText("轻点播放")).toHaveCount(0);
  await guest.getByRole("button", { name: "离开" }).tap();
  await expect.poll(() => guest.evaluate(() => window.output.state)).toBe("closed");
  await host.close();
  await guest.close();
});

test("device changes resume playback and only a frozen clock with incoming packets switches output", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    window.AudioContext = class extends AudioContext {
      constructor(...args) { super(...args); window.output = this; }
    };
  });
  const audio = guest.locator("audio");
  await expect(audio).toHaveJSProperty("paused", false);
  await audio.evaluate(element => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    element.pause();
  });
  await guest.waitForTimeout(200);
  await expect(audio).toHaveJSProperty("paused", true);
  await guest.evaluate(() => {
    delete document.hidden;
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  });
  await expect(audio).toHaveJSProperty("paused", false);
  await host.getByRole("button", { name: "静音", exact: true }).click();
  await expect(guest.locator(".mute-mark")).toBeVisible();
  await audio.evaluate(element => {
    Object.defineProperty(element, "currentTime", { value: 1 });
    element.dispatchEvent(new Event("waiting"));
  });
  await guest.waitForTimeout(6300);
  expect(await guest.evaluate(() => !!window.output)).toBe(false);
  await host.getByRole("button", { name: "取消静音", exact: true }).click();
  await expect.poll(() => guest.evaluate(() => window.output?.state), { timeout: 8500 }).toBe("running");
  await expect(audio).toHaveJSProperty("muted", true);
  await guest.close();
  await host.close();
});

test("a late player failure after leaving cannot activate another output", async ({ browser }) => {
  const { host, guest } = await pair(browser, () => {
    window.AudioContext = class extends AudioContext {
      constructor(...args) { super(...args); window.output = this; }
    };
    HTMLMediaElement.prototype.play = () => new Promise((resolve, reject) => { window.rejectPlay = reject; });
  });
  await guest.waitForFunction(() => !!window.rejectPlay);
  await guest.getByRole("button", { name: "离开" }).tap();
  await expect(guest.locator(".dial")).toBeVisible();
  await guest.evaluate(() => window.rejectPlay(new DOMException("cancelled", "AbortError")));
  await expect(guest.locator("audio")).toHaveJSProperty("srcObject", null);
  await expect(guest.getByText("轻点播放")).toHaveCount(0);
  expect(await guest.evaluate(() => !!window.output)).toBe(false);
  await guest.close();
  await host.close();
});

test("WeChat without encrypted audio APIs stops before microphone access", async ({ browser }) => {
  const page = await browser.newPage(mobile);
  await page.addInitScript(() => {
    delete window.RTCRtpScriptTransform;
    delete RTCRtpSender.prototype.createEncodedStreams;
    navigator.mediaDevices.getUserMedia = () => { window.captured = true; };
  });
  await page.goto("/");
  await expect(page.locator(".toast")).toContainText("浏览器打开", { timeout: 2000 });
  await expect(page.locator(".call")).toBeDisabled();
  expect(await page.evaluate(() => !!window.captured)).toBe(false);
  await page.close();
});
