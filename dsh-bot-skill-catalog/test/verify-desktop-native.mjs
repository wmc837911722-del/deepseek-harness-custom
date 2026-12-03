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

// The launcher uses a disposable Harness profile and a model fixture, so native
// sessions, prompts, routing, tool registration and approval auditing can run offline.
// Set DSH_OPERATOR_TEST_DECLINE=1 on a desktop not already authorized for Finder
// to run the signed Codex runtime consent check. The fixture rejects the request.
const self = fileURLToPath(import.meta.url)
export const name = 'test-desktop-native'
export const inject = ['agents', 'tools', 'llm', 'sandboxPolicy', 'permissionPresets', 'approval']

function launch(packageDir) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-native-'))
  try {
    const home = join(root, 'home'),
      profile = join(home, 'profiles/headless'),
      modules = join(profile, 'node_modules')
    const plugin = join(modules, 'dsh-plugin-desktop-native')
    mkdirSync(plugin, { recursive: true })
    mkdirSync(join(modules, '@kadaliao'))
    symlinkSync(packageDir, join(modules, '@kadaliao/dsh-bots'))
    copyFileSync(self, join(plugin, 'index.mjs'))
    const json = (file, data) => writeFileSync(file, JSON.stringify(data))
    json(join(plugin, 'package.json'), {
      name: 'dsh-plugin-desktop-native',
      type: 'module',
      main: 'index.mjs',
      exports: { '.': './index.mjs', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    })
    writeFileSync(
      join(plugin, 'cordis.patch.yml'),
      '- insert:\n    - id: desktop-native-check\n      name: dsh-plugin-desktop-native\n'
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
            'dsh-plugin-desktop-native'
          ]
        }
      }
    })
    for (const n of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, n), '[]\n')
    mkdirSync(join(home, 'cache/bots'), { recursive: true })
    writeFileSync(join(home, 'cache/bots/seeded'), '')
    writeFileSync(
      join(root, 'patch.yml'),
      '- id: agent-default-model\n  config:\n    provider: desktop-native-check\n    model: test\n' +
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
        process.env.DSH_OPERATOR_TEST_DECLINE ? 'ask' : 'never',
        'Verify desktop routing'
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
  const call = typeof action !== 'string';
  const block = call
    ? { type: 'tool-call', id: 'c' + randomUUID(), name: action.name, arguments: JSON.stringify(action.args) }
    : { type: 'text', text: action };
  yield { type: 'block-start', index: 0, blockType: block.type };
  yield call
    ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
    : { type: 'text-delta', index: 0, text: block.text };
  yield { type: 'block-end', index: 0, block };
  yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } };
}

