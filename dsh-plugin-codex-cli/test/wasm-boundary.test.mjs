import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

test('UTF-8, nested serialization, failures and burst recycling preserve the public result', async t => {
  const modules = t.mock.method(WebAssembly, 'Module')
  const instances = t.mock.method(WebAssembly, 'Instance')
  const { rustCall } = await import('../rust-core.mjs?burst')
  const extension = () => rustCall('codex.model', { op: 'imageExt', mime: 'image/png' }).value
  const project = text => rustCall('codex.project', {
    system: '', messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    descriptors: [], handles: [], modalities: [],
  }).value.input.conversation[0].content[0].text
  const small = '中文📎\n附件\u0000e\u0301'
  assert.equal(project({ toJSON: () => small + extension() }), small + extension())
  assert.throws(() => rustCall('invalid'), /Missing operation domain/)
  assert.throws(() => project({ toJSON() { throw new Error('serialize') } }), /serialize/)
  assert.equal(project(small), small)
  const large = '图🚀'.repeat(620000)
  assert.ok(project(large) === large)
  assert.equal(project(small), small)
  assert.equal(instances.mock.callCount(), 1)
  await delay(1250)
  assert.equal(instances.mock.callCount(), 1)
  assert.equal(project(small), small)
  assert.equal(instances.mock.callCount(), 2)
  assert.equal(modules.mock.callCount(), 1)
})
