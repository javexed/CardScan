<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { uploadBusy } from './busyFlag'
import { t, locale } from './i18n'
import { apiFetch } from './http'
const props = defineProps({ toBase64: Function, grid: String })
const emit = defineEmits(['open', 'close'])
const medianS = ref(90)
const photos = ref([]), msg = ref(''), uploading = ref(null), filter = ref('all'), loaded = ref(false), big = ref(null), bigReady = ref(false)
const CARD_LANGS = [['auto', t('photos.langAuto')], ['en', 'English'], ['fr', 'Français'], ['de', 'Deutsch'], ['ja', '日本語'], ['es', 'Español'], ['it', 'Italiano'], ['pt', 'Português']]
const cardLang = ref(localStorage.getItem('cardLang') || 'auto')
const setCardLang = () => localStorage.setItem('cardLang', cardLang.value)
let timer
async function call(url, opts) {
  const r = await apiFetch(url, opts && { ...opts, headers: opts.body ? { 'content-type': 'application/json' } : {} })
  const body = await r.text(); let j = {}; try { j = JSON.parse(body) } catch {}
  if (!r.ok) throw new Error(j.message || t('common.request_failed', { status: r.status }))
  return j
}
let msgIsError = false
async function load() { try { photos.value = (await call('/api/photos')).photos; loaded.value = true; if (msgIsError) { msg.value = ''; msgIsError = false } } catch (e) { msg.value = e.message; msgIsError = true } }
onMounted(() => { call('/api/stats').then(s => { if (s.scans?.median_s) medianS.value = Number(s.scans.median_s) }).catch(() => {}); load(); timer = setInterval(load, 3000) })
onBeforeUnmount(() => clearInterval(timer))

