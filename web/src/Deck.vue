<script setup>
import { ref, computed, watch } from 'vue'
import GridOverlay from './GridOverlay.vue'
import { t } from './i18n'
const props = defineProps({ results: Array, photoId: Number, photoV: Number, visible: Function, isPick: Function, best: Function, addFn: Function, browseFn: Function, skipFn: Function, unskipFn: Function, unaddFn: Function, usd: Function, grid: String, nextCount: Number })
const emit = defineEmits(['list', 'again', 'rescan', 'close', 'next'])

const showMap = ref(true), showMore = ref(false)
const cellCount = computed(() => { if (props.grid?.startsWith('boxes:')) return JSON.parse(props.grid.slice(6)).length; const m = /^(\d)x(\d)$/.exec(props.grid ?? ''); return m ? m[1] * m[2] : 1 })
const foundIdx = computed(() => props.results.map(r => r.tile))
const missing = computed(() => cellCount.value - new Set(foundIdx.value).size)
const hist = ref([])
const added = ref([]), streak = ref(0), idx = ref({}), busy = ref(false)
const reveal = ref(null), pop = ref(null)
const pending = computed(() => props.results.filter(r => !r.done && !r.skipped))
const skippedList = computed(() => props.results.filter(r => r.skipped && !r.done))
const showSkipped = ref(false)
const restore = (r) => { props.unskipFn(r); idx.value = { ...idx.value, [r.key]: 0 }; if (!skippedList.value.length) showSkipped.value = false }
const total = computed(() => props.results.length)
const doneCount = computed(() => props.results.filter(r => r.done).length)
const cur = computed(() => pending.value[0])
const cands = computed(() => cur.value ? props.visible(cur.value) : [])
const i = computed(() => (cur.value ? idx.value[cur.value.key] ?? 0 : 0))
const card = computed(() => cands.value[i.value])
const variants = computed(() => Object.keys(card.value?.prices ?? {}))
const variant = ref('normal')
const q = ref(''), searching = ref(false)
const unsure = (r) => r.reviewWhy ? t('deck.unsure_why', { why: r.reviewWhy }) : r.disagree ? t('deck.unsure_disagree', { read: r.disagree[0], look: r.disagree[1] }) : t('deck.unsure_plain')
const variantLabel = (v) => v === 'holofoil' ? t('deck.variant_holofoil') : v === 'reverseHolofoil' ? t('deck.variant_reverse') : v === 'normal' ? t('deck.variant_normal') : v
async function search() { const r = cur.value; if (!r || !q.value.trim()) return; searching.value = true; try { await props.browseFn(r, q.value.trim()); idx.value = { ...idx.value, [r.key]: 0 } } finally { searching.value = false } }
function unsearch() { const r = cur.value; if (!r) return; r.browse = null; q.value = ''; idx.value = { ...idx.value, [r.key]: 0 } }
const zoom = ref(false)   // tap a picture: both large, side by side
const picking = ref(false)   // several versions exist: Add opens an overlay to choose one
const choose = async (v) => { variant.value = v; picking.value = false; await addCur(true) }
watch(card, (c) => { picking.value = false; const v = Object.keys(c?.prices ?? {}); variant.value = v.includes('normal') ? 'normal' : v[0] ?? 'normal' }, { immediate: true })
const price = (c, v) => c?.prices?.[v]?.market ?? null

// "Sure" = the photo check crowned a single winner, or the text match is strong and nothing contradicts it
const sureCard = (r) => {
  const l = props.visible(r)
  return l.find(c => props.isPick(r, c)) ?? (!Object.keys(r.scores ?? {}).length && l[0]?.strong && l.filter(c => c.strong).length === 1 ? l[0] : null)
}
const sure = computed(() => pending.value.filter(r => { const c = sureCard(r); return c && Object.keys(c.prices ?? {}).length <= 1 }))   // cards with several versions always need a choice
const checking = computed(() => pending.value.some(r => r.verifying))
const defVariant = (c) => { const v = Object.keys(c.prices ?? {}); return v.includes('normal') ? 'normal' : v[0] ?? 'normal' }

