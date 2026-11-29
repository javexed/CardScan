import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import rateLimit from '@fastify/rate-limit'
import { openDb } from './db.js'
import sharp from 'sharp'
import { readFileSync, existsSync } from 'node:fs'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { flattenPage, cardsSideways } from './page.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const { OLLAMA_URL: ENV_OLLAMA_URL, OLLAMA_MODEL: ENV_OLLAMA_MODEL = 'qwen2.5vl:7b', DATABASE_URL, PORT = 8080, ADMIN_TOKEN, DEBUG_ROUTES } = process.env
const settings = {}   // admin-area overrides (table `settings`), loaded at startup and on save; env vars are the fallback
const ollamaUrl = () => (settings.ollama_url || ENV_OLLAMA_URL || '').replace(/\/+$/, '')
const ollamaModel = () => settings.ollama_model || ENV_OLLAMA_MODEL
const pool = await openDb({ databaseUrl: DATABASE_URL, dataDir: process.env.DATA_DIR })
const app = Fastify({ logger: true, bodyLimit: 25 * 1024 * 1024 })
// Generous per-client cap (bulk uploads and the many asset requests of one page load stay well under it);
// the admin token is checked separately and gets a much tighter limit below.
await app.register(rateLimit, { max: Number(process.env.RATE_LIMIT_MAX) || 600, timeWindow: '1 minute' })
// qwen3-vl can put its answer in message.thinking and leave content empty
const mc = (j) => j.message?.content || j.message?.thinking || ''
const TCG = 'https://api.pokemontcg.io/v2/cards'

const PROMPT = `This photo shows one or more Pokemon trading cards (possibly a binder page or several cards on a table).
List EVERY distinct card you can see, left to right, top to bottom. The card name is printed at the top of the card, above the picture; attack names are in the lower text box and are NOT the card name. If the name is blurred, covered by glare or unreadable, return "" for name (never guess it from an attack) and still list every attack name and the HP. Reply with JSON only:
{"cards": [{"name": string, "name_clear": boolean (true ONLY if every letter of the name is sharp and fully visible; false if blurred, glared, cut off or you are unsure), "language": string (language of the printed card text: "en", "fr", "de", "es", "it", "pt" or "ja"), "number": string (collector number before the slash, e.g. "25"; "" if unreadable), "set_total": string|null (the number after the slash), "set_name": string|null, "hp": string|null (digits only), "attacks": [string] (attack names printed on the card), "artist": string|null (the "Illus." credit at the bottom), "back": boolean (true if this is the BACK of a card: the blue/red Pokemon logo pattern with no name or attacks)}]}
Read the printed text exactly as it appears. Use null or [] for anything you cannot read. Do not invent cards. If no card is visible, return {"cards": []}.`

// Name the Pokemon from its artwork alone (used when the printed name could not be read)
async function nameFromArt(b64) {
  try {
    const r = await fetch(`${ollamaUrl()}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 },
        messages: [{ role: 'user', images: [b64], content: 'Which Pokemon is pictured on this trading card? Look at the artwork. Reply JSON only: {"pokemon": string}' }] }),
      signal: AbortSignal.timeout(400000),
    })
    const n = String(JSON.parse(mc(await r.json())).pokemon ?? '').trim()
    return n && n.length < 30 ? n : ''
  } catch { return '' }
}
async function identify(b64, retry = false) {
  const r = await fetch(`${ollamaUrl()}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({
      model: ollamaModel(), stream: false, think: false, format: 'json',
      ...(retry ? { options: { temperature: 0.6 } } : {}),
      messages: [{ role: 'user', content: retry ? PROMPT + '\nThis picture almost certainly shows at least one Pokemon card (possibly tilted, glossy or partly in a sleeve). Look again and read whatever you can.' : PROMPT, images: [b64] }],
    }),
    signal: AbortSignal.timeout(400000),
  })
  if (!r.ok) throw new Error(`Vision model error (${r.status})`)
  try {
    const out = JSON.parse(mc(await r.json()))
    const list = Array.isArray(out.cards) ? out.cards : out.name ? [out] : []
    const isBack = (c) => !!c && !c.hp && !c.number && !(c.attacks?.length) && (c.back === true || /^pok[eé]mon$/i.test(String(c.name ?? '').trim()))   // glare on a real card must not look like a back
    return list.filter(c => c && (c.name || c.number || c.back || c.hp || c.attacks?.length)).map(c => isBack(c) ? { back: true, name: '', attacks: [] } : { ...c, back: false, ...(c.name_clear === false ? { name: '', nameRead: c.name } : {}) }).slice(0, 12)
  } catch { return [] }
}

// pokemontcg.io returns intermittent 5xx/timeouts: request only what we need and retry
const FIELDS = 'id,name,number,set,images,tcgplayer,hp,attacks,artist'
// About half of requests fail with a fast 5xx, so retry many times with short waits.
const cache = new Map()
async function tcg(q, size = 12) {
  const ck = q + '|' + size
  const hit = cache.get(ck)
  if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.data
  let status
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(`${TCG}?q=${encodeURIComponent(q)}&pageSize=${size}&select=${FIELDS}`, { signal: AbortSignal.timeout(15000) })
      if (r.ok) {
        const data = (await r.json()).data
        cache.set(ck, { data, t: Date.now() })
        for (const c of data) { cardCache.set(c.id, c); cardAt.set(c.id, Date.now()); persistCard(c) }
        if (cache.size > 200) cache.delete(cache.keys().next().value)
        return data
      }
      status = r.status
      if (status < 500) break
    } catch (e) { status = e.name }
    await new Promise(r => setTimeout(r, 400 + 300 * i))
  }
  throw new Error(`Card database unavailable (${status}). Try again in a moment.`)
}

// Model output is untrusted: sanitize, and fall back from name+number to name or number alone
async function lookup({ name, number }) {
  const n = String(name ?? '').replace(/["\\]/g, '').trim()
  const num = String(number ?? '').split('/')[0].replace(/^0+(?=\d)/, '').replace(/[^\w-]/g, '')
  if (!n && !num) return []
  if (n && num) {
    const hit = await tcg(`name:"${n}" number:${num}`)
    if (hit.length) return hit
  }
  // name alone can have 100+ printings: fetch many so the right one is in the pool to be ranked
  return n ? tcg(`name:"${n}"`, 100) : tcg(`number:${num}`)
}

// ---- TCGdex fallback (api.tcgdex.net). Ids are prefixed "tcgdex:" so they never collide with pokemontcg.io ids.
const CARD_LANGS = new Set(['en', 'fr', 'de', 'es', 'it', 'pt', 'ja'])
const normLang = (l) => CARD_LANGS.has(String(l ?? '').toLowerCase()) ? String(l).toLowerCase() : 'en'
const normLangAuto = (l) => String(l).toLowerCase() === 'auto' ? 'auto' : normLang(l)
const dexBase = (lang = 'en') => 'https://api.tcgdex.net/v2/' + normLang(lang)
// TCGdex card ids: English stays "tcgdex:<id>" (unchanged); other languages are "tcgdex:<lang>:<id>" so each language saves and caches separately
const dexId = (id, lang = 'en') => 'tcgdex:' + (normLang(lang) === 'en' ? '' : normLang(lang) + ':') + id
const parseDexId = (id) => { const m = /^tcgdex:(?:(fr|de|es|it|pt|ja):)?(.+)$/.exec(String(id)); return m ? { lang: m[1] ?? 'en', id: m[2] } : null }
const DEX_VARIANT = { normal: 'normal', holo: 'holofoil', reverse: 'reverseHolofoil' }

async function dexGet(p, lang = 'en') {
  let status
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(dexBase(lang) + p, { signal: AbortSignal.timeout(15000) })
      if (r.ok) return r.json()
      status = r.status
      if (status < 500) break
    } catch (e) { status = e.name }
    await new Promise(r => setTimeout(r, 400 + 300 * i))
  }
  throw new Error(`Card databases unavailable (${status}). Try again in a moment.`)
}

// a card with no scan in its own language borrows the English scan of the same printing
async function fromDexImg(d, lang = 'en') {
  const c = fromDex(d, lang)
  if (!c.images.small && normLang(lang) !== 'en') {
    const en = await dexGet('/cards/' + encodeURIComponent(d.id), 'en').catch(() => null)
    if (en?.image) c.images.small = en.image + '/low.webp'
  }
  return c
}
// Convert a TCGdex card into the shape we already store (pokemontcg.io style)
function fromDex(d, lang = 'en') {
  const prices = {}
  for (const v of d.variants_detailed ?? []) {
    const key = DEX_VARIANT[v.type]
    const tp = v.pricing?.tcgplayer
    const p = tp?.[v.type] ?? tp?.[key] ?? tp?.normal ?? tp?.holofoil ?? tp?.['reverse-holofoil']
    if (key && p?.marketPrice != null && !prices[key]) {
      prices[key] = { low: p.lowPrice, mid: p.midPrice, high: p.highPrice, market: p.marketPrice }
    }
  }
  // TCGdex puts TCGplayer prices on the card itself (pricing.tcgplayer.<variant>), not on the variants list
  const TP = { normal: 'normal', holofoil: 'holofoil', 'reverse-holofoil': 'reverseHolofoil', reverse: 'reverseHolofoil', holo: 'holofoil' }
  for (const [k, p] of Object.entries(d.pricing?.tcgplayer ?? {})) {
    const key = TP[k]
    if (key && p && typeof p === 'object' && p.marketPrice != null && !prices[key]) prices[key] = { low: p.lowPrice, mid: p.midPrice, high: p.highPrice, market: p.marketPrice }
  }
  return {
    id: dexId(d.id, lang), lang: normLang(lang), name: d.name, number: d.localId,
    set: { name: d.set?.name, printedTotal: d.set?.cardCount?.official }, images: { small: d.image ? d.image + '/low.webp' : null },
    tcgplayer: { prices },
    hp: d.hp, attacks: (d.attacks ?? []).map(a => ({ name: a.name })), artist: d.illustrator,
  }
}

async function tcgdexLookup({ name, number, lang = 'en' }) {
  const n = String(name ?? '').replace(/["\\]/g, '').trim()
  const num = String(number ?? '').split('/')[0].replace(/^0+(?=\d)/, '').replace(/[^\w-]/g, '')
  if (!n && !num) return []
  const qs = new URLSearchParams()
  if (n) qs.set('name', n)
  if (num) qs.set('localId', num)
  let list = await dexGet('/cards?' + qs, lang)
  if (!list.length && n && num) list = await dexGet('/cards?' + new URLSearchParams({ name: n }), lang)
  const full = await Promise.all(list.slice(0, 20).map(b => dexGet('/cards/' + encodeURIComponent(b.id), lang).catch(() => null)))
  return (await Promise.all(full.filter(Boolean).map(d => fromDexImg(d, lang))))
}

const cardCache = new Map(), cardAt = new Map()   // cardAt: when each entry was last fetched live; older than 24h = refetch (prices change), stale copy kept as fallback
const persistCard = (c) => { if (c?.id) pool.query('INSERT INTO card_cache (id, data) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET data=$2, at=now()', [c.id, JSON.stringify(c)]).catch(() => {}) }
async function getCard(id) {
  if (cardCache.has(id) && Date.now() - (cardAt.get(id) ?? 0) < 24 * 3600e3) return cardCache.get(id)
  try {
    return await getCardLive(id)
  } catch (e) {
    if (cardCache.has(id)) return cardCache.get(id)
    // data site down: use the copy saved when this card was first seen
    const hit = (await pool.query('SELECT data FROM card_cache WHERE id=$1', [id]).catch(() => ({ rows: [] }))).rows[0]
    if (hit) { cardCache.set(id, hit.data); return hit.data }
    throw e
  }
}
async function getCardLive(id) {
  const dx = parseDexId(id)
  if (dx) return fromDexImg(await dexGet('/cards/' + encodeURIComponent(dx.id), dx.lang), dx.lang)
  let status
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(`${TCG}/${encodeURIComponent(id)}?select=${FIELDS}`, { signal: AbortSignal.timeout(15000) })
      if (r.ok) { const c = (await r.json()).data; cardCache.set(id, c); cardAt.set(id, Date.now()); persistCard(c); return c }
      status = r.status
      if (status < 500) break
    } catch (e) { status = e.name }
    await new Promise(r => setTimeout(r, 400 + 300 * i))
  }
  throw new Error(`Could not load card details (${status}). Try again in a moment.`)
}

const slim = (c) => ({
  id: c.id, name: c.name, set_name: c.set?.name, number: c.number,
  set_total: c.set?.printedTotal ?? null, image: c.images?.small,
  hp: c.hp ?? null, attacks: (c.attacks ?? []).map(a => a.name), artist: c.artist ?? null, prices: c.tcgplayer?.prices ?? {},
})

async function saveCard(c) {
  await pool.query(
    `INSERT INTO cards (id,name,set_name,number,image_small,data) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET data=$6, updated_at=now()`,
    [c.id, c.name, c.set?.name, c.number, c.images?.small, c])
}

// Accept an empty body sent as JSON (older cached clients did this on DELETE)
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  try { done(null, body ? JSON.parse(body) : {}) } catch (e) { e.statusCode = 400; done(e) }
})

// ---- Level 1: rank candidates by how well they match what was read from the card
const normNum = (x) => String(x ?? '').split('/')[0].replace(/^0+(?=\d)/, '').toLowerCase()
const normName = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
// Misreads happen ("Beam Drill" for "Horn Drill"): score attack names by closeness, not just equality
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}
const atkNorm = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
function atkScore(a, b) {   // 1 = same, 0.75 = close or shares a distinctive word
  if (!a || !b) return 0
  if (a === b) return 1
  if (1 - lev(a, b) / Math.max(a.length, b.length) >= 0.7) return 0.75
  const wb = b.split(' ')
  return a.split(' ').some(w => w.length >= 4 && wb.includes(w)) ? 0.5 : 0
}
function attackPoints(gAtk, cAtk) {   // each read attack is matched to its best card attack
  let pts = 0
  for (const g of gAtk.slice(0, 4)) pts += Math.max(0, ...cAtk.map(c => atkScore(g, atkNorm(c)))) * 4
  return Math.round(pts * 10) / 10
}
function rank(guess, list) {
  const gn = normName(guess.name), gnum = normNum(guess.number)
  const gt = String(guess.set_total ?? '').replace(/\D/g, '').replace(/^0+/, '')
  const gset = normName(guess.set_name)
  const gHp = String(guess.hp ?? '').replace(/\D/g, '')
  const gAtk = (Array.isArray(guess.attacks) ? guess.attacks : []).map(atkNorm).filter(Boolean)
  const gArt = normName(guess.artist)
  const gAbil = new Set(guess.abilityIds ?? [])   // cards whose Poke-Power/Ability title matches the red title read as the name
  const scored = list.map(c => {
    let s = 0
    const byAbil = gAbil.has(canonId(c.id))
    if (byAbil) s += 8
    const cn = normName(c.name)
    if (gn && cn === gn) s += 4; else if (gn && cn && (cn.includes(gn) || gn.includes(cn))) s += 2
    if (gnum && normNum(c.number) === gnum) s += 3
    if (gt && String(c.set_total ?? '') === gt) s += 2
    if (gset && normName(c.set_name) === gset) s += 2
    // Other text printed on the card
    if (gHp && c.hp != null) s += String(c.hp) === gHp ? 2 : byAbil ? 0 : -1   // a clearly read HP that differs counts against (Blastoise 100 vs Kyogre 80)
    if (gAtk.length) s += Math.min(12, attackPoints(gAtk, c.attacks ?? [])) * (gn ? 1 : 2)   // no readable name: the attacks are the best evidence
    if (gArt && normName(c.artist) === gArt) s += 2
    return { ...c, score: s }
  })
  scored.sort((a, b) => b.score - a.score)
  const top = scored[0]?.score ?? 0
  // "strong" = tied for best, and name + number both agree
  return scored.map(c => ({ ...c, strong: top >= 7 && c.score === top && scored.filter(x => x.score === top).length <= 3 }))
}

