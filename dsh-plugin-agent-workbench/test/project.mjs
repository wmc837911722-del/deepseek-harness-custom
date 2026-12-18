import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectProject } from '../project/index.mjs'
import { windowsGit } from '../project/windows.mjs'

const windows = process.platform === 'win32'
const gitRuntime = windows ? await windowsGit() : { command: '/usr/bin/git', env: { PATH: '/usr/bin:/bin' } }
const dirLink = (src, dest) => symlink(src, dest, windows ? 'junction' : 'dir')

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'wb-inspection-')))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'sample 示例')
  await mkdir(root)
  const file = name => join(root, name)
  const write = (name, data) => writeFile(file(name), data)
  function git(...args) {
    assert.ok(gitRuntime, '测试需要 Git for Windows 默认目录中的 git.exe')
    execFileSync(gitRuntime.command, ['-c', 'user.name=Inspector', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, env: { ...gitRuntime.env, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe', windowsHide: true,
    })
  }
  await write('one.txt', 'first\n')
  return { root, scratch, file, write, git, inspect: (action, path) => inspectProject(root, { action, path }) }
}

test('lists folders first and reads only bounded regular UTF-8 files', async t => {
  const { inspect, file, write } = await fixture(t)
  await mkdir(file('src'))
  await write('src/auth.ts', 'export default 1')
  await write('src/中文.js', 'const 名字 = 1')
  await write('file.bin', Buffer.from([0x00, 0x12]))
  await write('large', Buffer.alloc(262145, 1))
  await write('.env.local', 'hidden')
  await write('credentials.json', 'hidden')
  const { entries } = await inspect('list')
  assert.deepEqual(entries.map(e => e.name), ['src', 'file.bin', 'large', 'one.txt'])
  assert.deepEqual(await inspect('read', 'src/auth.ts'), { text: 'export default 1' })
  assert.deepEqual(await inspect('read', 'src/中文.js'), { text: 'const 名字 = 1' })
  if (windows) assert.deepEqual(await inspect('read', 'src\\中文.js'), { text: 'const 名字 = 1' })
  await assert.rejects(inspect('read', 'large'), /超过/)
  await assert.rejects(inspect('read', 'file.bin'), /UTF-8/)
  assert.deepEqual(await inspect('git'), { repository: false })
})

test('path traversal, hardlinks, sensitive and linked paths are refused', async t => {
  const { inspect, file, scratch } = await fixture(t)
  const outside = join(scratch, 'outside')
  await writeFile(outside, 'outside')
  await link(outside, file('hard'))
  if (!windows) await symlink(outside, file('symlink'))
  await dirLink(scratch, file('alias'))
  for (const path of [windows ? 'alias' : 'symlink', 'alias/outside', '../outside', '.git/HEAD', 'a//foo', '/etc/passwd',
    '.env.production', 'credentials.json', 'token.json', '.npmrc', '.ssh/config', 'user.key', 'foo\0foo']) {
    await assert.rejects(inspect('read', path), /只能读取/)
    await assert.rejects(inspect('list', path), /只能读取/)
  }
  await assert.rejects(inspect('read', 'hard'), /只能读取/)
  await assert.rejects(inspect('exec', 'ls'), /不支持/)
  const { entries } = await inspect('list')
  assert.ok(!entries.some(x => ['symlink', 'alias'].includes(x.name)))
  if (windows) for (const path of ['alias\\outside', '..\\outside', 'ONE.TXT:stream', 'NUL.txt', '.ENV.', '.git\\HEAD',
    '\\\\server\\share', 'GIT~1\\HEAD', 'one.txt ', 'C:\\Windows\\System32\\config']) {
    await assert.rejects(inspect('read', path), /只能读取/)
  }
})

