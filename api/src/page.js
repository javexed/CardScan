import sharp from 'sharp'
// Whole-page perspective fix: find every card's yellow border blob, check the centres form an r x c grid,
// then warp the page so those centres sit on an even lattice. Returns { image (base64), grid: 'RxC' } or null.
function solveN(A, b) {   // least squares for the 8 homography unknowns via normal equations
  const n = 8, M = Array.from({ length: n }, () => new Array(n + 1).fill(0))
  for (let k = 0; k < A.length; k++) for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += A[k][i] * A[k][j]; M[i][n] += A[k][i] * b[k] }
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i
    ;[M[c], M[p]] = [M[p], M[c]]
    if (Math.abs(M[c][c]) < 1e-12) return null
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c] / M[c][c]; for (let j = c; j <= n; j++) M[i][j] -= f * M[c][j] }
  }
  return M.map((row, i) => row[n] / row[i])
}
function blobs(d, w, h, ch, loose) {
  const mask = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) { const R = d[i * ch], G = d[i * ch + 1], B = d[i * ch + 2]; mask[i] = (loose ? R > 110 && G > 95 && R - B > 35 && G - B > 20 : R > 140 && G > 120 && R - B > 60 && G - B > 40) ? 1 : 0 }
  const lab = new Int32Array(w * h), out = []
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i]) continue
    const st = [i]; lab[i] = out.length + 1; let n = 0, x0 = w, x1 = 0, y0 = h, y1 = 0
    while (st.length) {
      const p = st.pop(); n++
      const x = p % w, y = (p - x) / w
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) if (q >= 0 && mask[q] && !lab[q]) { lab[q] = out.length + 1; st.push(q) }
    }
    out.push({ n, x0, x1, y0, y1 })
  }
  return out
}
function layout(list) {   // sort card blobs into rows x cols; null if they do not form a clean grid
  const n = list.length
  const hAvg = list.reduce((t, b) => t + (b.y1 - b.y0), 0) / n
  for (const [r, c] of [[3, 3], [4, 3], [3, 4], [2, 2], [2, 3], [3, 2], [4, 4], [2, 4], [4, 2], [1, 3], [1, 4]]) {
    if (r * c !== n) continue
    const s = [...list].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1)), rows = []
    for (let i = 0; i < r; i++) rows.push(s.slice(i * c, (i + 1) * c).sort((a, b) => (a.x0 + a.x1) - (b.x0 + b.x1)))
    const ok = rows.every(row => { const ys = row.map(b => (b.y0 + b.y1) / 2); return Math.max(...ys) - Math.min(...ys) < hAvg * 0.6 })
    // each row must sit below the previous one
    const ordered = rows.every((row, i) => i === 0 || row.every((b, j) => (b.y0 + b.y1) / 2 > (rows[i - 1][j].y0 + rows[i - 1][j].y1) / 2))
    // neighbouring rows / columns must be one card apart: a bigger jump means a whole row or column was missed, and two overlapping blobs are one card split in two
    const wAvg = list.reduce((t, b) => t + (b.x1 - b.x0), 0) / n
    const cy = (b) => (b.y0 + b.y1) / 2, cx = (b) => (b.x0 + b.x1) / 2
    const rowGap = rows.every((row, i) => i === 0 || (row.reduce((t, b) => t + cy(b), 0) - rows[i - 1].reduce((t, b) => t + cy(b), 0)) / c < hAvg * 1.5)
    const colGap = rows.every(row => row.every((b, j) => j === 0 || cx(b) - cx(row[j - 1]) < wAvg * 1.6))
    const overlap = list.some((a, i) => list.some((b, j) => { if (j <= i) return false; const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0); return ox > 0 && oy > 0 && ox * oy > 0.2 * Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0)) }))
    if (ok && ordered && rowGap && colGap && !overlap) return { r, c, rows }
  }
  return null
}
// Are the cards lying on their side? Card borders are yellow blobs; whole cards are portrait, so mostly-landscape blobs mean the photo is sideways.
export async function cardsSideways(image) {
  try {
    const small = await sharp(Buffer.from(image, 'base64')).rotate().resize({ width: 480 }).raw().toBuffer({ resolveWithObject: true })
    const w = small.info.width, h = small.info.height
    for (const loose of [false, true]) {
      const all = blobs(small.data, w, h, small.info.channels, loose).filter(b => (b.x1 - b.x0) > w * 0.07 && (b.y1 - b.y0) > w * 0.07 && b.n > w * h * 0.004)
      if (all.length < 3) continue
      const land = all.filter(b => (b.x1 - b.x0) > (b.y1 - b.y0) * 1.1).length, port = all.filter(b => (b.y1 - b.y0) > (b.x1 - b.x0) * 1.1).length
      if (land >= 3 && land >= port * 2) return true
      if (port >= 3) return false
    }
  } catch (e) { console.warn('cardsSideways failed:', e.message) }
  return false
}
export async function flattenPage(image) {
  try {
    const base = sharp(Buffer.from(image, 'base64')).rotate()
    const small = await base.clone().resize({ width: 480, withoutEnlargement: false }).raw().toBuffer({ resolveWithObject: true })
    const w = small.info.width, h = small.info.height
    for (const loose of [false, true]) {
      const all = blobs(small.data, w, h, small.info.channels, loose).filter(b => { const bw = b.x1 - b.x0, bh = b.y1 - b.y0; return bw > w * 0.1 && bh > h * 0.07 && bw / bh > 0.45 && bw / bh < 1.1 })
      if (all.length < 4 || all.length > 16) continue
      const area = (b) => (b.x1 - b.x0) * (b.y1 - b.y0), med = [...all].sort((a, b) => area(a) - area(b))[all.length >> 1]
      const list = all.filter(b => area(b) > area(med) * 0.5 && area(b) < area(med) * 2)
      const mw = med.x1 - med.x0, mh = med.y1 - med.y0   // fragments of a card (glare splits the border) are far narrower or shorter than a whole card
      const listSized = list.filter(b => { const bw = b.x1 - b.x0, bh = b.y1 - b.y0; return bw > mw * 0.8 && bw < mw * 1.25 && bh > mh * 0.8 && bh < mh * 1.25 })
      const lay = listSized.length >= 4 && listSized.length === list.length ? layout(list) : null
      if (!lay) continue
      const { r, c, rows } = lay
      // Other big yellow blobs outside the lattice mean cards were missed (e.g. a bottom row whose borders merged): do not warp to a partial grid.
      const cw = list.reduce((t, b) => t + (b.x1 - b.x0), 0) / list.length, ch = list.reduce((t, b) => t + (b.y1 - b.y0), 0) / list.length
      const lx0 = Math.min(...list.map(b => b.x0)) - cw * 0.3, lx1 = Math.max(...list.map(b => b.x1)) + cw * 0.3, ly0 = Math.min(...list.map(b => b.y0)) - ch * 0.3, ly1 = Math.max(...list.map(b => b.y1)) + ch * 0.3
      const extra = blobs(small.data, w, h, small.info.channels, loose).filter(b => b.n > w * h * 0.01 && !list.some(l => l.x0 === b.x0 && l.y0 === b.y0 && l.x1 === b.x1 && l.y1 === b.y1))
      if (extra.some(b => { const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2; return cx < lx0 || cx > lx1 || cy < ly0 || cy > ly1 })) continue
      const full = await base.clone().raw().toBuffer({ resolveWithObject: true })
      // The warp gives every cell the page's shape divided by rows and columns. If that is much taller or wider than a real card, rows or columns were missed (a cut-off bottom row, say) and the cards would be stretched.
      const cellAspect = ((full.info.height * 0.94) / r) / ((full.info.width * 0.94) / c), cardAspect = ch / cw
      if (cellAspect / cardAspect > 1.25 || cellAspect / cardAspect < 0.8) { console.warn('flattenPage: layout rejected, cells', cellAspect.toFixed(2), 'vs cards', cardAspect.toFixed(2)); continue }
      const FW = full.info.width, FH = full.info.height, fc = full.info.channels, fd = full.data
      const k = FW / w, A = [], b = []
      rows.forEach((row, i) => row.forEach((bl, j) => {
        const x = (bl.x0 + bl.x1) / 2 * k, y = (bl.y0 + bl.y1) / 2 * k
        const X = (0.03 + 0.94 * (j + 0.5) / c) * FW, Y = (0.03 + 0.94 * (i + 0.5) / r) * FH   // small margin so the outer cards are not cut
        A.push([X, Y, 1, 0, 0, 0, -X * x, -Y * x]); b.push(x)
        A.push([0, 0, 0, X, Y, 1, -X * y, -Y * y]); b.push(y)
      }))
      const hm = solveN(A, b); if (!hm) continue
      const out = Buffer.alloc(FW * FH * 3)
      for (let Y = 0; Y < FH; Y++) for (let X = 0; X < FW; X++) {
        const dn = hm[6] * X + hm[7] * Y + 1
        const x = (hm[0] * X + hm[1] * Y + hm[2]) / dn, y = (hm[3] * X + hm[4] * Y + hm[5]) / dn
        const x0 = Math.floor(x), y0 = Math.floor(y), o = (Y * FW + X) * 3
        if (!(x0 >= 0 && y0 >= 0 && x0 < FW - 1 && y0 < FH - 1)) { out[o] = out[o + 1] = out[o + 2] = 40; continue }
        const fx = x - x0, fy = y - y0
        for (let ci = 0; ci < 3; ci++) {
          const p = (yy, xx) => fd[(yy * FW + xx) * fc + ci]
          out[o + ci] = p(y0, x0) * (1 - fx) * (1 - fy) + p(y0, x0 + 1) * fx * (1 - fy) + p(y0 + 1, x0) * (1 - fx) * fy + p(y0 + 1, x0 + 1) * fx * fy
        }
      }
      // Check the result: every card must now sit near its cell centre and none may be cut off by the edge. A skewed or clipped warp is worse than none.
      const chk = await sharp(out, { raw: { width: FW, height: FH, channels: 3 } }).resize({ width: 480 }).raw().toBuffer({ resolveWithObject: true })
      const cb = blobs(chk.data, chk.info.width, chk.info.height, 3, loose).filter(q => (q.x1 - q.x0) > chk.info.width * 0.1 && (q.y1 - q.y0) > chk.info.height * 0.07)
      const cwid = chk.info.width * 0.94 / c, chei = chk.info.height * 0.94 / r
      let okCells = 0
      for (let i = 0; i < r; i++) for (let j = 0; j < c; j++) {
        const ex = (0.03 + 0.94 * (j + 0.5) / c) * chk.info.width, ey = (0.03 + 0.94 * (i + 0.5) / r) * chk.info.height
        if (cb.some(q => Math.abs((q.x0 + q.x1) / 2 - ex) < cwid * 0.25 && Math.abs((q.y0 + q.y1) / 2 - ey) < chei * 0.25 && q.x0 > 1 && q.y0 > 1 && q.x1 < chk.info.width - 2 && q.y1 < chk.info.height - 2)) okCells++
      }
      if (okCells < r * c) { console.warn('flattenPage: warp rejected', okCells, 'of', r * c, 'cells ok'); continue }
      const jpg = await sharp(out, { raw: { width: FW, height: FH, channels: 3 } }).jpeg({ quality: 92 }).toBuffer()
      return { image: jpg.toString('base64'), grid: `${r}x${c}` }
    }
    return null
  } catch (e) { console.warn('flattenPage failed:', e.message); return null }
}