// Browse every printing of a name (paged) so the user can find a card the automatic match missed
async function browse(name, page, lang = 'en') {
  const n = String(name ?? '').replace(/["\\]/g, '').trim()
  if (!n) return { items: [], hasMore: false }
  const size = 12
  if (lang === 'en') try {
    const r = await fetch(`${TCG}?q=${encodeURIComponent(`name:"${n}"`)}&page=${page}&pageSize=${size}&orderBy=-set.releaseDate&select=${FIELDS}`, { signal: AbortSignal.timeout(15000) })
    if (r.ok) { const j = await r.json(); return { items: j.data.map(slim), hasMore: page * size < j.totalCount, total: j.totalCount } }
  } catch {}
  const list = await dexGet('/cards?' + new URLSearchParams({ name: n }), lang)
  const full = await Promise.all(list.slice((page - 1) * size, page * size).map(b => dexGet('/cards/' + encodeURIComponent(b.id), lang).catch(() => null)))
  return { items: (await Promise.all(full.filter(Boolean).map(d => fromDexImg(d, lang)))).map(slim), hasMore: page * size < list.length, total: list.length }
}

// ---- Level 2: ask the vision model whether an official scan of a candidate appears in the photo
// Official scans never change: memory (small LRU) -> Postgres ref_images (forever) -> network, then saved
const imgMem = new Map()
async function imageB64(url) {
  if (imgMem.has(url)) { const v = imgMem.get(url); imgMem.delete(url); imgMem.set(url, v); return v }
  let b64 = (await pool.query('SELECT data FROM ref_images WHERE url=$1', [url]).catch(() => ({ rows: [] }))).rows[0]?.data?.toString('base64')
  if (!b64) {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error('image ' + r.status)
    const buf = Buffer.from(await r.arrayBuffer())
    b64 = buf.toString('base64')
    pool.query('INSERT INTO ref_images (url, data) VALUES ($1,$2) ON CONFLICT (url) DO NOTHING', [url, buf]).catch(() => {})
  }
  imgMem.set(url, b64)
  if (imgMem.size > 60) imgMem.delete(imgMem.keys().next().value)
  return b64
}
const CMP = `Image 1 is a photo that may show several Pokemon cards. Image 2 is an official scan of one specific card.
Does the card in image 2 (same artwork, same set symbol and layout) appear in image 1?
Reply JSON only: {"match": boolean, "confidence": integer 0-100}`
async function compare(photo, ref) {
  const r = await fetch(`${ollamaUrl()}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 },
      messages: [{ role: 'user', content: CMP, images: [photo, ref] }] }),
    signal: AbortSignal.timeout(400000),
  })
  if (!r.ok) throw new Error(`Vision model error (${r.status})`)
  const o = JSON.parse(mc(await r.json()))
  const conf = Math.max(0, Math.min(100, Number(o.confidence) || 0))
  return o.match ? conf : Math.round(conf / 4)
}

// Look up one detected card; pokemontcg.io first, TCGdex if it is down
// If the name was misread (glare, tilt), the attack names printed on the card still find it
async function byAttacks(guess) {
  const atk = (guess.attacks ?? []).map(a => String(a).replace(/["\\]/g, '').trim()).filter(Boolean).slice(0, 4)
  if (!atk.length) return []
  const hp = String(guess.hp ?? '').replace(/\D/g, '')
  // most specific first: every attack together (+ HP), then pairs, then each alone
  const qs = []
  if (atk.length > 1) qs.push(atk.map(a => `attacks.name:"${a}"`).join(' AND ') + (hp ? ` AND hp:${hp}` : ''))
  if (atk.length > 1) qs.push(atk.map(a => `attacks.name:"${a}"`).join(' AND '))
  const words = [...new Set(atk.flatMap(a => a.split(/\s+/)).filter(w => w.length >= 4))].slice(0, 4)
  const wl = (await Promise.all(words.map(w => tcg(`attacks.name:${w}`, 50).catch(() => [])))).flat()
  const tight = (await Promise.all(qs.map(q => tcg(q, 50).catch(() => [])))).flat()
  const lists0 = await Promise.all(atk.map(a => tcg(`attacks.name:"${a}"`, 50).catch(() => [])))
  return [...new Map([...tight, ...lists0.flat(), ...wl].map(c => [c.id, c])).values()]
}
async function lookupAll(guess) {
  const base = await lookup(guess)
  const gAtk = (guess.attacks ?? []).map(normName).filter(Boolean)
  // skip the attack search only if some candidate already has every (up to 2) attack read; a card sharing just one
  // (e.g. Gyarados also has Hydro Pump) must not hide the real card (Kyogre: Scary Face + Hydro Pump)
  const need = Math.min(2, gAtk.length)
  const hits = (c) => gAtk.filter(g => (c.attacks ?? []).some(a => normName(a.name ?? a) === g)).length
  if (!gAtk.length || base.some(c => hits(c) >= need)) return base
  const extra = [...await byAttacks(guess).catch(() => []), ...indexSearch(guess.attacks ?? [], guess.hp).map(c => ({ ...c, images: { small: c.image }, set: { name: c.set_name, printedTotal: c.set_total }, attacks: c.attacks.map(name => ({ name })), tcgplayer: { prices: {} } }))]
  const ids = new Set(base.map(c => c.id))
  return [...base, ...extra.filter(c => !ids.has(c.id))]
}
// The model sometimes reads an ATTACK name as the card name (e.g. "Scary Face"): if no candidate is called that
// but some candidates have such an attack, treat it as an attack and rank without a name
function fixAttackName(guess, all) {
  const nn = normName(guess.name)
  if (nn && !all.some(c => normName(c.name).includes(nn)) && all.some(c => (c.attacks ?? []).some(a => normName(a) === nn)))
    return { ...guess, name: '', attacks: [...new Set([guess.name, ...(guess.attacks ?? [])])], nameWasAttack: true }
  return guess
}
async function resolve(guess, log) {
  const lang = normLang(guess.lang)
  if (lang === 'en') try {
    const all = (await lookupAll(guess)).map(slim)
    guess = fixAttackName(guess, all)
    return { guess, source: 'pokemontcg', candidates: rank(guess, all) }
  } catch (e) {
    log.warn({ err: e.message }, 'pokemontcg.io failed, trying TCGdex')
  }
  try {
    const dex = (await tcgdexLookup({ ...guess, lang }).catch(() => [])).map(slim)
    const atk = lang === 'en' ? (await byAttacks(guess).catch(() => [])).map(slim) : []   // pokemontcg.io may recover for this one query
    const ids = new Set(dex.map(c => c.id))
    const all = [...dex, ...atk.filter(c => !ids.has(c.id))]
    if (!all.length) throw new Error('no candidates')
    guess = fixAttackName(guess, all)
    return { guess, source: 'tcgdex', candidates: rank(guess, all) }
  } catch (e) {
    return { guess, candidates: [], error: e.message }
  }
}

// ---- Binder pages: cut the photo into a grid so each card is read at full detail
const parseGrid = (g) => { const m = /^([1-4])x([1-4])$/.exec(g ?? ''); return m ? [Number(m[1]), Number(m[2])] : g === '1' ? [1, 1] : null }

// Auto layout: ask the model how many cards are visible (counting a total is far more reliable than rows x columns),
// then pick a near-square grid, oriented to match the photo
async function detectGrid(image) {
  try {
    const img = sharp(Buffer.from(image, 'base64')).rotate()
    const { width: W, height: H } = await img.metadata()
    const small = (await img.resize(1600, 1600, { fit: 'inside' }).jpeg({ quality: 82 }).toBuffer()).toString('base64')
    const r = await fetch(`${ollamaUrl()}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 },
        messages: [{ role: 'user', images: [small], content: 'How many Pokemon cards are visible in total in this photo? Reply JSON only: {"total": integer}' }] }),
      signal: AbortSignal.timeout(400000),
    })
    const n = Math.round(Number(JSON.parse(mc(await r.json())).total) || 1)
    if (n <= 1) return '1'
    if (n >= 7 && n <= 12) return '3x3'   // a standard binder page is 3x3; the model often over-counts
    let c = Math.min(4, Math.ceil(Math.sqrt(Math.min(n, 16)))), rws = Math.min(4, Math.ceil(Math.min(n, 16) / c))
    if (W > H ? rws > c : c > rws) [c, rws] = [rws, c]   // landscape photo: at least as many columns as rows; portrait: the reverse
    return `${rws}x${c}`
  } catch { return '1' }
}
// Ask the vision model to outline every card; returns 'boxes:[[x1,y1,x2,y2],...]' (fractions of the photo, reading order) or null
// Straighten the whole photo: find the small rotation that makes the card edges line up with the picture's axes
async function deskew(image) {
  const { data, info } = await sharp(Buffer.from(image, 'base64')).rotate().resize({ width: 360, withoutEnlargement: true }).greyscale().raw().toBuffer({ resolveWithObject: true })
  const w = info.width, h = info.height, mag = new Float32Array(w * h)
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    mag[i] = Math.abs(data[i + 1] - data[i - 1]) + Math.abs(data[i + w] - data[i - w])
  }
  const cx = w / 2, cy = h / 2, D = Math.hypot(w, h)
  const score = (deg) => {
    const t = deg * Math.PI / 180, c = Math.cos(t), sn = Math.sin(t)
    const px = new Float32Array(Math.ceil(D) + 2), py = new Float32Array(Math.ceil(D) + 2)
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const m = mag[y * w + x]; if (m < 40) continue
      const u = (x - cx) * c + (y - cy) * sn + D / 2, v = -(x - cx) * sn + (y - cy) * c + D / 2
      px[Math.round(u)] += m; py[Math.round(v)] += m
    }
    const energy = (a) => { let e = 0; for (const v of a) e += v * v; return e }
    return energy(px) + energy(py)
  }
  let best = 0, bs = score(0)
  for (let a = -10; a <= 10; a += 0.5) { const sc = score(a); if (sc > bs) { bs = sc; best = a } }
  for (let a = best - 0.5; a <= best + 0.5; a += 0.1) { const sc = score(a); if (sc > bs) { bs = sc; best = a } }
  return Math.round(best * 10) / 10
}
// Crop the photo down to the page of cards (union of the detected card boxes plus a margin), dropping table and background
async function cropToPage(image, boxes) {
  const b = JSON.parse(boxes.slice(6))
  const x1 = Math.min(...b.map(v => v[0])), y1 = Math.min(...b.map(v => v[1])), x2 = Math.max(...b.map(v => v[2])), y2 = Math.max(...b.map(v => v[3]))
  const img = sharp(Buffer.from(image, 'base64')).rotate(), { width: W, height: H } = await img.metadata()
  const mx = (x2 - x1) * 0.05, my = (y2 - y1) * 0.05
  const left = Math.max(0, Math.round((x1 - mx) * W)), top = Math.max(0, Math.round((y1 - my) * H))
  const width = Math.min(W - left, Math.round((x2 - x1 + 2 * mx) * W)), height = Math.min(H - top, Math.round((y2 - y1 + 2 * my) * H))
  if (width > W * 0.97 && height > H * 0.97) return image   // nothing to crop away
  return (await img.extract({ left, top, width, height }).jpeg({ quality: 92 }).toBuffer()).toString('base64')
}
async function detectBoxes(image) {
  try {
    const img = sharp(Buffer.from(image, 'base64')).rotate()
    const small = await img.resize(1280, 1280, { fit: 'inside' }).jpeg({ quality: 85 }).toBuffer()
    const { width: W, height: H } = await sharp(small).metadata()
    const r = await fetch(`${ollamaUrl()}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, options: { temperature: 0 },
        messages: [{ role: 'user', images: [small.toString('base64')], content: 'Detect all the Pokemon cards. Output a JSON list with bbox_2d and label for every single card.' }] }),
      signal: AbortSignal.timeout(400000),
    })
    const txt = mc(await r.json()).replace(/```(json)?/g, '')
    const raw = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1))
    let b = raw.map(x => x.bbox_2d).filter(x => Array.isArray(x) && x.length === 4 && x.every(Number.isFinite))
      .map(v => /qwen3/i.test(ollamaModel()) ? [v[0] * W / 1000, v[1] * H / 1000, v[2] * W / 1000, v[3] * H / 1000] : v)   // qwen3-vl boxes are on a 0-1000 scale, qwen2.5-vl uses pixels
      .map(([x1, y1, x2, y2]) => [Math.max(0, Math.min(x1, x2) / W), Math.max(0, Math.min(y1, y2) / H), Math.min(1, Math.max(x1, x2) / W), Math.min(1, Math.max(y1, y2) / H)])
      .filter(([x1, y1, x2, y2]) => x2 - x1 > 0.08 && y2 - y1 > 0.08)
    if (b.length < 2 || b.length > 16) { console.warn('detectBoxes: unusable box count', b.length); return null }
    // reading order: group into rows by vertical centre, then left to right
    const hAvg = b.reduce((t, x) => t + (x[3] - x[1]), 0) / b.length
    b.sort((p, q) => p[1] - q[1])
    const rows = []
    for (const x of b) { const row = rows.find(rw => Math.abs((rw[0][1] + rw[0][3]) / 2 - (x[1] + x[3]) / 2) < hAvg * 0.5); row ? row.push(x) : rows.push([x]) }
    b = rows.flatMap(rw => rw.sort((p, q) => p[0] - q[0]))
    return 'boxes:' + JSON.stringify(b.map(x => x.map(v => Math.round(v * 1000) / 1000)))
  } catch (e) { console.warn('detectBoxes failed:', e.message); return null }
}
// ---- Perspective correction: find the card's yellow border, then warp the card to an upright rectangle
function solve8(A, b) {   // Gaussian elimination for the 8 homography unknowns
  const n = 8, M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i
    ;[M[c], M[p]] = [M[p], M[c]]
    if (Math.abs(M[c][c]) < 1e-12) return null
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c] / M[c][c]; for (let j = c; j <= n; j++) M[i][j] -= f * M[c][j] }
  }
  return M.map((row, i) => row[n] / row[i])
}
async function flatten(buf) {
  for (const loose of [false, true]) {   // second try with a paler yellow for glare
    const out = await flattenTry(buf, loose); if (out) return out
  }
  return null
}
async function flattenTry(buf, loose) {
  try {
    const small = await sharp(buf).resize({ width: 240 }).raw().toBuffer({ resolveWithObject: true })
    const w = small.info.width, h = small.info.height, d = small.data, ch = small.info.channels
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < w * h; i++) { const R = d[i * ch], G = d[i * ch + 1], B = d[i * ch + 2]; mask[i] = (loose ? R > 110 && G > 95 && R - B > 35 && G - B > 20 : R > 140 && G > 120 && R - B > 60 && G - B > 40) ? 1 : 0 }
    // largest connected piece of yellow = the card border (neighbours' borders are separate pieces)
    const lab = new Int32Array(w * h); let best = 0, bestN = 0, id = 0
    for (let i = 0; i < w * h; i++) {
      if (!mask[i] || lab[i]) continue
      id++; const st = [i]; lab[i] = id; let n = 0
      while (st.length) {
        const p = st.pop(); n++
        const x = p % w, y = (p - x) / w
        for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) if (q >= 0 && mask[q] && !lab[q]) { lab[q] = id; st.push(q) }
      }
      if (n > bestN) { bestN = n; best = id }
    }
    if (bestN < w * h * 0.04) return null
    let tl, tr, br, bl, mTL = 1e9, mTR = -1e9, mBR = -1e9, mBL = 1e9
    for (let i = 0; i < w * h; i++) {
      if (lab[i] !== best) continue
      const x = i % w, y = (i - x) / w
      if (x + y < mTL) { mTL = x + y; tl = [x, y] }
      if (x - y > mTR) { mTR = x - y; tr = [x, y] }
      if (x + y > mBR) { mBR = x + y; br = [x, y] }
      if (x - y < mBL) { mBL = x - y; bl = [x, y] }
    }
    const k = 1 / w   // normalised corner positions, 0..1 of the tile width
    const Q = [tl, tr, br, bl].map(p => [p[0] * k, p[1] * k])
    const wid = (Math.hypot(Q[1][0] - Q[0][0], Q[1][1] - Q[0][1]) + Math.hypot(Q[2][0] - Q[3][0], Q[2][1] - Q[3][1])) / 2
    const hei = (Math.hypot(Q[3][0] - Q[0][0], Q[3][1] - Q[0][1]) + Math.hypot(Q[2][0] - Q[1][0], Q[2][1] - Q[1][1])) / 2
    const asp = wid / hei
    if (asp < 0.55 || asp > 0.85 || wid < 0.4) return null   // not card-shaped: keep the plain crop
    const xs = [tl, tr, br, bl].map(p => p[0]), ys = [tl, tr, br, bl].map(p => p[1])
    if ((Math.max(...xs) - Math.min(...xs)) < w * 0.72 || (Math.max(...ys) - Math.min(...ys)) < h * 0.72) return null   // the tile is a card plus ~10% margin: a smaller quad means the wrong yellow piece (glare, a neighbour's border) was found
    const full = await sharp(buf).raw().toBuffer({ resolveWithObject: true })
    const FW = full.info.width, FH = full.info.height, fc = full.info.channels, fd = full.data
    const OW = 600, OH = 840, e = 0.012   // keep a hair of margin beyond the corners
    const src = Q.map(p => [p[0] * FW, p[1] * FW])
    const dst = [[0, 0], [OW, 0], [OW, OH], [0, OH]]
    const A = [], b = []
    for (let i = 0; i < 4; i++) {   // homography output -> source
      const [X, Y] = dst[i], [x, y] = src[i]
      A.push([X, Y, 1, 0, 0, 0, -X * x, -Y * x]); b.push(x)
      A.push([0, 0, 0, X, Y, 1, -X * y, -Y * y]); b.push(y)
    }
    const hm = solve8(A, b); if (!hm) return null
    const out = Buffer.alloc(OW * OH * 3)
    for (let Y = 0; Y < OH; Y++) for (let X = 0; X < OW; X++) {
      const dnm = hm[6] * X + hm[7] * Y + 1
      const x = (hm[0] * X + hm[1] * Y + hm[2]) / dnm, y = (hm[3] * X + hm[4] * Y + hm[5]) / dnm
      const x0 = Math.floor(x), y0 = Math.floor(y), o = (Y * OW + X) * 3
      if (x0 < 0 || y0 < 0 || x0 >= FW - 1 || y0 >= FH - 1) continue
      const fx = x - x0, fy = y - y0
      for (let c = 0; c < 3; c++) {
        const p = (yy, xx) => fd[(yy * FW + xx) * fc + c]
        out[o + c] = p(y0, x0) * (1 - fx) * (1 - fy) + p(y0, x0 + 1) * fx * (1 - fy) + p(y0 + 1, x0) * (1 - fx) * fy + p(y0 + 1, x0 + 1) * fx * fy
      }
    }
    return await sharp(out, { raw: { width: OW, height: OH, channels: 3 } }).jpeg({ quality: 90 }).toBuffer()
  } catch { return null }
}
async function tiles(image, grid) {
  if (grid?.startsWith('boxes:')) {
    const img = sharp(Buffer.from(image, 'base64')).rotate()
    const { width: W, height: H } = await img.metadata()
    return Promise.all(JSON.parse(grid.slice(6)).map(async ([x1, y1, x2, y2]) => {
      const px = (x2 - x1) * 0.10, py = (y2 - y1) * 0.10   // a little margin around each card
      const left = Math.max(0, Math.round((x1 - px) * W)), top = Math.max(0, Math.round((y1 - py) * H))
      const right = Math.min(W, Math.round((x2 + px) * W)), bottom = Math.min(H, Math.round((y2 + py) * H))
      const crop = await img.clone().extract({ left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }).jpeg({ quality: 88 }).toBuffer()
      const flat = await flatten(crop)
      if (flat) return flat.toString('base64')   // upright card if the border could be found
      // else: trim the margin back to ~3% and stretch to the standard 600x840 so zone reads and the layout check still line up
      const cm = await sharp(crop).metadata(), ix = Math.round(cm.width * 0.055), iy = Math.round(cm.height * 0.055)
      return (await sharp(crop).extract({ left: ix, top: iy, width: Math.max(1, cm.width - 2 * ix), height: Math.max(1, cm.height - 2 * iy) }).resize(600, 840, { fit: 'fill' }).jpeg({ quality: 88 }).toBuffer()).toString('base64')
    }))
  }
  const [rows, cols] = parseGrid(grid) ?? [1, 1]
  if (rows * cols === 1) return [image]
  const img = sharp(Buffer.from(image, 'base64')).rotate()
  const { width: W, height: H } = await img.metadata()
  const out = []
  const ox = Math.round(W / cols * 0.06), oy = Math.round(H / rows * 0.06)   // overlap so cards on a boundary are not cut
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const left = Math.max(0, Math.round(c * W / cols) - ox), top = Math.max(0, Math.round(r * H / rows) - oy)
    const right = Math.min(W, Math.round((c + 1) * W / cols) + ox), bottom = Math.min(H, Math.round((r + 1) * H / rows) + oy)
    const crop = await img.clone().extract({ left, top, width: right - left, height: bottom - top }).jpeg({ quality: 88 }).toBuffer()
    const flat = rows * cols > 1 ? await flatten(crop) : null   // fixed grid on a leaning photo: warp the dominant card in the cell upright (neighbours' slivers are dropped)
    out.push((flat ?? crop).toString('base64'))
  }
  return out
}
const sig = (g) => [normName(g.name), normNum(g.number), String(g.hp ?? '').replace(/\D/g, ''), (g.attacks ?? []).map(normName).join(',')].join('|')
// Overall scan progress 0..1 from the phase text; the stored value only ever grows (see GREATEST below)
const pctOf = (t) => {
  let m; t = t || ''
  if ((m = /section (\d+) of (\d+)/.exec(t))) return 0.08 + 0.42 * (m[1] - 1) / m[2]
  if (/^Naming card/.test(t)) return 0.5
  if ((m = /attack box of card (\d+) of (\d+)/.exec(t))) return 0.5 + 0.2 * (m[1] - 1) / m[2]
  if ((m = /^Checking card (\d+) of (\d+)/.exec(t))) return 0.7 + 0.3 * (m[1] - 1) / m[2]
  if (/^Cropping|^Straightening|^Squaring|layout|positions/.test(t)) return 0.04
  return null
}
const setProgress = (t) => pool.query("UPDATE last_scan SET progress=$1, pct=GREATEST(COALESCE(pct,0), COALESCE($2::real,0)), updated_at=now() WHERE id='me'", [t, pctOf(t)]).catch(() => {})   // doubles as the heartbeat

// The last scan lives on the server, so every device and person using the app sees the same one
const stored = async () => (await pool.query("SELECT image, grid, photo_id FROM last_scan WHERE id='me'")).rows[0]

