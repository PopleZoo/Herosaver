// ==UserScript==
// @name         Herosaver Bridge
// @namespace    https://github.com/PopleZoo/Herosaver
// @version      1.1.0
// @downloadURL  https://raw.githubusercontent.com/PopleZoo/Herosaver/master/tools/herosaver-bridge.user.js
// @updateURL    https://raw.githubusercontent.com/PopleZoo/Herosaver/master/tools/herosaver-bridge.user.js
// @description  Polls a local bridge server (tools/bridge-server.js) and executes queued commands in the HeroForge page context, for agent-assisted debugging of the live CK scene.
// @author       PopleZoo
// @match        *://*.heroforge.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

// Bridge: polls http://127.0.0.1:8765/commands, executes each command in
// the page world (via injected <script>, same trick as the main loader),
// and posts results back to /result. Commands are queued by an agent or
// by hand, e.g.:
//   curl -X POST http://127.0.0.1:8765/command -H "content-type: application/json" -d '{"action":"status"}'
//   curl -X POST http://127.0.0.1:8765/command -H "content-type: application/json" -d '{"code":"return CK.character.name"}'
// SECURITY: the local server accepts code-execution requests from any
// local process and runs them in your logged-in HeroForge tab. It binds
// loopback only. Stop the server when done; reload the page to remove
// this script's in-page hooks.

