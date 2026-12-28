<script setup>
import { computed } from "vue";
import { chinese, t } from "../shared/i18n.js";

const props = defineProps({ online: Number, muted: Boolean, peerMuted: Boolean, isHost: Boolean });
const onlineText = computed(() => [
  `${t('在线')} ${props.online}/2`,
  props.muted && t("自己已静音"),
  props.peerMuted && t("对方已静音")
].filter(Boolean).join(chinese ? "，" : ", "));
const onlineCount = computed(() => `${props.online}/2`);
const participants = computed(() => [
  {
    active: props.online >= 1,
    muted: props.isHost ? props.muted : props.peerMuted
  },
  {
    active: props.online >= 2,
    muted: props.isHost ? props.peerMuted : props.muted
  }
]);
</script>

<template>
  <div
    class="presence"
    :class="{ ready: online === 2 }"
    role="img"
    :aria-label="onlineText"
  >
    <template v-for="(person, index) in participants" :key="index">
      <span
        class="person"
        :class="{ active: person.active }"
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24"><use href="#i-person"></use></svg>
        <span v-if="person.muted" class="mute-mark">
          <svg viewBox="0 0 24 24"><use href="#i-mic-off"></use></svg>
        </span>
      </span>
      <span v-if="index === 0" class="bridge">
        <span class="online" aria-hidden="true">{{ onlineCount }}</span>
        <span class="line"></span>
      </span>
    </template>
  </div>
</template>
