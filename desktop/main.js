// CardScan desktop shell: first-run setup (Ollama + model), then runs the API (embedded Postgres) and embed sidecar locally.
const { app, BrowserWindow, ipcMain, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const net = require('net')
const { fork } = require('child_process')

const OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434'
let api, embed, win
const cfgFile = () => path.join(app.getPath('userData'), 'config.json')
const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) } catch { return {} } }
const writeCfg = (c) => fs.writeFileSync(cfgFile(), JSON.stringify(c))
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }); s.on('error', rej) })
const waitFor = async (port) => { for (let i = 0; i < 240; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return } catch {} await new Promise(r => setTimeout(r, 500)) } throw new Error('The CardScan service did not start') }
const res = (...p) => app.isPackaged ? path.join(process.resourcesPath, ...p) : path.join(__dirname, ...p)
const ollamaUp = async () => { try { return (await fetch(OLLAMA + '/api/tags', { signal: AbortSignal.timeout(3000) })).ok } catch { return false } }
const installedModels = async () => { try { return ((await (await fetch(OLLAMA + '/api/tags')).json()).models ?? []).map(m => m.name) } catch { return [] } }

async function startServices(model) {
  const port = await freePort(), embedPort = await freePort()
  const eroot = app.isPackaged ? path.join(process.resourcesPath, 'embed-server') : path.join(__dirname, '../embed')
  embed = fork(path.join(eroot, 'server.mjs'), [], { env: { ...process.env, PORT: String(embedPort), MODELS_DIR: app.isPackaged ? path.join(process.resourcesPath, 'models') : path.join(eroot, 'models') }, stdio: 'inherit' })
  const root = app.isPackaged ? path.join(process.resourcesPath, 'app-server') : path.join(__dirname, '../api')
  api = fork(path.join(root, 'src/server.js'), [], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(app.getPath('userData'), 'db'), DESKTOP: '1', EMBED_URL: `http://127.0.0.1:${embedPort}`, OLLAMA_URL: OLLAMA, OLLAMA_MODEL: model, EMB_SEED_DIR: res('seed'), SCHEMA_FILE: app.isPackaged ? undefined : path.join(__dirname, '../db/schema.sql'), WEB_DIR: app.isPackaged ? path.join(process.resourcesPath, 'web-dist') : path.join(__dirname, '../web/dist') },   // no DATABASE_URL: embedded Postgres
    stdio: 'inherit',
  })
  api.on('exit', (code) => { if (!app.isQuitting) { console.error('API exited', code); app.quit() } })
  await waitFor(port)
  return port
}

const newWin = () => new BrowserWindow({ width: 1200, height: 900, title: 'CardScan', webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } })

async function boot() {
  win = newWin()
  const cfg = readCfg()
  if (cfg.model && await ollamaUp() && (await installedModels()).includes(cfg.model)) {
    win.loadURL('data:text/html,<body style="font:16px system-ui;padding:40px">Starting CardScan…')
    win.loadURL(`http://127.0.0.1:${await startServices(cfg.model)}/`)
  } else win.loadFile(path.join(__dirname, 'setup.html'))
}

ipcMain.handle('hardware', async (_e, ollamaUrl) => { const { check } = await import('./hw.mjs'); return check(ollamaUrl || OLLAMA) })
ipcMain.handle('setup:check', async () => {
  const { check } = await import('./hw.mjs'); const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'models.json'), 'utf8')).models
  const r = await check(OLLAMA, catalog)
  return { ...r, ollamaUp: await ollamaUp(), catalog }
})
ipcMain.handle('setup:open-ollama', () => shell.openExternal('https://ollama.com/download'))
// One-click Ollama install (Windows): download the official installer and run it silently.
// Falls back to the download page on other systems or on any failure.
ipcMain.handle('setup:install-ollama', async (e) => {
  const send = (status, pct = 0) => e.sender.send('setup:install-progress', { status, pct })
  if (process.platform !== 'win32') { shell.openExternal('https://ollama.com/download'); return { error: 'Automatic install is Windows-only: opened the download page instead.' } }
  try {
    const dest = path.join(app.getPath('temp'), 'OllamaSetup.exe')
    const r = await fetch('https://ollama.com/download/OllamaSetup.exe')
    if (!r.ok) throw new Error('Download failed (HTTP ' + r.status + ')')
    const total = Number(r.headers.get('content-length')) || 0; let got = 0
    const out = fs.createWriteStream(dest)
    for await (const chunk of r.body) { got += chunk.length; if (!out.write(chunk)) await new Promise(ok => out.once('drain', ok)); send('Downloading Ollama', total ? Math.round(100 * got / total) : 0) }
    await new Promise((ok, bad) => out.end(err => err ? bad(err) : ok()))
    send('Installing Ollama (this can take a minute)', 100)
    const code = await new Promise((ok, bad) => { const p = require('child_process').spawn(dest, ['/SILENT', '/NORESTART'], { stdio: 'ignore' }); p.on('error', bad); p.on('exit', ok) })
    if (code !== 0) throw new Error('The Ollama installer exited with code ' + code)
    send('Waiting for Ollama to start', 100)
    for (let i = 0; i < 60; i++) { if (await ollamaUp()) { fs.rm(dest, { force: true }, () => {}); return { ok: true } } await new Promise(ok => setTimeout(ok, 1000)) }
    throw new Error('Ollama installed but did not start. Open it from the Start menu, then press check again.')
  } catch (err) { send('error'); return { error: err.message } }
})
ipcMain.handle('setup:pull', async (e, model) => {
  const send = (p) => e.sender.send('setup:progress', p)
  try {
    const r = await fetch(OLLAMA + '/api/pull', { method: 'POST', body: JSON.stringify({ model, stream: true }) })
    if (!r.ok) throw new Error('Ollama answered HTTP ' + r.status)
    let buf = ''; const dec = new TextDecoder()
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true }); const lines = buf.split('\n'); buf = lines.pop()
      for (const l of lines) { if (!l.trim()) continue; const j = JSON.parse(l); if (j.error) throw new Error(j.error); send({ status: j.status, pct: j.total ? Math.round(100 * (j.completed ?? 0) / j.total) : 0 }) }
    }
    return { ok: true }
  } catch (err) { send({ status: 'error', pct: 0, error: err.message }); return { error: err.message } }
})
ipcMain.handle('setup:launch', async (_e, model) => {
  writeCfg({ ...readCfg(), model })
  const port = await startServices(model)
  win.loadURL(`http://127.0.0.1:${port}/`)
})
app.whenReady().then(boot).catch((e) => { console.error(e); app.quit() })
app.on('before-quit', () => { app.isQuitting = true; api?.kill(); embed?.kill() })
app.on('window-all-closed', () => app.quit())
