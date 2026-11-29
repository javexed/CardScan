<script setup>
import { ref, onMounted, onUnmounted } from 'vue'
import { t, locale, LANGS } from './i18n'
import { apiFetch } from './http'
import catalog from './modelCatalog.json'
const pct = (n, of) => n == null ? '–' : Math.round(100 * n / of) + '%'
const isInstalled = (m) => models.value.some(x => x === m || x === m + ':latest')
const emit = defineEmits(['close'])
const url = ref(''), model = ref(''), models = ref([]), msg = ref(''), ok = ref(null), busy = ref(false), fromSettings = ref(false), needToken = ref(false)
const endpoints = ref([]), epName = ref(''), pullName = ref(''), pull = ref(null)
let timer = null
const warning = ref('')
const token = ref(localStorage.getItem('adminToken') || '')
async function call(path, opts = {}) {
  const r = await apiFetch(path, { ...opts, headers: { ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(token.value ? { 'x-admin-token': token.value } : {}) } })
  const d = await r.json().catch(() => ({}))
  if (r.status === 401) { needToken.value = true; throw new Error(t('admin.need_token')) }
  if (!r.ok) throw new Error(d.message || t('common.request_failed', { status: r.status }))
  return d
}
async function load() {
  try { const d = await call('/api/admin/ollama'); url.value = d.url; model.value = d.model; fromSettings.value = d.fromSettings; warning.value = d.warning || ''; needToken.value = false; msg.value = '' }
  catch (e) { msg.value = e.message; ok.value = false }
}
function saveToken() { localStorage.setItem('adminToken', token.value); load() }
async function test() {
  busy.value = true; msg.value = ''; ok.value = null
  try {
    const d = await call('/api/admin/ollama/test', { method: 'POST', body: JSON.stringify({ url: url.value, model: model.value }) })
    ok.value = d.ok
    if (d.ok) { models.value = d.models; msg.value = d.hasModel === false ? t('admin.connected_missing', { model: model.value }) : t('admin.connected', { count: d.models.length }); if (d.hasModel === false) ok.value = false }
    else msg.value = d.error
  } catch (e) { ok.value = false; msg.value = e.message } finally { busy.value = false }
}
async function save() {
  busy.value = true; msg.value = ''
  try { const d = await call('/api/admin/ollama', { method: 'PUT', body: JSON.stringify({ url: url.value, model: model.value }) }); url.value = d.url; fromSettings.value = true; ok.value = true; msg.value = t('admin.saved') }
  catch (e) { ok.value = false; msg.value = e.message } finally { busy.value = false }
}
async function reset() {
  busy.value = true
  try { const d = await call('/api/admin/ollama', { method: 'DELETE' }); url.value = d.url; model.value = d.model; fromSettings.value = false; ok.value = true; msg.value = t('admin.reset_done') }
  catch (e) { ok.value = false; msg.value = e.message } finally { busy.value = false }
}
async function loadEndpoints() { try { endpoints.value = (await call('/api/admin/endpoints')).endpoints } catch {} }
function pick(e) { url.value = e.url; epName.value = e.name; models.value = []; test() }
async function saveEp() { try { endpoints.value = (await call('/api/admin/endpoints', { method: 'PUT', body: JSON.stringify({ name: epName.value, url: url.value }) })).endpoints; ok.value = true; msg.value = t('admin.endpoint_saved') } catch (e) { ok.value = false; msg.value = e.message } }
async function delEp(e) { endpoints.value = (await call('/api/admin/endpoints?url=' + encodeURIComponent(e.url), { method: 'DELETE' })).endpoints }
const q = () => 'url=' + encodeURIComponent(url.value) + '&model=' + encodeURIComponent(pullName.value.trim())
async function startPull() {
  try { pull.value = await call('/api/admin/ollama/pull', { method: 'POST', body: JSON.stringify({ url: url.value, model: pullName.value }) }); poll() } catch (e) { ok.value = false; msg.value = e.message }
}
function poll() {
  clearInterval(timer)
  timer = setInterval(async () => {
    try { pull.value = await call('/api/admin/ollama/pull?' + q()); if (pull.value.done) { clearInterval(timer); if (!pull.value.error) { await test(); pullName.value = '' } } } catch { clearInterval(timer) }
  }, 1500)
}
async function cancelPull() { await call('/api/admin/ollama/pull?' + q(), { method: 'DELETE' }) }
async function delModel(m) {
  if (!confirm(t('admin.confirm_delete_model', { name: m }))) return
  try { await call('/api/admin/ollama/model?url=' + encodeURIComponent(url.value) + '&model=' + encodeURIComponent(m), { method: 'DELETE' }); await test() } catch (e) { ok.value = false; msg.value = e.message }
}
onMounted(() => { load(); loadEndpoints() })
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <section class="admin">
    <h2>{{ t('admin.title') }} <button class="ghost" @click="emit('close')">{{ t('admin.close') }}</button></h2>
    <h3>{{ t('admin.language') }}</h3>
    <label>{{ t('admin.language_label') }} <select v-model="locale"><option v-for="l in LANGS" :key="l.code" :value="l.code">{{ l.label }}</option></select></label>
    <div v-if="needToken" class="row"><input v-model="token" type="password" :placeholder="t('admin.token_ph')" autocomplete="off"><button @click="saveToken">{{ t('admin.unlock') }}</button></div>
    <p v-if="warning" class="warn" role="alert">⚠ {{ warning }}</p>
    <h3>{{ t('admin.vision') }}</h3>
    <div v-if="endpoints.length" class="row"><span v-for="e in endpoints" :key="e.url" class="chip"><button class="ghost" @click="pick(e)">{{ e.name }}</button><button class="ghost" :aria-label="t('admin.remove_aria', { name: e.name })" @click="delEp(e)">✕</button></span></div>
    <label>{{ t('admin.address') }} <input v-model="url" placeholder="http://host:11434" inputmode="url" autocapitalize="off" autocorrect="off"></label>
    <label>{{ t('admin.model') }} <input v-model="model" list="ollama-models" placeholder="qwen3.5:4b" autocapitalize="off" autocorrect="off"></label>
    <datalist id="ollama-models"><option v-for="m in models" :key="m" :value="m"></option></datalist>
    <div class="row">
      <button class="ghost" :disabled="busy || !url" @click="test">{{ t('admin.test') }}</button>
      <button :disabled="busy || !url || !model" @click="save">{{ t('admin.save') }}</button>
      <button v-if="fromSettings" class="ghost" :disabled="busy" @click="reset">{{ t('admin.use_default') }}</button>
    </div>
    <div class="row"><input v-model="epName" :placeholder="t('admin.endpoint_name_ph')" style="flex:1"><button class="ghost" :disabled="!url || !epName" @click="saveEp">{{ t('admin.save_endpoint') }}</button></div>
    <p v-if="msg" :class="ok ? 'ok' : 'err'" role="status">{{ msg }}</p>
    <template v-if="models.length">
      <h3>{{ t('admin.installed') }}</h3>
      <ul class="models"><li v-for="m in models" :key="m"><button class="ghost" @click="model = m">{{ m }}{{ m === model ? ' ✓' : '' }}</button><button class="ghost" :aria-label="t('admin.delete_aria', { name: m })" @click="delModel(m)">🗑</button></li></ul>
    </template>
    <h3>{{ t('admin.rec_title') }}</h3>
    <p><small>{{ t('admin.rec_note', { date: catalog.tested, sample: catalog.sample }) }}</small></p>
    <table class="rec"><thead><tr><th>{{ t('admin.rec_model') }}</th><th>{{ t('admin.rec_names') }}</th><th>{{ t('admin.rec_hp') }}</th><th>{{ t('admin.rec_attacks') }}</th><th>{{ t('admin.rec_speed') }}</th><th></th></tr></thead>
      <tbody><tr v-for="m in catalog.models" :key="m.name"><td>{{ m.name }}<br><small>~{{ m.gb }} GB</small></td><td>{{ pct(m.names, 14) }}</td><td>{{ pct(m.hp, 14) }}</td><td>{{ pct(m.attacks, 23) }}</td><td>{{ m.sec }} s</td>
        <td><button v-if="isInstalled(m.name)" class="ghost" @click="model = m.name">{{ m.name === model ? t('admin.rec_in_use') : t('admin.rec_use') }}</button><button v-else class="ghost" :disabled="!url || (pull && !pull.done)" @click="pullName = m.name; startPull()">{{ t('admin.rec_download') }}</button></td></tr></tbody></table>
    <h3>{{ t('admin.pull_title') }}</h3>
    <div class="row"><input v-model="pullName" :placeholder="t('admin.pull_ph')" style="flex:1" autocapitalize="off" autocorrect="off"><button :disabled="!url || !pullName || (pull && !pull.done)" @click="startPull">{{ t('admin.pull') }}</button></div>
    <p v-if="pull && !pull.done">{{ pull.status }} · {{ pull.pct }}% <progress :value="pull.pct" max="100"></progress> <button class="ghost" @click="cancelPull">{{ t('common.cancel') }}</button></p>
    <p v-else-if="pull?.error" class="err">{{ pull.error }}</p>
    <p v-else-if="pull" class="ok">{{ t('admin.pulled') }}</p>
    <small>{{ fromSettings ? t('admin.using_saved') : t('admin.using_default') }} {{ t('admin.network_note') }}</small>
  </section>
</template>

<style>
.admin .rec{width:100%;border-collapse:collapse}.admin .rec th,.admin .rec td{text-align:left;padding:4px 6px;border-bottom:1px solid #8883}.admin label{display:block;margin:10px 0}.admin input{width:100%;box-sizing:border-box;margin-top:4px}
</style>
