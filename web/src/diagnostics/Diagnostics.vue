<script setup>
import { t } from "./i18n.js";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { audioConstraints, reserveMicrophone } from "../rtc/microphone.js";
import { db, recentCall } from "./callStats.js";
import { audioDevices, contextInfo, environment, identifySystem, network, systemHints } from "./environment.js";
import { settings } from "./track.js";
import { loopback, monitor, waitForAudio } from "./audioProbe.js";
import { canUseE2ee, unpackInvite, usesEncodedStreams } from "../rtc/e2ee.js";
import ReportInbox from "./ReportInbox.vue";
import { useReportLink } from "./reportLink.js";

const props = defineProps({ standalone: Boolean, idle: Boolean });
const emit = defineEmits(["back"]);
const device = ref(environment());
const permission = ref("unknown"), test = ref(null);
const running = ref(false), step = ref(-1), progress = ref(0), waiting = ref(false);
const message = ref(""), preview = ref(null), field = ref(null);
const firmware = ref("");
const invited = props.standalone && location.hash.startsWith("#call=");
const invitation = invited && unpackInvite(location.hash.slice(6));
const calling = ref(false);
if (invited) history.replaceState(null, "", "/debug");
const steps = ["保持安静", "说话 3 秒", "等待提示音"];
const report = computed(() => JSON.stringify({
  version: "call-audio/5", device: device.value, permission: permission.value,
  system: identifySystem(device.value),
  firmwareManual: firmware.value || null,
  build: document.querySelector('script[type="module"][src*="/app-"]')?.src.match(/app-([a-zA-Z0-9_-]+)[.]js$/)?.[1] ?? null,
  test: test.value, lastCall: recentCall.value
}, null, 2));
const ready = computed(() => !running.value && !calling.value && (test.value || recentCall.value));
const inbox = ref(false);
const available = computed(() => !!ready.value && !inbox.value && (props.standalone || props.idle));
const { online, sending, delivered, send } = useReportLink(available, report, message);
const checking = ref(false);
watch(available, (enabled, previous, cleanup) => {
  checking.value = invited && enabled;
  if (!checking.value) return;
  const timer = setTimeout(() => { checking.value = false; }, 1800);
  cleanup(() => clearTimeout(timer));
});
watch(report, () => { message.value = ""; });
let current;

async function checkPermission() {
  try { permission.value = (await navigator.permissions.query({ name: "microphone" })).state; }
  catch { permission.value = "unknown"; }
}

async function snapshot(target, key, collect) {
  target[key] = null;
  try {
    const value = await Promise.race([collect(), wait(900).then(() => null)]);
    if (device.value === target) target[key] = value;
  } catch {}
}

function refreshDevice() {
  device.value = environment();
  snapshot(device.value, "system", systemHints);
  snapshot(device.value, "visibleAudioDevices", audioDevices);
}

function stop() {
  if (!current) return;
  clearTimeout(current.timeout);
  clearTimeout(current.permissionTimer);
  current.controller.abort();
  clearInterval(current.progressTimer);
  if (current.endMonitor) test.value.performance = current.endMonitor();
  current.release?.();
  current.stream?.getTracks().forEach(track => track.stop());
  current.context?.close().catch(() => {});
  current = null;
  running.value = false;
  waiting.value = false;
  step.value = -1;
  progress.value = 0;
}
function cancel() {
  if (!running.value) return;
  stop();
  test.value = null;
}
function visibility() {
  if (document.hidden) cancel();
}
onMounted(() => {
  checkPermission();
  if (recentCall.value) refreshDevice();
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", cancel);
});
watch(() => props.idle, idle => { if (!idle) cancel(); });
onBeforeUnmount(() => {
  stop();
  document.removeEventListener("visibilitychange", visibility);
  window.removeEventListener("pagehide", cancel);
});

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));
async function measure(session, analyser, seconds, offset = 0, span = 1) {
  const buffer = new Float32Array(analyser.fftSize);
  const bins = new Float32Array(analyser.frequencyBinCount);
  const bands = [0, 0, 0, 0];
  const hz = session.context.sampleRate / analyser.fftSize;
  let energy = 0, peak = 0, clipped = 0, silent = 0, maxGap = 0;
  let last = performance.now();
  for (let frame = 0; frame < seconds * 20; frame++) {
    await wait(50);
    if (current !== session) throw Error();
    progress.value = offset + span * (frame + 1) / (seconds * 20);
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    analyser.getFloatTimeDomainData(buffer);
    analyser.getFloatFrequencyData(bins);
    let frameEnergy = 0;
    for (const sample of buffer) {
      frameEnergy += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
      if (Math.abs(sample) >= 0.99) clipped++;
    }
    energy += frameEnergy;
    if (!frameEnergy) silent++;
    for (let index = 1; index < bins.length; index++) {
      const frequency = index * hz;
      const band = frequency < 150 ? 0 : frequency < 3400 ? 1 : frequency < 8000 ? 2 : 3;
      bands[band] += 10 ** (bins[index] / 10);
    }
  }
  const count = buffer.length * seconds * 20;
  const total = bands.reduce((sum, power) => sum + power, 0);
  return {
    rmsDb: db(Math.sqrt(energy / count)), peakDb: db(peak), clippedPct: Math.round(10000 * clipped / count) / 100,
    silentBlocks: silent, blocks: seconds * 20, maxPollGapMs: Math.round(maxGap),
    bandPct: total ? Object.fromEntries(["below150Hz", "150to3400Hz", "3400to8000Hz", "above8000Hz"]
      .map((name, index) => [name, Math.round(1000 * bands[index] / total) / 10])) : null
  };
}

