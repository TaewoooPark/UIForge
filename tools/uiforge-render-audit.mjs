#!/usr/bin/env node
// UIForge render audit — the DEEP tier. Where uiforge-lint greps SOURCE, this
// renders the page and measures the craft dimensions a professional actually
// critiques on the RESULT:
//   1. real WCAG contrast (computed, per text node — not a keyword)
//   2. accent surface-area   (the "<10% of the surface" rule, finally measured)
//   3. spacing rhythm         (distinct vertical gaps from real geometry)
//   4. type-scale coherence   (distinct sizes; do they follow ONE ratio?)
//   5. AI layout patterns      (N equal-width cards · centered mega-hero)
// These are properties of the rendered artifact — objective and non-gameable:
// avoiding the word "seamless" can't fake a 2.9:1 contrast ratio away.
//
// Usage:
//   node uiforge-render-audit.mjs <url|file.html> [--json] [--viewport 1280x800]
//   node uiforge-render-audit.mjs --self-test     # pure-logic regression, no browser
//
// Live rendering needs Playwright (heavier than the zero-dep grep tier, on purpose):
//   npm i -D playwright && npx playwright install chromium
// The analyze() core is pure and browser-free.

import process from 'node:process'
import { pathToFileURL } from 'node:url'

/* ============================ pure color core ============================ */
// getComputedStyle returns rgb()/rgba(); we also accept hex for the self-test.
function parseColor(s) {
  if (!s) return { r: 0, g: 0, b: 0, a: 0 }
  s = String(s).trim()
  let m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i)
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] }
  m = s.match(/^#([0-9a-f]{6})$/i)
  if (m) { const n = parseInt(m[1], 16); return { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255, a: 1 } }
  if (/^transparent$/i.test(s)) return { r: 0, g: 0, b: 0, a: 0 }
  return { r: 0, g: 0, b: 0, a: 0 }
}
// src-over composite, bg assumed opaque
function over(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a)
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a,
  }
}
function relLum({ r, g, b }) {
  const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
function contrast(fg, bg) {
  const L1 = relLum(fg), L2 = relLum(bg)
  const [hi, lo] = L1 >= L2 ? [L1, L2] : [L2, L1]
  return (hi + 0.05) / (lo + 0.05)
}
function hsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min
  let h = 0
  if (d) {
    if (max === r) h = ((g - b) / d) % 6
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 60; if (h < 0) h += 360
  }
  const l = (max + min) / 2
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  return { h, s, l }
}
// tinted-but-near-gray neutrals (warm paper, blue-tinted dark-theme backgrounds) read
// as neutral to the eye. HSL saturation blows up at extreme lightness, so also treat a
// small ABSOLUTE channel spread as neutral — a #0f1116 dark bg is not a blue accent.
const isNeutral = c => {
  const { s, l } = hsl(c)
  const spread = (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255
  return spread < 0.10 || s < 0.15 || l > 0.9 || l < 0.06
}

/* ============================ measurement core ============================ */
// snapshot = { viewport:{w,h}, nodes:[ {x,y,w,h, fg, bg, fontSize, fontWeight, isText, textLen} ] }
// fg = raw text color string; bg = effective OPAQUE background string.
const letter = pct => pct >= 97 ? 'A+' : pct >= 90 ? 'A' : pct >= 80 ? 'B' : pct >= 70 ? 'C' : pct >= 60 ? 'D' : 'F'
const hueDist = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d }

