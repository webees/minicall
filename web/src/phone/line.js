import { ref } from "vue";
import { me } from "./book.js";
import { sign } from "./device.js";

export const signalingUrl = location.origin.replace(/^http/, "ws") + "/ws";

export function usePhoneLine({ phase, showNotice, onPause, onClose, onMessage }) {
  const line = ref("connecting");
  let phone, retry, unlock, pending;
  let locksAvailable = !!navigator.locks;
  let retryCount = 0;
  let suspended = false;

  function disconnect() {
    clearTimeout(retry);
    phone?.close();
    phone = null;
    line.value = "offline";
  }

  function pause() {
    suspended = true;
    onPause();
    disconnect();
    unlock?.();
    unlock = null;
  }

  async function resume() {
    suspended = false;
    if (!me.value || unlock || pending) return;
    if (!locksAvailable) return offline();
    line.value = "connecting";
    const wait = setTimeout(() => { if (!unlock && !suspended) line.value = "secondary"; }, 300);
    pending = true;
    try {
      await navigator.locks.request("mimiim-phone", async () => {
        if (suspended) return;
        await new Promise(resolve => { unlock = resolve; connect(); });
      });
    } catch {
      locksAvailable = false;
      return offline();
    } finally {
      clearTimeout(wait);
      pending = false;
    }
    if (!suspended) resume();
  }

  function offline() {
    line.value = "offline";
    if (!suspended) showNotice("浏览器不支持多标签协调，仅支持匿名邀请");
  }

  function connect() {
    if (suspended || !unlock || phone || phase.value !== "idle") return;
    clearTimeout(retry);
    line.value = "connecting";
    const socket = phone = new WebSocket(signalingUrl);
    const watchdog = setTimeout(() => socket.close(), 10000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "hello" }));
    socket.onclose = event => {
      clearTimeout(watchdog);
      if (phone !== socket) return;
      phone = null;
      line.value = "offline";
      if (onClose(event.code)) return;
      retry = setTimeout(connect, Math.min(30000, 800 * 2 ** retryCount++));
    };
    socket.onmessage = event => {
      if (socket !== phone) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return socket.close(); }
      if (!msg || typeof msg.type !== "string") return socket.close();
      if (msg.type === "online") {
        clearTimeout(watchdog);
        line.value = "online";
        retryCount = 0;
        return;
      }
      if (msg.type === "challenge") {
        if (!/^[a-f0-9]{64}$/.test(msg.nonce)) return socket.close();
        const device = me.value;
        sign(device, "mimiim-login-v1:" + msg.nonce, true).then(signature => {
          if (socket === phone && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "login", key: device.key, signature }));
          }
        }).catch(() => socket.close());
        return;
      }
      if (msg.type === "unavailable" && msg.reason === "duplicate") return socket.close();
      onMessage(msg, socket);
    };
  }

  return { line, get socket() { return phone; }, get locksAvailable() { return locksAvailable; }, connect, disconnect, pause, resume };
}
