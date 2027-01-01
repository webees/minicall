<script setup>
import { chinese, locale } from "../shared/i18n.js";
import { t } from "./i18n.js";
import { computed, onBeforeUnmount, ref, shallowRef } from "vue";
import { receiveReports } from "./reportLink.js";

const emit = defineEmits(["back"]);
const passcode = ref(""), notice = ref(""), busy = ref(false), online = ref(false);
const tooLong = computed(() => [...passcode.value].length > 128);
const canLogin = computed(() => !busy.value && !!passcode.value && !tooLong.value);
const reports = shallowRef([]), selected = shallowRef(null), field = ref(null);
const inviting = ref(false);
let disconnect, sequence = 0;

function login() {
  if (!canLogin.value) return;
  busy.value = true;
  notice.value = "";
  disconnect = receiveReports(passcode.value, data => {
    const item = {
      id: ++sequence, model: String(data.system?.model || data.device.model || t("未知设备")).slice(0, 48),
      time: new Date().toLocaleTimeString(locale, { hour12: false }),
      text: JSON.stringify(data, null, 2)
    };
    reports.value = [item, ...reports.value.slice(0, 19)];
    notice.value = "已收到报告";
  }, state => {
    busy.value = false;
    online.value = state === "ready";
    notice.value = online.value ? "" : state;
    if (!online.value) {
      inviting.value = false;
      clear();
    }
  });
  passcode.value = "";
}
function clear() {
  reports.value = [];
  selected.value = null;
}
function exit() {
  disconnect?.();
  clear();
  emit("back");
}
async function copy() {
  try {
    await navigator.clipboard.writeText(selected.value.text);
    notice.value = "已复制";
  } catch {
    field.value?.select();
    notice.value = "请长按报告复制";
  }
}
function download() {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([selected.value.text], { type: "application/json" }));
  link.download = "call-audio-" + Date.now() + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}
window.addEventListener("pagehide", exit);
onBeforeUnmount(() => {
  window.removeEventListener("pagehide", exit);
  disconnect?.();
});
</script>

<template>
  <section class="inbox">
    <header><button @click="exit">{{ t(online ? '退出接收' : '返回') }}</button><b>{{ t('诊断分析') }}</b><span /></header>
    <form v-if="!online" @submit.prevent="login">
      <h1>{{ t('输入诊断密码') }}</h1>
      <input v-model="passcode" type="password" required :aria-invalid="tooLong" autocomplete="off" :aria-label="t('诊断密码')" :disabled="busy" />
      <button class="primary" :disabled="!canLogin">{{ t(busy ? '正在验证' : '确认') }}</button>
    </form>
    <template v-else>
      <p class="online">● {{ t('在线接收中') }} · {{ reports.length }} {{ chinese ? '份报告' : reports.length === 1 ? 'report' : 'reports' }}</p>
      <TestCall v-if="inviting" testing @finished="reason => { inviting = false; notice = reason; }" />
      <button v-else-if="!selected" class="primary" @click="inviting = true; notice = ''">{{ t('邀请测试通话') }}</button>
      <template v-if="selected">
        <div class="actions">
          <button @click="selected = null; notice = ''">{{ t('返回列表') }}</button>
          <button @click="copy">{{ t('复制报告') }}</button>
          <button class="primary" @click="download">{{ t('下载 JSON') }}</button>
        </div>
        <textarea ref="field" readonly :value="selected.text" :aria-label="t('收到的诊断报告')" />
      </template>
      <template v-else>
        <p v-if="!reports.length && !inviting" class="waiting">{{ t('等待客户发送诊断报告') }}</p>
        <button v-for="item in reports" :key="item.id" class="entry" @click="selected = item; notice = ''">
          <b>{{ item.model }}</b><time>{{ item.time }}</time>
        </button>
        <button v-if="reports.length" @click="clear(); notice = ''">{{ t('清空报告') }}</button>
        <small>{{ t('仅保留最近 20 份，退出、断线或刷新后清除。') }}</small>
      </template>
    </template>
    <p role="status">{{ t(tooLong ? '诊断密码不能超过 128 个字符' : notice) }}</p>
  </section>
</template>

<style scoped>
.inbox { max-width: 520px; padding: calc(18px + env(safe-area-inset-top)) 18px 32px; margin: auto; text-align: center; }
header { display: grid; grid-template-columns: 1fr auto 1fr; }
header button { justify-self: start; }
button { padding: 0 13px; min-height: 44px; background: #edf3f0; color: #156542; border-radius: 14px; font-size: 15px; }
form { max-width: 340px; margin: 21vh auto 0; }
h1 { font-size: 24px; }
input, form button { width: 100%; min-height: 52px; margin: 6px 0; }
.primary { color: white; background: #098449; }
p, small, time { color: #586472; }
.online { margin: 34px 0; color: #097342; }
.waiting { margin-top: 28px; }
small { display: block; margin: 18px 0; }
.entry, .actions { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin: 10px 0; }
.entry { width: 100%; padding: 16px; background: #f5f7f8; color: #243342; text-align: left; overflow-wrap: anywhere; }
.actions { flex-wrap: wrap; }
textarea { width: 100%; height: 52vh; border: 1px solid #d6dce2; border-radius: 14px; font: 16px/1.5 monospace; padding: 12px; }
</style>
