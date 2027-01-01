<script setup>
import { locale, t } from "../shared/i18n.js";
import { computed, ref } from "vue";
import Avatar from "../shared/Avatar.vue";
import Diagnostics from "../diagnostics/index.js";
import { me, calls, contacts, nameOf, knownFingerprint, remove, removeContact, resetDevice, saveContact } from "./book.js";
import { group, duration, normalize } from "./device.js";

const props = defineProps({ line: String, supported: Boolean, idle: Boolean });
const emit = defineEmits(["dial", "invite", "notice"]);
const tabs = ["最近通话", "联系人", "拨号"];
const tab = ref(2), panel = ref(""), selected = ref(null), search = ref("");
const input = ref(""), name = ref(""), swiped = ref(null);
const visible = computed(() => {
  if (!tab.value) return calls.value;
  const query = search.value.trim().toLowerCase();
  if (!query) return contacts.value;
  const number = normalize(search.value);
  return contacts.value.filter(item => item.name.toLowerCase().includes(query) || item.number.includes(number));
});
const state = computed(() => ({ secondary: "其他标签页接听", connecting: "连接中", offline: "离线" })[props.line]);
const label = item => item.name || nameOf(item) || group(item.number) || t("匿名通话");
const stamp = computed(() => new Intl.DateTimeFormat(locale, {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
}).format);
const directionOf = item => t(item.outgoing ? "呼出" : "呼入");
let start;
function swipe(event, item) {
  if (!start) return;
  const delta = event.changedTouches[0].clientX - start.clientX;
  if (Math.abs(delta) > 45) swiped.value = delta < 0 ? item.id : null;
  start = null;
}
function open(title, item = null) {
  selected.value = item;
  panel.value = title;
  name.value = nameOf(item) || "";
  input.value = item ? group(item.number) : "";
  swiped.value = null;
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); emit("notice", value.length === 16 ? "已复制 16 位号码" : "已复制 52 位完整指纹"); }
  catch { emit("notice", "复制失败"); }
}
function dial(item) {
  panel.value = "";
  emit("dial", item);
}
async function submit() {
  const number = normalize(input.value);
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(number)) return emit("notice", "请输入 16 位号码");
  if (number === me.value?.number) return emit("notice", "这是本机号码");
  const fingerprint = knownFingerprint(number) || "";
  if (panel.value === "拨打号码") return dial({ number, fingerprint });
  if (!name.value.trim()) return emit("notice", "请填写备注");
  try {
    await saveContact({ fingerprint, number, name: name.value.trim() }, panel.value === "编辑备注");
    open("");
  } catch { emit("notice", "联系人已存在或保存失败"); }
}
async function erase(store, id) {
  if (store === "calls" && id == null && !confirm(t("清空全部通话记录？"))) return;
  try {
    if (store === "contacts") await removeContact(id);
    else await remove(store, id);
    open("");
  }
  catch { emit("notice", "删除失败"); }
}
function reset(all) {
  if (confirm(t(all ? "删除本机所有联系人、通话记录和设备身份？此操作无法撤销。" : "更换本机号码和身份密钥？旧号码将永久失效，联系人和通话记录会保留。需要把新号码发给对方才能继续接听。"))) {
    resetDevice(all).catch(() => emit("notice", "重置失败"));
  }
}
</script>

