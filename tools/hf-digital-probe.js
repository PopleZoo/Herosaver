// HeroForge digital-export probe — paste into the DevTools console on the
// HeroForge character-editor page (after the character has loaded), THEN
// click HeroForge's own export/download buttons yourself.
//
// It only observes: it logs the requests your clicks make, inventories the
// export buttons/functions present in the page, and keeps copies of file
// responses (glb/stl/fbx/zip/json...) in window.__hfProbeCaptures for
// inspection. It does not modify requests or bypass any paywall/entitlement
// checks — whatever HeroForge returns to your own session is what you get.
// Reload the page to remove the instrumentation.
//
// After clicking export, run:  window.__hfProbeReport()
// and copy the [HF-PROBE] lines back for analysis. window.__hfProbeSave(i)
// downloads capture i if you want to inspect the file itself.

(() => {
  if (window.__hfProbeInstalled) { console.log('[HF-PROBE] already installed'); return }
  window.__hfProbeInstalled = true
  const log = (...a) => console.log('[HF-PROBE]', ...a)
  const FILE_EXT = /\.(glb|gltf|fbx|obj|stl|ply|zip|bin)$/i
  // Path-only URL for logging: query strings can carry signed tokens, so
  // never print them into the console report.
  const shortUrl = raw => {
    try {
      const u = new URL(String(raw), location.href)
      return u.origin + u.pathname + (u.search ? '?…' : '')
    } catch (e) { return String(raw || '').split('?')[0].slice(0, 250) }
  }
  const isFileish = (url, ct = '', cd = '') => {
    let path = ''
    try { path = new URL(String(url), location.href).pathname } catch (e) { path = String(url || '').split('?')[0] }
    if (/^image\//.test(ct) || /\.svg$/i.test(path)) return false
    return FILE_EXT.test(path) || /octet-stream|model\/|application\/zip/i.test(ct) || FILE_EXT.test(cd || '')
  }
  const isMutating = method => /POST|PUT|PATCH|DELETE/i.test(method || '')

  window.__hfProbeCaptures = []
  const headText = buf => {
    try {
      const b = new Uint8Array(buf.slice(0, 16))
      const ascii = [...b].map(x => (x >= 32 && x < 127) ? String.fromCharCode(x) : '.').join('')
      const hex = [...b].map(x => x.toString(16).padStart(2, '0')).join(' ')
      return `size=${buf.byteLength} magic="${ascii}" (${hex})`
    } catch (e) { return 'head unreadable' }
  }
  const record = (url, kind, buf) => {
    window.__hfProbeCaptures.push({ url: String(url).slice(0, 300), kind, buf })
    log(`CAPTURED #${window.__hfProbeCaptures.length - 1} ${kind} ${headText(buf)} url=${shortUrl(url)}`)
  }
  window.__hfProbeReport = () => {
    log(`captures: ${window.__hfProbeCaptures.length}`)
    window.__hfProbeCaptures.forEach((c, i) => log(` #${i} ${c.kind} ${headText(c.buf)} url=${shortUrl(c.url)}`))
    console.log('[HF-PROBE] report done — copy all [HF-PROBE] lines above')
  }
  window.__hfProbeSave = (i = 0, name) => {
    const c = window.__hfProbeCaptures[i]
    if (!c) { log('no capture at index', i); return }
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([c.buf], { type: 'application/octet-stream' }))
    a.download = name || ('hf-capture-' + i + '.bin')
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    log('downloading capture', i, 'as', a.download)
  }

  // 1) Resources already loaded (past requests we cannot intercept).
  try {
    const hits = performance.getEntriesByType('resource').map(r => r.name).filter(u => isFileish(u))
    log('already-loaded matching resources:', hits.slice(0, 30))
    log('script bundles:', [...document.scripts].map(s => s.src).filter(Boolean).slice(0, 20))
  } catch (e) { log('resource scan failed', e) }

  // 2) Export/download buttons currently in the DOM. Re-runnable via
  // window.__hfProbeButtons() after opening menus/dialogs (they render on
  // open, so the initial scan often only sees the always-visible panel).
  window.__hfProbeButtons = () => {
    try {
      const btns = []
      document.querySelectorAll('button, a, [role=button]').forEach(el => {
        const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ')
        if (t && /export|download|stl|glb|gltf|fbx|obj|digital|print|save model|purchase|subscribe|credit/i.test(t)) {
          const href = el.getAttribute && el.getAttribute('href')
          btns.push(`${JSON.stringify(t.slice(0, 90))} <${el.tagName.toLowerCase()} id=${el.id || '-'} href=${href ? shortUrl(href) : '-'}>`)
        }
      })
      log('export-ish buttons:', btns.slice(0, 40))
      return btns
    } catch (e) { log('button scan failed', e); return [] }
  }
  window.__hfProbeButtons()

  // 3) Export-ish functions reachable from CK / HF (bounded, cycle-safe).
  try {
    const hits = []
    const seen = new Set()
    const scan = (obj, path, depth) => {
      if (!obj || depth > 4 || seen.has(obj)) return
      seen.add(obj)
      let keys = []
      try { keys = Object.keys(obj) } catch (e) { return }
      for (const k of keys) {
        let v
        try { v = obj[k] } catch (e) { continue }
        const p = path + '.' + k
        if (typeof v === 'function' && /export|download|save|glb|gltf|fbx|stl|digital|asset|tiers?|entitle/i.test(k)) hits.push(p)
        else if (v && typeof v === 'object') scan(v, p, depth + 1)
      }
    }
    if (window.CK) scan(window.CK, 'CK', 0)
    if (window.HF) scan(window.HF, 'HF', 0)
    log('CK/HF export-ish functions:', hits.slice(0, 80))
  } catch (e) { log('function scan failed', e) }

  // 4) Live scene inventory (what a direct exporter would serialize).
  try {
    let meshes = 0; let indexed = 0; let nonIndexed = 0; let skinned = 0; let verts = 0
    window.CK?.character?.traverse(o => {
      const g = o.geometry
      if (g && g.attributes && g.attributes.position) {
        meshes++; verts += g.attributes.position.count
        if (g.index) indexed++; else nonIndexed++
        if (o.isSkinnedMesh || o.skeleton) skinned++
      }
    })
    log(`scene: meshes=${meshes} indexed=${indexed} nonIndexed=${nonIndexed} skinned=${skinned} totalVerts=${verts}`)
  } catch (e) { log('scene scan failed', e) }

  // 5) fetch interception (transparent: returns the original response).
  const origFetch = window.fetch
  window.fetch = async function (...args) {
    const url = String((args[0] && args[0].url) || args[0] || '')
    const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET'
    const res = await origFetch.apply(this, args)
    try {
      const ct = res.headers.get('content-type') || ''
      const cd = res.headers.get('content-disposition') || ''
      const fileish = isFileish(url, ct, cd)
      const mutating = isMutating(method)
      if (fileish || mutating) {
        log(`FETCH ${method} ${res.status} type=${ct} disp=${cd} url=${shortUrl(url)} final=${shortUrl(res.url)}`)
        const clen = parseInt(res.headers.get('content-length') || '0', 10)
        const captureLimit = fileish ? 200 * 1024 * 1024 : 5 * 1024 * 1024
        const wantBody = fileish || /json|text|html/i.test(ct)
        if (wantBody && (!clen || clen < captureLimit)) {
          const buf = await res.clone().arrayBuffer().catch(() => null)
          if (buf) record(url, fileish ? 'fetch' : 'fetch-json', buf)
        } else if (wantBody) {
          log('  (not captured: content-length', clen, ')')
        }
      }
    } catch (e) { log('fetch probe error (request still passed through):', e && e.message) }
    return res
  }

  // 6) XMLHttpRequest interception (log-only, plus capture blob/arraybuffer).
  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__hfProbe = { method: String(method), url: String(url) }
    return origOpen.apply(this, arguments)
  }
  XMLHttpRequest.prototype.send = function () {
    if (this.__hfProbe) {
      this.addEventListener('load', () => {
        try {
          const { method, url } = this.__hfProbe
          const ct = this.getResponseHeader('content-type') || ''
          const fileish = isFileish(url, ct, '')
          const mutating = isMutating(method)
          if (fileish || mutating) {
            log(`XHR ${method} ${this.status} type=${ct} url=${shortUrl(url)} responseType=${this.responseType}`)
            if (fileish && this.responseType === 'arraybuffer' && this.response) record(url, 'xhr', this.response)
            else if (fileish && this.responseType === 'blob' && this.response) {
              this.response.arrayBuffer().then(buf => record(url, 'xhr-blob', buf)).catch(() => {})
            } else if ((this.responseType === '' || this.responseType === 'text') && this.response) {
              // Body kept only in the local capture (report prints size/magic
              // only) — it may contain signed URLs, so never paste bodies.
              const encoded = new TextEncoder().encode(String(this.response || ''))
              record(url, fileish ? 'xhr-text' : 'xhr-json', encoded.buffer)
            }
          }
        } catch (e) { log('xhr probe error:', e && e.message) }
      })
    }
    return origSend.apply(this, arguments)
  }

  log('PROBE ARMED — now click HeroForge\'s own export/download buttons, then run window.__hfProbeReport()')
})()