// raw measurement — the same numbers whether we grade absolutely or against a reference.
function measure(snap) {
  const V = snap.viewport, nodes = snap.nodes || []

  /* 1. contrast (WCAG AA) — always absolute; a11y never bends to a reference */
  const contrastFails = []
  for (const n of nodes) {
    if (!n.isText || !n.textLen || !n.fontSize) continue
    const bg = parseColor(n.bg); if (bg.a === 0) continue
    const fg = over(parseColor(n.fg), bg)
    const ratio = contrast(fg, bg)
    const large = n.fontSize >= 24 || (n.fontSize >= 18.66 && (n.fontWeight || 400) >= 700)
    const need = large ? 3.0 : 4.5
    if (ratio + 1e-9 < need)
      contrastFails.push({ ratio: +ratio.toFixed(2), need, fontSize: Math.round(n.fontSize), at: n.sel })
  }
  contrastFails.sort((a, b) => a.ratio - b.ratio)

  /* 2. accent — HUE from element colors (catches hairline accents the surface grid
        misses, e.g. a rust kicker on paper), BUDGET = how much of the surface that
        hue actually covers (from the non-overlapping sample grid) */
  const hueWeight = new Map()
  for (const n of nodes) for (const col of [n.fg, n.bg]) {
    const c = parseColor(col); if (c.a === 0 || isNeutral(c)) continue
    const b = Math.round(hsl(c).h / 30) * 30
    hueWeight.set(b, (hueWeight.get(b) || 0) + Math.sqrt(Math.max(1, n.w * n.h)) * (0.5 + hsl(c).s))
  }
  let accentHue = null, bestW = 0
  for (const [h, w] of hueWeight) if (w > bestW) { bestW = w; accentHue = h }
  const samples = (snap.samples || []).map(parseColor).filter(c => c.a > 0)
  let accentCov = 0
  for (const c of samples) if (!isNeutral(c) && accentHue != null && hueDist(hsl(c).h, accentHue) <= 20) accentCov++
  const accentPct = samples.length ? +(100 * accentCov / samples.length).toFixed(1) : 0

  /* 3. spacing rhythm — distinct vertical gaps between siblings, from geometry */
  const byParent = new Map()
  for (const n of nodes) { if (!byParent.has(n.pid)) byParent.set(n.pid, []); byParent.get(n.pid).push(n) }
  const gaps = []
  for (const sibs of byParent.values()) {
    const s = sibs.filter(n => n.w > 0 && n.h > 0).sort((a, b) => a.y - b.y)
    for (let i = 1; i < s.length; i++) {
      const g = Math.round(s[i].y - (s[i - 1].y + s[i - 1].h))
      if (g >= 2 && g <= 200) gaps.push(g)
    }
  }
  const distinctGaps = new Set(gaps).size
  const offGridPct = gaps.length ? Math.round(100 * gaps.filter(g => g % 4 !== 0).length / gaps.length) : 0
  // infer the reference grid unit: the largest of {8,4} that most gaps snap to
  const frac = u => gaps.length ? gaps.filter(g => g % u === 0).length / gaps.length : 0
  const gridUnit = frac(8) >= 0.6 ? 8 : frac(4) >= 0.6 ? 4 : 1

  /* 4. type-scale — distinct sizes + the dominant modular ratio */
  const sizes = [...new Set(nodes.filter(n => n.isText && n.textLen).map(n => Math.round(n.fontSize)))]
    .filter(Boolean).sort((a, b) => a - b)
  let ratioOK = true, typeRatio = null
  if (sizes.length >= 3) {
    const big = []
    for (let i = 1; i < sizes.length; i++) if (sizes[i - 1] > 0 && sizes[i] / sizes[i - 1] > 1.03) big.push(sizes[i] / sizes[i - 1])
    if (big.length) {
      const mean = big.reduce((a, b) => a + b, 0) / big.length
      typeRatio = +mean.toFixed(3)
      ratioOK = big.every(r => Math.abs(r - mean) / mean < 0.12)
    }
  }

  /* 5. AI layout patterns */
  let equalCards = 0
  for (const sibs of byParent.values()) {
    const bands = new Map()
    for (const n of sibs.filter(n => n.w > 40 && n.h > 40)) {
      const band = Math.round(n.y / 24); if (!bands.has(band)) bands.set(band, []); bands.get(band).push(n)
    }
    for (const row of bands.values()) {
      if (row.length < 3) continue
      const w0 = row[0].w
      if (row.every(n => Math.abs(n.w - w0) / w0 < 0.02)) equalCards = Math.max(equalCards, row.length)
    }
  }
  let centeredHero = false
  const hero = nodes.filter(n => n.isText && n.textLen && n.y < V.h * 0.45).sort((a, b) => b.fontSize - a.fontSize)[0]
  if (hero && hero.fontSize >= 30 && Math.abs(hero.x + hero.w / 2 - V.w / 2) < V.w * 0.06) centeredHero = true

  return { V, nodesLen: nodes.length, contrastFails, accentHue, accentPct, gaps, distinctGaps,
    offGridPct, gridUnit, sizes, ratioOK, typeRatio, equalCards, centeredHero }
}

