// Exercise the published host in a staged profile with its offline dependencies.
// No real channels, account details or transports are started.
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = resolve(process.argv[2], 'lib')
const url = name => pathToFileURL(join(dir, name)).href
const loaded = new Set()
const hooks = registerHooks({
  load(file, context, next) {
    loaded.add(file)
    return next(file, context)
  }
})
let api
try {
  const { createImHostPlugin } = await import(url('index.js'))
  await createImHostPlugin().apply({
    inject() {},
    provide(name, service) { if (name === 'dshIm') api = service },
  })
} finally {
  hooks.deregister()
}
assert.ok(api)
const chunks = readdirSync(dir).filter(name => /^im-.+\.js$/.test(name))
const pending = new Set(['WhatsappRuntime', 'createWhatsappWebSession', 'WSClient', 'registerApp'])
for (const file of chunks) {
  const module = await import(url(file))
  for (const field of pending) {
    if (!(field in module)) continue
    assert.equal(typeof module[field], 'function')
    assert.ok(!loaded.has(url(file)), field + ' loaded before use')
    pending.delete(field)
  }
}
assert.deepEqual([...pending], [])
const loadMail = createRequire(url('index.js'))
for (const [id, entry] of [['imapflow', 'ImapFlow'], ['mailparser', 'simpleParser'], ['nodemailer', 'createTransport']]) {
  assert.ok(!loaded.has(pathToFileURL(loadMail.resolve(id)).href), id + ' loaded before use')
  assert.equal(typeof loadMail(id)[entry], 'function')
}
console.log('IM registration, deferred channel SDKs, mail and', chunks.length, 'local chunks passed')
