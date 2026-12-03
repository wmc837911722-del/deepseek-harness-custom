import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const { createDesktopClient } = await import(pathToFileURL(join(resolve(process.argv[2]), 'lib/desktop-client.mjs')));

const form = {
  _meta: {
    codex_approval_kind: 'mcp_tool_call',
    connector_id: 'computer-use',
    connector_name: 'Computer Use',
    persist: ['session', 'always'],
    riskLevel: 'low',
    tool_name: 'get_app_state',
    tool_params: { app: 'com.apple.calculator' },
  },
  message: 'Allow Computer Use to use "Calculator"?',
  mode: 'form',
  requestedSchema: { properties: {}, type: 'object' },
};

const worker = `
const rl = require('node:readline').createInterface({input:process.stdin});
const fixture = JSON.parse(process.argv[1]);
let callId;
let n = 0;
const send = (value) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (!message.params.capabilities.elicitation.form) process.exit(2);
    return send({id:message.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'0'}}});
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/call') {
    if (message.params.name !== 'js' || typeof message.params.arguments.code !== 'string') process.exit(3);
    n += 1;
    callId = message.id;
    if (fixture.stall) return;
    if (fixture.request) return send({id:'permission',method:fixture.request,params:fixture.form});
    return send({id:callId,result:{content:[{type:'text',text:String(n)},{type:'image',mimeType:'image/png',data:'AA=='}]}});
  }
  if (message.id === 'permission') {
    const value = message.error?.code ?? message.result;
    return send({id:callId,result:{content:[{type:'text',text:JSON.stringify(value)}]}});
  }
});
`;

function setup(t, fixture, options = {}) {
  let launches = 0;
  const client = createDesktopClient(options, {
    launch() {
      launches += 1;
      return spawn(process.execPath, ['-e', worker, JSON.stringify(fixture)], {
        detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
    },
    requestTimeoutMs: options.requestTimeoutMs ?? 1200,
    toolTimeoutMs: 800,
    stopGraceMs: 30,
  });
  t.after(() => client.close());
  return { client, launches: () => launches };
}

test('lazy startup and serialized official calls preserve the same process and native image blocks', async (t) => {
  const { client, launches } = setup(t, {});
  assert.equal(launches(), 0);
  const [first, next] = await Promise.all([client.call('fixed code', 'Read'), client.call('fixed code', 'Read again')]);
  assert.deepEqual(first, [
    { type: 'text', text: '1' },
    { type: 'image', mimeType: 'image/png', data: 'AA==' },
  ]);
  assert.equal(next[0].text, '2');
  assert.equal(launches(), 1);
});

test('valid official approval can be accepted exactly once and no persistence is returned', async (t) => {
  let approvals = 0;
  const { client } = setup(t, { request: 'elicitation/create', form }, {
    approve: async (params, {signal}) => {
      assert.deepEqual(params, form);
      assert.equal(signal.aborted, false);
      approvals += 1;
      return 'accept';
    },
  });
  const [text] = await client.call('fixed code', 'Read');
  assert.deepEqual(JSON.parse(text.text), { action: 'accept', content: {} });
  assert.equal(approvals, 1);
});

test('invalid approval shape, callback errors, and unknown server requests fail closed', async (t) => {
  let approvals = 0;
  const approve = async () => { approvals += 1; throw new Error('PRIVATE fixture data'); };
  const bad = setup(t, { request: 'elicitation/create', form: { ...form, mode: 'url' } }, { approve }).client;
  const good = setup(t, { request: 'elicitation/create', form }, { approve }).client;
  const unknown = setup(t, { request: 'sampling/createMessage', form }, { approve }).client;
  const [a, b, c] = await Promise.all([bad, good, unknown].map((x) => x.call('fixed code', 'Read')));
  assert.deepEqual(a[0], { type: 'text', text: '{"action":"decline"}' });
  assert.deepEqual(b[0], a[0]);
  assert.deepEqual(c[0], { type: 'text', text: '-32601' });
  assert.equal(approvals, 1);
});

test('operation cancellation bounds approval and prevents another call from restarting a closed client', async (t) => {
  const abort = new AbortController();
  let entered;
  const approvalReady = new Promise((resolve) => { entered = resolve; });
  let approvalAbort;
  const approvalCancelled = new Promise((resolve) => { approvalAbort = resolve; });
  const { client, launches } = setup(t, { request: 'elicitation/create', form }, {
    approve: async (_params, { signal }) => {
      signal.addEventListener('abort', approvalAbort, { once: true });
      entered();
      return new Promise(() => {});
    },
  });
  const pending = client.call('fixed code', 'Read', { signal: abort.signal });
  await approvalReady;
  abort.abort();
  await Promise.all([assert.rejects(pending, /cancel/i), approvalCancelled]);
  await assert.rejects(client.call('fixed code', 'Read again'), /closed/i);
  assert.equal(launches(), 1);
});

test('operation timeout shuts down a stalled child and rejects queued calls', async (t) => {
  const { client, launches } = setup(t, { stall: true }, { requestTimeoutMs: 240 });
  await Promise.all([
    assert.rejects(client.call('fixed code', 'Read'), /timed out/i),
    assert.rejects(client.call('fixed code', 'Read again'), /closed/i),
  ]);
  assert.equal(launches(), 1);
});

test('a session abort closes a client even after the same signal was used for a finished operation', async (t) => {
  const session = new AbortController();
  const { client } = setup(t, {}, { signal: session.signal });
  await client.call('fixed code', 'Read', { signal: session.signal });
  session.abort();
  await assert.rejects(client.call('fixed code', 'Read again'), /closed/i);
});
