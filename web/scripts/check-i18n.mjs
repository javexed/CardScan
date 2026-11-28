// Fails if locale files have different key sets, or a t('key') used in src is missing from en.json.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(root, 'src/locales')
const locales = Object.fromEntries(fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]))
const en = locales.en
let bad = 0
const fail = (m) => { console.error('FAIL: ' + m); bad++ }

for (const [code, msgs] of Object.entries(locales)) {
  if (code === 'en') continue
  for (const k of Object.keys(en)) if (!(k in msgs)) fail(`${code}.json is missing "${k}"`)
  for (const k of Object.keys(msgs)) if (!(k in en)) fail(`${code}.json has extra key "${k}"`)
  // every {placeholder} in English must appear in the translation
  for (const k of Object.keys(en)) {
    if (!(k in msgs)) continue
    const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',')
    if (ph(en[k]) !== ph(msgs[k])) fail(`${code}.json "${k}" has different placeholders`)
  }
}

const used = new Set()
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, f.name)
  if (f.isDirectory()) { if (f.name !== 'locales') walk(p) } else if (/\.(vue|js)$/.test(f.name)) {
    const src = fs.readFileSync(p, 'utf8')
    for (const m of src.matchAll(/(?<![\w.$])t\(\s*(['"`])([\w.]+)\1/g)) used.add(m[2])
  } } }
walk(path.join(root, 'src'))

const has = (k) => k in en || ['_one', '_other'].some(s => (k + s) in en)
for (const k of used) if (!has(k)) fail(`t('${k}') used in src but missing from en.json`)
const base = (k) => k.replace(/_(one|other)$/, '')
const usedBases = new Set([...used].map(base))
const unused = Object.keys(en).filter(k => !used.has(k) && !usedBases.has(base(k)))
if (unused.length) console.warn('warning: unused keys: ' + unused.join(', '))

console.log(`${Object.keys(locales).length} locales (${Object.keys(locales).join(', ')}), ${Object.keys(en).length} keys, ${used.size} used in src`)
process.exit(bad ? 1 : 0)
