import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.mjs'
import { Workbench } from '../host.mjs'

test('an account scan leaves saved transcripts untouched, even on a failed first restore', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-lazy-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const index = join(dir, 'index.json')
  writeFileSync(index, '{')
  const host = new Workbench({dir, discoverAgents: () => []})
  t.after(() => host.dispose())
  await host.call('accountList')
  await assert.rejects(host.call('sync'), /无法读取工作台数据/)
  writeFileSync(index, JSON.stringify({version:1,projects:[],sessions:[]}))
  const snapshot = await host.call('sync')
  assert.deepEqual(snapshot.tabs, [])
  assert.equal((await host.call('sync')).instance, snapshot.instance)
})

test('no storage at registration, rejection or malformed input, one shared first load', async t => {
  const prev = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'wb-lazy-'))
  process.env.DSH_HOME = dir
  let stop, handler
  try {
    apply({
      effect(effect) { stop = effect() },
      webServer: { port:3333, protocol:'http:', register(route) {handler = route.handler;return () => {}} },
    })
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
  t.after(async () => {await stop();rmSync(dir,{recursive:true,force:true})})
  async function request(kind, body) {
    const req = Readable.from([Buffer.from(body)])
    const host = '127.0.0.1:3333'
    Object.assign(req,{headers:{host,origin:'http://'+host,'content-type':'application/json','x-dsh-workbench':'1'},
      socket:{remoteAddress:'127.0.0.1'},method:'POST'})
    let status, result
    await handler(req, {writeHead(code) {status=code}, end(s) {result=JSON.parse(s)}}, {principal:{kind}})
    return {status,result}
  }
  const path = join(dir,'agent-workbench')
  const sync = '{"method":"sync"}'
  assert.equal(existsSync(path),false)
  assert.equal((await request('device',sync)).status,403)
  assert.equal((await request('owner','{')).status,400)
  assert.equal(existsSync(path),false)
  const replies = await Promise.all([request('owner',sync),request('owner',sync)])
  for (const {status,result} of replies) assert.equal(status,200,result.error)
  assert.equal(replies[0].result.value.instance,replies[1].result.value.instance)
  assert.ok(existsSync(path))
})

test('delayed restore rechecks data permissions before reading and retries on failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-acl-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const stub = 'data:text/javascript,' + encodeURIComponent(`
    export let allowed = true
    export const checks = []
    export function permit(value) { allowed = value }
    export function requirePrivateDirectory(path, data) {
      checks.push([path, data])
      if (!allowed) throw new Error('denied')
    }`)
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id === './windows/setup/home.mjs' && context.parentURL?.endsWith('host.mjs?acl'))
        return {url:stub, shortCircuit:true}
      return next(id, context)
    },
  })
  let Board
  try { Board = (await import('../host.mjs?acl')).Workbench }
  finally { hooks.deregister() }
  const {permit, checks} = await import(stub)
  const host = new Board({dir, discoverAgents:() => []})
  t.after(() => host.dispose())
  await host.call('accountList')
  checks.length = 0
  permit(false)
  writeFileSync(join(dir,'index.json'), '{')
  await assert.rejects(host.call('sync'), /denied/)
  assert.equal(host.projects, undefined)
  permit(true)
  writeFileSync(join(dir,'index.json'), JSON.stringify({version:1,projects:[],sessions:[]}))
  assert.deepEqual((await host.call('sync')).tabs, [])
  await host.call('sync')
  assert.deepEqual(checks, [[dir,true],[dir,true]])
})