async function commit(r, c, v) {
  await props.addFn(r, c, v, true)
  if (!r.done) return false
  const p = price(c, v)
  added.value.push({ name: c.name, price: p ?? 0, image: c.image })
  hist.value.push({ kind: 'add', r })
  streak.value++
  if (p >= 5) reveal.value = { c, p }
  else { pop.value = { text: `+ ${props.usd(p)}`, k: Date.now() }; setTimeout(() => { if (pop.value && Date.now() - pop.value.k > 900) pop.value = null }, 1000) }
  return true
}
async function addCur(chosen) { if (busy.value || !card.value) return
  if (variants.value.length > 1 && chosen !== true) { picking.value = true; return }
  busy.value = true; try { await commit(cur.value, card.value, variant.value) } finally { busy.value = false } }
function next() { if (cur.value) idx.value = { ...idx.value, [cur.value.key]: i.value + 1 }; streak.value = 0 }
function skip() { if (!cur.value) return; const r = cur.value; streak.value = 0; hist.value.push({ kind: 'skip', r, i: props.skipFn(r) }) }
async function undo() {
  const h = hist.value.pop(); if (!h || busy.value) return
  busy.value = true; reveal.value = null
  try {
    if (h.kind === 'skip') { props.unskipFn(h.r) }
    else { await props.unaddFn(h.r); added.value.pop(); streak.value = Math.max(0, streak.value - 1) }
    idx.value = { ...idx.value, [h.r.key]: 0 }
  } catch { hist.value.push(h) } finally { busy.value = false }
}
async function addSure() {
  busy.value = true
  try { for (const r of [...sure.value]) { const c = sureCard(r); if (c) await commit(r, c, defVariant(c)) ; reveal.value = null } } finally { busy.value = false }
}

// swipe: right = add, left = next candidate, up = skip
const drag = ref({ x: 0, y: 0, on: false })
let sx = 0, sy = 0
function down(e) { if (e.target.closest('button,select')) return; sx = e.clientX; sy = e.clientY; drag.value = { x: 0, y: 0, on: true }; e.currentTarget.setPointerCapture(e.pointerId) }
function move(e) { if (drag.value.on) drag.value = { x: e.clientX - sx, y: e.clientY - sy, on: true } }
function up() {
  const { x, y } = drag.value; drag.value = { x: 0, y: 0, on: false }
  if (Math.abs(x) < 90 && y > -90) return
  if (y < -90 && Math.abs(y) > Math.abs(x)) skip()
  else if (x > 90) addCur()
  else if (x < -90) next()
}
const hint = computed(() => { const { x, y } = drag.value; return y < -50 && Math.abs(y) > Math.abs(x) ? 'skip' : x > 50 ? 'add' : x < -50 ? 'next' : '' })
const style = computed(() => drag.value.on ? { transform: `translate(${drag.value.x}px, ${drag.value.y}px) rotate(${drag.value.x / 25}deg)`, transition: 'none' } : {})
const sum = computed(() => added.value.reduce((s, a) => s + a.price, 0))
const bestFind = computed(() => added.value.slice().sort((a, b) => b.price - a.price)[0])
const photoSrc = computed(() => cur.value && Number.isInteger(cur.value.tile) ? `/api/last-scan/tile/${cur.value.tile}?v=${props.photoV}&p=${props.photoId}` : `/api/last-scan/image?v=${props.photoV}`)
const reset = () => { hist.value = []; added.value = []; streak.value = 0; idx.value = {}; emit('again') }
</script>

