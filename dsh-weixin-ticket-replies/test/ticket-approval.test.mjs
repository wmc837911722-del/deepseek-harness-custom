import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const botId = 'connected-fixture-bot';
const sender = 'fixture-owner';
const ticketId = 'ticket-fixture';
const sessionId = 'origin-fixture-session';
const boundAt = 1700000000000;
const scope = 'weixin:' + createHash('sha256').update(JSON.stringify([botId, sender])).digest('hex');
const binding = { botId, toUserId: sender, ticketId, sessionId, boundAt };
const operation = '允许把测试报告写入这个任务的工作目录吗？';

const rootTicket = {
  id: ticketId,
  sessionId: 'ticket-' + ticketId,
  createdAt: boundAt,
  mediaScope: scope,
  botId: 'fixture-dispatched-bot',
  requester: { kind: 'session', sessionId, botId: 'fixture-dispatcher' },
  origin: { threadKey: 'panel:' + sessionId },
};

function nestedTicket(id, parent) {
  return {
    id,
    sessionId: 'ticket-' + id,
    createdAt: parent.createdAt + 1,
    mediaScope: scope,
    botId: 'executor-' + id,
    parentId: parent.id,
    requester: { kind: 'session', ticketId: parent.id, sessionId: parent.sessionId, botId: parent.botId },
    origin: { threadKey: 'panel:' + parent.sessionId },
  };
}

test('approval provenance traces the whole worker chain to the exact original WeChat task', async () => {
  const { ticketApprovalSource } = await import('../ticket-approvals.mjs');
  const child = nestedTicket('child-task', rootTicket);
  const grandchild = nestedTicket('grandchild-task', child);
  const expected = { ticketId, sessionId, boundAt, scope };
  assert.deepEqual(ticketApprovalSource([rootTicket], rootTicket.sessionId), expected);
  assert.deepEqual(ticketApprovalSource([grandchild, rootTicket, child], grandchild.sessionId), expected);
  assert.equal(ticketApprovalSource([rootTicket, child], sessionId), null);
  assert.equal(ticketApprovalSource([{ ...child, sessionId: 'other-worker' }, rootTicket], child.sessionId), null);
});

test('approval provenance rejects broken lineage, closed tasks, and foreign root scopes', async () => {
  const { ticketApprovalSource } = await import('../ticket-approvals.mjs');
  const child = nestedTicket('child-task', rootTicket);
  const source = (rootChanges = {}, childChanges = {}) =>
    ticketApprovalSource([{ ...rootTicket, ...rootChanges }, { ...child, ...childChanges }], child.sessionId);
  assert.equal(source({}, { requester: { ...child.requester, ticketId: 'another-task' } }), null);
  assert.equal(source({}, { requester: { ...child.requester, botId: 'another-executor' } }), null);
  assert.equal(source({}, { requester: { ...child.requester, sessionId: 'another-worker-session' } }), null);
  assert.equal(source({}, { requester: { kind: 'user' } }), null);
  assert.equal(source({ archivedAt: boundAt + 1 }), null);
  assert.equal(source({}, { ended: { at: boundAt + 1, outcome: 'done' } }), null);
  assert.equal(source({ mediaScope: 'weixin:' + '1'.repeat(64) }), null);
  assert.equal(source({ origin: { threadKey: 'panel:' + sessionId + '-other' } }), null);
  assert.equal(source({ origin: { ...rootTicket.origin, via: 'other-channel' } }), null);
  const cycle = { ...rootTicket, requester: { kind: 'session', ticketId: child.id, sessionId: child.sessionId, botId: child.botId } };
  assert.equal(ticketApprovalSource([cycle, child], child.sessionId), null);
});