// package the raw metrics into the shared return shape
const pack = (mode, pct, findings, m, extra = {}) => ({
  mode, grade: letter(pct), pct, viewport: m.V, nodes: m.nodesLen, ...extra,
  metrics: { contrastFails: m.contrastFails.length, accentHue: m.accentHue, accentPct: m.accentPct,
    distinctGaps: m.distinctGaps, offGridPct: m.offGridPct, gridUnit: m.gridUnit,
    typeSizes: m.sizes.length, typeRatio: m.typeRatio, oneRatio: m.ratioOK,
    equalCards: m.equalCards, centeredHero: m.centeredHero }, findings })

// ABSOLUTE grade — no reference; UIForge's own defaults. (Backward compatible.)
function gradeAbsolute(m) {
  const f = []
  let pen = Math.min(35, m.contrastFails.length * 7)
  if (m.accentPct > 10) pen += Math.min(22, (m.accentPct - 10) * 1.2)
  pen += Math.min(16, Math.max(0, m.distinctGaps - 8) * 1.5) + Math.min(8, m.offGridPct * 0.12)
  if (m.sizes.length > 6) pen += Math.min(12, (m.sizes.length - 6) * 2)
  if (!m.ratioOK) pen += 6
  if (m.equalCards >= 3) pen += 6
  if (m.centeredHero) pen += 4
  if (m.contrastFails.length) f.push({ id: 'contrast', sev: 'BLOCKER', n: m.contrastFails.length,
    msg: `${m.contrastFails.length} text node(s) below WCAG AA`, detail: m.contrastFails.slice(0, 5) })
  if (m.accentPct > 10) f.push({ id: 'accent-overexposed', sev: 'WARN', n: m.accentPct,
    msg: `accent hue ~${m.accentHue}° covers ${m.accentPct}% of the surface (signature rule: <10%)` })
  if (m.distinctGaps > 8 || m.offGridPct > 20) f.push({ id: 'spacing-rhythm', sev: 'WARN', n: m.distinctGaps,
    msg: `${m.distinctGaps} distinct vertical gaps (coherent ≈ ≤8) · ${m.offGridPct}% off the 4px grid` })
  if (m.sizes.length > 6 || !m.ratioOK) f.push({ id: 'type-scale', sev: 'WARN', n: m.sizes.length,
    msg: `${m.sizes.length} distinct font sizes${m.ratioOK ? '' : ', not one modular ratio'} (${m.sizes.join('/')})` })
  if (m.equalCards >= 3) f.push({ id: 'equal-cards', sev: 'WARN', n: m.equalCards,
    msg: `${m.equalCards} equal-width sibling blocks in a row — the "three identical cards" tell` })
  if (m.centeredHero) f.push({ id: 'centered-hero', sev: 'WARN', n: 1,
    msg: `largest headline is dead-centered — the default AI hero composition` })
  return pack('absolute', Math.max(0, Math.round(100 - pen)), f, m)
}