async function compareInput(session, analyser, track, data) {
  const fields = ["echoCancellation", "noiseSuppression", "autoGainControl"];
  const comparison = data.processing = { status: "unsupported" };
  if (!track.applyConstraints || !fields.some(field => data.mic[field] === true)) return;
  const requested = Object.fromEntries(fields.filter(field => data.mic[field] === true).map(field => [field, { exact: false }]));
  try {
    try { await track.applyConstraints({ ...audioConstraints.audio, ...requested }); }
    catch {
      if (current !== session) return;
      const fallback = Object.fromEntries(Object.keys(requested).map(field => [field, { ideal: false }]));
      await track.applyConstraints({ ...audioConstraints.audio, ...fallback });
    }
    if (current !== session) return;
    comparison.off = settings(track);
    comparison.changed = fields.filter(field => data.mic[field] === true && comparison.off[field] === false);
    if (!comparison.changed.length) {
      comparison.status = "unchanged";
      return;
    }
    await wait(300);
    if (current !== session) return;
    comparison.quiet = await measure(session, analyser, 1, 0, 0.32);
    comparison.status = fields.every(field => comparison.off[field] === false) ? "off" : "partial";
  } catch { comparison.status = "unavailable"; }
  finally {
    if (current === session) {
      try { await track.applyConstraints(audioConstraints.audio); }
      catch { comparison.status = "restoreFailed"; }
      comparison.restored = settings(track);
      if (fields.some(field => comparison.restored[field] !== data.mic[field])) comparison.status = "restoreFailed";
    }
  }
}

async function runLoops(session, data) {
  step.value = 2;
  progress.value = 0;
  data.stage = "loopback";
  const started = performance.now();
  session.progressTimer = setInterval(() => {
    progress.value = Math.max(progress.value, Math.min(0.6, (performance.now() - started) / 6000));
  }, 80);
  data.clockStarted = await waitForAudio(session.context, 0.08, session.controller.signal, 3000);
  if (current !== session) return;
  await Promise.all([false, true].map(async encrypted => {
    const result = await loopback(session.context, encrypted, session.controller.signal).catch(() => ({ status: "failed" }));
    if (current === session) data[encrypted ? "encrypted" : "opus"] = result;
  }));
  if (current !== session) return;
  data.stage = "serial";
  data.serial = {};
  const probes = [["opus", false, false]];
  if (canUseE2ee()) {
    probes.push(["encrypted", true, usesEncodedStreams()]);
    if (!usesEncodedStreams()) probes.push(["legacy", true, true]);
  }
  for (const [index, [name, encrypted, legacy]] of probes.entries()) {
    progress.value = 0.62 + 0.33 * index / probes.length;
    const probe = await loopback(session.context, encrypted, session.controller.signal, { short: true, legacy })
      .catch(() => ({ status: "failed" }));
    if (current !== session) return;
    data.serial[name] = probe;
  }
  clearInterval(session.progressTimer);
  if (current !== session) return;
  progress.value = 1;
  if (data.opus.status === "done" && data.encrypted.status === "done") {
    data.signalToOtherDeltaDb = data.opus.tones.map((tone, index) => {
      const other = data.encrypted.tones[index].signalToOtherDb;
      return other == null || tone.signalToOtherDb == null ? null : Math.round((other - tone.signalToOtherDb) * 10) / 10;
    });
  }
}

function errorName(error) {
  return ["NotAllowedError", "NotFoundError", "NotReadableError", "OverconstrainedError", "SecurityError"].includes(error.name) ? error.name : "unavailable";
}

