import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The launcher puts this file in a disposable Harness profile as its model provider.
// The sessions, tool execution, routing, event journal and stopping policy are all native.
const self = fileURLToPath(import.meta.url)
export const name = 'test-new-coordination'
export const inject = ['agents', 'tools', 'llm']

function launch(packageDir) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-new-coordination-'))
  try {
    const home = join(root, 'home'),
      profile = join(home, 'profiles/headless'),
      modules = join(profile, 'node_modules')
    const plugin = join(modules, 'dsh-plugin-new-coordination')
    mkdirSync(plugin, { recursive: true })
    mkdirSync(join(modules, '@kadaliao'))
    symlinkSync(packageDir, join(modules, '@kadaliao/dsh-bots'))
    copyFileSync(self, join(plugin, 'index.mjs'))
    const json = (file, data) => writeFileSync(file, JSON.stringify(data))
    json(join(plugin, 'package.json'), {
      name: 'dsh-plugin-new-coordination',
      type: 'module',
      main: 'index.mjs',
      exports: { '.': './index.mjs', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    })
    writeFileSync(
      join(plugin, 'cordis.patch.yml'),
      '- insert:\n    - id: coordination-check\n      name: dsh-plugin-new-coordination\n'
    )
    json(join(profile, 'package.json'), {
      name: 'dsh-profile-headless',
      private: true,
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-web-app',
            '@deepseek-ai/dsh-headless',
            '@kadaliao/dsh-bots',
            'dsh-plugin-new-coordination'
          ]
        }
      }
    })
    for (const n of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, n), '[]\n')
    mkdirSync(join(home, 'cache/bots'), { recursive: true })
    writeFileSync(join(home, 'cache/bots/seeded'), '')
    writeFileSync(
      join(root, 'patch.yml'),
      '- id: agent-default-model\n  config:\n    provider: coordination-check\n    model: test\n' +
        ['bots', 'web-startup', 'webserver', 'web-runtime', 'connection']
          .map((id) => '- id: ' + id + '\n  disabled: true\n')
          .join('')
    )
    mkdirSync(join(root, 'work'))
    const cli = process.env.DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    const run = spawnSync(
      cli,
      [
        'headless',
        '--patch',
        join(root, 'patch.yml'),
        '--json',
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        'Run coordination test'
      ],
      {
        env: { ...process.env, DSH_HOME: home, DSH_TEST_PACKAGE: packageDir },
        cwd: join(root, 'work'),
        encoding: 'utf8',
        timeout: 45000,
        maxBuffer: 4e6
      }
    )
    if (existsSync(join(root, 'error'))) throw Error(readFileSync(join(root, 'error'), 'utf8'))
    assert.equal(run.status, 0, String(run.error ?? '') + ' ' + run.stderr.slice(-1700) + ' ' + run.stdout.slice(-1000))
    console.log(readFileSync(join(root, 'passed'), 'utf8'))
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

