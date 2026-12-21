import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isWindowsProject, matchesWindowsEntry, windowsGit, windowsPointer } from './windows.mjs'

const run = promisify(execFile)
const windows = process.platform === 'win32'
const names = new Intl.Collator('zh-CN', { numeric: true })
import { rustCall } from '../rust-core.mjs'
const policy = (op, args) => rustCall('workbench.project.' + op, args)
const limits = policy('limits')
const blocked = '只能读取项目内的普通文件和目录，敏感路径及链接已隐藏'
const tooLarge = '内容超过预览上限，请在编辑器中打开'

class InspectionError extends Error {}

const visible = name => policy('visible', { name, windows })
const allowed = rel => policy('allowed', { rel, windows })

// Review each component before opening. Even in-tree symlinks can point at a
// sensitive file under an innocuous display name.
async function locate(root, rel, allowMissing = false) {
  if (!allowed(rel)) throw new InspectionError(blocked)
  let path = root
  for (const name of rel.split('/')) {
    const parent = path
    path = join(path, name)
    let meta
    try {
      meta = await lstat(path)
    } catch (e) {
      if (allowMissing && e.code === 'ENOENT') return null
      throw e
    }
    if (meta.isSymbolicLink()) throw new InspectionError(blocked)
    if (windows) {
      const actual = await realpath(path)
      if (!matchesWindowsEntry(parent, name, actual) || !visible(basename(actual))) throw new InspectionError(blocked)
      path = actual
    }
  }
  if (await realpath(path) !== path) throw new InspectionError(blocked)
  return path
}

async function list(root, rel) {
  const path = rel === '' ? root : await locate(root, rel)
  const entries = []
  let limited = false
  const dir = await opendir(path)
  try {
    let done = false
    while (!done && !limited) {
      const batch = []
      for (let i = 0; i < limits.batch; i++) {
        const row = await dir.read()
        if (!row) { done = true; break }
        if (row.isDirectory() || row.isFile()) batch.push({ name: row.name, folder: row.isDirectory() })
      }
      if (!batch.length) continue
      const page = policy('entries', { windows, count: entries.length, names: batch.map(row => row.name) })
      for (const index of page.indices) entries.push(batch[index])
      limited = page.limited
    }
  } finally {
    await dir.close()
  }
  if (await realpath(path) !== path) throw new InspectionError(blocked)
  entries.sort((a, b) => Number(b.folder) - Number(a.folder) || names.compare(a.name, b.name))
  return { entries, limited }
}

async function readText(path, limit = limits.text) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n) throw new InspectionError(blocked)
  const flags = windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = await open(path, flags)
  try {
    const meta = await fd.stat({ bigint: true })
    if (!meta.isFile() || meta.nlink !== 1n || meta.ino !== before.ino || meta.dev !== before.dev || await realpath(path) !== path) {
      throw new InspectionError(blocked)
    }
    if (meta.size > limit) throw new InspectionError(tooLarge)
    const buffer = Buffer.alloc(Number(meta.size))
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
    const data = buffer.subarray(0, bytesRead)
    if (data.includes(0) || !isUtf8(data)) throw new InspectionError('仅支持预览 UTF-8 文本')
    return data.toString('utf8')
  } finally {
    await fd.close()
  }
}