// REFERENCE-relative grade — deviation from a derived signature. Contrast stays absolute.
function gradeVsSpec(m, spec) {
  const f = []
  let pen = Math.min(35, m.contrastFails.length * 7)   // a11y floor — never bends to the reference
  if (m.contrastFails.length) f.push({ id: 'contrast', sev: 'BLOCKER', n: m.contrastFails.length,
    msg: `${m.contrastFails.length} text node(s) below WCAG AA (a11y floor, independent of the reference)`,
    detail: m.contrastFails.slice(0, 5) })
  // accent: measured against the reference's OWN budget + hue (maximalist ref → big budget is fine)
  if (spec.accent) {
    const budget = spec.accent.budgetPct ?? 10
    const over = Math.max(0, m.accentPct - (budget + 5))
    if (over > 0) { pen += Math.min(22, over * 1.2); f.push({ id: 'accent-off-ref', sev: 'WARN', n: m.accentPct,
      msg: `accent covers ${m.accentPct}% vs the reference's ${budget}% budget` }) }
    if (spec.accent.hue != null && m.accentHue != null && hueDist(m.accentHue, spec.accent.hue) > 45) {
      pen += 8; f.push({ id: 'accent-hue-off', sev: 'WARN', n: m.accentHue,
        msg: `accent hue ~${m.accentHue}° vs the reference's ~${spec.accent.hue}°` })
    }
  }
  // grid: gaps should snap to the reference's inferred unit
  if (spec.gridUnit && spec.gridUnit > 1 && m.gaps.length) {
    const offPct = Math.round(100 * m.gaps.filter(g => g % spec.gridUnit !== 0).length / m.gaps.length)
    if (offPct > 20) { pen += Math.min(14, offPct * 0.14); f.push({ id: 'off-ref-grid', sev: 'WARN', n: offPct,
      msg: `${offPct}% of gaps are off the reference's ${spec.gridUnit}px grid` }) }
  }
  // type ramp: target sizes should land on the reference ramp
  if (spec.typeRamp && spec.typeRamp.length) {
    const offRamp = m.sizes.filter(s => !spec.typeRamp.some(t => Math.abs(t - s) <= Math.max(1, t * 0.06)))
    if (offRamp.length) { pen += Math.min(14, offRamp.length * 3); f.push({ id: 'off-ref-ramp', sev: 'WARN', n: offRamp.length,
      msg: `${offRamp.length} font size(s) off the reference ramp — ${offRamp.join('/')} vs ${spec.typeRamp.join('/')}` }) }
  }
  // layout posture
  if (spec.layout && spec.layout.posture) {
    const posture = m.centeredHero ? 'centered' : 'asymmetric'
    if (posture !== spec.layout.posture) { pen += 6; f.push({ id: 'posture-off', sev: 'WARN', n: 1,
      msg: `layout reads ${posture}; the reference is ${spec.layout.posture}` }) }
  }
  return pack('reference', Math.max(0, Math.round(100 - pen)), f, m, { ref: spec.source || null })
}

// derive a reusable signature (the "spec") FROM a reference's measured metrics
function deriveSignature(snap) {
  const m = measure(snap)
  const nodes = snap.nodes || []
  // radius vocabulary → tailwind-ish buckets, bridging to the catalog's radii field (for sourcing)
  const bucket = px => px >= 9990 ? 'full' : px <= 0 ? 'none' : px <= 4 ? 'sm' : px <= 8 ? 'md' : px <= 16 ? 'lg' : px <= 24 ? 'xl' : '2xl'
  const radii = [...new Set(nodes.filter(n => n.w > 24 && n.h > 16 && n.radius > 0).map(n => bucket(n.radius)))]
  return {
    source: snap.source || null,
    typeRamp: m.sizes, typeRatio: m.typeRatio,
    accent: { hue: m.accentHue, budgetPct: m.accentPct },
    gridUnit: m.gridUnit, radii, contrastMin: 4.5,
    layout: { posture: m.centeredHero ? 'centered' : 'asymmetric', centeredHero: m.centeredHero },
  }
}

// analyze against a reference spec if given, else UIForge's absolute defaults
function analyze(snap, spec) {
  const m = measure(snap)
  return spec ? gradeVsSpec(m, spec) : gradeAbsolute(m)
}

