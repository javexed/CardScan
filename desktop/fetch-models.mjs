// Download the two embedding models into ../embed/models (run in CI and for local packaging). Node 20+.
import fs from 'fs'
const HF = 'https://huggingface.co'
const files = [
  ['onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX', 'onnx/model.onnx', '../embed/models/dv3/model.onnx'],
  ['onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX', 'onnx/model.onnx_data', '../embed/models/dv3/model.onnx_data'],
  ['onnx-community/siglip2-base-patch16-224-ONNX', 'onnx/vision_model.onnx', '../embed/models/sig2.onnx'],
]
for (const [repo, file, dest] of files) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) { console.log('have', dest); continue }
  fs.mkdirSync(dest.replace(/\/[^/]+$/, ''), { recursive: true })
  const r = await fetch(`${HF}/${repo}/resolve/main/${file}`, { redirect: 'follow' })
  if (!r.ok) throw new Error(`${repo}/${file}: HTTP ${r.status}`)
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer())); console.log('got', dest, fs.statSync(dest).size)
}
