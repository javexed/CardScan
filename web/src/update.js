import { ref } from 'vue'
import { registerSW } from 'virtual:pwa-register'

export const needRefresh = ref(false)
let updateSW = async () => location.reload()

// Check for a new version on load, every 5 minutes, and when the app returns to the foreground.
// When one is found, the banner appears; reloading activates it.
export function initUpdates() {
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() { needRefresh.value = true },
    onRegisteredSW(_url, reg) {
      if (!reg) return
      const check = () => reg.update().catch(() => {})
      setInterval(check, 5 * 60 * 1000)
      document.addEventListener('visibilitychange', () => { if (!document.hidden) check() })
    },
  })
}
export const reloadNow = () => updateSW(true)
