<script setup>
import { ref, computed, watch } from 'vue'
import { t, usd, locale } from './i18n'
const props = defineProps({ items: Array })
const emit = defineEmits(['remove', 'photo', 'close'])
const open = ref(false)
const q = ref(''), sort = ref('value-desc'), set = ref(''), variant = ref(''), view = ref('binder'), page = ref(0), sel = ref(null)
const worth = (i) => (Number(i.price) || 0) * i.qty
const nActive = computed(() => (set.value ? 1 : 0) + (variant.value ? 1 : 0) + (sort.value !== "value-desc" ? 1 : 0))
const sets = computed(() => [...new Set(props.items.map(i => i.set_name))].sort())
const variants = computed(() => [...new Set(props.items.map(i => i.variant))].sort())
const SORTS = {
  'value-desc': (a, b) => (Number(b.price) || 0) - (Number(a.price) || 0),
  'value-asc': (a, b) => (Number(a.price) || 0) - (Number(b.price) || 0),
  'name': (a, b) => a.name.localeCompare(b.name),
  'set': (a, b) => a.set_name.localeCompare(b.set_name) || (parseInt(a.number) || 0) - (parseInt(b.number) || 0),
  'new': (a, b) => new Date(b.added_at) - new Date(a.added_at),
  'old': (a, b) => new Date(a.added_at) - new Date(b.added_at),
}
const list = computed(() => {
  const term = q.value.trim().toLowerCase()
  return props.items
    .filter(i => (!set.value || i.set_name === set.value) && (!variant.value || i.variant === variant.value) &&
      (!term || [i.name, i.set_name, i.number, i.artist, i.series].some(x => String(x ?? '').toLowerCase().includes(term))))
    .sort(SORTS[sort.value])
})
const sum = computed(() => list.value.reduce((s, i) => s + worth(i), 0))
const pages = computed(() => Math.max(1, Math.ceil(list.value.length / 9)))
const slots = computed(() => { const p = list.value.slice(page.value * 9, page.value * 9 + 9); return [...p, ...Array(9 - p.length).fill(null)] })
watch([q, sort, set, variant], () => { page.value = 0 })
watch(pages, (n) => { if (page.value >= n) page.value = n - 1 })
</script>

