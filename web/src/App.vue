<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { needRefresh, reloadNow } from './update'
import { uploadBusy } from './busyFlag'
import Photos from './Photos.vue'
import Binder from './Binder.vue'
import Deck from './Deck.vue'
import Admin from './Admin.vue'
import GridOverlay from './GridOverlay.vue'
import { t, usd, locale } from './i18n'
import { apiFetch, serverDown } from './http'
const gridUsed = ref('1')
const foundTiles = computed(() => results.value.map(r => r.tile))
const swipeMode = ref(localStorage.getItem('swipe') !== '0')
watch(swipeMode, v => localStorage.setItem('swipe', v ? '1' : '0'))
const skipQuiet = (r) => { r.skipped = true; return 0 }
const unskip = (r) => { r.skipped = false }
async function unadd(r) { if (r.addedId) await api('/api/collection/' + r.addedId, { method: 'DELETE' }); r.candidates = r.saved; r.done = false; r.addedId = null; await load() }
const tab = ref('scan'), queued = ref(0)
const waiting = ref([])   // photos that are scanned and still have cards to review (not the one on screen)
const qNow = ref(''), qMedian = ref(300), qFlash = ref(false)
async function pollQueue() {
  try {
    const all = (await api('/api/photos')).photos
    waiting.value = all.filter(p => p.status === 'done' && p.cards && p.handled < p.cards && p.id !== photoId.value).sort((x, y) => x.id - y.id).map(p => p.id)
    const ps = all.filter(p => ['queued', 'scanning'].includes(p.status))
    if (ps.length < queued.value) { qFlash.value = true; setTimeout(() => qFlash.value = false, 4000) }
    queued.value = ps.length
    qNow.value = ps.find(p => p.status === 'scanning')?.progress ?? ''
  } catch {}
}
const qEta = computed(() => { const s = queued.value * qMedian.value; return s >= 90 ? t('fab.eta_min', { n: Math.round(s / 60) }) : t('fab.eta_sec', { n: Math.round(s / 10) * 10 }) })
setInterval(pollQueue, 5000); pollQueue()
const window = globalThis
async function openNext() { const id = waiting.value[0]; if (id == null) return; try { await api('/api/photos/' + id + '/open', { method: 'POST' }); await openFromLibrary(); waiting.value = waiting.value.slice(1) } catch {} }
async function openFromLibrary() { tab.value = 'scan'; results.value = []; scanned.value = false; await restore(); reviewing.value = true; window.scrollTo({ top: 0, behavior: 'smooth' }) }
const items = ref([]), total = ref(0), results = ref([]), scanned = ref(false)
const busy = ref(false), error = ref('')
const reviewing = ref(false)
const pendingCount = computed(() => results.value.filter(r => !r.done && !r.skipped).length)
watch(busy, (b, was) => { if (was && !b && results.value.length) reviewing.value = true })
const viewTile = ref(null), viewGrid = ref('1')
async function openPhoto(id, tile = null) { viewTile.value = tile ?? null; viewGrid.value = '1'; viewPhoto.value = id; try { viewGrid.value = (await api('/api/photos/' + id + '/info')).grid ?? '1' } catch {} }
const hasPhoto = ref(false), photoV = ref(0), showPhoto = ref(false), toast = ref(null), adding = ref(''), photoId = ref(null), viewPhoto = ref(null)
// Layout of the photo: a binder page is cut into sections so every card is read at full detail
const grid = ref('auto')
const serverProgress = ref('')
// The last scan (results, scores, photo) is stored on the server, so every device and person sees the same one
const hydrate = (r, i) => ({ done: false, scores: {}, showAll: false, browse: null, ...r, key: i, verifying: false })
async function restore() {
  if (busy.value) return
  try {
    const d = await api('/api/last-scan')
    if (d.has_image && !hasPhoto.value) photoV.value++
    photoId.value = d.photo_id ?? photoId.value
    gridUsed.value = d.grid ?? '1'
    hasPhoto.value = d.has_image
    serverProgress.value = d.progress || ''
    setRemote(d.scanning, d.elapsed)
    if (d.error && !d.scanning) error.value = d.error
    if (d.results && !d.scanning) {
      const first = !results.value.length
      // Same scan already on screen (maybe mid-comparison)? Keep the local copy: replacing it would drop scores still being computed
      const sameScan = !first && results.value.length === d.results.length && results.value.every((r, i) => JSON.stringify(r.guess) === JSON.stringify(d.results[i].guess))
      if (!sameScan) { results.value = d.results.map(hydrate); scanned.value = true; if (first) autoCompare() }
    }
  } catch {}
}
// Someone else (or another device) may be scanning: show their progress and pick up the result when done
const remote = ref(false)
let poller
function setRemote(on, elapsedSec = 0) {
  if (on && !remote.value && !busy.value) { remote.value = true; results.value = []; scanned.value = false; startProgress(elapsedSec); poller = setInterval(restore, 3000) }
  else if (!on && remote.value) { remote.value = false; clearInterval(poller); stopProgress() }
}
let saveTimer
watch(results, () => {
  if (!scanned.value || busy.value) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => api('/api/last-scan', { method: 'PUT', body: JSON.stringify({ results: results.value, photo_id: photoId.value }) }).catch(() => {}), 800)
}, { deep: true })
async function clearScan() {
  results.value = []; scanned.value = false; hasPhoto.value = false
  try { await api('/api/last-scan', { method: 'DELETE' }) } catch {}
}
const stage = ref(''), elapsed = ref(0)
let ticker

