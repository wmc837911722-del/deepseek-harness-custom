import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = process.env.DSH_IM_PACKAGE || join(homedir(), '.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im');
const { WeixinHarnessBridge } = await import(pathToFileURL(join(pkg, 'src/channels/weixin/weixin-bridge.mjs')));

async function exchange(answer, { confirmed = true, sender = 'owner', artifact = false, offline = false } = {}) {
  const texts = [], lookups = [], files = [];
  const bridge = new WeixinHarnessBridge({
    logger: { warn() {} }, accessPolicy: { isPrivileged: () => true },
    api: { sendText: async ({ toUserId, text }) => texts.push([toUserId, text]),
      sendFile: async ({toUserId, file}) => { files.push([toUserId, file.fileName]); return {}; } },
    baseUrl: 'https://fixture.invalid/', token: 'fixture', botId: 'channel-bot', ownerUserId: 'owner',
    state: { hasSeen: () => false, markSeen: async () => {}, sessionFor: () => 'home' },
    harness: {
      sessionExists: async () => true,
      ask: async (sessionId, _prompt, opts) => {
        opts.onPromptIdentity?.(sessionId, 'rpc-1');
        if (artifact) await opts.onArtifact(artifact);
        return answer;
      },
      weixinDispatchRecipients(...args) { lookups.push(args); if (offline) throw new Error('offline'); return confirmed ? ['董事长办公室主任'] : []; },
    },
  });
  try {
    await bridge.accept({ message_id:'incoming', message_type:1, from_user_id:sender,
      item_list:[{ type:1, text_item:{ text:'帮我看一下' } }] });
    return { texts, lookups, files };
  } finally { await bridge.close(); }
}

for (const control of ['NO_REPLY', '本轮处理已结束，没有文本回复。', '   ']) {
  test('verified delegated prompt does not send internal tool-only result: ' + JSON.stringify(control), async () => {
    const { texts, lookups } = await exchange(control);
    assert.deepEqual(texts, []);
    assert.deepEqual(lookups, [['home','rpc-1','channel-bot','owner']]);
  });
}
test('a meaningful question, same-line literal, or final answer with a trailing control line remains visible', async () => {
  for (const [input, output] of [['你指的是哪份文件？','你指的是哪份文件？'], ['代码里的 NO_REPLY 是什么意思？','代码里的 NO_REPLY 是什么意思？'],
      ['已整理清单，请核对价格。\nNO_REPLY', '已整理清单，请核对价格。']]) {
    assert.deepEqual((await exchange(input)).texts, [['owner', output]]);
  }
});
test('missing or foreign dispatch returns an actionable reply to the original sender', async () => {
  for (const sender of ['owner', 'guest']) {
    const { texts, lookups } = await exchange('NO_REPLY', { sender, confirmed: sender === 'guest' });
    assert.equal(texts.length, 1);
    assert.equal(texts[0][0], sender);
    assert.match(texts[0][1], /没有收到可回复的结果/);
    if (sender === 'guest') assert.deepEqual(lookups, []);
  }
});

test('the same verified handoff is announced once, without swallowing business questions or results', async () => {
  const prior = '您好，我已请办公室主任安排测试联系人的专属助理查看最新对话。处理完后会回复到这条微信。';
  assert.deepEqual((await exchange(prior)).texts, []);
  assert.match((await exchange(prior, {confirmed:false})).texts[0][1], /还没有查到这条微信对应的派单记录/);
  assert.deepEqual((await exchange('已交给研发经理处理，结果会回复到这条微信。')).texts, []);
  const question = '已请办公室主任处理。你要查的是哪个联系人？';
  const result = '已请办公室主任处理。审批结果是已通过。';
  for (const value of [question, result]) assert.deepEqual((await exchange(value)).texts, [['owner', value]]);
});

