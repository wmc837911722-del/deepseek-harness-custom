import test from 'node:test'
import assert from 'node:assert/strict'
import { Accounts } from '../engines/accounts.mjs'
import { probePrimary } from '../engines/account-primary.mjs'
import { runAccountCommand } from '../engines/account-command.mjs'

const cwd = process.cwd()
// Fake CLIs accept only the status/limit protocol. Any request starting a
// thread, turn, user message, login, or passing a raw token fails the fixture.
const fake = String.raw`
const assert = require('node:assert/strict')
const argv = process.argv.slice(1)
const {AGENT, SCENARIO:s} = process.env
const email = 'private@example.org'
const secret = 'never-forward-this'
const emit = x => console.log(JSON.stringify(x))
console.error(secret)
if (s==='flood') { console.log(secret.repeat(40000)); process.exitCode=0 }
else if (s==='broken') console.log(secret)
else if (s==='stall') setInterval(()=>{}, 10000)
else if (AGENT==='claude' && argv[0]==='auth') {
  assert.deepEqual(argv, ['auth','status','--json'])
  assert.equal(process.env.CLAUDE_CONFIG_DIR, 'isolated')
  assert.equal(process.env.CLAUDE_CODE_SAFE_MODE, '1')
  process.exitCode = s==='out' ? 1 : 0
  console.log(JSON.stringify({
    loggedIn:s!=='out', authMethod:s==='key'?'api_key':'claude.ai',
    email:s==='unsafe' ? secret : email, subscriptionType:s==='unsafe' ? secret : 'Max', orgName:secret,
  }, null, 2))
} else {
  const codex = AGENT==='codex'
  if(codex) {
    assert.equal(process.env.CODEX_HOME, 'isolated')
    assert.deepEqual(argv, ['--no-daemon','app-server','--stdio'])
  } else {
    assert(argv.includes('--safe-mode'))
    assert(argv.includes('--strict-mcp-config'))
    assert(argv.includes('--no-session-persistence'))
  }
  let step=0
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const m = JSON.parse(line)
    if(codex) {
      assert.equal(m.method, ['initialize','initialized','account/read','account/rateLimits/read'][step++])
      const ok = result => emit({id:m.id,result})
      if(m.method==='initialize') return ok({})
      if(m.method==='initialized') return
      if(m.method==='account/read') {
        assert.deepEqual(m.params,{refreshToken:false})
        if(s==='slow') return setTimeout(()=>ok({account:{type:'chatgpt',email,planType:'pro',secret}}),2300)
        if(s==='unknown') return ok({})
        if(s==='key') return ok({account:{type:'apiKey', key:secret}})
        if(s==='out'||s==='custom') return ok({account:null,requiresOpenaiAuth:s==='out'})
        return ok({account:{type:'chatgpt',email,planType:'pro',secret}})
      }
      assert.equal(m.params,undefined)
      if(s==='denied') return emit({id:m.id,error:{message:secret}})
      const primary={usedPercent:0,windowDurationMins:300,resetsAt:1800000000}
      const secondary={usedPercent:99.1,windowDurationMins:10080}
      if(s==='legacy') return ok({rateLimits:{primary}})
      if(s==='invalid') return ok({rateLimits:{primary:{...primary,usedPercent:null},secondary:{...secondary,usedPercent:101}}})
      return ok({rateLimitsByLimitId:{codex:{primary,secondary}},secret})
    }
    assert.equal(m.type,'control_request')
    assert.equal(m.request.subtype,['initialize','get_usage'][step++])
    const ok = response => emit({type:'control_response',response:{subtype:'success',request_id:m.request_id,response}})
    if(step===1) return ok({account:{email:s==='changed'?'changed@example.org':email}})
    if(s==='denied') return emit({type:'control_response',response:{subtype:'error',request_id:m.request_id,error:secret}})
    ok({rate_limits:{five_hour:{utilization:58,resets_at:'2027-01-01T00:00:00Z'},seven_day:{utilization:100}},
      behaviors:secret,session:secret})
  })
}`

const cli = (id, scenario) => ({ id, command:process.execPath, args:['-e',fake,'--'],
  env:{ AGENT:id, SCENARIO:scenario, [id==='claude'?'CLAUDE_CONFIG_DIR':'CODEX_HOME']:'isolated' } })
const probe = (id, scenario='ok', usage=true, signal) => probePrimary(cli(id, scenario), { cwd, signal, usage })

test('slow local Codex account reads remain connected without a second request or login', async () => {
  const result = await probe('codex','slow',false)
  assert.deepEqual(result, { state:'connected', identity:'p***@example.org', plan:'pro' })
})

test('queued checks skip optional usage when little time remains for draining', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const accounts = new Accounts(cwd)
  const wait = Promise.withResolvers()
  const prior = accounts.serialize('codex/system', () => wait.promise)
  const pending = accounts.probe({...cli('codex','ok'),chat:true},'system',{usage:true})
  now = 10200
  wait.resolve()
  await prior
  const {state,usage} = await pending
  assert.equal(state,'connected')
  assert.equal(usage,undefined)
})

test('Codex reads account and quotas without starting a thread, preserving zero and fractional usage', async () => {
  const result = await probe('codex')
  assert.deepEqual(result, { state:'connected', identity:'p***@example.org', plan:'pro', usage:[
    {minutes:300, percent:0, resetsAt:1800000000000}, {minutes:10080, percent:99.1},
  ] })
  assert.deepEqual((await probe('codex','legacy')).usage,[result.usage[0]])
  assert.equal((await probe('codex','invalid')).usage,undefined)
  assert.equal((await probe('codex','custom')).state,'configured')
  assert.equal((await probe('codex','unknown')).state,'unknown')
})

test('Claude reads multiline auth and experimental get_usage, discards unrelated session data', async () => {
  assert.deepEqual(await probe('claude'), { state:'connected', identity:'p***@example.org', plan:'max', usage:[
    {minutes:300, percent:58, resetsAt:Date.UTC(2027,0,1)}, {minutes:10080, percent:100},
  ] })
  assert.equal((await probe('claude','changed')).usage,undefined)
  assert.deepEqual(await probe('claude','unsafe',false), {state:'connected'})
})

for (const id of ['codex','claude']) {
  test(id+' distinguishes configured, signed out, invalid and partial results without forwarding CLI output', async () => {
    assert.deepEqual(await probe(id,'out'),{state:'signedOut'})
    assert.equal((await probe(id,'key')).state,'configured')
    const login = await probe(id,'ok',false)
    assert.equal(login.state,'connected')
    assert.equal(login.usage,undefined)
    const partial = await probe(id,'denied')
    assert.deepEqual({...partial, detail:undefined},{...login, detail:undefined})
    const bad = await probe(id,'broken')
    assert.equal(bad.state,'error')
    assert.doesNotMatch(JSON.stringify([partial,bad]),/never-forward|private@example/)
    const cancelled = await probe(id,'stall',true,AbortSignal.timeout(100))
    assert.equal(cancelled.state,'error')
  })
}

test('status runner bounds combined output and time, rejects missing commands and pre-abort', async () => {
  const run = (entry, extra) => runAccountCommand(entry,[],{cwd,...extra})
  await assert.rejects(run(cli('claude','flood')), /账户检测中断/)
  await assert.rejects(run(cli('claude','stall'),{timeout:80}), /账户检测中断/)
  await assert.rejects(run({...cli('claude','ok'),command:'untrusted'}), /无法启动/)
  await assert.rejects(run(cli('claude','stall'),{signal:AbortSignal.abort()}), /无法启动/)
})
