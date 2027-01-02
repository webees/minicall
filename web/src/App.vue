<script setup>
import { t } from "./shared/i18n.js";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { bindContact, knownFingerprint, me, initBook, nameOf, record } from "./phone/book.js";
import { duration, group, identify, sign, verify } from "./phone/device.js";
import { usePlayback } from "./rtc/playback.js";
import { openMicrophone, reserveMicrophone } from "./rtc/microphone.js";
import CallPresence from "./phone/CallPresence.vue";
import CallIcons from "./shared/CallIcons.vue";
import { debugStats, finishDiagnostics, timeline, traceCall } from "./diagnostics/callStats.js";
import { usePhoneLine } from "./phone/line.js";
import { createCallSession } from "./call/session.js";
import { openInvitation, sendMessage } from "./call/signaling.js";
import PhoneHome from "./phone/PhoneHome.vue";
import Avatar from "./shared/Avatar.vue";
import {
  buildTranscript,
  canUseE2ee,
  constantTimeEqual,
  createEcdhKeyPair,
  deriveSessionMaterial,
  exportPublicJwk,
  fingerprintFromSdp,
  generateNonce,
  generateSecret,
  hmacBase64,
  installTransform,
  addOpusTrack,
  usesEncodedStreams,
  packInvite,
  passwordVerifier,
  publicJwkString,
  sanitizePublicJwk,
  sanitizeNonce,
  unpackInvite
} from "./rtc/e2ee.js";

const props = defineProps({ testing: Boolean, invitation: Object });
const emit = defineEmits(["finished"]);
const supported = ref(true);
let finalStats;
const phase = ref("idle");
const room = ref("");
const secret = ref("");
const inviteLink = ref("");
const online = ref(0);
const muted = ref(false);
const peerMuted = ref(false);
const secure = ref(false);
const status = ref("");
const reconnecting = ref(false);
const busy = computed(() => reconnecting.value || ["creating", "joining", "connecting"].includes(phase.value));
const notice = ref("");
const role = ref(null);
const isHost = computed(() => role.value === "host");
const wechat = /MicroMessenger/i.test(navigator.userAgent);
const browserHint = t("请点右上角 ···，选择在浏览器打开");
const copyLabel = ref("复制链接");
const showCopy = computed(() => isHost.value && !secure.value && (phase.value === "creating" || !!inviteLink.value));
const remoteAudioEl = ref(null);
const playback = usePlayback(remoteAudioEl);
const { blocked: playbackBlocked, alternate } = playback;
let remoteStream = null;
const forceRelay = new URLSearchParams(location.search).has("relay");
const debugHooks = import.meta.env.VITE_ENABLE_TEST_HOOKS === "1";
const muteLabel = computed(() => (muted.value ? "取消静音" : "静音"));
const endLabel = computed(() => {
  if (phase.value === "incoming") return "拒绝";
  if (secure.value) return isHost.value || peer.value ? "结束" : "离开";
  return phase.value === "waiting" ? "结束" : "取消";
});

let invitation;
let pc = null;
let callTrace, handshake;
let localStream = null;
let localTrack = null;
let iceServers = [];
let ownKeyPair = null;
let ownJwk = null;
let peerJwk = null;
let ownNonce = null;
let peerNonce = null;
let keys = null;
let sendWorker = null;
let recvWorker = null;
const readyWorkers = new Set();
let pendingIce = [];
let pendingDescription = null;
let authTag = null;
let peerAuthTag = null;
let copyTimer = null;
let makingOffer = false;
let lastRestart = -Infinity;
let audioReady = false;
let decryptedFrames = 0;
let noticeTimer = null;
let current = createCallSession();
let localTurnReady = false;
let peerTurnReady = false;
let iceRestarts = 0;
let reconnectTimer = null;
let reconnectDeadline = null;

const peer = shallowRef(null);
const shared = shallowRef(null);
const person = computed(() => peer.value || shared.value);
const sharing = ref(false), requested = ref(false);
let proofSent = false, accepted = false;
const ringing = computed(() => ["incoming", "outgoing"].includes(phase.value));
const elapsed = ref(0);
let clock, entry, connectedAt, peerSignature, mediaLock;
const reasons = { offline: "对方离线", limited: "呼叫过于频繁", busy: "对方忙线", timeout: "无人接听", rejected: "已拒绝", cancelled: "已取消", disconnected: "连接已断开", ended: "已结束" };

function finish(result) {
  clearInterval(clock);
  if (entry && me.value) {
    const end = Date.now();
    const seconds = connectedAt ? Math.max(0, Math.floor((end - connectedAt) / 1000)) : 0;
    record({ ...entry, end, seconds, result: connectedAt ? "已接通" : result }).catch(() => showNotice("记录保存失败"));
  }
  connectedAt = entry = peerSignature = peer.value = shared.value = null;
  sharing.value = requested.value = proofSent = accepted = false;
}

const phone = usePhoneLine({
  phase,
  showNotice,
  onPause: () => phase.value === "idle" ? newSession() : startOver(undefined, "pagehide"),
  onClose(code) {
    if (!peer.value) {
      newSession();
      return false;
    }
    fail("连接已断开", "signal-closed", code);
    return true;
  },
  onMessage: handlePhoneMessage
});
const { line, connect, disconnect, pause, resume } = phone;
function newSession() {
  current.close();
  current = createCallSession();
  return current;
}