async function fixture() {
  const { createTicketApprovals } = await import('../ticket-approvals.mjs');
  const lifetime = new AbortController();
  const approval = new AbortController();
  const messages = [], outcomes = [];
  let owner = sender;
  let now = boundAt;
  let currentBinding = binding;
  let readOwner = async () => owner;
  let onBindingLookup;
  let present = async () => ({ sent: true });
  const queue = createTicketApprovals({
    getBinding: id => {
      onBindingLookup?.();
      return id === ticketId ? currentBinding : undefined;
    },
    currentOwner: async id => id === botId ? readOwner() : null,
    send: async (id, user, text) => {
      messages.push({ id, user, text });
      return present();
    },
    signal: lifetime.signal,
    now: () => now,
  });
  return {
    messages,
    outcomes,
    close: () => lifetime.abort(),
    abortApproval: () => approval.abort(),
    changeOwner: value => { owner = value; },
    changeOwnerLookup: fn => { readOwner = fn; },
    changeBinding: value => { currentBinding = value; },
    onBindingLookup: fn => { onBindingLookup = fn; },
    advance: duration => { now += duration; },
    changeTransport: fn => { present = fn; },
    offer: overrides => queue.offer({
      ticketId, sessionId, boundAt, scope, text: operation, signal: approval.signal,
      settle: outcome => { outcomes.push(outcome); return true; },
      ...overrides,
    }),
    reply: (text, route = {}) => queue.answer({ botId, sender, text, ...route }),
    code(index) {
      if (index === undefined) assert.equal(messages.length, 1);
      const message = messages[index ?? 0];
      assert.deepEqual({ id: message.id, user: message.user }, { id: botId, user: sender });
      const { text } = message;
      assert.ok(text.includes(operation));
      const code = text.match(/#A[0-9a-f]{16}(?![0-9a-f])/u)?.[0];
      assert.ok(code, 'the owner receives the exact one-time approval code');
      assert.ok(text.includes(`批准 ${code}`));
      assert.ok(text.includes(`拒绝 ${code}`));
      return code;
    },
  };
}

test('a WeChat approval settles exactly once for its bound account and the current owner', async t => {
  const env = await fixture();
  t.after(() => env.close());
  assert.equal(await env.offer(), true);
  const code = env.code();
  await env.reply(`批准 ${code}`, { sender: 'fixture-guest' });
  await env.reply(`批准 ${code}`, { botId: 'another-account' });
  await env.reply('批准');
  await env.reply(`从别处转发：批准 ${code}`);
  assert.deepEqual(env.outcomes, []);
  const replies = await Promise.all([
    env.reply(`批准 ${code}`),
    env.reply(`拒绝 ${code}`),
  ]);
  assert.equal(env.outcomes.length, 1);
  assert.ok(['allowed-once', 'rejected'].includes(env.outcomes[0]));
  assert.equal(replies.filter(value => typeof value === 'string' && /已批准|已拒绝/u.test(value)).length, 1);
  await env.reply(`批准 ${code}`);
  assert.equal(env.outcomes.length, 1);
});

test('an approval can be rejected directly in the originating WeChat chat', async t => {
  const env = await fixture();
  t.after(() => env.close());
  assert.equal(await env.offer(), true);
  const text = await env.reply(`拒绝 ${env.code()}`);
  assert.match(text, /拒绝/u);
  assert.deepEqual(env.outcomes, ['rejected']);
});

test('two approvals in a single WeChat chat remain separately addressable in reverse order', async t => {
  const env = await fixture();
  t.after(() => env.close());
  const decisions = [];
  const settle = label => outcome => {
    decisions.push({ label, outcome });
    return true;
  };
  assert.equal(await env.offer({ settle: settle('first') }), true);
  assert.equal(await env.offer({ settle: settle('second') }), true);
  const first = env.code(0);
  const second = env.code(1);
  assert.notEqual(first, second);
  assert.match(await env.reply(`拒绝 ${second}`), /已拒绝/u);
  assert.deepEqual(decisions, [{ label: 'second', outcome: 'rejected' }]);
  assert.match(await env.reply(`批准 ${first}`), /已批准/u);
  assert.deepEqual(decisions, [
    { label: 'second', outcome: 'rejected' },
    { label: 'first', outcome: 'allowed-once' },
  ]);
});

test('a stale task binding or reauthenticated account cannot reuse an old approval code', async t => {
  for (const change of [env => env.changeOwner('new-owner'), env => env.changeBinding({ ...binding, boundAt: boundAt + 1 })]) {
    const env = await fixture();
    t.after(() => env.close());
    assert.equal(await env.offer(), true);
    const code = env.code();
    change(env);
    await env.reply(`批准 ${code}`);
    assert.deepEqual(env.outcomes, []);
  }
});

test('a desktop decision made during the WeChat identity check wins the race', { timeout: 2000 }, async t => {
  const env = await fixture();
  t.after(() => env.close());
  assert.equal(await env.offer(), true);
  const code = env.code();
  let beginLookup;
  const lookupStarted = new Promise(resolve => { beginLookup = resolve; });
  let confirmOwner;
  const owner = new Promise(resolve => { confirmOwner = resolve; });
  env.changeOwnerLookup(() => {
    beginLookup();
    return owner;
  });
  const answer = env.reply(`批准 ${code}`);
  await lookupStarted;
  env.abortApproval();
  confirmOwner(sender);
  await answer;
  assert.deepEqual(env.outcomes, []);
});

test('a task that closes during the owner check cannot be approved', { timeout: 2000 }, async t => {
  const env = await fixture();
  t.after(() => env.close());
  let taskOpen = true;
  assert.equal(await env.offer({ validate: () => taskOpen }), true);
  const code = env.code();
  env.changeOwnerLookup(() => {
    queueMicrotask(() => { taskOpen = false; });
    return sender;
  });
  assert.doesNotMatch(await env.reply(`批准 ${code}`), /已批准/u);
  assert.deepEqual(env.outcomes, []);
});

test('approval summaries identify the operation without forwarding file contents or typed text', async () => {
  const { ticketApprovalText } = await import('../ticket-approvals.mjs');
  const textFor = (name, args) => ticketApprovalText({ callId: 'id', toolName: name }, { callId: 'id', name, arguments: args });
  const write = textFor('write', { file_path: '/tmp/fixture.txt', content: 'sensitive file content' });
  assert.match(write, /\/tmp\/fixture\.txt/u);
  assert.doesNotMatch(write, /sensitive file content/u);
  const shot = textFor('codex_desktop_screenshot', { app: 'com.apple.preview' });
  assert.match(shot, /com\.apple\.preview/u);
  assert.match(shot, /交给本任务的模型/u);
  assert.equal(textFor('codex_desktop_use', { app: 'com.apple.preview', action: 'type', text: '831203' }), null);
  assert.equal(textFor('codex_desktop_screenshot', { app: 'com.tencent.xinWeChat' }), null);
  assert.equal(textFor('bash', { command: 'fixture' }), null);
});

test('a request raised before dispatch returns waits for the authenticated ticket binding', { timeout: 2000 }, async t => {
  const env = await fixture();
  t.after(() => env.close());
  env.changeBinding(undefined);
  let beginLookup;
  const lookedUp = new Promise(resolve => { beginLookup = resolve; });
  env.onBindingLookup(beginLookup);
  const offering = env.offer();
  await lookedUp;
  assert.deepEqual(env.messages, []);
  env.changeBinding(binding);
  assert.equal(await offering, true);
  assert.ok(env.code());
});

test('an approval is unavailable before confirmed presentation and after a failed delivery', { timeout: 2000 }, async t => {
  const env = await fixture();
  t.after(() => env.close());
  let beganSend;
  const sending = new Promise(resolve => { beganSend = resolve; });
  let resolveSend;
  const response = new Promise(resolve => { resolveSend = resolve; });
  env.changeTransport(() => {
    beganSend();
    return response;
  });
  const offering = env.offer();
  await sending;
  const code = env.code();
  await env.reply(`批准 ${code}`);
  assert.deepEqual(env.outcomes, []);
  resolveSend({ sent: false });
  assert.equal(await offering, false);
  await env.reply(`批准 ${code}`);
  assert.deepEqual(env.outcomes, []);
});

test('desktop settlement, process shutdown and expiry invalidate outstanding approvals', async t => {
  for (const end of [env => env.abortApproval(), env => env.close(), env => env.advance(24 * 60 * 60_000)]) {
    const env = await fixture();
    t.after(() => env.close());
    assert.equal(await env.offer(), true);
    const code = env.code();
    end(env);
    await env.reply(`批准 ${code}`);
    assert.ok(!env.outcomes.includes('allowed-once'));
  }
});

test('a forged source scope or mismatched requester session never receives an approval code', async t => {
  for (const overrides of [{ scope: 'weixin:forged' }, { sessionId: 'another-session' }, { boundAt: boundAt + 1 }]) {
    const env = await fixture();
    t.after(() => env.close());
    assert.equal(await env.offer(overrides), false);
    assert.deepEqual(env.messages, []);
  }
});

const approvalCommand = '批准 #A0123456789abcdef';

async function bridgeReply({ command = approvalCommand, messageItems, actor = sender, type = 1, conversationFields } = {}) {
  const pkg = process.env.DSH_IM_PACKAGE || join(homedir(), '.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im');
  const { WeixinHarnessBridge } = await import(pathToFileURL(join(pkg, 'src/channels/weixin/weixin-bridge.mjs')));
  const replies = [], calls = [], prompts = [], seen = new Set();
  const bridge = new WeixinHarnessBridge({
    logger: { warn() {}, error() {} },
    accessPolicy: { isPrivileged: () => true },
    api: {
      sendText: async ({ toUserId, text }) => { replies.push({ toUserId, text }); },
      inboundImages: () => [],
      inboundFiles: () => [],
    },
    baseUrl: 'https://fixture.invalid/',
    token: 'offline-fixture',
    botId,
    ownerUserId: sender,
    state: { hasSeen: id => seen.has(id), markSeen: async id => { seen.add(id); }, sessionFor: () => sessionId },
    harness: {
      sessionExists: async () => true,
      ask: async (_session, prompt) => { prompts.push(prompt); return '普通消息已收到'; },
      answerWeixinTicketApproval(...args) {
        calls.push(args);
        return '已批准，仅对本次操作有效。';
      },
    },
  });
  try {
    const message = {
      message_id: 'offline-fixture-message', message_type: type, from_user_id: actor,
      item_list: messageItems ?? [{ type: 1, text_item: { text: command } }],
      ...conversationFields,
    };
    await bridge.accept(message);
    await bridge.accept(message);
    return { replies, calls, prompts };
  } finally {
    await bridge.close();
  }
}

test('WeChat bridge consumes the owner’s exact approval without sending another task prompt', async () => {
  const result = await bridgeReply();
  assert.deepEqual(result.calls, [[botId, sender, approvalCommand]]);
  assert.deepEqual(result.prompts, []);
  assert.deepEqual(result.replies, [{ toUserId: sender, text: '已批准，仅对本次操作有效。' }]);
});

test('WeChat bridge never interprets an owner’s quoted, attached or bot-origin message as approval', async () => {
  const text = { type: 1, text_item: { text: approvalCommand } };
  for (const input of [
    { messageItems: [{ ...text, ref_msg: { title: '这是你引用的消息' } }] },
    { messageItems: [text, { type: 2, image_item: {} }] },
    { messageItems: [text, { type: 4, file_item: {} }] },
    { messageItems: [text, { type: 1, text_item: { text: '另一条文字' } }] },
    { messageItems: [{ type: 3, voice_item: { text: approvalCommand } }] },
    { type: 2 },
    { conversationFields: { group_id: 'fixture-group' } },
    { conversationFields: { chatroom_id: 'fixture-chatroom' } },
    { actor: 'allowlisted-guest' },
  ]) {
    assert.deepEqual((await bridgeReply(input)).calls, []);
  }
});
