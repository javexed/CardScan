import { ref } from 'vue'
import { t } from './i18n'

// True while the server cannot be reached (restart, redeploy, network drop): 502/503/504 or a failed fetch.
// A banner shows it, and a light ping clears it as soon as the server answers again.
export const serverDown = ref(false)
let pinging = false
async function ping() {
  if (pinging) return
  pinging = true
  while (serverDown.value) {
    await new Promise(r => setTimeout(r, 3000))
    try { const r = await fetch('/api/stats', { cache: 'no-store' }); if (r.status < 500) serverDown.value = false } catch {}
  }
  pinging = false
}
const down = () => { serverDown.value = true; ping(); return new Error(t('common.server_unavailable')) }

export async function apiFetch(url, opts) {
  let r
  try { r = await fetch(url, opts) } catch { throw down() }
  if ([502, 503, 504].includes(r.status)) throw down()
  if (serverDown.value) serverDown.value = false
  return r
}
