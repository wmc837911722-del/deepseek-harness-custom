import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'model-inheritance-check'
export const inject = ['agents', 'tools', 'llm', 'sessions']
const standard = { provider: 'codex-cli', model: 'gpt-6.2-astra', reasoningEffort: 'low' }
const fast = { provider: 'codex-cli-fast', model: 'gpt-6.2-sol', reasoningEffort: 'high' }
const standardSol = { provider: 'codex-cli', model: 'gpt-6.2-sol', reasoningEffort: 'high' }
const self = fileURLToPath(import.meta.url)

function launch(packageDir) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-model-check-'))
  try {
    const home = join(work, 'home'),
      profile = join(home, 'profiles/headless'),
      modules = join(profile, 'node_modules')
    const plugin = join(modules, name),
      cache = join(home, 'cache/bots'),
      cwd = join(work, 'workspace')
    for (const dir of [plugin, join(modules, '@kadaliao'), cache, cwd]) mkdirSync(dir, { recursive: true })
    const write = (file, value) => writeFileSync(file, JSON.stringify(value))
    copyFileSync(self, join(plugin, 'index.mjs'))
    symlinkSync(packageDir, join(modules, '@kadaliao/dsh-bots'))
    write(join(plugin, 'package.json'), {
      name,
      type: 'module',
      main: 'index.mjs',
      exports: {
        '.': './index.mjs',
        './package.json': './package.json',
        './cordis.patch.yml': './cordis.patch.yml'
      },
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    })
    writeFileSync(
      join(plugin, 'cordis.patch.yml'),
      '- insert:\n    - id: test-model-inheritance\n      name: ' + name + '\n'
    )
    write(join(profile, 'package.json'), {
      name: 'dsh-profile-headless',
      private: true,
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-web-app',
            '@deepseek-ai/dsh-headless',
            '@kadaliao/dsh-bots',
            name
          ]
        }
      }
    })
    for (const f of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, f), '[]\n')
    writeFileSync(
      join(work, 'settings.yml'),
      '- id: agent-default-model\n  config:\n    provider: codex-cli\n    model: gpt-6.2-astra\n' +
        [
          'bots',
          'web-startup',
          'webserver',
          'web-runtime',
          'connection',
          'agent-instructions',
          'skill-filesystem'
        ]
          .map((id) => '- id: ' + id + '\n  disabled: true\n')
          .join('')
    )
    writeFileSync(join(cache, 'seeded'), '')
    const primary = {
      id: 'fixture-dispatcher',
      name: 'Router',
      handle: 'fixture-dispatcher',
      role: 'primary',
      sessionId: 'fixture-router',
      model: fast,
      skills: [],
      apps: []
    }
    write(join(cache, 'bots.json'), {
      version: 1,
      bots: [
        primary,
        { ...primary, id: 'reset-offline', name: 'Reset offline', handle: 'reset-offline',
          role: 'bot', sessionId: 'fixture-reset', model: fast },
        {
          ...primary,
          id: 'unconfigured',
          handle: 'unconfigured',
          name: 'Unconfigured',
          role: 'worker',
          sessionId: 'fixture-unconfigured',
          model: null
        }
      ]
    })
    const ticket = {
      id: 'fixture',
      botId: 'fixture-dispatcher',
      sessionId: 'ticket-fixture',
      title: 'Fixture',
      text: 'Fixture',
      status: 'done',
      threads: [],
      requester: { kind: 'session', sessionId: 'fixture-router' },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      ended: { at: 1700000000001, by: 'worker', outcome: 'done' }
    }
    write(join(cache, 'tickets.json'), {
      version: 1,
      tickets: [ticket, { ...ticket, id: 'legacy', sessionId: 'fixture-legacy-ticket' }]
    })
    const discussion = {
      key: 'panel:fixture',
      botId: 'fixture-dispatcher',
      sessionId: 'fixture-discussion',
      rootId: 'fixture-root',
      lastAt: 1700000000000
    }
    write(join(cache, 'discussions.json'), { items: { [discussion.key]: discussion } })
    const cli =
      process.env.DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    for (const phase of ['seed', 'reset', 'check']) {
      const run = spawnSync(
        cli,
        [
          'headless',
          '--patch',
          join(work, 'settings.yml'),
          '--json',
          '--permission-mode',
          'workspace-write',
          '--approval-policy',
          'never',
          'Run local fixture'
        ],
        {
          cwd,
          env: {
            ...process.env,
            DSH_HOME: home,
            DSH_INHERITANCE_PACKAGE: packageDir,
            DSH_INHERITANCE_PHASE: phase,
            DSH_INHERITANCE_CATALOG: process.argv.includes('--live-catalog')
              ? join(homedir(), '.dsh/profiles/desktop/node_modules/dsh-plugin-codex-cli/index.mjs')
              : ''
          },
          timeout: 45000,
          encoding: 'utf8',
          maxBuffer: 4e6
        }
      )
      if (existsSync(join(work, 'error'))) throw Error(readFileSync(join(work, 'error'), 'utf8'))
      assert.equal(
        run.status,
        0,
        String(run.error || '') + ' ' + run.stderr.slice(-1500) + ' ' + run.stdout.slice(-500)
      )
      assert.ok(existsSync(join(work, phase + '-ok')), phase + ' did not run')
    }
    console.log(
      'PASS model inheritance, restored and external prompts, request header and provider, profile and Bot tool reconfiguration, deduplication, and topic rotation'
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function apply(ctx) {
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  const home = process.env.DSH_HOME,
    work = dirname(home),
    cwd = join(work, 'workspace'),
    phase = process.env.DSH_INHERITANCE_PHASE
  let bots,
    checking = false
  const observed = new Map()
  const scheduledModelCalls = new Map()
  const forSession = id => observed.get(id) ?? []
  const businessCalls = id => forSession(id).filter(call => call.purpose === 'chat').length
  const productionAdapters = new Map()
  if (process.env.DSH_INHERITANCE_CATALOG) {
    const { apply: registerCodex } = await import(pathToFileURL(process.env.DSH_INHERITANCE_CATALOG))
    registerCodex({
      llm: {
        registerAdapter: (routes, adapter) =>
          routes.forEach((route) => productionAdapters.set(route, adapter))
      }
    })
  }
  for (const preset of [standard, fast]) {
    const model = {
      id: preset.model,
      name: preset.model,
      provider: preset.provider,
      inputModalities: ['text'],
      context: { contextWindow: 256000 },
      reasoning: { efforts: ['low', 'high'].map((id) => ({ id, name: id })), defaultEffort: 'low' }
    }
    async function* stream(o) {
      const calls = forSession(o.sessionId)
      const purpose = o.purpose ?? 'chat' // Native agent steps omit purpose. Auxiliary calls supply it.
      calls.push({ purpose, operation: o.operation ?? null, selection: {
        provider: preset.provider, model: o.model, reasoningEffort: o.reasoningEffort
      } })
      observed.set(o.sessionId, calls)
      if (!checking && purpose === 'chat') {
        checking = true
        try {
          await verify()
          writeFileSync(join(work, phase + '-ok'), 'ok')
        } catch (e) {
          writeFileSync(join(work, 'error'), e.stack || String(e))
          throw e
        }
      }
      const call = purpose === 'chat' ? scheduledModelCalls.get(o.sessionId) : undefined
      if (call) {
        scheduledModelCalls.delete(o.sessionId)
        yield { type: 'block-start', index: 0, blockType: call.type }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'OK' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const production = productionAdapters.get(preset.provider)
    if (production) {
      ctx.llm.registerAdapter([model.provider], {
        ...production,
        stream,
        async prepareCall(...args) {
          // Exercise the installed catalog, adapter resolution and SDK compaction. All generations
          // stay inside the fixture, including any summarization of an existing conversation.
          const prepared = await production.prepareCall(...args)
          assert.ok(
            prepared.model.context?.contextWindow > 0,
            prepared.model.id + ' missing context capacity'
          )
          return { ...prepared, stream }
        }
      })
    } else {
      const resolveModel = async (_provider, id) => ({ ...model, id: id || model.id })
      ctx.llm.registerAdapter([model.provider], {
        providerInfo: () => ({ id: model.provider, name: model.name }),
        listModels: async () => model.provider === standard.provider ? [model, { ...model, id: standardSol.model }] : [model],
        resolveModel,
        providerRetryPolicy: () => undefined,
        imageRequestPricing: () => undefined,
        imageRequestTarget: () => undefined,
        prepareCall: async (provider, id) => ({ model: await resolveModel(provider, id), stream }),
        stream
      })
    }
  }
  const { apply: mount } = await import(pathToFileURL(join(process.env.DSH_INHERITANCE_PACKAGE, 'index.js')))
  if (phase !== 'seed') bots = mount(ctx, { enabled: true, workdir: cwd }, { prices: false })
  async function verify() {
    const controller = ctx.get('sessionController'),
      ids = [
        'fixture-router',
        'ticket-fixture',
        'fixture-legacy-ticket',
        'fixture-discussion',
        'fixture-unconfigured',
        'fixture-ordinary'
      ]
    const load = async (id) => {
      const found = await controller.resolveAgent(id)
      assert.ok(found.agent, found.error?.message || id)
      return found.agent
    }
    const turn = async (agent, expected) => {
      const start = forSession(agent.session.id).length
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'local fixture' }]
      })
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      const end = events.findLast((e) => e.type === 'turn/end')?.data.reason
      assert.equal(end?.kind, 'completed', agent.session.id + ' ' + JSON.stringify(end))
      const config = events.findLast((e) => e.type === 'request/header').data.header.config
      for (const [key, value] of Object.entries(expected))
        assert.equal(config[key], value, agent.session.id + ' request/header.' + key)
      const calls = forSession(agent.session.id).slice(start)
      assert.deepEqual(calls.filter(call => call.purpose === 'chat').map(call => call.selection), [expected],
        agent.session.id + ' business adapter invocation: ' + JSON.stringify(calls))
    }
    if (phase === 'seed') {
      for (const id of [...ids, 'fixture-reset']) {
        await controller.create({ sessionId: id, cwd })
        const agent = await load(id)
        const initial = id === 'fixture-reset' ? fast : standard
        agent.model.select(initial)
        await turn(agent, initial)
        await ctx.sessions.flush(agent.session)
      }
      return
    }
    if (phase === 'reset') {
      assert.ok(!ctx.agents.get('fixture-reset'))
      const saved = await bots.routes.save.post({ bot: { id: 'reset-offline', model: null } })
      assert.equal(saved.pending, true)
      assert.equal(saved.bot.model, null)
      return
    }
    const restored = await load('fixture-reset')
    await turn(restored, standard)
    assert.deepEqual(bots.store.pendingModelResets('reset-offline'), [])
    restored.model.select(fast)
    await turn(restored, fast) // The reset was consumed once.
    for (const id of ids) {
      const agent = await load(id)
      const assigned = [
        'fixture-router',
        'ticket-fixture',
        'fixture-legacy-ticket',
        'fixture-discussion'
      ].includes(id)
      if (assigned) agent.model.select(standard) // A later desktop selection or restored default.
      await turn(agent, assigned ? fast : standard)
      const count = () => agent.session.snapshotEvents().filter((e) => e.type === 'model/selection').length
      const events = count()
      await turn(agent, assigned ? fast : standard)
      assert.equal(count(), events, id + ' duplicated selections')
    }
    // A brand-new, untitled Bot session can generate an auxiliary title for its first reply.
    // Its low-cost request shares the session ID and can finish after the normal high-effort turn.
    const freshId = 'fixture-unseeded-worker'
    bots.store.save({name: 'Fresh worker', handle: 'fresh-worker', sessionId: freshId, model: fast})
    await controller.create({sessionId: freshId, cwd})
    await turn(await load(freshId), fast)
    // Use real creation routes without supplying a model. Check the new Bot's
    // first business request and the first request after its home rotates.
    const createPanel = async (name, handle) => {
      const saved = await bots.routes.save.post({ bot: { name, handle } })
      assert.ok(saved.ok, String(saved.reason ?? name))
      return saved.bot
    }
    const ordinary = await createPanel('Fixture Employee', 'fixture-employee')
    const architect = await createPanel('Software Architect', 'fixture-new-architect')
    const team = await bots.routes['teams/hire'].post({ id: 'research', lang: 'en' })
    assert.ok(team.ok)
    const lead = team.bots.find(bot => bot.lead)
    for (const bot of [ordinary, architect, lead]) {
      const expected = standard
      assert.equal(bot.model, null, bot.handle + ' inherits without storing a role preset')
      const opened = await bots.routes.open.post({ id: bot.id })
      assert.ok(opened.sessionId, bot.handle + ' opened')
      await turn(await load(opened.sessionId), expected)
      const rotated = await bots.newTopic(bots.store.get(bot.id), 'manual')
      assert.ok(rotated && rotated !== opened.sessionId, bot.handle + ' rotated')
      await turn(await load(rotated), expected)
    }
    const router = await load('fixture-router')
    // Freeze a real request at the Harness waterfall after its step selected fast/high.
    // A user saves another provider/model/effort while this call is suspended.
    let release, reached
    const paused = new Promise((resolve) => {
      reached = resolve
    })
    const resume = new Promise((resolve) => {
      release = resolve
    })
    const remove = ctx.on('agent/request', async ({ agent }, next) => {
      const proposal = await next()
      if (agent === router) {
        reached()
        await resume
      }
      return proposal
    })
    const before = businessCalls(router.session.id),
      active = turn(router, fast)
    try {
      await Promise.race([
        paused,
        active.then(() => {
          throw Error('model request did not reach the barrier')
        })
      ])
      const saved = await bots.routes.save.post({ bot: { id: 'fixture-dispatcher', model: standard } })
      assert.deepEqual(saved.bot.model, standard, 'the Bot profile saves the selected model')
    } finally {
      release()
      remove()
    }
    await active
    assert.equal(businessCalls(router.session.id), before + 1, 'in-flight request was resubmitted')
    await turn(router, standard)
    assert.equal(businessCalls(router.session.id), before + 2, 'next request was resubmitted')
    const changed = { ...fast, reasoningEffort: 'low' }
    bots.store.patch('fixture-dispatcher', { model: changed })
    await turn(router, changed)
    bots.store.patch('fixture-dispatcher', { model: { provider: fast.provider, model: fast.model } })
    await turn(router, changed)
    bots.store.patch('fixture-dispatcher', { model: fast })
    const next = await bots.newTopic(bots.store.get('fixture-dispatcher'), 'manual')
    assert.notEqual(next, router.session.id)
    const dispatcher = await load(next)
    await turn(dispatcher, fast)
    const target = await load(bots.store.get(ordinary.id).sessionId)
    await turn(target, standard)
    const override = await bots.routes.save.post({ bot: { id: ordinary.id, model: standardSol } })
    assert.deepEqual(override.bot.model, standardSol)
    await turn(target, standardSol)

    async function configureFromPanel(model, isError) {
      const call = {
        type: 'tool-call',
        id: 'c' + randomUUID(),
        name: 'bot_model',
        arguments: JSON.stringify({ bot: ordinary.handle, model })
      }
      scheduledModelCalls.set(dispatcher.session.id, call)
      const sent = await bots.routes.send.post({
        to: 'fixture-dispatcher',
        text: 'Change the fixture worker model using the specified Codex route, speed and reasoning effort.'
      })
      assert.equal(sent.sessionId, dispatcher.session.id)
      await dispatcher.whenIdle()
      const result = dispatcher.session.snapshotEvents().find(event =>
        event.type === 'tool/result' && event.data.message?.toolCallId === call.id)
      assert.ok(result, 'Harness dispatched the real registered bot_model tool')
      assert.equal(result.data.message.isError, isError, JSON.stringify(result.data.message))
      if (isError) assert.match(JSON.stringify(result.data.message), /不支持推理档位.*stale-effort/)
    }

    // The provider tier and reasoning change while the exact model stays the same.
    const fastLow = { ...fast, reasoningEffort: 'low' }
    await configureFromPanel({ ...standardSol, speed: 'fast', reasoningEffort: 'low' }, false)
    assert.deepEqual(bots.store.get(ordinary.id).model, fastLow, 'tool saves the effective route and requested effort')
    await turn(target, fastLow)

    // A stale effort from a different model or catalog must not overwrite the working configuration.
    await configureFromPanel({ ...standardSol, speed: 'fast', reasoningEffort: 'stale-effort' }, true)
    assert.deepEqual(bots.store.get(ordinary.id).model, fastLow, 'unsupported effort leaves the current tuple intact')
    await turn(target, fastLow)

    const appointment = await bots.routes.primary.post({ id: ordinary.id })
    assert.equal(appointment.ok, true)
    const newPrimary = bots.store.get(ordinary.id)
    assert.equal(newPrimary.role, 'primary')
    assert.deepEqual(newPrimary.model, fastLow)
    const priorPrimaryTopic = newPrimary.sessionId
    await turn(await load(priorPrimaryTopic), fastLow)
    const newPrimaryTopic = await bots.newTopic(newPrimary, 'manual')
    assert.ok(newPrimaryTopic && newPrimaryTopic !== priorPrimaryTopic)
    await turn(await load(newPrimaryTopic), fastLow)
    const reset = await bots.routes.save.post({ bot: { id: ordinary.id, model: null } })
    assert.equal(reset.bot.model, null)
    await turn(await load(newPrimaryTopic), standard)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === self)
  launch(
    resolve(
      process.argv.slice(2).find((arg) => arg !== '--live-catalog') ||
        join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots')
    )
  )
