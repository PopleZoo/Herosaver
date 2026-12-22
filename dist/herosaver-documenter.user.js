// ==UserScript==
// @name         Herosaver Documenter
// @namespace    https://github.com/PopleZoo/Herosaver
// @version      1.0.0
// @description  Documents the HeroForge app's object graph from the dev console and downloads it as JSON
// @author       PopleZoo
// @match        *://*.heroforge.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// Walks every reachable property of the given roots (cycle-safe, depth- and
// size-limited) and returns a flat list of { path, type, ... } entries. The
// JSON is meant to be searched offline - e.g. for material/paint definitions.
(function () {
  'use strict'

  const MAX_STRING = 300

  const describe = value => {
    if (value === null) return { type: 'null' }
    const t = typeof value
    if (t === 'string') {
      const s = value.length > MAX_STRING ? value.slice(0, MAX_STRING) + '…' : value
      return { type: t, value: s, length: value.length }
    }
    if (t === 'number' || t === 'boolean' || t === 'bigint') return { type: t, value: String(value) }
    if (t === 'undefined') return { type: t }
    if (t === 'symbol') return { type: t, value: String(value) }
    if (t === 'function') return { type: t, name: value.name, arity: value.length }

    const entry = { type: 'object', ctor: value.constructor && value.constructor.name }
    try {
      if (typeof Node !== 'undefined' && value instanceof Node) {
        entry.dom = value.nodeName + (value.id ? '#' + value.id : '')
      } else if (value.isTexture) {
        entry.texture = value.type
        entry.size = [value.image && value.image.width, value.image && value.image.height]
      } else if (value.isColor) {
        entry.color = '#' + value.getHexString()
      } else if (value.isVector3) {
        entry.vector = value.toArray()
      } else if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        entry.length = value.length
      } else if (value instanceof Map) {
        entry.map = value.size
      } else if (value instanceof Set) {
        entry.set = value.size
      }
    } catch (e) { /* ignore inaccessible properties */ }
    return entry
  }

  const dumpObjectGraph = (roots, { maxDepth = 8, maxEntries = 300000, maxChildren = 200 } = {}) => {
    const entries = []
    const seen = new WeakSet()
    const queue = []
    for (const name of Object.keys(roots)) queue.push({ path: name, value: roots[name], depth: 0 })

    let head = 0
    while (head < queue.length && entries.length < maxEntries) {
      const { path, value, depth } = queue[head++]

      let repeat = false
      if (value && typeof value === 'object') {
        if (seen.has(value)) repeat = true
        else seen.add(value)
      }

      const entry = { path, ...describe(value) }
      if (repeat) entry.repeat = true
      entries.push(entry)

      // Functions carry properties too (CK and HF are functions), so recurse
      // into them as well.
      if (repeat || !value || (typeof value !== 'object' && typeof value !== 'function') || depth >= maxDepth) continue
      if (entry.dom || entry.texture) continue

      let keys = []
      try { keys = Object.keys(value) } catch (e) { continue }
      if (keys.length > maxChildren) entry.keysTruncated = keys.length
      for (const k of keys.slice(0, maxChildren)) {
        let child
        try { child = value[k] } catch (e) { continue }
        queue.push({ path: path + '.' + k, value: child, depth: depth + 1 })
      }
    }
    return entries
  }

  // Exposed for manual use: heroDump({ CK: window.CK })
  window.heroDump = dumpObjectGraph

  const download = (name, text) => {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const dumpAndSave = (label, roots, options) => {
    console.log('[Documenter] dumping', label, '…')
    const started = Date.now()
    const entries = dumpObjectGraph(roots, options)
    console.log(`[Documenter] ${label}: ${entries.length} entries in ${Date.now() - started}ms`)
    download(`heroforge-${label}.json`, JSON.stringify(entries, null, 1))
  }

  const panel = document.createElement('div')
  panel.style.cssText = [
    'position:fixed', 'left:16px', 'bottom:16px', 'z-index:2147483647',
    'display:flex', 'flex-direction:column', 'gap:6px', 'padding:8px',
    'border-radius:8px', 'background:rgba(17,24,39,0.92)',
    'font-family:system-ui,sans-serif', 'font-size:12px'
  ].join(';')

  const btn = (label, onClick) => {
    const b = document.createElement('button')
    b.textContent = label
    b.style.cssText = 'cursor:pointer;border:0;border-radius:5px;padding:5px 9px;font-size:12px;font-weight:600;background:#374151;color:#fff;text-align:left'
    b.addEventListener('click', onClick)
    panel.appendChild(b)
  }

  btn('Dump CK', () => dumpAndSave('CK', { CK: window.CK }))
  btn('Dump HF', () => dumpAndSave('HF', { HF: window.HF }))
  btn('Dump scene', () => dumpAndSave('scene', { scene: window.CK.scene }))
  // window has hundreds of native properties before the app globals, so the
  // per-object child cap has to be much higher here.
  btn('Dump window', () => dumpAndSave('window', { window }, { maxChildren: 2000, maxDepth: 10 }))

  document.body.appendChild(panel)
})()
