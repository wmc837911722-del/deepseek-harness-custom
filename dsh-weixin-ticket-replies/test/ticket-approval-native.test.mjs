import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

async function fixture(t, operationArgs = '{"file_path":"fixture-report.txt","content":"private fixture file contents"}') {
  const pkg = process.env.DSH_IM_PACKAGE || join(homedir(), '.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im');
  const [{ modernHarnessApi }, { installTicketReplies }, { openLedger }] = await Promise.all([
    import(pathToFileURL(join(pkg, 'plugin-src/host/modern-harness-api.mjs'))),
    import(pathToFileURL(join(pkg, 'plugin-src/host/weixin-ticket-replies/install.mjs'))),
    import(pathToFileURL(join(pkg, 'plugin-src/host/weixin-ticket-replies/ledger.mjs'))),
  ]);
  const home = await mkdtemp(join(tmpdir(), 'weixin-native-approval-'));
  const disposers = [];
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose();
    await rm(home, { recursive: true, force: true });
  });

  const sender = 'fixture-owner';
  const botId = 'fixture-account';
  const ticketId = 'fixture-ticket';
  const requesterSessionId = 'fixture-requester';
  const sessionId = 'ticket-' + ticketId;
  const createdAt = 1700000000000;
  const scope = 'weixin:' + createHash('sha256').update(JSON.stringify([botId, sender])).digest('hex');
  const tickets = join(home, 'cache', 'bots');
  await mkdir(tickets, { recursive: true });
  await writeFile(join(tickets, 'tickets.json'), JSON.stringify({
    tickets: [{
      id: ticketId, sessionId, createdAt, botId: 'fixture-worker', mediaScope: scope,
      requester: { kind: 'session', sessionId: requesterSessionId, botId: 'fixture-dispatcher' },
      origin: { threadKey: 'panel:' + requesterSessionId },
    }],
  }));
  const seeded = openLedger(join(home, 'integrations', 'weixin-ticket-replies'));
  try {
    assert.equal(seeded.bindTicket({ ticketId, sessionId: requesterSessionId, botId, toUserId: sender, boundAt: createdAt }), true);
  } finally {
    seeded.close();
  }

  const hooks = new Map();
  const services = new Map();
  const presentations = [];
  const messages = [];
  const synchronousSessionOffers = [];
  const { promise: message, resolve: sent } = Promise.withResolvers();
  const { promise: fallback, resolve: fellBack } = Promise.withResolvers();
  const { promise: offerResult, resolve: offerFinished } = Promise.withResolvers();
  const ctx = {
    logger: { info() {}, warn() {} },
    typertGateway: {
      invoke: () => assert.fail('the offline approval never invokes the Harness gateway'),
      stream: () => assert.fail('the offline approval never opens a Harness gateway stream'),
    },
    on(event, handler) {
      const list = hooks.get(event) ?? [];
      hooks.set(event, [...list, handler]);
      return () => hooks.set(event, hooks.get(event).filter(item => item !== handler));
    },
    provide: (name, service) => services.set(name, service),
    get(name) {
      const service = services.get(name);
      if (name !== 'botWeixinTicketDelivery' || !service?.presentApproval) return service;
      return {
        ...service,
        async presentApproval(...args) {
          presentations.push(args);
          const result = await service.presentApproval(...args);
          offerFinished(result);
          return result;
        },
      };
    },
    effect: fn => disposers.push(fn()),
  };
  installTicketReplies(ctx, {
    dshHome: home,
    currentOwner: async id => id === botId ? sender : null,
    send: async (id, user, text) => {
      assert.deepEqual({ id, user }, { id: botId, user: sender });
      messages.push(text);
      sent(text);
      return { sent: true };
    },
  });
  modernHarnessApi(ctx, {
    deliveryService: {
      presentSessionSyncApproval(...args) {
        synchronousSessionOffers.push(args);
        fellBack({ outcome: 'ordinary session route' });
        return false;
      },
    },
  });
  const [onApproval] = hooks.get('approval/request');
  const toolName = 'write';
  const callId = 'fixture-call';
  const approvalId = 'fixture-native-approval';
  const session = {
    id: sessionId,
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { callId, name: toolName, arguments: operationArgs } },
      { type: 'approval/asked', data: { id: approvalId, callId, toolName } },
    ],
  };
  const request = {
    agent: { session }, toolName, callId, signal: new AbortController().signal,
    reason: '内部调试原因请勿发送',
    displayReason: { zh: '允许保存任务的测试报告吗？' },
  };
  return {
    request, sessionId, approvalId, presentations, synchronousSessionOffers, messages, offerResult,
    start: onDesktop => onApproval(request, onDesktop),
    async weixinCode(result) {
      const seen = await Promise.race([message.then(text => ({ text })), result.then(outcome => ({ outcome })), fallback]);
      assert.ok(seen.text, `the real native request should be presented through ticket delivery (resolved as ${seen.outcome})`);
      assert.match(seen.text, /写入文件/u);
      assert.doesNotMatch(seen.text, /允许保存任务的测试报告吗/u);
      assert.match(seen.text, /fixture-report\.txt/u);
      assert.doesNotMatch(seen.text, /内部调试原因/u);
      assert.doesNotMatch(seen.text, /private fixture file contents/u);
      const code = seen.text.match(/#A[0-9a-f]{16}(?![0-9a-f])/u)?.[0];
      assert.ok(code);
      // The provider returns before exposing the code as answerable.
      await new Promise(resolve => setImmediate(resolve));
      return code;
    },
    answer: async command => services.get('botWeixinTicketDelivery').answerApproval({ botId, sender, text: command }),
  };
}

