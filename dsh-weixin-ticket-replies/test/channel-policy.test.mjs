import { imPackage } from './candidate.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const fromBuild = file => import(pathToFileURL(join(imPackage, file)));
const { rustCall } = await fromBuild('lib/rust-core.mjs');
const { BatchInputManager, isBatchInputCommand } = await fromBuild('src/channels/shared/batch-input.mjs');
const { evaluateInboundAccess } = await fromBuild('src/channels/shared/inbound-access.mjs');
const { createAccessPolicy } = await fromBuild('src/channels/shared/access-policy.mjs');
const { harnessApprovalDecision, validHarnessApproval } = await fromBuild('src/channels/shared/harness-approval.mjs');
const { orderWeixinMessages } = await fromBuild('src/channels/weixin/weixin-runtime.mjs');
const { weixinMediaPlan, weixinMessageTimestampMs, splitWeixinText } = await fromBuild('src/channels/weixin/weixin-api.mjs');
const { WeixinStateStore, WEIXIN_RECENT_OUTBOUND_TTL_MS } = await fromBuild('src/channels/weixin/state-store.mjs');

test('batch transitions preserve messages across failed submissions and reject stale completions', () => {
  const manager = new BatchInputManager();
  const handle = (text, plainText = true) => manager.handle('key', text, { plainText });
  assert.equal(isBatchInputCommand('/batchx'), false);
  assert.equal(isBatchInputCommand('/batch   arg'), true);
  assert.equal(handle('/batch                 arg').kind, 'invalid-command');
  assert.equal(handle('/batch', false).kind, 'unsupported-content');
  assert.equal(handle(' /BATCH ').kind, 'started');
  assert.equal(handle('/send').kind, 'empty');
  assert.equal(handle('file', false).kind, 'unsupported-content');
  assert.equal(handle('/stop').kind, 'blocked-command');
  for (let n = 0; n < 10; ++n) assert.equal(handle('m' + n).count, n + 1);
  assert.equal(handle('overflow').kind, 'full');
  const first = handle('/send', false);
  assert.equal(first.kind, 'submit');
  assert.equal(handle('/cancel').kind, 'submitting');
  assert.equal(manager.fail('key', first.token).retained, true);
  const second = handle('/send');
  assert.deepEqual(first.messages, second.messages);
  assert.equal(manager.complete('key', first.token).completed, false);
  assert.equal(manager.complete('key', second.token).completed, true);
  assert.equal(handle('/cancel').kind, 'no-batch');
});

test('open and allowlist command exceptions require the correct scope and all matched aliases', () => {
  const direct = {
    mode: 'allowlist',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [], commandAllowlist: ['stop'] },
    allowlist: { users: [
      { id: 'a', canExecuteCommands: true },
      { id: 'b', canExecuteCommands: false, commandAllowlist: ['stop'] },
    ] },
  };
  const check = (senderIds, text, provider = { getSettings: () => createAccessPolicy({ direct }) }) =>
    evaluateInboundAccess(provider, { conversationType: 'direct', senderIds, text, isCommand: true }).reason;
  assert.equal(check('a', '/stop'), 'allowed');
  assert.equal(check('b', '/STOP anything'), 'allowed');
  assert.equal(check(['a', 'b'], '/stop'), 'command-not-allowed');
  assert.equal(check('c', '/stop'), 'sender-not-allowed');
  direct.mode = 'open';
  assert.equal(check('c', '/stop'), 'allowed');
  assert.equal(check('c', '/clear'), 'command-not-allowed');
  assert.equal(check('c', '/stop', { getSettings: () => null }), 'policy-unavailable');
});

test('approval messages cannot bypass the actor, pending question, presentation or route', () => {
  assert.equal(harnessApprovalDecision(' YES '), 'allowed-once');
  assert.equal(harnessApprovalDecision('不同意'), 'rejected');
  assert.equal(harnessApprovalDecision('yes!'), null);
  const payload = { type: 'approval/requested', sessionId: 's', approvalId: 'a', toolName: 'read' };
  assert.equal(validHarnessApproval(payload), true);
  assert.equal(validHarnessApproval({ ...payload, reason: null }), false);
  assert.equal(validHarnessApproval({ ...payload, callId: null }), false);
  const claim = { pending: true, sameActor: false, text: 'yes' };
  assert.equal(rustCall('im.claimApproval', claim).action, 'denied');
  assert.equal(rustCall('im.claimApproval', { ...claim, sameActor: true, question: true }).action, 'ignore');
  const submit = { presented: true, presentedWhenClaimed: false, decision: 'allowed-once' };
  assert.equal(rustCall('im.submitApproval', submit), 'prompt');
  const route = { ready: true, canSend: true, owner: 'a', runtimeOwner: 'a', deliver: true, recipient: 'b' };
  assert.equal(rustCall('im.ticketRoute', route), false);
  assert.equal(rustCall('im.ticketRoute', { ...route, recipient: 'a' }), true);
  assert.equal(rustCall('im.ticketRoute', { ...route, recipient: 'a', runtimeOwner: 'b' }), false);
});

