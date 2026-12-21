import { limits } from './engines/runtime.mjs'
import { rustCall } from './rust-core.mjs'
import {windowsHome,requirePrivateDirectory} from './windows/setup/home.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from './host.mjs'
import { discoverAgents, createTerminal } from './terminal/index.mjs'
import { createChat } from './engines/index.mjs'
import { inspectProject } from './project/index.mjs'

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

export function apply(ctx) {
  let service
  try {
    const home=process.platform==='win32'?windowsHome(process.env.DSH_HOME):process.env.DSH_HOME || join(homedir(),'.dsh')
    requirePrivateDirectory(home)
    service = new Workbench({
      dir: join(home, 'agent-workbench'), discoverAgents, createTerminal, createChat, inspectProject
    })
  } catch (err) {
    // A storage or permissions failure should not prevent the native UI booting.
    service={call(){throw err},dispose(){}}
  }
  ctx.effect(() => {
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
          let size = 0
          const parts = []
          for await (const part of req) {
            size += part.length
            if (size > limits.httpBytes) return reply(413, { error: '请求内容过长。' })
            parts.push(part)
          }
          const { method, params } = JSON.parse(Buffer.concat(parts).toString('utf8'))
          const value = await service.call(method, params)
          reply(200, { value })
        } catch (error) {
          if (!res.headersSent && !res.destroyed) reply(400, { error: String(error.message || '无法完成操作').slice(0,550) })
        }
      }
    })
    return () => { unregister(); return service.dispose() }
  })
}
