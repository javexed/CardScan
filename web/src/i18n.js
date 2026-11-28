// Tiny i18n layer: reactive locale, t(key, params) with {name} interpolation and _one/_other plurals.
import { ref, watch } from 'vue'
import en from './locales/en.json'
import ja from './locales/ja.json'
import fr from './locales/fr.json'
import de from './locales/de.json'

const MESSAGES = { en, ja, fr, de }
export const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
]
const supported = (c) => LANGS.some(l => l.code === c)

function detect() {
  try { const s = localStorage.getItem('lang'); if (supported(s)) return s } catch {}
  const c = String(globalThis.navigator?.language || '').slice(0, 2).toLowerCase()
  return supported(c) ? c : 'en'
}

export const locale = ref(detect())
document.documentElement.lang = locale.value
// Persist only when the user changes it, so the default keeps following the browser until a choice is made
watch(locale, (l) => {
  document.documentElement.lang = l
  try { localStorage.setItem('lang', l) } catch {}
})

const rules = {}
const rule = (n) => (rules[locale.value] ??= new Intl.PluralRules(locale.value)).select(n)

function lookup(msgs, key, count) {
  if (count != null) {
    const m = msgs[key + '_' + rule(count)] ?? msgs[key + '_other']
    if (m != null) return m
  }
  return msgs[key]
}

export function t(key, params) {
  const msg = lookup(MESSAGES[locale.value], key, params?.count) ?? lookup(MESSAGES.en, key, params?.count) ?? key
  return params ? msg.replace(/\{(\w+)\}/g, (m, k) => params[k] ?? m) : msg
}

// Prices stay in USD; only the number format follows the language
export const usd = (n) => n == null ? '—' : new Intl.NumberFormat(locale.value, { style: 'currency', currency: 'USD' }).format(Number(n))

export const useI18n = () => ({ t, locale, LANGS, usd })