test('mobile plan collects captions and transcripts only when attachments are present', () => {
  const list = [
    { type: 1, text_item: { text: ' first ' } },
    { type: 3, voice_item: { text: 'second' } },
  ];
  const plain = weixinMediaPlan({ item_list: list });
  assert.equal(plain.native, false);
  assert.deepEqual(plain.captions.map(r => r.index), [0]);
  const photo = { type: 2, image_item: { media: { encrypt_query_param: 'never-copy', aes_key: 'never-copy' } } };
  const plan = weixinMediaPlan({ item_list: [...list, photo] });
  assert.equal(plan.media, true);
  assert.deepEqual(plan.captions.map(r => r.index), [0, 1]);
  assert.doesNotMatch(JSON.stringify(plan), /never-copy|first|second/);
});

test('sequence ordering preserves 64-bit ids and uses stable all-or-nothing clock fallback', () => {
  const rows = [{ seq: '9007199254740993' }, { seq: '9007199254740992' }, { seq: '9007199254740992' }];
  assert.deepEqual(orderWeixinMessages(rows), [rows[1], rows[2], rows[0]]);
  const times = [{ seq: '2', create_time_ms: 3 }, { create_time_ms: 1 }];
  assert.deepEqual(orderWeixinMessages(times), [times[1], times[0]]);
  const unsorted = [{ seq: '1' }, { create_time_ms: 1 }];
  assert.equal(orderWeixinMessages(unsorted), unsorted);
  const now = 1_800_000_000_000;
  const id = String(BigInt(now) << 22n);
  assert.equal(weixinMessageTimestampMs(id, { now }), now);
  assert.equal(weixinMessageTimestampMs(id, { now: now - 86_400_001 }), null);
});

test('UTF-16 splitting respects paragraph boundaries and never damages astral characters', () => {
  assert.deepEqual(splitWeixinText('xyz😊a', 4), ['xyz', '😊a']);
  assert.deepEqual(splitWeixinText('😄a', 1), ['😄', 'a']);
  assert.deepEqual(splitWeixinText('abc\n\ndef', 5), ['abc\n', 'def']);
  assert.throws(() => splitWeixinText('abc', 0), RangeError);
});

test('send retries distinguish unconfirmed delivery from safe retry opportunities', () => {
  const retry = input => rustCall('im.mobileRetry', { operation: 'send', code: 'network-error', attempt: 0, ...input });
  assert.equal(retry({}), 400);
  assert.equal(retry({ attempt: 1 }), 1200);
  for (const input of [{ attempt: 2 }, { singleAttempt: true }, { aborted: true }, { code: 'timeout' }]) {
    assert.equal(retry(input), null);
  }
  assert.equal(retry({ operation: 'poll', failures: 1, code: 'stale-token' }), null);
  assert.equal(retry({ operation: 'poll', failures: 2 }), 4000);
  assert.equal(retry({ operation: 'poll', failures: 3 }), null);
  assert.equal(rustCall('im.artifactError', { final: true, status: 503 }), 'artifact-delivery-uncertain');
  assert.equal(rustCall('im.artifactError', { provider: 'access_denied' }), 'artifact-permission-required');
  assert.equal(rustCall('im.artifactError', { status: 413 }), 'artifact-too-large');
});

test('context, session and quoted history stay account-scoped after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'im-channel-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'fixture.json');
  let state = await new WeixinStateStore(file).load();
  await state.bindContextTokens('fixture');
  const put = (contextToken, seq, messageTimeMs) =>
    state.rememberContextToken({ userId: 'u', contextToken, seq, messageTimeMs });
  await put('new', '9007199254740993', 20);
  await put('old', '9007199254740992', 21);
  await put('late', '9007199254740994', 10);
  assert.equal(state.contextTokenFor('u'), 'new');
  await state.setSession('u', 's1', { atlasBotId: 'bot' });
  assert.equal(await state.setSession('u', 's2', { expectedSessionId: null }), false);
  assert.equal(state.atlasHomeFor('u'), 'bot');
  const now = Date.now();
  for (const [toUserId, text, id] of [['u', 'one', '1'], ['u', 'two', '2'], ['v', 'other', '1']]) {
    await state.rememberOutboundMessage({ toUserId, text, providerMessageIds: [id], sentAt: now, completedAt: now });
  }
  state = await new WeixinStateStore(file).load();
  assert.equal(state.contextTokenFor('u'), 'new');
  assert.equal(state.recentOutboundTextFor({ toUserId: 'u', createTimeMs: now }), null);
  assert.equal(state.recentOutboundTextFor({ toUserId: 'u', messageId: '1' }), 'one');
  assert.equal(state.recentOutboundTextFor({ toUserId: 'v', messageId: '1' }), 'other');
  assert.equal(state.recentOutboundTextFor({ toUserId: 'u', messageId: '1', now: now + WEIXIN_RECENT_OUTBOUND_TTL_MS + 1 }), null);
  await state.bindContextTokens('new fixture');
  assert.equal(state.contextTokenFor('u'), undefined);
});

