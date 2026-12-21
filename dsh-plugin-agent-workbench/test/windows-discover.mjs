import test from 'node:test'
import assert from 'node:assert/strict'
import { win32 } from 'node:path'
import { windowsCatalog } from '../terminal/windows-discover.mjs'

const { join } = win32
const home = 'C:\\Users\\测试 用户'
const local = join(home, 'AppData/Local')
const desktop = 'D:\\本机工具 (Home)\\DeepSeek Harness'
const bridge = join(home, '插件/dist/dsh-bridge-x64.exe')
const npm = join(home, 'AppData/Roaming/npm/node_modules')
const shell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const exe = join(desktop, 'DeepSeek Harness.exe')
const resources = join(desktop, 'resources')
const cli = join(resources, 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
const shim = join(resources, 'runtime/cli/bin/dsh.cmd')
const node = join(resources, 'runtime/primary-runtime/dependencies/node/bin/node.exe')

// Model Windows paths even on a POSIX build machine. A package placeholder,
// ordinary JS file and a real PE binary deliberately get different types.
function setup() {
  const binaries = new Set([bridge, shell])
  const files = new Map()
  const env = {
    Path: '.;D:\\repo;D:\\repo\\node_modules\\.bin', systemroot: 'C:\\Windows',
    UserName: '测试 用户', NODE_OPTIONS: '--import D:\\repo\\bad.js', ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: 'D:\\repo\\node.exe', OPENAI_API_KEY: 'secret',
    CODEX_HOME: 'D:\\tools\\codex', CLAUDE_CONFIG_DIR: 'D:\\tools\\claude', DSH_HOME: 'C:\\Users\\fixture\\.dsh',
  }
  const opts = {
    home, env, arch: 'x64', bridge, execPath: exe, resourcesPath: resources,
    isExe: path => binaries.has(path), hasFile: path => files.has(path),
    read: path => files.get(path) || '',
  }
  const install = (name, id, bin, native = false) => {
    const dir = join(npm, name)
    files.set(join(dir, 'package.json'), JSON.stringify({name, bin: {[id]: bin}}))
    const command = join(dir, bin)
    if (native) binaries.add(command)
    else files.set(command, 'script')
    return command
  }
  function scan() {
    const {python, tui, agents} = windowsCatalog(opts)
    assert.equal(python, '')
    assert.equal(tui, '')
    assert.deepEqual(agents.map(a => a.id), ['codex', 'claude', 'dsh', 'gemini', 'opencode', 'codebuddy', 'workbuddy', 'shell'])
    for (const a of agents) {
      assert.ok(!a.command || (binaries.has(a.command) && /^[a-z]:\\.*\.exe$/i.test(a.command)))
      assert.ok(a.chat || a.terminal || a.reason)
      assert.ok(!a.env.PATH.split(';').some(dir => !/^[a-z]:\\/i.test(dir)))
      assert.doesNotMatch(a.env.PATH, /repo|node_modules/i)
      assert.ok(!('OPENAI_API_KEY' in a.env || 'NODE_OPTIONS' in a.env || 'DSH_DESKTOP_NODE_EXECUTABLE' in a.env))
      if (a.id !== 'dsh') assert.ok(!('ELECTRON_RUN_AS_NODE' in a.env || 'DSH_HOME' in a.env))
      if (a.id !== 'codex') assert.ok(!('CODEX_HOME' in a.env))
      if (a.id !== 'claude') assert.ok(!('CLAUDE_CONFIG_DIR' in a.env))
    }
    return Object.fromEntries(agents.map(a => [a.id, a]))
  }
  return { binaries, files, env, opts, install, scan }
}

test('Windows Electron ASAR, bundled Node and fixed package entries enable six assistants', () => {
  const {binaries, files, install, scan} = setup()
  binaries.add(exe).add(node)
  files.set(shim, 'launcher').set(cli, 'embedded')
  const codex = install('@openai/codex', 'codex', 'bin/codex.js')
  const claude = install('@anthropic-ai/claude-code', 'claude', 'bin/claude.exe', true)
  const gemini = install('@google/gemini-cli', 'gemini', 'bundle/gemini.js')
  const opencode = install('opencode-ai', 'opencode', './bin/opencode.exe', true)
  const codebuddy = install('@tencent-ai/codebuddy-code', 'codebuddy', './bin/codebuddy')
  const agents = scan()
  assert.equal(Object.values(agents).filter(a => a.chat).length, 6)
  assert.equal(agents.dsh.command, exe)
  assert.equal(agents.dsh.env.ELECTRON_RUN_AS_NODE, '1')
  assert.deepEqual(agents.dsh.args, ['--expose-internals', cli])
  assert.equal(agents.dsh.terminal, false)
  assert.equal(agents.claude.command, claude)
  assert.equal(agents.opencode.command, opencode)
  for (const [id, script] of Object.entries({codex, gemini, codebuddy})) {
    assert.equal(agents[id].command, node)
    assert.deepEqual(agents[id].args, [script])
    assert.ok(agents[id].terminal)
  }
  assert.equal(agents.shell.command, shell)
  for(const dir of [join(home,'.local/bin'),join(home,'AppData/Roaming/npm'),join(resources,'runtime/cli/bin')]){
    assert.ok(agents.shell.env.PATH.split(';').includes(dir))
    assert.ok(!agents.codex.env.PATH.split(';').includes(dir))
  }
  assert.deepEqual(agents.shell.args, ['-NoLogo', '-NoProfile'])
  assert.equal(agents.shell.chat, false)
  assert.equal(agents.workbuddy.command, '')
  assert.equal(agents.claude.env.HOME, home)
  assert.equal(agents.claude.env.LOCALAPPDATA, local)
  assert.equal(agents.codex.env.CODEX_HOME, 'D:\\tools\\codex')
})

test('Windows outside Electron uses the real desktop executable, not dsh.cmd or its arguments', () => {
  const {binaries, files, opts, scan} = setup()
  opts.execPath = 'C:\\Program Files\\nodejs\\node.exe'
  opts.resourcesPath = undefined
  const root = join(local, 'Programs/DeepSeek Harness')
  binaries.add(join(root, 'DeepSeek Harness.exe'))
  files.set(join(root, 'resources/app.asar'), 'archive')
  files.set(join(root, 'resources/runtime/cli/bin/dsh.cmd'), '"%DIR%\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" --bad')
  const {dsh} = scan()
  assert.equal(dsh.command, join(root, 'DeepSeek Harness.exe'))
  assert.deepEqual(dsh.args, ['--expose-internals', join(root, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')])
})

test('Windows rejects untrusted PATH, file placeholders, shell wrappers and arbitrary npm entries', () => {
  const {binaries, files, env, install, scan} = setup()
  env.ProgramFiles = 'D:\\unsafe;D:\\repo'
  env.LocalAppData = '\\\\server\\share'
  env.CLAUDE_CONFIG_DIR = 'D:relative'
  binaries.add('D:\\repo\\codex.exe').add('D:\\repo\\node_modules\\.bin\\claude.exe')
  binaries.add('C:\\Program Files\\nodejs\\node.exe')
  files.set(join(home, '.local/bin/claude.cmd'), 'bad')
  files.set(join(local, 'dsh/agent-workbench/bin/gemini.ps1'), 'bad')
  install('@openai/codex', 'codex', '..\\external.js')
  install('@anthropic-ai/claude-code', 'claude', 'bin/claude.exe')
  install('opencode-ai', 'opencode', './bin/opencode.exe')
  install('@google/gemini-cli', 'gemini', './bundle/gemini.js')
  files.set(join(npm, '@google/gemini-cli/package.json'), '{"name":"other","bin":"bundle/gemini.js"}')
  const agents = scan()
  assert.equal(Object.values(agents).filter(a => a.chat).length, 0)
  assert.ok(!('CLAUDE_CONFIG_DIR' in agents.claude.env))
  assert.doesNotMatch(JSON.stringify(agents), /server|bad|repo|unsafe/)
})

test('Windows missing native bridge or unsupported host architecture disables chat and terminal', () => {
  const {binaries, opts, scan} = setup()
  binaries.add(join(home, '.local/bin/claude.exe'))
  const managed = join(local, 'dsh/agent-workbench/bin/codex.exe')
  binaries.add(managed)
  assert.equal(scan().codex.command, managed)
  assert.equal(scan().claude.terminal, true)
  opts.arch = 'arm64'
  opts.bridge = join(home, '插件/dist/dsh-bridge-arm64.exe')
  assert.ok(Object.values(scan()).every(a => !a.chat && !a.terminal))
  binaries.add(opts.bridge)
  assert.ok(scan().codex.chat)
  opts.arch = 'ia32'
  assert.ok(Object.values(scan()).every(a => !a.chat && !a.terminal))
})

test('Windows global Node handles older OpenCode and Claude launch scripts and standalone dsh', () => {
  const {binaries, install, scan} = setup()
  const node = 'C:\\Program Files\\nodejs\\node.exe'
  binaries.add(node)
  const opencode = install('opencode-ai', 'opencode', 'bin/opencode')
  const claude = install('@anthropic-ai/claude-code', 'claude', 'cli.js')
  const dsh = install('@deepseek-ai/dsh', 'dsh', 'lib/bin.js')
  const agents = scan()
  for (const [id, script] of Object.entries({opencode, claude, dsh})) {
    assert.equal(agents[id].command, node)
    assert.deepEqual(agents[id].args, [script])
    assert.equal(agents[id].chat, true)
    assert.equal(agents[id].env.ELECTRON_RUN_AS_NODE, undefined)
  }
})

test('Windows setup, host and ACP agree on home, including a custom installation',async ()=>{
  const {windowsHome}=await import('../windows/setup/home.mjs')
  const {env,binaries,files,opts,scan}=setup()
  binaries.add(exe)
  files.set(shim,'@echo off')
  files.set(cli,'cli')
  opts.execPath=node
  opts.resourcesPath=undefined
  for(const location of ['  ','~\\Harness 数据','~/Harness 数据','D:\\work space\\.dsh']){
    env.DSH_HOME=location
    const {dsh}=scan()
    assert.equal(dsh.command,exe)
    assert.equal(dsh.env.DSH_HOME,windowsHome(location,home))
    assert.equal(dsh.env.DSH_HOME,location.startsWith('~')?join(home,'Harness 数据'):location.trim()||join(home,'.dsh'))
  }
  for (const bad of ['.\\dsh','D:relative','C:\\','\\\\server\\share','C:\\work:ads']){
    assert.throws(()=>windowsHome(bad,home))
  }
})

test('Windows npm discovery projects only the requested bin and rechecks each scan', async () => {
  const { npmCandidate } = await import('../terminal/windows-npm.mjs')
  const { binaries, files, scan } = setup()
  const manifest = join(npm, '@openai/codex/package.json')
  const script = join(npm, '@openai/codex/bin/codex.js')
  const runtime = 'C:\\Program Files\\nodejs\\node.exe'
  binaries.add(runtime)
  files.set(script, 'script')
  const data = { name: '@openai/codex', bin: { codex: './bin/codex.js', other: 'x'.repeat(128 * 1024) }, readme: 'a'.repeat(128 * 1024) }
  assert.deepEqual(npmCandidate(data, 'codex'), { name: data.name, bin: { codex: './bin/codex.js' } })
  files.set(manifest, JSON.stringify(data))
  assert.deepEqual(scan().codex.args, [script])
  for (const bin of [null, {}, { other: 'bin/codex.js' }, { codex: '../bin/codex.js' }, { codex: ['bin/codex.js'] }]) {
    files.set(manifest, JSON.stringify({ name: data.name, bin }))
    assert.equal(scan().codex.command, '')
  }
  files.set(manifest, JSON.stringify({ name: data.name, bin: 'bin/codex.js' }))
  assert.deepEqual(scan().codex.args, [script])
})