<template>
  <section class="deck">
    <div class="dtop">
      <b>{{ t('deck.matched', { done: doneCount, total }) }}</b>
      <span v-if="streak >= 2" class="streak">{{ t('deck.streak', { count: streak }) }}</span>
      <button class="ghost" :disabled="!hist.length || busy" @click="undo">{{ t('deck.undo') }}</button><button class="ghost" @click="emit('close')">{{ t('deck.later') }}</button>
    </div>
    <p v-if="skippedList.length" class="read"><button class="ghost" @click="showSkipped = !showSkipped">{{ t('deck.skipped', { count: skippedList.length }) }}</button></p>
    <div v-if="showSkipped" class="skipped">
      <div v-for="r in skippedList" :key="r.key" class="row"><span>{{ r.guess?.name || t('deck.unknown') }} <small v-if="r.guess?.number">#{{ r.guess.number }}</small></span> <button class="ghost" @click="restore(r)">{{ t('deck.review') }}</button></div>
    </div>
    <div class="dbar"><i :style="{ width: (total ? doneCount / total * 100 : 0) + '%' }"></i></div>

    <p class="read"><b v-if="cellCount > 1">{{ t('deck.read_cells', { found: cellCount - missing, total: cellCount }) }}</b> <button class="ghost" @click="showMore = !showMore">{{ t('deck.more') }}</button></p>
    <div v-if="showMore" class="map">
      <p class="read"><template v-if="missing"> — <span class="redt">{{ t('deck.empty', { count: missing }) }}</span> {{ t('deck.not_right') }}</template>
        <button class="ghost" @click="showMap = !showMap">{{ showMap ? t('deck.hide_map') : t('deck.show_map') }}</button><button v-if="missing" class="ghost" @click="emit('rescan')">{{ t('deck.rescan') }}</button></p>
      <p class="read">{{ t('deck.wrong_layout') }} <button class="ghost" @click="emit('rescan', 'auto')">{{ t('deck.auto') }}</button> <button v-for="g in ['2x2', '3x3', '3x4', '4x3']" :key="g" class="ghost"  @click="emit('rescan', g)">{{ g.replace('x', '×') }}</button> <small>{{ t('deck.rows_cols') }}</small></p>
      <GridOverlay v-if="showMap" :src="'/api/last-scan/image?v=' + photoV" :grid="grid" :found="foundIdx" />
    </div>
    <div v-if="sure.length && pending.length" class="sure">
      <span><b>{{ t('deck.sure', { count: sure.length }) }}</b>{{ sure.length < pending.length ? t('deck.need_look', { count: pending.length - sure.length }) : '' }}</span>
      <button :disabled="busy || checking" @click="addSure">{{ t('deck.add_sure', { count: sure.length }) }}</button>
    </div>
    <p v-if="checking" class="read">{{ t('deck.still_checking') }}</p>

    <template v-if="cur">
      <p class="read">{{ t('deck.swipe_hint') }}</p>
      <div class="swipe" :class="hint" :style="style" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up">
        <span class="tag add">{{ t('deck.tag_add') }}</span><span class="tag next">{{ t('deck.tag_next') }}</span><span class="tag skip">{{ t('deck.tag_skip') }}</span>
        <div class="pair">
          <figure><img :src="photoSrc" :alt="t('deck.photo_alt')" draggable="false" @click="zoom = true"><figcaption>{{ t('deck.your_photo') }}</figcaption></figure>
          <figure v-if="card"><img :src="card.image" :alt="card.name" draggable="false" @click="zoom = true"><figcaption>{{ card.name }}<br>{{ card.set_name }} · {{ card.number }}<template v-if="card.set_total">/{{ card.set_total }}</template></figcaption></figure>
          <figure v-else class="none"><div>{{ t('deck.no_more') }}</div></figure>
        </div>
        <p v-if="card && props.isPick(cur, card)" class="best">{{ t('deck.best') }}</p>
        <small v-if="cur.review" class="review">{{ unsure(cur) }}</small>
        <small class="read">{{ t('deck.read', { name: cur.guess.name || '?' }) }}<template v-if="cur.guess.hp"> · {{ t('common.hp', { hp: cur.guess.hp }) }}</template><template v-if="cur.guess.attacks?.length"> · {{ cur.guess.attacks.join(', ') }}</template></small>
      </div>
      <div v-if="zoom" class="zoomov" @click="zoom = false"><img :src="photoSrc" :alt="t('deck.zoom_alt')"><img v-if="card" :src="card.image" :alt="card.name"><small>{{ t('common.tap_close') }}</small></div>
      <div v-if="picking" class="pickov" @click.self="picking = false">
        <div class="pickbox"><p>{{ t('deck.pick_title') }}</p>
          <button v-for="v in variants" :key="v" @click="choose(v)"><span>{{ variantLabel(v) }}</span><small>{{ usd(price(card, v)) }}</small></button>
          <button class="ghost" @click="picking = false">{{ t('common.cancel') }}</button></div></div>
      <div class="dbtns">
        <button class="skipb" @click="skip">{{ t('deck.skip_btn') }}</button>
        <button class="nextb" :disabled="!card" @click="next">{{ t('deck.not_this') }}</button>
        <button class="addb" :disabled="busy || !card" @click="addCur()">{{ busy ? t('deck.adding') : card && variants.length < 2 ? t('deck.add_price', { price: usd(price(card, variant)) }) : t('deck.add') }}</button>
      </div>
      <form class="row finder" @submit.prevent="search"><input v-model="q" :placeholder="t('deck.search_ph')" enterkeyhint="search"><button :disabled="searching || !q.trim()">{{ searching ? '…' : t('deck.search_btn') }}</button><button v-if="cur.browse" type="button" class="ghost" @click="unsearch">{{ t('deck.back_matches') }}</button></form>
      <p v-if="!card" class="row"><button class="ghost" @click="emit('list')">{{ t('deck.browse_list') }}</button></p>
    </template>

    <div v-else-if="total" class="finish">
      <h2>{{ t('deck.done_title') }}</h2>
      <p><b>{{ t('deck.added', { count: added.length }) }}</b> · <b>{{ usd(sum) }}</b><template v-if="skippedList.length"> · {{ t('deck.n_skipped', { count: skippedList.length }) }}</template></p>
      <div v-if="bestFind" class="bestfind"><img :src="bestFind.image" :alt="bestFind.name"><div>{{ t('deck.best_find') }}<br><b>{{ bestFind.name }}</b><br>{{ usd(bestFind.price) }}</div></div>
      <p><button class="ghost" :disabled="!hist.length || busy" @click="undo">{{ t('deck.undo_last') }}</button></p>
      <button v-if="nextCount" @click="emit('next')">{{ t('deck.next_photo', { count: nextCount }) }}</button>
      <button :class="{ ghost: nextCount }" @click="reset">{{ t('deck.scan_another') }}</button>
    </div>

    <div v-if="reveal" class="reveal" @click="reveal = null"><div class="flip"><img :src="reveal.c.image" :alt="reveal.c.name"></div><h3>{{ t('deck.great_find', { price: usd(reveal.p) }) }}</h3><small>{{ t('deck.tap_continue', { name: reveal.c.name }) }}</small></div>
    <div v-if="pop" :key="pop.k" class="pop">{{ pop.text }}</div>
  </section>