test('local command permissions recognize only executable commands for this attachment type', async () => {
  const { isSharedLocalCommand } = await fromBuild('src/channels/shared/command-permission.mjs');
  for (const command of ['/help', '/status', '/new', '/ws', '/compact', '/goal clear']) {
    assert.equal(isSharedLocalCommand(command), true, command);
    assert.equal(isSharedLocalCommand(command, { hasImages: true }), false);
    assert.equal(isSharedLocalCommand(command, { hasFiles: true }), false);
  }
  for (const command of ['/steer hi', '/model', '/presets']) {
    assert.equal(isSharedLocalCommand(command, { hasImages: true }), true);
    assert.equal(isSharedLocalCommand(command, { hasFiles: true }), false);
  }
  assert.equal(isSharedLocalCommand('/batch', { hasFiles: true }), true);
  assert.equal(isSharedLocalCommand('/history', { hasFiles: true }), true);
  assert.equal(isSharedLocalCommand('/help arg'), false);
  assert.equal(isSharedLocalCommand('/unknown'), false);
});

test('question answers support mixed custom and numbered replies without splitting whole labels', async () => {
  const { harnessAnswerForQuestion } = await fromBuild('src/channels/shared/harness-question.mjs');
  const question = { id: 'q', options: [{ label: 'a,b' }, { label: 'c' }], multiSelect: true };
  assert.deepEqual(harnessAnswerForQuestion(question, 'a,b'), { id: 'q', selected: ['a,b'] });
  assert.deepEqual(harnessAnswerForQuestion(question, '2,c、1；自定义\n3'), {
    id: 'q', selected: ['c', 'a,b'], custom: '自定义、3',
  });
  assert.deepEqual(harnessAnswerForQuestion({ ...question, multiSelect: false }, ' 2,3 '), {
    id: 'q', selected: [], custom: ' 2,3 ',
  });
});

test('navigation restoration, append, jump and drop keep session numbers stable', async () => {
  const nav = await fromBuild('src/channels/shared/session-ring.mjs');
  const ring = nav.normalizeSessionRing({
    next: 5, entries: [{ n: 3, sessionId: 'three' }, { n: 1, sessionId: 'one', userTitled: true, title: 'mine' },
      { n: 2 }, { n: -1, sessionId: 'invalid' }], visits: [1, null, 3], visitIndex: 1,
  });
  assert.deepEqual(ring.entries.map(e => e.n), [1, 3]);
  assert.equal(nav.ensureSessionRingEntry(ring, 'one', { title: 'changed' }).entry.title, 'mine');
  assert.equal(nav.ensureSessionRingEntry(ring, 'five').entry.n, 5);
  nav.appendSessionRing(ring, 5);
  nav.appendSessionRing(ring, 3);
  assert.deepEqual(ring.visits, [1, 5, 3]);
  nav.navigateSessionRing(ring, 5);
  assert.deepEqual(ring.visits, [1, 5]);
  nav.dropSessionRingEntry(ring, 1);
  assert.equal(ring.visitIndex, 0);
  assert.deepEqual(ring.visits, [5]);
  assert.equal(nav.dropSessionRingAllExcept(ring, 5), 1);
  assert.equal(nav.ensureSessionRingEntry(ring, 'six').entry.n, 6);
});

test('model commands select only from the current session catalog and verify the persisted result', async () => {
  const { runModelCommand } = await fromBuild('src/channels/shared/model-command.mjs');
  let current = { provider: 'a', model: 'x' };
  const groups = ['a','b'].map(id => ({ id, name: id, models: [{
    id: 'x', name: 'x', reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
  }] }));
  const session = {
    sessionExists: async () => true, isRunning: async () => false, hasActiveTurn: async () => false,
    models: async () => ({ groups, failures: [], current }),
    selectModel: async selection => ({ selected: current = selection }),
  };
  const run = text => runModelCommand(text, { workspaceSession: () => session }, { sessionFor: () => 's' }, 'u');
  await run('/model 2');
  assert.deepEqual(current, { provider: 'b', model: 'x' });
  await run('/reasoning 2');
  assert.equal(current.reasoningEffort, 'high');
  await run('/reasoning low');
  assert.equal(current.reasoningEffort, 'low');
  await run('/model a/x');
  assert.deepEqual(current, { provider: 'a', model: 'x' });
  for (const text of ['/model 0','/model 99','/model missing/x','/reasoning 999']) {
    await run(text);
    assert.deepEqual(current, { provider: 'a', model: 'x' });
  }
  const requested = { provider: 'b', model: 'x' };
  const actual = { ...requested, reasoningEffort: 'high' };
  assert.equal(rustCall('im.modelMatches', { requested, actual, allowDefault: true }), true);
  assert.equal(rustCall('im.modelMatches', { requested, actual }), false);
});

