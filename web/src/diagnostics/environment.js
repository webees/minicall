import { canUseE2ee, usesEncodedStreams } from "../rtc/e2ee.js";

function safe(read) {
  try { return read() ?? null; } catch { return null; }
}

function modelName(value) {
  if (!value || /^(K|Android|Mobile|wv)$/i.test(value)) return null;
  return /^[a-z0-9][a-z0-9_ +()-]{1,39}$/i.test(value) && !/\d{12}/.test(value) ? value : null;
}

function codecs(implementation) {
  return safe(() => implementation.getCapabilities("audio").codecs.map(({ mimeType, clockRate, channels }) =>
    [mimeType.replace(/^audio\//i, ""), clockRate, channels].join("/")));
}

function audioKind(name) {
  if (/bluetooth|蓝牙|a2dp|hands.free/i.test(name)) return "bluetooth";
  if (/usb/i.test(name)) return "usb";
  if (/耳机|headset|headphone/i.test(name)) return "headset";
  if (/听筒|earpiece/i.test(name)) return "earpiece";
  if (/内置|built.in|internal/i.test(name)) return "built-in";
  if (/扬声器|speaker/i.test(name)) return "speaker";
  return "unknown";
}

export function network() {
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  return {
    online: navigator.onLine, type: connection?.type ?? null, effectiveType: connection?.effectiveType ?? null,
    downlinkMbps: connection?.downlink ?? null, rttMs: connection?.rtt ?? null, saveData: connection?.saveData ?? null
  };
}

export function environment() {
  const agent = navigator.userAgent;
  const version = name => agent.match(new RegExp(name + "[ /]([0-9._]+)", "i"))?.[1].split("_").join(".");
  const supported = canUseE2ee();
  const sender = window.RTCRtpSender, receiver = window.RTCRtpReceiver;
  const androidModel = agent.match(/Android [^;)]+;(?:\s*[a-z]{2}[-_][A-Z]{2};)?\s*([^;()]+?)(?: Build\/|;|\))/)?.[1]?.trim();
  const policy = document.permissionsPolicy || document.featurePolicy;
  const constraints = safe(() => navigator.mediaDevices.getSupportedConstraints());
  const wechatNetwork = agent.match(/NetType\/(WIFI|[2345]G|ETHERNET|UNKNOWN)\b/i)?.[1];
  return {
    android: version("Android"), ios: version("CPU (?:iPhone )?OS"),
    wechat: version("MicroMessenger"), tbs: version("TBS"), chrome: version("Chrome"),
    safari: /Safari/.test(agent) && !/Chrome/.test(agent) ? version("Version") : null,
    firefox: version("(?:Firefox|FxiOS)"), edge: version("Edg(?:A|iOS)?"), chromeIOS: version("CriOS"),
    webViewMarker: /;\s*wv[;)]/i.test(agent), wechatBridge: !!window.WeixinJSBridge,
    wechatNetwork, xweb: version("XWEB"), mqqBrowser: version("MQQBrowser"),
    model: modelName(androidModel), platform: navigator.platform, language: navigator.language,
    cores: navigator.hardwareConcurrency, memoryGB: navigator.deviceMemory ?? null, touchPoints: navigator.maxTouchPoints,
    screen: { width: screen.width, height: screen.height, pixelRatio: devicePixelRatio,
      orientation: screen.orientation?.type, viewport: [innerWidth, innerHeight] },
    network: network(), standalone: !!navigator.standalone || matchMedia("(display-mode: standalone)").matches,
    embedded: window.top !== window, visibility: document.visibilityState, secure: window.isSecureContext,
    microphone: !!navigator.mediaDevices?.getUserMedia, micPolicy: safe(() => policy.allowsFeature("microphone")),
    webAudio: !!window.AudioContext, webrtc: !!window.RTCPeerConnection,
    e2ee: supported ? (usesEncodedStreams() ? "streams" : "script-transform") : false,
    apis: {
      worker: !!window.Worker, crypto: !!window.crypto?.subtle, scriptTransform: !!window.RTCRtpScriptTransform,
      sendTransform: !!sender && "transform" in sender.prototype, receiveTransform: !!receiver && "transform" in receiver.prototype,
      sendStreams: !!sender?.prototype.createEncodedStreams, receiveStreams: !!receiver?.prototype.createEncodedStreams,
      transceivers: !!window.RTCPeerConnection?.prototype.getTransceivers,
      codecPreferences: !!window.RTCRtpTransceiver?.prototype.setCodecPreferences,
      stats: !!window.RTCPeerConnection?.prototype.getStats, audioWorklet: !!window.AudioWorkletNode,
      outputSelection: !!window.HTMLMediaElement?.prototype.setSinkId, audioSession: safe(() => navigator.audioSession?.type),
      autoplay: safe(() => navigator.getAutoplayPolicy("mediaelement")),
      locks: !!navigator.locks, database: safe(() => !!window.indexedDB), websocket: !!window.WebSocket,
      clipboard: safe(() => !!navigator.clipboard?.writeText), sharedMemory: window.crossOriginIsolated
    },
    constraints: constraints && audioFields.filter(field => constraints[field]),
    sendCodecs: codecs(sender), receiveCodecs: codecs(receiver)
  };
}

export async function systemHints() {
  const hints = await navigator.userAgentData?.getHighEntropyValues?.([
    "model", "platformVersion", "architecture", "bitness", "fullVersionList"
  ]);
  if (!hints) return null;
  return {
    model: modelName(hints.model), os: hints.platform, osVersion: hints.platformVersion,
    mobile: hints.mobile, architecture: hints.architecture, bitness: hints.bitness,
    browsers: (hints.fullVersionList || hints.brands)?.filter(item => /^(Chromium|Google Chrome|Microsoft Edge|Android WebView|Opera|Samsung Internet)$/.test(item.brand))
      .map(({ brand, version }) => ({ brand, version }))
  };
}

export function identifySystem(device) {
  const hints = device.system;
  const model = hints?.model || device.model;
  const version = hints?.osVersion || device.android || device.ios;
  return {
    os: hints?.os || (device.android ? "Android" : device.ios ? "iOS" : null),
    version: version || null, versionSource: hints?.osVersion ? "client-hints" : version ? "browser" : "unavailable",
    model, modelSource: hints?.model ? "client-hints" : model ? "browser" : "unavailable"
  };
}

export async function audioDevices() {
  const list = await navigator.mediaDevices.enumerateDevices();
  const kinds = name => list.filter(item => item.kind === name).map(item => audioKind(item.label));
  return {
    inputs: kinds("audioinput"), outputs: kinds("audiooutput")
  };
}

const audioFields = ["sampleRate", "sampleSize", "channelCount", "latency", "echoCancellation", "noiseSuppression",
  "autoGainControl", "voiceIsolation", "suppressLocalAudioPlayback"];

export function settings(track) {
  const actual = safe(() => track.getSettings());
  const caps = safe(() => track.getCapabilities());
  const select = source => source && Object.fromEntries(audioFields.map(field => [field, source[field]]));
  return { ...select(actual), capabilities: select(caps), inputKind: audioKind(track.label),
    muted: track.muted, enabled: track.enabled, state: track.readyState };
}

export function contextInfo(context) {
  return {
    sampleRate: context.sampleRate, state: context.state, baseLatency: context.baseLatency ?? null,
    outputLatency: context.outputLatency ?? null, outputChannels: context.destination.channelCount,
    maxChannels: context.destination.maxChannelCount, outputClock: !!context.getOutputTimestamp
  };
}