async function resumed(answer, { confirmed = true, reason = 'completed' } = {}) {
  const texts = [], lookups = [];
  let entries = [{ id:'deferred', key:'p2p:owner', sessionId:'home', promptRpcId:'rpc-1', turn:1,
    target:{toUserId:'owner'}, afterSeq:-1, lastSeenEndSeq:-1, status:'pending' }];
  const bridge = new WeixinHarnessBridge({
    api:{ sendText:async ({text}) => texts.push(text) }, baseUrl:'https://fixture.invalid/', token:'fixture',
    botId:'channel-bot', ownerUserId:'owner', state:{
      sessionFor:()=>'home', deferredEntries:()=>entries, putDeferred:async()=>{}, patchDeferred:async()=>{},
      removeDeferred:async id=>{ entries=entries.filter(d=>d.id!==id); },
    },
    harness:{
      rpc:async()=>({ hasMore:false, events:[
        {seq:0,type:'turn/start',data:{turn:1}},
        {seq:1,type:'user/message',data:{turn:1,source:{rpcId:'rpc-1'}}},
        {seq:2,type:'assistant/message',data:{turn:1,step:1,message:{content:[{type:'text',text:answer}]}}},
        {seq:3,type:'turn/end',data:{turn:1,reason}},
      ] }),
      weixinDispatchRecipients(...args) { lookups.push(args); return confirmed ? ['董事长办公室主任'] : []; },
    },
  });
  try { await bridge.waitForIdle(); assert.deepEqual(entries,[]); return { texts, lookups }; }
  finally { await bridge.close(); }
}
test('recovered delegated turn uses the same source-scoped control policy after restart', async () => {
  for (const raw of ['NO_REPLY', '', '`NO_REPLY`', '```text\nNO_REPLY\n```', '已交给办公室主任处理，结果会回复到这条微信。']) {
    const { texts, lookups } = await resumed(raw);
    assert.deepEqual(texts, []);
    assert.ok(lookups.length > 0);
    for (const scope of lookups) assert.deepEqual(scope, ['home', 'rpc-1', 'channel-bot', 'owner']);
  }
  assert.deepEqual((await resumed('这条需要你确认。\nNO_REPLY')).texts, ['这条需要你确认。']);
  assert.match((await resumed('NO_REPLY', {confirmed:false})).texts[0], /没有收到可回复的结果/);
  assert.match((await resumed('NO_REPLY', {reason:'failed'})).texts[0], /失败/);
});

test('an attached result still reaches the original WeChat sender on a tool-only turn', async () => {
  const { OutboundArtifactRegistry } = await import(pathToFileURL(join(pkg,'src/channels/shared/semantic/artifact.mjs')));
  const dir = await mkdtemp(join(tmpdir(), 'weixin-reply-file-'));
  const registry = new OutboundArtifactRegistry(), session = { header:{ id:'home', cwd:dir } };
  const release = registry.openConsumer('home','rpc-1');
  try {
    await writeFile(join(dir,'result.txt'),'fixture');
    registry.observeSessionEvent(session,{ type:'turn/start',data:{turn:1} });
    registry.observeClaimedMessage(session,{source:{rpcId:'rpc-1'}},1);
    registry.commit(await registry.stage({path:'result.txt'}, {agent:{session}}));
    const [artifact] = registry.take('home',1);
    assert.ok(artifact);
    const {texts, files} = await exchange('NO_REPLY', {artifact});
    assert.deepEqual(texts, [['owner','结果文件已生成。']]);
    assert.deepEqual(files, [['owner','result.txt']]);
  } finally { release(); registry.clear(); await rm(dir,{force:true,recursive:true}); }
});

test('native HarnessClient links the same RPC as the actual submission and preserves it on a transferred wait', async () => {
  const { HarnessClient } = await import(pathToFileURL(join(pkg,'src/channels/weixin/harness-client.mjs')));
  let submittedRpc;
  const ids = [];
  class FakeHost extends HarnessClient {
    async ensureRunning() {}
    async rpc(method,_payload,_ms,options) {
      if (method === 'workspace.list') return { archivedSessionIds:[] };
      if (method === 'session.prompt') { submittedRpc = options.rpcId; return {}; }
      assert.equal(method,'session.history');
      return {events:!submittedRpc ? [] : [
        {event:{seq:0,type:'turn/start',data:{turn:1}}},
        {event:{seq:1,type:'user/message',data:{turn:1,source:{rpcId:submittedRpc}}}},
        {event:{seq:2,type:'assistant/message',data:{turn:1,step:1,message:{content:[{type:'text',text:'NO_REPLY'}]}}}},
        {event:{seq:3,type:'turn/end',data:{turn:1,reason:'completed'}}},
      ]};
    }
  }
  const client = new FakeHost({ apiProxy:{}, weixinDispatchRecipients:(...args)=>args });
  const opts = { timeoutMs:1000, onPromptIdentity:(...args)=>ids.push(args) };
  assert.equal(await client.ask('home','test',opts),'NO_REPLY');
  assert.match(submittedRpc,/^weixin-/);
  await client.waitForTransferredReply('home-next',{...opts,promptRpcId:submittedRpc});
  assert.deepEqual(ids,[['home',submittedRpc],['home-next',submittedRpc]]);
  assert.deepEqual(client.weixinDispatchRecipients('home',submittedRpc,'channel-bot','owner'),['home',submittedRpc,'channel-bot','owner']);
});