test('bot workspace writes fence stale lifecycles and one-to-one direct bindings', async t => {
  const { BotWorkspaceStore } = await fromBuild('src/channels/shared/bot-workspace-store.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'im-workspace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await new BotWorkspaceStore(join(directory, 'bot.json'), { defaultWorkspace: directory }).load();
  await store.ensure('fixture');
  const model = { provider: 'a', model: 'test' };
  await store.setModel('fixture', model, { incarnation: store.incarnationFor('fixture') });
  await assert.rejects(store.setModel('fixture', null, { incarnation: 'other' }), { code: 'workspace-bot-not-found' });
  assert.deepEqual(store.modelFor('fixture'), model);
  await store.setDsBotBinding('fixture', 'p2p:1', 'agent');
  await assert.rejects(store.setDsBotBinding('fixture', 'p2p:2', 'agent'), { code: 'ds-bot-binding-conflict' });
  await store.setDsBotBinding('fixture', 'p2p:1', null);
  await store.setDsBotBinding('fixture', 'p2p:2', 'agent');
  const bind = input => rustCall('im.workspaceMutation', { operation: 'bindSession', ...input });
  assert.equal(bind({ sameWorkspace: true }).reset, 'none');
  assert.equal(bind({ sameWorkspace: true, override: true, matchesOverride: false }).reset, 'conversation');
  assert.equal(bind({ sameWorkspace: false }).reset, 'bot');
});

test('approval retry timing is capped and question recovery never replays a resolved interaction', () => {
  const retry = input => rustCall('im.approvalFailure', input);
  assert.deepEqual([0,1,2,3,4,100].map(attempt => retry({ expiry: true, attempt }).wait),
    [30000,60000,120000,240000,300000,300000]);
  assert.equal(retry({ expiry: true, presented: true, notified: true }).notify, false);
  assert.equal(retry({ expired: true }).kind, 'expire');
  assert.equal(retry({ code: 'interaction-not-pending' }).kind, 'resolved');
  const reply = input => rustCall('im.replyTransition', input);
  assert.equal(reply({ current: false, claimed: true }), 'discard');
  assert.equal(reply({ current: false, claimed: false }), 'enqueue');
  assert.equal(reply({ current: true, submitting: true }), 'enqueue');
  assert.equal(reply({ current: true }), 'answer');
  assert.equal(reply({ stage: 'advance', index: 0, count: 2 }).present, true);
  assert.equal(reply({ stage: 'advance', index: 1, count: 2 }).present, false);
  assert.equal(reply({ stage: 'submitError', current: false }), 'gone');
  assert.equal(reply({ stage: 'submitError', current: true }), 'retry');
});

test('failed model and effort changes do not create sessions, change bindings or select a model', async () => {
  const { runModelCommand } = await fromBuild('src/channels/shared/model-command.mjs');
  const writes = [];
  const groups = [{ id: 'p', name: 'p', models: [{ id: 'x', name: 'x' }] }];
  const catalog = { groups, failures: [], current: { provider: 'p', model: 'x' } };
  for (const [text, bound, options = {}, busy = false] of [
    ['/model 1 unknown', false], ['/model 0', false], ['/model 2', false],
    ['/model p/x extra args', false], ['/model p/x\nhigh', false], ['/model missing/y', false],
    ['/model p/x', false, { pendingInteraction: true }], ['/model p/x', true, {}, true],
    ['/reasoning --default', false], ['/reasoning high', true], ['/reasoning --default', true, {}, true],
    ['/reasoning --default', true, { pendingInteraction: true }], ['/model p/x', false, { hasImages: true }],
  ]) {
    const session = {
      sessionExists: async () => true, isRunning: async () => busy, hasActiveTurn: async () => false,
      models: async () => catalog, selectModel: async () => writes.push('select'),
    };
    await runModelCommand(text, {
      listModels: async () => catalog, workspaceSession: () => session, createSession: async () => writes.push('create'),
    }, { sessionFor: () => bound ? 'active' : null, setSession: () => writes.push('bind') }, 'u', options);
    assert.deepEqual(writes, [], text);
  }
});