async function measureInput(session, data) {
  const context = session.context;
  data.stage = "microphone";
  session.permissionTimer = setTimeout(() => { waiting.value = true; }, 750);
  const requestedAt = performance.now();
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia(audioConstraints); }
  catch (error) {
    if (current !== session || !["OverconstrainedError", "NotSupportedError", "TypeError"].includes(error.name)) throw error;
    data.fallback = error.name;
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  if (current !== session) return stream.getTracks().forEach(track => track.stop());
  clearTimeout(session.permissionTimer);
  waiting.value = false;
  session.stream = stream;
  data.micRequestMs = Math.round(performance.now() - requestedAt);
  data.stage = "input";
  snapshot(device.value, "authorizedAudioDevices", audioDevices);
  const track = stream.getAudioTracks()[0];
  test.value.mic = settings(track);
  track.onmute = () => { if (current === session) data.muteEvents++; };
  const analyser = context.createAnalyser(), silent = context.createGain();
  silent.gain.value = 0;
  analyser.smoothingTimeConstant = 0;
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser).connect(silent).connect(context.destination);
  step.value = 0;
  data.stage = "processing";
  await compareInput(session, analyser, track, data);
  if (current !== session) return;
  data.stage = "quiet";
  await wait(400);
  if (current !== session) return;
  data.quiet = await measure(session, analyser, 2, progress.value, 1 - progress.value);
  if (data.processing.quiet && ["off", "partial"].includes(data.processing.status)) {
    data.processing.quietDeltaDb = Math.round((data.quiet.rmsDb - data.processing.quiet.rmsDb) * 10) / 10;
  }
  step.value = 1;
  data.stage = "speech";
  progress.value = 0;
  test.value.speech = await measure(session, analyser, 3);
  data.levelChangeDb = Math.round((data.speech.rmsDb - data.quiet.rmsDb) * 10) / 10;
  data.inputState = track.readyState;
  data.inputMuted = track.muted;
  data.inputContextState = context.state;
  source.disconnect();
  analyser.disconnect();
  data.stage = "release";
  stream.getTracks().forEach(item => item.stop());
}