<template>
  <section class="binder">
    <div class="bfilters">
      <input v-model="q" type="search" :placeholder="t('binder.search_ph')">
      <button class="ghost" @click="open = !open">{{ t('binder.filters') }}<b v-if="nActive" class="fb">{{ nActive }}</b></button>
      <button class="ghost" @click="view = view === 'binder' ? 'list' : 'binder'">{{ view === 'binder' ? '☰' : '📖' }}</button>
      <div v-show="open" class="fpanel">
      <select v-model="sort" :aria-label="t('binder.sort_aria')">
        <option value="value-desc">{{ t('binder.sort_value_desc') }}</option><option value="value-asc">{{ t('binder.sort_value_asc') }}</option>
        <option value="name">{{ t('binder.sort_name') }}</option><option value="set">{{ t('binder.sort_set') }}</option>
        <option value="new">{{ t('binder.sort_new') }}</option><option value="old">{{ t('binder.sort_old') }}</option>
      </select>
      <select v-model="set" :aria-label="t('binder.set_aria')"><option value="">{{ t('binder.all_sets') }}</option><option v-for="s in sets" :key="s">{{ s }}</option></select>
      <select v-model="variant" :aria-label="t('binder.variant_aria')"><option value="">{{ t('binder.all_variants') }}</option><option v-for="v in variants" :key="v">{{ v }}</option></select>
      </div>
    </div>
    <p class="read">{{ t('binder.summary', { shown: list.length, count: items.length, sum: usd(sum) }) }}<template v-if="list.length"> · {{ t('binder.top', { name: list.slice().sort(SORTS['value-desc'])[0].name, price: usd(list.slice().sort(SORTS['value-desc'])[0].price) }) }}</template></p>
    <template v-if="view === 'binder'">
      <div class="page">
        <div v-for="(c, k) in slots" :key="k" class="slot" :class="{ empty: !c }" @click="c && (sel = c)">
          <template v-if="c"><img :src="c.image_small" :alt="c.name" loading="lazy"><span class="pv">{{ usd(c.price) }}<template v-if="c.qty > 1"> ×{{ c.qty }}</template></span></template>
        </div>
      </div>
      <div class="pager">
        <button class="ghost" :disabled="page === 0" @click="page--">{{ t('binder.prev') }}</button>
        <span>{{ t('binder.page', { page: page + 1, pages }) }}</span>
        <button class="ghost" :disabled="page >= pages - 1" @click="page++">{{ t('binder.next') }}</button>
      </div>
    </template>
    <ul v-else>
      <li v-for="c in list" :key="c.id" @click="sel = c">
        <img :src="c.image_small" :alt="c.name" loading="lazy">
        <span><b>{{ c.name }}</b><br><small>{{ c.set_name }} · {{ c.number }} · {{ c.variant }}</small></span>
        <span class="price">{{ usd(c.price) }}<template v-if="c.qty > 1"> ×{{ c.qty }}</template></span>
      </li>
    </ul>
    <p v-if="!list.length" class="read">{{ t('binder.no_match') }}</p>
    <div v-if="sel" class="lightbox" @click.self="sel = null">
      <div class="detail">
        <img :src="sel.image_large || sel.image_small" :alt="sel.name">
        <h3>{{ sel.name }}</h3>
        <p>{{ sel.set_name }} · #{{ sel.number }} · {{ sel.variant }}<template v-if="sel.hp"> · {{ t('common.hp', { hp: sel.hp }) }}</template><br>
          <template v-if="sel.artist">{{ t('binder.illus', { artist: sel.artist }) }}<br></template>
          <template v-if="sel.qty > 1">{{ t('binder.value_qty', { price: usd(sel.price), qty: sel.qty, total: usd(worth(sel)) }) }}</template><template v-else>{{ t('binder.value', { price: usd(sel.price) }) }}</template> · {{ t('binder.added', { date: new Date(sel.added_at).toLocaleDateString(locale) }) }}</p>
        <div class="row">
          <button v-if="sel.photo_id" class="ghost" @click="emit('photo', sel.photo_id, sel.tile); sel = null">{{ t('binder.orig_photo') }}</button>
          <button class="ghost" @click="emit('remove', sel.id); sel = null">{{ t('binder.remove') }}</button>
          <button @click="sel = null">{{ t('common.close') }}</button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.binder { margin-top: 1rem }
.bfilters { display: flex; gap: .5rem; flex-wrap: wrap }
.fpanel { display: flex; gap: .5rem; flex-wrap: wrap; width: 100%; flex-basis: 100% }.fpanel select { flex: 1 1 140px }
.fb { background: #e3350d; color: #fff; border-radius: 99px; padding: 0 7px; margin-left: 4px; font-size: .8rem }
.bfilters input { flex: 1 1 140px; min-width: 0; padding: .6rem; font-size: 1rem; border-radius: 8px; border: 1px solid #8886 }
.bfilters select { padding: .6rem; font-size: 1rem; border-radius: 8px }
.page { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; background: #1d2a4a; padding: 12px; border-radius: 14px; box-shadow: inset 0 0 0 3px #0003 }
.slot { position: relative; aspect-ratio: 63 / 88; background: #0003; border-radius: 6px; overflow: hidden; cursor: pointer }
.slot.empty { cursor: default; box-shadow: inset 0 0 0 2px #fff2 }
.slot img { width: 100%; height: 100%; object-fit: cover; display: block }
.pv { position: absolute; right: 4px; bottom: 4px; background: #000b; color: #fff; font-size: .8rem; padding: 1px 6px; border-radius: 6px }
.pager { display: flex; justify-content: space-between; align-items: center; margin: .6rem 0 }
.detail { background: #fff; color: #222; border-radius: 14px; padding: 14px; max-width: 420px; margin: 16px }
.detail img { width: 100%; max-height: 60vh; object-fit: contain }
li { cursor: pointer }
</style>
