import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { apply } from '../index.mjs'
import { readModelPicker } from '../picker.mjs'
import { loadRawCatalog } from '../transport.mjs'

const row = { model: 'fixture', displayName: 'Fixture', supportedReasoningEfforts: [] }
const entry = { slug: row.model }

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-catalog-scenario-'))
  const executable = join(dir, 'cli.cjs')
  const marker = join(dir, 'worker')
  t.after(async () => {
    let pid
    try { pid = Number(await readFile(marker, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (pid) {
      try { process.kill(pid, 'SIGKILL') } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(executable, [
    '#!' + process.execPath,
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const { createInterface } = require('node:readline')",
    'const emit = value => console.log(JSON.stringify(value))',
    'function inheritPipes() {',
    "  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2300)'], { detached:true, stdio:'inherit' })",
    '  writeFileSync(' + JSON.stringify(marker) + ', String(worker.pid))',
    '  worker.unref()',
    '}',
    handler,
  ].join('\n'), { mode: 0o700 })
  return { executable, marker, dir }
}

function registered(executable) {
  const adapters = new Map()
  apply({ llm: { registerAdapter(routes, adapter) {
    for (const route of routes) adapters.set(route, adapter)
  } } }, { executable })
  return adapters
}

function pick(handler) {
  return [
    'createInterface({ input:process.stdin }).on("line", line => {',
    '  const request = JSON.parse(line)',
    "  if (request.method === 'initialize') return emit({ id:request.id, result:{} })",
    "  if (request.method === 'model/list') {",
    handler,
    '  }',
    '})',
  ].join('\n')
}

async function waitForMarker(path) {
  for (let n = 0; ; n++) {
    try { await access(path); return } catch (error) {
      if (error.code !== 'ENOENT' || n >= 100) throw error
    }
    await delay(10)
  }
}

test('a successful picker does not join an isolated descendant holding its pipes', async t => {
  const { executable } = await fixture(t, pick([
    'inheritPipes()',
    'emit({ id:request.id, result:{ data:[' + JSON.stringify(row) + '], nextCursor:null } })',
  ].join('\n')))
  const start = performance.now()
  assert.deepEqual(await readModelPicker(executable), [row])
  assert.ok(performance.now() - start < 1200, 'picker waited for unrelated pipe owners')
})

test('picker cancellation closes pipes held beyond the process group', async t => {
  const { executable, marker } = await fixture(t, pick('inheritPipes()'))
  const controller = new AbortController()
  const pending = assert.rejects(readModelPicker(executable, controller.signal), { name: 'AbortError' })
  await waitForMarker(marker)
  const start = performance.now()
  controller.abort()
  await pending
  assert.ok(performance.now() - start < 1200, 'aborted picker waited for unrelated pipe owners')
})

test('raw catalog drains a successful leader without waiting for unrelated pipe owners', async t => {
  const { executable } = await fixture(t, 'inheritPipes()\nemit(' + JSON.stringify({ models:[entry] }) + ')')
  const start = performance.now()
  assert.deepEqual(await loadRawCatalog(executable), [entry])
  assert.ok(performance.now() - start < 1200, 'raw catalog waited for unrelated pipe owners')
})

test('raw catalog cancellation promptly rejects while an isolated descendant holds pipes', async t => {
  const { executable, marker } = await fixture(t, 'inheritPipes()\nsetTimeout(() => {}, 5000)')
  const controller = new AbortController()
  const pending = assert.rejects(loadRawCatalog(executable, controller.signal), { name: 'AbortError' })
  await waitForMarker(marker)
  const start = performance.now()
  controller.abort()
  await pending
  assert.ok(performance.now() - start < 1200, 'aborted raw catalog waited for unrelated pipe owners')
})

for (const [name, read, handler] of [
  ['picker', readModelPicker, pick("require('node:fs').closeSync(1); setTimeout(() => {}, 3000)")],
  ['raw catalog', loadRawCatalog, "require('node:fs').closeSync(1); setTimeout(() => {}, 3000)"],
]) {
  test(name + ' reports a broken stdout even when the wrapper remains alive', async t => {
    const { executable } = await fixture(t, handler)
    await assert.rejects(read(executable, AbortSignal.timeout(1200)), { code: 'INVALID_CATALOG' })
  })
}

test('malformed picker frames are typed catalog errors without echoing raw output', async t => {
  const { executable } = await fixture(t, pick('console.log("invalid JSON REDACT-ME")'))
  await assert.rejects(readModelPicker(executable), error =>
    error.code === 'INVALID_CATALOG' && !error.message.includes('REDACT-ME'))
})

test('invalid picker rows are not cached across otherwise successful model list replies', async t => {
  const { executable } = await fixture(t, pick([
    "const fs = require('node:fs'), once = require('node:path').join(__dirname, 'once')",
    'const model = ' + JSON.stringify(row),
    "if (!fs.existsSync(once)) { fs.writeFileSync(once, ''); model.supportedReasoningEfforts = null }",
    'emit({ id:request.id, result:{ data:[model], nextCursor:null } })',
  ].join('\n')))
  const adapter = registered(executable).get('codex-cli')
  await assert.rejects(adapter.listModels(), { code: 'INVALID_CATALOG' })
  assert.deepEqual((await adapter.listModels()).map(model => model.id), [row.model])
})

test('canceling one model lookup does not cancel the other provider route', async t => {
  const both = { ...row, serviceTiers: [{ id: 'priority' }] }
  const { executable, dir } = await fixture(t, [
    "if (process.argv[2] === 'debug') emit(" + JSON.stringify({ models:[entry] }) + '); else {',
    pick([
      "const fs = require('node:fs'), waiting = require('node:path').join(__dirname, 'waiting')",
      "if (!fs.existsSync(waiting)) { fs.writeFileSync(waiting, ''); return }",
      'emit({ id:request.id, result:{ data:[' + JSON.stringify(both) + '], nextCursor:null } })',
    ].join('\n')),
    '}',
  ].join('\n'))
  const adapters = registered(executable)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const canceled = assert.rejects(adapters.get('codex-cli').resolveModel('codex-cli', row.model, abort.signal),
    { name: 'AbortError' })
  await waitForMarker(join(dir, 'waiting'))
  const provider = 'codex-cli-fast'
  const remaining = adapters.get(provider).resolveModel(provider, row.model, AbortSignal.timeout(2000))
  abort.abort()
  await canceled
  const result = await remaining
  assert.equal(result.id, row.model)
  assert.equal(result.provider, provider)
  // Metadata remains readable for older saved selections, but cannot authorize execution.
  await assert.rejects(adapters.get(provider).prepareCall(provider, row.model), { code: 'INVALID_CONFIG' })
})

test('expired picker refresh errors are diagnostic, redacted and not cached', async t => {
  const { executable, dir } = await fixture(t, pick([
    "const fs = require('node:fs'), state = require('node:path').join(__dirname, 'selection.json')",
    'emit({ id:request.id, ...JSON.parse(fs.readFileSync(state, "utf8")) })',
  ].join('\n')))
  const selection = join(dir, 'selection.json')
  const saved = payload => writeFile(selection, JSON.stringify(payload))
  const returned = model => ({ result: { data: [{ ...row, model }], nextCursor: null } })
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  const adapter = registered(executable).get('codex-cli')
  await saved(returned('before'))
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ['before'])
  await saved({ error: { code: 401, message: 'Untrusted RPC message https://example.invalid/?access_token=fixture-secret' } })
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ['before'])
  time += 30_001
  await assert.rejects(adapter.listModels(), error =>
    error.code === 'INVALID_CATALOG' &&
      error.message.includes('code 401') &&
      !/Untrusted RPC message|access_token|fixture-secret/.test(error.message))
  await saved(returned('after'))
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ['after'])
})

for (const [name, read] of [['picker', readModelPicker], ['raw catalog', loadRawCatalog]]) {
  test(name + ' retains a numeric exit status without surfacing stderr secrets', async t => {
    const { executable } = await fixture(t, [
      'writeFileSync(2, "Untrusted stderr https://example.invalid/?access_token=fixture-secret\\n")',
      'process.exit(17)',
    ].join('\n'))
    await assert.rejects(read(executable), error =>
      error.code === 'INVALID_CATALOG' && error.message.includes('exit 17') &&
        !/Untrusted stderr|access_token|fixture-secret/.test(error.message))
  })
}