/* ===================== in-page extraction (browser) ===================== */
// Serialized and run via page.evaluate(). Returns a snapshot the core can grade.
function EXTRACT() {
  const V = { w: window.innerWidth, h: window.innerHeight }
  const parse = s => {
    const m = String(s).match(/rgba?\(([^)]+)\)/i); if (!m) return { a: 0 }
    const p = m[1].split(/[,\s/]+/).map(Number)
    return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] }
  }
  const overOpaque = (fg, bg) => {
    const a = fg.a + bg.a * (1 - fg.a); if (!a) return bg
    return { r: (fg.r * fg.a + bg.r * (1 - fg.a)), g: (fg.g * fg.a + bg.g * (1 - fg.a)),
      b: (fg.b * fg.a + bg.b * (1 - fg.a)), a: 1 }
  }
  const effBg = el => {
    const layers = []; let node = el
    while (node && node.nodeType === 1) {
      const c = parse(getComputedStyle(node).backgroundColor)
      if (c.a > 0) { layers.push(c); if (c.a >= 1) break }
      node = node.parentElement
    }
    let base = { r: 255, g: 255, b: 255, a: 1 } // assume white canvas
    for (let i = layers.length - 1; i >= 0; i--) base = overOpaque(layers[i], base)
    return `rgb(${Math.round(base.r)}, ${Math.round(base.g)}, ${Math.round(base.b)})`
  }
  const directText = el => {
    let s = ''
    for (const c of el.childNodes) if (c.nodeType === 3) s += c.textContent
    return s.trim()
  }
  const sel = el => {
    const id = el.id ? `#${el.id}` : ''
    const cls = (el.className && typeof el.className === 'string')
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
    return (el.tagName.toLowerCase() + id + cls).slice(0, 40)
  }
  const all = [...document.querySelectorAll('body *')]
  const idOf = new Map(); all.forEach((el, i) => idOf.set(el, i))
  const nodes = []
  for (const el of all) {
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) continue
    if (r.bottom < 0 || r.top > V.h * 3 || r.right < 0 || r.left > V.w) continue
    const txt = directText(el)
    nodes.push({
      sel: sel(el), pid: el.parentElement ? (idOf.get(el.parentElement) ?? -1) : -1,
      x: r.x, y: r.y, w: r.width, h: r.height,
      fg: cs.color, bg: effBg(el),
      fontSize: parseFloat(cs.fontSize) || 0, fontWeight: parseInt(cs.fontWeight) || 400,
      radius: parseFloat(cs.borderTopLeftRadius) || 0,
      isText: txt.length > 0, textLen: txt.length,
    })
    if (nodes.length >= 2000) break
  }
  // non-overlapping surface sampling → true accent coverage (grid of effective bg colors)
  const cols = 48, rows = 30, samples = []
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const el = document.elementFromPoint((i + 0.5) / cols * V.w, (j + 0.5) / rows * V.h)
    samples.push(el ? effBg(el) : 'rgb(255,255,255)')
  }
  return { viewport: V, nodes, samples }
}

/* ============================= harness ============================= */
async function loadChromium() {
  const pick = m => m && (m.chromium ?? (m.default && m.default.chromium)) // CJS interop: default holds it
  // 1) normal: a local devDependency resolves the bare specifier
  try { const c = pick(await import('playwright')); if (c) return c } catch {}
  // 2) fallback: resolve via CJS (honors NODE_PATH / global installs), then import the entry
  try {
    const { createRequire } = await import('node:module')
    const { pathToFileURL } = await import('node:url')
    const require = createRequire(import.meta.url)
    const entry = require.resolve('playwright', { paths: [process.cwd(), ...(process.env.NODE_PATH || '').split(/[:;]/)].filter(Boolean) })
    const c = pick(await import(pathToFileURL(entry).href)); if (c) return c
  } catch {}
  return null
}
// in-page: strip cookie walls / consent modals / newsletter popups a fresh load puts
// over the content, and release scroll locks. Conservative — only fixed/sticky elements
// that are large, high-z, or explicitly consent-named.
function STRIP_OVERLAYS() {
  const vw = innerWidth, vh = innerHeight, kill = []
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el)
    if ((cs.position !== 'fixed' && cs.position !== 'sticky') || cs.display === 'none' || cs.visibility === 'hidden') continue
    const r = el.getBoundingClientRect()
    const wide = r.width > vw * 0.6, tall = r.height > vh * 0.25, huge = r.width > vw * 0.9 && r.height > vh * 0.6
    const z = parseInt(cs.zIndex) || 0
    const cls = typeof el.className === 'string' ? el.className : ''
    const named = /cookie|consent|gdpr|onetrust|truste|banner|modal|overlay|popup|newsletter|backdrop|scrim/i.test((el.id || '') + ' ' + cls)
    if (huge || (z >= 50 && wide && tall) || (named && (wide || tall))) kill.push(el)
  }
  kill.forEach(el => { try { el.remove() } catch {} })
  document.documentElement.style.overflow = 'auto'; document.body.style.overflow = 'auto'; document.body.style.position = 'static'
  return kill.length
}