async function start() {
  if (running.value) return;
  refreshDevice();
  if (!device.value.webAudio) {
    test.value = { status: "unsupported" };
    return;
  }
  const session = { controller: new AbortController() };
  current = session;
  running.value = true;
  message.value = "";
  test.value = { status: "starting", stage: "audioContext", requested: audioConstraints.audio,
    permissionBefore: permission.value, muteEvents: 0, contextChanges: 0 };
  const data = test.value;
  session.timeout = setTimeout(() => {
    if (current !== session) return;
    stop();
    test.value.status = "timeout";
  }, 60000);
  try {
    const created = performance.now();
    const context = session.context = new AudioContext();
    data.initialContextState = context.state;
    await context.resume();
    if (current !== session) return;
    data.resumeMs = Math.round(performance.now() - created);
    data.context = contextInfo(context);
    data.events = [];
    const record = type => {
      if (current !== session) return;
      if (data.events.length === 24) data.events.shift();
      data.events.push([Math.round(performance.now() - created), data.stage, type]);
    };
    context.onstatechange = () => {
      if (current !== session) return;
      data.contextChanges++;
      record(context.state);
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", () => record("devicechange"), { signal: session.controller.signal });
    data.stage = "mediaLock";
    if (navigator.locks && current === session) {
      const release = await reserveMicrophone(() => current === session);
      if (current !== session) return release?.();
      session.release = release;
      if (!release) {
        test.value.status = "busy";
        return;
      }
    }
    if (current !== session) return;
    test.value.contextHz = context.sampleRate;
    session.endMonitor = monitor(context, () => data.stage);
    try {
      if (device.value.microphone) await measureInput(session, data);
      else data.micError = "unsupported";
    } catch (error) {
      if (current !== session) return;
      data.micError = errorName(error);
      session.stream?.getTracks().forEach(track => track.stop());
    }
    if (current !== session) return;
    clearTimeout(session.permissionTimer);
    waiting.value = false;
    await runLoops(session, data);
    if (current !== session) return;
    data.stage = "output";
    const oscillator = context.createOscillator(), volume = context.createGain();
    const now = context.currentTime;
    oscillator.frequency.value = 660;
    volume.gain.setValueAtTime(0, now);
    volume.gain.linearRampToValueAtTime(0.05, now + 0.05);
    volume.gain.linearRampToValueAtTime(0, now + 0.65);
    oscillator.connect(volume).connect(context.destination);
    oscillator.start();
    oscillator.stop(now + 0.65);
    await waitForAudio(context, 0.7, session.controller.signal);
    if (current === session) {
      data.output = { state: context.state, advancedMs: Math.round((context.currentTime - now) * 1000), toneHz: 660 };
      data.stage = "complete";
      data.status = "done";
    }
  } catch (error) {
    if (current !== session) return;
    data.status = errorName(error);
  } finally {
    if (current === session) {
      data.networkAfter = network();
      stop();
      checkPermission();
      if (invitation && data.status === "done" && !data.micError && !document.hidden) {
        data.call = "connecting";
        calling.value = true;
      }
    }
  }
}

function finishCall(reason) {
  test.value.call = reason || "connected";
  calling.value = false;
}

async function copy() {
  const value = report.value;
  try { await navigator.clipboard.writeText(value); }
  catch {
    preview.value.open = true;
    field.value.focus();
    field.value.select();
    field.value.setSelectionRange(0, value.length);
    let copied = false;
    try { copied = document.execCommand("copy"); } catch {}
    if (!copied) {
      message.value = "请长按下方报告，全选并复制";
      return;
    }
  }
  message.value = "已复制，请粘贴发给排查人员";
}
</script>

<template>
  <ReportInbox v-if="inbox" @back="inbox = false" />
  <section v-else class="diagnosis" :class="{ embedded: !standalone }">
    <button v-if="standalone && !running && !invited" class="analysis" :disabled="sending" @click="inbox = true">{{ t('诊断分析') }}</button>
    <button v-if="!standalone" class="back" @click="emit('back')">{{ t('返回') }}</button>
    <div class="diagnostic-body">
      <svg viewBox="0 0 64 48" width="64" height="48" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round">
        <path d="M5 21v6m9-14v22m9-30v38m9-26v14m9-22v30m9-24v18m9-12v6" />
      </svg>
      <h1>{{ t(calling ? '测试通话' : ready ? '诊断报告' : '通话诊断') }}</h1>
      <TestCall v-if="calling" testing :invitation="invitation" @finished="finishCall" />
      <template v-else-if="ready">
        <p v-if="invited && !delivered">{{ t(test.call === 'connected' ? '已附上本次通话统计' : '测试通话未接通，仍可发送自测报告') }}</p>
        <dl v-if="!invited">
          <div v-if="test && test.status !== 'done'"><dt>{{ t('采集状态') }}</dt><dd>{{ test.status }}</dd></div>
          <div v-if="device.system?.model || device.model"><dt>{{ t('设备型号') }}</dt><dd>{{ device.system?.model || device.model }}</dd></div>
          <div v-if="device.wechat || device.chrome || device.safari">
            <dt>{{ t('浏览器') }}</dt>
            <dd>{{ device.wechat ? t('微信') + ' ' + device.wechat : device.chrome ? 'Chrome ' + device.chrome : 'Safari ' + device.safari }}</dd>
          </div>
          <div><dt>{{ t('加密接口') }}</dt><dd>{{ t(device.e2ee ? '支持' : '未检测到') }}</dd></div>
          <template v-if="test?.status === 'done'">
            <div v-if="test.micError"><dt>{{ t('麦克风') }}</dt><dd>{{ test.micError }}</dd></div>
            <template v-else>
              <div><dt>{{ t('环境音量') }}</dt><dd>{{ Math.round(test.quiet.rmsDb) }} dBFS</dd></div>
              <div><dt>{{ t('说话音量') }}</dt><dd>{{ Math.round(test.speech.rmsDb) }} dBFS</dd></div>
            </template>
            <div v-for="(loop, label) in { 'Opus 回环首音': test.opus, '加密回环首音': test.encrypted }" :key="label">
              <dt>{{ t(label) }}</dt><dd>{{ loop.firstAudioMs != null ? loop.firstAudioMs + ' ms' : loop.status }}</dd>
            </div>
          </template>
          <div v-if="recentCall"><dt>{{ t('最近通话统计') }}</dt><dd>{{ t('已附上') }}</dd></div>
        </dl>
        <button v-if="online" class="primary" :disabled="sending" @click="send">{{ t(sending ? '正在发送' : '发送诊断报告') }}</button>
        <button v-else-if="checking && !message" disabled>{{ t('正在连接接收端') }}</button>
        <button v-if="!invited || (!delivered && (message || (!checking && !online)))" :class="{ primary: !online }" @click="copy">{{ t('复制诊断报告') }}</button>
        <button v-if="!invited && test?.status !== 'unsupported'" :disabled="sending" @click="start">{{ t(test ? '重新诊断' : '开始诊断') }}</button>
        <p role="status">{{ t(message) }}</p>
        <details ref="preview">
          <summary>{{ t('查看完整报告') }}</summary>
          <label>{{ t('系统固件版本（选填）') }}<input v-model.trim="firmware" maxlength="64" :placeholder="t('从关于手机中复制')" autocomplete="off" spellcheck="false" /></label>
          <textarea ref="field" :value="report" readonly :aria-label="t('诊断报告')" />
        </details>
      </template>
      <template v-else>
        <p v-if="invitation" class="call-hint">{{ t(running ? '听到提示音后，请和邀请人通话。' : '自测后自动接通 20 秒语音通话。邀请人会听到你的声音。') }}</p>
        <p v-else-if="invited && !invitation">{{ t('邀请无效，仅进行本机自测') }}</p>
        <ol class="steps">
          <li v-for="(label, index) in steps" :key="label" :aria-current="step === index ? 'step' : null">
            {{ t(label) }}
            <progress aria-hidden="true" :value="index < step ? 1 : index === step ? progress : 0" />
          </li>
        </ol>
        <button v-if="running" @click="cancel">{{ t('停止诊断') }}</button>
        <button v-else class="primary" @click="start">{{ t('开始诊断') }}</button>
        <span class="hint" role="status">{{ t(waiting ? '请允许使用麦克风' : step === 1 ? '请读出“一、二、三、四、五”' : '') }}</span>
        <small>{{ t('检测设备、网络与音频，不保存录音，不自动上传') }}</small>
      </template>
    </div>
  </section>
</template>

<style scoped>
.diagnosis { display: flex; flex-direction: column; margin: auto; width: min(100%, 420px); min-height: 100vh; min-height: 100svh; padding: 24px; text-align: center; }
.embedded { min-height: 0; height: calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom)); overflow: auto; padding: 12px 2px; }
.diagnostic-body { margin: auto 0; padding: 24px 0; }
svg, summary { color: #098449; }
h1 { font-size: 26px; margin: 16px 0 8px; }
p, small { color: #586472; margin: 0 0 28px; }
small { display: block; margin: 0; font-size: 13px; }
.steps { display: flex; gap: 8px; margin: 24px 0 28px; padding: 0; list-style: none; font-size: 15px; color: #586472; }
.steps li { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; min-width: 0; }
@media (max-width: 370px) { .steps:lang(en) { font-size: 13px; } }
.steps [aria-current] { font-weight: 650; color: #076338; }
progress { display: block; width: 100%; height: 5px; margin-top: 12px; border: 0; border-radius: 4px; overflow: hidden; background: #e6ebe8; appearance: none; }
progress::-webkit-progress-bar { background: #e6ebe8; }
progress::-webkit-progress-value { background: #098449; }
progress::-moz-progress-bar { background: #098449; }
.hint { display: block; height: 32px; padding: 5px 0; color: #096d40; font-size: 15px; line-height: 22px; }
.call-hint { min-height: 3.2em; line-height: 1.6; }
@media (prefers-reduced-motion: no-preference) {
  progress::-webkit-progress-value { transition: width 60ms linear; }
}
.diagnosis button { display: block; width: 100%; min-height: 50px; border-radius: 15px; color: #12603e; background: #eaf6ef; font-weight: 600; }
.diagnosis .back { width: auto; padding: 0 18px; min-height: 44px; }
.diagnosis .analysis { width: auto; position: absolute; top: calc(10px + env(safe-area-inset-top)); right: max(16px, 50% - 190px); min-height: 44px; padding: 0 15px; font-size: 15px; }
.diagnosis:not(.embedded) { padding-top: calc(54px + env(safe-area-inset-top)); }
.diagnosis .primary { color: white; background: #098449; }
button + button { margin-top: 10px; }
dl { padding: 8px 16px; border-radius: 16px; background: #f5f7f8; }
dl div { display: flex; justify-content: space-between; gap: 10px; padding: 8px 0; font-size: 15px; }
dt { color: #586472; }
dd { margin: 0; overflow-wrap: anywhere; }
p[role=status], summary { margin: 0; font-size: 15px; padding: 10px 0; }
p[role=status] { min-height: 42px; }
summary { cursor: pointer; }
label { display: block; text-align: left; color: #586472; font-size: 14px; }
input { margin: 6px 0 12px; font-size: 16px; }
textarea { width: 100%; height: 240px; font-size: 16px; border: 1px solid #d6dce2; border-radius: 12px; }
</style>