</template>

<style scoped>
.deck { margin-top: .8rem }
.dtop { display: flex; justify-content: space-between; align-items: center; gap: .5rem }
.streak { color: #e3350d; font-weight: 700 }
.dbar { height: 10px; background: #ddd; border-radius: 99px; overflow: hidden; margin: .4rem 0 .8rem }
.dbar i { display: block; height: 100%; background: linear-gradient(90deg, #e3350d, #ffcb05); transition: width .4s }
.map { text-align: center; margin-bottom: .6rem } .redt { color: #d70015 }
.chips { display: flex; gap: .5rem; flex-wrap: wrap; margin-top: .7rem } .chips button { flex: 1 1 100px; display: flex; flex-direction: column; align-items: center; padding: 12px 8px; background: #fff; color: #222; border: 2px solid #bbb } .chips button.on { border-color: #e3350d; background: #fff0ec; font-weight: 700 } .chips small { color: #444 }
.sure { display: flex; justify-content: space-between; align-items: center; gap: .6rem; background: #e7f6ec; border: 1px solid #1b7f3b66; border-radius: 12px; padding: 10px 12px; margin-bottom: .6rem; flex-wrap: wrap }
.review { display: block; background: #fff4d6; border: 1px solid #c9951a66; border-radius: 8px; padding: 4px 8px; margin: 4px 0; color: #6b4a00 }
.pickhint { margin: .5rem 0 0; font-weight: 600; color: #555 } .nudge { animation: shake .35s } .pickhint.nudge { color: #b3261e }
@keyframes shake { 25% { transform: translateX(-6px) } 75% { transform: translateX(6px) } }
.chips.nudge button:not(.on) { border-color: #b3261e }
.sure button { background: #1b7f3b }
.swipe { position: relative; background: #fff; border-radius: 16px; padding: 12px; box-shadow: 0 6px 20px #0003; touch-action: none; user-select: none; transition: transform .2s }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 10px }
figure { margin: 0; text-align: center }
figure img { width: 100%; border-radius: 8px; max-height: 46vh; object-fit: contain; background: #eee; pointer-events: none }
figcaption { font-size: .85rem; color: #444; margin-top: 4px }
.none { display: flex; align-items: center; justify-content: center; background: #eee; border-radius: 8px; color: #666; min-height: 160px }
.best { color: #1b7f3b; font-weight: 700; margin: .5rem 0 0; text-align: center }
.tag { position: absolute; top: 12px; font-weight: 800; font-size: 1.4rem; padding: 2px 12px; border: 3px solid; border-radius: 8px; opacity: 0; z-index: 2; background: #fffd }
.tag.add { left: 12px; color: #1b7f3b; transform: rotate(-12deg) } .tag.next { right: 12px; color: #b00020; transform: rotate(12deg) } .tag.skip { left: 40%; color: #555 }
.swipe.add .tag.add, .swipe.next .tag.next, .swipe.skip .tag.skip { opacity: 1 }
.dbtns { display: flex; gap: .6rem; margin-top: .8rem }
.dbtns button { flex: 1; padding: 16px 6px; font-size: 1.1rem }
.finder { display: flex; gap: .5rem; margin-top: .8rem } .finder input { flex: 1; padding: 12px; font-size: 1rem; border: 2px solid #bbb; border-radius: 10px }
.zoomov { position: fixed; inset: 0; background: rgba(0,0,0,.88); z-index: 60; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: center; padding: 12px } .zoomov img { max-width: 48%; max-height: 88vh; object-fit: contain; border-radius: 10px } .zoomov small { position: absolute; bottom: 8px; color: #ddd }
@media (max-width: 600px) { .zoomov img { max-width: 100%; max-height: 44vh } }
.pickov { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: flex; align-items: center; justify-content: center; z-index: 50; padding: 1rem } .pickbox { background: #fff; border-radius: 16px; padding: 18px; width: min(380px, 100%); display: flex; flex-direction: column; gap: .6rem } .pickbox p { margin: 0; font-weight: 700; font-size: 1.1rem; color: #222 } .pickbox button { display: flex; justify-content: space-between; padding: 16px; font-size: 1.05rem; background: #fff; color: #222; border: 2px solid #bbb; border-radius: 12px } .pickbox small { color: #444 }
.addb { background: #1b7f3b; flex: 2 !important } .nextb { background: #b00020 } .skipb { background: #666 }
.finish { text-align: center; background: #fff; border-radius: 16px; padding: 20px }
.bestfind { display: flex; align-items: center; justify-content: center; gap: 14px; margin: 12px 0 }
.bestfind img { height: 150px; border-radius: 8px }
.reveal { position: fixed; inset: 0; z-index: 80; background: radial-gradient(#ffcb05cc, #000d 70%); display: flex; flex-direction: column; align-items: center; justify-content: center; color: #fff; gap: .5rem }
.flip { perspective: 800px } .flip img { height: 55vh; border-radius: 12px; animation: flip .9s ease-out; box-shadow: 0 0 40px #ffcb05 }
@keyframes flip { from { transform: rotateY(180deg) scale(.6); opacity: 0 } to { transform: none; opacity: 1 } }
.pop { position: fixed; left: 50%; bottom: 120px; z-index: 70; background: #1b7f3b; color: #fff; padding: 8px 18px; border-radius: 99px; font-weight: 700; animation: pop 1s ease-out forwards }
@keyframes pop { from { transform: translate(-50%, 10px); opacity: 0 } 20% { opacity: 1 } to { transform: translate(-50%, -40px); opacity: 0 } }
@media (prefers-reduced-motion: reduce) { .flip img, .pop { animation: none } }
</style>