// Bind Git to the explicitly selected root, never to an enclosing repository.
// For a linked worktree, require Git's reciprocal pointer back to this checkout.
async function gitDir(root) {
  const path = join(root, '.git')
  const meta = await lstat(path).catch(e => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  if (!meta) return null
  if (meta.isSymbolicLink()) throw new InspectionError(blocked)
  if (meta.isDirectory()) return path
  const gitpath = policy('gitPointer', await readText(path, limits.pointer))
  if (!gitpath) return null
  const linked = windows ? windowsPointer(root, gitpath) : resolve(root, gitpath)
  if (!linked) throw new InspectionError(blocked)
  const target = await realpath(linked)
  if (windows && !isWindowsProject(target)) throw new InspectionError(blocked)
  if (basename(dirname(target)) !== 'worktrees') return null
  const pointer = (await readText(join(target, 'gitdir'), limits.pointer)).trim()
  const back = windows ? windowsPointer(target, pointer) : resolve(target, pointer)
  if (!back || (windows ? await realpath(back) : back) !== path) return null
  return target
}

async function reader(root, git) {
  const runtime = windows ? await windowsGit() : { command: '/usr/bin/git', env: { PATH: '/usr/bin:/bin' } }
  if (!runtime) throw new InspectionError('未找到 Git for Windows，请确认已安装在默认目录')
  const plan = policy('git', { root, git })
  const { options } = plan
  const env = { ...runtime.env, ...plan.env }
  async function invoke(...args) {
    try {
      const { stdout } = await run(runtime.command, [...options, ...args], {
        cwd: root, env, shell: false, windowsHide: true, timeout: plan.timeout, maxBuffer: plan.maxBuffer,
      })
      return stdout
    } catch (e) {
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new InspectionError(tooLarge)
      throw new InspectionError(e.killed ? '读取 Git 超时，请重试' : '无法读取此仓库的 Git 信息')
    }
  }
  // Even read-only status/diff can run clean/process filters from .git/config.
  options.push(...policy('filters', await invoke(...plan.config)))
  return { invoke, plan }
}

async function status({ invoke, plan }, rel, canonical) {
  const result = await invoke(...plan.status)
  return policy('status', { result, windows, rel, canonical })
}

async function summary(root, git) {
  const { branch, changes, count, hidden, unborn, parents } = await status(git)
  const commits = unborn ? [] : policy('commits', await git.invoke(...git.plan.log))
  // Some Windows git versions can enumerate untracked files inside junctions.
  // Keep those names out of the inspector as well as blocking the preview.
  const blockedRows = new Set()
  for (const [parent, indices] of Object.entries(parents ?? {})) {
    try { await locate(root, parent, true) } catch {
      for (const index of indices) blockedRows.add(index)
    }
  }
  const shown = blockedRows.size ? changes.filter((_, index) => !blockedRows.has(index)) : changes
  return { repository: true, branch, commits, hidden: hidden + blockedRows.size, count: count - blockedRows.size, changes: shown }
}

async function diff(root, git, rel) {
  const path = await locate(root, rel, true)
  if (path) {
    const meta = await lstat(path)
    if (!meta.isFile() || meta.nlink !== 1) throw new InspectionError(blocked)
    if (meta.size > limits.text) throw new InspectionError(tooLarge)
  }
  const canonical = windows && path ? relative(root, path).replaceAll('\\', '/') : undefined
  const entry = await status(git, rel, canonical)
  if (!entry) throw new InspectionError('这项变更已不存在，请刷新列表')
  rel = entry.path
  const sections = []
  for (const { title, args } of policy('diff', { entry, rel, windows, exists: !!path })) {
    const text = args ? await git.invoke(...args) : policy('untracked', await readText(path))
    sections.push({ title, text })
  }
  if (sections.some(s => s.text.length > limits.section)) throw new InspectionError(tooLarge)
  return { sections }
}

export async function inspectProject(cwd, { action, path = '' } = {}) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || (windows && !isWindowsProject(cwd))) {
    throw new InspectionError('请选择有效的项目目录')
  }
  if (windows && typeof path === 'string') path = path.replaceAll('\\', '/')
  if (action === 'diff' && !allowed(path)) throw new InspectionError(blocked)
  try {
    const selected = await lstat(cwd, { bigint: true })
    if (!selected.isDirectory()) throw new InspectionError('请选择有效的项目目录')
    const root = await realpath(cwd)
    if (windows && !isWindowsProject(root)) throw new InspectionError(blocked)
    const current = await lstat(root, { bigint: true })
    if (selected.ino !== current.ino || selected.dev !== current.dev) throw new InspectionError(blocked)
    if (action === 'list') return await list(root, path)
    if (action === 'read') return { text: await readText(await locate(root, path)) }
    if (action === 'git' || action === 'diff') {
      const dir = await gitDir(root)
      if (!dir && action === 'git') return { repository: false }
      if (!dir) throw new InspectionError('请选择 Git 仓库根目录')
      const git = await reader(root, dir)
      return action === 'git' ? await summary(root, git) : await diff(root, git, path)
    }
    throw new InspectionError('不支持的查看操作')
  } catch (e) {
    if (e instanceof InspectionError) throw e
    throw new InspectionError(e.code === 'ENOENT' ? '文件或目录已不存在，请刷新' : '无法读取此路径，请检查权限')
  }
}