test('a ticket approval uses native respond exactly once after delivery through the original WeChat route', { timeout: 4000 }, async t => {
  const env = await fixture(t);
  const native = env.start(() => Promise.resolve('unavailable'));
  const code = await env.weixinCode(native);
  const [[sessionId, interaction, options]] = env.presentations;
  assert.equal(sessionId, env.sessionId);
  assert.equal(interaction.payload.approvalId, env.approvalId);
  assert.deepEqual(env.synchronousSessionOffers, []);
  await assert.rejects(interaction.respond({
    ok: true, value: { sessionId: 'different-session', approvalId: env.approvalId, outcome: 'allowed-once' },
  }), { code: 'interaction-bad-response' });
  assert.match(await env.answer(`批准 ${code}`), /已批准/u);
  assert.equal(await native, 'allowed-once');
  assert.equal(options.signal.aborted, true);
  await assert.rejects(interaction.respond({
    ok: true, value: { sessionId, approvalId: env.approvalId, outcome: 'allowed-once' },
  }), { code: 'interaction-not-pending' });
  assert.doesNotMatch(await env.answer(`批准 ${code}`), /已批准/u);
});

test('a desktop decision retires the same live WeChat approval and its native callback', { timeout: 4000 }, async t => {
  const env = await fixture(t);
  const { promise: desktop, resolve: resolveDesktop } = Promise.withResolvers();
  const native = env.start(() => desktop);
  const code = await env.weixinCode(native);
  resolveDesktop('rejected');
  assert.equal(await native, 'rejected');
  assert.doesNotMatch(await env.answer(`批准 ${code}`), /已批准/u);
});

test('a native approval whose operation cannot be identified stays on the desktop route', { timeout: 4000 }, async t => {
  const env = await fixture(t, '{"authorization":"Bearer synthetic-test-credential"}');
  const { promise: desktop, resolve: resolveDesktop } = Promise.withResolvers();
  const native = env.start(() => desktop);
  assert.equal(await env.offerResult, false);
  assert.deepEqual(env.messages, []);
  resolveDesktop('rejected');
  assert.equal(await native, 'rejected');
});