// The server doesn't stream progress, so after the real first step (preparing the photo)
// the messages follow typical timing: model read first, then database lookup.
const STAGES = [
  [0, () => t('scan.stage_prepare')],
  [2, () => t('scan.stage_oak')],
  [5, () => t('scan.stage_reading')],
  [14, () => t('scan.stage_squint')],
  [25, () => t('scan.stage_slow')],
  [120, () => t('scan.stage_pokedex')],
  [300, () => t('scan.stage_pokedex_slow')],
]
function startProgress(offset = 0) {
  clearInterval(ticker)
  elapsed.value = offset; stage.value = STAGES[0][1]()
  const t0 = Date.now() - offset * 1000
  ticker = setInterval(() => {
    elapsed.value = Math.floor((Date.now() - t0) / 1000)
    stage.value = [...STAGES].reverse().find(([s]) => elapsed.value >= s)[1]()
  }, 500)
}
function stopProgress() { clearInterval(ticker) }

const api = async (url, opts) => {
  // Only declare JSON when there is a body: Fastify rejects an empty body sent as application/json (that broke DELETE)
  const r = await apiFetch(url, opts && { ...opts, headers: opts.body ? { 'content-type': 'application/json' } : {} })
  if (!r.ok) {
    const body = await r.text()
    let m = body; try { m = JSON.parse(body).message } catch {}
    throw new Error(m || t('common.request_failed', { status: r.status }))
  }
  return r.json()
}
async function load() { const d = await api('/api/collection'); items.value = d.items; total.value = d.total }