function handlePhoneMessage(msg, socket) {
  if (msg.type === "ended") {
    if (msg.call === current.pendingCall && !peer.value) {
      newSession();
      return;
    }
    if (!peer.value || (msg.call !== room.value && msg.call !== current.pendingCall)) return;
    const reason = msg.reason === "cancelled" && !isHost.value ? "未接来电" : reasons[msg.reason];
    startOver(reason, msg.reason === "disconnected" ? "peer-disconnected" : "peer-ended");
    if (msg.reason !== "ended") showNotice(reason);
    return;
  }
  if (msg.type === "ringing") {
    if (msg.incoming && phase.value !== "idle") return send({ type: "hangup", call: msg.call });
    current.pendingCall = msg.call;
  }
  const session = current;
  session.enqueue(async () => {
    if (socket !== phone.socket) return;
    if (msg.type === "unavailable" && phase.value === "outgoing") {
      startOver(reasons[msg.reason]);
      showNotice(reasons[msg.reason]);
    } else if (msg.type === "ringing") {
      const device = await identify(msg.key);
      if (session !== current || socket !== phone.socket || msg.call !== session.pendingCall) return;
      session.pendingCall = null;
      if (!msg.incoming && peer.value?.number !== device.number) throw Error("对方身份不匹配");
      if (msg.incoming) beginDirect(device, false);
      room.value = msg.call;
      checkIdentity(device);
      peer.value = device;
      entry.fingerprint = device.fingerprint;
    } else if (msg.type === "answered" && msg.call === room.value && ringing.value) {
      if (!isHost.value && !accepted) return fail("未接听，已拒绝连接");
      session.clearDeadlines();
      await handleServer({ ...msg, type: "guest_joined" }, session);
    } else if (peer.value && !ringing.value && ["signal", "mute", "ice_refresh"].includes(msg.type)) {
      await handleServer(msg, session);
    }
  }, error => {
    if (socket !== phone.socket) return;
    if (peer.value) fail(error.message || "身份认证失败");
    else socket.close();
  });
}

function beginDirect(person, outgoing = true) {
  if (phase.value !== "idle") return;
  if (outgoing && current.pendingCall) return showNotice("语音来电");
  if (line.value !== "online") return showNotice(line.value === "secondary" ? "请在主标签页拨打" : "电话尚未连接");
  if (person.number === me.value.number) return showNotice("不能拨打本机号码");
  clearNotice();
  if (outgoing) newSession();
  peer.value = person;
  entry = { number: person.number, fingerprint: person.fingerprint || "", outgoing, start: Date.now(), verified: false };
  role.value = outgoing ? "host" : "guest";
  phase.value = outgoing ? "outgoing" : "incoming";
  status.value = outgoing ? "正在呼叫…" : "语音来电";
  current.after(35000, () => fail("连接超时，请重试", "ring-timeout"));
  if (outgoing) send({ type: "dial", to: person.number });
}

function accept() {
  if (phase.value !== "incoming" || !room.value || accepted) return;
  accepted = true;
  send({ type: "accept", call: room.value });
  status.value = "正在接通…";
}

function checkIdentity(device) {
  const pinned = knownFingerprint(device.number);
  if (device.number === me.value.number || (pinned && pinned !== device.fingerprint) ||
      (entry.fingerprint && entry.fingerprint !== device.fingerprint)) {
    entry.fingerprint = "";
    throw Error("安全警告：对方身份指纹已更改，已阻止通话");
  }
}

function shareTranscript(sender, fingerprint) {
  return JSON.stringify(["mimiim-share-v1", authTranscript(sender), fingerprint]);
}

async function shareNumber() {
  if (peer.value || !me.value || !secure.value || proofSent) return;
  const session = current;
  try {
    if (!sharing.value) {
      sharing.value = true;
      const tag = await hmacBase64(keys.sendAuthKey, shareTranscript(role.value, "request"));
      if (!sessionAlive(session)) return;
      sendSignal({ kind: "share_request", tag });
    }
    if (!requested.value || proofSent) return;
    proofSent = true;
    const signature = await sign(me.value, shareTranscript(role.value, me.value.fingerprint));
    if (sessionAlive(session)) sendSignal({ kind: "share_proof", key: me.value.key, signature });
  } catch { if (sessionAlive(session)) fail("号码交换失败"); }
}

onMounted(() => {
  supported.value = canUseE2ee();
  installDebug();
  if (!supported.value) {
    if (props.testing) return emit("finished", "当前浏览器不支持加密通话");
    showNotice(wechat ? t("当前微信环境不支持加密通话，") + browserHint : "请使用支持端到端加密的新版浏览器", 0);
    return;
  }
  if (props.testing) {
    if (props.invitation) {
      room.value = props.invitation.room;
      secret.value = props.invitation.secret;
      joinFromLink();
    } else createRoom();
  } else {
    initBook().then(resume).catch(() => showNotice("本地存储不可用，仅支持匿名邀请"));
    readLink();
    window.addEventListener("hashchange", readLink);
  }
  document.addEventListener("visibilitychange", playback.resume);
  document.addEventListener("WeixinJSBridgeReady", playback.resume);
  navigator.mediaDevices?.addEventListener?.("devicechange", playback.resume);
  window.addEventListener("focus", playback.resume);
  window.addEventListener("pagehide", pause);
  if (!props.testing) window.addEventListener("pageshow", resume);
  window.addEventListener("online", connect);
});

onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", playback.resume);
  document.removeEventListener("WeixinJSBridgeReady", playback.resume);
  navigator.mediaDevices?.removeEventListener?.("devicechange", playback.resume);
  window.removeEventListener("focus", playback.resume);
  window.removeEventListener("pagehide", pause);
  window.removeEventListener("pageshow", resume);
  window.removeEventListener("online", connect);
  pause();
  window.removeEventListener("hashchange", readLink);
  clearNotice();
  closeSocket();
  resetCallState(false);
});

function readLink() {
  if (phase.value !== "idle" || !location.hash) return;
  const linked = unpackInvite(location.hash.slice(1));
  if (!linked) {
    setHash();
    showNotice("无效的邀请链接");
    return;
  }
  clearNotice();
  room.value = linked.room;
  secret.value = linked.secret;
  joinFromLink();
}

function setHash(token = "") {
  try {
    history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}${token ? `#${token}` : ""}`
    );
  } catch {
    // Fragment is never sent to the server.
  }
}

function openSocket(request, canRetry = request.type === "join" && !props.testing) {
  invitation = openInvitation(request, message => {
    const session = current;
    if (message.type === "guest_left" || message.type === "dissolved") {
      handleServer(message, session).catch(() => fail("连接处理失败"));
      return;
    }
    session.enqueue(() => handleServer(message, session), error => fail(error?.message || "连接处理失败"));
  }, (message, cause, code) => {
    const interrupted = cause === "signal-error" || [1006, 1012, 1013].includes(code);
    if (!canRetry || !interrupted || connectedAt) return fail(message, cause, code);
    closeSocket();
    current.enqueue(() => {
      resetCallState(true, cause, code);
      phase.value = "joining";
      status.value = "网络不稳定，正在重连";
      current.after(900, () => openSocket(request, false));
    }, () => fail(message, cause, code));
  });
}

function closeSocket() {
  invitation?.close();
  invitation = null;
}

function send(message) {
  sendMessage(invitation?.socket || phone.socket, message, peer.value && room.value);
}

function sendSignal(data) {
  send({ type: "signal", data });
}

function sessionAlive(session) {
  return session === current && (peer.value ? phone.socket : invitation?.socket)?.readyState === WebSocket.OPEN;
}

async function createRoom() {
  if (!supported.value || phase.value !== "idle") return;
  if (line.value === "secondary") return showNotice("请在主标签页发起通话");
  clearNotice();
  disconnect();
  const session = newSession();
  role.value = "host";
  phase.value = "creating";
  try {
    if (!(await acquireMicrophone(session))) return;
    status.value = "正在创建房间";
    secret.value = generateSecret();
    const h = await passwordVerifier(secret.value);
    if (session === current) openSocket({ type: "create", h });
  } catch (error) {
    if (session === current) fail(error?.message || "无法创建房间");
  }
}

async function joinFromLink() {
  disconnect();
  const session = newSession();
  if (props.testing) session.after(35000, () => fail("测试通话连接超时"));
  role.value = "guest";
  phase.value = "joining";
  status.value = "正在加入房间";
  try {
    const h = await passwordVerifier(secret.value);
    if (session === current) openSocket({ type: "join", room: room.value, h });
  } catch (error) {
    if (session === current) fail(error?.message || "无法加入房间");
  }
}

async function handleServer(message, session) {
  if (!sessionAlive(session)) {
    return;
  }
  switch (message.type) {
    case "created":
      acceptRoom(message);
      {
        const token = packInvite(room.value, secret.value);
        inviteLink.value = location.origin + (props.testing ? "/debug#call=" : "/#") + token;
        if (!props.testing) setHash(token);
      }
      online.value = 1;
      phase.value = "waiting";
      status.value = "等待对方加入";
      break;
    case "joined":
    case "guest_joined": {
      if (message.type === "joined") acceptRoom(message);
      if (!peer.value) entry = { number: "", fingerprint: "", outgoing: isHost.value, start: Date.now() };
      iceServers = message.ice_servers || [];
      clearNotice();
      online.value = 1;
      phase.value = "connecting";
      if (!props.testing) session.after(45000, () => fail("连接超时，请重试", "setup-timeout"));
      else if (isHost.value) session.after(35000, () => fail("测试通话连接超时"));
      handshake = timeline();
      if (localTrack) handshake.mark("micReady");
      const [ready] = await Promise.all([localTrack || acquireMicrophone(session), beginEcdh(session)]);
      if (!ready || !sessionAlive(session)) return;
      status.value = "正在协商端到端密钥";
      await maybeDeriveKeys(session);
      break;
    }
    case "guest_left":
      if (props.testing) return leaveOrEnd();
      showNotice(connectedAt ? "对方已离开" : "对方未接通，仍可使用原链接");
      finish("对方离开");
      online.value = 1;
      resetCallState(true, "peer-left");
      phase.value = "waiting";
      status.value = "等待对方加入";
      break;
    case "signal":
      await handleSignal(message.data, session);
      break;
    case "ice_refresh":
      iceServers = Array.isArray(message.ice_servers) ? message.ice_servers : [];
      await refreshIce(session);
      break;
    case "mute":
      peerMuted.value = message.muted === true;
      break;
    case "dissolved":
      if (!isHost.value && !connectedAt) {
        return fail(phase.value === "joining" ? "邀请已失效，请让对方重新邀请" : "对方已结束邀请，请让对方重新邀请", "room-closed");
      }
      startOver(undefined, "room-closed");
      break;
    case "room_full":
      fail(phase.value === "creating" ? "当前网络已有通话，请稍后重试" : "房间已满");
      break;
    case "banned":
      fail("该 IP 已被临时封禁 24 小时");
      break;
    case "rate_limited":
      fail("服务繁忙，请稍后再试");
      break;
    case "server_full":
      fail("当前房间数量已达上限，请稍后再试");
      break;
    case "error":
      fail(message.message || "服务端拒绝了请求");
      break;
  }
}

function acceptRoom(message) {
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(message.room)) {
    throw new Error("无效的房间号");
  }
  room.value = message.room;
}

async function acquireMicrophone(session) {
  const stopTimer = session.after(30000, () => fail("麦克风申请超时，请检查权限后重试"));
  try {
    const isCurrent = () => session === current;
    if (phone.locksAvailable && !mediaLock) {
      const release = await reserveMicrophone(isCurrent);
      if (!isCurrent()) {
        release?.();
        return false;
      }
      if (!release) throw new Error("其他标签页正在通话");
      mediaLock = release;
    }
    status.value = "正在申请麦克风";
    const capture = await openMicrophone(isCurrent, wechat);
    if (!capture) return false;
    const { stream, track } = capture;
    if (!isCurrent()) {
      stream.getTracks().forEach(item => item.stop());
      return false;
    }
    track.onended = () => {
      if (localTrack === track) fail("麦克风已断开，请重新连接", "mic-ended");
    };
    localStream = stream;
    localTrack = track;
    handshake?.mark("micReady");
    return true;
  } finally {
    stopTimer();
  }
}

function wipeKeyMaterial(material) {
  for (const key of Object.values(material || {})) {
    if (key instanceof Uint8Array && key.byteLength > 0) key.fill(0);
  }
}

async function beginEcdh(session) {
  if (!sessionAlive(session) || ownKeyPair) {
    return;
  }
  const keyPair = await createEcdhKeyPair();
  if (!sessionAlive(session)) {
    return;
  }
  ownKeyPair = keyPair;
  const publicJwk = await exportPublicJwk(keyPair);
  if (!sessionAlive(session)) {
    return;
  }
  ownJwk = publicJwk;
  ownNonce = generateNonce();
  sendSignal({ kind: "e2ee_pub", jwk: ownJwk, nonce: ownNonce });
  handshake.mark("publicKeySent");
}

async function maybeDeriveKeys(session) {
  if (
    !sessionAlive(session) ||
    !localTrack ||
    !ownKeyPair ||
    !peerJwk ||
    !ownNonce ||
    !peerNonce ||
    keys
  ) {
    return;
  }
  handshake.mark("derivationStart");
  const derived = await deriveSessionMaterial({
    keyPair: ownKeyPair,
    peerJwk,
    room: room.value,
    secret: peer.value ? null : secret.value,
    role: role.value
  });
  if (!sessionAlive(session)) {
    wipeKeyMaterial(derived);
    return;
  }
  keys = derived;
  handshake.mark("keysReady");
  setupPeerConnection();
  if (isHost.value) await createOffer(session);
  if (pendingDescription && sessionAlive(session)) {
    const description = pendingDescription;
    pendingDescription = null;
    await applyDescription(description, session);
  }
}

function setupPeerConnection() {
  if (!localStream || !localTrack) {
    throw new Error("本地音频尚未准备好");
  }
  const legacy = usesEncodedStreams();
  pc = new RTCPeerConnection({
    ...(legacy && { encodedInsertableStreams: true }),
    iceServers,
    iceTransportPolicy: forceRelay ? "relay" : "all"
  });
  const session = current;
  callTrace = traceCall(handshake, pc, remoteAudioEl.value, receiving => {
    playback.checkProgress(receiving && !peerMuted.value && pc?.connectionState === "connected");
  });
  pc.onicecandidate = (event) => {
    if (sessionAlive(session) && event.candidate?.candidate) {
      sendSignal({ kind: "ice", candidate: event.candidate.toJSON() });
    }
  };
  pc.onconnectionstatechange = updateConnection;
  sendWorker = startWorker(keys.outKey, "encrypt", isHost.value ? 1 : 2);
  recvWorker = startWorker(keys.inKey, "decrypt", isHost.value ? 2 : 1);
  let expectedReceiver;
  try {
    expectedReceiver = addOpusTrack(pc, localStream, (target, mode) => {
      installTransform(target, mode === "encrypt" ? sendWorker : recvWorker, legacy);
      callTrace.mark(mode + "Attached");
    });
  } catch {
    throw new Error(wechat ? browserHint : "无法启用加密音频");
  }
  pc.ontrack = ({ track, receiver }) => {
    if (session !== current) return;
    callTrace?.mark("remoteTrack");
    if (track.kind !== "audio" || receiver !== expectedReceiver) return fail("音频轨道不匹配", "track-mismatch");
    if (remoteStream) {
      if (remoteStream.getAudioTracks()[0] !== track) return fail("音频轨道不匹配", "track-mismatch");
      callTrace.mark("repeatTrack");
      return;
    }
    remoteStream = new MediaStream([track]);
    track.onunmute = playback.resume;
    updateConnection();
  };
}

function startWorker(key, mode, direction) {
  callTrace?.mark(mode + "Create");
  const worker = new Worker(new URL("./rtc/e2ee-worker.js", import.meta.url));
  const session = current;
  worker.onerror = () => {
    if (session === current) fail("加密音频处理失败", "worker-error");
  };
  worker.onmessage = ({ data }) => {
    if (session !== current) return;
    callTrace?.worker(mode, data);
    if (data.type === "failed") return fail("加密音频处理失败", mode + "-failed");
    if (data.type === "workerReady") {
      readyWorkers.add(mode);
      if (secure.value && readyWorkers.size === 2) {
        syncMicrophone();
        updateConnection();
      }
    }
    if (mode === "decrypt" && data.type === "audio_ready") {
      callTrace?.mark("firstDecrypted");
      audioReady = true;
      updateConnection();
    }
    if (debugHooks && data.type === "decrypted") decryptedFrames = data.count;
  };
  worker.postMessage({ type: "key", key, mode, direction }, [key.buffer]);
  return worker;
}

function assertSameRemoteFingerprint(sdp) {
  if (
    pc?.remoteDescription &&
    fingerprintFromSdp(pc.remoteDescription.sdp) !==
      fingerprintFromSdp(sdp.sdp)
  ) {
    throw new Error("对方指纹发生变更");
  }
}

async function createOffer(session, restart = null) {
  if (!sessionAlive(session) || !isHost.value || makingOffer || pc?.signalingState !== "stable") return;
  if (restart) {
    const now = performance.now();
    if (restart !== "refresh" && now - lastRestart < 3000) return;
    lastRestart = now;
  }
  makingOffer = true;
  try {
    const offer = await pc.createOffer({ iceRestart: Boolean(restart) });
    if (!sessionAlive(session)) return;
    await pc.setLocalDescription(offer);
    if (!sessionAlive(session)) return;
    sendSignal({ kind: "offer", sdp: pc.localDescription });
    callTrace.mark("offerSent");
    if (restart) iceRestarts++;
  } finally {
    if (session === current) makingOffer = false;
  }
}

async function applyDescription(description, session) {
  const offer = description.type === "offer";
  if (pc.signalingState !== (offer ? "stable" : "have-local-offer")) {
    throw new Error("通话协商状态异常");
  }
  if (pc.remoteDescription && !secure.value) throw new Error("认证完成前禁止重新协商");
  assertSameRemoteFingerprint(description);
  await pc.setRemoteDescription(description);
  if (!sessionAlive(session)) return;
  callTrace.mark("remoteDescription");
  for (const candidate of pendingIce.splice(0)) {
    await addIce(candidate, session);
    if (!sessionAlive(session)) return;
  }
  if (offer) {
    const answer = await pc.createAnswer();
    if (!sessionAlive(session)) return;
    await pc.setLocalDescription(answer);
    if (!sessionAlive(session)) return;
    sendSignal({ kind: "answer", sdp: pc.localDescription });
  }
  await sendAuthTag(session);
  if (sessionAlive(session)) await maybeRestartIce(session);
}

async function refreshIce(session) {
  if (!sessionAlive(session) || !pc || !keys || !secure.value) {
    return;
  }
  pc.setConfiguration({ ...pc.getConfiguration(), iceServers });
  if (!isHost.value) {
    sendSignal({ kind: "turn_ready" });
    return;
  }
  localTurnReady = true;
  await maybeRestartIce(session);
}

function clearReconnectTimers() {
  reconnecting.value = false;
  clearTimeout(reconnectTimer);
  clearTimeout(reconnectDeadline);
  reconnectTimer = reconnectDeadline = null;
}

function updateConnection() {
  if (!pc) return;
  if (!secure.value) {
    if (pc.connectionState === "failed") fail("媒体连接失败");
    return;
  }
  if (pc.connectionState === "connected") {
    clearReconnectTimers();
    if (readyWorkers.size !== 2 || !audioReady || !remoteStream) {
      status.value = "正在连接音频";
      return;
    }
    callTrace.mark("live");
    online.value = 2;
    if (!connectedAt) {
      current.clearDeadlines();
      connectedAt = Date.now();
      if (props.testing) current.after(20000, leaveOrEnd);
      clock = setInterval(() => { elapsed.value = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000)); }, 1000);
    }
    phase.value = "live";
    playback.start(remoteStream);
    status.value = "端到端加密已建立";
    return;
  }
  if (!["disconnected", "failed"].includes(pc.connectionState)) return;
  reconnecting.value = true;
  status.value = "网络不稳定，正在重连";
  if (reconnectDeadline) return;
  const session = current;
  reconnectTimer = setTimeout(() => {
    if (!sessionAlive(session) || pc?.connectionState === "connected") return;
    if (!isHost.value) return sendSignal({ kind: "restart_ice" });
    createOffer(session, "reconnect").catch(() => {
      if (sessionAlive(session)) fail("无法重新连接", "restart-failed");
    });
  }, 2500);
  reconnectDeadline = setTimeout(() => {
    if (sessionAlive(session) && pc?.connectionState !== "connected") fail("媒体连接失败", "reconnect-timeout");
  }, 18000);
}

async function maybeRestartIce(session) {
  if (!localTurnReady || !peerTurnReady || makingOffer || pc?.signalingState !== "stable") return;
  localTurnReady = peerTurnReady = false;
  await createOffer(session, "refresh");
}

async function handleSignal(data, session) {
  if (!sessionAlive(session) || !data || typeof data.kind !== "string") {
    return;
  }
  switch (data.kind) {
    case "share_request":
      if (!peer.value && secure.value && me.value && !requested.value) {
        const sender = isHost.value ? "guest" : "host";
        const expected = await hmacBase64(keys.verifyAuthKey, shareTranscript(sender, "request"));
        if (!sessionAlive(session) || typeof data.tag !== "string" || !constantTimeEqual(data.tag, expected)) return;
        requested.value = true;
        if (sharing.value) await shareNumber();
      }
      break;
    case "share_proof": {
      if (!proofSent || peer.value || shared.value || !secure.value) break;
      const device = await identify(data.key);
      if (!sessionAlive(session)) return;
      const text = shareTranscript(isHost.value ? "guest" : "host", device.fingerprint);
      if (!await verify(device, text, data.signature)) throw Error("号码签名无效");
      if (!sessionAlive(session)) return;
      checkIdentity(device);
      await bindContact(device);
      if (!sessionAlive(session)) return;
      shared.value = device;
      Object.assign(entry, { number: device.number, fingerprint: device.fingerprint, verified: true });
      break;
    }
    case "e2ee_pub":
      {
        const jwk = sanitizePublicJwk(data.jwk);
        const nonce = sanitizeNonce(data.nonce);
        if (peerJwk) {
          if (
            publicJwkString(peerJwk) !== publicJwkString(jwk) ||
            peerNonce !== nonce
          ) {
            throw new Error("对方公钥发生变更");
          }
          return;
        }
        peerJwk = jwk;
        peerNonce = nonce;
      }
      await maybeDeriveKeys(session);
      break;
    case "offer":
    case "answer": {
      const expected = isHost.value ? "answer" : "offer";
      if (data.kind !== expected || data.sdp?.type !== expected ||
          typeof data.sdp.sdp !== "string" || data.sdp.sdp.length > 30_000 || pendingDescription) {
        throw new Error("无效的通话协商信息");
      }
      if (!pc) pendingDescription = data.sdp;
      else await applyDescription(data.sdp, session);
      break;
    }
    case "ice":
      await addIce(data.candidate, session);
      break;
    case "e2ee_auth":
      if (peerAuthTag) return;
      if (
        typeof data.tag !== "string" ||
        !/^[A-Za-z0-9+/]{43}=$/.test(data.tag)
      ) {
        throw new Error("无效的认证标签");
      }
      peerSignature = data.signature;
      peerAuthTag = data.tag;
      await maybeVerifyAuth(session);
      break;
    case "restart_ice":
      if (isHost.value && secure.value) await createOffer(session, "reconnect");
      break;
    case "turn_ready":
      if (isHost.value && secure.value) {
        peerTurnReady = true;
        await maybeRestartIce(session);
      }
      break;
  }
}

async function addIce(candidate, session) {
  if (!sessionAlive(session) || !candidate) {
    return;
  }
  if (
    typeof candidate.candidate !== "string" ||
    candidate.candidate.length === 0 ||
    candidate.candidate.length > 2048
  ) {
    throw new Error("无效的网络候选");
  }
  if (!pc || !pc.remoteDescription) {
    if (pendingIce.length >= 64) {
      throw new Error("网络候选过多");
    }
    pendingIce.push(candidate);
    return;
  }
  try {
    await pc.addIceCandidate(candidate);
  } catch {
    // A candidate from an obsolete negotiation is harmless.
  }
}

function authTranscript(sender) {
  const localFingerprint = fingerprintFromSdp(pc.localDescription.sdp);
  const remoteFingerprint = fingerprintFromSdp(pc.remoteDescription.sdp);
  const host = isHost.value;
  const transcript = buildTranscript({
    room: room.value,
    sender,
    hostJwk: host ? ownJwk : peerJwk,
    guestJwk: host ? peerJwk : ownJwk,
    hostNonce: host ? ownNonce : peerNonce,
    guestNonce: host ? peerNonce : ownNonce,
    hostFingerprint: host ? localFingerprint : remoteFingerprint,
    guestFingerprint: host ? remoteFingerprint : localFingerprint
  });
  if (!peer.value) return transcript;
  const ids = [me.value.fingerprint, peer.value.fingerprint];
  return JSON.stringify(["mimiim-direct-v1", transcript, ...(host ? ids : ids.reverse())]);
}

async function sendAuthTag(session) {
  if (
    !sessionAlive(session) ||
    !pc?.localDescription ||
    !pc?.remoteDescription ||
    !keys ||
    authTag
  ) {
    return;
  }
  const text = authTranscript(role.value);
  const [signature, tag] = await Promise.all([
    peer.value ? sign(me.value, text) : undefined,
    hmacBase64(keys.sendAuthKey, text)
  ]);
  if (!sessionAlive(session)) {
    return;
  }
  authTag = tag;
  sendSignal({ kind: "e2ee_auth", tag: authTag, signature });
  callTrace.mark("authSent");
  await maybeVerifyAuth(session);
}

async function maybeVerifyAuth(session) {
  if (
    !sessionAlive(session) ||
    !authTag ||
    !peerAuthTag ||
    !pc?.localDescription ||
    !pc?.remoteDescription
  ) {
    return;
  }
  const peerRole = isHost.value ? "guest" : "host";
  const text = authTranscript(peerRole);
  if (peer.value && (!peerSignature || !await verify(peer.value, text, peerSignature))) {
    if (sessionAlive(session)) fail("对方身份认证失败，已断开");
    return;
  }
  if (!sessionAlive(session)) return;
  const expected = await hmacBase64(keys.verifyAuthKey, text);
  if (!sessionAlive(session)) {
    return;
  }
  if (!constantTimeEqual(expected, peerAuthTag)) {
    fail("端到端加密认证失败，已断开");
    return;
  }
  if (peer.value) {
    checkIdentity(peer.value);
    await bindContact(peer.value);
    if (!sessionAlive(session)) return;
    entry.verified = true;
  }
  secure.value = true;
  callTrace?.mark("authenticated");
  status.value = "正在连接音频";
  if (!props.testing) session.clearDeadlines();
  session.after(25000, () => {
    const cause = readyWorkers.size !== 2 ? "worker-timeout" : !audioReady ? "first-frame-timeout" : "audio-timeout";
    fail(wechat ? t("音频连接超时，") + browserHint : "音频连接超时，请重试", cause);
  });
  updateConnection();
  syncMicrophone();
}

function syncMicrophone() {
  if (readyWorkers.size !== 2) return;
  localTrack.enabled = !muted.value;
  send({ type: "mute", muted: muted.value });
}

function toggleMute() {
  if (!secure.value || !localTrack) return;
  muted.value = !muted.value;
  syncMicrophone();
}

function leaveOrEnd() {
  if (!peer.value && isHost.value) send({ type: "end" });
  startOver(phase.value === "incoming" ? "已拒绝" : "已取消", "local-end");
}

async function copyLink() {
  const session = current;
  try {
    await navigator.clipboard.writeText(inviteLink.value);
    if (session !== current || phase.value !== "waiting") return;
    clearTimeout(copyTimer);
    copyLabel.value = "已复制";
    copyTimer = setTimeout(() => (copyLabel.value = "复制链接"), 1600);
  } catch {
    if (session === current) showNotice(props.testing ? "请长按下方链接复制" : "复制失败，请复制地址栏链接");
  }
}

function fail(message, cause = "error", closeCode) {
  startOver(props.testing ? message : undefined, cause, closeCode);
  if (props.testing) return;
  showNotice(message);
}

function showNotice(message, duration = 3600) {
  clearTimeout(noticeTimer);
  notice.value = message;
  if (message && duration) {
    noticeTimer = setTimeout(clearNotice, duration);
  }
}

function clearNotice() {
  showNotice("");
}

function resetCallState(keepAudio, cause, closeCode) {
  newSession();
  clearReconnectTimers();
  handshake?.mark("ended");
  const trace = callTrace?.stop();
  callTrace = handshake = null;
  if (pc && localTrack && (!props.testing || props.invitation)) {
    finalStats = finishDiagnostics(pc, localTrack, {
      ...trace,
      endPhase: phase.value, endCause: cause, closeCode,
      ...playback.history(),
      forceRelay, elapsedSeconds: elapsed.value, remoteMuted: remoteStream?.getAudioTracks()[0]?.muted,
      elementMuted: remoteAudioEl.value?.muted, elementVolume: remoteAudioEl.value?.volume,
      mediaError: remoteAudioEl.value?.error?.code,
      authenticated: secure.value, decrypted: audioReady, restarts: iceRestarts,
      api: usesEncodedStreams() ? "streams" : "script-transform",
      muted: muted.value, peerMuted: peerMuted.value, blocked: playbackBlocked.value,
      alternate: alternate.value, paused: remoteAudioEl.value?.paused, readyState: remoteAudioEl.value?.readyState
    });
  }
  elapsed.value = 0;
  playback.stop();
  for (const track of remoteStream?.getTracks() || []) track.onunmute = null;
  remoteStream = null;
  if (pc) {
    pc.onicecandidate = pc.ontrack = pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }
  for (const worker of [sendWorker, recvWorker]) worker?.terminate();
  sendWorker = recvWorker = null;
  readyWorkers.clear();
  if (localTrack) localTrack.enabled = false;
  if (!keepAudio) {
    mediaLock?.();
    mediaLock = null;
    localStream?.getTracks().forEach((track) => track.stop());
    localStream = localTrack = null;
    muted.value = false;
  }

  clearTimeout(copyTimer);
  copyLabel.value = "复制链接";
  audioReady = false;
  peerMuted.value = secure.value = false;
  ownKeyPair = ownJwk = peerJwk = ownNonce = peerNonce = null;
  wipeKeyMaterial(keys);
  keys = authTag = peerAuthTag = pendingDescription = null;
  pendingIce = [];
  iceServers = [];
  makingOffer = localTurnReady = peerTurnReady = false;
  lastRestart = -Infinity;
  iceRestarts = decryptedFrames = 0;
}

function installDebug() {
  if (!debugHooks || !new URLSearchParams(location.search).has("debug")) {
    return;
  }
  window.__mimiimDebug = {
    getState: () => ({
      phase: phase.value,
      secure: secure.value,
      online: online.value,
      pc: pc?.connectionState || null,
      ice: pc?.iceConnectionState || null,
      decryptedFrames,
      iceRestarts
    }),
    refreshTurn: () =>
      handleServer({ type: "ice_refresh", ice_servers: iceServers }, current),
    stats: () => pc ? debugStats(pc) : null
  };
}

function startOver(result = "未接通", cause, closeCode) {
  if (phase.value === "idle") return;
  const wasLive = !!connectedAt;
  if (props.testing && wasLive) elapsed.value = Math.round((Date.now() - connectedAt) / 1000);
  if (peer.value && room.value) send({ type: "hangup", call: room.value });
  if (peer.value && (!room.value || (phase.value === "connecting" && !localTrack))) disconnect();
  finish(result);
  setHash();
  closeSocket();
  resetCallState(false, cause, closeCode);
  clearNotice();
  room.value = secret.value = inviteLink.value = status.value = "";
  online.value = 0;
  phase.value = "idle";
  role.value = null;
  if (props.testing) {
    const complete = () => emit("finished", wasLive ? "" : result);
    if (finalStats) Promise.race([finalStats, new Promise(resolve => setTimeout(resolve, 1500))]).then(complete);
    else complete();
    return;
  }
  connect();
}
</script>

<template>
  <main :class="testing ? 'test-call' : 'app'">
    <CallIcons />

    <section v-if="testing" class="test-panel">
      <template v-if="phase === 'waiting'">
        <p>{{ t('把链接发给客户，保持本页打开。接通后会自动开麦。') }}</p>
        <button class="test-primary" @click="copyLink">{{ t(copyLabel === '已复制' ? copyLabel : '复制诊断链接') }}</button>
        <input v-if="notice" readonly :aria-label="t('诊断链接')" :value="inviteLink" @focus="$event.target.select()" />
      </template>
      <template v-else-if="phase === 'live'">
        <strong>{{ Math.max(0, 20 - elapsed) }} {{ t('秒') }}</strong>
        <p>{{ t('请和对方正常交谈，结束后自动挂断') }}</p>
      </template>
      <p v-else role="status">{{ t(status || '正在整理报告') }}</p>
      <button v-if="phase !== 'idle'" @click="leaveOrEnd">{{ t(phase === 'live' ? '提前挂断' : '取消通话') }}</button>
    </section>
    <PhoneHome v-else v-show="phase === 'idle'" :idle="phase === 'idle'" :line="line" :supported="supported" @invite="createRoom" @dial="beginDirect" @notice="showNotice" />
    <section v-if="!testing && phase !== 'idle'" class="screen call-screen">
      <div class="profile">
        <Avatar :seed="person?.fingerprint || person?.number || ''" />
        <strong>{{ person ? nameOf(person) || group(person.number) : t('匿名通话') }}</strong>
        <small>{{ person && nameOf(person) ? group(person.number) : '' }}</small>
        <span>{{ ringing ? t(status) : phase === 'live' ? duration(elapsed) : '' }}</span>
        <div class="call-options">
          <button v-if="!person && phase === 'live' && me" class="share" :disabled="sharing" @click="shareNumber">
            {{ t(sharing ? '等待对方同意' : requested ? '同意交换号码' : '交换号码') }}
          </button>
        </div>
      </div>
      <CallPresence v-show="!ringing" :online="online" :muted="muted" :peer-muted="peerMuted" :is-host="isHost" />
      <div class="controls" :class="{ pending: !ringing && !showCopy && !secure, incoming: phase === 'incoming' }">
        <button v-if="showCopy" class="control primary" :disabled="phase !== 'waiting'" @click="copyLink">
          <span class="icon">
            <svg viewBox="0 0 24 24"><use href="#i-link"></use></svg>
          </span>
          <span>{{ t(phase === 'waiting' ? copyLabel : '复制链接') }}</span>
        </button>
        <button v-if="phase === 'incoming'" class="control primary" @click="accept">
          <span class="icon"><svg viewBox="0 0 24 24"><use href="#i-phone"/></svg></span>{{ t('接听') }}
        </button>
        <button
          v-else-if="secure"
          class="control"
          :class="{ muted }"
          :aria-pressed="muted"
          @click="toggleMute"
        >
          <span class="icon">
            <svg viewBox="0 0 24 24">
              <use :href="muted ? '#i-mic-off' : '#i-mic'"></use>
            </svg>
          </span>
          <span>{{ t(muteLabel) }}</span>
        </button>
        <button class="control danger" @click="leaveOrEnd">
          <span class="icon hangup">
            <svg viewBox="0 0 24 24"><use href="#i-hangup"></use></svg>
          </span>
          <span>{{ t(endLabel) }}</span>
        </button>
      </div>
    </section>

    <button v-if="playbackBlocked && !notice" class="toast resume" @click="playback.play()">
      {{ t('轻点播放') }}
    </button>
    <p
      v-else-if="notice || (!testing && status && !ringing)"
      class="toast"
      :class="{ connecting: busy && !notice }"
      role="status"
      aria-live="polite"
    >
      {{ t(notice || status) }}
    </p>

    <audio
      ref="remoteAudioEl"
      class="audio"
      playsinline
      :muted="phase !== 'live' || alternate || playbackBlocked"
    ></audio>
  </main>
</template>

<style scoped>
.test-panel { display: grid; gap: 12px; margin: 24px auto; max-width: 360px; }
.test-panel strong { font-size: 32px; font-variant-numeric: tabular-nums; }
.test-panel p { margin: 0; line-height: 1.6; }
.test-panel button { min-height: 48px; border-radius: 14px; color: #ab2828; background: #fff0ef; }
.test-panel .test-primary { color: white; background: #098449; }
.test-panel input { width: 100%; min-width: 0; font-size: 16px; }
</style>
