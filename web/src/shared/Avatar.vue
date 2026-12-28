<script setup>
import { computed } from "vue";
const props = defineProps({ seed: String });
const art = computed(() => {
  let hash = 0;
  for (const char of props.seed || "") hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  return { base: 'hsl(' + hue + ' 63% 90%)', ink: 'hsl(' + hue + ' 47% 46%)',
    tint: 'hsl(' + (hue + 42) + ' 65% 68%)', angle: (hash >>> 9) % 360, size: 16 + hash % 12 };
});
</script>
<template>
  <svg class="avatar" viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r="50" :fill="seed ? art.base : '#e9ecef'"/>
    <g v-if="seed" :transform="'rotate(' + art.angle + ' 50 50)'">
      <circle cx="30" cy="28" :r="art.size" :fill="art.tint"/>
      <path d="M-5 78Q38 8 82 71T110 120H-5Z" :fill="art.ink"/>
      <path d="M15 103Q55 72 57 53T103 18V103Z" :fill="art.tint" opacity=".86"/>
      <circle cx="65" cy="32" r="8" fill="white"/>
    </g>
    <use v-else href="#i-person" x="20" y="20" width="60" height="60" color="#99a1aa"/>
  </svg>
</template>