// Downscale to ~1600px (enough to read several cards) JPEG so uploads stay small and the vision model stays fast
// createImageBitmap fails on some formats/browsers, so fall back to an <img> element
async function decode(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }) } catch {}
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return img
  } finally { URL.revokeObjectURL(url) }
}
async function toBase64(file) {
  let img
  try { img = await decode(file) } catch {
    // Safari decodes HEIC natively; Chrome/Firefox/Edge don't, so convert it to JPEG first
    const isHeic = /hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)
    if (!isHeic) throw new Error(t('scan.err_read_image', { type: file.type || t('common.unknown_type') }))
    try {
      const { default: heic2any } = await import('heic2any')
      const out = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.9 })
      img = await decode(Array.isArray(out) ? out[0] : out)
    } catch {
      throw new Error(t('scan.err_heic'))
    }
  }
  const w = img.width || img.naturalWidth, h = img.height || img.naturalHeight
  const s = Math.min(1, 2400 / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.round(w * s); c.height = Math.round(h * s)
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.85).split(',')[1]
}
async function scan(e) {
  const file = e.target.files[0]; if (!file) return
  const image = await toBase64(file)
  const send = (force) => async () => {
    const d = await api('/api/scan', { method: 'POST', body: JSON.stringify({ image, grid: grid.value, force }) })
    if (!d.duplicate) return d
    const when = new Date(d.duplicate.uploaded).toLocaleString(locale.value)
    if (!confirm(t('scan.confirm_dup', { when, count: d.duplicate.added }))) { viewPhoto.value = d.duplicate.photo_id; throw new Error(t('scan.dup_skipped')) }
    return api('/api/scan', { method: 'POST', body: JSON.stringify({ image, grid: grid.value, force: true }) })
  }
  await runScan(send(false), e)
}
// Re-run identification on the saved photo without uploading it again
const rescan = (g) => runScan(() => api('/api/rescan', { method: 'POST', body: JSON.stringify({ grid: typeof g === 'string' ? g : grid.value }) }))
async function runScan(call, e) {
  let lost = false
  busy.value = true; error.value = ''; results.value = []; scanned.value = false
  startProgress()
  const pt = setInterval(() => api('/api/last-scan').then(d => { serverProgress.value = d.progress || '' }).catch(() => {}), 3000)
  try {
    const d = await call()
    hasPhoto.value = true; photoId.value = d.photo_id ?? photoId.value
    results.value = d.results.map(hydrate); scanned.value = true; photoV.value++
    autoCompare()
  } catch (err) {
    // A long scan outlives the connection (proxy/Safari idle timeout) but keeps running on the server: follow it by polling instead of failing
    if (err instanceof TypeError) { lost = true } else error.value = err.message
  } finally { clearInterval(pt); serverProgress.value = ''; stopProgress(); busy.value = false; if (e) e.target.value = '' }
  if (lost) { await new Promise(r => setTimeout(r, 1500)); await restore(); if (!remote.value && !results.value.length && !error.value) error.value = t('scan.err_lost') }
}
let toastTimer
function notify(text, bad) { toast.value = { text, bad }; clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.value = null, 6000) }
function showCollection() { toast.value = null; tab.value = 'binder'; globalThis.scrollTo(0, 0) }
async function add(r, c, variant, quiet) {
  adding.value = c.id + variant
  try {
    const d = await api('/api/collection', { method: 'POST', body: JSON.stringify({ card_id: c.id, variant, photo_id: photoId.value, tile: r.tile ?? null }) })
    r.saved = r.candidates; r.addedId = d.existing ? null : d.id; const nv = { name: c.name, variant }; r.done = d.existing ? t('scan.done_already', nv) : d.replaced ? t('scan.done_replaced', nv) : t('scan.done_added', nv); r.candidates = []; r.browse = null; await load()
    if (!quiet) notify(d.existing ? t('toast.already', nv) : d.replaced ? t('toast.replaced', nv) : t('toast.added', { ...nv, price: usd(d.market), total: usd(total.value) }))
  } catch (err) { notify(t('toast.add_failed', { error: err.message }), true) } finally { adding.value = '' }
}
// Candidates to show: scored by photo comparison once available, else by text match; weak ones collapsed
function visible(r) {
  const sc = (c) => (r.scores[c.id] ?? -1)
  const list = [...(r.browse ? r.browse.items : r.candidates)].sort((a, b) => sc(b) - sc(a) || (b.score ?? 0) - (a.score ?? 0))
  if (r.browse || r.showAll || !list.some(c => c.strong)) return list
  return list.filter(c => c.strong || sc(c) >= 50)
}
const hiddenCount = (r) => r.browse ? 0 : r.candidates.length - visible(r).length
// When several candidates are in the running, check them against the photo without being asked
let autoRunning = false
async function autoCompare() {
  if (autoRunning) return
  autoRunning = true
  try {
  for (const r of [...results.value]) {
    if (r.done || r.browse || !results.value.includes(r)) continue
    const list = visible(r)
    if (list.length >= 2 && !list.some(c => r.scores[c.id] != null)) await compareWithPhoto(r, list.slice(0, 3))
  }
  } finally { autoRunning = false }
}
// Photo check outcome for one result: which candidate we think it is, and which are clearly worse
// If any compared candidate couldn't be checked (data site error), don't crown or gray out anyone: the result would be unfair
const incomplete = (r) => visible(r).some(c => r.scores[c.id] === null)
const best = (r) => incomplete(r) ? -1 : Math.max(-1, ...visible(r).map(c => r.scores[c.id] ?? -1))
const isPick = (r, c) => best(r) >= 50 && r.scores[c.id] === best(r) && visible(r).filter(x => r.scores[x.id] === best(r)).length === 1
const isDim = (r, c) => r.scores[c.id] != null && best(r) >= 50 && r.scores[c.id] < best(r) - 15
async function compareWithPhoto(r, list, retry = false) {
  r.verifying = true
  try {
    const ids = list.filter(c => r.scores[c.id] === undefined || r.scores[c.id] === null).slice(0, 12).map(c => c.id)
    // up to 3 candidates per request, judged side by side against the photo
    for (let i = 0; i < ids.length; i += 3) {
      if (i > 0 && ids.slice(0, i).some(id => r.scores[id] >= 50)) break   // found a likely match; otherwise keep widening
      const chunk = ids.slice(i, i + 3)
      try {
        r.stage = t('scan.verify_step1')
        let d = await api('/api/verify', { method: 'POST', body: JSON.stringify({ ids: chunk, tile: r.tile, mode: 'text' }) })
        if (d.undecided) { r.stage = t('scan.verify_step2'); d = await api('/api/verify', { method: 'POST', body: JSON.stringify({ ids: chunk, tile: r.tile, mode: 'photo' }) }) }
        for (const id of chunk) r.scores[id] = d.scores[id] ?? null; r.how = d.how
        // a picture pick the printed text does not support is not trusted: it must also be among the better text matches
        if (d.how === 'photo') { const best = Math.max(0, ...list.map(c => c.score ?? 0)); for (const id of chunk) { const c = list.find(y => y.id === id); if (r.scores[id] >= 50 && (c?.score ?? 0) < best * 0.6) r.scores[id] = 30 } }
        if (chunk.some(id => r.scores[id] === null) && !retry) { chunk.forEach(id => { r.scores[id] = undefined }); r.verifying = false; r.stage = t('scan.verify_retry'); await new Promise(x => setTimeout(x, 4000)); return compareWithPhoto(r, list, true) } }
      catch (err) { error.value = err.message; break }
    }
  } catch (err) { error.value = err.message } finally { r.verifying = false; r.stage = '' }
}
async function openBrowse(r, name, page = 1) {
  r.browse = { name, page, items: r.browse?.items ?? [], hasMore: false, loading: true }
  try {
    const d = await api('/api/search?' + new URLSearchParams({ name, page }))
    r.browse = { name, page, items: d.items, hasMore: d.hasMore, total: d.total, loading: false }
  } catch (err) { error.value = err.message; r.browse.loading = false }
}
const unchecked = (r) => visible(r).filter(c => r.scores[c.id] === undefined || r.scores[c.id] === null).length
// Re-read just one card of the photo; the other cards keep their review state
const rescanning = ref(new Set())
async function rescanCard(r) {
  const id = photoId.value, tile = r.tile
  if (id == null || tile == null || rescanning.value.has(tile)) return
  rescanning.value = new Set([...rescanning.value, tile]); error.value = ''
  try {
    await api('/api/photos/' + id + '/rescan-card/' + tile, { method: 'POST' })
    for (let i = 0; i < 200; i++) {   // ~10 minutes at most
      await new Promise(res => setTimeout(res, 3000))
      const st = (await api('/api/photos')).photos.find(p => p.id === id)
      if (!st || st.status !== 'scanning') { if (st?.error) error.value = st.error; break }
    }
    const d = await api('/api/last-scan')
    if (d.photo_id === id && Array.isArray(d.results)) { results.value = d.results.map(hydrate); photoV.value++ ; autoCompare() }
  } catch (e) { error.value = e.message }
  finally { const n = new Set(rescanning.value); n.delete(tile); rescanning.value = n }
}
function skip(r) { results.value = results.value.filter(x => x !== r) }
async function remove(id) { await api('/api/collection/' + id, { method: 'DELETE' }); await load() }
// Apply a new version automatically, but never in the middle of a scan; the last scan is saved, so a reload loses nothing
watch([needRefresh, busy, reviewing, uploadBusy], ([n, b, rv, up]) => { if (n && !b && !rv && !up) reloadNow() })
const booting = ref(true)   // first load of the collection and the last scan: show a spinner instead of an empty page
onMounted(() => { api('/api/stats').then(s => { if (s.scans?.eta_s) qMedian.value = Number(s.scans.eta_s) }).catch(() => {}); Promise.allSettled([restore(), load()]).finally(() => { booting.value = false }); document.addEventListener('visibilitychange', () => { if (!document.hidden) { restore(); load() } }) })
</script>