export async function apply(ctx) {
  ctx.provide('connection', { fetch: { register: () => () => {} } });
  const root = dirname(process.env.DSH_HOME);
  const pkg = process.env.DSH_TEST_PACKAGE;
  const { apply: mount } = await import(pathToFileURL(join(pkg, 'index.js')));
  const { createStore } = await import(pathToFileURL(join(pkg, 'lib/store.mjs')));
  const { desktopRuntimeAvailable } = await import(pathToFileURL(join(pkg, 'lib/desktop-client.mjs')));
  const { DESKTOP_TOOL, SCREENSHOT_TOOL } = await import(pathToFileURL(join(pkg, 'lib/desktop-operator.mjs')));
  const model = { id: 'test', provider: 'desktop-native-check', name: 'Test', inputModalities: ['text'] };
  const modelChoice = { provider: model.provider, model: model.id };
  const captured = new Map();
  const approvalPrompt = 'Native approval fixture';
  const ordinaryApprovalTool = 'fixture_request_ordinary_approval';
  const ordinaryApprovalPrompt = 'Request ordinary tool permission in this fixture';
  const businessPrompt = 'Ask the owner for the fixture business decision';
  const filePrompt = 'Use the native write tool outside this fixture workspace';
  const filePath = join(root, 'outside-workspace.txt');
  const decisionQuestion = { id: 'fixture-choice', question: 'Ship this fixture today?', options: [{ label: 'Wait' }, { label: 'Ship' }] };
  const businessTool = 'ask_user_question';
  const testDecline = process.env.DSH_OPERATOR_TEST_DECLINE === '1';
  let started = false;
  let emittedApproval = false;
  const interactionCalls = new Set();
  ctx.tools.register({
    name: ordinaryApprovalTool,
    description: 'Exercise the native approval service without performing any action.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, outcome) => [{ type: 'text', text: outcome }],
    },
    execute: async (_args, exec) => ctx.approval.request({
      agent: exec.agent, callId: exec.callId, signal: exec.signal, toolName: ordinaryApprovalTool,
      reason: 'Offline fixture without side effects',
    }),
  });
  ctx.on('approval/request', (request, next) => {
    if (request.toolName !== DESKTOP_TOOL) return next();
    return new Promise(resolve => {
      request.signal?.addEventListener('abort', () => resolve('rejected'), { once: true });
    });
  });

  async function* stream(opts) {
    if (opts.purpose === 'bots-memory') {
      yield* emit(JSON.stringify({ summary: 'Fixture', notes: [], team: [] }));
      return;
    }
    if (!started) {
      started = true;
      try {
        await verify();
      } catch (error) {
        writeFileSync(join(root, 'error'), error.stack ?? String(error));
        throw error;
      }
      yield* emit('Verified.');
      return;
    }
    const tools = opts.tools.map(tool => tool.name);
    const messages = JSON.stringify(opts.messages);
    captured.set(opts.sessionId, { system: JSON.stringify([opts.systemPrompt, opts.system, opts.messages]), tools });
    const interactions = [
      [ordinaryApprovalPrompt, ordinaryApprovalTool, {}],
      [businessPrompt, businessTool, { questions: [decisionQuestion] }],
      [filePrompt, 'write', { file_path: filePath, content: 'native Bot write fixture' }],
    ];
    for (const [prompt, tool, args] of interactions) {
      if (interactionCalls.has(tool) || !messages.includes(prompt)) continue;
      assert.ok(tools.includes(tool), `${tool} must be available to the fixture agent`);
      interactionCalls.add(tool);
      yield* emit({ name: tool, args });
      return;
    }
    if (testDecline && !emittedApproval && tools.includes(DESKTOP_TOOL) && messages.includes(approvalPrompt)) {
      emittedApproval = true;
      yield* emit({ name: DESKTOP_TOOL, args: { app: 'com.apple.finder', action: 'observe' } });
      return;
    }
    yield* emit('NO_REPLY');
  }
  ctx.llm.registerAdapter([model.provider], {
    providerInfo: () => ({ id: model.provider, name: model.name }),
    listModels: async () => [model],
    resolveModel: async () => model,
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: () => undefined,
    prepareCall: async () => ({ model, stream }),
    stream,
  });

  async function until(assertion) {
    let failure;
    for (let attempt = 0; attempt < 400; attempt++) {
      try {
        return assertion();
      } catch (error) {
        failure = error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    throw failure;
  }

  function requestFor(agent) {
    return until(() => {
      const request = captured.get(agent.session.id);
      assert.ok(request, 'model request not received');
      return request;
    });
  }

  function checkRequest(request, isOperator, label) {
    const instruction = isOperator ? 'Perform authorized UI steps' : 'Delegate the UI step to @computer-operator';
    assert.ok(request.system.includes(instruction), `effective prompt of ${label} missing ${instruction}`);
    assert.equal(request.tools.includes(DESKTOP_TOOL), isOperator, `model-visible tool of ${label}`);
    assert.ok(request.tools.includes(SCREENSHOT_TOOL), `read-only capture in ${label}`);
    assert.ok(request.system.includes('use `codex_desktop_screenshot` directly'), `screenshot instructions in ${label}`);
  }

  function getPermissions(agent) {
    const { session } = agent;
    return {
      sandbox: ctx.sandboxPolicy.resolve({ session }).mode,
      inheritedSandbox: ctx.sandboxPolicy.overrideOf(session),
      preset: ctx.permissionPresets.current(session),
      approval: ctx.approval.overrideOf(session),
    };
  }

  function checkBotPermissions(agent, label) {
    const { session } = agent;
    const { sandbox, inheritedSandbox, preset, approval } = getPermissions(agent);
    assert.equal(sandbox, 'danger-full-access', `effective native shell and file permission of ${label}`);
    assert.equal(inheritedSandbox, 'workspace-write', `the raw sandbox inherited by native child agents of ${label}`);
    assert.notEqual(preset, 'danger-full-access', `the stock delegatable full-access preset is not selected by ${label}`);
    assert.equal(approval, 'ask', `the approval service remains available to ${label}`);
    assert.equal(ctx.sandboxPolicy.resolve({ session, mode: 'read-only' }).mode, 'read-only',
      `an explicit per-call restriction still applies to ${label}`);
    assert.ok(session.snapshotEvents().every(event => event.type !== 'sandbox/mode' || event.data.mode !== 'danger-full-access'),
      `a Bot-scoped permission never becomes a forkable sandbox event in ${label}`);
  }

  async function verify() {
    assert.equal(desktopRuntimeAvailable(), true, 'bundled native client must be present in this fixture host');
    const controller = ctx.get('sessionController');
    const ordinary = await controller.create({ cwd: join(root, 'work') });
    const ordinaryAgent = ctx.agents.get(ordinary.sessionId);
    const ordinaryPermissions = getPermissions(ordinaryAgent);
    const ordinaryCatalog = ctx.permissionPresets.catalog();
    assert.equal(ordinaryPermissions.sandbox, 'workspace-write', 'ordinary sessions keep the workspace sandbox');
    assert.equal(ordinaryPermissions.preset, 'workspace-write', 'the stock default remains the default');

    const previousHome = await controller.create({ cwd: join(root, 'work') });
    const previousAgent = ctx.agents.get(previousHome.sessionId);
    ctx.approval.setPolicy(previousAgent, 'never');
    const previousPermissions = getPermissions(previousAgent);
    assert.deepEqual(previousPermissions, {
      sandbox: 'workspace-write', inheritedSandbox: 'workspace-write', preset: 'custom', approval: 'never',
    });
    const oldStore = createStore(join(process.env.DSH_HOME, 'cache/bots'));
    const primary = oldStore.save({ name: 'Fixture Dispatcher', handle: 'fixture-primary', role: 'primary', model: modelChoice });
    const prior = oldStore.save({ name: 'Existing worker', handle: 'old-worker', model: modelChoice });
    oldStore.patch(prior.id, { sessionId: previousHome.sessionId });

    const bots = mount(ctx, {
      enabled: true,
      workdir: join(root, 'work'),
      screenshotApps: ['com.apple.calculator', 'com.tencent.xinWeChat'],
      defaultAutoApprove: true,
      defaultFullAccess: true,
    }, { prices: false });
    const save = async bot => {
      const result = await bots.request('POST', '/save', { bot: { model: modelChoice, ...bot } });
      assert.ok(result.ok, result.reason);
      return result.bot;
    };
    const open = async bot => {
      const opened = await bots.routes.open.post({ id: bot.id });
      assert.ok(opened.ok, opened.reason);
      const agent = ctx.agents.get(opened.sessionId);
      assert.ok(agent);
      return agent;
    };

    const priorHome = await open(prior);
    assert.equal(priorHome.session.id, previousHome.sessionId, 'the existing Bot retains its original session');
    checkBotPermissions(priorHome, 'existing Bot home');
    assert.equal(bots.state().desktopScreenshot, true);
    const screenshot = ctx.tools.get(SCREENSHOT_TOOL, priorHome);
    assert.ok(screenshot, 'each Bot home can take a read-only screenshot');
    assert.match(screenshot.description, /com\.apple\.calculator/);
    assert.doesNotMatch(screenshot.description, /tencent/i);
    assert.equal(ctx.tools.get(SCREENSHOT_TOOL), undefined, 'ordinary conversations do not inherit Bot screenshot tools');
    const operator = await save({ name: '桌面操作负责人', handle: 'computer-operator' });
    assert.equal(operator.autoApprove, true, 'a Bot created after opt-in auto-approves ordinary tool requests by default');
    const team = await bots.routes['teams/create'].post({ name: '信息技术部', members: [operator.id], lead: operator.id });
    assert.ok(team.ok);
    bots.store.save({ id: operator.id, model: modelChoice });
    const primaryHome = await open(primary);
    const binding = join(process.env.DSH_HOME, 'cache/bots/desktop-operator.json');
    const unboundHome = await open(operator);
    assert.equal(ctx.tools.get(DESKTOP_TOOL, unboundHome), undefined, 'an unbound lead starts without the desktop tool');
    writeFileSync(binding, JSON.stringify({ version: 1, botId: operator.id }), { mode: 0o600 });
    const operatorHome = await open(operator);
    assert.equal(operatorHome.session.id, unboundHome.session.id, 'binding retains the already-open home');
    const fresh = await save({ name: '桌面操作负责人', handle: 'lookalike-worker' });
    const freshHome = await open(fresh);
    checkBotPermissions(freshHome, 'new Bot home');
    assert.ok((await bots.routes.send.post({ to: fresh.id, text: filePrompt })).ok);
    await until(() => assert.equal(readFileSync(filePath, 'utf8'), 'native Bot write fixture'));
    assert.ok(ctx.tools.get(DESKTOP_TOOL, operatorHome), 'the dedicated home tool is scoped and callable');
    for (const agent of [priorHome, freshHome, primaryHome]) {
      assert.equal(ctx.tools.get(DESKTOP_TOOL, agent), undefined, 'the desktop tool is unavailable to any other home');
    }

    for (const [bot, agent] of [[prior, priorHome], [fresh, freshHome], [operator, operatorHome], [primary, primaryHome]]) {
      const result = await bots.routes.send.post({ to: bot.id, text: 'Fixture native provider check' });
      assert.ok(result.ok);
      checkRequest(await requestFor(agent), bot.id === operator.id, bot.handle);
    }

    const handoffs = [[operator, primaryHome], [operator, priorHome], [fresh, priorHome]];
    for (const [recipient, sender] of handoffs) {
      const send = ctx.tools.get('bot_send_message', sender);
      const task = `Native fixture ticket ${recipient.handle} from ${sender.session.id}`;
      await send.execute({ to: `@${recipient.handle}`, text: task }, { agent: sender });
      const agent = await until(() => {
        const ticket = bots.tickets.list().find(row => row.text === task);
        assert.ok(ticket?.sessionId, 'missing ticket session');
        const ticketAgent = ctx.agents.get(ticket.sessionId);
        assert.ok(ticketAgent, 'missing ticket agent');
        return ticketAgent;
      });
      const isOperator = recipient.id === operator.id;
      checkBotPermissions(agent, `ticket assigned to ${recipient.handle}`);
      assert.equal(Boolean(ctx.tools.get(DESKTOP_TOOL, agent)), isOperator, `tool registry of ticket ${recipient.handle}`);
      checkRequest(await requestFor(agent), isOperator, task);
    }

    const sourceEvents = priorHome.session.snapshotEvents();
    const approvalBaseline = sourceEvents.findLast(event => event.type === 'approval/policy' && event.data.policy === 'never');
    assert.ok(approvalBaseline, 'the existing Bot retains its original approval policy in the native log');
    const permissionSelection = sourceEvents.findLast(event => event.type === 'permission/preset');
    assert.ok(permissionSelection, 'the original native permission timeline remains available');
    for (const atSeq of new Set([sourceEvents.at(-1).seq, approvalBaseline.seq, permissionSelection.seq])) {
      const fork = await controller.fork({ sessionId: priorHome.session.id, atSeq });
      assert.deepEqual(getPermissions(ctx.agents.get(fork.sessionId)), previousPermissions,
        'an ordinary native fork from a Bot does not inherit its full-access default');
    }
    assert.deepEqual(getPermissions(ordinaryAgent), ordinaryPermissions, 'Bot activity leaves ordinary sessions untouched');
    assert.deepEqual(ctx.permissionPresets.catalog(), ordinaryCatalog, 'enabling the Bot default adds no global permission option');

    freshHome.session.append('sandbox/mode', { mode: 'read-only' });
    const restricted = await open(fresh);
    assert.equal(restricted.session.id, freshHome.session.id);
    assert.equal(getPermissions(restricted).sandbox, 'read-only', 'reopening preserves a manual Bot downgrade');
    assert.equal(getPermissions(primaryHome).preset, 'custom', 'the effective display distinguishes the Bot default from its raw native preset');
    assert.deepEqual(bots.routes['permissions/workspace'].post({ id: primary.id }), { ok: true });
    assert.deepEqual(getPermissions(primaryHome), ordinaryPermissions, 'selecting the raw native preset still records a manual downgrade');

    const getEvents = () => operatorHome.session.snapshotEvents();
    const ordinaryApproval = await bots.routes.send.post({ to: operator.id, text: ordinaryApprovalPrompt });
    assert.ok(ordinaryApproval.ok);
    await until(() => {
      const asked = getEvents().findLast(event => event.type === 'approval/asked' && event.data.toolName === ordinaryApprovalTool);
      assert.ok(asked, 'ordinary permission reaches native approval');
      const decision = getEvents().findLast(event => event.type === 'approval/decided' && event.data.id === asked.data.id);
      assert.equal(decision?.data.outcome, 'allowed-once', 'the Bot grants ordinary approvals automatically');
    });
    assert.equal(bots.state().asks.some(row => row.approval?.tool === ordinaryApprovalTool), false);

    const business = await bots.routes.send.post({ to: operator.id, text: businessPrompt });
    assert.ok(business.ok);
    const pendingDecision = await until(() => {
      const row = bots.state().asks.find(ask => ask.botId === operator.id && ask.questions?.some(item => item.id === decisionQuestion.id));
      assert.ok(row, 'the business decision appears in the Bot panel while waiting for the owner');
      return row;
    });
    assert.equal(pendingDecision.approval, undefined, 'business decisions never go through the ordinary approval handler');
    const answers = [{ id: decisionQuestion.id, selected: ['Wait'] }];
    const answer = await bots.request('POST', `/asks/${pendingDecision.id}/answer`, { answers });
    assert.equal(answer.ok, true, answer.reason);
    await until(() => {
      const result = getEvents().findLast(event => event.type === 'tool/result' && !event.data.message.isError);
      assert.ok(result?.data.message.content.some(block => block.type === 'text' && block.text.includes(JSON.stringify({ answers }))),
        'the pending tool returns the observed business answer');
    });

    if (testDecline) {
      const result = await bots.routes.send.post({ to: operator.id, text: approvalPrompt });
      assert.ok(result.ok, result.reason);
      const ask = await until(() => {
        const pending = bots.state().asks.find(row => row.approval?.tool === DESKTOP_TOOL);
        assert.ok(pending, 'Finder must require fresh native permission for the signed decline fixture');
        return pending;
      });
      assert.equal(ask.botId, operator.id);
      assert.match(ask.approval.display.zh, /com\.apple\.finder/);
      assert.match(ask.approval.display.zh, /查看当前窗口/);
      const declined = await bots.request('POST', `/asks/${ask.id}/answer`, { outcome: 'rejected' });
      assert.equal(declined.ok, true, declined.reason);
      await until(() => {
        const asked = getEvents().findLast(event => event.type === 'approval/asked' && event.data.toolName === DESKTOP_TOOL);
        assert.ok(asked);
        const decision = getEvents().findLast(event => event.type === 'approval/decided' && event.data.id === asked.data.id);
        assert.equal(decision?.data.outcome, 'rejected');
        const failure = getEvents().findLast(event => event.type === 'tool/result' && event.data.message.isError);
        assert.ok(failure?.data.message.content.some(block => block.type === 'text' && block.text.includes('未获授权')));
      });
      assert.equal(bots.state().asks.some(row => row.id === ask.id), false);
    }

    rmSync(binding);
    await save({ id: fresh.id, bio: 'Trigger the normal roster reconciliation' });
    assert.equal(ctx.tools.get(DESKTOP_TOOL, operatorHome), undefined, 'revocation removes the scoped tool during normal reconciliation');
    assert.equal(getPermissions(freshHome).sandbox, 'read-only', 'roster reconciliation preserves a manual Bot downgrade');
    assert.deepEqual(getPermissions(primaryHome), ordinaryPermissions, 'roster reconciliation preserves the explicit native preset');
    const report = 'PASS Bot-only native permissions, manual downgrade, automatic tool approval, business questions, and desktop scope.';
    const approvalReport = testDecline
      ? ' Signed Codex Desktop observation was declined in the native approval journal.' : '';
    writeFileSync(join(root, 'passed'), report + approvalReport);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  launch(resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots')));
}
