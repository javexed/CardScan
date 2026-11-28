// Build desktop/seed (reference vectors shipped with the app) from the embedtest caches. Usage: node make-seed.mjs ../../embedtest
// Also needs dex_cards.ndjson and dex_fp.ndjson in seed/: curl -H "x-admin-token: ..." <server>/api/admin/dexdump/dex_cards (and dex_fp) > seed/<table>.ndjson
import fs from 'fs'
const d = process.argv[2] || '../../embedtest'
const pool = JSON.parse(fs.readFileSync(`${d}/tcgdex.json`, 'utf8')).filter(c => fs.existsSync(`${d}/refs/${c.id.replace(/[^\w-]/g, '_')}.webp`))
fs.mkdirSync('seed', { recursive: true })
fs.writeFileSync('seed/ids.json', JSON.stringify(pool.map(c => c.id)))
fs.copyFileSync(`${d}/cache/dv3_art.bin`, 'seed/art.bin'); fs.copyFileSync(`${d}/cache/sig2_card.bin`, 'seed/card.bin')
console.log('seed', pool.length)
