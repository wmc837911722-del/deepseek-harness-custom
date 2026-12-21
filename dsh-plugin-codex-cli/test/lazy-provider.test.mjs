import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

test('registration stays offline and expired picker and raw catalogs are discarded while idle', async t => {
  const imports = new Set()
  const hooks = registerHooks({
    load(url, context, next) {
      const file = url.split('/').at(-1)
      imports.add(file)
      // Deterministic catalog responses on either OS, without launching a CLI.
      if (file === 'picker.mjs') return {
        format: 'module', shortCircuit: true, source: `
          export let reads = 0
          export function readModelPicker() {
            reads++
            return [{ model: 'fixture', supportedReasoningEfforts: [] }]
          }`,
      }
      if (file === 'transport.mjs') return {
        format: 'module', shortCircuit: true, source: `
          export let reads = 0
          export async function loadRawCatalog() {
            reads++
            return [{ slug: 'fixture' }]
          }`,
      }
      return next(url, context)
    },
  })
  t.after(() => hooks.deregister())
  const { apply } = await import('../index.mjs')
  const { policy } = await import('../core.mjs')
  const adapters = new Map()
  const disposers = []
  apply({
    llm: { registerAdapter([route], adapter) { adapters.set(route, adapter) } },
    effect(start) { disposers.push(start()) },
  })
  assert.equal(adapters.size, 2)
  const route = 'codex-cli'
  const adapter = adapters.get(route)
  assert.equal(adapter.providerInfo().id, route)
  await assert.rejects(adapter.resolveModel(route, 'fixture', AbortSignal.abort()), { name: 'AbortError' })
  for (const file of ['picker.mjs', 'transport.mjs', 'app-server.mjs', 'windows.mjs']) {
    assert.equal(imports.has(file), false, file)
  }

  const now = Date.now()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  const scope = new AsyncLocalStorage()
  const contexts = []
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === policy.catalogMs) contexts.push(scope.getStore())
    return schedule(fn, ms, ...args)
  })
  const resolve = () => adapter.resolveModel(route, 'fixture')
  assert.equal((await scope.run('caller', resolve)).id, 'fixture')
  assert.deepEqual(contexts, [undefined, undefined])
  assert.equal(imports.has('app-server.mjs'), false)
  const picker = await import('../picker.mjs')
  const raw = await import('../transport.mjs')
  t.mock.timers.tick(policy.catalogMs - 1)
  await resolve()
  assert.deepEqual([picker.reads, raw.reads], [1, 1])
  t.mock.timers.tick(1)
  // A clock correction cannot resurrect expired rows, even without an
  // intervening model request to invalidate them.
  t.mock.timers.setTime(now)
  await resolve()
  assert.deepEqual([picker.reads, raw.reads], [2, 2])
  for (const dispose of disposers) await dispose()
})