// ---- Photo fingerprint: a 64-bit difference hash, so the same photo is recognised even after re-compression
async function fingerprint(b64) {
  const { data } = await sharp(Buffer.from(b64, 'base64')).rotate().grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  let bits = ''
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += data[y * 9 + x] > data[y * 9 + x + 1] ? '1' : '0'
  return BigInt('0b' + bits).toString(16).padStart(16, '0')
}
const hamming = (a, b) => { let x = BigInt('0x' + a) ^ BigInt('0x' + b), n = 0; while (x) { n += Number(x & 1n); x >>= 1n } return n }
async function findPhoto(hash) {
  const { rows } = await pool.query(`SELECT p.id, p.hash, p.created_at, (SELECT count(*)::int FROM collection c WHERE c.photo_id = p.id) AS added FROM photos p`)
  return rows.map(r => ({ ...r, d: hamming(r.hash, hash) })).filter(r => r.d <= 2).sort((a, b) => a.d - b.d)[0]
}
async function photoIdFor(image) {
  const hash = await fingerprint(image)
  const hit = await findPhoto(hash)
  if (hit) return hit.id
  return (await pool.query('INSERT INTO photos (hash, image) VALUES ($1,$2) RETURNING id', [hash, image])).rows[0].id
}
const storedImage = async () => (await stored())?.image
// Performance / accuracy history. Never lets a logging problem break a request.
const record = (kind, ms, data) => pool.query('INSERT INTO events (kind, ms, data) VALUES ($1,$2,$3)', [kind, Math.round(ms), JSON.stringify(data ?? {})]).catch(() => {})
// Cards already finished keep what the reviewer did to them (done flags, scores) when later results arrive
const mergeResults = (existing, fresh) => fresh.map((r, i) => Array.isArray(existing) && existing[i] && existing[i].tile === r.tile ? existing[i] : r)
const lastScanIO = (photoId) => ({
  photoId,
  progress: setProgress,
  grid: (g) => pool.query("UPDATE last_scan SET grid=$1 WHERE id='me' AND photo_id IS NOT DISTINCT FROM $2", [g, photoId ?? null]),
  async image(img) {   // the straightened photo replaces the stored one so boxes and tiles line up
    await pool.query("UPDATE last_scan SET image=$1 WHERE id='me' AND photo_id IS NOT DISTINCT FROM $2", [img, photoId ?? null])
    if (photoId) await pool.query('UPDATE photos SET orig_image=COALESCE(orig_image,image), image=$1 WHERE id=$2', [img, photoId])
  },
  async done(results) {
    await pool.query("UPDATE last_scan SET results=$1, status='done', updated_at=now() WHERE id='me' AND photo_id IS NOT DISTINCT FROM $2", [JSON.stringify(results), photoId ?? null])
    if (photoId) await pool.query("UPDATE photos SET results=$1, grid=(SELECT grid FROM last_scan WHERE id='me'), status='done', error=NULL WHERE id=$2", [JSON.stringify(results), photoId])
  },
})
// One scan at a time (the GPU is single and last_scan is shared): direct scans and the queue worker take turns
let scanTail = Promise.resolve()
const exclusive = (fn) => { const run = scanTail.then(fn, fn); scanTail = run.then(() => {}, () => {}); return run }
const runScan = (...a) => exclusive(() => runScanNow(...a))
async function runScanNow(image, grid, log, photoId) {
  grid = grid === 'auto' || !parseGrid(grid) ? 'auto' : grid
  photoId = photoId ?? await photoIdFor(image).catch(() => null)
  await pool.query(`INSERT INTO last_scan (id,image,grid,results,status,started_at,error,progress,photo_id) VALUES ('me',$1,$2,NULL,'scanning',now(),NULL,NULL,$3)
    ON CONFLICT (id) DO UPDATE SET image=$1, grid=$2, results=NULL, status='scanning', started_at=now(), error=NULL, progress=NULL, pct=NULL, photo_id=$3, updated_at=now()`, [image, grid, photoId])
  try { return await finishScan(image, grid, log, lastScanIO(photoId)) } catch (e) {
    record('scan_error', 0, { photo: photoId ?? null, err: e.message, cause: e.cause?.code ?? e.cause?.message ?? null, stack: String(e.stack ?? '').split('\n').slice(0, 4).join(' | ') })
    await pool.query("UPDATE last_scan SET status='error', error=$1 WHERE id='me'", [e.message])
    throw e
  }
}
// ---- Graduated analysis: confidence tiers, then deeper reads only for cards that need them
function confidence(r) {
  const c = r.candidates ?? [], a = c[0]?.score ?? 0, b = c[1]?.score ?? 0
  if (!c.length) return 'low'
  if (a >= 11 && a - b >= 3) return 'high'
  if (a >= 6 && a - b >= 1) return 'medium'
  return 'low'
}
// Close-up strips of one card tile (name+HP, attacks, number+artist), enlarged and contrast-stretched
async function strips(b64) {
  const img = sharp(Buffer.from(b64, 'base64')), { width: W, height: H } = await img.metadata()
  const cut = async ([y1, y2]) => (await sharp(Buffer.from(b64, 'base64'))
    .extract({ left: 0, top: Math.round(H * y1), width: W, height: Math.max(8, Math.round(H * (y2 - y1))) })
    .resize({ width: 1100 }).normalise().sharpen().jpeg({ quality: 90 }).toBuffer()).toString('base64')
  return Promise.all([[0.05, 0.22], [0.52, 0.86], [0.82, 0.97]].map(cut))
}
// Zones on an upright 600x840 card (fractions x1,y1,x2,y2) for the 2000s layout; each is read with its own question
const ZONES = {
  name: [0.04, 0.03, 0.78, 0.13],
  hp: [0.55, 0.03, 1.0, 0.13],
  attacks: [0.02, 0.50, 0.98, 0.88],
  footer: [0.0, 0.89, 1.0, 0.99],
}
async function zoneImg(buf, [x1, y1, x2, y2], width) {
  const m = await sharp(buf).metadata()
  return (await sharp(buf).extract({ left: Math.round(x1 * m.width), top: Math.round(y1 * m.height), width: Math.round((x2 - x1) * m.width), height: Math.round((y2 - y1) * m.height) })
    .resize({ width }).normalise().sharpen().jpeg({ quality: 90 }).toBuffer()).toString('base64')
}
// ---- Layout signature of the attack box: where the text lines/blocks sit, ignoring what they say.
// Local-threshold the grey crop (robust to glare/contrast), then take a row profile + coarse grid of "ink" density.
async function layoutSig(buf) {
  const m = await sharp(buf).metadata(), [x1, y1, x2, y2] = ZONES.attacks
  const crop = () => sharp(buf).extract({ left: Math.round(x1 * m.width), top: Math.round(y1 * m.height), width: Math.round((x2 - x1) * m.width), height: Math.round((y2 - y1) * m.height) })
    .greyscale().normalise().resize(96, 128, { fit: 'fill' })
  const [a, b] = await Promise.all([crop().raw().toBuffer(), crop().blur(6).raw().toBuffer()])
  const W = 96, H = 128, ink = new Float32Array(W * H)
  for (let i = 0; i < ink.length; i++) ink[i] = b[i] - a[i] > 14 ? 1 : 0   // darker than its neighbourhood = text
  const rows = new Float32Array(H), grid = new Float32Array(8 * 32)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = ink[y * W + x]; rows[y] += v / W; grid[(y >> 2) * 8 + (x / 12 | 0)] += v / 48 }
  return { rows, grid }
}
function corr(a, b) {
  const n = a.length; let ma = 0, mb = 0
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i] }
  ma /= n; mb /= n
  let sab = 0, saa = 0, sbb = 0
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0
}
// 0 = identical layout, 1 = unrelated; the row profile may slide a few rows to forgive crop/tilt error
function layoutDist(s, t) {
  let best = -1
  for (let d = -4; d <= 4; d++) {
    const n = s.rows.length - Math.abs(d), a = s.rows.subarray(Math.max(0, d), Math.max(0, d) + n), b = t.rows.subarray(Math.max(0, -d), Math.max(0, -d) + n)
    best = Math.max(best, corr(a, b))
  }
  return +(1 - (0.6 * best + 0.4 * corr(s.grid, t.grid))).toFixed(3)
}
// ---- Photo-vs-reference checks that need no language model and survive blur/glare.
// Both images are brought to a canonical 600x840 card, then compared on: artwork shape, artwork colour, border colour,
// name-bar ink width (roughly how many letters), and the attack-box layout.
const ART = [0.07, 0.12, 0.93, 0.52]
async function cardFp(buf) {
  const card = await sharp(buf).resize(600, 840, { fit: 'fill' }).toBuffer()
  const part = ([x1, y1, x2, y2]) => sharp(card).extract({ left: Math.round(x1 * 600), top: Math.round(y1 * 840), width: Math.round((x2 - x1) * 600), height: Math.round((y2 - y1) * 840) })
  const art = await part(ART).greyscale().normalise().resize(16, 12, { fit: 'fill' }).raw().toBuffer()
  const col = await part(ART).resize(6, 4, { fit: 'fill' }).raw().toBuffer()
  const ringS = await sharp(card).resize(30, 42, { fit: 'fill' }).raw().toBuffer()
  const ring = [0, 0, 0]; let rn = 0
  for (let y = 0; y < 42; y++) for (let x = 0; x < 30; x++) if (x < 1 || x > 28 || y < 1 || y > 40) { for (let c = 0; c < 3; c++) ring[c] += ringS[(y * 30 + x) * 3 + c]; rn++ }
  const ringAvg = ring.map(v => v / rn)
  // name bar: columns that hold dark ink relative to their neighbourhood
  const [nx1, ny1, nx2, ny2] = ZONES.name
  const nc = () => sharp(card).extract({ left: Math.round(nx1 * 600), top: Math.round(ny1 * 840), width: Math.round((nx2 - nx1) * 600), height: Math.round((ny2 - ny1) * 840) }).greyscale().normalise().resize(120, 24, { fit: 'fill' })
  const [na, nb] = await Promise.all([nc().raw().toBuffer(), nc().blur(5).raw().toBuffer()])
  const colInk = new Float32Array(120)
  for (let y = 0; y < 24; y++) for (let x = 0; x < 120; x++) if (nb[y * 120 + x] - na[y * 120 + x] > 14) colInk[x]++
  const inked = [...colInk].map((v, x) => v >= 2 ? x : -1).filter(x => x >= 0)
  const nameW = inked.length > 3 ? (inked[Math.floor(inked.length * 0.97)] - inked[Math.floor(inked.length * 0.03)]) / 120 : 0
  return { art: Float32Array.from(art), col: Float32Array.from(col), ring: ringAvg, nameW, layout: await layoutSig(card) }
}
function fpDist(a, b) {
  const mad = (x, y) => { let t = 0; for (let i = 0; i < x.length; i++) t += Math.abs(x[i] - y[i]); return t / x.length / 255 }
  return {
    art: +(1 - corr(a.art, b.art)).toFixed(3),   // 0 same shape, up to 2
    col: +mad(a.col, b.col).toFixed(3),
    ring: +mad(a.ring, b.ring).toFixed(3),
    nameW: +Math.abs(a.nameW - b.nameW).toFixed(3),
    layout: layoutDist(a.layout, b.layout),
  }
}
app.get('/api/debug/validate/:tile', async (req) => {   // calibration helper: distances from one tile to each candidate
  const st = await stored(), t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  const res = (await pool.query("SELECT results FROM last_scan WHERE id='me'")).rows[0]?.results ?? []
  const r = res.find(x => x.tile === Number(req.params.tile)); if (!t || !r) return { error: 'no such tile' }
  const mine = await cardFp(Buffer.from(t, 'base64'))
  const out = []
  for (const c of (r.candidates ?? []).slice(0, 14)) { try { out.push({ id: c.id, name: c.name, score: c.score, ...fpDist(mine, await cardFp(Buffer.from(await imageB64(c.image), 'base64'))) }) } catch (e) { out.push({ id: c.id, error: e.message }) } }
  return { tile: Number(req.params.tile), read: r.guess?.name, nameWidth: +mine.nameW.toFixed(3), out }
})

// ---- Attack-box structure that survives blur: how many text lines, how long each is, and where the gaps between attacks fall.
async function atkShape(buf) {
  const card = await sharp(buf).resize(600, 840, { fit: 'fill' }).toBuffer(), [x1, y1, x2, y2] = ZONES.attacks
  const crop = () => sharp(card).extract({ left: Math.round(x1 * 600), top: Math.round(y1 * 840), width: Math.round((x2 - x1) * 600), height: Math.round((y2 - y1) * 840) }).greyscale().normalise().resize(120, 160, { fit: 'fill' })
  const [a, b] = await Promise.all([crop().raw().toBuffer(), crop().blur(4).raw().toBuffer()])
  const W = 120, H = 160, ext = new Float32Array(H), dens = new Float32Array(H)
  for (let y = 0; y < H; y++) { let lo = W, hi = -1, n = 0; for (let x = 0; x < W; x++) if (b[y * W + x] - a[y * W + x] > 10) { n++; if (x < lo) lo = x; if (x > hi) hi = x } dens[y] = n / W; ext[y] = hi >= lo ? (hi - lo) / W : 0 }
  const sm = (v) => Array.from(v, (_, i) => { let t = 0, c = 0; for (let d = -1; d <= 1; d++) if (v[i + d] != null) { t += v[i + d]; c++ } return t / c })
  const d = sm(dens), srt = [...d].sort((p, q) => p - q), thr = Math.max(0.03, srt[Math.floor(H * 0.9)] * 0.4)
  const lines = []; let st = -1
  for (let y = 0; y <= H; y++) { const on = y < H && d[y] > thr; if (on && st < 0) st = y; if (!on && st >= 0) { if (y - st >= 2) { let e = 0, n = 0; for (let k = st; k < y; k++) { e += ext[k]; n++ } lines.push({ y: (st + y) / 2 / H, len: e / n }) } st = -1 } }
  const gaps = lines.slice(1).map((l, i) => l.y - lines[i].y), med = [...gaps].sort((p, q) => p - q)[Math.floor(gaps.length / 2)] ?? 0
  const blocks = 1 + gaps.filter(g => med && g > med * 1.6).length
  return { n: lines.length, blocks: lines.length ? blocks : 0, lens: lines.map(l => +l.len.toFixed(2)), ys: lines.map(l => +l.y.toFixed(2)) }
}
function shapeDist(p, r) {
  const dn = Math.abs(p.n - r.n) / Math.max(p.n, r.n, 1), db = Math.abs(p.blocks - r.blocks) / Math.max(p.blocks, r.blocks, 1)
  return { n: +dn.toFixed(2), blocks: +db.toFixed(2) }
}
app.get('/api/debug/shape/:tile', async (req) => {
  const st = await stored(), t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  const res = (await pool.query("SELECT results FROM last_scan WHERE id='me'")).rows[0]?.results ?? []
  const r = res.find(x => x.tile === Number(req.params.tile)); if (!t || !r) return { error: 'no such tile' }
  const mine = await atkShape(Buffer.from(t, 'base64')), out = []
  for (const c of (r.candidates ?? []).slice(0, 12)) { try { const sh = await atkShape(Buffer.from(await imageB64(c.image), 'base64')); out.push({ name: c.name, id: c.id, atk: (c.attacks ?? []).length, n: sh.n, blocks: sh.blocks, ...shapeDist(mine, sh) }) } catch (e) { out.push({ id: c.id, error: e.message }) } }
  return { tile: Number(req.params.tile), mine: { n: mine.n, blocks: mine.blocks, lens: mine.lens }, out }
})

// ---- Per-attack structure of the attack box: blocks (one per attack), the bold title's words (width in text-heights) and the number of description lines.
async function atkStruct(buf) {
  const card = await sharp(buf).resize(600, 840, { fit: 'fill' }).toBuffer(), [x1, y1, x2, y2] = ZONES.attacks
  const W = 576, H = 320
  const crop = () => sharp(card).extract({ left: Math.round(x1 * 600), top: Math.round(y1 * 840), width: Math.round((x2 - x1) * 600), height: Math.round((y2 - y1) * 840) }).greyscale().normalise().resize(W, H, { fit: 'fill' })
  const [a, b] = await Promise.all([crop().raw().toBuffer(), crop().blur(5).raw().toBuffer()])
  const ink = new Uint8Array(W * H); for (let i = 0; i < ink.length; i++) ink[i] = b[i] - a[i] > 12 ? 1 : 0
  const rows = new Float32Array(H); for (let y = 0; y < H; y++) { let n = 0; for (let x = 0; x < W; x++) n += ink[y * W + x]; rows[y] = n / W }
  const sm = Array.from(rows, (_, i) => { let t = 0, c = 0; for (let d = -2; d <= 2; d++) if (rows[i + d] != null) { t += rows[i + d]; c++ } return t / c })
  const top = [...sm].sort((p, q) => p - q)[Math.floor(H * 0.92)] || 0.05, thr = Math.max(0.025, top * 0.35)
  const lines = []; let st = -1
  for (let y = 0; y <= H; y++) { const on = y < H && sm[y] > thr; if (on && st < 0) st = y; if (!on && st >= 0) { if (y - st >= 5) lines.push({ y0: st, y1: y, h: y - st }); st = -1 } }
  for (const l of lines) {
    const col = new Float32Array(W); for (let y = l.y0; y < l.y1; y++) for (let x = 0; x < W; x++) col[x] += ink[y * W + x]
    l.col = col; const xs = []; for (let x = 0; x < W; x++) if (col[x] >= 1) xs.push(x)
    l.x0 = xs[0] ?? 0; l.x1 = xs[xs.length - 1] ?? 0; l.ink = col.reduce((p, q) => p + q, 0) / Math.max(1, l.h * Math.max(1, l.x1 - l.x0))
  }
  // words of a line: runs of inked columns joined across small gaps
  const words = (l, gap) => { const out = []; let ws = -1, last = -1; for (let x = l.x0; x <= l.x1; x++) { if (l.col[x] >= 1) { if (ws < 0) ws = x; last = x } else if (ws >= 0 && x - last > gap) { out.push([ws, last]); ws = -1 } } if (ws >= 0) out.push([ws, last]); return out }
  // a title is a line that starts a block: the first line, or one after a gap larger than the typical line gap
  const gaps = lines.slice(1).map((l, i) => l.y0 - lines[i].y1), med = [...gaps].sort((p, q) => p - q)[Math.floor(gaps.length / 2)] ?? 0
  const blocks = []
  lines.forEach((l, i) => { if (i === 0 || (med && l.y0 - lines[i - 1].y1 > Math.max(med * 1.5, 6))) blocks.push({ title: l, desc: 0 }); else blocks[blocks.length - 1].desc++ })
  return { lines: lines.length, blocks: blocks.map(b => ({ h: b.title.h, x0: b.title.x0, x1: b.title.x1, words: words(b.title, Math.max(4, b.title.h * 0.35)).map(w => +((w[1] - w[0]) / b.title.h).toFixed(1)), desc: b.desc })) }
}
app.get('/api/debug/struct/:tile', async (req) => {
  const st = await stored(), t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  const res = (await pool.query("SELECT results FROM last_scan WHERE id='me'")).rows[0]?.results ?? []
  const r = res.find(x => x.tile === Number(req.params.tile)); if (!t || !r) return { error: 'no such tile' }
  const out = [{ who: 'PHOTO', ...(await atkStruct(Buffer.from(t, 'base64'))) }]
  for (const c of (r.candidates ?? []).slice(0, 4)) { try { out.push({ who: c.name + ' ' + c.id, atk: c.attacks, ...(await atkStruct(Buffer.from(await imageB64(c.image), 'base64'))) }) } catch (e) { out.push({ who: c.id, error: e.message }) } }
  return { tile: Number(req.params.tile), out }
})
async function ask(img, content) {
  try {
    const r = await fetch(`${ollamaUrl()}/api/chat`, { method: 'POST',
      body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 }, messages: [{ role: 'user', images: [img], content }] }),
      signal: AbortSignal.timeout(400000) })
    return JSON.parse(mc(await r.json()))
  } catch { return null }
}
async function zoneRead(b64) {
  const buf = Buffer.from(b64, 'base64'), m = await sharp(buf).metadata()
  if (m.width !== 600 || m.height !== 840) return null   // only for cards that were flattened to the standard shape
  const [name, hp, atk, foot] = await Promise.all([
    zoneImg(buf, ZONES.name, 900).then(i => ask(i, 'This strip is the top-left of a Pokemon card. Read the Pokemon NAME printed in it (ignore small words like Basic, Stage 1, Evolves from, and any "Lv." level). If you cannot read the name clearly, use "". Reply JSON only: {"name": string}')),
    zoneImg(buf, ZONES.hp, 500).then(i => ask(i, 'This strip is the top-right of a Pokemon card. Read the HP number printed in it. If unreadable use "". Reply JSON only: {"hp": string (digits only)}')),
    zoneImg(buf, ZONES.attacks, 1000).then(i => ask(i, 'This is the attack box of a Pokemon card. List the name of every attack (the bold title of each attack, not the description sentences, not the damage numbers), in order. Reply JSON only: {"attacks": [string]}')),
    zoneImg(buf, ZONES.footer, 1100).then(i => ask(i, 'This is the bottom strip of a Pokemon card. Read the collector number as printed (like 62/130), and the illustrator name after "Illus." if present. Use "" for anything unreadable. Reply JSON only: {"number": string, "set_total": string, "artist": string}')),
  ])
  const nm = String(name?.name ?? '').trim()
  const [num, tot] = String(foot?.number ?? '').split('/').map(x => x.trim())
  return { name: nm.length < 30 ? nm : '', hp: String(hp?.hp ?? '').replace(/\D/g, '') || null, attacks: Array.isArray(atk?.attacks) ? atk.attacks.map(String).filter(x => x.length < 40) : [],
    number: /^\d{1,3}$/.test(num ?? '') ? num : '', set_total: foot?.set_total || (/^\d{1,3}$/.test(tot ?? '') ? tot : null), artist: foot?.artist || null }
}
// the artwork says which Pokemon it is; if that differs from the printed-name read, search both and flag it for review
async function artStep(r, b64, log) {
  // step 2: the artwork says which Pokemon it is; if that differs from the printed-name read, search both
  const art = await nameFromArt(b64)
  if (art && normName(art) !== normName(r.guess?.name)) {
    const other = await resolve({ ...r.guess, name: art, nameFromArt: true }, log)
    if (other.candidates?.length) {
      const have = new Set(r.candidates.map(c => c.id))
      const merged = rank({ ...r.guess, name: '' }, [...r.candidates, ...other.candidates.filter(c => !have.has(c.id))])
      r.candidates = merged; r.artName = art
      ;(r.steps ??= []).push('artwork check')
    }
    if (r.disagree == null && r.guess?.name) r.disagree = [r.guess.name, art]
    r.conf = confidence(r)
  }
  if (r.conf === 'low' || r.disagree) r.review = true   // still unsure: ask the person to look
}

