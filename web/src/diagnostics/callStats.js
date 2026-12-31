import { shallowRef } from "vue";
import { settings } from "./environment.js";

export const recentCall = shallowRef(null);
export function timeline() {
  const started = performance.now();
  const marks = {};
  function mark(name) {
    marks[name] ??= Math.round(performance.now() - started);
  }
  function worker(mode, data) {
    if (data.type === "workerReady") {
      mark(mode + "Ready");
      marks[mode + "ImportMs"] = data.importMs;
      marks[mode + "AttachMs"] = data.attachMs;
      marks[mode + "ReadyMs"] = data.readyMs;
    }
    if (data.type === "firstInput") {
      mark(mode + "Input");
      marks[mode + "AfterAttachMs"] = data.afterAttachMs;
    }
    if (data.type === "firstOutput") {
      mark(mode + "Output");
      marks[mode + "FirstMs"] = data.firstMs;
    }
  }
  return { started, marks, mark, worker };
}

export function traceCall(trace, connection, audio, onMissingAudio, checkPlayback) {
  const samples = [], events = [];
  const { started } = trace, controller = new AbortController();
  trace.mark("pcCreated");
  const { signal } = controller;
  const elapsed = () => Math.round(performance.now() - started);
  function record(event) {
    trace.mark(event);
    if (events.length === 32) events.shift();
    events.push([elapsed(), event]);
  }
  connection.addEventListener("iceconnectionstatechange", () => record("ice-" + connection.iceConnectionState), { signal });
  connection.addEventListener("connectionstatechange", () => record("pc-" + connection.connectionState), { signal });
  document.addEventListener("visibilitychange", () => record(document.visibilityState), { signal });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => record("devicechange"), { signal });
  connection.addEventListener("track", ({ track }) => {
    for (const event of ["mute", "unmute", "ended"]) track.addEventListener(event, () => record("remote-" + event), { signal });
  }, { signal, once: true });
  for (const name of ["playing", "pause", "waiting", "stalled", "error"]) {
    audio?.addEventListener(name, () => record(name), { signal });
  }
  let pending = false, previousPackets = 0, missingAudio = 0;
  async function sample() {
    if (pending || signal.aborted) return;
    pending = true;
    try {
      const stats = await connection.getStats();
      if (signal.aborted) return;
      const { sent, received, lost, jitterMs, rttMs, concealedPct, relay, micLevel, inLevel, avgBufferMs, inDurationMs } = summarize(stats);
      if (sent) trace.mark("firstSentSample");
      if (received) trace.mark("firstReceivedSample");
      if (samples.length === 20) samples.shift();
      samples.push({ ms: elapsed(), sent, received, lost, jitterMs, rttMs, concealedPct, relay, micLevel, inLevel,
        avgBufferMs, inDurationMs, paused: audio?.paused, elementMuted: audio?.muted, mediaTimeMs: ms(audio?.currentTime) });
      const receiving = received > previousPackets;
      previousPackets = received || 0;
      if (trace.marks.firstDecrypted != null) checkPlayback(receiving);
      else if (trace.marks.authenticated != null) {
        missingAudio = receiving ? missingAudio + 1 : 0;
        if (missingAudio >= 3 && received >= 50) onMissingAudio();
      }
    } catch {} finally { pending = false; }
  }
  const timer = setInterval(sample, 2000);
  const initial = setTimeout(sample, 500);
  return { mark: trace.mark, worker: trace.worker, stop() {
    controller.abort();
    clearInterval(timer);
    clearTimeout(initial);
    return { timelineMs: trace.marks, events, samples };
  } };
}
const round = value => Math.round(value * 100) / 100;
const ms = value => Number.isFinite(value) ? round(value * 1000) : undefined;
export const db = level => level > 0 ? round(20 * Math.log10(level)) : -120;

function levels(stat) {
  if (stat.totalSamplesDuration > 0 && Number.isFinite(stat.totalAudioEnergy)) {
    return db(Math.sqrt(stat.totalAudioEnergy / stat.totalSamplesDuration));
  }
}

function selectedPair(stats) {
  const transportIds = new Set(), selected = [], nominated = [];
  stats.forEach(stat => {
    if (stat.type === "transport" && stat.selectedCandidatePairId) transportIds.add(stat.selectedCandidatePairId);
    if (stat.type !== "candidate-pair" || stat.state !== "succeeded") return;
    if (stat.selected) selected.push(stat);
    else if (stat.nominated && stat.selected !== false) nominated.push(stat);
  });
  if (transportIds.size) {
    if (transportIds.size !== 1) return null;
    const pair = stats.get([...transportIds][0]);
    return pair?.type === "candidate-pair" && pair.state === "succeeded" ? pair : null;
  }
  const candidates = selected.length ? selected : nominated;
  return candidates.length === 1 ? candidates[0] : null;
}