test('Git status, commits, staged/unstaged, new, deleted and literal pathspec diffs', async t => {
  const { git, write, inspect, file } = await fixture(t)
  git('init', '-b', 'main')
  git('add', 'one.txt')
  let state = await inspect('git')
  assert.equal(state.branch, 'main')
  assert.equal(state.commits.length, 0)
  assert.equal(state.changes[0].staged, 'A')
  assert.match((await inspect('diff', 'one.txt')).sections[0].text, /\+first/)
  await write('gone', 'delete me')
  const literal = windows ? '[a].md' : '*.md'
  await write(literal, 'before literal')
  await write('a.md', 'undisclosed')
  git('add', '.')
  git('commit', '-m', '初始提交')
  await write('one.txt', 'staged\n')
  git('add', 'one.txt')
  await write('one.txt', 'unstaged\n')
  await write('un tracked', 'a\nb\n')
  await write(literal, 'after literal')
  await write('a.md', 'do not include')
  await write('.env.prod', 'password')
  await unlink(file('gone'))
  state = await inspect('git')
  assert.equal(state.commits[0].subject, '初始提交')
  assert.equal(state.hidden, 1)
  assert.equal(state.count, 5)
  assert.equal(state.changes.find(i => i.path === 'one.txt').staged, 'M')
  assert.equal(state.changes.find(i => i.path === 'one.txt').modified, 'M')
  const { sections } = await inspect('diff', 'one.txt')
  assert.match(sections[0].text, /\+staged/)
  assert.match(sections[1].text, /\+unstaged/)
  assert.match((await inspect('diff', 'gone')).sections[0].text, /-delete me/)
  assert.equal((await inspect('diff', 'un tracked')).sections[0].text, '+a\n+b')
  const literalDiff = (await inspect('diff', literal)).sections[0].text
  assert.match(literalDiff, /after literal/)
  assert.doesNotMatch(literalDiff, /undisclosed|do not include/)
  await assert.rejects(inspect('diff', '.env.prod'), /只能读取/)
  if (windows) {
    await mkdir(file('夹 子'))
    await write('夹 子/文件.md', 'Windows path')
    assert.equal((await inspect('diff', '夹 子\\文件.md')).sections[0].text, '+Windows path')
  }
})

test('Git inspection respects worktree boundaries and skips untrusted commands', async t => {
  const { git, write, inspect, file, scratch } = await fixture(t)
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'start')
  const linked = join(scratch, 'linked 工作树')
  git('worktree', 'add', '-b', 'feature', linked)
  assert.equal((await inspectProject(linked, { action: 'git' })).branch, 'feature')
  const sub = file('sub')
  await mkdir(sub)
  assert.equal((await inspectProject(sub, { action: 'git' })).repository, false)
  await write('.gitattributes', 'one.txt filter=custom diff=custom\n')
  await write('one.txt', 'another\n')
  const index = await readFile(file('.git/index'))
  git('config', 'filter.custom.required', 'true')
  for (const key of ['filter.custom.clean', 'filter.custom.process', 'diff.custom.textconv', 'diff.custom.command', 'core.fsmonitor']) {
    git('config', key, 'touch EXECUTED; cat')
  }
  assert.ok((await inspect('git')).repository)
  assert.match((await inspect('diff', 'one.txt')).sections[0].text, /\+another/)
  assert.deepEqual(await readFile(file('.git/index')), index)
  await assert.rejects(access(file('EXECUTED')), { code: 'ENOENT' })
})

test('Git paths with hostile display names stay inert, links cannot preview outside files', async t => {
  const { inspect, file, scratch, git, write, root } = await fixture(t)
  git('init', '-b', 'main')
  if (!windows) await write('line\nbreak.txt', 'broken')
  await write('rtl\u202efile.txt', 'misleading')
  await write('$(touch TRIGGERED).txt', 'literal name')
  const outside = join(scratch, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'not-visible.txt'), 'outside')
  await dirLink(outside, file('elsewhere'))
  const { changes, hidden } = await inspect('git')
  if (windows) assert.ok(hidden >= 1)
  else assert.equal(hidden, 2)
  assert.ok(!changes.some(c => c.path.includes('not-visible')))
  assert.ok(changes.some(c => c.path === '$(touch TRIGGERED).txt'))
  await assert.rejects(inspect('diff', 'elsewhere'), /只能读取/)
  assert.equal((await inspect('diff', '$(touch TRIGGERED).txt')).sections[0].text, '+literal name')
  await assert.rejects(access(file('TRIGGERED')), { code: 'ENOENT' })
  const alias = join(scratch, 'project-alias')
  await dirLink(root, alias)
  await assert.rejects(inspectProject(alias, { action: 'list' }), /有效的项目目录/)
})
