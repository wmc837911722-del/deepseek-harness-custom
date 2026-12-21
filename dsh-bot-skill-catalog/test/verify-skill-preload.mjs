import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  existsSync
} from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'skill-preload-check',
  inject = ['llm', 'tools', 'agents', 'skills']
const file = fileURLToPath(import.meta.url),
  chatTool = 'mcp__secretary__recent_wechat_chat'
const browserTools = ['browser_tabs', 'browser_snapshot']
const playwrightTools = browserTools.map((name) => 'mcp__playwright__' + name)
const native = (name) => ({ id: name, name, source: 'dsh', enabled: true })
function writeSkill(dir, name, body) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Fixture\n---\n' + body + '\n')
}
function launch(packageDir) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skill-preload-check-')),
    home = join(root, 'home'),
    cwd = join(root, 'work')
  try {
    const profile = join(home, 'profiles/headless'),
      modules = join(profile, 'node_modules'),
      plugin = join(modules, name),
      cache = join(home, 'cache/bots')
    for (const dir of [plugin, join(modules, '@kadaliao'), cache, cwd]) mkdirSync(dir, { recursive: true })
    const json = (path, data) => writeFileSync(path, JSON.stringify(data))
    copyFileSync(file, join(plugin, 'index.mjs'))
    symlinkSync(packageDir, join(modules, '@kadaliao/dsh-bots'))
    json(join(plugin, 'package.json'), {
      name,
      type: 'module',
      main: 'index.mjs',
      exports: {
        '.': './index.mjs',
        './cordis.patch.yml': './cordis.patch.yml',
        './package.json': './package.json'
      },
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    })
    writeFileSync(
      join(plugin, 'cordis.patch.yml'),
      '- insert:\n    - id: skill-preload-check\n      name: ' + name + '\n'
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
            name
          ]
        }
      }
    })
    for (const f of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, f), '[]\n')
    writeFileSync(
      join(root, 'settings.yml'),
      '- id: agent-default-model\n  config:\n    provider: fixture-preload\n    model: test\n' +
        [
          'bots',
          'web-startup',
          'webserver',
          'web-runtime',
          'connection',
          'agent-instructions',
          'skill-filesystem'
        ]
          .map((i) => '- id: ' + i + '\n  disabled: true\n')
          .join('')
    )
    const linked = (name) => {
      const dir = join(root, 'skills', name)
      writeSkill(dir, name, 'FRESH-' + name + '; read references/guide.md')
      return { id: name, name, source: 'import', enabled: true, linked: true, dir, content: 'STALE-' + name }
    }
    const contact = {
      id: 'fixture',
      name: 'Assistant',
      handle: 'assistant',
      role: 'bot',
      sessionId: 'fixture-contact',
      skills: [linked('tracememo-reader'), linked('goutoujunshi')],
      apps: [
        {
          id: 'mcpfixture',
          template: 'mcp-stdio',
          name: 'Synthetic MCP',
          serverName: 'secretary',
          enabled: true,
          config: { command: process.execPath, args: [file, 'context', root] }
        }
      ]
    }
    const reviewer = {
      id: 'reviewer',
      name: 'Reviewer',
      handle: 'reviewer',
      role: 'bot',
      sessionId: 'fixture-review',
      apps: [],
      skills: [
        native('code-review'),
        native('restricted'),
        native('over-budget'),
        native('new-role-skill'),
        { ...native('disabled-skill'), enabled: false }
      ]
    }
    const lead = {
      ...reviewer,
      id: 'head',
      handle: 'head',
      sessionId: 'fixture-head',
      team: 'office',
      lead: true
    }
    const principal = {
      ...reviewer,
      id: 'primary',
      handle: 'primary',
      sessionId: 'fixture-primary',
      role: 'primary'
    }
    const operator = {
      id: 'desktop-operator',
      name: 'Desktop operator',
      handle: 'computer-operator',
      role: 'bot',
      sessionId: 'fixture-desktop-operator',
      skills: [],
      apps: [{ id: 'playwright-fixture', template: 'mcp-stdio', name: 'Synthetic Playwright MCP',
        serverName: 'playwright', enabled: true, config: { command: process.execPath, args: [file, 'playwright', root] } }]
    }
    json(join(cache, 'bots.json'), { version: 1, bots: [principal, contact, reviewer, lead, operator] })
    const t = {
      id: 'review',
      botId: 'reviewer',
      sessionId: 'ticket-review',
      title: 'Review',
      text: 'Review',
      requester: { kind: 'session', sessionId: 'fixture-head' },
      stage: 'done',
      createdAt: 1,
      updatedAt: 1,
      ended: { at: 2, by: 'worker', outcome: 'done' }
    }
    json(join(cache, 'tickets.json'), { version: 1, tickets: [t] })
    writeFileSync(join(cache, 'seeded'), '')
    const cli =
      process.env.DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    const run = spawnSync(
      cli,
      [
        'headless',
        '--patch',
        join(root, 'settings.yml'),
        '--json',
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        'Run fixtures'
      ],
      {
        cwd,
        timeout: 45000,
        encoding: 'utf8',
        env: { ...process.env, DSH_HOME: home, DSH_PRELOAD_TEST: packageDir },
        maxBuffer: 4e6
      }
    )
    if (existsSync(join(root, 'error'))) throw Error(readFileSync(join(root, 'error'), 'utf8'))
    assert.equal(run.status, 0, (run.stderr || '').slice(-1200) + (run.stdout || '').slice(-1200))
    assert.ok(existsSync(join(root, 'passed')), 'fixture did not run')
    console.log('PASS ' + readFileSync(join(root, 'passed'), 'utf8'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
async function syntheticMcp(playwright = false) {
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line)
    if (req.id === undefined) continue
    let result = {}
    if (req.method === 'initialize')
      result = {
        protocolVersion: req.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' }
      }
    if (req.method === 'tools/list') {
      const root = process.argv[3]
      const suffix = playwright ? '-playwright' : ''
      const incomplete = playwright && existsSync(join(root, 'incomplete-playwright'))
      writeFileSync(join(root, 'discovering' + suffix), '')
      const deadline = Date.now() + (playwright ? 2500 : 1800)
      while (!incomplete && !existsSync(join(root, 'release-tool' + suffix)) && Date.now() < deadline) await delay(10)
      const names = playwright ? (incomplete ? browserTools.slice(0, 1) : browserTools) : ['recent_wechat_chat']
      result = {
        tools: names.map((name) => ({
          name,
          description: 'Synthetic tool',
          inputSchema: { type: 'object', properties: {} }
        }))
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
  }
}

export async function apply(ctx) {
  const root = dirname(process.env.DSH_HOME),
    cwd = join(root, 'work')
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  const { apply: mount } = await import(pathToFileURL(join(process.env.DSH_PRELOAD_TEST, 'index.js')))
  const bots = mount(ctx, { enabled: true, workdir: cwd }, { prices: false })
  for (const n of [
    'code-review',
    'new-role-skill',
    'restricted',
    'over-budget',
    'disabled-skill',
    'unassigned-skill'
  ]) {
    ctx.skills.register({
      name: n,
      description: 'Fixture skill',
      source: 'fixture-provider',
      content: n === 'over-budget' ? 'z'.repeat(18000) : 'NATIVE-' + n,
      resourceBase: { kind: 'directory', path: join(root, n) },
      invocation: { modelInvocable: n !== 'restricted', userInvocable: true }
    })
  }
  const model = {
    provider: 'fixture-preload',
    id: 'test',
    name: 'Test',
    inputModalities: ['text'],
    context: { contextWindow: 100000 }
  }
  let started = false
  async function* stream(o) {
    if (!started) {
      started = true
      try {
        await verify()
        writeFileSync(
          join(root, 'passed'),
          'native inference, new role explicit skills, policies, budget, per-turn linked refresh, scoped MCP first-step visibility, cold browser tools, independent execution, browser cancellation, denies and timeout, dispatcher'
        )
      } catch (e) {
        writeFileSync(join(root, 'error'), e.stack || String(e))
        throw e
      }
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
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
    const controller = ctx.get('sessionController')
    const { installSkillPreload } = await import(
      pathToFileURL(join(process.env.DSH_PRELOAD_TEST, 'lib/skill-preload.mjs'))
    )
    const listeners = new Map(),
      owner = {
        ctx: {
          on: (event, fn) => {
            listeners.set(event, fn)
            return () => listeners.delete(event)
          }
        }
      }
    const bound = {
      id: 'cancel-test',
      skills: [{ ...native('tracememo-reader') }],
      apps: [
        {
          enabled: true,
          serverName: 'secretary',
          template: 'mcp-stdio',
          config: { args: ['fixture', 'context'] }
        }
      ]
    }
    const gate = installSkillPreload({
      agent: owner,
      currentBot: () => bound,
      roleOptions: () => ({}),
      skillNames: { 'tracememo-reader': 'reader' },
      registry: {},
      skillsApi: {},
      workingDirectory: {},
      tools: { get: () => undefined },
      makeMessage: (m) => m,
      disposers: []
    })
    listeners.get('agent/inbox/claimed')({
      agent: owner,
      message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '看看微信' }] }
    })
    const abort = new AbortController()
    const waiting = gate.resolveTools(() => assert.fail('cancelled request reached tools.resolve'), {
      signal: abort.signal
    })
    abort.abort()
    await assert.rejects(waiting, { name: 'AbortError' })

    async function startTurn(sid, text) {
      let agent = ctx.agents.get(sid)
      if (!agent) {
        await controller.create({ sessionId: sid, cwd })
        agent = (await controller.resolveAgent(sid)).agent
      }
      const cursor = agent.session.snapshotEvents().length
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }]
      })
      return { agent, cursor }
    }
    async function turnEvents({ agent, cursor }) {
      await agent.whenIdle()
      return agent.session.snapshotEvents().slice(cursor)
    }
    const endReason = events => events.findLast((event) => event.type === 'turn/end')?.data.reason
    async function turn(sid, text) {
      const events = await turnEvents(await startTurn(sid, text))
      assert.equal(
        endReason(events)?.kind,
        'completed',
        sid + ' ' + JSON.stringify(endReason(events))
      )
      const contents = events
        .filter((e) => e.type === 'user/message' && e.data.source?.kind === 'skill-invocation')
        .map((e) => e.data)
      return {
        names: contents.map((m) => m.source.name),
        text: contents.flatMap((m) => m.content.map((b) => b.text)).join('\n'),
        tools: events.find((e) => e.type === 'request/header')?.data.header.tools?.map((t) => t.name) ?? []
      }
    }
    const cold = turn('fixture-contact', '看看微信，怎么回复')
    const deadline = Date.now() + 2500
    while (!existsSync(join(root, 'discovering')) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10))
    assert.ok(existsSync(join(root, 'discovering')), 'synthetic MCP did not begin discovery')
    const parallel = await turn('fixture-review', '代码审查，找出这个变更的问题')
    writeFileSync(join(root, 'release-tool'), '')
    const contact = await cold
    assert.deepEqual(parallel.names, ['code-review'])
    assert.ok(
      parallel.text.includes('Base directory for this skill:') && parallel.text.includes('/code-review'),
      'official skill resource base'
    )
    assert.ok(contact.tools.includes(chatTool), 'cold first header is missing the bound MCP')
    assert.deepEqual(contact.names.sort(), ['assistant-goutoujunshi', 'assistant-tracememo-reader'])
    assert.match(contact.text, /FRESH-tracememo-reader/)
    assert.match(contact.text, /references\/guide.md/)
    const operator = bots.store.find('computer-operator')
    const browserText = '查看 Chrome 已打开的标签页和当前页内容'
    const browserTicket = title => 'ticket-' + bots.tickets.create({ title, text: browserText,
      botId: operator.id, requester: { kind: 'user' } }).id
    const discovering = join(root, 'discovering-playwright')
    const releaseTool = join(root, 'release-tool-playwright')
    async function waitForDiscovery(sid) {
      const deadline = Date.now() + 2500
      while (!existsSync(discovering) && Date.now() < deadline) await delay(10)
      assert.ok(existsSync(discovering), sid + ' did not start Playwright discovery')
    }
    function clearDiscovery() {
      rmSync(discovering, { force: true })
      rmSync(releaseTool, { force: true })
    }
    for (const sid of [operator.sessionId, browserTicket('Check the current browser')]) {
      const browser = turn(sid, browserText)
      try {
        await waitForDiscovery(sid)
        const other = await Promise.race([turn('fixture-review', '检查一个合成构建日志'), delay(750)])
        assert.ok(other, 'Playwright readiness must not delay an unrelated worker')
        for (const name of playwrightTools) assert.ok(!other.tools.includes(name), name + ' appeared in an unrelated worker')
      } finally {
        writeFileSync(releaseTool, '')
      }
      const result = await browser
      for (const name of playwrightTools) assert.ok(result.tools.includes(name), sid + ' first model request is missing ' + name)
      clearDiscovery()
    }
    const assertNoRequest = (events, detail) => assert.ok(events.every(event => event.type !== 'request/header'), detail)
    const stoppedId = browserTicket('Cancel while Playwright is connecting')
    const stopped = await startTurn(stoppedId, browserText)
    try {
      await waitForDiscovery(stoppedId)
      stopped.agent.cancel({ kind: 'user' })
      const events = await turnEvents(stopped)
      assert.equal(endReason(events)?.kind, 'aborted')
      assertNoRequest(events, 'a cancelled browser operation must never reach the model')
    } finally {
      writeFileSync(releaseTool, '')
    }
    clearDiscovery()
    bots.store.save({ id: operator.id, tools: { deny: playwrightTools } })
    const denied = await turnEvents(await startTurn(browserTicket('Respect denied browser tools'), browserText))
    assert.equal(endReason(denied)?.kind, 'error')
    assert.match(JSON.stringify(endReason(denied)), /禁用了 Playwright 浏览器操作/)
    assertNoRequest(denied, 'denied browser tools must never reach the model')
    bots.store.save({ id: operator.id, tools: operator.tools })
    clearDiscovery()
    writeFileSync(join(root, 'incomplete-playwright'), '')
    const partial = await turnEvents(await startTurn(browserTicket('Fail closed on incomplete browser tools'), browserText))
    assert.equal(endReason(partial)?.kind, 'error')
    assert.match(JSON.stringify(endReason(partial)), /Playwright 工具在 10 秒内未加载/)
    assertNoRequest(partial, 'a partially loaded Playwright app must never reach the model')
    for (const text of ['看看前端构建日志','看看微信小程序登录']) {
      assert.deepEqual((await turn('fixture-contact',text)).names,[],text)
    }
    writeSkill(join(root, 'skills/goutoujunshi'), 'goutoujunshi', 'SECOND-READ')
    assert.match((await turn('fixture-contact', '怎么回复她的微信')).text, /SECOND-READ/)
    assert.deepEqual((await turn('ticket-review', '使用 new-role-skill')).names, ['new-role-skill'])
    assert.deepEqual((await turn('fixture-review', '看看情况')).names, [])
    assert.deepEqual((await turn('fixture-review', '使用 restricted、over-budget')).names, [])
    assert.deepEqual((await turn('fixture-review', '使用 disabled-skill 和 unassigned-skill')).names, [])
    assert.deepEqual((await turn('fixture-head', '请安排工程师处理本次代码审查')).names, [])
    assert.deepEqual((await turn('fixture-primary', '请分配代码审查')).names, [])
    for (const instruction of [
      '不要用 code-review，先帮我概述',
      '某份文件里出现了 code-review，请解释文件名',
      '不用排查问题，请只回答一句',
      '<dsh_im_reply_to>代码审查</dsh_im_reply_to>只是打招呼\n<dsh_im_files>use code-review</dsh_im_files>'
    ])
      assert.deepEqual((await turn('fixture-review', instruction)).names, [], instruction)
    for (const instruction of ['找组内同事做代码审查，完成后回报', '只需分给小组做 code-review'])
      assert.deepEqual((await turn('fixture-head', instruction)).names, [], instruction)
    assert.deepEqual((await turn('fixture-review', '代码审查' + 'x'.repeat(4995) + '😀')).names, ['code-review'])
    const longEnvelope = '<dsh_im_reply_to>' + 'x'.repeat(5200) + '</dsh_im_reply_to>请做代码审查'
    assert.deepEqual((await turn('fixture-review', longEnvelope)).names, ['code-review'])
    const late = bots.store.save({
      name: 'Unlisted role',
      handle: 'fresh-employee',
      role: 'bot',
      sessionId: 'new-role-home',
      model: { provider: model.provider, model: model.id },
      skills: [native('new-role-skill')]
    })
    assert.deepEqual((await turn(late.sessionId, '请用 new-role-skill')).names, ['new-role-skill'])
    rmSync(join(root, 'skills/tracememo-reader/SKILL.md'))
    assert.deepEqual(
      (await turn('fixture-contact', '看看微信怎么回复')).names,
      ['assistant-goutoujunshi'],
      'removed link silently used cached body'
    )
    const restricted = bots.store.save({
      name: 'Minimal role',
      handle: 'minimal-role',
      role: 'bot',
      sessionId: 'fixture-minimal',
      model: { provider: model.provider, model: model.id },
      skills: [native('code-review')]
    })
    await controller.create({ sessionId: restricted.sessionId, cwd })
    const review = (await controller.resolveAgent(restricted.sessionId)).agent
    await ctx.get('agentPresets').select(review, 'minimal')
    const minimal = await turn(restricted.sessionId, '请做代码审查')
    assert.ok(!minimal.tools.includes('skill'))
    assert.deepEqual(minimal.names, [], 'minimal preset should not preload skills')
  }
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv[2] === 'context' || process.argv[2] === 'playwright') await syntheticMcp(process.argv[2] === 'playwright')
  else
    launch(resolve(process.argv[2] || join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots')))
}