export function summarize(stats) {
  const result = {};
  const pair = selectedPair(stats);
  stats.forEach(stat => {
    if ((stat.kind || stat.mediaType) !== "audio") return;
    if (stat.type === "media-source") {
      result.micDb = levels(stat);
      result.micLevel = stat.audioLevel;
      result.echoLossDb = stat.echoReturnLoss;
      result.echoReductionDb = stat.echoReturnLossEnhancement;
      result.micDurationMs = ms(stat.totalSamplesDuration);
    }
    if (stat.type === "outbound-rtp") {
      result.sent = stat.packetsSent;
      result.sentBytes = stat.bytesSent;
      result.retransmitted = stat.retransmittedPacketsSent;
      result.targetBitrate = stat.targetBitrate;
    }
    if (stat.type === "remote-inbound-rtp") {
      result.remoteLost = stat.packetsLost;
      result.remoteJitterMs = ms(stat.jitter);
      result.remoteRttMs = ms(stat.roundTripTime);
    }
    if (stat.type !== "inbound-rtp") return;
    const codec = stats.get(stat.codecId);
    result.received = stat.packetsReceived;
    result.receivedBytes = stat.bytesReceived;
    result.lost = stat.packetsLost;
    const total = stat.packetsReceived + Math.max(0, stat.packetsLost);
    if (total) result.lossPct = round(100 * Math.max(0, stat.packetsLost) / total);
    result.discarded = stat.packetsDiscarded;
    result.concealmentEvents = stat.concealmentEvents;
    result.silentConcealedSamples = stat.silentConcealedSamples;
    result.fecPackets = stat.fecPacketsReceived;
    result.insertedSamples = stat.insertedSamplesForDeceleration;
    result.removedSamples = stat.removedSamplesForAcceleration;
    result.inDurationMs = ms(stat.totalSamplesDuration);
    if (stat.jitterBufferEmittedCount) {
      result.avgBufferMs = ms(stat.jitterBufferDelay / stat.jitterBufferEmittedCount);
      result.avgBufferTargetMs = ms(stat.jitterBufferTargetDelay / stat.jitterBufferEmittedCount);
    }
    result.jitterMs = ms(stat.jitter);
    result.inDb = levels(stat);
    result.inLevel = stat.audioLevel;
    result.clockHz = codec?.clockRate;
    result.channels = codec?.channels;
    if (codec) result.opus = codec.mimeType?.toLowerCase() === "audio/opus";
    if (stat.totalSamplesReceived && Number.isFinite(stat.concealedSamples)) {
      result.concealedPct = round(100 * stat.concealedSamples / stat.totalSamplesReceived);
    }
  });
  if (pair) {
    const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
    if (local && remote) result.relay = [local, remote].some(candidate => candidate.candidateType === "relay");
    result.transport = local?.protocol;
    result.relayTransport = local?.relayProtocol;
    result.availableOutBps = pair.availableOutgoingBitrate;
    result.availableInBps = pair.availableIncomingBitrate;
    result.rttMs = ms(pair.currentRoundTripTime);
  }
  return result;
}

export async function finishDiagnostics(connection, track, state) {
  const snapshot = { ...state, connection: connection.connectionState, ice: connection.iceConnectionState,
    gathering: connection.iceGatheringState, signaling: connection.signalingState, mic: settings(track) };
  recentCall.value = snapshot;
  try {
    const stats = await connection.getStats();
    if (recentCall.value === snapshot) recentCall.value = { ...snapshot, ...summarize(stats) };
  } catch {
    if (recentCall.value === snapshot) recentCall.value = { ...snapshot, statsUnavailable: true };
  }
}

export async function debugStats(connection) {
  const report = await connection.getStats();
  const codecs = new Set();
  const pair = selectedPair(report);
  report.forEach(stat => {
    if (!["inbound-rtp", "outbound-rtp"].includes(stat.type)) return;
    if (stat.kind !== "audio" && stat.mediaType !== "audio") return;
    const mime = report.get(stat.codecId)?.mimeType;
    if (mime) codecs.add(mime.toLowerCase());
  });
  return {
    connection: connection.connectionState,
    ice: connection.iceConnectionState,
    codecs: [...codecs],
    pair: pair && {
      state: pair.state,
      nominated: Boolean(pair.nominated),
      selected: Boolean(pair.selected),
      localType: report.get(pair.localCandidateId)?.candidateType || null,
      remoteType: report.get(pair.remoteCandidateId)?.candidateType || null
    }
  };
}
