import { signalingUrl } from "../phone/line.js";

export function openInvitation(request, receive, fail) {
  const socket = new WebSocket(signalingUrl);
  const timer = setTimeout(() => fail("连接超时，请重试"), 15000);
  socket.onopen = () => socket.send(JSON.stringify(request));
  socket.onmessage = event => {
    clearTimeout(timer);
    try {
      receive(JSON.parse(event.data));
    } catch {
      fail("连接处理失败");
    }
  };
  socket.onerror = () => fail("网络连接失败", "signal-error");
  socket.onclose = event => fail("连接已断开", "signal-closed", event.code);
  function close() {
    clearTimeout(timer);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }
  return { socket, close };
}

export function sendMessage(socket, message, call) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (call && (message.type === "signal" || message.type === "mute")) {
    message = { ...message, type: message.type === "signal" ? "forward" : "mic", call };
  }
  socket.send(JSON.stringify(message));
}
