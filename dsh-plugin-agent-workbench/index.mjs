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
  if (req.method !== 'POST' || req.headers['x-dsh-workbench'] !== '1'
      || req.headers['content-type']?.split(';')[0] !== 'application/json') return false
  const remote = req.socket.remoteAddress
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return false
  const host = req.headers.host
  if (!['127.0.0.1', 'localhost', '[::1]'].some(h => host === h + ':' + server.port)) return false
  // 0.3 Desktop checks dsh-app://app in the main process, removes Origin
  // and forwards only its private cookie. Only the host verifies that cookie.
  const desktop = req.headers.origin === undefined && /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/.test(req.headers.cookie || '')
  const sameOrigin = req.headers.origin === server.protocol + '//' + host
  if (admittedPeer !== undefined) return (desktop || sameOrigin)
    && admittedPeer?.principal?.kind === 'owner' && !admittedPeer.signal?.aborted
  if (!sameOrigin) return false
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
            if (size > 524288) return reply(413, { error: '请求内容过长。' })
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
