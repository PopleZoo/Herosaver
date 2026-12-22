// ==UserScript==
// @name         Herosaver Documenter
// @namespace    https://github.com/PopleZoo/Herosaver
// @version      1.1.0
// @description  Searches/documents the HeroForge app's object graph and DOM from the dev console
// @author       PopleZoo
// @match        *://*.heroforge.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// Two modes:
//  - Search: walk the app object graph and the DOM for a string (e.g. a paint
//    name) and report where it lives, including the parent object's fields, so
//    neighbouring data (like a paint id) is visible.
//  - Dump: flatten a whole namespace into { path, type, ... } entries.
// Everything is cycle-safe, depth- and size-limited.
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

  // Shallow summary of an object's own fields (primitives inline, objects by
  // type) - enough to spot an id next to a matched name.
  const summarize = obj => {
    const out = {}
    let keys = []
    try { keys = Object.keys(obj) } catch (e) { return out }
    for (const k of keys.slice(0, 50)) {
      let v
      try { v = obj[k] } catch (e) { continue }
      if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[k] = v
      else if (Array.isArray(v)) out[k] = '[array ' + v.length + ': ' + v.slice(0, 6).join(', ') + ']'
      else if (v && typeof v === 'object') out[k] = '[' + (v.constructor && v.constructor.name) + ']'
    }
    return out
  }

  const searchGraph = (roots, term, { maxDepth = 10, maxChildren = 400, limit = 20 } = {}) => {
    const needle = term.toLowerCase()
    const hits = []
    const seen = new WeakSet()
    const queue = []
    for (const name of Object.keys(roots)) queue.push({ path: name, value: roots[name], parent: null, depth: 0 })

    let head = 0
    while (head < queue.length && hits.length < limit) {
      const { path, value, parent, depth } = queue[head++]

      if (value && typeof value === 'object') {
        if (seen.has(value)) continue
        seen.add(value)
      }

      if (typeof value === 'string' && value.toLowerCase().includes(needle)) {
        hits.push({ path, value, parentPath: parent && parent.path, parentFields: parent && summarize(parent.value) })
        continue
      }

      if (!value || (typeof value !== 'object' && typeof value !== 'function') || depth >= maxDepth) continue

      let keys = []
      try { keys = Object.keys(value) } catch (e) { continue }
      for (const k of keys.slice(0, maxChildren)) {
        let child
        try { child = value[k] } catch (e) { continue }
        queue.push({ path: path + '.' + k, value: child, parent: { path, value }, depth: depth + 1 })
      }
    }
    return hits
  }

  const searchDom = term => {
    const needle = term.toLowerCase()
    const hits = []
    for (const el of document.querySelectorAll('*')) {
      const attr = ['alt', 'title', 'aria-label'].find(a => (el.getAttribute && (el.getAttribute(a) || '').toLowerCase().includes(needle)))
      if (!attr) continue

      // Look for React internals on the element or its ancestors.
      const chain = []
      let node = el
      for (let i = 0; node && i < 15; i++, node = node.parentElement) {
        const reactKeys = Object.getOwnPropertyNames(node).filter(k => k.startsWith('__react'))
        for (const rk of reactKeys) {
          const item = { depth: i, tag: node.tagName, key: rk }
          if (rk.startsWith('__reactProps')) {
            const props = node[rk]
            item.numbers = {}
            try {
              for (const k of Object.keys(props)) {
                if (typeof props[k] === 'number') item.numbers[k] = props[k]
              }
            } catch (e) {}
          }
          chain.push(item)
        }
      }

      hits.push({ html: el.outerHTML.slice(0, 150), attr, react: chain })
      if (hits.length >= 10) break
    }
    return hits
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

  // Exposed for manual use: heroDump({ CK: window.CK }), heroSearch('Autumn Spirit')
  window.heroDump = dumpObjectGraph
  window.heroSearch = term => ({ graph: searchGraph({ CK: window.CK, HF: window.HF }, term), dom: searchDom(term) })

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

  const searchAndSave = term => {
    console.log('[Documenter] searching for', term, '…')
    const result = { term, graph: searchGraph({ CK: window.CK, HF: window.HF }, term), dom: searchDom(term) }
    console.log('[Documenter] graph hits:', result.graph)
    console.log('[Documenter] dom hits:', result.dom)
    download(`heroforge-search-${term.replace(/[^\w.-]+/g, '_')}.json`, JSON.stringify(result, null, 1))
  }

  // ─── Panel ────────────────────────────────────────────────────────────────
  const panel = document.createElement('div')
  panel.style.cssText = [
    'position:fixed', 'left:16px', 'bottom:16px', 'z-index:2147483647',
    'display:flex', 'flex-direction:column', 'gap:6px', 'padding:8px',
    'border-radius:8px', 'background:rgba(17,24,39,0.92)',
    'font-family:system-ui,sans-serif', 'font-size:12px'
  ].join(';')

  const input = document.createElement('input')
  input.type = 'text'
  input.placeholder = 'name to find, e.g. Autumn Spirit'
  input.style.cssText = 'padding:5px 7px;border:0;border-radius:5px;font-size:12px;background:#111827;color:#fff;min-width:200px'
  panel.appendChild(input)

  const btn = (label, onClick) => {
    const b = document.createElement('button')
    b.textContent = label
    b.style.cssText = 'cursor:pointer;border:0;border-radius:5px;padding:5px 9px;font-size:12px;font-weight:600;background:#374151;color:#fff;text-align:left'
    b.addEventListener('click', onClick)
    panel.appendChild(b)
  }

  btn('Search name', () => searchAndSave(input.value.trim() || 'Autumn Spirit'))
  btn('Dump CK', () => dumpAndSave('CK', { CK: window.CK }))
  btn('Dump HF', () => dumpAndSave('HF', { HF: window.HF }))
  btn('Dump scene', () => dumpAndSave('scene', { scene: window.CK.scene }))
  // window has hundreds of native properties before the app globals, so the
  // per-object child cap has to be much higher here.
  btn('Dump window', () => dumpAndSave('window', { window }, { maxChildren: 2000, maxDepth: 10 }))

  document.body.appendChild(panel)
})()