<template>
  <div class="home" :data-line="line" @keydown.esc="open('')">
    <Diagnostics v-if="panel === '通话诊断'" v-show="idle" :idle="idle" @back="open('')" />
    <section v-else-if="panel" class="page sheet">
      <header><button @click="open('')">{{ t('返回') }}</button><b>{{ t(panel) }}</b><span/></header>
      <template v-if="panel === '本机号码' || panel === '通话详情'">
        <Avatar :seed="selected.fingerprint"/>
        <strong>{{ label(selected) }}</strong>
        <p v-if="nameOf(selected)" class="details">{{ group(selected.number) }}</p>
        <div v-if="selected.start" class="details">
          <p>{{ directionOf(selected) }} · {{ t(selected.result) }} · {{ duration(selected.seconds) }}</p>
          <p v-if="selected.fingerprint && selected.verified === false">{{ t('未完成通话身份验证') }}</p>
          {{ stamp(selected.start) }} – {{ stamp(selected.end) }}
        </div>
        <div v-if="selected.fingerprint" class="fingerprint">
          <small>{{ t('完整指纹 · 52 位') }}</small>
          <p class="fingerprint-value">{{ group(selected.fingerprint) }}</p>
          <button @click="copy(selected.fingerprint)"><svg aria-hidden="true"><use href="#copy"/></svg>{{ t('复制完整指纹') }}</button>
        </div>
        <button v-if="selected.number" @click="copy(selected.number)">{{ t('复制号码') }}</button>
        <template v-if="panel === '本机号码'">
          <button @click="open('通话诊断')">{{ t('通话诊断') }}</button>
          <hr/>
          <button class="red" @click="reset(false)">{{ t('更换本机号码') }}</button>
          <button class="red" @click="reset(true)">{{ t('删除全部本地数据') }}</button>
        </template>
        <template v-else>
          <button v-if="selected.number" @click="dial(selected)">{{ t('回拨') }}</button>
          <button v-if="selected.number" @click="open(nameOf(selected) ? '编辑备注' : '添加联系人', selected)">{{ t(nameOf(selected) ? '编辑备注' : '添加联系人') }}</button>
          <button class="red" @click="erase('calls', selected.id)">{{ t('删除记录') }}</button>
        </template>
      </template>
      <form v-else @submit.prevent="submit">
        <Avatar :seed="selected?.fingerprint || normalize(input)"/>
        <strong v-if="selected" class="contact-number">{{ group(selected.number) }}</strong>
        <input v-else v-model="input" class="phone-input" :aria-label="t('号码')" :placeholder="t('16 位号码')" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" :enterkeyhint="panel === '拨打号码' ? 'go' : 'next'"/>
        <input v-if="panel !== '拨打号码'" v-model="name" :placeholder="t('备注')" maxlength="40" :aria-label="t('备注')"/>
        <button class="action">{{ t(panel === '拨打号码' ? '呼叫' : '保存') }}</button>
        <details v-if="panel === '编辑备注' && selected.fingerprint" class="fingerprint">
          <summary>{{ t('核对身份指纹') }}</summary>
          <p class="fingerprint-value">{{ group(selected.fingerprint) }}</p>
          <button type="button" @click="copy(selected.fingerprint)">{{ t('复制完整指纹') }}</button>
        </details>
        <button v-if="panel === '编辑备注'" type="button" class="red" @click="erase('contacts', selected.number)">{{ t('删除联系人') }}</button>
      </form>
    </section>
    <section v-else-if="tab === 2" class="screen dial">
      <div class="self">
        <Avatar :seed="me?.fingerprint"/>
        <strong class="number">{{ group(me?.number) || '···· ···· ···· ····' }}</strong>
        <div class="identity-actions">
          <button :disabled="!me" @click="copy(me.number)"><svg aria-hidden="true"><use href="#copy"/></svg>{{ t('复制号码') }}</button>
          <button :disabled="!me" @click="open('本机号码', me)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 8a9 9 0 0 1 16 0M3 12v2m18-2v4M7 17c1-2 0-5 1-7a5 5 0 0 1 9 2c0 3 0 5-1 8M12 11c0 4 0 7-2 10"/></svg>
            {{ t('完整指纹') }}
          </button>
        </div>
        <small>{{ t(state) }}</small>
      </div>
      <div class="call-wrap">
        <button class="direct" :disabled="!supported || !me" @click="open('拨打号码')"><svg aria-hidden="true"><use href="#i-phone"/></svg>{{ t('拨打号码') }}</button>
        <button class="call" :disabled="!supported" @click="emit('invite')"><svg aria-hidden="true"><use href="#i-link"/></svg>{{ t('邀请通话') }}</button>
      </div>
    </section>
    <section v-else :key="tabs[tab]" class="page">
      <header><h1>{{ t(tabs[tab]) }}</h1>
        <button v-if="tab" class="plus" :aria-label="t('添加联系人')" @click="open('添加联系人')">＋</button>
        <button v-else-if="calls.length" @click="erase('calls')">{{ t('清空') }}</button>
      </header>
      <input v-if="tab" v-model="search" type="search" :placeholder="t('搜索')" :aria-label="t('搜索')"/>
      <p v-if="!visible.length" class="empty">{{ t(!tab ? '暂无通话记录' : search ? '无搜索结果' : '暂无联系人') }}</p>
      <div v-for="item in visible" :key="item.id || item.number" v-memo="[item, tab, swiped === item.id, label(item)]" class="row" @touchstart.passive="start = $event.touches[0]" @touchend.passive="swipe($event, item)">
        <button class="summary" @click="open(tab ? '编辑备注' : '通话详情', item)">
          <Avatar :seed="item.fingerprint || item.number"/><span><b :class="{red: !tab && !item.outgoing && item.result !== '已接通'}">{{ label(item) }}</b>
          <small v-if="tab">{{ group(item.number) }}</small>
          <small v-else>{{ directionOf(item) }} · {{ item.result === '已接通' ? duration(item.seconds) : t(item.result) }} · {{ stamp(item.start) }}</small></span>
        </button>
        <button v-if="item.id && swiped === item.id" class="delete" @click="erase('calls', item.id)">{{ t('删除') }}</button>
        <button v-else-if="item.number" :aria-label="t('呼叫') + ' ' + label(item)" @click="dial(item)"><svg><use href="#i-phone"/></svg></button>
      </div>
    </section>
    <nav v-if="!panel" :aria-label="t('电话')">
      <button v-for="(title,index) in tabs" :key="title" :aria-current="tab === index ? 'page' : null" @click="tab = index; swiped = null">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <g v-if="index === 0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></g>
          <use v-else-if="index === 1" href="#i-person"/>
          <circle v-for="dot in index === 2 ? 9 : 0" :key="dot" :cx="5+(dot-1)%3*7" :cy="5+Math.floor((dot-1)/3)*7" r="2.45" fill="currentColor"/>
        </svg>{{ t(title) }}
      </button>
    </nav>
    <svg class="sprite" aria-hidden="true"><symbol id="copy" viewBox="0 0 24 24"><g stroke="currentColor" stroke-width="1.8" fill="none"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 6V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1"/></g></symbol></svg>
  </div>
</template>