async function renderSnapshot(target, viewport, opts = {}) {
  const harden = opts.harden !== false   // default ON: reduced-motion + dismiss overlays + settle
  const chromium = await loadChromium()
  if (!chromium) { console.error('\n  Playwright not found. Install the deep tier:\n    npm i -D playwright && npx playwright install chromium\n  (or set NODE_PATH to a global install)\n'); process.exit(3) }
  // pathToFileURL, not 'file://'+resolve — the naive form breaks on spaces and on Windows
  const url = /^https?:|^file:/.test(target) ? target
    : pathToFileURL((await import('node:path')).resolve(target)).href
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport })
    if (harden) await page.emulateMedia({ reducedMotion: 'reduce' }).catch(() => {})   // land the settled frame, not mid-animation
    await page.goto(url, { waitUntil: 'networkidle', timeout: 25000 }).catch(() => page.goto(url, { timeout: 25000 }).catch(() => {}))
    if (harden) {
      try {                                                                            // click a common consent button if present
        const btn = page.getByRole('button', { name: /^(accept all|allow all|accept|agree|i agree|got it|allow|ok)$/i }).first()
        if (await btn.count() && await btn.isVisible()) await btn.click({ timeout: 1500 }).catch(() => {})
      } catch {}
      await page.evaluate(`(${STRIP_OVERLAYS.toString()})()`).catch(() => {})
      await page.waitForTimeout(400)
    }
    await page.waitForTimeout(harden ? 350 : 250)
    return await page.evaluate(`(${EXTRACT.toString()})()`)
  } finally { await browser.close() }
}

