import { addOpusTrack, canUseE2ee, installTransform, opusCodecs, usesEncodedStreams } from "../rtc/e2ee.js";
import { db, summarize, timeline } from "./callStats.js";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = value => Math.round(value * 10) / 10;

export function monitor(context, phase) {
  const start = performance.now(), initial = context.currentTime;
  const result = { longTasks: null, gapsOver100Ms: 0, maxTimerGapMs: 0, maxClockOffsetMs: 0 };
  let previousClock = initial;
  result.maxAudioStallMs = 0;
  let lastAdvance = start;
  const stages = result.stages = {};
  let last = start, observer;
  function sample() {
    const now = performance.now();
    const delta = now - last;
    const stage = stages[phase()] ??= { elapsedMs: 0, clockMs: 0, maxGapMs: 0 };
    stage.elapsedMs += delta;
    stage.clockMs += (context.currentTime - previousClock) * 1000;
    stage.maxGapMs = Math.max(stage.maxGapMs, round(delta));
    if (context.currentTime > previousClock) lastAdvance = now;
    else result.maxAudioStallMs = Math.max(result.maxAudioStallMs, round(now - lastAdvance));
    previousClock = context.currentTime;
    if (delta > 100) result.gapsOver100Ms++;
    result.maxTimerGapMs = Math.max(result.maxTimerGapMs, round(delta));
    last = now;
    result.elapsedMs = Math.round(now - start);
    result.clockOffsetMs = round((context.currentTime - initial) * 1000 - (now - start));
    result.audioElapsedMs = Math.round((context.currentTime - initial) * 1000);
    result.maxClockOffsetMs = Math.max(result.maxClockOffsetMs, Math.abs(result.clockOffsetMs));
  }
  if (window.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
    try {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          result.longTasks++;
          result.longestTaskMs = Math.max(result.longestTaskMs || 0, round(entry.duration));
        }
      });
      observer.observe({ type: "longtask" });
      result.longTasks = 0;
    } catch {}
  }
  const timer = setInterval(sample, 50);
  return () => {
    clearInterval(timer);
    observer?.disconnect();
    sample();
    for (const stage of Object.values(stages)) {
      stage.elapsedMs = Math.round(stage.elapsedMs);
      stage.clockMs = Math.round(stage.clockMs);
    }
    return result;
  };
}

async function spectrum(meter, frequency, signal) {
  const bins = new Float32Array(meter.frequencyBinCount);
  const hz = meter.context.sampleRate / meter.fftSize;
  const blocks = frequency ? 8 : 5;
  let target = 0, other = 0, harmonics = 0, peak = -Infinity, peakHz = null, gaps = 0;
  for (let frame = 0; frame < blocks; frame++) {
    await waitForAudio(meter.context, 0.05, signal, 300);
    if (signal.aborted) throw Error();
    meter.getFloatFrequencyData(bins);
    let energy = 0;
    for (let index = 1; index < bins.length; index++) {
      const position = index * hz;
      const power = 10 ** (bins[index] / 10);
      if (bins[index] > peak) {
        peak = bins[index];
        peakHz = Math.round(position);
      }
      if (frequency && Math.abs(position - frequency) <= 4 * hz) energy += power;
      else {
        other += power;
        const multiple = frequency ? Math.round(position / frequency) : 0;
        if (frequency && multiple >= 2 && multiple <= 5 && Math.abs(position - multiple * frequency) <= 4 * hz) harmonics += power;
      }
    }
    target += energy;
    if (frequency && energy < 1e-7) gaps++;
  }
  if (!frequency) return { peakDb: Number.isFinite(peak) ? round(peak) : -120 };
  return { expectedHz: frequency, peakHz, blocks, gaps,
    signalDb: db(Math.sqrt(target / blocks)), otherDb: db(Math.sqrt(other / blocks)),
    signalToOtherDb: target ? round(10 * Math.log10(target / Math.max(other, 1e-14))) : null,
    harmonicPct: target ? round(100 * Math.sqrt(harmonics / target)) : null };
}

export async function waitForAudio(context, seconds, signal, limit = 2200) {
  const target = context.currentTime + seconds, deadline = performance.now() + limit;
  while (!signal.aborted && context.currentTime < target && performance.now() < deadline) await wait(25);
  return !signal.aborted && context.currentTime >= target;
}

async function settle(meter, frequency, signal) {
  const bins = new Float32Array(meter.frequencyBinCount);
  const hz = meter.context.sampleRate / meter.fftSize;
  const started = performance.now();
  let stable = 0;
  while (!signal.aborted && performance.now() - started < 1500) {
    await wait(40);
    meter.getFloatFrequencyData(bins);
    const peak = Math.max(...bins);
    const matches = frequency ? peak > -65 && Math.abs(bins.indexOf(peak) * hz - frequency) < 50 : peak < -65;
    stable = matches ? stable + 1 : 0;
    if (stable === 3) return Math.round(performance.now() - started);
  }
  return null;
}

