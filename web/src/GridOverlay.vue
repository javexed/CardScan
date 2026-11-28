<script setup>
import { computed, ref, watch } from 'vue'
import { t } from './i18n'
const props = defineProps({ src: String, grid: String, found: Array, solo: Boolean })
const boxes = computed(() => props.grid?.startsWith('boxes:') ? JSON.parse(props.grid.slice(6)) : null)
const dims = computed(() => { const m = /^(\d)x(\d)$/.exec(props.grid ?? ''); return m ? [+m[1], +m[2]] : [1, 1] })
const ready = ref(false), failed = ref(false)
watch(() => props.src, () => { ready.value = false; failed.value = false })
const cells = computed(() => Array.from({ length: dims.value[0] * dims.value[1] }, (_, i) => ({ i, ok: props.found?.includes(i) })))
</script>
<template>
  <div class="go">
    <div v-if="!ready" class="wait" role="status"><i class="spin"></i><span>{{ failed ? t('common.photo_failed') : t('common.loading_photo') }}</span></div>
    <img :src="src" :alt="t('grid.alt')" draggable="false" :class="{ hid: !ready }" @load="ready = true" @error="failed = true">
    <div v-if="boxes && ready" class="cells free"><span v-for="(b, i) in boxes" :key="i" :class="found?.includes(i) ? 'ok' : solo ? 'none' : 'miss'" :style="{ left: b[0] * 100 + '%', top: b[1] * 100 + '%', width: (b[2] - b[0]) * 100 + '%', height: (b[3] - b[1]) * 100 + '%' }">{{ found?.includes(i) ? '' : '✗' }}</span></div>
    <div v-else-if="ready && dims[0] * dims[1] > 1" class="cells" :style="{ gridTemplateColumns: `repeat(${dims[1]}, 1fr)`, gridTemplateRows: `repeat(${dims[0]}, 1fr)` }">
      <span v-for="c in cells" :key="c.i" :class="c.ok ? 'ok' : solo ? 'none' : 'miss'">{{ c.ok || solo ? '' : '✗' }}</span>
    </div>
  </div>
</template>
<style scoped>
.go { position: relative; display: inline-block; max-width: 100%; line-height: 0 }
.go img { max-width: 100%; max-height: 60vh; display: block }
.wait { display: flex; flex-direction: column; align-items: center; gap: 12px; color: #fff; font: 500 1rem system-ui; padding: 48px 32px; line-height: 1.3 }
.spin { width: 32px; height: 32px; border: 3px solid #ffffff55; border-top-color: #fff; border-radius: 50%; animation: sp .8s linear infinite }
@keyframes sp { to { transform: rotate(360deg) } }
.go img.hid { position: absolute; opacity: 0; width: 1px; height: 1px }
.cells { position: absolute; inset: 0; display: grid; pointer-events: none }
.cells.free span { position: absolute; box-sizing: border-box }
.cells span { border: 2px solid #1b7f3bcc; display: flex; align-items: center; justify-content: center; color: #fff; font: 700 1.6rem system-ui }
.cells span.none { border: 0 }
.cells span.miss { border: 2px dashed #ff3b30; background: #ff3b3033 }
</style>
