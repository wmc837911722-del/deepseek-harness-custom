import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isWindowsComponent, isWindowsProject, matchesWindowsEntry, windowsGit, windowsPointer } from './windows.mjs'

const run = promisify(execFile)
const windows = process.platform === 'win32'
const names = new Intl.Collator('zh-CN', { numeric: true })
const MAX_ITEMS = 1000
const MAX_TEXT = 256 * 1024
const denied = /^(?:\.git|\.DS_Store|\.env(?:rc)?(?:[._-].*)?|\.(?:aws|ssh|gnupg|kube|docker|claude|codex|dsh|netrc|gitconfig|yarnrc(?:\.yml)?|npmrc|pypirc|git-credentials|config|gcloud|azure|password-store|bash_history|zsh_history)|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|p12|pfx|key|keystore|jks|kdbx))$/i
const secretFile = /^(?:\.|.*[._-])?(?:auth|credentials?|secrets?|tokens?|private[._-]?key)(?:\.(?:json|ya?ml|toml|xml|plist|txt|ini|env|properties|cfg|bak)(?:\..*)?)?$/i
const unsafe = /[\\\p{Cc}\p{Cf}\uFFFD]/u
const blocked = '只能读取项目内的普通文件和目录，敏感路径及链接已隐藏'
const tooLarge = '内容超过预览上限，请在编辑器中打开'

class InspectionError extends Error {}

function visible(name) {
  const key = name.normalize('NFKC')
  return key && key !== '.' && key !== '..' && !key.includes('/') && !unsafe.test(key) &&
    (!windows || isWindowsComponent(key)) && !denied.test(key) && !secretFile.test(key)
}

function allowed(rel) {
  return typeof rel === 'string' && rel.length <= 4096 && rel.split('/').every(visible)
}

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
    for (;;) {
      const row = await dir.read()
      if (!row) break
      if (!visible(row.name) || !(row.isDirectory() || row.isFile())) continue
      if (entries.length >= MAX_ITEMS) { limited = true; break }
      entries.push({ name: row.name, folder: row.isDirectory() })
    }
  } finally {
    await dir.close()
  }
  if (await realpath(path) !== path) throw new InspectionError(blocked)
  entries.sort((a, b) => Number(b.folder) - Number(a.folder) || names.compare(a.name, b.name))
  return { entries, limited }
}

async function readText(path, limit = MAX_TEXT) {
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
  const gitpath = (await readText(path, 8192)).trim().match(/^gitdir: (.+)$/)?.[1]
  if (!gitpath) return null
  const linked = windows ? windowsPointer(root, gitpath) : resolve(root, gitpath)
  if (!linked) throw new InspectionError(blocked)
  const target = await realpath(linked)
  if (windows && !isWindowsProject(target)) throw new InspectionError(blocked)
  if (basename(dirname(target)) !== 'worktrees') return null
  const pointer = (await readText(join(target, 'gitdir'), 8192)).trim()
  const back = windows ? windowsPointer(target, pointer) : resolve(target, pointer)
  if (!back || (windows ? await realpath(back) : back) !== path) return null
  return target
}

async function reader(root, git) {
  const runtime = windows ? await windowsGit() : { command: '/usr/bin/git', env: { PATH: '/usr/bin:/bin' } }
  if (!runtime) throw new InspectionError('未找到 Git for Windows，请确认已安装在默认目录')
  const options = [
    '--no-pager', '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'log.showSignature=false', '-c', 'status.submoduleSummary=false',
    '-c', 'core.quotePath=false', '-c', 'core.untrackedCache=false',
  ]
  const env = {
    ...runtime.env, LC_ALL: 'C', HOME: '/dev/null', GIT_DIR: git, GIT_WORK_TREE: root,
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1',
  }
  async function invoke(...args) {
    try {
      const { stdout } = await run(runtime.command, [...options, ...args], {
        cwd: root, env, shell: false, windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024,
      })
      return stdout
    } catch (e) {
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new InspectionError(tooLarge)
      throw new InspectionError(e.killed ? '读取 Git 超时，请重试' : '无法读取此仓库的 Git 信息')
    }
  }
  // Even read-only status/diff can run clean/process filters from .git/config.
  const keys = await invoke('config', '--null', '--name-only', '--list')
  for (const key of new Set(keys.split('\0'))) {
    if (/^filter\..+\.(clean|smudge|process)$/is.test(key)) options.push('-c', key + '=')
    if (/^filter\..+\.required$/is.test(key)) options.push('-c', key + '=false')
  }
  return invoke
}

async function status(git) {
  const result = await git('status', '--porcelain=v1', '-b', '-z', '--no-renames', '--ignore-submodules=all', '-uall')
  const [head, ...rows] = result.split('\0')
  const branch = head.replace(/^## (?:No commits yet on |Initial commit on )?/, '')
  const changes = new Map()
  let hidden = 0
  for (const row of rows) {
    if (!row) continue
    const path = row.slice(3)
    if (!allowed(path)) { hidden++; continue }
    const item = changes.get(path) ?? { path }
    if (row.startsWith('??')) item.untracked = true
    else {
      item.staged = row[0].trim()
      item.modified = row[1].trim()
    }
    changes.set(path, item)
  }
  return { branch, changes, hidden, unborn: /^## (No commits yet on |Initial commit on )/.test(head) }
}

async function summary(root, git) {
  const { branch, changes, hidden, unborn } = await status(git)
  const log = unborn ? '' : await git('log', '-6', '--no-show-signature', '--format=%h%x00%s', '--')
  const commits = log.trimEnd().split('\n').filter(Boolean).map(row => {
    const [hash, subject] = row.split('\0')
    return { hash, subject: subject?.slice(0, 256) }
  })
  const rows = [...changes.values()].slice(0, MAX_ITEMS)
  // Some Windows git versions can enumerate untracked files inside junctions.
  // Keep those names out of the inspector as well as blocking the preview.
  const blockedParents = new Set()
  const parentOf = row => row.path.slice(0, Math.max(0, row.path.lastIndexOf('/')))
  if (windows) {
    for (const parent of new Set(rows.map(parentOf))) {
      if (!parent) continue
      try { await locate(root, parent, true) } catch { blockedParents.add(parent) }
    }
  }
  const shown = blockedParents.size ? rows.filter(row => !blockedParents.has(parentOf(row))) : rows
  const skipped = rows.length - shown.length
  return { repository: true, branch, commits, hidden: hidden + skipped, count: changes.size - skipped, changes: shown }
}

async function diff(root, git, rel) {
  const path = await locate(root, rel, true)
  if (path) {
    const meta = await lstat(path)
    if (!meta.isFile() || meta.nlink !== 1) throw new InspectionError(blocked)
    if (meta.size > MAX_TEXT) throw new InspectionError(tooLarge)
  }
  const { changes } = await status(git)
  if (windows && path && !changes.has(rel)) rel = relative(root, path).replaceAll('\\', '/')
  const entry = changes.get(rel)
  if (!entry) throw new InspectionError('这项变更已不存在，请刷新列表')
  const args = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all', '--', rel]
  const sections = []
  if (entry.staged) sections.push({ title: '已暂存', text: await git('diff', '--cached', ...args) })
  if (entry.modified) sections.push({ title: '未暂存', text: await git('diff', ...args) })
  if (entry.untracked && path) {
    const body = await readText(path)
    sections.push({ title: '未跟踪', text: body ? '+' + body.replace(/\n$/, '').replaceAll('\n', '\n+') : '' })
  }
  if (sections.some(s => s.text.length > MAX_TEXT * 2)) throw new InspectionError(tooLarge)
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