(function () {
  'use strict'

  const BRIDGE_BASE = 'http://127.0.0.1:8765'
  const RESULT_EVENT = '__hsbridge_result__'
  const log = (...a) => console.log('[HS-BRIDGE]', ...a)
  log('polling', BRIDGE_BASE, '- start the server with: node tools/bridge-server.js')

  const gmRequest = (method, path, body) => new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method,
      url: BRIDGE_BASE + path,
      headers: body ? { 'content-type': 'application/json' } : {},
      data: body ? JSON.stringify(body) : null,
      onload: res => {
        try { resolve(JSON.parse(res.responseText)) } catch (e) { resolve(res.responseText) }
      },
      onerror: err => reject(err),
      onabort: () => reject(new Error('request aborted'))
    })
  })

  // ---- Page-world executor (serialized into the injected script) ----------
  // Runs in the page's main world where window.CK lives. `code` executes in
  // an async function body: use `return <value>` to produce a result.
  function pageExecutor (id, code) {
    const sanitize = (v, depth) => {
      depth = depth || 0
      if (v === null || v === undefined) return v === undefined ? '[undefined]' : null
      const t = typeof v
      if (t === 'number') return Number.isFinite(v) ? v : String(v)
      if (t === 'string') return v.length > 10000 ? v.slice(0, 10000) + '…' : v
      if (t === 'boolean') return v
      if (t === 'function') return '[function ' + (v.name || 'anonymous') + ']'
      if (depth > 4) return '[truncated]'
      if (Array.isArray(v)) return v.slice(0, 100).map(x => sanitize(x, depth + 1))
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) {
        return '[' + (v.constructor && v.constructor.name || 'object') + ']'
      }
      const out = {}
      for (const k of Object.keys(v).slice(0, 100)) {
        try { out[k] = sanitize(v[k], depth + 1) } catch (e) { out[k] = '[unreadable]' }
      }
      return out
    }
    const done = detail => {
      try {
        detail.resultJson = JSON.stringify(sanitize(detail.result))
        delete detail.result
      } catch (e) { /* keep raw result out; error path below handles */ }
      window.dispatchEvent(new CustomEvent('__hsbridge_result__', { detail }))
    }
    ;(async () => {
      try {
        const fn = new Function('"use strict"; return (async () => {\n' + code + '\n})()')
        const result = await fn()
        done({ id, ok: true, result })
      } catch (e) {
        window.dispatchEvent(new CustomEvent('__hsbridge_result__', {
          detail: { id, ok: false, error: String((e && e.stack) || e).slice(0, 4000) }
        }))
      }
    })()
  }

  const runInPage = (id, code) => new Promise(resolve => {
    let settled = false
    const finish = detail => {
      if (settled) return
      settled = true
      window.removeEventListener(RESULT_EVENT, handler)
      document.removeEventListener(RESULT_EVENT, handler)
      resolve(detail)
    }
    const handler = e => {
      if (e.detail && e.detail.id === id) finish(e.detail)
    }
    window.addEventListener(RESULT_EVENT, handler)
    document.addEventListener(RESULT_EVENT, handler)
    const s = document.createElement('script')
    s.textContent = '(' + pageExecutor.toString() + ')(' + JSON.stringify(id) + ',' + JSON.stringify(code) + ')'
    ;(document.documentElement || document.head).appendChild(s)
    s.remove()
    setTimeout(() => finish({ id, ok: false, error: 'timeout after 120s (page executor did not respond)' }), 120000)
  })

  // ---- Built-in actions (page-world snippets) ------------------------------
  const MESH_STATS = `
    const rows = []
    CK.character.traverse(o => {
      const g = o.geometry
      if (!g || !g.attributes || !g.attributes.position) return
      const texUniforms = []
      const u = o.material && o.material.uniforms
      if (u) for (const [k, v] of Object.entries(u)) {
        const tv = v && v.value
        if (tv && tv.isTexture) texUniforms.push(k + '(' + (tv.image ? tv.image.width + 'x' + tv.image.height : 'no-image') + ')')
      }
      rows.push({ name: o.name || '', verts: g.attributes.position.count, indexed: !!g.index, skinned: !!(o.isSkinnedMesh || o.skeleton), texUniforms })
    })
    return rows`

  const ACTIONS = {
    status: `return {
      href: location.href,
      hasCK: !!window.CK,
      hasCharacter: !!(window.CK && window.CK.character),
      build: window.HEROSAVER_BUILD || null,
      saveGlbExact: typeof window.saveGlbExact,
      saveGlbByFamily: typeof window.saveGlbByFamily
    }`,
    meshes: MESH_STATS,
    uniforms: `
      const want = ${'ARGS_NAME'}
      const rows = []
      CK.character.traverse(o => {
        if (want && o.name !== want) return
        const u = o.material && o.material.uniforms
        if (!u) return
        const entry = { mesh: o.name || '' }
        const textures = []
        const values = {}
        for (const [k, v] of Object.entries(u)) {
          const tv = v && v.value
          if (tv && tv.isTexture) textures.push(k + '(' + (tv.image ? tv.image.width + 'x' + tv.image.height + ' ' + (tv.image.data ? tv.image.data.constructor.name : (tv.image.constructor && tv.image.constructor.name)) : 'no-image') + ' uuid=' + String(tv.uuid).slice(0, 8) + ')')
          else if (tv && tv.toArray) values[k] = tv.toArray()
          else if (typeof tv === 'number' || typeof tv === 'string' || typeof tv === 'boolean') values[k] = tv
        }
        entry.textures = textures
        entry.values = values
        rows.push(entry)
      })
      return rows`,
    bake: `
      const bake = CK.scene.children[0].children[3]._partLightGroup.parent.colorBake
      const sizeOf = c => c instanceof Map || c instanceof Set ? c.size : Array.isArray(c) ? c.length : (c && typeof c === 'object' ? Object.keys(c).length : 0)
      const sampleKeys = c => c instanceof Map ? [...c.keys()].slice(0, 20).map(String)
        : Array.isArray(c) || c instanceof Set ? [...c].slice(0, 20).map(t => String(t && (t.key || t.name || t.part) || '?'))
        : c && typeof c === 'object' ? Object.keys(c).slice(0, 20) : []
      const targets = {}
      for (const [k, t] of Object.entries(bake.targetsRGBA || {})) {
        targets[k] = t ? { w: t.width, h: t.height, uuid: t.texture ? String(t.texture.uuid).slice(0, 8) : null } : null
      }
      const live = bake.liveTextures || {}
      const decalInfo = {}
      for (const [k, v] of Object.entries(live)) decalInfo[k] = { size: sizeOf(v), sampleKeys: sampleKeys(v) }
      return {
        bakeKeys: Object.keys(bake),
        targets,
        liveTexturesKeys: Object.keys(live),
        liveTextures: decalInfo,
        displayKeys: bake.display ? Object.keys(bake.display) : null,
        atlasBakerKeys: bake.atlasBaker ? Object.keys(bake.atlasBaker) : null,
        needsRefresh: bake.needsRefresh || null
      }`,
    decals: `
      const bake = CK.scene.children[0].children[3]._partLightGroup.parent.colorBake
      const display = bake && (bake.display || (bake.atlasBaker && bake.atlasBaker.display))
      const holder = CK.scene.children[0].children[3]._partLightGroup.parent
      const sizeOf = c => c instanceof Map || c instanceof Set ? c.size : Array.isArray(c) ? c.length : (c && typeof c === 'object' ? Object.keys(c).length : 0)
      const sampleKeys = c => c instanceof Map ? [...c.keys()].slice(0, 20).map(String)
        : Array.isArray(c) || c instanceof Set ? [...c].slice(0, 20).map(t => String(t && (t.key || t.name || t.part) || '?'))
        : c && typeof c === 'object' ? Object.keys(c).slice(0, 20) : []
      const candidates = [
        ['bake.liveTextures.partDecalTargets', bake && bake.liveTextures && bake.liveTextures.partDecalTargets],
        ['bake.display.liveTextures.partDecalTargets', display && display.liveTextures && display.liveTextures.partDecalTargets],
        ['bake.atlasBaker.display.liveTextures.partDecalTargets', bake && bake.atlasBaker && bake.atlasBaker.display && bake.atlasBaker.display.liveTextures && bake.atlasBaker.display.liveTextures.partDecalTargets],
        ['bake.atlasBaker.liveTextures.partDecalTargets', bake && bake.atlasBaker && bake.atlasBaker.liveTextures && bake.atlasBaker.liveTextures.partDecalTargets],
        ['bake.display.partDecalTargets', display && display.partDecalTargets],
        ['bake.partDecalTargets', bake && bake.partDecalTargets],
        ['bake.decalTargets', bake && bake.decalTargets],
        ['holder.liveTextures.partDecalTargets', holder && holder.liveTextures && holder.liveTextures.partDecalTargets],
        ['bake.liveTextures.decalTargets', bake && bake.liveTextures && bake.liveTextures.decalTargets],
        ['CK.renderManager.liveTextures.partDecalTargets', CK.renderManager && CK.renderManager.liveTextures && CK.renderManager.liveTextures.partDecalTargets]
      ]
      return candidates.map(([label, c]) => c == null
        ? { path: label, present: false }
        : { path: label, present: true, size: sizeOf(c), sampleKeys: sampleKeys(c) })`,
    netlog: `
      const mode = ${'ARGS_MODE'}
      if (!window.__hsbridgeNet) window.__hsbridgeNet = []
      if (mode === 'clear') { window.__hsbridgeNet.length = 0; return { cleared: true } }
      if (mode === 'get') return window.__hsbridgeNet.slice()
      if (window.__hsbridgeNetArmed) return { armed: true, entries: window.__hsbridgeNet.length }
      window.__hsbridgeNetArmed = true
      const short = u => { try { const x = new URL(String(u), location.href); return x.origin + x.pathname + (x.search ? '?…' : '') } catch (e) { return String(u).split('?')[0].slice(0, 250) } }
      const fileish = (u, ct, cd) => {
        let path = ''
        try { path = new URL(String(u), location.href).pathname } catch (e) { path = String(u || '').split('?')[0] }
        if (/^image\\//.test(ct || '') || /\\.svg$/i.test(path)) return false
        return /\\.(glb|gltf|fbx|obj|stl|ply|zip|bin)$/i.test(path) || /octet-stream|model\\/|application\\/zip/i.test(ct || '') || /\\.(glb|gltf|fbx|obj|stl|ply|zip|bin)$/i.test(cd || '')
      }
      const mut = m => /POST|PUT|PATCH|DELETE/i.test(m || '')
      const of = window.fetch
      window.fetch = async function (...args) {
        const url = String((args[0] && args[0].url) || args[0] || '')
        const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET'
        const res = await of.apply(this, args)
        try {
          const ct = res.headers.get('content-type') || ''
          const cd = res.headers.get('content-disposition') || ''
          if (fileish(url, ct, cd) || mut(method)) {
            const entry = { via: 'fetch', method, status: res.status, ct, cd, url: short(url), final: short(res.url) }
            if (fileish(url, ct, cd)) {
              const buf = await res.clone().arrayBuffer().catch(() => null)
              if (buf) entry.file = { size: buf.byteLength, head: [...new Uint8Array(buf.slice(0, 16))].map(x => (x >= 32 && x < 127) ? String.fromCharCode(x) : '.').join('') }
            }
            window.__hsbridgeNet.push(entry)
          }
        } catch (e) { /* logging must never break the page request */ }
        return res
      }
      const oo = XMLHttpRequest.prototype.open
      const os = XMLHttpRequest.prototype.send
      XMLHttpRequest.prototype.open = function (m, u) { this.__hsb = { method: String(m), url: String(u) }; return oo.apply(this, arguments) }
      XMLHttpRequest.prototype.send = function () {
        if (this.__hsb) this.addEventListener('load', () => {
          try {
            const { method, url } = this.__hsb
            const ct = this.getResponseHeader('content-type') || ''
            if (fileish(url, ct, '') || mut(method)) {
              window.__hsbridgeNet.push({ via: 'xhr', method, status: this.status, ct, url: short(url), responseType: this.responseType })
            }
          } catch (e) { /* ignore */ }
        })
        return os.apply(this, arguments)
      }
      return { armed: true }`,
    exportDirect: `await window.saveGlbByFamily(); return 'direct export triggered - check Downloads for *_direct.glb'`,
    exportExact: `await window.saveGlbExact(); return 'exact export triggered - check Downloads for *_exact.glb'`
  }

  const buildCode = cmd => {
    if (cmd.code) return cmd.code
    const snippet = ACTIONS[cmd.action]
    if (!snippet) throw new Error('unknown action: ' + cmd.action + ' (have: ' + Object.keys(ACTIONS).join(', ') + ', or send {code})')
    return snippet
      .replace("${'ARGS_NAME'}", JSON.stringify((cmd.args && cmd.args.name) || null))
      .replace("${'ARGS_MODE'}", JSON.stringify((cmd.args && cmd.args.mode) || 'arm'))
  }

  // ---- Poll loop -------------------------------------------------------------
  let inFlight = false
  const poll = async () => {
    if (inFlight) return
    inFlight = true
    try {
      const meta = encodeURIComponent(JSON.stringify({ href: location.href, ua: navigator.userAgent }))
      const data = await gmRequest('GET', '/commands?client=' + meta)
      setBadge('HS-BRIDGE connected ✓', '#4ade80')
      const commands = (data && data.commands) || []
      for (const cmd of commands) {
        log('executing', cmd.action || 'eval', cmd.id)
        let detail
        try {
          detail = await runInPage(cmd.id, buildCode(cmd))
        } catch (e) {
          detail = { id: cmd.id, ok: false, error: String(e && e.stack || e) }
        }
        const payload = { id: cmd.id, ok: !!detail.ok }
        if (detail.ok) {
          try { payload.result = detail.resultJson ? JSON.parse(detail.resultJson) : null } catch (e) { payload.result = '[unserializable result]' }
        } else {
          payload.error = detail.error || 'unknown error'
        }
        try { await gmRequest('POST', '/result', payload) } catch (e) { log('result post failed', e) }
        log('done', cmd.action || 'eval', 'ok=' + payload.ok)
        setBadge('HS-BRIDGE ✓ ' + (cmd.action || 'eval'), '#4ade80')
      }
    } catch (e) {
      // Server likely not running yet — badge shows it, retry next tick.
      setBadge('HS-BRIDGE server down — node tools/bridge-server.js', '#f87171')
    } finally {
      inFlight = false
    }
  }

  // Visible status pill (isolated-world console.log may not surface in the
  // page DevTools console, so show connection state in the DOM instead).
  const badge = document.createElement('div')
  badge.id = 'hs-bridge-badge'
  badge.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;padding:5px 10px;border-radius:999px;background:rgba(17,24,39,0.92);color:#9ca3af;font:600 11px system-ui,sans-serif;letter-spacing:.04em'
  badge.textContent = 'HS-BRIDGE polling…'
  if (document.body) document.body.appendChild(badge)
  else window.addEventListener('DOMContentLoaded', () => document.body && document.body.appendChild(badge))
  let badgeState = ''
  const setBadge = (text, color) => {
    const key = text + '|' + color
    if (key === badgeState) return
    badgeState = key
    badge.textContent = text
    badge.style.color = color
  }

  log('ready — poll every 1s')
  setInterval(poll, 1000)
  poll()
})()