export async function loopback(context, encrypted, signal, { short = false, legacy = encrypted && usesEncodedStreams() } = {}) {
  const trace = timeline();
  const result = { status: "unsupported", timelineMs: trace.marks, api: !encrypted ? "opus" : legacy ? "streams" : "script-transform" };
  if (!window.RTCPeerConnection || !window.RTCRtpTransceiver?.prototype.setCodecPreferences ||
      (encrypted && !canUseE2ee())) return result;
  if (legacy && !(window.RTCRtpSender?.prototype.createEncodedStreams && window.RTCRtpReceiver?.prototype.createEncodedStreams)) return result;
  const peers = [], workers = [], nodes = [], players = [];
  const started = performance.now();
  let timer, poll, stream, player, tone, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(poll);
    trace.mark("end");
    result.audioClockMs = round((context.currentTime - audioStart) * 1000);
    result.playerState = player?.readyState;
    result.playerPaused = player?.paused;
    for (const peer of peers) peer.close();
    for (const worker of workers) worker.terminate();
    if (tone) { try { tone.stop(); } catch {} }
    for (const node of nodes) node.disconnect();
    stream?.getTracks().forEach(track => track.stop());
    for (const audio of players) {
      audio.pause();
      audio.srcObject = null;
    }
  }
  async function run(fail) {
    if (!opusCodecs().length) return;
    result.stage = "init";
    const keys = encrypted && Array.from({ length: 2 }, () => crypto.getRandomValues(new Uint8Array(32)));
    const reverse = encrypted && (result.reverse = {});
    function attach(target, mode, path) {
      const stats = path ? reverse : result;
      const name = path ? "reverse-" + mode : mode;
      trace.mark(name + "Create");
      const worker = new Worker(new URL("../rtc/e2ee-worker.js", import.meta.url));
      workers.push(worker);
      worker.onerror = fail;
      worker.onmessage = ({ data }) => {
        if (closed) return;
        trace.worker(name, data);
        if (data.type === "failed") fail();
        if (data.type === "audio_ready") stats.decrypted = true;
        if (data.type === "timing") stats[mode] = data;
      };
      const raw = keys[path].slice();
      worker.postMessage({ type: "key", key: raw, mode, direction: path + 1 }, [raw.buffer]);
      installTransform(target, worker, legacy, { measure: true });
      trace.mark(name + "Attached");
    }
    for (let index = 0; index < 2; index++) {
      peers.push(new RTCPeerConnection({ iceServers: [], ...(legacy && { encodedInsertableStreams: true }) }));
    }
    const [outgoing, incoming] = peers;
    let sampling = false;
    async function pollRtp() {
      if (closed || sampling) return;
      sampling = true;
      try {
        const [sent, received] = await Promise.all(peers.map(peer => peer.getStats().then(summarize)));
        if (closed) return;
        if (sent.sent) trace.mark("firstSentSample");
        if (received.received) trace.mark("firstReceivedSample");
        if (received.inDurationMs) trace.mark("firstDecodedSample");
        result.sent = sent.sent;
        result.rtp = received;
        if (reverse) reverse.rtp = sent;
        if (sent.sent && received.received && received.inDurationMs) clearInterval(poll);
      } catch {} finally { sampling = false; }
    }
    poll = setInterval(pollRtp, 150);
    for (const [index, peer] of peers.entries()) {
      const remote = peers[1 - index], queue = [];
      peer.onconnectionstatechange = () => {
        if (!closed) trace.mark((index ? "receiver-" : "sender-") + peer.connectionState);
      };
      const forward = item => remote.addIceCandidate(item).catch(fail);
      peer.onicecandidate = event => {
        if (!event.candidate || closed) return;
        if (remote.remoteDescription) forward(event.candidate);
        else queue.push(event.candidate);
      };
      remote.onsignalingstatechange = () => {
        if (remote.remoteDescription && !closed) queue.splice(0).forEach(forward);
      };
    }
    tone = context.createOscillator();
    const gain = context.createGain(), output = context.createMediaStreamDestination();
    const meter = context.createAnalyser(), reference = context.createAnalyser(), mute = context.createGain();
    nodes.push(tone, gain, output, meter, reference, mute);
    output.channelCount = 1;
    gain.gain.value = 0.08;
    tone.frequency.value = 750;
    tone.connect(gain).connect(output);
    gain.connect(reference).connect(mute);
    stream = output.stream;
    reference.smoothingTimeConstant = meter.smoothingTimeConstant = 0;
    meter.fftSize = 2048;
    mute.gain.value = 0;
    meter.connect(mute).connect(context.destination);
    const reverseMeter = encrypted && context.createAnalyser();
    if (reverseMeter) {
      nodes.push(reverseMeter);
      reverseMeter.fftSize = meter.fftSize;
      reverseMeter.smoothingTimeConstant = 0;
      reverseMeter.connect(mute);
    }
    function receive(track, analyser) {
      if (closed) return;
      const prefix = analyser === meter ? "" : "reverse-";
      trace.mark(prefix + "track");
      track.onunmute = () => { if (!closed) trace.mark(prefix + "unmute"); };
      try {
        const remote = new MediaStream([track]);
        const audio = new Audio();
        players.push(audio);
        if (analyser === meter) player = audio;
        audio.muted = true;
        audio.onplaying = () => { if (!closed) trace.mark(prefix + "playing"); };
        audio.srcObject = remote;
        audio.play().catch(error => {
          if (closed) return;
          trace.mark(prefix + "playRejected");
          result.playRejected = ["NotAllowedError", "AbortError", "NotSupportedError"].includes(error.name) ? error.name : "other";
        });
        const source = context.createMediaStreamSource(remote);
        nodes.push(source);
        source.connect(analyser);
      } catch { fail(); }
    }
    result.stage = "negotiate";
    incoming.ontrack = ({ track }) => receive(track, meter);
    if (encrypted) {
      outgoing.ontrack = ({ track }) => receive(track, reverseMeter);
      try {
        peers.forEach((peer, index) => addOpusTrack(peer, stream, (target, mode) => {
          attach(target, mode, mode === "encrypt" ? index : 1 - index);
        }));
      } finally { keys.forEach(key => key.fill(0)); }
    } else addOpusTrack(outgoing, stream);
    await outgoing.setLocalDescription(await outgoing.createOffer());
    trace.mark("offer");
    await incoming.setRemoteDescription(outgoing.localDescription);
    await incoming.setLocalDescription(await incoming.createAnswer());
    await outgoing.setRemoteDescription(incoming.localDescription);
    if (closed) return;
    result.stage = "receive";
    trace.mark("answer");
    trace.mark("toneStart");
    tone.start();
    const samples = new Float32Array(meter.fftSize);
    do {
      await wait(45);
      if (closed) return;
      if (trace.marks.sourceAudio == null) {
        reference.getFloatTimeDomainData(samples);
        if (samples.some(value => Math.abs(value) > 0.002)) trace.mark("sourceAudio");
      }
      detectAudio(meter, result, "decodedAudio");
      if (reverse) detectAudio(reverseMeter, reverse, "reverse-decodedAudio");
    } while (!result.firstAudioMs || (reverse && !reverse.firstAudioMs));
    function detectAudio(analyser, stats, mark) {
      if (stats.firstAudioMs || (encrypted && !stats.decrypted)) return;
      analyser.getFloatTimeDomainData(samples);
      if (!samples.some(value => Math.abs(value) > 0.002)) return;
      stats.firstAudioMs = Math.round(performance.now() - started);
      trace.mark(mark);
    }
    if (short) {
      await wait(320);
      if (!closed) {
        await pollRtp();
        if (closed) return;
        result.status = "done";
        result.stage = "complete";
      }
      return;
    }
    result.stage = "measure";
    result.tones = [];
    if (reverse) reverse.tones = [];
    for (const frequency of [750, 2250, 0]) {
      if (frequency) tone.frequency.value = frequency;
      else gain.gain.value = 0;
      const [settledMs, reverseMs] = await Promise.all([
        settle(meter, frequency, signal), reverse && settle(reverseMeter, frequency, signal)
      ]);
      if (closed) return;
      const [measurement, baseline, returned] = await Promise.all([
        spectrum(meter, frequency, signal), spectrum(reference, frequency, signal),
        reverse && spectrum(reverseMeter, frequency, signal)
      ]);
      if (closed) return;
      if (reverse) {
        returned.settledMs = reverseMs;
        if (frequency) reverse.tones.push(returned);
        else reverse.silence = returned;
      }
      measurement.reference = baseline;
      if (frequency && baseline.peakHz && measurement.peakHz) {
        measurement.peakShiftHz = measurement.peakHz - baseline.peakHz;
        measurement.levelDeltaDb = round(measurement.signalDb - baseline.signalDb);
      }
      measurement.settledMs = settledMs;
      if (frequency) result.tones.push(measurement);
      else result.silence = measurement;
    }
    result.stage = "stats";
    await pollRtp();
    if (closed) return;
    result.status = "done";
    result.stage = "complete";
  }
  const audioStart = context.currentTime;
  if (signal.aborted) return { status: "cancelled" };
  let cancel;
  try {
    await new Promise(resolve => {
      const finish = status => {
        if (closed) return;
        if (status) result.status = status;
        close();
        resolve();
      };
      cancel = () => finish("cancelled");
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => finish("timeout"), short ? 8500 : 12000);
      run(() => finish("failed")).then(() => finish(), () => finish("failed"));
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    close();
  }
  return result;
}
