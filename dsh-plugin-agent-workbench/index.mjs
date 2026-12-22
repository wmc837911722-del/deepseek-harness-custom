import { rustCall } from './rust-core.mjs'
import {windowsHome,requirePrivateDirectory} from './windows/setup/home.mjs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
export const name = 'agent-workbench'
export const inject = ['webServer', 'connection']

// Reuse the desktop owner's authenticated DSH listener. No new local port or API token.
export function authorize(req, server, connection, admittedPeer) {
  const h = req.headers
  // The host authenticates the cookie. Only send its shape to the policy.
  const decision = rustCall('workbench.session.authorize', {
    method:req.method, header:h['x-dsh-workbench'], type:h['content-type'], host:h.host,
    remote:req.socket.remoteAddress, port:server.port, protocol:server.protocol, origin:h.origin,
    privateCookie:/^dsh-desktop-session=[A-Za-z0-9_-]{43}$/.test(h.cookie || ''),
    admitted:admittedPeer !== undefined, peer:admittedPeer?.principal?.kind, aborted:admittedPeer?.signal?.aborted,
  })
  if (decision !== 'admit') return decision
  const { peer } = connection.admit(req)
  return !!peer && peer === connection.browserPeer
}

// The Desktop runtime supports synchronous ESM loading. Resolve each local
// adapter only when the host invokes it, keeping launch and disposal atomic.
const load = createRequire(import.meta.url)
const adapters = {
  discoverAgents: () => load('./terminal/discover.mjs').discoverAgents(),
  createTerminal: options => load('./terminal/index.mjs').createTerminal(options),
  createChat: options => load('./engines/index.mjs').createChat(options),
  inspectProject: (cwd, options) => load('./project/index.mjs').inspectProject(cwd, options),
}

async function initialize(rawHome, active) {
  const home = process.platform === 'win32' ? windowsHome(rawHome) : rawHome || join(homedir(), '.dsh')
  const { Workbench } = await import('./host.mjs')
  if (!active()) throw new Error('工作台已关闭')
  requirePrivateDirectory(home)
  return new Workbench({ dir: join(home, 'agent-workbench'), ...adapters })
}

export function apply(ctx) {
  ctx.effect(() => {
    // Register immediately. No history, engine or Wasm instantiation until an
    // authenticated request arrives. Concurrent first requests share one host.
    const home = process.env.DSH_HOME
    let opening, maxBytes, closed = false
    const unregister = ctx.webServer.register({
      kind: 'exact', path: '/__dsh_agent_workbench',
      async handler(req, res, admittedPeer) {
        const reply = (status, data) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff' })
          res.end(JSON.stringify(data))
        }
        try {
          if (!authorize(req, ctx.webServer, ctx.connection, admittedPeer)) return reply(403, { error: '仅限本机已登录的 Harness 窗口。' })
          maxBytes ??= rustCall('workbench.runtime.limits').httpBytes
          let size = 0
          const parts = []
          for await (const part of req) {
            size += part.length
            if (size > maxBytes) return reply(413, { error: '请求内容过长。' })
            parts.push(part)
          }
          const { method, params } = JSON.parse(Buffer.concat(parts).toString('utf8'))
          if (res.destroyed) return
          if (closed || admittedPeer?.signal?.aborted) return reply(403, { error: '连接已关闭' })
          const service = await (opening ??= initialize(home, () => !closed))
          if (res.destroyed) return
          if (closed || admittedPeer?.signal?.aborted) return reply(403, { error: '连接已关闭' })
          const value = await service.call(method, params)
          reply(200, { value })
        } catch (error) {
          if (!res.headersSent && !res.destroyed) reply(400, { error: String(error.message || '无法完成操作').slice(0,550) })
        }
      }
    })
    return () => {
      closed = true
      unregister()
      return opening?.then(service => service.dispose(), () => {})
    }
  })
}