test('WeChat recognizes all native control spellings and preserves quoted examples', async () => {
  const {weixinAnswerText} = await import(pathToFileURL(join(pkg,'src/channels/weixin/reply-text.mjs')));
  for (const token of ['NO REPLY','no_reply.', '**No_Reply**!', "'no reply'", '"NO_REPLY".',
      '```\nNO_REPLY\n```', '```text\nno reply\n```', 'NO_REPLY\nNO REPLY!', '本轮处理已结束，没有文本回复。\nNO_REPLY']) {
    assert.equal(weixinAnswerText(token),'',token);
  }
  const quoted = '标记示例：\n```text\nNO_REPLY\n```';
  assert.equal(weixinAnswerText(quoted),quoted);
  assert.equal(weixinAnswerText('请使用以下值\n`NO_REPLY`'),'请使用以下值\n`NO_REPLY`');
  assert.equal(weixinAnswerText('已核验。\nno_reply\n\n**NO REPLY**!'),'已核验。');
});

test('a temporary ticket ledger outage preserves direct answers and reports unverified delivery honestly', async () => {
  assert.deepEqual((await exchange('已核对价格。',{offline:true})).texts,[['owner','已核对价格。']]);
  assert.match((await exchange('NO_REPLY',{offline:true})).texts[0][1], /没有收到可回复的结果/);
});

test('a confirmed handoff does not publish narration from the tool frame, live or recovered', async () => {
  const preamble = '您好，我请董事长办公室核对您和某位联系人的最新聊天，看看这轮要不要回、怎么回，不会代发。';
  const postToolReply = '需要核对的是今天还是昨天发来的记录？';
  const turn = 1;
  const makeEvents = (rpc, finalText) => [
    { seq: 0, type: 'turn/start', data: { turn } },
    { seq: 1, type: 'user/message', data: { turn, source: { rpcId: rpc } } },
    { seq: 2, type: 'assistant/message', data: { turn, step: 1, message: { content: [
      { type: 'text', text: preamble }, { type: 'tool-call', id: 'handoff', name: 'bot_send_message' },
    ] } } },
    { seq: 3, type: 'tool/call', data: { turn, step: 1, name: 'bot_send_message', callId: 'handoff' } },
    { seq: 4, type: 'tool/result', data: { turn, step: 1, message: { toolCallId: 'handoff', isError: false } } },
    ...(finalText ? [{ seq: 5, type: 'assistant/message', data: { turn, step: 2, message: { content: [
      { type: 'text', text: finalText },
    ] } } }] : []),
    { seq: 6, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  ];
  const { HarnessClient } = await import(pathToFileURL(join(pkg, 'src/channels/weixin/harness-client.mjs')));
  for (const recover of [false, true]) {
    for (const [dispatched, finalText, expected] of [
      [true, null, []],
      [true, postToolReply, [postToolReply]],
      [false, null, [preamble]],
    ]) {
      let submittedRpc = recover ? 'recovered' : null;
      let entries = recover ? [{ id: 'deferred', key: 'p2p:owner', sessionId: 'home', promptRpcId: submittedRpc, turn,
        target: { toUserId: 'owner' }, afterSeq: -1, lastSeenEndSeq: -1, status: 'pending' }] : [];
      const texts = [];
      class FixtureHost extends HarnessClient {
        async ensureRunning() {}
        async sessionExists() { return true; }
        async rpc(method, _parameters, _timeout, options) {
          if (method === 'workspace.list') return { archivedSessionIds: [] };
          if (method === 'session.prompt') {
            submittedRpc = options.rpcId;
            return {};
          }
          assert.equal(method, 'session.history');
          return { hasMore: false, events: submittedRpc ? makeEvents(submittedRpc, finalText).map(event => ({ event })) : [] };
        }
      }
      const apiProxy = { events: { async *mux(_request, signal) {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      } } };
      const harness = new FixtureHost({ apiProxy,
        weixinDispatchRecipients: (session, rpc, bot, recipient) =>
          dispatched && session === 'home' && rpc === submittedRpc && bot === 'channel-bot' && recipient === 'owner' ? ['董事长办公室主任'] : [] });
      const bridge = new WeixinHarnessBridge({
        accessPolicy: { isPrivileged: () => true }, api: { sendText: async ({ text }) => texts.push(text) },
        baseUrl: 'https://fixture.invalid/', token: 'fixture', botId: 'channel-bot', ownerUserId: 'owner', harness,
        state: { hasSeen: () => false, markSeen: async () => {}, sessionFor: () => 'home',
          deferredEntries: () => entries, putDeferred: async () => {}, patchDeferred: async () => {},
          removeDeferred: async () => { entries = []; } },
      });
      try {
        if (!recover) await bridge.accept({ message_id:'incoming', message_type:1, from_user_id:'owner',
          item_list:[{ type:1, text_item:{ text:'看看怎么回' } }] });
        await bridge.waitForIdle();
        assert.deepEqual(texts, expected, JSON.stringify({ recover, dispatched, finalText }));
        assert.deepEqual(entries, []);
      } finally { await bridge.close(); }
    }
  }
});
