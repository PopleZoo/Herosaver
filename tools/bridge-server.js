// Herosaver bridge server — loopback-only command queue between an agent
// (or you, with curl) and the HeroForge tab running herosaver-bridge.user.js.
//
//   node tools/bridge-server.js [port]      (default 8765, 127.0.0.1 only)
//
// Endpoints:
//   GET  /health                    liveness + connected client info
//   POST /command  {code|action, args?}   queue a command -> {id}
//   GET  /commands                  pending commands for the userscript
//   POST /result   {id, ok, result?, error?}   userscript posts execution result
//   GET  /result?id=<id>            poll a command's outcome
//
// The userscript executes queued commands in the HeroForge page context.
// SECURITY: this server accepts code execution requests from any local
// process on this machine and runs them in your logged-in HeroForge tab.
// That is the point of the tool, but stop the server when you are done
// with it (Ctrl+C). It binds 127.0.0.1 only — never exposed to the network.

const http = require('http')
const { randomUUID } = require('crypto')

const PORT = parseInt(process.argv[2] || process.env.BRIDGE_PORT || '8765', 10)
const HOST = '127.0.0.1'

const pending = [] // [{id, code, action, args, queuedAt}]
const results = new Map() // id -> {status, ok, result, error, at}
let clientSeenAt = 0
let clientMeta = null

const sendJson = (res, status, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  })
  res.end(body)
}

const readBody = req => new Promise((resolve, reject) => {
  let data = ''
  req.on('data', chunk => { data += chunk; if (data.length > 5 * 1024 * 1024) req.destroy() })
  req.on('end', () => {
    try { resolve(data ? JSON.parse(data) : {}) } catch (e) { reject(e) }
  })
  req.on('error', reject)
})

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`)
  if (req.method === 'OPTIONS') { sendJson(res, 204, {}); return }

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pending: pending.length,
        clientConnected: Date.now() - clientSeenAt < 5000,
        clientLastSeen: clientSeenAt ? new Date(clientSeenAt).toISOString() : null,
        clientMeta
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/command') {
      const body = await readBody(req)
      if (!body.code && !body.action) { sendJson(res, 400, { error: 'need {code} or {action}' }); return }
      const cmd = {
        id: randomUUID(),
        code: typeof body.code === 'string' ? body.code : null,
        action: typeof body.action === 'string' ? body.action : null,
        args: body.args ?? null,
        queuedAt: Date.now()
      }
      pending.push(cmd)
      console.log(`[bridge] queued ${cmd.action ? 'action ' + cmd.action : 'eval'} id=${cmd.id}`)
      sendJson(res, 200, { id: cmd.id })
      return
    }

    if (req.method === 'GET' && url.pathname === '/commands') {
      clientSeenAt = Date.now()
      const meta = url.searchParams.get('client')
      if (meta) { try { clientMeta = JSON.parse(meta) } catch (e) { /* ignore */ } }
      sendJson(res, 200, { commands: pending })
      return
    }

    if (req.method === 'POST' && url.pathname === '/result') {
      const body = await readBody(req)
      if (!body.id) { sendJson(res, 400, { error: 'need {id}' }); return }
      const idx = pending.findIndex(c => c.id === body.id)
      if (idx >= 0) pending.splice(idx, 1)
      results.set(body.id, {
        status: 'done',
        ok: !!body.ok,
        result: body.result ?? null,
        error: body.error ?? null,
        at: Date.now()
      })
      console.log(`[bridge] result id=${body.id} ok=${!!body.ok}${body.ok ? '' : ' error=' + body.error}`)
      sendJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'GET' && url.pathname === '/result') {
      const id = url.searchParams.get('id')
      const r = results.get(id)
      if (!r) { sendJson(res, 200, { status: pending.some(c => c.id === id) ? 'pending' : 'unknown' }); return }
      sendJson(res, 200, r)
      return
    }

    sendJson(res, 404, { error: 'not found: ' + url.pathname })
  } catch (e) {
    sendJson(res, 500, { error: String(e && e.message || e) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[bridge] listening on http://${HOST}:${PORT} (loopback only)`)
  console.log('[bridge] install tools/herosaver-bridge.user.js in Tampermonkey, open the HeroForge editor, then queue commands:')
  console.log(`[bridge]   curl -X POST http://${HOST}:${PORT}/command -H "content-type: application/json" -d '{"action":"status"}'`)
  console.log(`[bridge]   curl "http://${HOST}:${PORT}/result?id=<id>"`)
  console.log('[bridge] stop with Ctrl+C when done.')
})
