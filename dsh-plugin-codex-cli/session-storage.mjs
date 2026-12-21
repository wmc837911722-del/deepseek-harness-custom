import { codex } from './core.mjs'
import { createHash } from 'node:crypto'
import { leaseWindowsLogin, privateWindowsDirectory } from './windows.mjs'
import { lstat, mkdir, readlink, realpath, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { cliEnvironment, failure } from './transport.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const bindingTable = 'sessions'

export function bindingStore(ctx) {
  let opening, unit, records
  let writes = Promise.resolve()

  async function load() {
    const profile = ctx.get('profileContext')?.dir
    const backend = ctx.get('storage')?.backend.get('json')?.kv
    if (!profile || !backend) throw failure('INVALID_CONFIG', 'Harness profile storage is unavailable for Codex sessions.')
    if (unit) return unit
    opening ??= backend.open({ name: `codex_threads_${digest(profile).slice(0, 24)}`, version: 1, tables: [bindingTable], hasGlobal: false, layout: 'per-record' })
      .then(async opened => {
        try {
          const data = await opened.loadAll()
          records = data.tables[bindingTable] ?? Object.create(null)
          unit = opened
          return unit
        } catch (error) {
          await opened.close()
          throw error
        }
      }).finally(() => { opening = undefined })
    return opening
  }

  return {
    async get(sessionId) {
      await load()
      const row = records[digest(sessionId)]
      codex('session', { op: 'binding', row })
      return row
    },
    async save(sessionId, row) {
      const target = await load()
      const key = digest(sessionId)
      const clean = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined))
      codex('session', {op:'binding',row:clean})
      const writing = writes.then(async () => {
        await target.putRecord(bindingTable, key, clean)
        records[key] = clean
      })
      writes = writing.catch(() => {})
      return writing
    },
    async close() {
      await opening?.catch(() => {})
      await writes
      await unit?.close()
    },
  }
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return privateWindowsDirectory(path, true)
  const info = await lstat(path)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
    throw failure('INVALID_CONFIG', 'Harness Codex session storage must be a private, owned directory.')
  }
}

/** Use local Codex login without importing its settings or exposing a credential in a request. */
async function isolatedCodexHome(profile, env) {
  const home = join(profile, 'plugin-data', 'codex-cli', 'native-home')
  await privateDirectory(dirname(home))
  await privateDirectory(home)
  const source = join(env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json')
  const destination = join(home, 'auth.json')
  if (process.platform === 'win32') {
    const release = await leaseWindowsLogin(source, destination)
    return { home, release }
  }
  const origin = await realpath(source).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!origin) return { home }
  let existingLink = await readlink(destination).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error
  })
  if (existingLink === undefined) {
    try { await symlink(source, destination); existingLink = source } catch (error) {
      // A credential refresh can replace the link with an owned regular file.
      // Never overwrite it or a different existing link.
      if (error.code !== 'EEXIST') throw error
    }
  }
  if (existingLink !== undefined && await realpath(destination) !== origin) {
    throw failure('INVALID_CONFIG', 'Harness Codex authentication is linked to a different login source.')
  }
  return { home }
}

export async function connectProfileServer(ctx, create, config) {
  const profile = ctx.get('profileContext')?.dir
  if (!profile) throw failure('INVALID_CONFIG', 'The active Harness profile is unavailable.')
  const env = cliEnvironment()
  const { home, release } = await isolatedCodexHome(profile, env)
  let server
  try {
    server = create({ ...config, home, env })
    if (release) {
      const close = server.close.bind(server)
      server.close = async () => {
        try { await close() } finally { release() }
      }
    }
    const { account, userId, workspaceRouting } = await server.account()
    const identity = account?.type === 'chatgpt' ? userId ?? account.email
      : account?.type === 'apiKey' ? env.CODEX_API_KEY ?? env.OPENAI_API_KEY : undefined
    if (!identity) throw failure('INVALID_CONFIG', 'Codex is not signed in through a supported local account.')
    server.identity = digest(JSON.stringify([account.type, identity, workspaceRouting?.chatgptAccountId ?? null]))
    return server
  } catch (error) {
    try { await server?.close() } finally { release?.() }
    throw error
  }
}
