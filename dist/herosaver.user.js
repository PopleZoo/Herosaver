// ==UserScript==
// @name         Herosaver
// @namespace    https://github.com/PopleZoo/Herosaver
// @version      1.8.0
// @description  Save Configuration and STLs from websites using the THREE.JS framework
// @author       reformagus
// @homepageURL  https://github.com/PopleZoo/Herosaver
// @match        *://*.heroforge.com/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/PopleZoo/Herosaver/master/dist/herosaver.user.js
// @updateURL    https://raw.githubusercontent.com/PopleZoo/Herosaver/master/dist/herosaver.user.js
// ==/UserScript==

(function () {
  'use strict'

  const SRC = 'https://raw.githubusercontent.com/PopleZoo/Herosaver/master/dist/herosaver.js'

  // Inject into the page context so the loaded code can reach window.CK, THREE, etc.
  // A cache-busting query is appended so the freshest published bundle always
  // runs (GitHub raw and the browser otherwise cache the bundle for minutes).
  const run = (fn) => {
    const s = document.createElement('script')
    s.textContent = `fetch('${SRC}?_=' + Date.now()).then(r => r.text()).then(eval).then(() => ${fn}())`
    document.body.appendChild(s)
    s.remove()
  }

  // ─── Tampermonkey menu commands ───────────────────────────────────────────
  // "Save STL" exports the model with the surrounding cube/shell automatically
  // removed (cube removal runs locally in the bundle, no external page needed).
  GM_registerMenuCommand('Herosaver: Save STL', () => run('saveCleanStl'))
  GM_registerMenuCommand('Herosaver: Save GLB', () => run('saveGlbFamilies'))
  GM_registerMenuCommand('Herosaver: Save JSON', () => run('saveJson'))
  GM_registerMenuCommand('Herosaver: Save Textures', () => run('saveTextures'))

  // ─── Remove any foreign "Save STL" button ─────────────────────────────────
  // Drop any other on-page control labelled exactly "Save STL" that this script
  // did not create (e.g. a leftover button from another tool), so only the
  // Herosaver panel button remains.
  function removeForeignSaveStlButtons () {
    const panel = document.getElementById('herosaver-panel')
    document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]').forEach(el => {
      if (panel && panel.contains(el)) return
      const label = (el.textContent || el.value || '').trim()
      if (label === 'Save STL') el.remove()
    })
  }

  // ─── On-page button panel ─────────────────────────────────────────────────
  // A small floating panel with the same actions, so they are reachable without
  // opening the userscript-manager menu. Drag it by the header, collapse it to
  // the header, or pin it in place; position and state persist in localStorage.
  function injectPanel () {
    if (document.getElementById('herosaver-panel')) return

    const STORE_KEY = 'herosaver-panel'
    const state = { left: null, top: null, collapsed: false, pinned: false }
    try { Object.assign(state, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')) } catch (e) {}
    const saveState = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)) } catch (e) {} }

    const panel = document.createElement('div')
    panel.id = 'herosaver-panel'
    panel.style.cssText = [
      'position:fixed', 'left:16px', 'bottom:16px', 'width:212px', 'z-index:2147483647',
      'display:flex', 'flex-direction:column', 'gap:6px',
      'padding:10px', 'border-radius:10px',
      'background:rgba(17,24,39,0.92)', 'box-shadow:0 4px 16px rgba(0,0,0,0.35)',
      'font-family:system-ui,-apple-system,sans-serif', 'font-size:13px'
    ].join(';')

    const header = document.createElement('div')
    header.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:2px;cursor:grab;user-select:none;touch-action:none'
    panel.appendChild(header)

    const title = document.createElement('div')
    title.textContent = 'Herosaver'
    title.style.cssText = 'flex:1;color:#9ca3af;font-weight:600;font-size:11px;letter-spacing:.05em;text-transform:uppercase'
    header.appendChild(title)

    const iconBtn = (label, titleText) => {
      const b = document.createElement('button')
      b.textContent = label
      b.title = titleText
      b.style.cssText = 'cursor:pointer;border:0;border-radius:4px;background:transparent;color:#9ca3af;font-size:12px;line-height:1;padding:2px 4px'
      return b
    }
    const pinBtn = iconBtn('📌', 'Pin / unpin the panel')
    const collapseBtn = iconBtn('▾', 'Collapse / expand the panel')
    header.appendChild(pinBtn)
    header.appendChild(collapseBtn)

    const body = document.createElement('div')
    body.style.cssText = 'display:flex;flex-direction:column;gap:6px'
    panel.appendChild(body)

    // Status line (iter47): the bundle dispatches 'herosaver-done' on
    // document when a download starts, so the panel reports progress
    // itself — no external bridge or console monitoring needed.
    const statusEl = document.createElement('div')
    statusEl.id = 'herosaver-status'
    statusEl.style.cssText = 'font-size:11px;color:#9ca3af;line-height:1.35;min-height:28px;margin:2px 0 4px;word-break:break-word'
    statusEl.textContent = 'Ready — exports download to your Downloads folder.'
    panel.insertBefore(statusEl, body)

    let exportTimer = null
    const setBusy = busy => {
      body.querySelectorAll('button').forEach(b => { b.disabled = busy; b.style.opacity = busy ? '0.55' : '1' })
    }
    const startExport = (label, fn) => {
      setBusy(true)
      statusEl.textContent = `Exporting ${label}… keep this tab focused`
      clearTimeout(exportTimer)
      exportTimer = setTimeout(() => {
        setBusy(false)
        statusEl.textContent = 'No completion signal — check Downloads (or console F12 for errors)'
      }, 90000)
      run(fn)
    }
    document.addEventListener('herosaver-done', e => {
      clearTimeout(exportTimer)
      setBusy(false)
      statusEl.textContent = String((e && e.detail) || 'Export complete')
    })

    const makeBtn = (label, fn, primary) => {
      const b = document.createElement('button')
      b.textContent = label
      b.style.cssText = [
        'cursor:pointer', 'border:0', 'border-radius:6px',
        'padding:7px 12px', 'font-size:13px', 'font-weight:600', 'text-align:left',
        primary ? 'background:#2563eb' : 'background:#374151', 'color:#fff'
      ].join(';')
      b.addEventListener('click', () => startExport(label, fn))
      return b
    }

    body.appendChild(makeBtn('Save GLB', 'saveGlbFamilies', true))
    // "Save STL" runs the cube-removing export (saveCleanStl).
    body.appendChild(makeBtn('Save STL', 'saveCleanStl', false))
    body.appendChild(makeBtn('Save Textures', 'saveTextures', false))
    body.appendChild(makeBtn('Save JSON', 'saveJson', false))

    const applyState = () => {
      body.style.display = state.collapsed ? 'none' : 'flex'
      collapseBtn.textContent = state.collapsed ? '▸' : '▾'
      pinBtn.style.opacity = state.pinned ? '1' : '0.45'
      header.style.cursor = state.pinned ? 'default' : 'grab'
      if (state.left != null && state.top != null) {
        panel.style.left = state.left + 'px'
        panel.style.top = state.top + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
      }
    }

    const clampToViewport = () => {
      const maxLeft = Math.max(0, window.innerWidth - panel.offsetWidth)
      const maxTop = Math.max(0, window.innerHeight - panel.offsetHeight)
      state.left = Math.min(Math.max(0, state.left), maxLeft)
      state.top = Math.min(Math.max(0, state.top), maxTop)
      panel.style.left = state.left + 'px'
      panel.style.top = state.top + 'px'
      panel.style.right = 'auto'
      panel.style.bottom = 'auto'
    }

    let drag = null
    header.addEventListener('pointerdown', e => {
      if (state.pinned || e.target === pinBtn || e.target === collapseBtn) return
      const rect = panel.getBoundingClientRect()
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top }
      header.style.cursor = 'grabbing'
      header.setPointerCapture(e.pointerId)
      e.preventDefault()
    })
    header.addEventListener('pointermove', e => {
      if (!drag) return
      state.left = e.clientX - drag.dx
      state.top = e.clientY - drag.dy
      clampToViewport()
    })
    const endDrag = () => {
      if (!drag) return
      drag = null
      header.style.cursor = state.pinned ? 'default' : 'grab'
      saveState()
    }
    header.addEventListener('pointerup', endDrag)
    header.addEventListener('pointercancel', endDrag)

    pinBtn.addEventListener('click', () => { state.pinned = !state.pinned; applyState(); saveState() })
    collapseBtn.addEventListener('click', () => { state.collapsed = !state.collapsed; applyState(); saveState() })
    window.addEventListener('resize', () => { if (state.left != null) clampToViewport() })

    document.body.appendChild(panel)
    applyState()
    if (state.left != null) clampToViewport()
  }

  function init () {
    injectPanel()
    // Sweep now and a few more times, since a foreign button may render late.
    removeForeignSaveStlButtons()
    ;[1000, 2500, 5000].forEach(ms => setTimeout(removeForeignSaveStlButtons, ms))
  }

  if (document.body) init()
  else window.addEventListener('DOMContentLoaded', init)
})()