/* ============================= self-test ============================= */
function selfTest() {
  const good = { viewport: { w: 1280, h: 800 }, nodes: [] }
  const slop = { viewport: { w: 1280, h: 800 }, nodes: [] }
  // GOOD: strong contrast, small accent, tidy rhythm, one ratio, no equal cards
  good.nodes.push({ sel: 'h1', pid: 0, x: 80, y: 80, w: 620, h: 60, fg: 'rgb(20,22,28)', bg: 'rgb(246,247,249)', fontSize: 52, fontWeight: 700, isText: true, textLen: 30 })
  good.nodes.push({ sel: 'p', pid: 0, x: 80, y: 164, w: 520, h: 24, fg: 'rgb(60,64,72)', bg: 'rgb(246,247,249)', fontSize: 18, fontWeight: 400, isText: true, textLen: 80 })
  good.nodes.push({ sel: 'button', pid: 0, x: 80, y: 212, w: 160, h: 44, fg: 'rgb(255,255,255)', bg: 'rgb(30,64,175)', fontSize: 16, fontWeight: 600, isText: true, textLen: 12 })
  for (let i = 0; i < 4; i++) good.nodes.push({ sel: 'li', pid: 5, x: 80, y: 320 + i * 40, w: 400, h: 24, fg: 'rgb(30,34,40)', bg: 'rgb(246,247,249)', fontSize: 16, fontWeight: 400, isText: true, textLen: 40 })
  // SLOP: 2 low-contrast texts, 30% accent block, jittery gaps, 8 sizes, 3 equal cards, centered hero
  slop.nodes.push({ sel: 'div.accent', pid: 0, x: 0, y: 0, w: 1280, h: 300, fg: 'rgb(255,255,255)', bg: 'rgb(124,58,237)', fontSize: 14, fontWeight: 400, isText: false, textLen: 0 }) // ~30% viewport
  slop.nodes.push({ sel: 'h1', pid: 0, x: 440, y: 90, w: 400, h: 60, fg: 'rgb(178,150,240)', bg: 'rgb(124,58,237)', fontSize: 48, fontWeight: 700, isText: true, textLen: 24 }) // centered + low contrast
  slop.nodes.push({ sel: 'p', pid: 0, x: 200, y: 360, w: 300, h: 20, fg: 'rgb(200,200,200)', bg: 'rgb(255,255,255)', fontSize: 13, fontWeight: 400, isText: true, textLen: 60 }) // low contrast
  const jitter = [5, 13, 22, 7, 31, 18, 26, 9, 15]
  let yy = 400
  jitter.forEach((g, i) => { yy += 20 + g; slop.nodes.push({ sel: 'row', pid: 9, x: 80, y: yy, w: 300, h: 20, fg: 'rgb(40,40,40)', bg: 'rgb(255,255,255)', fontSize: [11, 15, 17, 19, 23, 29, 34, 41][i % 8], fontWeight: 400, isText: true, textLen: 30 }) })
  for (let i = 0; i < 3; i++) slop.nodes.push({ sel: 'card', pid: 20, x: 80 + i * 400, y: 700, w: 360, h: 200, fg: 'rgb(40,40,40)', bg: 'rgb(255,255,255)', fontSize: 16, fontWeight: 400, isText: false, textLen: 0 })
  // surface sample grids (1440 pts): good ~8% rust accent (tinted paper is neutral); slop ~35% purple
  good.samples = Array.from({ length: 1440 }, (_, i) => i < 115 ? 'rgb(180,71,46)' : 'rgb(244,241,234)')
  slop.samples = Array.from({ length: 1440 }, (_, i) => i < 505 ? 'rgb(124,58,237)' : 'rgb(255,255,255)')

  const g = analyze(good), s = analyze(slop)
  const line = (name, r) => `  ${name.padEnd(6)} grade ${r.grade.padEnd(2)} (${r.pct}/100)  ` +
    `contrast=${r.metrics.contrastFails} accent=${r.metrics.accentPct}% gaps=${r.metrics.distinctGaps} ` +
    `type=${r.metrics.typeSizes}${r.metrics.oneRatio ? '' : '✗ratio'} cards=${r.metrics.equalCards} hero=${r.metrics.centeredHero}`
  console.log('\n  UIForge render audit — self-test (pure logic, no browser)\n')
  console.log(line('GOOD', g)); console.log(line('SLOP', s))

  // reference-relative (the hinge): rules come from a derived signature; a11y stays absolute.
  const gSig = deriveSignature(good), sSig = deriveSignature(slop)
  const gSelf = analyze(good, gSig)   // good vs its own signature → stays top
  const sSelf = analyze(slop, sSig)   // slop vs its OWN aesthetic → taste findings gone, contrast remains
  const sVsG = analyze(slop, gSig)    // slop vs the editorial reference → far off
  console.log(`  REF    slop·vs-own ${sSelf.grade}(${sSelf.pct}) [findings: ${sSelf.findings.map(f => f.id).join(',') || 'none'}]  ·  ` +
    `slop·vs-editorial ${sVsG.grade}(${sVsG.pct})  ·  good·vs-own ${gSelf.grade}(${gSelf.pct})`)
  console.log()
  const refOK = ['A+', 'A', 'B'].includes(gSelf.grade)  // good matches itself
    && sSelf.pct > s.pct                                 // slop scores higher against its OWN aesthetic than absolute
    && sSelf.metrics.contrastFails >= 2                  // ...but a11y (contrast) is still flagged
    && sSelf.findings.every(f => f.id === 'contrast')    // and ONLY contrast remains (taste bent to the reference)
    && sVsG.pct <= s.pct + 5                             // slop vs a mismatched reference is not rewarded
  const ok = ['A+', 'A', 'B'].includes(g.grade) && ['D', 'F'].includes(s.grade)
    && s.metrics.contrastFails >= 2 && s.metrics.equalCards === 3 && refOK
  console.log(ok ? '  \x1b[32m✓ PASS — absolute separates slop; reference-relative bends taste but never a11y\x1b[0m\n'
    : `  \x1b[31m✗ FAIL — refOK=${refOK}\x1b[0m\n`)
  process.exit(ok ? 0 : 1)
}

