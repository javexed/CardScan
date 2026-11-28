// Query GPU/RAM and Ollama, suggest a model, emit warnings. Usage: node hw.mjs [ollamaUrl]
import { execFileSync } from 'child_process'
import os from 'os'
import fs from 'fs'

const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null } }

export function queryGpu() {
  const nv = run('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,utilization.gpu,temperature.gpu,driver_version', '--format=csv,noheader,nounits'])
  if (nv) {
    const [name, total, free, util, temp, driver] = nv.trim().split('\n')[0].split(',').map(s => s.trim())
    return { kind: 'nvidia', name, vramTotalGb: +total / 1024, vramFreeGb: +free / 1024, util: +util, tempC: +temp, driver }
  }
  if (process.platform === 'darwin') {
    const sp = run('system_profiler', ['SPDisplaysDataType']) || ''
    const name = (sp.match(/Chipset Model: (.+)/) || [])[1] || 'Apple GPU'
    const ramGb = os.totalmem() / 2 ** 30
    return { kind: 'apple', name, vramTotalGb: ramGb * 0.65, vramFreeGb: Math.max(0, (os.freemem() / 2 ** 30) * 0.65), unified: true }   // Metal can use roughly 2/3 of unified memory
  }
  return { kind: 'none', name: 'no supported GPU found', vramTotalGb: 0, vramFreeGb: 0 }
}

async function ollama(url, path) {
  try { const r = await fetch(url + path, { signal: AbortSignal.timeout(4000) }); return r.ok ? await r.json() : null } catch {}
  const o = run('curl', ['-s', '--max-time', '4', url + path])   // fallback for environments where Node's proxy handling fails
  try { return o ? JSON.parse(o) : null } catch { return null }
}

export function suggest(gpu, models, installed = []) {
  const fits = models.filter(m => m.vramGb <= gpu.vramFreeGb)
  const pool = fits.length ? fits : []
  const score = m => m.names * 10 - m.secPerCard   // accuracy first, speed breaks ties
  const ranked = [...pool].sort((a, b) => score(b) - score(a))
  const cpuFallback = [...models].sort((a, b) => a.vramGb - b.vramGb)[0]
  return { best: ranked[0] || cpuFallback, runnerUp: ranked[1] || null, fitsGpu: !!ranked.length, installed: installed.includes((ranked[0] || cpuFallback).name) }
}

export async function check(url = 'http://localhost:11434', catalog = JSON.parse(fs.readFileSync(new URL('./models.json', import.meta.url))).models) {
  const gpu = queryGpu()
  const sys = { ramGb: os.totalmem() / 2 ** 30, cores: os.cpus().length }
  const tags = await ollama(url, '/api/tags'), ps = await ollama(url, '/api/ps')
  const installed = (tags?.models ?? []).map(m => m.name)
  const loaded = (ps?.models ?? []).map(m => ({ name: m.name, sizeGb: m.size / 2 ** 30, gpuPct: m.size ? Math.round(100 * m.size_vram / m.size) : 0 }))
  const rec = suggest(gpu, catalog, installed)
  const warnings = []
  if (!tags) warnings.push(`Ollama is not reachable at ${url}.`)
  if (gpu.kind === 'none') warnings.push('No supported GPU found: models will run on the CPU and be slow.')
  else if (!rec.fitsGpu) warnings.push(`No model fits in ${gpu.vramFreeGb.toFixed(1)} GB of free VRAM; ${rec.best.name} will spill to the CPU (5-10x slower).`)
  if (gpu.kind === 'nvidia' && gpu.vramTotalGb - gpu.vramFreeGb > 1 && !loaded.length) warnings.push(`Another program is using ${(gpu.vramTotalGb - gpu.vramFreeGb).toFixed(1)} GB of GPU memory.`)
  if (gpu.tempC > 80) warnings.push(`GPU is hot (${gpu.tempC} °C).`)
  for (const l of loaded) if (l.gpuPct < 100) warnings.push(`${l.name} is only ${l.gpuPct}% on the GPU; the rest runs on the CPU and is slow.`)
  if (tags && !rec.installed) warnings.push(`Recommended model ${rec.best.name} is not downloaded yet.`)
  return { gpu, sys, installed, loaded, recommendation: rec, warnings }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await check(process.argv[2]), null, 2))