<template>
  <main>
    <div v-if="serverDown" class="netdown" role="alert"><i class="spin"></i>{{ t('common.server_unavailable') }}</div>
    <header><h1>{{ t('app.title') }}</h1><span class="hval">{{ booting ? '…' : t('app.summary', { count: items.length, total: usd(total) }) }}</span></header>
    <Binder v-if="tab === 'binder'" :items="items" @remove="remove" @photo="openPhoto" @close="tab = 'scan'" />
    <Admin v-if="tab === 'admin'" @close="tab = 'scan'" />
    <Photos v-if="tab === 'photos'" :to-base64="toBase64" :grid="grid" @open="openFromLibrary" @close="tab = 'scan'" />
    <div v-show="tab === 'scan'">
    <label v-show="!(reviewing && swipeMode && results.length)" class="scan" :class="{ busy }">{{ busy ? t('scan.busy') : t('scan.button') }}
      <input type="file" accept="image/*" capture="environment" @change="scan" :disabled="busy || remote" hidden>
    </label>
    <div v-if="viewPhoto" class="lightbox" @click="viewPhoto = null"><GridOverlay :src="'/api/photos/' + viewPhoto + '/image?w=1600'" :grid="viewTile != null ? viewGrid : viewPhoto === photoId ? gridUsed : '1'" :found="viewTile != null ? [viewTile] : foundTiles" :solo="viewTile != null" /></div>
    <div v-if="busy || remote" class="progress" role="status" aria-live="polite">
      <div class="ball" aria-hidden="true"></div>
      <div><b>{{ serverProgress || stage }}</b><br><small>{{ t('scan.elapsed', { seconds: elapsed }) }}<template v-if="remote">{{ t('scan.remote') }}</template></small></div>
    </div>
    <div v-if="booting && !busy && !remote" class="progress" role="status" aria-live="polite"><div class="ball" aria-hidden="true"></div><div><b>{{ t('common.loading') }}</b></div></div>
    <p v-if="error" class="err">{{ error }}</p>
    <button v-if="!busy && waiting.length && !(scanned && results.length && pendingCount)" class="resume" @click="openNext">{{ t('scan.next_photo', { count: waiting.length }) }}</button>
    <button v-if="scanned && swipeMode && results.length && !reviewing && pendingCount && !busy" class="resume" @click="reviewing = true">{{ t('scan.resume', { count: pendingCount }) }}</button>
    <Deck v-if="scanned && swipeMode && results.length && reviewing" :results="results" :photo-id="photoId" :photo-v="photoV" :visible="visible" :is-pick="isPick" :best="best" :add-fn="add" :browse-fn="openBrowse" :skip-fn="skipQuiet" :unskip-fn="unskip" :unadd-fn="unadd" :usd="usd" :grid="gridUsed" :next-count="waiting.length" @next="openNext" @list="swipeMode = false" @close="reviewing = false" @rescan="rescan" @again="clearScan(); window.scrollTo(0, 0)" />
    <section v-if="scanned && !(swipeMode && results.length)">
      <h2>{{ t('scan.found', { count: results.length }) }} <button v-if="photoId" class="ghost" @click="viewPhoto = photoId">{{ t('scan.photo') }}</button> <button class="ghost" @click="swipeMode = true">{{ t('scan.swipe_view') }}</button> <button class="ghost" @click="clearScan">{{ t('scan.clear') }}</button></h2>
      <p v-if="!results.length">{{ t('scan.none_detected') }}</p>
      <div v-for="r in results" :key="r.key" class="found">
        <div class="found-head">
          <span>{{ t('common.read') }} <b>{{ r.guess.name || '?' }}</b> <small v-if="r.guess.number">#{{ r.guess.number }}</small></span>
          <span><button v-if="photoId != null && r.tile != null && !r.done" class="ghost" :disabled="rescanning.has(r.tile)" @click="rescanCard(r)">{{ rescanning.has(r.tile) ? t('scan.rescanning') : t('scan.rescan_card') }}</button> <button class="ghost" @click="skip(r)">{{ r.done ? t('scan.dismiss') : t('scan.skip') }}</button></span>
        </div>
        <details class="read"><summary>{{ t('scan.what_read') }}</summary>
          <template v-if="r.guess.set_total">{{ t('scan.read_number', { number: r.guess.number || '?', total: r.guess.set_total }) }} · </template>
          <template v-if="r.guess.set_name">{{ t('scan.read_set', { name: r.guess.set_name }) }} · </template>
          <template v-if="r.guess.hp">{{ t('common.hp', { hp: r.guess.hp }) }} · </template>
          <template v-if="r.guess.attacks?.length">{{ t('scan.read_attacks', { list: r.guess.attacks.join(', ') }) }} · </template>
          <template v-if="r.guess.artist">{{ t('scan.read_artist', { artist: r.guess.artist }) }}</template>
          <template v-if="!r.guess.set_total && !r.guess.set_name && !r.guess.hp && !r.guess.attacks?.length && !r.guess.artist">{{ t('scan.read_minimal') }}</template>
        </details>
        <p v-if="r.done" class="ok">✓ {{ r.done }}</p>
        <p v-else-if="r.error" class="err">{{ r.error }}</p>
        <p v-else-if="!r.candidates.length && !r.browse">{{ t('scan.no_match') }}</p>
        <template v-if="!r.done">
          <form v-if="r.browse" class="row" @submit.prevent="openBrowse(r, r.browse.name)">
            <input v-model="r.browse.name" :placeholder="t('scan.card_name')">
            <button>{{ t('scan.search') }}</button>
            <button type="button" class="ghost" @click="r.browse = null">{{ t('scan.back') }}</button>
          </form>
          <div class="row" v-if="r.candidates.length || r.browse">
            <small v-if="r.verifying" class="checking">⏳ {{ r.stage || t('scan.checking') }}</small>
            <button v-else-if="visible(r).some(c => r.scores[c.id] === null)" class="ghost" @click="compareWithPhoto(r, visible(r))">{{ t('scan.retry') }}</button>
            <details v-if="!r.browse" class="more"><summary>{{ t('scan.more_options') }}</summary>
              <button v-if="hiddenCount(r)" class="ghost" @click="r.showAll = true">{{ t('scan.show_other', { count: hiddenCount(r) }) }}</button>
              <button class="ghost" @click="openBrowse(r, r.guess.name || '')">{{ t('scan.browse_all') }}</button>
            </details>
          </div>
          <p v-else class="row"><button class="ghost" @click="openBrowse(r, r.guess.name || '')">{{ t('scan.search_by_name') }}</button></p>
          <p v-if="r.browse?.loading">{{ t('scan.loading') }}</p>
          <p v-else-if="r.browse && !r.browse.items.length">{{ t('scan.nothing_found') }}</p>
        </template>
        <div class="grid">
          <div v-for="c in visible(r)" :key="c.id" class="card" :class="{ dim: isDim(r, c), pick: isPick(r, c) }">
            <img :src="c.image" :alt="c.name">
            <b>{{ c.name }}</b><small>{{ c.set_name }} · {{ c.number }}<template v-if="c.set_total">/{{ c.set_total }}</template></small>
            <span v-if="isPick(r, c) || (c.strong && !r.verifying && !incomplete(r) && !Object.keys(r.scores).length)" class="badge hi" :title="r.scores[c.id] != null ? (r.how === 'text' ? t('scan.match_text', { pct: r.scores[c.id] }) : t('scan.match_photo', { pct: r.scores[c.id] })) : t('scan.best_text')">{{ t('scan.best') }}</span>
            <span v-else-if="r.scores[c.id] === null && !r.verifying" class="badge">{{ t('scan.cant_check') }}</span>
            <button v-for="(p, v) in c.prices" :key="v" :disabled="!!adding" @click="add(r, c, v)">
              {{ adding === c.id + v ? t('scan.adding') : t('scan.add_variant', { variant: v, price: usd(p.market) }) }}
            </button>
            <small v-if="!Object.keys(c.prices).length">{{ t('scan.no_price') }}</small>
          </div>
        </div>
        <div v-if="r.browse && !r.done" class="row">
          <button class="ghost" :disabled="r.browse.page <= 1 || r.browse.loading" @click="openBrowse(r, r.browse.name, r.browse.page - 1)">{{ t('scan.prev') }}</button>
          <small>{{ t('scan.page', { page: r.browse.page }) }}<template v-if="r.browse.total"> · {{ t('scan.total_cards', { count: r.browse.total }) }}</template></small>
          <button class="ghost" :disabled="!r.browse.hasMore || r.browse.loading" @click="openBrowse(r, r.browse.name, r.browse.page + 1)">{{ t('scan.next') }}</button>
        </div>
      </div>
    </section>
    </div>
  <div v-if="toast" class="toast" :class="{ bad: toast.bad }" role="status" @click="toast = null">{{ toast.text }}<button v-if="!toast.bad" @click.stop="showCollection">{{ t('toast.view') }}</button></div>
  </main>
  <button v-if="queued || qFlash" class="fq" :class="{ ok: !queued }" @click="tab = 'photos'; window.scrollTo(0, 0)" :aria-label="queued ? t('fab.aria_busy') : t('fab.aria_done')">
    <span class="ball mini" :class="{ still: !queued }" aria-hidden="true"></span>
    <span v-if="queued"><b>{{ t('fab.scanning', { count: queued }) }}</b><small>{{ t('fab.left', { status: qNow || t('fab.waiting'), eta: qEta }) }}</small></span>
    <span v-else><b>{{ t('fab.done') }}</b><small>{{ t('fab.tap') }}</small></span>
  </button>
  <nav class="tabs" :aria-label="t('nav.label')">
    <button v-for="[k, label] in [['scan', t('nav.scan')], ['photos', t('nav.photos')], ['binder', t('nav.binder')], ['admin', '⚙️']]" :key="k" :class="{ on: tab === k }" :aria-current="tab === k ? 'page' : undefined" @click="tab = k; window.scrollTo(0, 0)">{{ label }}<template v-if="k === 'photos' && queued"> <span class="qb">{{ queued }}</span></template></button>
  </nav>
