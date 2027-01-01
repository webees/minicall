export function safe(read) {
  try { return read() ?? null; } catch { return null; }
}

export function audioKind(name) {
  if (/bluetooth|蓝牙|a2dp|hands.free/i.test(name)) return "bluetooth";
  if (/usb/i.test(name)) return "usb";
  if (/耳机|headset|headphone/i.test(name)) return "headset";
  if (/听筒|earpiece/i.test(name)) return "earpiece";
  if (/内置|built.in|internal/i.test(name)) return "built-in";
  if (/扬声器|speaker/i.test(name)) return "speaker";
  return "unknown";
}

export const audioFields = ["sampleRate", "sampleSize", "channelCount", "latency", "echoCancellation", "noiseSuppression",
  "autoGainControl", "voiceIsolation", "suppressLocalAudioPlayback"];

export function settings(track) {
  const actual = safe(() => track.getSettings());
  const caps = safe(() => track.getCapabilities());
  const select = source => source && Object.fromEntries(audioFields.map(field => [field, source[field]]));
  return { ...select(actual), capabilities: select(caps), inputKind: audioKind(track.label),
    muted: track.muted, enabled: track.enabled, state: track.readyState };
}
