// Image-embedding sidecar: POST a card photo (raw JPEG/PNG bytes) to /embed and get
//   art:  DINOv3-small CLS vector of the ARTWORK crop (384)   card: SigLIP2-base pooled vector of the whole card (768)
// Both are L2-normalised. Reference vectors in the app were computed with exactly this code (embedtest/embed.mjs).
import http from 'node:http'
import path from 'node:path'
const MODELS_DIR = process.env.MODELS_DIR || 'models'
import sharp from 'sharp'
import * as ort from 'onnxruntime-node'
const ART = [0.07, 0.12, 0.93, 0.52]
const MODELS = {
  art: { file: path.join(MODELS_DIR, 'dv3', 'model.onnx'), mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
  card: { file: path.join(MODELS_DIR, 'sig2.onnx'), mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] },
}
const sess = {}
for (const [k, m] of Object.entries(MODELS)) sess[k] = await ort.InferenceSession.create(m.file, { intraOpNumThreads: 1 })
async function prep(buf, m, region) {
  let img = sharp(buf).rotate()
  const { width: W, height: H } = await img.metadata()
  if (region === 'art') img = sharp(await img.extract({ left: Math.round(ART[0] * W), top: Math.round(ART[1] * H), width: Math.round((ART[2] - ART[0]) * W), height: Math.round((ART[3] - ART[1]) * H) }).toBuffer())
  else { const dx = Math.round(W * 0.03), dy = Math.round(H * 0.03); img = sharp(await img.extract({ left: dx, top: dy, width: W - 2 * dx, height: H - 2 * dy }).toBuffer()) }
  const { data } = await img.resize(224, 224, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const f = new Float32Array(3 * 224 * 224)
  for (let i = 0; i < 224 * 224; i++) for (let c = 0; c < 3; c++) f[c * 224 * 224 + i] = (data[i * 3 + c] / 255 - m.mean[c]) / m.std[c]
  return new ort.Tensor('float32', f, [1, 3, 224, 224])
}
const norm = (v) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return Array.from(v, x => Math.round(x / n * 1e6) / 1e6) }
let busy = Promise.resolve()
async function embed(buf) {
  const a = (await sess.art.run({ pixel_values: await prep(buf, MODELS.art, 'art') })).last_hidden_state
  const c = (await sess.card.run({ pixel_values: await prep(buf, MODELS.card, 'card') })).pooler_output
  return { art: norm(a.data.slice(0, a.dims[2])), card: norm(c.data) }
}
http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/embed') { res.writeHead(req.url === '/health' ? 200 : 404).end(); return }
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    busy = busy.then(async () => {   // one at a time keeps memory flat
      try { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await embed(Buffer.concat(chunks)))) }
      catch (e) { res.writeHead(500).end(JSON.stringify({ error: e.message })) }
    })
  })
}).listen(Number(process.env.PORT || 8080), () => console.log('embed ready'))