// Pick many photos at once: each is shrunk and queued; the server scans them one after another
async function upload(e) {
  const files = [...e.target.files]; e.target.value = ''
  let dup = 0, ok = 0, bad = 0
  uploadBusy.value = true
  for (let i = 0; i < files.length; i++) {
    uploading.value = t('photos.uploading', { n: i + 1, total: files.length })
    try {
      const d = await call('/api/photos', { method: 'POST', body: JSON.stringify({ image: await props.toBase64(files[i]), grid: props.grid, name: files[i].name, lang: cardLang.value }) })
      d.duplicate ? dup++ : ok++
    } catch { bad++ }
    await load()
  }
  uploading.value = null; uploadBusy.value = false
  msg.value = [ok && t('photos.queued', { count: ok }), dup && t('photos.dup', { count: dup }), bad && t('photos.failed', { count: bad })].filter(Boolean).join(' · ')
}
const label = (p) => {
  if (p.status === 'queued') return p.ahead ? t('photos.waiting_ahead', { count: p.ahead }) : t('photos.waiting')
  if (p.status === 'scanning') return p.progress || t('photos.scanning')
  if (p.status === 'error') return t('photos.scan_failed')
  if (p.cards == null) return t('photos.no_results')
  if (!p.cards) return t('photos.no_cards')
  return p.handled >= p.cards ? t('photos.reviewed') : t('photos.needs_review')
}
const state = (p) => p.status === 'done' && p.cards ? (p.handled >= p.cards ? 'reviewed' : 'review') : p.status === 'done' ? 'empty' : p.status
const counts = computed(() => ({ all: photos.value.length, review: photos.value.filter(p => state(p) === 'review').length, reviewed: photos.value.filter(p => state(p) === 'reviewed').length, busy: photos.value.filter(p => ['queued', 'scanning'].includes(p.status)).length, problem: photos.value.filter(p => ['error', 'empty'].includes(state(p))).length }))
const shown = computed(() => photos.value.filter(p => filter.value === 'all' || (filter.value === 'busy' ? ['queued', 'scanning'].includes(p.status) : filter.value === 'problem' ? ['error', 'empty'].includes(state(p)) : state(p) === filter.value)))
async function open(p) { try { await call(`/api/photos/${p.id}/open`, { method: 'POST' }); emit('open', p.id) } catch (e) { msg.value = e.message } }
const rv = ref({})   // bumped after a rotate so the thumbnail is fetched again
async function rotate(p) { try { await call(`/api/photos/${p.id}/rotate`, { method: 'POST', body: JSON.stringify({ deg: 90 }) }); rv.value = { ...rv.value, [p.id]: (rv.value[p.id] ?? 0) + 1 }; await load() } catch (e) { msg.value = e.message } }
async function rescan(p) { try { await call(`/api/photos/${p.id}/rescan`, { method: 'POST', body: JSON.stringify({ lang: cardLang.value }) }); await load() } catch (e) { msg.value = e.message } }
async function remove(p) {
  if (!confirm(p.added ? t('photos.confirm_delete_cards', { count: p.added }) : t('photos.confirm_delete'))) return
  try { await call(`/api/photos/${p.id}`, { method: 'DELETE' }); await load() } catch (e) { msg.value = e.message }
}
// Overall progress 0..1, computed and kept monotonic by the server
const frac = (p) => p.status !== 'scanning' ? 0 : Math.max(0.02, Number(p.pct) || 0)
const queue = computed(() => {
  const act = photos.value.filter(p => ['queued', 'scanning'].includes(p.status))
  if (!act.length) return null
  const cur = act.find(p => p.status === 'scanning')
  const left = act.reduce((s, p) => s + (p.status === 'scanning' ? 1 - frac(p) : 1), 0) * medianS.value
  return { n: act.length, cur, waiting: act.filter(p => p.status === 'queued').length, mins: Math.max(1, Math.round(left / 60)) }
})
const when = (d) => new Date(d).toLocaleString(locale.value, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
</script>

<template>
  <section class="photos">
    <h2>{{ t('photos.title') }} <button class="ghost" @click="emit('close')">{{ t('common.close') }}</button></h2>
    <label class="cardlang">{{ t('photos.cardLang') }} <select v-model="cardLang" @change="setCardLang"><option v-for="[c, n] in CARD_LANGS" :key="c" :value="c">{{ n }}</option></select></label>
    <label class="scan" :class="{ busy: uploading }">{{ uploading || t('photos.add') }}
      <input type="file" accept="image/*" multiple @change="upload" :disabled="!!uploading" hidden>
    </label>
    <p v-if="msg" class="ok">{{ msg }}</p>
    <div v-if="queue" class="qbanner" role="status" aria-live="polite">
      <b>{{ t('photos.queue', { count: queue.n }) }}</b> · {{ t('photos.about_left', { mins: queue.mins }) }}
      <div v-if="queue.cur" class="bar"><i :style="{ width: Math.round(frac(queue.cur) * 100) + '%' }"></i></div>
      <small>{{ t('photos.now', { id: queue.cur?.id ?? '…', progress: queue.cur?.progress || t('photos.starting') }) }}<template v-if="queue.waiting"> · {{ t('photos.waiting_count', { count: queue.waiting }) }}</template></small>
    </div>
    <div class="chips">
      <button v-for="[k, label] in [['all', t('photos.filter_all')], ['review', t('photos.filter_review')]]" :key="k" :class="['chip', { on: filter === k }]" @click="filter = k">{{ label }} ({{ counts[k] }})</button>
    </div>
    <p v-if="!loaded" class="read" role="status">{{ t('common.loading') }}</p>
    <p v-if="loaded && !shown.length" class="read">{{ filter === 'all' ? t('photos.empty_all') : t('photos.empty') }}</p>
    <div v-for="p in shown" :key="p.id" class="prow">
      <img :src="`/api/photos/${p.id}/thumb?r=${rv[p.id] ?? 0}`" :alt="t('photos.alt', { id: p.id })" loading="lazy" @click="big = p.id; bigReady = false">
      <div class="pinfo">
        <b>{{ t('photos.photo_n', { id: p.id }) }}</b> <small>{{ when(p.created_at) }}<template v-if="p.name"> · {{ p.name }}</template></small>
        <span class="badge" :class="{ hi: state(p) === 'reviewed' }">{{ label(p) }}</span>
        <div v-if="p.status === 'scanning'" class="bar"><i :style="{ width: Math.round(frac(p) * 100) + '%' }"></i></div>
        <small v-if="p.cards">{{ t('photos.cards_line', { count: p.cards, handled: p.handled, added: p.added }) }}</small>
        <small v-if="p.error" class="err">{{ p.error }}</small>
        <div class="row">
          <button v-if="p.status === 'done' && p.cards != null" @click="open(p)">{{ state(p) === 'reviewed' ? t('photos.view') : t('photos.review') }}</button>
          <button v-if="p.status === 'scanning' && p.cards" @click="open(p)">{{ t('photos.review_ready', { count: p.cards }) }}</button>
          <button class="ghost" v-if="p.status !== 'scanning'" @click="rotate(p)">↻ {{ t('photos.rotate') }}</button>
          <button class="ghost" v-if="p.status !== 'scanning'" @click="rescan(p)">{{ t('photos.rescan') }}</button>
          <button class="ghost" v-if="p.status !== 'scanning'" @click="remove(p)">{{ t('photos.delete') }}</button>
        </div>
      </div>
    </div>
  <div v-if="big" class="lightbox" @click="big = null"><span v-if="!bigReady" class="wait"><i class="spin"></i>{{ t('common.loading_photo') }}</span><img v-show="bigReady" :src="`/api/photos/${big}/image?orig=1&w=1600&r=${rv[big] ?? 0}`" :alt="t('photos.big_alt')" @load="bigReady = true" @error="bigReady = true"><small>{{ t('common.tap_close') }}</small></div>
  </section>
</template>

<style scoped>
.photos { margin-top: 1rem }
.chips { display: flex; gap: .4rem; flex-wrap: wrap; margin: .6rem 0 }
.chip { background: transparent; border: 1px solid #8884; border-radius: 99px; padding: .35rem .8rem; color: inherit }
.chip.on { background: #3b82f6; color: #fff; border-color: #3b82f6 }
.prow { display: flex; gap: .8rem; padding: .7rem 0; border-top: 1px solid #8883 }
.prow img { width: 140px; height: 140px; object-fit: cover; border-radius: 8px; flex: none; cursor: pointer }
.qbanner { background: #fff; border-radius: 12px; padding: 12px; margin: .6rem 0; display: flex; flex-direction: column; gap: .35rem }
.bar { height: 8px; background: #ddd; border-radius: 99px; overflow: hidden }
.bar i { display: block; height: 100%; background: #e3350d; transition: width .6s }
.pinfo { display: flex; flex-direction: column; gap: .25rem; min-width: 0 }
.lightbox { position: fixed; inset: 0; background: #000e; z-index: 50; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .5rem; padding: 8px }
.lightbox img { max-width: 100%; max-height: calc(100% - 2rem); object-fit: contain }
.lightbox small { color: #fff9 }
.lightbox .wait { display: flex; flex-direction: column; align-items: center; gap: 12px; color: #fff }
.lightbox .spin { width: 32px; height: 32px; border: 3px solid #ffffff55; border-top-color: #fff; border-radius: 50%; animation: sp .8s linear infinite }
@keyframes sp { to { transform: rotate(360deg) } }
</style>