</template>

<style>
.update{position:sticky;top:0;z-index:10;display:flex;justify-content:space-between;align-items:center;gap:12px;background:#1b7f3b;color:#fff;padding:10px 14px;border-radius:10px;margin-bottom:12px}.update button{background:#fff;color:#1b7f3b}
body{font-family:system-ui,sans-serif;margin:0;background:#f6f6f6}
header h1{margin:0}.resume{display:block;width:100%;background:#fff;color:#e3350d;border:2px solid #e3350d;padding:16px;font-size:1.15rem;border-radius:12px;margin:8px 0}
.fq{position:fixed;right:12px;bottom:calc(64px + env(safe-area-inset-bottom));z-index:45;display:flex;align-items:center;gap:10px;background:#222;color:#fff;border:2px solid #ffcb05;border-radius:99px;padding:8px 16px 8px 10px;box-shadow:0 4px 14px #0005;text-align:left}.fq small{display:block;color:#ddd;font-size:.8rem}.fq.ok{border-color:#1b7f3b;background:#1b7f3b}.ball.mini{width:30px;height:30px;border-width:3px}.ball.mini::after{width:9px;height:9px;margin:-4.5px;border-width:2px}.ball.still{animation:none}
main{max-width:900px;margin:auto;padding:8px 12px 90px}
.hval{font-weight:600;color:#444;font-size:.9rem;white-space:nowrap}
.more summary,.read summary{cursor:pointer;color:#555;font-size:.9rem}.more{width:100%}.more button{margin:6px 6px 0 0}.checking{color:#555}
.tabs{position:fixed;left:0;right:0;bottom:0;z-index:40;display:flex;background:#fff;border-top:1px solid #aaa;padding-bottom:env(safe-area-inset-bottom)}
.tabs button{flex:1;background:transparent;color:#444;border-radius:0;padding:14px 4px;font-size:1.05rem}
.qb{background:#e3350d;color:#fff;border-radius:99px;padding:1px 8px;font-size:.85rem}
.tabs button.on{color:#e3350d;font-weight:700;box-shadow:inset 0 3px 0 #e3350d}
header{display:flex;justify-content:space-between;align-items:center;gap:8px}header h1{font-size:1.1rem;margin:0}
.total{font-size:1.3rem;font-weight:600}
.scan{display:block;text-align:center;background:#e3350d;color:#fff;padding:36px 14px;border-radius:12px;font-size:1.5rem;margin:12px 0}
.scan.busy{background:#999}
.progress{display:flex;align-items:center;gap:16px;background:#fff;border-radius:12px;padding:16px;margin-bottom:16px}
.ball{width:48px;height:48px;border-radius:50%;flex:none;border:4px solid #222;box-sizing:border-box;
  background:linear-gradient(#e3350d 0 45%,#222 45% 55%,#fff 55%);position:relative;animation:spin 1s linear infinite,hop 1s ease-in-out infinite}
.ball::after{content:"";position:absolute;left:50%;top:50%;width:14px;height:14px;margin:-7px;border-radius:50%;background:#fff;border:3px solid #222;box-sizing:border-box}
@keyframes spin{to{rotate:360deg}}
@keyframes hop{50%{translate:0 -8px}}
@media (prefers-reduced-motion:reduce){.ball{animation:none}}
.found{background:#ececec;border-radius:12px;padding:10px;margin-bottom:14px}
.found-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.read{display:block;color:#555;margin-bottom:6px}.photo{display:flex;align-items:center;gap:12px;margin-bottom:8px}.photo img{height:90px;border-radius:8px;cursor:zoom-in}
.netdown{position:sticky;top:0;z-index:60;display:flex;align-items:center;gap:10px;background:#fff3cd;color:#664d03;border:1px solid #ffe69c;border-radius:10px;padding:10px 14px;margin-bottom:12px;font-size:.95rem}.netdown .spin{width:16px;height:16px;border:2px solid #664d0355;border-top-color:#664d03;border-radius:50%;animation:ndsp .8s linear infinite;flex:none}@keyframes ndsp{to{transform:rotate(360deg)}}
.lightbox{position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:50;display:flex;align-items:center;justify-content:center;overflow:auto}.lightbox img{max-width:100%;max-height:100%;object-fit:contain}
.row select{font-size:1rem;padding:8px;border-radius:8px}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.row input{flex:1;min-width:140px;padding:10px;font-size:1rem;border:1px solid #888;border-radius:8px}
.badge{font-size:.8rem;background:#ddd;border-radius:6px;padding:2px 6px;align-self:flex-start}.badge.hi{background:#1b7f3b;color:#fff}
button:disabled{opacity:.5}
.toast{position:fixed;left:12px;right:12px;bottom:76px;z-index:60;display:flex;justify-content:space-between;align-items:center;gap:12px;background:#1b7f3b;color:#fff;padding:14px 16px;border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,.3)}.toast.bad{background:#b3261e}.toast button{background:#fff;color:#1b7f3b}
.total{background:#fff;color:#222;border:1px solid #888;font-weight:600}
.ghost{background:transparent;color:#222;border:1px solid #888}.ok{color:#1b7f3b;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}
.card{background:#fff;border-radius:10px;padding:8px;display:flex;flex-direction:column;gap:4px}
.card img{width:100%}.card.dim{opacity:.45;filter:grayscale(.8)}.card.pick{outline:3px solid #1b7f3b}
button{padding:10px;border:0;border-radius:8px;background:#222;color:#fff;font-size:1rem}
ul{list-style:none;padding:0}
li{display:flex;align-items:center;gap:12px;background:#fff;border-radius:10px;padding:8px;margin-bottom:8px}
li img{height:70px}li span:nth-of-type(1){flex:1}
.price{font-weight:600}.err{color:#b00020}
</style>
