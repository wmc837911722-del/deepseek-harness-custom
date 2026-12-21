// No cmd.exe or shell argument parsing. Only fixed Rust-approved installation
// locations and package entry points are considered for automatic discovery.
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { dirname, win32 } from 'node:path'
import { linkSync, lstatSync, unlinkSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { npmCandidate } from './dist/windows-npm.mjs'
import { codex, failure } from './core.mjs'

const windows = (op, data) => codex('windows', { op, data })
const { join } = win32

async function executable(file) {
  let handle
  try {
    handle = await open(file, 'r')
    const header = Buffer.alloc(64)
    if ((await handle.read(header,0,64,0)).bytesRead !== 64 || header.readUInt16LE() !== 0x5a4d) return false
    const offset = header.readUInt32LE(60)
    return (await handle.read(header,0,4,offset)).bytesRead === 4 && header.readUInt32LE() === 0x4550
  } catch { return false }
  finally { await handle?.close() }
}

async function packageInfo(file) {
  try {
    const info = await stat(file)
    if (info.isFile() && info.size <= 1024 * 1024) return JSON.parse(await readFile(file, 'utf8'))
  } catch { /* Optional npm package not present. */ }
}

export async function windowsCli(configured, {
  user = homedir(), env = process.env, resources = process.resourcesPath,
  isExe = executable, manifest = packageInfo, isFile = async file => (await stat(file).catch(()=>null))?.isFile(),
} = {}) {
  if (configured) {
    windows('launch', { mode:'raw', command:configured })
    if (!await isExe(configured)) throw failure('INVALID_CONFIG', 'The configured Codex CLI must be an installed Windows .exe.')
    return {command:configured}
  }
  const { bins, prefixes, nodes } = windows('layout', {
    user, resources, systemRoot:env.SystemRoot, windir:env.WINDIR, programFiles:env.ProgramFiles,
    localAppData:env.LOCALAPPDATA, appData:env.APPDATA,
  })
  for (const dir of bins) {
    const command = join(dir,'codex.exe')
    if (await isExe(command)) return { command }
  }
  for (const dir of prefixes) {
    const root = join(dir, 'node_modules/@openai/codex')
    const candidate = npmCandidate(await manifest(join(root,'package.json')), 'codex')
    if (!candidate) continue
    const entry = windows('npm', {manifest:candidate, id:'codex',
      package:'@openai/codex', entries:['bin/codex.js','bin/codex.exe']})
    if (!entry) continue
    const file = join(root,entry)
    if (entry.endsWith('.exe')) {
      if (await isExe(file)) return {command:file}
    } else if (await isFile(file)) {
      for (const command of nodes) if (await isExe(command)) return {command,args:[file]}
    }
  }
  throw failure('INVALID_CONFIG', 'Codex CLI executable was not found. Install the CLI or set executable to its absolute .exe path.')
}

export function windowsJob(executable, argv, arch=process.arch) {
  const name = windows('bridge',{arch})
  const { command, args=[] } = typeof executable === 'string' ? {command:executable} : executable
  windows('launch',{mode:'raw',command})
  return { file:fileURLToPath(new URL('./dist/'+name, import.meta.url)),
    args:['raw',String(process.pid),'0','0',command,...args,...argv] }
}

export async function privateWindowsDirectory(dir, checkData=false) {
  if (!windows('local',dir)) throw failure('INVALID_CONFIG', 'Codex requires a local Windows profile directory.')
  const { requirePrivateDirectory } = await import('./dist/windows-home.mjs')
  try { requirePrivateDirectory(dir,checkData) }
  catch { throw failure('INVALID_CONFIG','Unable to verify the Windows ACL of the private Codex directory.') }
}

// File symlinks may require developer mode. Use a hard link on one NTFS
// volume and keep it only while one of this profile's server lanes needs it.
// Synchronous metadata operations serialize acquisition and release, without
// loading any credentials or replacing an external login on token refresh.
const loginLinks = new Map()
const changed = () => failure('INVALID_CONFIG','Windows Codex login changed. Check the shared login and private Harness login before reconnecting.')

function identity(file) {
  const st = lstatSync(file, { bigint:true, throwIfNoEntry:false })
  if (!st) return
  if (!st.isFile() || !st.ino) throw changed()
  return st.dev + ':' + st.ino
}

export async function leaseWindowsLogin(source, destination) {
  if (!identity(source)) {
    if (identity(destination)) throw changed()
    return
  }
  if (process.platform === 'win32') await privateWindowsDirectory(dirname(source),true)
  const id = identity(source)
  if (!id) throw changed()
  const key = win32.resolve(destination).toLowerCase()
  let slot = loginLinks.get(key)
  if (slot) {
    if (slot.id !== id || identity(destination) !== id) throw changed()
  } else {
    let owned = false
    try {
      linkSync(source,destination)
      owned = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw failure('INVALID_CONFIG',
        'Codex and Harness require private directories on the same NTFS volume to share a local login.')
    }
    if (identity(destination) !== id) throw changed()
    slot = {id,owned,count:0}
    loginLinks.set(key,slot)
  }
  slot.count++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--slot.count) return
    loginLinks.delete(key)
    if (slot.owned && identity(destination) === id) unlinkSync(destination)
  }
}