// ---- Validation of every identified card, including "sure" ones: does the photo really look like the reference?
const refFp = new Map()
async function refFpOf(c) { if (!refFp.has(c.id)) refFp.set(c.id, await cardFp(Buffer.from(await imageB64(c.image), 'base64'))); return refFp.get(c.id) }
// Closed-ended: which of the candidate's attack names are printed in the attack box? (answers survive blur better than free reading)
async function attackCheck(b64, c) {
  const names = (c.attacks ?? []).filter(Boolean).slice(0, 4)
  if (!names.length) return null
  const img = await zoneImg(Buffer.from(b64, 'base64'), ZONES.attacks, 1000)
  const j = await ask(img, 'This is the attack box of a Pokemon card. For each attack name listed, say whether that attack title is printed in the box. Only say true if you can actually read that title. Names: ' + JSON.stringify(names) + '. Reply JSON only: {"results": [{"name": string, "present": boolean}]}')
  const res = Array.isArray(j?.results) ? j.results : null
  if (!res) return null
  const hit = names.filter(n => res.some(x => atkNorm(x.name) === atkNorm(n) && x.present === true)).length
  return { hit, of: names.length }
}
// The same card can arrive under two id forms (bare and 'tcgdex:'): keep one entry, the higher scored, with the fields of both
const canonId = (id) => String(id).replace(/^tcgdex:/, '')
function dedupe(list) {
  const seen = new Map(), out = []
  for (const c of list) {
    const k = canonId(c.id), prev = seen.get(k)
    if (!prev) { seen.set(k, c); out.push(c); continue }
    const keep = c.score > prev.score || (c.score === prev.score && !String(c.id).startsWith('tcgdex:') && String(prev.id).startsWith('tcgdex:')) ? c : prev, other = keep === c ? prev : c
    Object.assign(prev, { ...other, ...keep }); out[out.indexOf(prev)] = prev
  }
  return out.sort((a, b) => b.score - a.score)
}
async function validate(r, b64, log) {
  const v = { }, top = (r.candidates ?? []).slice(0, 8)
  if (!top.length) return
  try {
    const mine = await cardFp(Buffer.from(b64, 'base64'))
    const d = await Promise.all(top.map(async c => { try { return fpDist(mine, await refFpOf(c)).art } catch { return null } }))
    top.forEach((c, k) => { c.art = d[k] })
    if (d.some(x => x != null)) {
      // closest artwork shape earns up to +4: the right Pokemon wins over look-alike names
      const re = top.map((c, k) => d[k] == null ? c : { ...c, score: c.score + Math.round(4 * (1 - Math.min(1, Math.max(0, (d[k] - 0.2) / 0.3)))) })
      r.candidates = dedupe(re.sort((a, b) => b.score - a.score).concat(r.candidates.slice(8))).map((c, k, arr) => ({ ...c, strong: arr[0].score >= 7 && c.score === arr[0].score && arr.filter(x => x.score === arr[0].score).length <= 3 }))
      const t = r.candidates[0]; v.art = t.art ?? null
    }
  } catch (e) { log.warn({ err: e.message }, 'validate: artwork failed') }
  // attack-box structure (attack count, title letters, damage present, description lines) vs each candidate's real card; weighted above the artwork
  try {
    const read = (await atkBoxes(Buffer.from(b64, 'base64'))).attacks.map(a => ({ descLines: a.descLines, damage: a.damage, letters: a.letters, words: a.titleWords }))
    if (read.length) {
      const pool = r.candidates.slice(0, 12)
      const sc = await Promise.all(pool.map(async c => { try { return structScore(read, structOf(await dexCard(c.id))) } catch { return null } }))
      pool.forEach((c, k) => { c.struct = sc[k] })
      if (sc.some(x => x != null)) {
        const re = pool.map((c, k) => sc[k] == null ? c : { ...c, score: c.score + Math.round(8 * Math.min(1, Math.max(0, (sc[k] - 0.4) / 0.4))) })
        r.candidates = dedupe(re.sort((a, b) => b.score - a.score).concat(r.candidates.slice(12))).map((c, k, arr) => ({ ...c, strong: arr[0].score >= 7 && c.score === arr[0].score && arr.filter(x => x.score === arr[0].score).length <= 3 }))
        v.struct = r.candidates[0].struct ?? null; v.read = read
        ;(r.steps ??= []).push('attack structure')
      }
    }
  } catch (e) { log.warn({ err: e.message }, 'validate: structure failed') }
  const t = r.candidates[0]
  v.art = t.art ?? v.art ?? null
  try { v.attacks = await attackCheck(b64, t) } catch (e) { log.warn({ err: e.message }, 'validate: attacks failed') }
  const artBad = v.art != null && v.art >= 0.47, atkNone = v.attacks && v.attacks.hit === 0
  v.verdict = artBad && atkNone ? 'invalid' : artBad ? 'art-mismatch' : atkNone ? 'attacks-unconfirmed' : 'ok'
  if (artBad) {   // picture does not match: look the card up by HP + whatever attack titles can be read, using the local attack index
    try {
      const z = null   // zone re-read disabled: on blurry cards the model invents attacks
      const hp = z?.hp ?? r.guess?.hp ?? null, titles = [...new Set([...(z?.attacks ?? []), ...(r.guess?.attacks ?? [])])]
      const hits = indexSearch(titles, hp, 8).filter(c => c.atkSim >= 0.75)
      if (hits.length) {
        const mine = await cardFp(Buffer.from(b64, 'base64'))
        for (const c of hits) { try { c.art = fpDist(mine, await refFpOf(c)).art } catch { c.art = null } }
        hits.sort((x, y) => (y.atkSim - 0.5 * (y.art ?? 0.6)) - (x.atkSim - 0.5 * (x.art ?? 0.6)))
        v.fallback = { hp: String(hp ?? ''), titles, top: hits.slice(0, 3).map(c => c.name + ' ' + c.id + ' ' + c.atkSim + '/' + c.art) }
        const have = new Map(r.candidates.map(c => [canonId(c.id), c]))
        const fb = hits.map((c, i) => { const old = have.get(canonId(c.id)); return old ? { ...c, ...old, score: old.score + 3 } : { ...c, score: 8 - i } })   // a hit already in the list keeps its score and gains a little; new ones start low
        const ids = new Set(fb.map(c => canonId(c.id)))
        r.candidates = dedupe([...fb, ...r.candidates.filter(c => !ids.has(canonId(c.id)))].sort((a, b) => b.score - a.score)).map((c, k, arr) => ({ ...c, strong: arr[0].score >= 7 && c.score === arr[0].score && arr.filter(x => x.score === arr[0].score).length <= 3 }))
        ;(r.steps ??= []).push('found by attack names')
        v.verdict = 'found-by-structure'
      }
    } catch (e) { log.warn({ err: e.message }, 'validate: attack index search failed') }
  }
  if (artBad && r.agreed?.length) {   // the printed name read was clear but wrong (Kyogre read as Squirtle): rescue a card the attack box and the embedding both point to, if its artwork fits
    try {
      const mine = await cardFp(Buffer.from(b64, 'base64'))
      for (const id of r.agreed) {
        const c = r.candidates.find(x => canonId(x.id) === id); if (!c) continue
        const art = fpDist(mine, await refFpOf(c)).art
        if (art < 0.47) {
          c.art = art; const top = Math.max(...r.candidates.map(x => x.score))
          r.candidates = dedupe(r.candidates.map(x => x === c ? { ...x, score: top + 1 } : x).sort((p, q) => q.score - p.score)).map((x, k, arr) => ({ ...x, strong: false }))
          ;(r.steps ??= []).push('rescued by attack box + embedding'); v.rescued = id; v.art = art; v.verdict = 'art-mismatch-rescued'
          break
        }
      }
    } catch (e) { log.warn({ err: e.message }, 'validate: rescue failed') }
  }
  r.validation = v
  if (v.verdict !== 'ok') {
    r.review = true
    r.reviewWhy = v.verdict === 'art-mismatch-rescued' ? 'The printed name looked different; matched by attacks and picture' : v.verdict === 'found-by-structure' ? "The name could not be matched; found by HP and attack names" : v.verdict === 'invalid' ? "Neither the artwork nor the attacks match" : artBad ? "The picture doesn't look like this card" : "Couldn't confirm the attacks"
    ;(r.steps ??= []).push('validation: ' + v.verdict)
  }
  r.conf = confidence(r)
  if (v.verdict !== 'ok' && r.conf === 'high') r.conf = 'medium'
  log.info({ tile: r.tile, top: t.name + ' ' + t.id, validation: v }, 'validated')
}
// Slower validation, only for cards the quick read could not pin down, cheapest evidence first:
// (1) enlarged re-read of the printed text  (2) attack-box layout vs the candidates  (3) the artwork
async function deepen(r, b64, log, say) {
  r.steps = r.steps ?? []
  // (1) strips: add to the first read, never replace it
  await say('reading the printed text up close')
  const f = await zoneRead(b64).catch(() => null)
  r.zones = f
  if (f) {
    const g = { ...r.guess }, had = normName(g.name), fn = String(f.name ?? '').trim()
    const differs = fn && had && normName(fn) !== had && !normName(fn).includes(had) && !had.includes(normName(fn))
    if (differs) r.disagree = [g.name, fn]
    const seen = new Set(), atk = []
    for (const a of [...(f.attacks ?? []), ...(g.attacks ?? [])]) { const k = atkNorm(a); if (k && !seen.has(k)) { seen.add(k); atk.push(a) } }
    g.attacks = atk
    for (const k of ['hp', 'number', 'set_total', 'artist']) if (!g[k] && f[k]) g[k] = f[k]
    if (!had && fn) g.name = fn
    const tries = [g]
    if (differs) tries.push({ ...g, name: fn })
    const found = await Promise.all(tries.map(t => resolve(t, log)))
    const all = new Map([...(r.candidates ?? []), ...found.flatMap(x => x.candidates ?? [])].map(c => [c.id, c]))
    // two reads of the name disagree: let the numbers, HP and attacks decide instead of either name
    const basis = differs ? { ...g, name: '' } : found[0].guess ?? g
    r.guess = basis; r.candidates = rank(basis, [...all.values()]); r.steps.push('text re-read')
    r.conf = confidence(r)
    log.info({ read: f, merged: g.attacks, top: r.candidates.slice(0, 3).map(c => c.name + ' ' + c.id + ' ' + c.score) }, 'deepen: text re-read')
  }
  if (r.conf === 'high') return
  // (2) layout: how the attack box is laid out (number of attacks, line lengths) is readable even through blur
  if ((r.candidates?.length ?? 0) >= 2) {
    await say('comparing the layout of the card')
    try {
      const pool = r.candidates.slice(0, 25), ps = await layoutSig(Buffer.from(b64, 'base64'))
      const ld = await Promise.all(pool.map(async c => { try { return layoutDist(ps, await layoutSig(Buffer.from(await imageB64(c.image), 'base64'))) } catch { return null } }))
      const ok = ld.filter(d => d != null), lo = Math.min(...ok), hi = Math.max(...ok)
      if (ok.length >= 2 && hi - lo > 0.05) {
        pool.forEach((c, k) => { if (ld[k] != null) c.score += Math.round(3 * (1 - (ld[k] - lo) / (hi - lo))) })   // up to +3 for the closest layout
        r.candidates = [...pool].sort((a, b) => b.score - a.score).concat(r.candidates.slice(25)).map((c, k, arr) => ({ ...c, strong: arr[0].score >= 7 && c.score === arr[0].score && arr.filter(x => x.score === arr[0].score).length <= 3 }))
        r.steps.push('layout')
        r.conf = confidence(r)
        log.info({ layout: pool.map((c, k) => c.id + ':' + (ld[k] == null ? '-' : ld[k].toFixed(2))) }, 'deepen: layout')
      }
    } catch (e) { log.warn({ err: e.message }, 'deepen: layout failed') }
  }
  if (r.conf === 'high') return
  // (3) the artwork: widens the search; the printed text still decides the ranking
  await say('checking the picture')
  await artStep(r, b64, log)
}
async function finishScan(image, grid, log, io) {
  let pageWarped = false
  const t0 = Date.now(), tm = { sections: [] }
  if (grid === 'auto' && io.only == null) {
    if (io.image) await io.image(image)   // start from the untouched original: a rescan must not leave the previous scan's straightened copy stored under new tile boxes
    // sideways photo: the cards' borders are landscape. Ask the model which way the card text points, then turn the photo upright.
    try {
      if (await cardsSideways(image)) {
        await io.progress('Turning the photo upright…')
        const small = (await sharp(Buffer.from(image, 'base64')).rotate().resize({ width: 1000, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer()).toString('base64')
        const j = await ask(small, 'This photo shows Pokemon cards lying sideways. Look at the printed card names and text: toward which edge of the photo is the TOP of the text (the card name side) pointing? Reply JSON only: {"top_of_text_points": "left" | "right" | "up" | "down"}')
        const side = String(j?.top_of_text_points ?? '').toLowerCase()
        const deg = side === 'left' ? 90 : side === 'right' ? 270 : 0
        log.info({ side, deg }, 'sideways photo')
        if (deg) { image = (await sharp(Buffer.from(image, 'base64')).rotate().rotate(deg).jpeg({ quality: 92 }).toBuffer()).toString('base64'); if (io.image) await io.image(image) }
      }
    } catch (e) { log.warn({ err: e.message }, 'orientation check failed') }
    await io.progress('Cropping to the page…')
    try {
      const rough = await detectBoxes(image)
      if (rough) { const cropped = await cropToPage(image, rough); if (cropped !== image) { image = cropped; if (io.image) await io.image(image) } }
    } catch (e) { log.warn({ err: e.message }, 'page crop failed') }
    await io.progress('Straightening the photo…')
    try {
      const ang = await deskew(image)
      if (Math.abs(ang) >= 0.6 && io.image) {
        image = (await sharp(Buffer.from(image, 'base64')).rotate().rotate(ang, { background: { r: 40, g: 40, b: 40 } }).jpeg({ quality: 92 }).toBuffer()).toString('base64')
        await io.image(image); log.info({ angle: ang }, 'photo straightened')
      }
    } catch (e) { log.warn({ err: e.message }, 'straighten failed') }
    await io.progress('Squaring up the page…')
    const pg = await flattenPage(image)   // cards found as yellow blobs in a clean grid: warp the whole page so the grid is regular
    if (pg) { image = pg.image; grid = pg.grid; pageWarped = true; if (io.image) await io.image(image); log.info({ grid }, 'page squared up') }
    if (!pageWarped) {
    await io.progress('Looking at the photo layout…')
    grid = (await detectBoxes(image)) ?? (await detectBoxes(image)) ?? await detectGrid(image)   // one retry before falling back to a fixed grid, which cuts tilted cards in two
    await io.grid(grid)
    } else await io.grid(grid)
  }
  const fm = /^(\d)x(\d)$/.exec(grid ?? '')
  if (fm && io.grid && !pageWarped) {   // fixed grid on a tilted/uneven photo cuts cards in two and reads them twice: if per-card boxes find the same number of cards, use those
    await io.progress('Checking the card positions…')
    const bx = await detectBoxes(image)
    if (bx && JSON.parse(bx.slice(6)).length === Number(fm[1]) * Number(fm[2])) { grid = bx; await io.grid(grid); log.info({ grid }, 'fixed grid replaced by detected boxes') }
  }
  tm.layoutMs = Date.now() - t0
  const parts = await tiles(image, grid)
  const detected = [], where = [], seen = new Set()
  for (let i = 0; i < parts.length; i++) {   // one vision call per section, in order
    if (io.only != null && i !== io.only) continue   // single-card rescan: only this tile
    if (parts.length > 1 && io.only == null) await io.progress(`Reading section ${i + 1} of ${parts.length}…`)
    const ts = Date.now(); let found = 0
    let got = await identify(parts[i])
    if (!got.length && parts.length > 1) { tm.retried = (tm.retried ?? 0) + 1; got = await identify(parts[i], true).catch(() => []) }   // an empty section is usually a miss, not an empty slot
    if (got.length && got.every(g => g.back)) {   // glare or a foil can look like a card back: look once more before believing it
      const again = await identify(parts[i], true).catch(() => [])
      if (again.some(g => !g.back)) got = again
    }
    const boxMode = grid?.startsWith('boxes:') || pageWarped   // boxes never overlap: identical cards are real duplicates
    for (const g of got) { found++; if (boxMode || !seen.has(sig(g))) { seen.add(sig(g)); detected.push(g); where.push(i) } }
    tm.sections.push({ ms: Date.now() - ts, found })
  }
  {   // card language: chosen for the photo, or 'auto' = what the model read on the cards (majority; English if unsure)
    let want = normLangAuto(io.lang ?? 'en')
    if (want === 'auto') {
      const n = {}; for (const g of detected) { const l = String(g.language ?? '').toLowerCase(); if (CARD_LANGS.has(l)) n[l] = (n[l] ?? 0) + 1 }
      want = Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'en'
    }
    for (const g of detected) g.lang = want
    log.info({ lang: want }, 'card language')
  }
  log.info({ detected, grid }, 'vision model read')
  await io.progress(null)
  const results = []
  for (let i = 0; i < detected.length; i += 3) {   // 3 lookups at a time, be kind to the APIs
    results.push(...await Promise.all(detected.slice(i, i + 3).map(g => g.back ? { guess: g, candidates: [], back: true, done: 'Back of a card, nothing to match' } : resolve(g, log))))
  }
  results.forEach((r, i) => { r.tile = where[i] })
  const step2 = new Map()   // per-tile ranking right after step 2, kept for the scan_tile history (diagnosis)
  const finishCard = async (i, r) => {   // one card start to finish, so finished cards can be reviewed while the rest are still scanning
    if (!r.back && r.guess?.nameRead && dexIdx.cards.length) {   // the "name" is really a Poke-Power / Ability title? then those cards are candidates and get a rank bonus
      const ah = abilitySearch(r.guess.nameRead)
      if (ah.length && ah.length <= 20) {
        r.guess = { ...r.guess, abilityIds: ah.map(h => canonId(h.id)), abilityName: r.guess.nameRead }
        const have = new Map((r.candidates ?? []).map(c => [c.id, c]))
        for (const h of ah) if (!have.has(h.id) && ![...have.keys()].some(k => canonId(k) === canonId(h.id))) have.set(h.id, h)
        r.candidates = rank(r.guess, [...have.values()])
        r.steps = [...(r.steps ?? []), 'ability title']
      }
    }
    if (!r.back && !(r.guess?.name && r.candidates?.length)) {   // printed name unreadable (or nothing found): name the Pokemon from its artwork and search again
      const n = await nameFromArt(parts[r.tile])
      if (n) {
        await io.progress(`Naming card ${i + 1} from its picture…`)
        // the picture's name is only a hint: it widens the candidate pool, but attacks/HP decide the ranking (no name points)
        // ...unless the (unsure) printed read and the picture agree: two independent reads of the same name are trustworthy
        const rn = normName(r.guess?.nameRead), an = normName(n)
        const agree = rn.length >= 3 && an.length >= 3 && (rn.includes(an) || an.includes(rn))
        const g0 = { ...r.guess, name: agree ? n : '' }
        const [again, byAtk] = await Promise.all([resolve({ ...r.guess, name: n, nameFromArt: true }, log), resolve(g0, log)])
        const merged = new Map([...(byAtk.candidates ?? []), ...(again.candidates ?? [])].map(c => [c.id, c]))
        if (merged.size) { r.guess = g0; r.candidates = rank(g0, [...merged.values()]); r.source = again.source ?? byAtk.source; r.artName = n }
      }
    }
    if (!r.back && dexIdx.cards.length && process.env.ATKBOX !== '0') {   // step 2: the attack box proposes candidates too, whatever the name read said
      await io.progress(`Reading the attack box of card ${i + 1} of ${results.length}…`)
      try {
        const ab = await attackCandidates(parts[r.tile], log)
        r.attackBox = { titles: ab.titles, hp: ab.hp, top: ab.hits.slice(0, 3).map(h => h.id), emb: ab.emb?.slice(0, 3).map(e => e.id) }
        Object.defineProperty(r, 'agreed', { value: ab.hits.slice(0, 3).map(h => canonId(h.id)).filter(id => (ab.emb ?? []).slice(0, 3).some(e => canonId(e.id) === id)), enumerable: false, configurable: true })   // picked by the attack box AND by the picture embedding: two independent signals
        if (ab.hits.length) {
          const ebonus = new Map((ab.emb ?? []).flatMap(e => [[e.id, embBonus(e)], ['tcgdex:' + e.id, embBonus(e)]]))   // vectors use bare ids, the local index prefixes 'tcgdex:'
          const have = new Map((r.candidates ?? []).map(c => [c.id, c]))
          for (const h of ab.hits) if (!have.has(h.id)) have.set(h.id, { ...h })
          const merged = rank(r.guess ?? {}, [...have.values()])
          const bonus = new Map(ab.hits.map(h => [h.id, h.via === 'structure' || h.via === 'artwork index' ? Math.round(6 * Math.min(1, Math.max(0, (h.struct - 0.7) / 0.3)) * (h.art < 0.3 ? 1 : 0.5)) : Math.round(8 * Math.min(1, Math.max(0, ((h.atkSim + h.struct) / 2 - 0.55) / 0.35)))]))
          r.candidates = dedupe(merged.map(c => ({ ...c, score: c.score + (bonus.get(c.id) ?? 0) + (ebonus.get(c.id) ?? 0) })).sort((a, b) => b.score - a.score)).map((c, k, arr) => ({ ...c, strong: arr[0].score >= 7 && c.score === arr[0].score && arr.filter(x => x.score === arr[0].score).length <= 3 }))
          ;(r.steps ??= []).push('attack box candidates')
          step2.set(r.tile, r.candidates.slice(0, 5).map(c => c.id + ' ' + c.name + ' ' + c.score))
        }
      } catch (e) { log.warn({ err: e.message }, 'attack box step failed') }
    }
    if (r.back) return
    r.conf = confidence(r)   // graduated analysis: only the cards that are not already sure get more work
    if (r.conf !== 'high' && process.env.DEEPEN) await deepen(r, parts[r.tile], log, (m) => io.progress(`Card ${i + 1} of ${results.length}: ${m}…`)).catch(e => log.warn({ err: e.message }, 'deepen failed'))   // DEEPEN off: on blurry cards the enlarged re-read invents common attack names (Pound, Quick Attack) and made matches worse
    if (r.candidates?.length) {   // validate against its reference, sure or not
      await io.progress(`Checking card ${i + 1} of ${results.length}…`)
      await validate(r, parts[r.tile], log).catch(e => log.warn({ err: e.message }, 'validate failed'))
    }
  }
  for (const [i, r] of results.entries()) {
    await finishCard(i, r)
    if (io.partial && i < results.length - 1) await io.partial(results.slice(0, i + 1))
  }
  for (const r of results) record('scan_tile', 0, { photo: io.photoId ?? null, tile: r.tile, guess: r.guess?.name ?? null, back: !!r.back, nCand: r.candidates?.length ?? 0, afterStep2: step2.get(r.tile) ?? null, final: (r.candidates ?? []).slice(0, 5).map(c => c.id + ' ' + c.name + ' ' + c.score), atk: r.attackBox ?? null, review: !!r.review, why: r.reviewWhy ?? null, artName: r.artName ?? null, steps: r.steps ?? null, val: r.validation ? { verdict: r.validation.verdict, art: r.validation.art, struct: r.validation.struct, attacks: r.validation.attacks, fallback: r.validation.fallback } : null, top: (r.candidates ?? []).slice(0, 5).map(c => c.id + ' ' + c.score + ' art=' + (c.art ?? '-') + ' st=' + (c.struct ?? '-')) })
  await io.progress(null)
  // Legacy fields so a stale cached client (single-card UI) keeps rendering instead of crashing
  await io.done(results)
  record('scan', Date.now() - t0, { grid, sections: parts.length, emptySections: tm.sections.filter(x => !x.found).length, retried: tm.retried ?? 0, readMs: tm.sections.reduce((a, x) => a + x.ms, 0), layoutMs: tm.layoutMs, cards: results.length, noMatch: results.filter(r => !r.candidates?.length).length, strong: results.filter(r => r.candidates?.[0]?.strong).length, blankName: results.filter(r => !r.guess?.name).length, sectionMs: tm.sections.map(x => x.ms) })
  const first = results[0]
  return { results, guess: first?.guess ?? null, candidates: first?.candidates ?? [] }
}
app.post('/api/scan', async (req, reply) => {
  const { image, grid, force } = req.body ?? {}
  if (typeof image !== 'string' || image.length < 100) return reply.code(400).send({ message: 'No image sent.' })   // never let an empty request overwrite the saved scan
  if (!force) {
    const hit = await findPhoto(await fingerprint(image).catch(() => '0000000000000000')).catch(() => null)
    if (hit) return { duplicate: { photo_id: hit.id, uploaded: hit.created_at, added: hit.added } }
  }
  return runScan(image, grid, req.log)
})
app.post('/api/rescan', async (req, reply) => {
  const st = await stored()
  if (!st?.image) return reply.code(404).send({ message: 'No saved photo to scan again.' })
  const orig = st.photo_id ? (await pool.query('SELECT COALESCE(orig_image, image) AS image FROM photos WHERE id=$1', [st.photo_id])).rows[0]?.image : null   // always rescan the untouched original
  return runScan(orig ?? st.image, req.body?.grid ?? st.grid, req.log, st.photo_id ?? undefined)
})
app.get('/api/last-scan', async () => {
  const { rows } = await pool.query(`SELECT results, photo_id, image IS NOT NULL AS has_image, status, error, progress, pct, grid,
    EXTRACT(EPOCH FROM now() - started_at)::int AS elapsed, EXTRACT(EPOCH FROM now() - COALESCE(updated_at, started_at))::int AS idle FROM last_scan WHERE id='me'`)
  const r = rows[0]
  // No progress heartbeat for 15 minutes = interrupted (e.g. server restart): don't show it as running forever. A long but live scan keeps beating.
  const scanning = r?.status === 'scanning' && r.idle < 900
  return { results: r?.results ?? null, photo_id: r?.photo_id ?? null, has_image: !!r?.has_image, scanning, elapsed: scanning ? r.elapsed : 0, progress: scanning ? r.progress : null, pct: scanning ? r.pct : null, grid: r?.grid ?? '1', error: r?.status === 'error' ? r.error : null }
})
app.get('/api/last-scan/image', async (_req, reply) => {
  const image = await storedImage()
  if (!image) return reply.code(404).send({ message: 'No saved photo.' })
  return reply.header('Cache-Control', 'no-cache').type('image/jpeg').send(Buffer.from(image, 'base64'))
})
const tileCache = new Map()
app.get('/api/last-scan/tile/:n', async (req, reply) => {
  const st = await stored()
  if (!st?.image) return reply.code(404).send({ message: 'No saved photo.' })
  const key = `${st.photo_id}|${st.grid}|${st.image.length}`
  if (!tileCache.has(key)) { tileCache.clear(); tileCache.set(key, await tiles(st.image, st.grid)) }
  const t = tileCache.get(key)[Number(req.params.n)]
  if (!t) return reply.code(404).send({ message: 'No such section.' })
  return reply.header('Cache-Control', 'public, max-age=3600').type('image/jpeg').send(Buffer.from(t, 'base64'))
})
app.get('/api/photos/:id/image', async (req, reply) => {
  const orig = req.query.orig === '1'   // the Photos library shows the untouched original; the review overlay needs the straightened copy its tile boxes refer to
  const { rows } = await pool.query(orig ? 'SELECT COALESCE(orig_image, image) AS image FROM photos WHERE id=$1' : 'SELECT image FROM photos WHERE id=$1', [req.params.id])
  if (!rows[0]) return reply.code(404).send({ message: 'Photo not found.' })
  const w = Math.min(3000, Math.max(0, Number(req.query.w) || 0))   // optional width cap: the review overlay does not need the full-size photo (slow connections)
  // a scan or rescan replaces the stored (straightened) photo, so never serve a stale copy: revalidate with an ETag
  const etag = '"' + createHash('sha1').update(rows[0].image).digest('hex') + (w ? '-' + w : '') + (orig ? 'o' : '') + '"'
  if (req.headers['if-none-match'] === etag) return reply.code(304).header('ETag', etag).send()
  let buf = Buffer.from(rows[0].image, 'base64')
  if (w) buf = await sharp(buf).rotate().resize({ width: w, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer()
  return reply.header('Cache-Control', 'no-cache').header('ETag', etag).type('image/jpeg').send(buf)
})

// One tile of any stored photo, cut exactly as the scanner sees it (read-only: does not touch the review's working copy)
app.get('/api/photos/:id/tile/:n', async (req, reply) => {
  const { rows } = await pool.query('SELECT image, grid FROM photos WHERE id=$1', [req.params.id])
  if (!rows[0]?.image) return reply.code(404).send({ message: 'Photo not found.' })
  const t = (await tiles(rows[0].image, rows[0].grid))[Number(req.params.n)]
  if (!t) return reply.code(404).send({ message: 'No such section.' })
  return reply.header('Cache-Control', 'no-cache').type('image/jpeg').send(Buffer.from(t, 'base64'))
})
app.put('/api/last-scan', async (req, reply) => {
  const { results, photo_id } = req.body ?? {}
  if (!Array.isArray(results)) return reply.code(400).send({ message: 'results must be an array.' })   // an empty body must never wipe the saved scan
  const json = JSON.stringify(results)
  const { rows } = await pool.query("UPDATE last_scan SET results=$1, updated_at=now() WHERE id='me' AND ($2::int IS NULL OR photo_id=$2) RETURNING photo_id", [json, photo_id ?? null])
  if (rows[0]?.photo_id) {   // a review of a partial scan only knows the first cards: never cut off the ones finished since
    const cur = (await pool.query('SELECT results FROM photos WHERE id=$1', [rows[0].photo_id])).rows[0]?.results
    const out = Array.isArray(cur) && cur.length > results.length ? results.concat(cur.slice(results.length)) : results
    await pool.query('UPDATE photos SET results=$1 WHERE id=$2', [JSON.stringify(out), rows[0].photo_id])
  }
  return { ok: true }
})
app.delete('/api/last-scan', async () => { await pool.query("DELETE FROM last_scan WHERE id='me'"); return { ok: true } })

// ---- Photo library and scan queue
const normGrid = (g) => (g === 'auto' || !parseGrid(g) ? 'auto' : g)
let working = false
async function work(log) {
  if (working) return
  working = true
  try {
    for (;;) {
      const { rows } = await pool.query("SELECT id, COALESCE(orig_image, image) AS image, grid, lang FROM photos WHERE status='queued' ORDER BY id LIMIT 1")
      const p = rows[0]; if (!p) break
      await pool.query("UPDATE photos SET status='scanning', error=NULL, progress=NULL, pct=NULL, started_at=now() WHERE id=$1", [p.id])
      const io = {
        photoId: p.id, lang: p.lang,
        progress: (m) => pool.query('UPDATE photos SET progress=$1, pct=GREATEST(COALESCE(pct,0), COALESCE($3::real,0)) WHERE id=$2', [m, p.id, pctOf(m)]).catch(() => {}),
        grid: async (g) => { await pool.query('UPDATE photos SET grid=$1 WHERE id=$2', [g, p.id]); await pool.query("UPDATE last_scan SET grid=$1 WHERE id='me' AND photo_id=$2", [g, p.id]) },   // keep an open review in sync with a rescan
        image: async (img) => { await pool.query('UPDATE photos SET orig_image=COALESCE(orig_image,image), image=$1 WHERE id=$2', [img, p.id]); await pool.query("UPDATE last_scan SET image=$1 WHERE id='me' AND photo_id=$2", [img, p.id]) },
        partial: async (r) => { const cur = (await pool.query('SELECT results FROM photos WHERE id=$1', [p.id])).rows[0]?.results; await pool.query('UPDATE photos SET results=$1 WHERE id=$2', [JSON.stringify(mergeResults(cur, r)), p.id]) },
        done: async (r) => { const cur = (await pool.query('SELECT results FROM photos WHERE id=$1', [p.id])).rows[0]?.results; const m = JSON.stringify(mergeResults(cur, r)); await pool.query("UPDATE photos SET results=$1, status='done', progress=NULL, error=NULL WHERE id=$2", [m, p.id]); await pool.query("UPDATE last_scan SET results=$1, status='done', updated_at=now() WHERE id='me' AND photo_id=$2", [m, p.id]) },
      }
      try { await exclusive(() => finishScan(p.image, normGrid(p.grid), log, io)) }
      catch (e) { log.warn({ err: e.message, photo: p.id }, 'queued scan failed'); record('scan_error', 0, { photo: p.id, err: e.message, cause: e.cause?.code ?? e.cause?.message ?? null, stage: (await pool.query('SELECT progress FROM photos WHERE id=$1', [p.id]).catch(() => ({ rows: [] }))).rows[0]?.progress ?? null, stack: String(e.stack ?? '').split('\n').slice(0, 4).join(' | ') }); await pool.query("UPDATE photos SET status='error', error=$1, progress=NULL WHERE id=$2", [e.message, p.id]) }
    }
  } finally { working = false }
}
app.post('/api/photos', async (req) => {
  const { image, grid, name, lang } = req.body
  const hash = await fingerprint(image)
  const hit = await findPhoto(hash)
  if (hit) return { duplicate: { photo_id: hit.id, uploaded: hit.created_at, added: hit.added } }
  const { rows } = await pool.query("INSERT INTO photos (hash, image, status, grid, name, lang) VALUES ($1,$2,'queued',$3,$4,$5) RETURNING id", [hash, image, normGrid(grid), name ?? null, normLangAuto(lang ?? 'en')])
  work(req.log).catch(e => req.log.error({ err: e.message }, 'queue worker failed'))
  return { id: rows[0].id }
})
app.get('/api/photos', async () => {
  const { rows } = await pool.query(`SELECT p.id, p.name, p.status, p.error, p.progress, p.pct, p.created_at,
      CASE WHEN jsonb_typeof(p.results) = 'array' THEN jsonb_array_length(p.results) END AS cards,
      CASE WHEN jsonb_typeof(p.results) = 'array' THEN (SELECT count(*)::int FROM jsonb_array_elements(p.results) e WHERE e->>'done' IS NOT NULL AND e->>'done' <> 'false') END AS handled,
      (SELECT count(*)::int FROM collection c WHERE c.photo_id = p.id) AS added,
      (SELECT count(*)::int FROM photos q WHERE q.status = 'queued' AND q.id < p.id) AS ahead
    FROM photos p ORDER BY p.id DESC`)
  return { photos: rows }
})
app.get('/api/photos/:id/info', async (req, reply) => {
  const { rows } = await pool.query('SELECT grid FROM photos WHERE id=$1', [req.params.id])
  if (!rows[0]) return reply.code(404).send({ message: 'Photo not found.' })
  return { grid: rows[0].grid ?? '1' }
})
app.get('/api/photos/:id/thumb', async (req, reply) => {
  const { rows } = await pool.query('SELECT COALESCE(orig_image, image) AS image FROM photos WHERE id=$1', [req.params.id])
  if (!rows[0]) return reply.code(404).send({ message: 'Photo not found.' })
  const buf = await sharp(Buffer.from(rows[0].image, 'base64')).rotate().resize(240, 240, { fit: 'inside' }).jpeg({ quality: 70 }).toBuffer()
  return reply.header('Cache-Control', 'public, max-age=86400').type('image/jpeg').send(buf)
})
// Make a library photo the current one (the review screen works on the current photo)
app.post('/api/photos/:id/open', async (req, reply) => {
  const { rows } = await pool.query('SELECT id, image, grid, results, status FROM photos WHERE id=$1', [req.params.id])
  const p = rows[0]
  if (!p) return reply.code(404).send({ message: 'Photo not found.' })
  if (!p.results || !['done', 'scanning'].includes(p.status)) return reply.code(409).send({ message: 'This photo has no scan results yet.' })
  await pool.query(`INSERT INTO last_scan (id,image,grid,results,status,error,progress,photo_id) VALUES ('me',$1,$2,$3,'done',NULL,NULL,$4)
    ON CONFLICT (id) DO UPDATE SET image=$1, grid=$2, results=$3, status='done', error=NULL, progress=NULL, photo_id=$4, started_at=NULL, updated_at=now()`,
    [p.image, p.grid ?? 'auto', JSON.stringify(p.results), p.id])
  return { ok: true }
})
// Turn a sideways photo upright (the stored copy and the untouched original), then scan it again
app.post('/api/photos/:id/rotate', async (req, reply) => {
  const deg = Number(req.body?.deg ?? 90)
  if (![90, 180, 270].includes(deg)) return reply.code(400).send({ message: 'deg must be 90, 180 or 270.' })
  const { rows } = await pool.query('SELECT image, orig_image, status FROM photos WHERE id=$1', [req.params.id])
  const p = rows[0]
  if (!p) return reply.code(404).send({ message: 'Photo not found.' })
  if (p.status === 'scanning') return reply.code(409).send({ message: 'This photo is being scanned right now.' })
  const turn = async (b64) => b64 ? (await sharp(Buffer.from(b64, 'base64')).rotate().rotate(deg).jpeg({ quality: 92 }).toBuffer()).toString('base64') : b64   // rotate() first bakes in the EXIF orientation
  const image = await turn(p.image), orig = await turn(p.orig_image ?? p.image)
  await pool.query("UPDATE photos SET image=$2, orig_image=$3, status='queued', results=NULL, error=NULL, progress=NULL, grid='auto' WHERE id=$1", [req.params.id, image, orig])
  work(req.log).catch(e => req.log.error({ err: e.message }, 'queue worker failed'))
  return { ok: true }
})
app.post('/api/photos/:id/rescan', async (req, reply) => {
  const { rowCount } = await pool.query("UPDATE photos SET status='queued', results=NULL, error=NULL, progress=NULL, grid=$2, lang=COALESCE($3, lang) WHERE id=$1 AND status <> 'scanning'", [req.params.id, normGrid(req.body?.grid), req.body?.lang ? normLangAuto(req.body.lang) : null])   // a rescan re-detects the layout unless one is given (a stale 1x1 grid made the whole photo one tile)
  if (!rowCount) return reply.code(409).send({ message: 'This photo is being scanned right now.' })
  work(req.log).catch(e => req.log.error({ err: e.message }, 'queue worker failed'))
  return { ok: true }
})
// Rescan one card of an already-scanned photo: re-read just that tile and replace only its result, the others keep their review state
const spliceTile = (old, fresh, tile) => {
  if (!Array.isArray(old)) return fresh
  const at = old.findIndex(x => x.tile === tile)
  if (!fresh.length) return old
  const next = at < 0 ? [...old, ...fresh] : [...old.slice(0, at), ...fresh, ...old.slice(at).filter(x => x.tile !== tile)]
  return next.sort((a, b) => (a.tile ?? 0) - (b.tile ?? 0))
}
app.post('/api/photos/:id/rescan-card/:tile', async (req, reply) => {
  const id = Number(req.params.id), tile = Number(req.params.tile)
  const { rows } = await pool.query('SELECT image, grid, lang, status FROM photos WHERE id=$1', [id])
  const p = rows[0]
  if (!p) return reply.code(404).send({ message: 'Photo not found.' })
  if (!Number.isInteger(tile) || tile < 0) return reply.code(400).send({ message: 'Bad card number.' })
  if (p.status !== 'done') return reply.code(409).send({ message: 'This photo is being scanned right now.' })
  const grid = normGrid(p.grid)
  if (!grid || grid === 'auto') return reply.code(409).send({ message: 'This photo has no saved layout: rescan the whole photo.' })
  const pg = parseGrid(grid)
  if (pg && tile >= pg[0] * pg[1]) return reply.code(400).send({ message: 'This photo has no card ' + (tile + 1) + '.' })
  await pool.query("UPDATE photos SET status='scanning', error=NULL, progress=NULL, pct=NULL, started_at=now() WHERE id=$1", [id])
  const io = {
    photoId: id, lang: p.lang, only: tile,
    progress: (m) => pool.query('UPDATE photos SET progress=$1, pct=GREATEST(COALESCE(pct,0), COALESCE($3::real,0)) WHERE id=$2', [m, id, pctOf(m)]).catch(() => {}),
    done: async (fresh) => {
      for (const [t, w] of [['photos', 'id=$1'], ['last_scan', "id='me' AND photo_id=$1"]]) {
        const cur = (await pool.query(`SELECT results FROM ${t} WHERE ${w}`, [id])).rows[0]?.results
        if (cur) await pool.query(`UPDATE ${t} SET results=$2 WHERE ${w}`, [id, JSON.stringify(spliceTile(cur, fresh, tile))])
      }
      await pool.query("UPDATE photos SET status='done', progress=NULL, pct=NULL, error=NULL WHERE id=$1", [id])
    },
  }
  exclusive(() => finishScan(p.image, grid, req.log, io)).catch(async (e) => {
    req.log.warn({ err: e.message, photo: id, tile }, 'card rescan failed')
    await pool.query("UPDATE photos SET status='done', progress=NULL, pct=NULL, error=$2 WHERE id=$1", [id, 'Card rescan failed: ' + e.message]).catch(() => {})
  })
  return { ok: true }
})
app.delete('/api/photos/:id', async (req, reply) => {
  const { rows } = await pool.query('SELECT status FROM photos WHERE id=$1', [req.params.id])
  if (rows[0]?.status === 'scanning') return reply.code(409).send({ message: 'This photo is being scanned right now.' })
  await pool.query('UPDATE collection SET photo_id=NULL WHERE photo_id=$1', [req.params.id])
  await pool.query("UPDATE last_scan SET photo_id=NULL WHERE photo_id=$1", [req.params.id])
  await pool.query('DELETE FROM photos WHERE id=$1', [req.params.id])
  return { ok: true }
})

app.get('/api/search', async (req) => browse(req.query.name, Math.max(1, Number(req.query.page) || 1), normLang(req.query.lang)))

// Choosing between candidates side by side is far easier for the model than rating each one alone
const L = 'ABCDEF'
// Step 1 of a comparison: read the printed text closely (a focused read is more reliable than judging artwork), then score each candidate on it
const READ = `Read the printed text on this Pokemon card exactly. Reply JSON only:
{"hp": string, "attacks": [every attack name in the lower text box, top to bottom], "number": string (collector number at the bottom, e.g. "113/147"), "artist": string (the "Illus." credit)}
Use "" or [] for anything you cannot read.`
async function readText(photo) {
  const r = await fetch(`${ollamaUrl()}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 }, messages: [{ role: 'user', content: READ, images: [photo] }] }),
    signal: AbortSignal.timeout(400000),
  })
  if (!r.ok) throw new Error(`Vision model error (${r.status})`)
  return JSON.parse(mc(await r.json()))
}
function textScore(read, c) {
  let s = 0
  const rAtk = (Array.isArray(read.attacks) ? read.attacks : []).map(atkNorm).filter(Boolean)
  const cAtk = (c.attacks ?? []).map(a => atkNorm(a.name))
  if (rAtk.length) {
    s += attackPoints(rAtk, c.attacks?.map(a => a.name) ?? [])            // up to 4 per attack read
    if (rAtk.length === cAtk.length) s += 3; else s -= 3 * Math.abs(rAtk.length - cAtk.length)   // same number of attacks
  }
  const [num, tot] = String(read.number ?? '').split('/').map(x => x.replace(/\D/g, '').replace(/^0+/, ''))
  if (num && normNum(c.number) === num) s += 5
  if (tot && String(c.set?.printedTotal ?? '') === tot) s += 4
  if (read.artist && normName(read.artist) && normName(c.artist) && (normName(c.artist).includes(normName(read.artist)) || normName(read.artist).includes(normName(c.artist)))) s += 3
  const hp = String(read.hp ?? '').replace(/\D/g, '').slice(0, 3)
  if (hp && String(c.hp ?? '') === hp) s += 1
  return s
}
const facts = (c, k) => `${L[k]}: ${c.name}, ${c.set?.name ?? ''} #${c.number ?? '?'}${c.set?.printedTotal ? '/' + c.set.printedTotal : ''}, HP ${c.hp ?? '?'}, attacks: ${(c.attacks ?? []).map(a => `${a.name}${a.damage ? ' ' + a.damage : ''}`).join('; ') || 'none'}${c.artist ? ', illustrator ' + c.artist : ''}`
async function pick(photo, refs, cards = []) {
  const prompt = `Image 1 is a photo of one Pokemon card (it may have glare or a sleeve). Images 2 to ${refs.length + 1} are official scans of candidate cards, labelled ${[...L.slice(0, refs.length)].join(', ')} in order.
Known printed details of each candidate:
${cards.map(facts).join('\n')}
First read the printed text on the card in image 1 (HP, attack names and damage, card number, set symbol, illustrator) and check it against these details; text that differs rules a candidate out. Only one candidate is the exact same print as the card in image 1; the others are other printings of the same Pokemon. Compare the artwork (pose, background, colours), the frame/border style, the set symbol, the HP, the attack text and the card number.
Reply JSON only: {"reason": short text naming the differences you see, "best": one letter, "confidence": integer 0-100}`
  const r = await fetch(`${ollamaUrl()}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model: ollamaModel(), stream: false, think: false, format: 'json', options: { temperature: 0 },
      messages: [{ role: 'user', content: prompt, images: [photo, ...refs] }] }),
    signal: AbortSignal.timeout(400000),
  })
  if (!r.ok) throw new Error(`Vision model error (${r.status})`)
  const o = JSON.parse(mc(await r.json()))
  return { i: L.indexOf(String(o.best ?? '').trim().toUpperCase()[0]), conf: Math.max(0, Math.min(100, Number(o.confidence) || 0)), reason: o.reason }
}
app.post('/api/verify', async (req) => {
  const t0 = Date.now(), out = await verifyImpl(req)
  const sc = Object.values(out.scores ?? {})
  record('verify', Date.now() - t0, { mode: req.body.mode ?? 'both', n: (req.body.ids ?? []).length, how: out.how ?? (out.undecided ? 'undecided' : 'single'), failed: sc.filter(x => x == null).length })
  return out
})
async function verifyImpl(req) {
  const { ids = [] } = req.body
  const st = await stored()
  let image = req.body.image || st?.image
  // compare against just the part of the photo this card was read from, so two copies of the same Pokemon can be told apart
  if (!req.body.image && Number.isInteger(req.body.tile) && st?.image) {
    try { image = (await tiles(st.image, st.grid))[req.body.tile] ?? image } catch (e) { req.log.warn({ err: e.message }, 'tile crop failed') }
  }
  const scores = {}
  if (ids.length >= 2 && ids.length <= 5) {
    try {
      const cards = await Promise.all(ids.map(id => getCard(id)))
      const mode = req.body.mode   // 'text' = printed-text step only, 'photo' = picture step only, unset = both
      // text first: if the printed text separates the candidates clearly, no visual guess is needed
      let read = null
      if (mode !== 'photo') try { read = await readText(image) } catch (e) { req.log.warn({ err: e.message }, 'text read failed') }
      if (read) {
        const ts = cards.map(c => textScore(read, c)), top = Math.max(...ts), second = [...ts].sort((a, b) => b - a)[1]
        req.log.info({ ids, read, ts }, 'text compare')
        if (top - second >= 3) { ids.forEach((id, k) => { scores[id] = ts[k] === top ? 95 : 15 }); return { scores, how: 'text' } }
      }
      if (mode === 'text') return { undecided: true }
      const refs = await Promise.all(cards.map(c => imageB64(c.images.small)))
      // observe-only for now: how well does the attack-box layout separate the candidates? (not used for the decision yet)
      try {
        const ps = await layoutSig(Buffer.from(image, 'base64')), ld = await Promise.all(refs.map(async r => layoutDist(ps, await layoutSig(Buffer.from(r, 'base64')))))
        req.log.info({ ids, layout: ld, layoutBest: ids[ld.indexOf(Math.min(...ld))] }, 'layout compare')
      } catch (e) { req.log.warn({ err: e.message }, 'layout compare failed') }
      const p = await pick(image, refs, cards)
      req.log.info({ ids, p }, 'pick')
      ids.forEach((id, k) => { scores[id] = p.i === k ? Math.max(60, p.conf) : (p.i < 0 ? 30 : 15) })
      return { scores, how: 'photo' }
    } catch (e) { req.log.warn({ err: e.message }, 'pick failed, comparing one by one') }
  }
  for (const id of ids.slice(0, 6)) {   // sequential: the model server handles one image job at a time
    try {
      const url = (await getCard(id)).images?.small
      scores[id] = url ? await compare(image, await imageB64(url)) : null
    } catch (e) { req.log.warn({ err: e.message, id }, 'verify failed'); scores[id] = null }
  }
  return { scores }
}

app.post('/api/collection', async (req) => {
  const { card_id, variant = 'normal', photo_id = null, tile = null } = req.body
  if (photo_id != null) {   // a rescan must not add the same card twice: same card from the same photo is already there; a different card in the same one-card box replaces the earlier (wrong) pick
    const same = (await pool.query('SELECT id FROM collection WHERE photo_id=$1 AND card_id=$2 AND variant=$3 LIMIT 1', [photo_id, card_id, variant])).rows[0]
    if (same) { if (tile != null) await pool.query('UPDATE collection SET tile=$1 WHERE id=$2 AND tile IS NULL', [tile, same.id]); return { id: same.id, market: null, existing: true } }
    const boxed = tile != null && ((await pool.query('SELECT grid FROM photos WHERE id=$1', [photo_id])).rows[0]?.grid ?? '').startsWith('boxes:')
    const old = boxed ? (await pool.query('SELECT id FROM collection WHERE photo_id=$1 AND tile=$2 LIMIT 1', [photo_id, tile])).rows[0] : null
    if (old) {
      const card = await getCard(card_id); await saveCard(card)
      await pool.query('UPDATE collection SET card_id=$1, variant=$2, added_at=now() WHERE id=$3', [card_id, variant, old.id])
      return { id: old.id, market: card.tcgplayer?.prices?.[variant]?.market ?? null, replaced: true }
    }
  }
  const card = await getCard(card_id)
  await saveCard(card)
  const market = card.tcgplayer?.prices?.[variant]?.market ?? null
  await pool.query('INSERT INTO price_history (card_id,variant,market) VALUES ($1,$2,$3)', [card_id, variant, market])
  const { rows } = await pool.query('INSERT INTO collection (card_id,variant,photo_id,tile) VALUES ($1,$2,$3,$4) RETURNING id', [card_id, variant, photo_id, tile])
  try {
    const ls = (await pool.query("SELECT results FROM last_scan WHERE id='me'")).rows[0]?.results ?? []
    const r = ls.find(x => x.candidates?.some(c => c.id === card_id))
    if (r) record('add', 0, { rank: r.candidates.findIndex(c => c.id === card_id), candidates: r.candidates.length, strong: !!r.candidates[0]?.strong, photoChecked: Object.keys(r.scores ?? {}).length > 0, wasTop: r.candidates[0]?.id === card_id })
  } catch {}
  return { id: rows[0].id, market }
})

app.get('/api/collection', async () => {
  const { rows } = await pool.query(`
    SELECT col.id, col.variant, col.qty, col.photo_id, col.tile, col.added_at, c.id AS card_id, c.data->'images'->>'large' AS image_large,
      c.data->'set'->>'series' AS series, c.data->>'hp' AS hp, c.data->>'artist' AS artist, c.name, c.set_name, c.number, c.image_small,
      COALESCE((c.data->'tcgplayer'->'prices'->col.variant->>'market')::numeric,   -- the saved variant has no price (e.g. a normal that only sells as holo): show the cheapest variant that does
        (SELECT MIN((v.value->>'market')::numeric) FROM jsonb_each(CASE WHEN jsonb_typeof(c.data->'tcgplayer'->'prices') = 'object' THEN c.data->'tcgplayer'->'prices' ELSE '{}'::jsonb END) v WHERE v.value->>'market' IS NOT NULL)) AS price
    FROM collection col JOIN cards c ON c.id = col.card_id ORDER BY col.added_at DESC`)
  const total = rows.reduce((s, r) => s + (Number(r.price) || 0) * r.qty, 0)
  return { items: rows, total: Math.round(total * 100) / 100 }
})

app.delete('/api/collection/:id', async (req) => {
  await pool.query('DELETE FROM collection WHERE id=$1', [req.params.id])
  return { ok: true }
})

app.get('/api/stats', async () => {
  const q = async (sql) => (await pool.query(sql)).rows
  return {
    scans: (await q(`SELECT count(*)::int n, round(avg(ms)/1000.0,1) avg_s, round(((percentile_cont(0.5) WITHIN GROUP (ORDER BY ms))/1000.0)::numeric,1) median_s, round(max(ms)/1000.0,1) max_s,
      (SELECT round(((percentile_cont(0.5) WITHIN GROUP (ORDER BY ms))/1000.0)::numeric,1) FROM events WHERE kind='scan' AND at > '2026-11-19T02:50:00Z') eta_s,
      round(avg((data->>'cards')::int),1) avg_cards, sum((data->>'emptySections')::int)::int empty_sections, sum((data->>'sections')::int)::int sections,
      sum((data->>'noMatch')::int)::int no_match, sum((data->>'cards')::int)::int cards, sum((data->>'strong')::int)::int strong FROM events WHERE kind='scan'`))[0],
    verifies: await q(`SELECT data->>'how' how, count(*)::int n, round(avg(ms)/1000.0,1) avg_s, sum((data->>'failed')::int)::int failed FROM events WHERE kind='verify' GROUP BY 1`),
    accepted: (await q(`SELECT count(*)::int n, sum((data->>'wasTop')::boolean::int)::int top_pick, sum(((data->>'rank')::int > 0)::int)::int not_top FROM events WHERE kind='add'`))[0],
  }
})
app.get('/api/debug/zone/:tile/:zone', async (req, reply) => {   // shows exactly what a zone read would see
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  const z = req.query.z ? req.query.z.split(",").map(Number) : ZONES[req.params.zone]; if (!t || !z) return reply.code(404).send({})
  return reply.type('image/jpeg').send(Buffer.from(await zoneImg(Buffer.from(t, 'base64'), z, 900), 'base64'))
})

// ---- Box each attack on the (blurry) attack zone, then count title words and description lines inside each box.
const ATK_WIDE = [0.02, 0.46, 0.98, 0.95]
// Same tile is read by validate() and attackCandidates(): read once (also keeps both steps consistent)
const abCache = new Map()
async function atkBoxes(buf) {
  const k = createHash('sha1').update(buf).digest('hex')
  if (!abCache.has(k)) {
    const p = atkBoxesRaw(buf)
    abCache.set(k, p); p.catch(() => abCache.delete(k))
    if (abCache.size > 40) abCache.delete(abCache.keys().next().value)
  }
  return abCache.get(k)
}
async function atkBoxesRaw(buf) {
  const img = await zoneImg(buf, ATK_WIDE, 900), im = Buffer.from(img, 'base64'), m = await sharp(im).metadata()
  const found = await ask(img, 'This is the attack box of a Pokemon card, possibly blurry. Do not read the words. Find the bold TITLE line of each attack (only the title line, not the description under it). Reply JSON only: {"titles":[{"bbox":[x1,y1,x2,y2],"words":number}]} with coordinates 0-1000 relative to the image, in top-to-bottom order.')
  const ts = (Array.isArray(found?.titles) ? found.titles : []).filter(t => Array.isArray(t.bbox) && t.bbox.length === 4)
    .map(t => ({ bbox: t.bbox.map(Number).map(v => Math.max(0, Math.min(1000, v))), words: t.words })).sort((p, q) => p.bbox[1] - q.bbox[1])
  const out = []
  for (let i = 0; i < ts.length; i++) {
    const y1 = Math.max(0, ts[i].bbox[1] - 15), y2 = i + 1 < ts.length ? ts[i + 1].bbox[1] - 15 : 960
    if (y2 - y1 < 60) continue
    const box = [20, y1, 980, y2]
    const crop = (await sharp(im).extract({ left: Math.round(box[0] * m.width / 1000), top: Math.round(y1 * m.height / 1000), width: Math.round(960 * m.width / 1000), height: Math.round((y2 - y1) * m.height / 1000) }).resize({ width: 900 }).jpeg({ quality: 90 }).toBuffer()).toString('base64')
    let c = await ask(crop, 'This is one attack block of a Pokemon card, possibly blurry. Do not read the words. The first (bold) line is the title. Count the lines of smaller description text under the title (0 if none). Count each visual line of text separately, including short last lines. Also say whether a damage number (like 10, 40 or 50+) is printed at the far right end of the title line, and roughly how many letters each title word has. Reply JSON only: {"description_lines":number,"has_damage":boolean,"title_word_letters":[number]}')
    const ty1 = Math.max(0, ts[i].bbox[1] - 20), ty2 = Math.min(1000, ts[i].bbox[3] + 20)
    const tl = await sharp(im).extract({ left: Math.round(20 * m.width / 1000), top: Math.round(ty1 * m.height / 1000), width: Math.round(760 * m.width / 1000), height: Math.max(8, Math.round((ty2 - ty1) * m.height / 1000)) }).resize({ width: 900 }).normalise().jpeg({ quality: 90 }).toBuffer()
    const tt = await ask(tl.toString('base64'), 'This is the bold title line of one attack on a Pokemon card, possibly blurry. Read the attack title as best you can. If a letter is unclear, guess the most likely word. Reply JSON only: {"title": string}')
    // pixel check too: ink (darker than its surroundings) in the damage column, 0..1
    const gx = Math.round(830 * m.width / 1000), gw = Math.round(130 * m.width / 1000), gy = Math.round(ty1 * m.height / 1000), gh = Math.max(8, Math.round((ty2 - ty1) * m.height / 1000))
    const gr = () => sharp(im).extract({ left: gx, top: gy, width: gw, height: gh }).greyscale().normalise()
    const [ga, gb] = await Promise.all([gr().raw().toBuffer(), gr().blur(8).raw().toBuffer()])
    let inkN = 0; for (let k = 0; k < ga.length; k++) if (gb[k] - ga[k] > 14) inkN++
    const ink = Math.round(1000 * inkN / ga.length) / 1000
    if (c) c.ink = ink
    out.push({ box, titleWords: typeof ts[i].words === 'number' ? ts[i].words : null, descLines: c?.description_lines ?? null, damage: c?.ink == null ? null : c.ink > 0.15 ? true : c.ink < 0.1 ? false : null, letters: Array.isArray(c?.title_word_letters) ? c.title_word_letters.map(Number) : null, ink: c?.ink ?? null, title: typeof tt?.title === 'string' ? tt.title.trim() : null })
  }
  return { img, w: m.width, h: m.height, attacks: out }
}
app.get('/api/debug/boxes/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const r = await atkBoxes(Buffer.from(t, 'base64'))
  if (req.query.json) return r.attacks
  const svg = `<svg width="${r.w}" height="${r.h}">` + r.attacks.map((a, i) => { const [x1, y1, x2, y2] = a.box; return `<rect x="${x1 * r.w / 1000}" y="${y1 * r.h / 1000}" width="${(x2 - x1) * r.w / 1000}" height="${(y2 - y1) * r.h / 1000}" fill="none" stroke="${['red', 'lime', 'yellow', 'cyan'][i % 4]}" stroke-width="4"/>` }).join('') + '</svg>'
  return reply.type('image/jpeg').send(await sharp(Buffer.from(r.img, 'base64')).composite([{ input: Buffer.from(svg) }]).jpeg().toBuffer())
})

const dexCache = new Map()
async function dexCard(id) {
  const px = parseDexId(id) ?? { lang: 'en', id: String(id) }, k = px.lang + ':' + px.id
  if (!dexCache.has(k)) dexCache.set(k, fetch(dexBase(px.lang) + '/cards/' + encodeURIComponent(px.id), { signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.json() : null).catch(() => null))
  const v = await dexCache.get(k); if (!v) dexCache.delete(k)
  return v
}
// what the attack box of a real card looks like: per attack, title word lengths, damage printed?, description lines (~46 chars per line)
const structOf = (d) => (d?.attacks ?? []).filter(Boolean).map(a => ({
  words: String(a.name ?? '').split(/\s+/).filter(Boolean).map(w => w.replace(/[^\p{L}]/gu, '').length),
  damage: a.damage != null && String(a.damage).trim() !== '',
  lines: a.effect ? Math.ceil(String(a.effect).length / 46) : 0,
}))
// 0..1 match between the photo read and a real card; counts of attacks must agree, then each attack is compared
function structScore(read, real) {
  if (!read.length || !real.length) return null
  const n = Math.max(read.length, real.length)
  let pts = read.length === real.length ? 1 : 0, tot = 1
  for (let i = 0; i < Math.min(read.length, real.length); i++) {
    const a = read[i], b = real[i]; tot += 3
    if (a.damage != null) pts += a.damage === b.damage ? 1 : 0; else pts += 0.5
    if (a.descLines != null) pts += Math.max(0, 1 - Math.abs(a.descLines - b.lines) / 3)
    if (a.letters?.length) { const w = b.words; pts += a.letters.length === w.length ? 0.5 : 0; pts += w.length ? 0.5 * Math.max(0, 1 - w.reduce((t, x, j) => t + Math.abs(x - (a.letters[j] ?? 0)), 0) / (w.length * 4)) : 0 } else pts += 0.5
  }
  tot += 0 * n
  return Math.round(100 * pts / tot) / 100
}
app.get('/api/debug/struct2/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const r = await atkBoxes(Buffer.from(t, 'base64'))
  const read = r.attacks.map(a => ({ descLines: a.descLines, descWords: a.descWords, damage: a.damage, letters: a.letters, words: a.titleWords }))
  const ids = String(req.query.ids ?? '').split(',').filter(Boolean)
  const cands = await Promise.all(ids.map(async id => { const d = await dexCard(id), real = structOf(d); return { id, name: d?.name, real, score: structScore(read, real) } }))
  return { read, cands }
})

// ---- Name-less search: every card with this HP (TCGdex GraphQL, one cached query per HP), scored by attack-box structure, then by artwork.
const hpCache = new Map()
async function dexByHp(hp) {
  if (hpCache.has(hp)) return hpCache.get(hp)
  const out = []
  for (let page = 1; page <= 8; page++) {
    const query = '{ cards(filters:{hp:' + Number(hp) + '}, pagination:{page:' + page + ', itemsPerPage:500}) { id name localId image hp illustrator set { name cardCount { official } } attacks { name damage effect } abilities { name } } }'
    const r = await fetch('https://api.tcgdex.net/v2/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(60000) })
    const list = (await r.json())?.data?.cards ?? []
    out.push(...list)
    if (list.length < 500) break
  }
  if (out.length) hpCache.set(hp, out)
  return out
}
async function structSearch(b64, hp, log) {
  const hpN = Number(String(hp ?? '').replace(/\D/g, ''))
  if (!hpN) return null
  const read = (await atkBoxes(Buffer.from(b64, 'base64'))).attacks.map(a => ({ descLines: a.descLines, damage: a.damage, letters: a.letters, words: a.titleWords }))
  if (!read.length) return null
  const all = await dexByHp(hpN)
  const scored = all.map(d => ({ d, st: structScore(read, structOf(d)) })).filter(x => x.st != null && x.d.image).sort((a, b) => b.st - a.st).slice(0, 120)
  const mine = await cardFp(Buffer.from(b64, 'base64'))
  const withArt = await Promise.all(scored.map(async ({ d, st }) => {
    const c = { id: 'tcgdex:' + d.id, name: d.name, set_name: d.set?.name, number: d.localId, set_total: d.set?.cardCount?.official ?? null, image: d.image + '/low.webp',
      hp: d.hp, attacks: (d.attacks ?? []).filter(Boolean).map(a => a.name), artist: d.illustrator ?? null, prices: {}, struct: st }
    try { c.art = fpDist(mine, await refFpOf(c)).art } catch { c.art = null }
    return c
  }))
  // artwork shape is the blur-proof signal; structure narrows the field. Cards whose artwork clearly differs are dropped.
  if (log === 'debug') return { all: all.map(d => ({ id: d.id, n: d.name, st: structScore(read, structOf(d)) })).filter(x => x.st != null).sort((a, b) => b.st - a.st).slice(0, 40), withArt: withArt.map(c => [c.id, c.struct, c.art]) }
  const ok = withArt.filter(c => c.art != null && c.art < 0.47).sort((a, b) => (b.struct - 0.8 * b.art) - (a.struct - 0.8 * a.art))
  log?.info?.({ hp: hpN, pool: all.length, read, top: ok.slice(0, 5).map(c => c.name + ' ' + c.id + ' s' + c.struct + ' a' + c.art) }, 'structure search')
  return { read, pool: all.length, found: ok.slice(0, 8).map((c, i) => ({ ...c, score: 8 - i, strong: i === 0 && ok.length === 1 })) }
}
app.get('/api/debug/nameless/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const r = await structSearch(t, req.query.hp, req.query.debug ? 'debug' : app.log)
  if (req.query.debug) return r
  return r ? { read: r.read, pool: r.pool, found: r.found.map(c => ({ id: c.id, name: c.name, set: c.set_name, number: c.number, struct: c.struct, art: c.art })) } : { none: true }
})

// ---- Local card index: every TCGdex card with its attacks, so a card can be found by attack names / HP without a name or an outside search.
const dexIdx = { cards: [], building: false, progress: '', at: null }
const dexSlim = (d) => ({ id: 'tcgdex:' + d.id, name: d.name, set_name: d.set?.name, number: d.localId, set_total: d.set?.cardCount?.official ?? null,
  image: d.image ? d.image + '/low.webp' : null, hp: d.hp ?? null, attacks: (d.attacks ?? []).filter(Boolean).map(a => a.name), artist: d.illustrator ?? null, prices: {} })
async function loadIndex() {
  await pool.query('CREATE TABLE IF NOT EXISTS dex_cards (id text PRIMARY KEY, data jsonb NOT NULL, at timestamptz DEFAULT now())')
  const rows = (await pool.query('SELECT data FROM dex_cards')).rows
  dexIdx.cards = rows.map(r => ({ ...dexSlim(r.data), atkNorm: (r.data.attacks ?? []).filter(Boolean).map(a => atkNorm(a.name)), abilNorm: (r.data.abilities ?? []).filter(Boolean).map(a => atkNorm(a.name)), shape: structOf(r.data) }))
  dexIdx.at = new Date().toISOString()
  return dexIdx.cards.length
}
async function buildIndex(log) {
  if (dexIdx.building) return
  dexIdx.building = true
  try {
    // the API cannot list all cards unfiltered, so go through every HP value (HP is a multiple of 10)
    for (let hp = 10; hp <= 420; hp += 10) for (let page = 1; page <= 10; page++) {
      dexIdx.progress = 'hp ' + hp + ' page ' + page
      const query = '{ cards(filters:{hp:' + hp + '}, pagination:{page:' + page + ', itemsPerPage:500}) { id name localId image hp illustrator set { name cardCount { official } } attacks { name damage effect } abilities { name } } }'
      let list = null
      for (let tryN = 0; tryN < 3 && !list; tryN++) {
        try { const j = await (await fetch('https://api.tcgdex.net/v2/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(120000) })).json(); list = j?.data?.cards ?? (j?.data ? [] : null) } catch { await new Promise(r => setTimeout(r, 3000)) }
      }
      if (!list) throw new Error('hp ' + hp + ' failed')
      for (const d of list.filter(d => (d.attacks ?? []).filter(Boolean).length)) await pool.query('INSERT INTO dex_cards (id, data) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET data=$2, at=now()', [d.id, JSON.stringify(d)])
      if (list.length < 500) break
    }
    dexIdx.progress = 'done: ' + await loadIndex() + ' cards'
  } catch (e) { dexIdx.progress = 'failed: ' + e.message; log?.warn?.({ err: e.message }, 'index build failed') }
  dexIdx.building = false
}
const sim = (a, b) => a && b ? 1 - lev(a, b) / Math.max(a.length, b.length) : 0
// cards with a Poke-Power / Ability whose title resembles the text read as the "name" (a red Power title is often mistaken for the name)
function abilitySearch(title, limit = 20) {
  const t = atkNorm(title)
  if (t.length < 5 || !dexIdx.cards.length) return []
  return dexIdx.cards.map(c => ({ c, s: Math.max(0, ...(c.abilNorm ?? []).map(a => sim(t, a))) })).filter(x => x.s >= 0.8).sort((a, b) => b.s - a.s).slice(0, limit)
    .map(x => ({ id: x.c.id, name: x.c.name, set_name: x.c.set_name, number: x.c.number, set_total: x.c.set_total, image: x.c.image, hp: x.c.hp, attacks: x.c.attacks, artist: x.c.artist, prices: {}, abilSim: Math.round(x.s * 100) / 100 }))
}
// cards whose attacks resemble the (possibly misread) titles; HP, when known, must match
function indexSearch(titles, hp, limit = 15) {
  const t = titles.map(atkNorm).filter(Boolean), h = Number(String(hp ?? '').replace(/\D/g, '')) || null
  if (!t.length || !dexIdx.cards.length) return []
  const score = (pool, min) => pool.map(c => {
    const per = t.map(x => Math.max(0, ...c.atkNorm.map(a => sim(x, a))))
    return { c, s: per.reduce((p, q) => p + q, 0) / per.length }
  }).filter(x => x.s >= min).sort((a, b) => b.s - a.s)
  let found = score(dexIdx.cards.filter(c => !h || Number(c.hp) === h), 0.6)
  // HP is the digit most often misread (50 -> 10): if nothing matches with it, trust only near-exact attack names without it
  if (!found.length && h) found = score(dexIdx.cards, 0.85)
  return found.slice(0, limit).map(x => ({ id: x.c.id, name: x.c.name, set_name: x.c.set_name, number: x.c.number, set_total: x.c.set_total, image: x.c.image, hp: x.c.hp, attacks: x.c.attacks, artist: x.c.artist, prices: {}, atkSim: Math.round(x.s * 100) / 100 }))
}

// Step 2: candidates straight from the attack box: each title read from its own crop + HP from its own crop -> local attack index
async function attackCandidates(b64, log) {
  const buf = Buffer.from(b64, 'base64')
  const box = await atkBoxes(buf)
  const read = box.attacks.map(a => ({ descLines: a.descLines, damage: a.damage, letters: a.letters, words: a.titleWords }))
  const titles = box.attacks.map(a => a.title).filter(t => t && t.length >= 3)
  const hpj = await zoneImg(buf, ZONES.hp, 500).then(i => ask(i, 'This strip is the top-right of a Pokemon card. Read the HP number printed in it. If unreadable use "". Reply JSON only: {"hp": string (digits only)}')).catch(() => null)
  const hp = String(hpj?.hp ?? '').replace(/\D/g, '') || null
  const byId = new Map(dexIdx.cards.map(c => [c.id, c]))
  let hits = indexSearch(titles, hp, 15)
  if (!hits.length && hp) hits = indexSearch(titles, null, 15).filter(c => Math.abs(Number(c.hp) - Number(hp)) <= 20)   // HP may be misread by a digit
  hits = hits.filter(h => h.atkSim >= 0.8).map(h => ({ ...h, struct: structScore(read, byId.get(h.id)?.shape ?? []) ?? 0.5, via: 'titles' }))   // free-read titles on blurry crops are invented: only near-exact ones count
  // structure-first: every indexed card scored on attack count / damage / lines / letters (HP exact when read), best ones checked on artwork
  if (fpIdx.size > 15000) {
    const mineA = Float32Array.from(await artOnly(buf))
    const have = new Set(hits.map(h => h.id))
    const cand = artRank(mineA, 60).map(([id, art]) => { const c = byId.get(id); return { c, art, st: structScore(read, c.shape) ?? 0.5 } })
      .filter(x => x.art < 0.4 && !have.has(x.c.id)).sort((x, y) => (y.st - 1.2 * y.art) - (x.st - 1.2 * x.art)).slice(0, 8)
    hits = [...hits, ...cand.map(({ c, art, st }) => ({ id: c.id, name: c.name, set_name: c.set_name, number: c.number, set_total: c.set_total, image: c.image, hp: c.hp, attacks: c.attacks, artist: c.artist, prices: {}, atkSim: 0, struct: st, art, via: 'artwork index' }))]
  } else if (read.length) {
    const hpN = Number(hp) || null
    const pool = dexIdx.cards.filter(c => c.image && (!hpN || Number(c.hp) === hpN))
    const sc = pool.map(c => ({ c, st: structScore(read, c.shape) ?? 0 })).sort((x, y) => y.st - x.st).slice(0, hpN ? 40 : 80)
    const mine = await cardFp(buf)
    const have = new Set(hits.map(h => h.id))
    const extra = (await Promise.all(sc.filter(x => !have.has(x.c.id)).map(async ({ c, st }) => {
      const o = { id: c.id, name: c.name, set_name: c.set_name, number: c.number, set_total: c.set_total, image: c.image, hp: c.hp, attacks: c.attacks, artist: c.artist, prices: {}, atkSim: 0, struct: st, via: 'structure' }
      try { o.art = fpDist(mine, await refFpOf(o)).art } catch { o.art = null }
      return o
    }))).filter(o => o.art != null && o.art < 0.4).sort((x, y) => (y.struct - y.art) - (x.struct - x.art)).slice(0, 6)
    hits = [...hits, ...extra]
  }
  let emb = []
  if (EMBED_URL && embIdx.ids.length) {
    try {
      emb = embRank(await embedTile(buf), 10)
      const have = new Set(hits.map(h => h.id))
      for (const e of emb.slice(0, 8)) { const c = byId.get('tcgdex:' + e.id) ?? byId.get(e.id); if (c && !have.has(c.id)) hits.push({ id: c.id, name: c.name, set_name: c.set_name, number: c.number, set_total: c.set_total, image: c.image, hp: c.hp, attacks: c.attacks, artist: c.artist, prices: {}, atkSim: 0, struct: structScore(read, c.shape) ?? 0.5, via: 'embedding', art: null }) }
    } catch (e) { log.warn({ err: e.message }, 'embedding lookup failed') }
  }
  hits.sort((a, b) => (b.atkSim + 0.5 * b.struct - (b.art ?? 0.3)) - (a.atkSim + 0.5 * a.struct - (a.art ?? 0.3)))
  log.info({ titles, hp, read, emb: emb.slice(0, 3).map(e => e.id + ' ' + e.z + '/' + e.margin), top: hits.slice(0, 5).map(h => h.name + ' ' + h.id + ' ' + h.via + ' ' + h.atkSim + '/' + h.struct + '/' + h.art) }, 'attack box candidates')
  return { titles, hp, read, hits, emb }
}
app.get('/api/debug/structcount/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const read = (await atkBoxes(Buffer.from(t, 'base64'))).attacks.map(a => ({ descLines: a.descLines, damage: a.damage, letters: a.letters, words: a.titleWords }))
  const hp = Number(req.query.hp) || null
  const pool = dexIdx.cards.filter(c => !hp || Number(c.hp) === hp)
  const cnt = (f) => pool.filter(f).length
  const cntMatch = c => c.shape.length === read.length
  const dmg = c => cntMatch(c) && c.shape.every((a, i) => read[i].damage == null || a.damage === read[i].damage)
  const lines1 = c => dmg(c) && c.shape.every((a, i) => read[i].descLines == null || Math.abs(a.lines - read[i].descLines) <= 1)
  const words = c => lines1(c) && c.shape.every((a, i) => !read[i].letters?.length || a.words.length === read[i].letters.length)
  const lines0 = c => dmg(c) && c.shape.every((a, i) => read[i].descLines == null || a.lines === read[i].descLines)
  const sc = pool.map(c => structScore(read, c.shape) ?? 0)
  return { read, pool: pool.length, sameAttackCount: cnt(cntMatch), plusDamagePattern: cnt(dmg), plusLinesWithin1: cnt(lines1), plusLinesExact: cnt(lines0), plusTitleWordCount: cnt(words), score84: sc.filter(x => x >= 0.84).length, score90: sc.filter(x => x >= 0.9).length }
})
app.get('/api/debug/atkref', async (req) => {
  const c = dexIdx.cards.find(x => x.id === req.query.id); if (!c) return { none: true }
  const q = req.query.q ?? 'high'
  const buf = Buffer.from(await (await fetch(c.image.replace('/low.webp', '/' + q + '.webp'))).arrayBuffer())
  const w = req.query.blur ? await sharp(buf).resize({ width: 300 }).blur(Number(req.query.blur)).jpeg().toBuffer() : buf
  const r = await atkBoxes(w)
  return { real: c.shape, read: r.attacks.map(a => ({ descLines: a.descLines, descWords: a.descWords, damage: a.damage, title: a.title })) }
})
// ---- Artwork-shape index: the blur-proof 16x12 artwork fingerprint of every indexed card, so a photo can be ranked against all of them at once.
const fpIdx = new Map(), fpState = { building: false, done: 0, failed: 0, total: 0 }
async function artOnly(buf) {
  const card = await sharp(buf).resize(600, 840, { fit: 'fill' }).toBuffer()
  const [x1, y1, x2, y2] = ART
  return sharp(card).extract({ left: Math.round(x1 * 600), top: Math.round(y1 * 840), width: Math.round((x2 - x1) * 600), height: Math.round((y2 - y1) * 840) }).greyscale().normalise().resize(16, 12, { fit: 'fill' }).raw().toBuffer()
}
async function loadFp() {
  await pool.query('CREATE TABLE IF NOT EXISTS dex_fp (id text PRIMARY KEY, art bytea NOT NULL)')
  for (const r of (await pool.query('SELECT id, art FROM dex_fp')).rows) fpIdx.set(r.id, Float32Array.from(r.art))
  return fpIdx.size
}
async function buildFp(log) {
  if (fpState.building) return
  fpState.building = true; fpState.failed = 0
  try {
    const todo = dexIdx.cards.filter(c => c.image && !fpIdx.has(c.id))
    fpState.total = todo.length; fpState.done = 0
    let next = 0
    const worker = async () => {
      while (next < todo.length) {
        const c = todo[next++]
        try {
          let r
          for (let t = 0; t < 5; t++) { r = await fetch(c.image, { signal: AbortSignal.timeout(20000) }); if (r.ok || (r.status !== 503 && r.status !== 429)) break; await new Promise(z => setTimeout(z, 1500 * (t + 1))) }
          if (!r.ok) throw new Error('image ' + r.status)
          const art = await artOnly(Buffer.from(await r.arrayBuffer()))
          await pool.query('INSERT INTO dex_fp (id, art) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [c.id, art])
          fpIdx.set(c.id, Float32Array.from(art))
        } catch (e) { fpState.failed++; fpState.lastErr = e.message + (e.cause ? ' | ' + (e.cause.code ?? e.cause.message) : '') + ' ' + c.image }
        fpState.done++
      }
    }
    await Promise.all(Array.from({ length: 3 }, worker))
  } catch (e) { log?.warn?.({ err: e.message }, 'fp build failed') }
  fpState.building = false
}
// rank every indexed card by artwork shape against a photo (0 = identical shape)
function artRank(mineArt, limit = 200) {
  const out = []
  for (const [id, a] of fpIdx) out.push([id, +(1 - corr(mineArt, a)).toFixed(3)])
  return out.sort((x, y) => x[1] - y[1]).slice(0, limit)
}
app.get('/api/debug/fpindex', async () => ({ ...fpState, indexed: fpIdx.size, cards: dexIdx.cards.length }))
app.post('/api/debug/fpindex/build', async () => { buildFp(app.log); return { started: true } })
app.get('/api/debug/artsearch/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const buf = Buffer.from(t, 'base64')
  const mine = Float32Array.from(await artOnly(buf))
  const byId = new Map(dexIdx.cards.map(c => [c.id, c]))
  const read = (await atkBoxes(buf)).attacks.map(a => ({ descLines: a.descLines, damage: a.damage, letters: a.letters, words: a.titleWords }))
  const top = artRank(mine, 40).map(([id, art]) => { const c = byId.get(id); return { id, name: c?.name, set: c?.set_name, hp: c?.hp, art, struct: structScore(read, c?.shape ?? []) } })
  const k = top.findIndex(x => x.id === req.query.id)
  return { read, top: top.slice(0, 15), rankOfId: k < 0 ? null : k + 1 }
})
app.get('/api/debug/index', async () => ({ cards: dexIdx.cards.length, building: dexIdx.building, progress: dexIdx.progress, at: dexIdx.at }))
app.post('/api/debug/index/build', async (req) => { buildIndex(app.log); return { started: true } })
app.get('/api/debug/attackbox/:tile', async (req, reply) => {
  const st = await stored(); const t = (await tiles(st.image, st.grid))[Number(req.params.tile)]
  if (!t) return reply.code(404).send({})
  const r = await attackCandidates(t, app.log)
  return { titles: r.titles, hp: r.hp, read: r.read, hits: r.hits.map(h => ({ id: h.id, name: h.name, hp: h.hp, attacks: h.attacks, atkSim: h.atkSim, struct: h.struct })) }
})
app.get('/api/debug/index/search', async (req) => indexSearch(String(req.query.titles ?? '').split(',').filter(Boolean), req.query.hp))
// ---- Image-embedding index: DINOv2 (artwork crop) + CLIP (whole card) vectors of every reference card, computed by the 'embed' sidecar.
// A photo is embedded the same way and ranked against all of them (z-scored sum of both cosine similarities). Robust to blur/glare where OCR is not.
const EMBED_URL = process.env.EMBED_URL
const embIdx = { ids: [], dino: new Float32Array(0), clip: new Float32Array(0) }
const ED = 384, EC = 768   // art: DINOv3-small (384), card: SigLIP2-base (768); table dex_emb2 (the old DINOv2/CLIP table dex_emb is kept unused)
const EMB_W = [0.6, 1.4]   // z-score weights art/card: 30/70 fusion won the 22k-pool test; scaled to sum 2 so embBonus margins keep their meaning
const f32 = (b) => new Float32Array(new Uint8Array(b).buffer)
async function loadEmb() {
  await pool.query('CREATE TABLE IF NOT EXISTS dex_emb2 (id text PRIMARY KEY, dino bytea NOT NULL, clip bytea NOT NULL)')
  const rows = (await pool.query('SELECT id, dino, clip FROM dex_emb2 ORDER BY id')).rows
  const dino = new Float32Array(rows.length * ED), clip = new Float32Array(rows.length * EC)
  rows.forEach((r, i) => { dino.set(f32(r.dino), i * ED); clip.set(f32(r.clip), i * EC) })
  embIdx.ids = rows.map(r => r.id); embIdx.dino = dino; embIdx.clip = clip
  return rows.length
}
function embedTile(buf) {   // plain http: the sidecar is on the private stack network, no proxy
  return new Promise((resolve, reject) => {
    const u = new URL(EMBED_URL + '/embed')
    const rq = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-length': buf.length }, timeout: 60000 }, res => {
      const ch = []; res.on('data', c => ch.push(c)); res.on('end', () => { try { res.statusCode === 200 ? resolve(JSON.parse(Buffer.concat(ch))) : reject(new Error('embed ' + res.statusCode)) } catch (e) { reject(e) } })
    })
    rq.on('timeout', () => rq.destroy(new Error('embed timeout'))); rq.on('error', reject); rq.end(buf)
  })
}
function embRank(q, k = 10) {
  const n = embIdx.ids.length; if (!n) return []
  const zs = (dim, M, v) => {
    const out = new Float64Array(n); let m = 0
    for (let i = 0; i < n; i++) { let d = 0; const o = i * dim; for (let j = 0; j < dim; j++) d += M[o + j] * v[j]; out[i] = d; m += d }
    m /= n; let sd = 0; for (let i = 0; i < n; i++) sd += (out[i] - m) ** 2; sd = Math.sqrt(sd / n) || 1
    for (let i = 0; i < n; i++) out[i] = (out[i] - m) / sd
    return out
  }
  const a = zs(ED, embIdx.dino, q.art), b = zs(EC, embIdx.clip, q.card)
  const comb = Array.from({ length: n }, (_, i) => [i, EMB_W[0] * a[i] + EMB_W[1] * b[i]]).sort((x, y) => y[1] - x[1]).slice(0, k)
  return comb.map(([i, z], r) => ({ id: embIdx.ids[i], rank: r + 1, z: Math.round(z * 100) / 100, margin: Math.round((z - comb[Math.min(r + 1, comb.length - 1)][1]) * 100) / 100 }))
}
// bonus added to a candidate's text score: rank 1 with a clear margin is strong evidence, lower ranks are weak hints
const embBonus = (e) => e.rank === 1 ? (e.margin >= 1.5 ? 5 : 4) : e.rank <= 3 ? 2 : 1
app.get('/api/debug/embindex', async () => ({ vectors: embIdx.ids.length, sidecar: !!EMBED_URL }))
app.post('/api/debug/embindex', async (req) => {   // bulk import of precomputed vectors: {rows:[{id, d: base64 float32[384], c: base64 float32[512]}]}
  await pool.query('CREATE TABLE IF NOT EXISTS dex_emb2 (id text PRIMARY KEY, dino bytea NOT NULL, clip bytea NOT NULL)')
  let n = 0
  for (const r of req.body?.rows ?? []) { await pool.query('INSERT INTO dex_emb2 (id, dino, clip) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET dino=$2, clip=$3', [r.id, Buffer.from(r.d, 'base64'), Buffer.from(r.c, 'base64')]); n++ }
  return { imported: n }
})
app.post('/api/debug/embindex/load', async () => ({ loaded: await loadEmb() }))
app.post('/api/debug/embsearch', async (req, reply) => {   // {image: base64 card photo} -> top matches
  if (!EMBED_URL || !embIdx.ids.length) return reply.code(409).send({ message: 'embedding index not ready' })
  const t0 = Date.now(); const q = await embedTile(Buffer.from(req.body.image, 'base64')); const t1 = Date.now()
  const byId = new Map(dexIdx.cards.map(c => [c.id, c]))
  return { embedMs: t1 - t0, rankMs: Date.now() - t1, top: embRank(q, 10).map(e => ({ ...e, name: (byId.get('tcgdex:' + e.id) ?? byId.get(e.id))?.name })) }
})
// desktop first run: import the shipped reference vectors (ids.json + art.bin + card.bin in EMB_SEED_DIR) when the table is empty
async function seedEmb() {
  const dir = process.env.EMB_SEED_DIR; if (!dir || !existsSync(path.join(dir, 'ids.json'))) return
  await pool.query('CREATE TABLE IF NOT EXISTS dex_emb2 (id text PRIMARY KEY, dino bytea NOT NULL, clip bytea NOT NULL)')
  if (Number((await pool.query('SELECT count(*) FROM dex_emb2')).rows[0].count) > 0) return
  const ids = JSON.parse(readFileSync(path.join(dir, 'ids.json'), 'utf8')), art = readFileSync(path.join(dir, 'art.bin')), card = readFileSync(path.join(dir, 'card.bin'))
  for (let i = 0; i < ids.length; i++) await pool.query('INSERT INTO dex_emb2 (id, dino, clip) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [ids[i], art.subarray(i * ED * 4, (i + 1) * ED * 4), card.subarray(i * EC * 4, (i + 1) * EC * 4)])
  app.log.info({ n: ids.length }, 'embedding vectors seeded')
}
seedEmb().catch(e => app.log.warn({ err: e.message }, 'embedding seed failed')).then(() => loadEmb()).then(n => app.log.info({ n }, 'embedding index loaded')).catch(e => app.log.warn({ err: e.message }, 'embedding index load failed'))
// desktop first run: import the prebuilt card index (dex_cards.ndjson, dex_fp.ndjson in EMB_SEED_DIR) when those tables are empty
async function seedIndex() {
  const dir = process.env.EMB_SEED_DIR; if (!dir) return
  const jobs = [['dex_cards', 'dex_cards.ndjson', 'CREATE TABLE IF NOT EXISTS dex_cards (id text PRIMARY KEY, data jsonb NOT NULL, at timestamptz DEFAULT now())', (r) => ['INSERT INTO dex_cards (id, data) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [r.id, JSON.stringify(r.data)]]],
    ['dex_fp', 'dex_fp.ndjson', 'CREATE TABLE IF NOT EXISTS dex_fp (id text PRIMARY KEY, art bytea NOT NULL)', (r) => ['INSERT INTO dex_fp (id, art) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [r.id, Buffer.from(r.art, 'base64')]]]]
  for (const [table, file, ddl, ins] of jobs) {
    const f = path.join(dir, file); if (!existsSync(f)) continue
    await pool.query(ddl)
    if (Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count) > 0) continue
    let n = 0
    for (const line of readFileSync(f, 'utf8').split('\n')) { if (!line) continue; await pool.query(...ins(JSON.parse(line))); n++ }
    app.log.info({ table, n }, 'card index seeded')
  }
}
seedIndex().catch(e => app.log.warn({ err: e.message }, 'index seed failed')).then(() => loadIndex()).then(async n => { app.log.info({ n }, 'attack index loaded'); if (n < 15000) buildIndex(app.log); else { const f = await loadFp(); app.log.info({ f }, 'art index loaded'); if (f < n * 0.98) buildFp(app.log) } }).catch(e => app.log.warn({ err: e.message }, 'attack index load failed'))
// Prices of TCGdex-sourced cards were saved empty before prices were read from pricing.tcgplayer: refetch the ones in the binder, then twice a day
async function refreshBinderPrices() {
  try {
    const { rows } = await pool.query("SELECT DISTINCT col.card_id FROM collection col JOIN cards c ON c.id = col.card_id WHERE col.card_id LIKE 'tcgdex:%'")
    let n = 0
    for (const { card_id } of rows) {
      try { const card = await getCardLive(card_id); await saveCard(card); n++ } catch (e) { app.log.warn({ err: e.message, card_id }, 'price refresh failed') }
    }
    app.log.info({ n, of: rows.length }, 'binder prices refreshed')
  } catch (e) { app.log.warn({ err: e.message }, 'binder price refresh failed') }
}
setTimeout(refreshBinderPrices, 30000); setInterval(refreshBinderPrices, 12 * 3600e3)
app.get('/api/health', async () => ({ ok: true }))
// index.html and the service worker must never be cached, or clients keep running old builds
const NO_CACHE = /(^|\/)(index\.html|sw\.js|registerSW\.js|manifest\.webmanifest|workbox-[^/]*\.js)$/
app.register(fastifyStatic, {
  root: process.env.WEB_DIR || path.join(here, '../public'), wildcard: false,
  setHeaders: (res, p) => { if (NO_CACHE.test(p)) res.header('Cache-Control', 'no-cache') },
})
app.setNotFoundHandler((_, reply) => reply.header('Cache-Control', 'no-cache').sendFile('index.html'))

for (let i = 0; ; i++) {
  try { await pool.query(readFileSync(process.env.SCHEMA_FILE || path.join(here, '../schema.sql'), 'utf8')); break }
  catch (e) { if (i > 20) throw e; await new Promise(r => setTimeout(r, 1500)) }
}
// photo saved before fingerprints existed
try { const st = await stored(); if (st?.image && !st.photo_id) await pool.query("UPDATE last_scan SET photo_id=$1 WHERE id='me'", [await photoIdFor(st.image)]) } catch (e) { console.warn('photo backfill failed', e.message) }
// ---- Admin area: point the app at an Ollama endpoint without redeploying
const needAdmin = (req, reply) => { if (ADMIN_TOKEN && req.headers['x-admin-token'] !== ADMIN_TOKEN) { reply.code(401).send({ message: 'Admin token required' }); return false } return true }
const cleanUrl = (u) => { try { const x = new URL(String(u).trim()); return /^https?:$/.test(x.protocol) ? x.origin : null } catch { return null } }
async function probeOllama(url) {
  const r = await fetch(url + '/api/tags', { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error('Ollama answered HTTP ' + r.status)
  return ((await r.json()).models ?? []).map(m => m.name)
}
if (!ADMIN_TOKEN) app.log.warn('ADMIN_TOKEN is not set: the admin routes (Ollama address, models) are open to anyone who can reach this app')
app.get('/api/admin/ollama', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!needAdmin(req, reply)) return
  return { url: ollamaUrl(), model: ollamaModel(), fromSettings: !!settings.ollama_url, tokenRequired: !!ADMIN_TOKEN,
    warning: ADMIN_TOKEN ? null : 'No ADMIN_TOKEN is set: anyone who can reach this app can change the Ollama address, which makes the server send requests to it. Set ADMIN_TOKEN unless only you can reach this app.' }
})
app.post('/api/admin/ollama/test', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.body?.url); if (!url) return reply.code(400).send({ message: 'Enter a full address like http://host:11434' })
  try { const models = await probeOllama(url); return { ok: true, models, hasModel: req.body?.model ? models.includes(req.body.model) : null } }
  catch (e) { return { ok: false, error: /blocked by|403/.test(e.message + (e.cause?.message ?? '')) ? 'Blocked by the network policy: an admin must allow this host first' : (e.cause?.message ?? e.message) } }
})
app.put('/api/admin/ollama', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.body?.url), model = String(req.body?.model ?? '').trim()
  if (!url || !model) return reply.code(400).send({ message: 'Address and model are both required' })
  for (const [k, v] of [['ollama_url', url], ['ollama_model', model]]) await pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [k, JSON.stringify(v)])
  settings.ollama_url = url; settings.ollama_model = model
  return { ok: true, url, model }
})
app.delete('/api/admin/ollama', async (req, reply) => {   // back to the environment defaults
  if (!needAdmin(req, reply)) return
  await pool.query("DELETE FROM settings WHERE key IN ('ollama_url','ollama_model')"); delete settings.ollama_url; delete settings.ollama_model
  return { ok: true, url: ollamaUrl(), model: ollamaModel() }
})
// saved endpoints (name + address) so you can flip between local and remote Ollama hosts
const endpoints = () => Array.isArray(settings.ollama_endpoints) ? settings.ollama_endpoints : []
const saveEndpoints = async (list) => { settings.ollama_endpoints = list; await pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', ['ollama_endpoints', JSON.stringify(list)]) }
app.get('/api/admin/endpoints', async (req, reply) => { if (!needAdmin(req, reply)) return; return { endpoints: endpoints() } })
app.put('/api/admin/endpoints', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.body?.url), name = String(req.body?.name ?? '').trim().slice(0, 40)
  if (!url || !name) return reply.code(400).send({ message: 'Give the endpoint a name and a full address' })
  await saveEndpoints([...endpoints().filter(e => e.url !== url && e.name !== name), { name, url }].slice(-20))
  return { endpoints: endpoints() }
})
app.delete('/api/admin/endpoints', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.query?.url); await saveEndpoints(endpoints().filter(e => e.url !== url)); return { endpoints: endpoints() }
})
// model pull / delete on the chosen host (Ollama does the downloading)
const pulls = new Map()   // url|model -> { status, pct, done, error, ctl }
const pullView = (p) => p && { status: p.status, pct: p.pct, done: p.done, error: p.error }
app.post('/api/admin/ollama/pull', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.body?.url), model = String(req.body?.model ?? '').trim()
  if (!url || !model) return reply.code(400).send({ message: 'Address and model name are required' })
  const key = url + '|' + model
  if (pulls.get(key) && !pulls.get(key).done) return pullView(pulls.get(key))
  const p = { status: 'starting', pct: 0, done: false, error: null, ctl: new AbortController() }; pulls.set(key, p)
  ;(async () => {
    try {
      const r = await fetch(url + '/api/pull', { method: 'POST', body: JSON.stringify({ model, stream: true }), signal: p.ctl.signal })
      if (!r.ok) throw new Error('Ollama answered HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200))
      let buf = ''
      for await (const chunk of r.body) {
        buf += Buffer.from(chunk).toString('utf8'); const lines = buf.split('\n'); buf = lines.pop()
        for (const l of lines) { if (!l.trim()) continue; const j = JSON.parse(l); if (j.error) throw new Error(j.error); p.status = j.status; if (j.total) p.pct = Math.round(100 * (j.completed ?? 0) / j.total) }
      }
      p.status = 'done'; p.pct = 100
    } catch (e) { p.error = p.ctl.signal.aborted ? 'Cancelled' : (/blocked by|403/.test(e.message + (e.cause?.message ?? '')) ? 'Blocked by the network policy: an admin must allow this host first' : (e.cause?.message ?? e.message)) }
    p.done = true; setTimeout(() => pulls.delete(key), 10 * 60 * 1000)
  })()
  return pullView(p)
})
app.get('/api/admin/ollama/pull', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  return pullView(pulls.get(cleanUrl(req.query?.url) + '|' + String(req.query?.model ?? '').trim())) ?? { done: true, status: 'idle' }
})
app.delete('/api/admin/ollama/pull', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  pulls.get(cleanUrl(req.query?.url) + '|' + String(req.query?.model ?? '').trim())?.ctl.abort(); return { ok: true }
})
app.delete('/api/admin/ollama/model', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const url = cleanUrl(req.query?.url), model = String(req.query?.model ?? '').trim()
  if (!url || !model) return reply.code(400).send({ message: 'Address and model are required' })
  if (url === ollamaUrl() && model === ollamaModel()) return reply.code(400).send({ message: 'That is the model in use. Switch to another first.' })
  try { const r = await fetch(url + '/api/delete', { method: 'DELETE', body: JSON.stringify({ model }), signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('Ollama answered HTTP ' + r.status); return { ok: true } }
  catch (e) { return reply.code(502).send({ message: e.cause?.message ?? e.message }) }
})
// export the prebuilt card index (public TCGdex data + art fingerprints) so the desktop app can ship it: NDJSON, one row per line
app.get('/api/admin/dexdump/:table', async (req, reply) => {
  if (!needAdmin(req, reply)) return
  const t = req.params.table
  if (t === 'dex_cards') return reply.type('application/x-ndjson').send((await pool.query('SELECT id, data FROM dex_cards ORDER BY id')).rows.map(r => JSON.stringify(r)).join('\n'))
  if (t === 'dex_fp') return reply.type('application/x-ndjson').send((await pool.query('SELECT id, art FROM dex_fp ORDER BY id')).rows.map(r => JSON.stringify({ id: r.id, art: Buffer.from(r.art).toString('base64') })).join('\n'))
  return reply.code(404).send({ message: 'Unknown table' })
})
// debug routes are for development only: off unless DEBUG_ROUTES=1
app.addHook('onRequest', async (req, reply) => { if (!DEBUG_ROUTES && req.url.startsWith('/api/debug')) reply.code(404).send({ message: 'Not found' }) })
for (const r of (await pool.query('SELECT key, value FROM settings')).rows) settings[r.key] = r.value
await app.listen({ port: Number(PORT), host: '0.0.0.0' })
// queued scans survive restarts; one that was mid-scan starts over
await pool.query("UPDATE photos SET status='queued' WHERE status='scanning'").catch(() => {})
work(app.log).catch(e => app.log.error({ err: e.message }, 'queue worker failed'))