/* ============================= CLI ============================= */
// guard so this module can be imported (e.g. by uiforge-attention) without side effects
const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href
const argv = isMain ? process.argv.slice(2) : []
if (!isMain) { /* imported as a library — no CLI */ }
else if (argv.includes('--self-test')) selfTest()
else if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
  console.log(`
  uiforge-render-audit — grade the RENDERED page on real craft metrics.

  node uiforge-render-audit.mjs <url|file.html> [--json] [--viewport WxH]
  node uiforge-render-audit.mjs <url|file.html> --spec signature.json   # grade vs a reference
  node uiforge-render-audit.mjs <url|file.html> --signature             # emit the derived signature
  node uiforge-render-audit.mjs --self-test

  Measures: WCAG contrast · accent surface-area · spacing rhythm ·
  type-scale coherence · AI layout patterns. Needs Playwright for live render.
  Live renders are hardened by default (reduced-motion · dismiss cookie/consent
  overlays · settle); pass --no-harden to disable.

  With --spec, grading becomes reference-relative: accent budget, grid unit, type
  ramp, and layout are judged against the reference signature — NOT absolute rules.
  Contrast (WCAG AA) stays absolute; a11y never bends to a reference.
`)
  process.exit(0)
} else {
  const JSON_OUT = argv.includes('--json')
  const wantSig = argv.includes('--signature') || argv.includes('--derive')
  const valAt = name => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : null }
  const [vw, vh] = (valAt('--viewport') || '1280x800').split('x').map(Number)
  const specPath = valAt('--spec')
  // positional target = first non-flag that isn't a flag's value
  const valueIdx = new Set()
  for (const nm of ['--viewport', '--spec']) { const i = argv.indexOf(nm); if (i >= 0) valueIdx.add(i + 1) }
  const target = argv.find((a, idx) => !a.startsWith('--') && !valueIdx.has(idx))
  if (!target) { console.error('\n  no target given — pass a url or a .html file\n'); process.exit(2) }

  const snap = await renderSnapshot(target, { width: vw, height: vh }, { harden: !argv.includes('--no-harden') })
  const full = { viewport: { w: vw, h: vh }, nodes: snap.nodes, samples: snap.samples, source: target }

  if (wantSig) { console.log(JSON.stringify(deriveSignature(full), null, 2)); process.exit(0) }

  let spec = null
  if (specPath) { const raw = JSON.parse((await import('node:fs')).readFileSync(specPath, 'utf8')); spec = raw.signature || raw }
  const rep = analyze(full, spec)

  if (JSON_OUT) { console.log(JSON.stringify({ target, ...rep }, null, 2)); process.exit(rep.metrics.contrastFails ? 1 : 0) }
  const R = '\x1b[31m', Y = '\x1b[33m', G = '\x1b[32m', B = '\x1b[1m', D = '\x1b[2m', X = '\x1b[0m'
  const col = rep.grade === 'F' ? R : rep.grade.startsWith('A') ? G : Y
  const vs = rep.mode === 'reference' ? ` ${D}vs ${(rep.ref || specPath || 'reference').split('/').pop()}${X}` : ''
  console.log(`\n  ${B}UIForge render audit:${X} ${col}${B}${rep.grade}${X}${vs} ${D}(${rep.pct}/100 · ${rep.nodes} nodes @ ${vw}×${vh}${rep.mode === 'reference' ? ' · reference-relative' : ''})${X}\n`)
  if (!rep.findings.length) console.log(`  ${G}✓ ${rep.mode === 'reference' ? 'matches the reference on every measured axis' : 'clean on every measured craft dimension'}${X}\n`)
  for (const f of rep.findings) {
    const c = f.sev === 'BLOCKER' ? R : Y
    console.log(`  ${c}${f.sev === 'BLOCKER' ? '✗' : '⚠'} ${f.id}${X} ${D}·${X} ${f.msg}`)
    if (f.detail) for (const d of f.detail) console.log(`      ${D}${d.ratio}:1 (need ${d.need}) · ${d.fontSize}px · ${d.at}${X}`)
  }
  console.log()
  process.exit(rep.metrics.contrastFails ? 1 : 0)
}

export { analyze, deriveSignature, measure, renderSnapshot, loadChromium, parseColor, contrast, over, hsl }
