import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'catalog-check'
export const inject = ['agents', 'tools', 'skills', 'workingDirectory', 'llm']

function catalogs(messages) {
  return messages.flatMap(message => (message.content ?? []).flatMap(block =>
    block.type === 'text' && block.text.includes('<available_skills>')
      ? [[...block.text.matchAll(/^- `([^`]+)`/gm)].map(match => match[1]).sort()] : []))
}

export async function apply(ctx) {
  const root = dirname(process.env.DSH_HOME)
  const load = file => JSON.parse(readFileSync(join(root,file),'utf8'))
  const { roles, discussionOwner, desktop } = load('fixture.json')
  const { apply: mountBots } = await import(pathToFileURL(process.env.TEST_BOTS_ENTRY))
  const { apply: mountCodex } = await import(pathToFileURL(process.env.TEST_CODEX_ENTRY))
  const api = mountBots(ctx, {enabled:true, workdir:join(root,'work')}, {prices:false})
  const model = {id:'fixture', provider:'catalog-check', name:'Fixture', inputModalities:['text']}
  const fixtureModel = { provider: model.provider, model: model.id }
  const native = new Map()
  const coordination = new Set()
  const routes = new Map()
  mountCodex({
    get: name => ctx.get(name),
    on: ctx.on.bind(ctx),
    llm: { registerAdapter(names, adapter) { for (const route of names) routes.set(route,adapter) } },
  }, { executable:join(root,'stub-cli.cjs') })

  function register(name) {
    ctx.skills.register({name, description:'Fixture '+name, content:'Fixture skill body '+name, source:'catalog-check',
      invocation:{modelInvocable:true,userInvocable:true}})
  }
  const decoy = 'catalog-fixture-unassigned'
  const enabled = 'catalog-fixture-assigned'
  const globalNames = new Set(roles.flatMap(b => b.skills.filter(s => s.source === 'dsh').map(s => s.name)))
  globalNames.add(decoy).add(enabled)
  for (const name of globalNames) register(name)
  const expectedFor = bot => bot.skills.filter(s => s.enabled !== false).map(s =>
    s.source === 'dsh' ? s.name : (bot.handle+'-'+s.name).slice(0,64).replace(/-+$/, '')).sort()
  const ready = routes.get('codex-cli').prepareCall('codex-cli', model.id)
  let started = false
  async function* stream(options) {
    const label = options.messages.flatMap(m => m.content).findLast(b => b.text?.startsWith('probe:'))?.text.slice(6)
    if (label) {
      const prompt = [options.system, ...options.messages.filter(m => m.role === 'system').flatMap(m => m.content.map(b => b.text))].join('\n')
      if (prompt.includes('ready, independent assignments in the same model response')) coordination.add(label)
      native.set(label, catalogs(options.messages))
      yield* (await ready).stream(options)
      return
    }
    if (!started) {
      started = true
      try { await check() } catch(error) {
        writeFileSync(join(root,'error.txt'),String(error.stack ?? error))
        throw error
      }
    }
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text:'Verified'}
    yield {type:'block-end',index:0,block:{type:'text',text:'Verified'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }
  ctx.llm.registerAdapter(['catalog-check'], {
    providerInfo:()=>({id:model.provider,name:model.name}), listModels:async()=>[model], resolveModel:async()=>model,
    providerRetryPolicy:()=>undefined, imageRequestPricing:()=>undefined, imageRequestTarget:()=>undefined,
    prepareCall:async()=>({model,stream}), stream,
  })

  async function check() {
    const counts = []
    const presetFor = new Map()
    async function turn(sid, label, expected, extra='') {
      const agent = ctx.agents.get(sid) ?? (await ctx.agents.create({
        sessionId:sid, agentOptions:{provider:model.provider,model:model.id}, meta:{cwd:join(root,'work')},
      })).agent
      if (desktop && !presetFor.has(sid)) {
        const rotating = ['standard','ptc','cordis']
        const preset = label === 'minimal' ? 'minimal' : /^(?:home|ticket)-/.test(label) ? rotating[counts.length % 3] : 'standard'
        const registry = ctx.get('agentPresets')
        await registry.select(agent,preset)
        assert.equal(registry.composedPreset(agent.ctx),preset)
        presetFor.set(sid,preset)
      }
      const content = [{type:'text',text:'probe:'+label}]
      if (extra) content.push({type:'text',text:extra})
      agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content})
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      const end = events.findLast(e => e.type === 'turn/end')?.data?.reason
      assert.equal(end?.kind,'completed',label+' '+JSON.stringify(end))
      const sent = catalogs(load('wire-'+label+'.json'))
      const instructions = readFileSync(join(root, 'instructions-'+label+'.txt'), 'utf8')
      if (expected) assert.deepEqual(sent.at(-1) ?? [],expected,label)
      counts.push(label)
      return {events,sent,received:native.get(label),instructions}
    }
    const all = await turn('fixture-ordinary','ordinary')
    const [global] = all.sent
    assert.equal(all.sent.length,1)
    for (const name of globalNames) assert.ok(global.includes(name),'Missing ordinary skill '+name)
    for (const [i,role] of roles.entries()) {
      const skills = expectedFor(role)
      await turn(role.sessionId, 'home-'+i,skills)
      await turn('ticket-fixture'+i, 'ticket-'+i,skills)
    }
    if (desktop) {
      const minimal = await turn('fixture-minimal','minimal',[])
      assert.deepEqual(minimal.sent,[])
    }
    await turn('fixture-discussion', 'discussion',expectedFor(roles.find(b => b.id === discussionOwner)))
    const configured = [{source:'dsh',name:enabled,enabled:true,description:'Fixture',content:'Fixture'}]
    const fresh = api.store.save({name:'Fixture Worker',handle:'fixture-worker',role:'worker',sessionId:'fixture-fresh',skills:[],model:fixtureModel})
    const explicit = await turn(fresh.sessionId, 'explicit', [], '/'+decoy)
    assert.ok(explicit.events.some(e => e.type === 'user/message' && e.data?.source?.kind === 'skill-invocation' && e.data.source.name === decoy))
    assert.ok(explicit.instructions.includes('Fixture skill body '+decoy), 'explicit skill reached Codex instructions')
    api.store.save({...api.store.get(fresh.id),skills:configured})
    await turn(fresh.sessionId, 'enabled', [enabled])
    api.store.save({...api.store.get(fresh.id),skills:[]})
    const cleared = await turn(fresh.sessionId,'disabled',[])
    assert.deepEqual(cleared.received, [[enabled],[]])
    assert.deepEqual(cleared.sent, [[]])
    await turn('fixture-migrated', 'old-global', global)
    api.store.save({name:'Migrated Worker',handle:'fixture-migrated',role:'worker',sessionId:'fixture-migrated',skills:configured,model:fixtureModel})
    const migrated = await turn('fixture-migrated','migrated',[enabled])
    assert.deepEqual(migrated.received, [global,[enabled]])
    assert.deepEqual(migrated.sent, [[enabled]])
    await turn('fixture-migrated','migrated-again',[enabled])
    const updated = 'catalog-fixture-another'
    register(updated)
    const ordinary = await turn('fixture-ordinary','ordinary-updated',[...global,updated].sort())
    assert.deepEqual(ordinary.sent, [global,[...global,updated].sort()])
    assert.deepEqual(ordinary.received,ordinary.sent)
    for (const i of roles.keys()) {
      assert.ok(coordination.has('home-'+i), 'missing home coordination '+i)
      assert.ok(coordination.has('ticket-'+i), 'missing ticket coordination '+i)
    }
    assert.ok(!coordination.has('ordinary'))
    if (desktop) {
      api.store.save({ id: fresh.id, team: 'fixture-staff', lead: true })
      api.store.save({ id: fresh.id, model: fixtureModel })
      const caller = ctx.agents.get(fresh.sessionId)
      const created = await ctx.tools.get('bot_create', caller).execute({
        name:'New fixture specialist',handle:'fixture-specialist',persona:'Fixture',bio:'Fixture',
        skills:[{name:'short-skill',description:'Fixture first-task guidance',content:'New worker trusted short body'}],
      }, {agent:caller})
      const panel = await api.routes.save.post({bot:{
        name:'New fixture custom bot',handle:'fixture-contact',persona:'Fixture',
        skills:[{name:'long-skill',description:'Fixture manual loading',content:'New worker trusted long body\n'+'C'.repeat(15000)}],
      }})
      const team = await api.routes['teams/hire'].post({id:'research',lang:'en'})
      const lead = team.bots.find(b => b.lead)
      for (const [label,bot] of [['new-tool',created.bot],['new-panel',panel.bot],['new-team-lead',lead]]) {
        assert.ok(bot?.id, label+' creation')
        const sessionId = 'fixture-'+label
        // The headless preset has no desktop session controller. Bind the home
        // session as the desktop opener does, then run its real agent hooks.
        api.store.save({id:bot.id,sessionId,model:fixtureModel})
        const result = await turn(sessionId,label,undefined,label==='new-tool'?'请用 short-skill':'')
        assert.ok(coordination.has(label),label+' first model prompt')
        if (label==='new-team-lead') continue
        const heading = label==='new-tool'?'short':'long'
        const marker = 'New worker trusted '+heading+' body'
        const name = bot.handle+'-'+heading+'-skill'
        assert.ok(result.instructions.includes('"skill":'+JSON.stringify(name)), label+' loaded skill instructions')
        assert.ok(result.instructions.includes(marker), label+' skill content')
        assert.ok(result.events.some(e => e.type==='request/header' && e.data.header.tools.some(t => t.name==='skill')), label+' autonomous tools')
        if (label==='new-panel') {
          assert.ok(result.instructions.includes('C'.repeat(15000)), 'fallback skill retains full body')
          assert.ok(result.events.some(e=>e.type==='tool/result' && !e.data.message.isError && e.data.message.content.some(b=>b.text?.includes(marker))), 'manual loader executed')
        }
        assert.ok(!(await turn(sessionId,label+'-next')).instructions.includes(marker), label+' old skill must not bind the next task')
      }
    }
    writeFileSync(join(root,'passed.txt'),(desktop ? 'Standard/PTC/Cordis/Minimal' : 'Root')+', '+roles.length+' Bots, '+counts.length+' headless turns passed. Verified Harness events and final Codex CLI stdin.')
  }
}
