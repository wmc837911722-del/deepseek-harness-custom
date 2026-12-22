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
const local = createRequire(url('index.js'))
for (const [id, entry] of [['@wecom/aibot-node-sdk','WSClient'],
                           ['qrcode','toDataURL'], ['undici','EnvHttpProxyAgent']]) {
  assert.ok(!loaded.has(pathToFileURL(local.resolve(id)).href), id + ' eagerly loaded')
  assert.equal(typeof local(id)[entry], 'function')
}
const { default: qr } = await import(url('../src/channels/shared/qrcode.mjs'))
assert.match(await qr.toDataURL('offline'), /^data:image\/png/)
const png = await qr.toBuffer('offline', { type:'png' })
assert.equal(png.subarray(0,8).toString('hex'), '89504e470d0a1a0a')
const { createTelegramHttpTransport } = await import(url('../src/channels/telegram/telegram-http.mjs'))
const transport = createTelegramHttpTransport()
assert.equal(typeof transport.FormDataImpl, 'function')
await transport.destroy()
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