function* emit(action) {
  const actions = Array.isArray(action) ? action : [action]
  for (const [index, item] of actions.entries()) {
    const call = typeof item !== 'string'
    const block = call
      ? {
          type: 'tool-call',
          id: 'c' + randomUUID(),
          name: item.name ?? 'bot_send_message',
          arguments: JSON.stringify(item.args)
        }
      : { type: 'text', text: item }
    yield { type: 'block-start', index, blockType: block.type }
    yield call
      ? { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
      : { type: 'text-delta', index, text: block.text }
    yield { type: 'block-end', index, block }
  }
  yield { type: 'finish', reason: { kind: typeof actions[0] === 'string' ? 'stop' : 'tool-calls' } }
}

export async function apply(ctx) {
  // Mount the normal desktop session controller without starting an HTTP listener.
  ctx.provide('connection', {
    fetch: {
      register() {
        return () => {}
      }
    }
  })
  const root = dirname(process.env.DSH_HOME)
  const { apply: mount } = await import(pathToFileURL(join(process.env.DSH_TEST_PACKAGE, 'index.js')))
  const bots = mount(ctx, { enabled: true, workdir: join(root, 'work') }, { prices: false })
  const model = { id: 'test', provider: 'coordination-check', name: 'Test', inputModalities: ['text'] }
  const childGates = new Map()
  let panelCase
  let checking = false
  const counts = new Map(),
    systems = new Map()
  async function* stream(opts) {
    const sid = opts.sessionId
    // Task memory reflections can race the next turn on the same session ID.
    // They have their own purpose and must never execute the fixture's agent actions.
    if (opts.purpose === 'bots-memory') {
      yield* emit(JSON.stringify({ summary: 'Fixture reflection', notes: [], team: [] }))
      return
    }
    if (!checking) {
      checking = true
      try {
        await verify()
      } catch (e) {
        writeFileSync(join(root, 'error'), e.stack ?? String(e))
        throw e
      }
      yield* emit('Verified')
      return
    }
    const t = bots.tickets.bySession(sid)
    const n = (counts.get(sid) ?? 0) + 1
    counts.set(sid, n)
    systems.set(sid, JSON.stringify([opts.systemPrompt, opts.system, opts.messages]))
    if (!t) {
      if (sid === panelCase?.sid) {
        const child = bots.tickets.list().find(ticket => ticket.text === panelCase.task)
        if (!child) {
          yield* emit({ args: { to: '@fresh-worker', text: panelCase.task, ...(panelCase.direct ? { report_to: 'thread' } : {}) } })
        } else {
          yield* emit(child.ended && !panelCase.direct ? 'Home synthesized ' + panelCase.result : 'NO_REPLY')
        }
        return
      }
      yield* emit('NO_REPLY')
      return
    }
    if (t.text.startsWith('held-worker/')) {
      if (n < 3) {
        yield* emit({ args: { status: 'progress', text: 'Worker progress ' + n } })
      } else {
        await childGates.get(t.text).promise
        yield* emit(t.ended ? 'NO_REPLY' : { args: { status: 'done', text: 'Result from ' + t.text } })
      }
      return
    }
    if (t.text.startsWith('handoff/')) {
      if (n === 1) {
        const delegate = { args: { to: '@fresh-worker', text: 'held-worker/' + t.text } }
        if (t.text === 'handoff/opt-out') delegate.args.wait_for_reports = false
        if (t.text === 'handoff/mixed') yield* emit([delegate, { name: 'bot_list', args: {} }])
        else if (t.text === 'handoff/failed-sibling') yield* emit([{ args: { to: '@missing-fixture-bot', text: 'Invalid target' } }, delegate])
        else if (t.text === 'handoff/batch') yield* emit([delegate, { args: { to: '@memo', text: 'held-worker/' + t.text + '/second' } }])
        else yield* emit(delegate)
      } else {
        const children = bots.tickets.children(t.id)
        const received = children.every(child => {
          if (child.ended?.outcome === 'stopped') return ctx.agents.get(sid).session.snapshotEvents().some(
            event => event.type === 'user/message' && event.data.id?.startsWith('bots:settled:' + child.id + ':'))
          return child.ended && systems.get(sid).includes('Result from ' + child.text)
        })
        yield* emit(received ? { args: { status: 'done', text: 'Processed every child result' } } : 'NO_REPLY')
      }
      return
    }
    if (t.text.startsWith('deferred-child/')) {
      await childGates.get(t.text).promise
      yield* emit(t.ended ? 'NO_REPLY' : { args: { status: 'done', text: 'Child finished verified work' } })
      return
    }
    if (['wait/sole', 'wait/retry'].includes(t.text)) {
      if (n === 1) {
        yield* emit({ args: { to: '@fresh-worker', text: 'deferred-child/' + t.text, wait_for_reports: false } })
      } else if (n === 2) {
        const child = bots.tickets.children(t.id)[0]
        const progress = { args: { status: 'progress', text: 'Waiting for the child result', wait_for_reports: true } }
        yield* emit(t.text === 'wait/retry' ? [{ name: 'bot_ticket', args: { id: child.id, action: 'retry' } }, progress] : progress)
      } else {
        const child = bots.tickets.children(t.id)[0]
        yield* emit(child?.ended && !t.ended ? { args: { status: 'done', text: 'Coordinator completed the work' } } : 'NO_REPLY')
      }
      return
    }
    const isLead = t.text === 'lead work'
    if (isLead || t.text === 'worker delegates') {
      if (n === 1) {
        yield* emit({ args: { to: isLead ? '@fresh-worker' : '@memo', text: isLead ? 'child work' : 'worker child' } })
      } else {
        const child = bots.tickets.children(t.id)[0]
        const consumed =
          child &&
          ctx.agents
            .get(sid)
            .session.snapshotEvents()
            .some((e) => e.type === 'user/message' && e.data.id?.startsWith('bots:report:' + child.id + ':'))
        yield* emit(
          consumed && !t.ended ? { args: { status: 'done', text: 'Completed using the child report' } } : 'NO_REPLY'
        )
      }
      return
    }
    if (['child work', 'worker child'].includes(t.text) && n === 1) {
      yield* emit({ args: { status: 'done', text: 'Completed child work' } })
      return
    }
    if (t.text === 'blocked work' && n === 1) {
      yield* emit({ args: { status: 'blocked', text: 'fixture blocker' } })
      return
    }
    if (t.text === 'progress work' && n === 1) {
      yield* emit({ args: { status: 'progress', text: 'still in progress' } })
      return
    }
    if (t.text === 'error work' && n === 1) {
      yield* emit({ args: { status: 'done', text: '' } })
      return
    }
    if (t.text === 'question work' && n === 1) {
      yield* emit({ args: { status: 'question', text: 'fixture question' } })
      return
    }
    if (['steer work', 'pending human'].includes(t.text) && n === 1) {
      ctx.agents
        .get(sid)
        .steer({
          id: randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Pending fixture steering' }]
        })
      yield* emit({ args: { status: t.text === 'pending human' ? 'done' : 'question', text: 'Completed first input' } })
      return
    }
    if (t.text === 'mixed work' && n === 1) {
      yield* emit([{ args: { status: 'done', text: 'completed mixed request' } }, { name: 'bot_list', args: {} }])
      return
    }
    yield* emit('NO_REPLY')
  }
  ctx.llm.registerAdapter([model.provider], {
    providerInfo: () => ({ id: model.provider, name: model.name }),
    listModels: async () => [model],
    resolveModel: async () => model,
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: () => undefined,
    prepareCall: async () => ({ model, stream }),
    stream
  })
  async function verify() {
    const save = await bots.request('POST', '/save', {
      bot: { name: 'New Dispatcher', handle: 'fresh-router', role: 'primary', model: { provider: model.provider, model: model.id } }
    })
    const desk = bots.store.find('fresh-router')
    assert.ok(desk, 'create dispatcher through Bots API: ' + JSON.stringify(save))
    const opened = await bots.routes.open.post({ id: desk.id })
    const home = ctx.agents.get(opened.sessionId)
    const department = await bots.routes['teams/create'].post({ name: 'Fixture services' })
    assert.ok(department.ok)
    const create = ctx.tools.get('bot_create', home)
    await create.execute(
      { name: 'Fresh worker', handle: 'fresh-worker', persona: 'Fixture native worker', team: department.team.id, lead: true },
      { agent: home }
    )
    const worker = bots.store.find('fresh-worker')
    assert.ok(worker, 'bot_create created a new worker')
    const hired = await bots.routes['teams/hire'].post({ id: 'research', lang: 'en' })
    assert.ok(hired.ok)
    const lead = bots.store.find('memo')
    assert.ok(lead?.lead, 'native research template installed its team lead')
    const fixtureModel = { provider: model.provider, model: model.id };
    for (const bot of [worker, lead]) bots.store.save({ id: bot.id, model: fixtureModel });
    const send = ctx.tools.get('bot_send_message', home)
    const msg = (to, text) => send.execute({ to: '@' + to, text }, { agent: home })
    async function until(assertion) {
      let error
      for (let i = 0; i < 400; i++) {
        try {
          assertion()
          return
        } catch (e) {
          error = e
        }
        await new Promise((r) => setTimeout(r, 10))
      }
      throw error
    }
    const latest = (text) => bots.tickets.list().find((t) => t.text === text)
    const events = (t) => ctx.agents.get(t.sessionId)?.session.snapshotEvents() ?? []
    const completed = (t) =>
      assert.equal(events(t).findLast((e) => e.type === 'turn/end')?.data.reason.kind, 'completed', t.text)
    // A home does not occupy a ticket slot; check its native turns and delivery to the original panel.
    for (const direct of [false, true]) {
      const task = 'held-worker/panel/' + (direct ? 'direct' : 'synthesis')
      const result = 'Result from ' + task
      const gate = Promise.withResolvers()
      childGates.set(task, gate)
      panelCase = { sid: opened.sessionId, task, result, direct }
      const start = counts.get(opened.sessionId) ?? 0
      const requested = await bots.routes.send.post({ to: desk.id, text: 'Panel request ' + task })
      assert.ok(requested.ok)
      let beforeResult
      try {
        await until(() => {
          assert.equal(latest(task)?.reports.length, 2, 'worker has published two intermediate progress reports')
          assert.equal(home.status, 'idle')
        })
        beforeResult = counts.get(opened.sessionId) - start
        assert.equal(beforeResult, direct ? 2 : 1, 'home agent requests before the worker returns')
      } finally { gate.resolve() }
      const replies = () => bots.store.messages({ bot: desk.id, limit: 400, roots: false })
        .filter(m => m.kind === 'reply' && m.to === 'user' && m.text.includes(result))
      await until(() => assert.equal(replies().length, 1, 'exactly one delivery to the panel'))
      assert.equal(replies()[0].thread, latest(task).origin.threadKey, 'reply must reach the panel conversation the request came from')
      assert.equal(replies()[0].from, direct ? worker.id : desk.id)
      assert.equal(replies()[0].text, direct ? result : 'Home synthesized ' + result)
      assert.equal(counts.get(opened.sessionId) - start, beforeResult + (direct ? 0 : 1),
        direct ? 'direct delivery must not wake the home agent' : 'the home agent synthesizes exactly once')
      if (!direct) assert.ok(systems.get(opened.sessionId).includes(result), 'home model received the actual worker result')
      panelCase = undefined
    }
    bots.slots.setMax(1)
    const scheduling = await bots.routes['teams/create'].post({ name: 'Fixture scheduling' })
    await create.execute({ name: 'Scheduler fixture', handle: 'fixture-scheduler', team: scheduling.team.id, lead: true }, { agent: home })
    bots.store.save({ id: bots.store.find('fixture-scheduler').id, model: fixtureModel })
    for (const [kind, preReportCalls] of [['ordinary', 1], ['batch', 1], ['opt-out', 2], ['mixed', 2], ['failed-sibling', 2], ['human', 1], ['stopped', 1]]) {
      const task = 'handoff/' + kind
      const childTexts = ['held-worker/' + task]
      if (kind === 'batch') childTexts.push(childTexts[0] + '/second')
      const gates = childTexts.map(text => {
        const gate = Promise.withResolvers()
        childGates.set(text, gate)
        return gate
      })
      await msg('fixture-scheduler', task)
      const parent = latest(task)
      try {
        await until(() => {
          assert.equal(bots.tickets.children(parent.id).length, childTexts.length)
          assert.ok(childTexts.some(text => latest(text)?.reports.length === 2), 'a worker acquired the only slot and reported progress twice')
          completed(parent)
        })
        assert.equal(ctx.agents.get(parent.sessionId).status, 'idle', 'parent model turn has ended')
        assert.equal(bots.slots.holds(parent.id), false, 'parent retains no slot')
        assert.equal(bots.slots.count(), 1, 'a single worker occupies the pool')
        assert.equal(counts.get(parent.sessionId), preReportCalls, kind + ': parent model requests before a result')
        assert.ok(!parent.ended, 'waiting must keep the same ticket open')
        if (kind === 'failed-sibling') assert.ok(events(parent).some(e => e.type === 'tool/result' && e.data.message.isError))
        if (kind === 'human') {
          await bots.request('POST', '/tickets/' + parent.id + '/message', { text: 'New instruction from the user' })
          await until(() => {
            assert.equal(counts.get(parent.sessionId), 2, 'the user can interrupt the wait')
            assert.ok(systems.get(parent.sessionId).includes('New instruction from the user'))
            assert.equal(ctx.agents.get(parent.sessionId).status, 'idle')
          })
        }
        if (kind === 'stopped') await bots.request('POST', '/tickets/' + latest(childTexts[0]).id + '/stop', {})
      } finally { gates.forEach(gate => gate.resolve()) }
      await until(() => {
        assert.equal(parent.ended?.outcome, 'done', 'parent resumed and used the worker result: ' + kind)
        completed(parent)
      })
      const history = events(parent)
      for (const text of childTexts) {
        const child = latest(text)
        const prefix = kind === 'stopped' ? 'bots:settled:' : 'bots:report:'
        const receipts = history.filter(e => e.type === 'user/message' && e.data.id?.startsWith(prefix + child.id + ':'))
        assert.equal(receipts.length, 1, 'one terminal report per worker')
        if (kind === 'stopped') assert.equal(child.ended.outcome, 'stopped')
        else assert.ok(receipts[0].data.content.some(b => b.text?.includes('Result from ' + text)))
      }
      if (kind !== 'batch') assert.equal(counts.get(parent.sessionId), preReportCalls + (kind === 'human' ? 2 : 1), 'one model call on wake: ' + kind)
    }
    bots.slots.setMax(4)
    for (const [caller, task, subtask] of [
      [lead, 'lead work', 'child work'],
      [worker, 'worker delegates', 'worker child']
    ]) {
      await msg(caller.handle, task)
      await until(() => assert.ok(latest(task)?.ended, task + ' did not receive and act on its child report'))
      const child = latest(subtask),
        parent = latest(task)
      assert.equal(child.requester.ticketId, parent.id)
      await until(() => {
        completed(child)
        completed(parent)
      })
      assert.equal(counts.get(child.sessionId), 1, 'new worker made an extra model request after done')
      for (const t of [child, parent]) {
        assert.ok(systems.get(t.sessionId).includes('fresh-worker'), 'roster missing in model request')
        assert.ok(
          systems.get(t.sessionId).includes('identify an authorized recipient'),
          'shared prompt missing for ' + t.text
        )
      }
      await until(() => {
        const history = events(parent)
        const report = history.findLast((e) => e.type === 'tool/call' && e.data.name === 'bot_send_message')
        const end = history.find((e) => e.type === 'turn/end' && e.seq > report?.seq)
        assert.ok(end && end.data.reason.kind === 'completed', 'the terminal report must complete this turn')
        const receipt = history.find(
          (e) => e.type === 'user/message' && e.data.id?.startsWith('bots:report:' + child.id + ':')
        )
        assert.ok(receipt && receipt.seq < report.seq, 'the parent received the child result before reporting')
        assert.ok(
          !history.some((e) => e.type === 'step/start' && e.seq > report.seq && e.seq < end.seq),
          'extra model request after parent done'
        )
      })
    }
    for (const task of ['wait/sole', 'wait/retry']) {
      const gate = Promise.withResolvers()
      childGates.set('deferred-child/' + task, gate)
      await msg(lead.handle, task)
      const parent = latest(task)
      try {
        await until(() => {
          completed(parent)
          assert.ok(parent.reports.some(r => r.status === 'progress'))
        })
        const trace = events(parent)
        const report = trace.findLast(e => e.type === 'tool/call' && e.data.name === 'bot_send_message')
        const end = trace.find(e => e.type === 'turn/end' && e.seq > report.seq)
        if (task === 'wait/retry') {
          const retry = trace.findLast(e => e.type === 'tool/call' && e.data.name === 'bot_ticket')
          const result = trace.find(e => e.type === 'tool/result' && e.data.message.toolCallId === retry.data.callId)
          assert.ok(result && result.data.message.isError === false && result.seq < report.seq, 'ordered confirmed retry')
        }
        assert.ok(!trace.some(e => e.type === 'step/start' && e.seq > report.seq && e.seq < end.seq), task + ' repeated a model call while awaiting the child')
        assert.equal(counts.get(parent.sessionId), 2)
        assert.ok(!parent.ended, 'parent stays open')
      } finally { gate.resolve() }
      await until(() => assert.equal(parent.ended?.outcome, 'done', task + ' wakes and finishes on normal child report'))
    }
    for (const [text, expected] of [
      ['progress work', 2],
      ['error work', 2],
      ['question work', 1],
      ['blocked work', 1],
      ['pending human', 2],
      ['mixed work', 2],
      ['steer work', 2]
    ]) {
      await msg(worker.handle, text)
      const t = latest(text)
      await until(() => completed(t))
      if (['steer work', 'pending human'].includes(text))
        await until(() => assert.ok(counts.get(t.sessionId) >= 2, 'steering did not reach a second request'))

      assert.equal(counts.get(t.sessionId), expected, text + ' model requests')
      if (text === 'mixed work') assert.equal(events(t).filter((e) => e.type === 'tool/result').length, 2)
      if (text === 'error work') assert.ok(events(t).some((e) => e.type === 'tool/result' && e.data.message.isError))
      if (['steer work', 'pending human'].includes(text))
        assert.ok(
          events(t).some(
            (e) => e.type === 'user/message' && e.data.content?.some((b) => b.text === 'Pending fixture steering')
          )
        )
      if (text === 'progress work') assert.ok(latest(text).reports.some((r) => r.status === 'progress'))
      if (text === 'pending human') assert.ok(!latest(text).ended, 'pending human input must keep the ticket open')
    }
    writeFileSync(
      join(root, 'passed'),
      'With one native worker slot, a pure handoff or pair of handoffs concluded the coordinator turn after one model request. Two progress reports did not wake it. Every final result was delivered once. Explicit opt-out, mixed tools and a failed sibling continued the original turn. The panel home resumed to summarize once in the original conversation; explicit direct delivery also reached the person once. Terminal reports, retry, explicit waiting and pending human input passed.'
    )
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self)
  launch(resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots')))
