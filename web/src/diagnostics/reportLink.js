import { onBeforeUnmount, ref, watch } from "vue";
import { bytesToBase64, createEcdhKeyPair, hmacBase64 } from "../rtc/e2ee.js";

const encode = value => new TextEncoder().encode(value);
const rawPublic = async pair => new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const fromBase64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
const url = location.origin.replace(/^http/, "ws") + "/ws";

async function reportKey(pair, remote) {
  const publicKey = await crypto.subtle.importKey("raw", remote, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, pair.privateKey, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  new Uint8Array(bits).fill(0);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encode("mimiim-report-v1") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function seal(report, receiver) {
  const data = encode(JSON.stringify(JSON.parse(report)));
  if (data.length > 32768 - 93) throw new RangeError();
  const pair = await createEcdhKeyPair();
  const key = await reportKey(pair, fromBase64(receiver));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
  return new Blob([await rawPublic(pair), iv, encrypted]);
}

async function unseal(pair, buffer) {
  const key = await reportKey(pair, buffer.slice(0, 65));
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buffer.slice(65, 77) }, key, buffer.slice(77));
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (data?.version !== "call-audio/5" || !data.device || !(data.test || data.lastCall)) throw Error();
  return data;
}

export function receiveReports(password, onReport, onState) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  let pair, key, active = false, closed = false;
  const timer = setTimeout(() => end("连接超时"), 15000);
  function end(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    socket.close();
    password = pair = null;
    if (reason) onState(reason);
  }
  socket.onclose = () => end("接收已断开，请重新登录");
  socket.onopen = async () => {
    try {
      pair = await createEcdhKeyPair();
      key = bytesToBase64(await rawPublic(pair));
      if (!closed) socket.send(JSON.stringify({ type: "diagnostic_login", key }));
    } catch { end("浏览器无法建立加密连接"); }
  };
  socket.onmessage = async ({ data }) => {
    if (closed) return;
    if (active) {
      if (data === "ping") return socket.send("pong");
      try {
        const report = await unseal(pair, data);
        if (closed) return;
        onReport(report);
        socket.send("received");
      } catch { if (!closed) socket.send("invalid"); }
      return;
    }
    if (data === "ready") {
      clearTimeout(timer);
      active = true;
      return onState("ready");
    }
    if (!/^challenge:[a-f0-9]{32}:[a-f0-9]{64}$/.test(data)) {
      const errors = { denied: "诊断密码错误", limited: "尝试过于频繁，请稍后再试", busy: "已有接收页面在线" };
      return end(errors[data] || "无法连接接收服务");
    }
    try {
      const [, saltHex, nonce] = data.split(":");
      const salt = Uint8Array.from(saltHex.match(/../g), part => parseInt(part, 16));
      const material = await crypto.subtle.importKey("raw", encode(password), "PBKDF2", false, ["deriveBits"]);
      password = null;
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 }, material, 256);
      const proof = await hmacBase64(bits, "diagnostic-v1|" + nonce + "|" + key);
      new Uint8Array(bits).fill(0);
      if (!closed) socket.send(proof);
    } catch { end("无法验证密码"); }
  };
  return () => end();
}

export function useReportLink(enabled, report, message) {
  const online = ref(false), sending = ref(false), delivered = ref(false);
  let socket, receiver, retry, deadline, sent;
  function close() {
    clearTimeout(retry);
    clearTimeout(deadline);
    if (sending.value) message.value = "未确认送达";
    sending.value = online.value = false;
    receiver = null;
    socket?.close();
    socket = null;
  }
  function connect() {
    close();
    if (!enabled.value || delivered.value || document.hidden || !window.crypto?.subtle || !window.WebSocket) return;
    const current = socket = new WebSocket(url);
    current.onopen = () => current.send(JSON.stringify({ type: "diagnostic_watch" }));
    current.onmessage = ({ data }) => {
      if (socket !== current) return;
      if (data === "received" && sending.value) {
        delivered.value = sent === report.value;
        sending.value = false;
        message.value = delivered.value ? "已送达" : "已送达修改前的报告";
        close();
        if (!delivered.value) connect();
      } else if (data === "limited" || data === "unconfirmed") {
        sending.value = false;
        message.value = data === "limited" ? "发送频繁，请稍后再试" : "未确认送达";
      } else {
        receiver = typeof data === "string" && data.length === 88 ? data : null;
        online.value = !!receiver;
      }
    };
    current.onclose = () => {
      if (socket !== current) return;
      close();
      if (enabled.value && !delivered.value) retry = setTimeout(connect, 5000);
    };
  }
  async function send() {
    if (!online.value || !receiver || sending.value || delivered.value) return;
    const current = socket, key = receiver;
    sent = report.value;
    message.value = "";
    sending.value = true;
    deadline = setTimeout(connect, 16000);
    try {
      const payload = await seal(sent, key);
      if (current !== socket) return;
      if (key !== receiver) return connect();
      current.send(payload);
    } catch (error) {
      if (current !== socket) return;
      clearTimeout(deadline);
      sending.value = false;
      message.value = error instanceof RangeError ? "报告过大，请复制报告" : "发送失败，请重试";
    }
  }
  watch(enabled, () => { delivered.value = false; connect(); }, { immediate: true });
  watch(report, () => { if (delivered.value) { delivered.value = false; connect(); } });
  function visibility() { if (!sending.value) connect(); }
  function restore(event) { if (event.persisted) connect(); }
  window.addEventListener("pageshow", restore);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", close);
  onBeforeUnmount(() => {
    close();
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", close);
    window.removeEventListener("pageshow", restore);
  });
  return { online, sending, delivered, send };
}
