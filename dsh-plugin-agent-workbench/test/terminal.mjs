import {test as nodeTest} from 'node:test'
const test=process.platform==='win32'?nodeTest.skip:nodeTest
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { createTerminal, discoverAgents, launchArgs } from '../terminal/index.mjs'

function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-workbench-pty-'))
  const old = { HOME: process.env.HOME, SHELL: process.env.SHELL, PATH: process.env.PATH, DSH_HOME: process.env.DSH_HOME }
  const bin = join(dir, 'untrusted-project', 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  Object.assign(process.env, { HOME: dir, SHELL: '/bin/sh', PATH: bin + ':.:' + old.PATH, DSH_HOME: join(dir, '.dsh') })
  const disposals = []
  t.after(async () => {
    await Promise.all(disposals.map(fn => fn()))
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, bin, disposals }
}

async function until(test, timeout = 4000) {
  const start = Date.now()
  while (!test()) {
    if (Date.now() - start >= timeout) assert.fail('Timed out waiting for PTY event')
    await delay(15)
  }
}

function start(context) {
  const events = []
  let output = ''
  const shell = discoverAgents().find(agent => agent.id === 'shell')
  const terminal = createTerminal({
    ...shell, agent: 'shell', cwd: context.dir, rows: 24, cols: 85,
    emit(event) {
      if (event.type === 'pty') output += event.text
      else events.push(event)
    },
  })
  context.disposals.push(terminal.dispose)
  return {
    ...terminal, events,
    text: () => output,
    waitFor: pattern => until(() => pattern.test(output)),
  }
}

test('catalog uses only installed commands outside the project and strips inherited flags', t => {
  const { bin, dir } = isolated(t)
  for (const name of ['codex', 'claude', 'dsh', 'dsh-tui', 'python3', 'codebuddy', 'opencode', 'gemini']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 125', { mode: 0o755 })
  }
  const fake = join(dir, '.local/bin')
  mkdirSync(fake, { recursive: true })
  writeFileSync(join(fake, 'gemini'), '#!/bin/sh\nexit 1', { mode: 0o755 })
  const agents = discoverAgents()
  assert.deepEqual(agents.map(x => x.id), ['codex', 'claude', 'dsh', 'gemini', 'opencode', 'codebuddy', 'workbuddy', 'shell'])
  assert.equal(agents.find(a => a.id === 'gemini').command, join(fake, 'gemini'))
  for (const item of agents) {
    assert.ok(!item.command || isAbsolute(item.command))
    assert.ok(!item.command.startsWith(bin))
    assert.ok(!item.env.PATH.includes(bin))
    assert.equal('NODE_OPTIONS' in item.env, false)
    assert.equal('CODEX_THREAD_ID' in item.env, false)
    if (!item.command) assert.ok(!item.terminal && !item.chat && item.reason)
  }
  const opts = { agent: 'shell', cwd: dir, command: '/bin/sh', emit() {} }
  assert.throws(() => createTerminal({ ...opts, args: ['-c', 'id'] }), /安装路径/)
  assert.throws(() => createTerminal({ ...opts, command: '/usr/bin/env' }), /安装路径/)
  assert.throws(() => createTerminal({ ...opts, cols: Infinity }), /尺寸/)
  assert.throws(() => createTerminal({ ...opts, cwd: './' }), /项目目录/)
  assert.throws(() => createTerminal({ ...opts, agent: 'bad' }), /终端不可用/)
})

test('resume keeps only validated native IDs and does not turn on auto-approval', () => {
  const id = '5d78faf8-8bad-43c4-b6cd-1f5d4e271b22'
  assert.deepEqual(launchArgs('codex', '', id), ['-a', 'on-request', '-s', 'workspace-write', 'resume', id])
  assert.deepEqual(launchArgs('claude', '', id), ['--permission-mode', 'default', '--resume', id])
  assert.deepEqual(launchArgs('claude', 'sonnet[1m]', id), ['--permission-mode','default','--resume', id])
  assert.deepEqual(launchArgs('claude', 'sonnet[1m]'), ['--permission-mode','default','--model','sonnet[1m]'])
  assert.deepEqual(launchArgs('claude', 'sonnet', null), ['--permission-mode', 'default', '--model', 'sonnet'])
  assert.throws(() => launchArgs('codex', '', '--yolo'), /会话 ID/)
  assert.throws(() => launchArgs('codex', '--yolo'), /模型/)
  assert.throws(() => launchArgs('opencode', '', id), /不支持/)
})

test('user-local tool links are detected without prepending a writable directory to PATH', t => {
  const { dir } = isolated(t)
  const tools = join(dir, '.local/share/dsh/agent-workbench/bin')
  mkdirSync(tools, { recursive: true, mode: 0o700 })
  for (const name of ['opencode', 'gemini', 'codebuddy', 'dsh-tui']) {
    symlinkSync('/bin/sh', join(tools, name))
  }
  const agents = discoverAgents()
  for (const id of ['opencode', 'gemini', 'codebuddy']) {
    const item = agents.find(a => a.id === id)
    assert.equal(item.command, join(tools, id))
    assert.ok(!item.env.PATH.split(':').includes(tools))
    assert.ok(item.chat && item.terminal)
  }
  assert.equal(agents.find(a => a.id === 'dsh').terminal, false)
  const tui = join(process.env.DSH_HOME, 'profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui')
  mkdirSync(join(tui, 'bin'), { recursive: true })
  mkdirSync(join(dir, '.local/bin'), { recursive: true })
  symlinkSync('/bin/sh', join(dir, '.local/bin/dsh'))
  symlinkSync('/bin/sh', join(tui, 'bin/dsh-tui.js'))
  writeFileSync(join(tui, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui' }))
  assert.ok(discoverAgents().find(a => a.id === 'dsh').terminal)
  assert.notEqual(agents.find(a => a.id === 'workbuddy').command, join(tools, 'codebuddy'))
  chmodSync(tools, 0o777)
  assert.notEqual(discoverAgents().find(a => a.id === 'gemini').command, join(tools, 'gemini'))
})

test('real PTY preserves UTF-8, control characters, geometry, exit code and isolation', async t => {
  const context = isolated(t)
  writeFileSync(join(context.dir, 'select.py'), 'raise SystemExit(15)\n')
  writeFileSync(join(context.dir, 'sitecustomize.py'), 'open("ran", "w").close()\n')
  const a = start(context)
  const b = start(context)
  a.write("stty size; printf '你好%s\\n' 世界; /bin/sh -c 'echo foreground_$$; exec /bin/sleep 6'\r")
  b.write("printf 'other%s\\n' tab\r")
  await a.waitFor(/foreground_\d+/)
  await b.waitFor(/othertab/)
  assert.match(a.text(), /24 85\r?\n/)
  assert.match(a.text(), /你好世界\r?\n/)
  assert.doesNotMatch(b.text(), /你好/)
  assert.equal(existsSync(join(context.dir, 'ran')), false)
  a.write('\x03')
  await a.waitFor(/\^C/)
  a.resize(103, 31)
  await delay(60)
  a.write('stty size; exit 23\r')
  await a.waitFor(/31 103\r?\n/)
  await until(() => a.events.length > 0)
  assert.deepEqual(a.events, [{ type: 'exit', code: 23 }])
  assert.throws(() => a.write('date'), /关闭/)
  assert.throws(() => b.resize(-1, 20), /尺寸/)
  assert.throws(() => b.write('a'.repeat(1024 * 1024 + 1)), /输入过快/)
  b.write("printf 'still%s\\n' alive; exit 0\r")
  await b.waitFor(/stillalive/)
  await until(() => b.events.length > 0)
  assert.deepEqual(b.events, [{ type: 'exit', code: 0 }])
})

test('disposing a terminal stops foreground and background jobs even when they ignore HUP', async t => {
  const tab = start(isolated(t))
  tab.write(`echo main_$$; /bin/sh -c 'trap "" HUP TERM; echo bg_$$; exec /bin/sleep 10' &\r`)
  await tab.waitFor(/bg_\d+/)
  tab.write(`/bin/sh -c 'trap "" HUP TERM; echo fg_$$; exec /bin/sleep 10'\r`)
  await tab.waitFor(/fg_\d+/)
  const pids = Array.from(tab.text().matchAll(/(?:main|bg|fg)_(\d+)/g), m => Number(m[1]))
  assert.equal(pids.length, 3)
  await Promise.all([tab.dispose(), tab.dispose()])
  assert.deepEqual(tab.events.map(e => e.type), ['exit'])
  await until(() => pids.every(pid => {
    try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  }))
})

test('natural shell exit also stops jobs ignoring HUP and TERM', async t => {
  const tab = start(isolated(t))
  tab.write("/bin/sh -c 'trap \"\" HUP TERM; echo background_$$; exec /bin/sleep 10' &\r")
  await tab.waitFor(/background_\d+/)
  const pid = Number(tab.text().match(/background_(\d+)/)[1])
  tab.write('exit 7\r')
  await until(() => tab.events.length > 0)
  assert.deepEqual(tab.events,[{type:'exit',code:7}])
  await until(() => {
    try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
})

test('a noisy background job cannot keep a finished shell alive',async t=>{
  const tab=start(isolated(t))
  tab.write("/bin/sh -c 'trap \"\" HUP TERM; echo noisy_$$; while :; do printf x; done' &\r")
  await tab.waitFor(/noisy_\d+/)
  const pid=Number(tab.text().match(/noisy_(\d+)/)[1])
  tab.write('exit 0\r')
  await until(()=>tab.events.length>0)
  await until(()=>{
    try { process.kill(pid,0);return false } catch(error) { return error.code==='ESRCH' }
  })
})

test('rapid disposal during boot releases all instances', async t => {
  const context = isolated(t)
  const tabs = [start(context), start(context), start(context)]
  await Promise.all(tabs.map(tab => tab.dispose()))
  tabs.forEach(tab => assert.deepEqual(tab.events.map(e => e.type), ['exit']))
})

test('a busy terminal drains a large final write before exit and stays stoppable under load', async t => {
  const context = isolated(t)
  const burst = start(context)
  burst.write("printf '%524288s' z; echo last_$$; exit 0\r")
  await until(() => burst.events.length > 0)
  assert.deepEqual(burst.events, [{ type: 'exit', code: 0 }])
  assert.ok(burst.text().length >= 524288)
  assert.match(burst.text(), /zlast_\d+/)
  const noisy = start(context)
  noisy.write("while true; do printf '%8192s' q; done\r")
  await until(() => noisy.text().length > 262144)
  await noisy.dispose()
  assert.deepEqual(noisy.events.map(e => e.type), ['exit'])
})
