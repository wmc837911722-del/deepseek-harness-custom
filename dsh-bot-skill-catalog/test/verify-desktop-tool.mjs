import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const pkg = resolve(process.argv[2]);
const { desktopTool, desktopOperatorOf } = await import(pathToFileURL(join(pkg, 'lib/desktop-operator.mjs')));
const desk = { id: 'bot-desk', team: 'it', role: 'bot', lead: true };
const staff = { id: 'bot-staff', team: 'it', role: 'bot' };
const candidates = [desk, staff];
const app = 'com.apple.calculator';
const form = { mode: 'form', requestedSchema: { type: 'object', properties: {} }, _meta: {
  codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use',
  tool_name: 'get_app_state', tool_params: { app }
} };

test('the desktop capability follows a private exact bot ID and a formal unique lead', () => {
  const folder = mkdtempSync(join(tmpdir(), 'desktop-id-test-'));
  try {
    const path = join(folder, 'desktop-operator.json');
    assert.equal(desktopOperatorOf(folder, candidates), undefined);
    writeFileSync(path, JSON.stringify({ version: 1, botId: desk.id }), { mode: 0o600 });
    assert.equal(desktopOperatorOf(folder, candidates), desk);
    assert.equal(desktopOperatorOf(folder, [desk, { ...staff, lead: true }]), undefined);
    chmodSync(path, 0o644);
    assert.equal(desktopOperatorOf(folder, candidates), undefined);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

function fixture({ allow = true, request = form, nativeAsks = true, changed = false, verifyFails = false } = {}) {
  const calls = [], approvals = [], closes = [];
  let observed = 0, mutated = false;
  const fixtureAgent = { session: { id: 'home-desk' } };
  const exec = { agent: fixtureAgent, callId: 'call-1', signal: new AbortController().signal };
  const tool = desktopTool({
    authorized: current => current.agent === fixtureAgent,
    requestApproval: async (current, reason) => {
      assert.equal(current, exec);
      approvals.push(reason);
      return allow;
    },
    createClient({ approve }) {
      return {
        async call(code) {
          calls.push(code);
          const toolName = code.includes('app.click') ? 'click'
            : code.includes('app.typeText') ? 'type_text' : 'get_app_state';
          const nativeForm = { ...request, _meta: { ...request._meta, tool_name: toolName } };
          if (nativeAsks && await approve(nativeForm) !== 'accept') {
            throw new Error('Computer Use was not approved');
          }
          if (toolName !== 'get_app_state') mutated = true;
          if (code.includes('getAXStateAndScreenshot')) {
            if (verifyFails && mutated) throw new Error('window unavailable after input');
            observed++;
          }
          return [{ type: 'text', text: changed && observed > 1 ? 'Different window' : 'Native calculator fixture' }];
        },
        close() { closes.push(true); }
      };
    },
  });
  return { tool, exec, calls, approvals, closes };
}

test('other Bots cannot run the desktop executor, and malformed arguments cannot launch it', async () => {
  const { tool, calls, exec } = fixture();
  await assert.rejects(tool.execute({ app, action: 'observe' }, {...exec, agent: {}}), /桌面操作负责人/);
  await assert.rejects(tool.execute({ app: 'com.tencent.XinWeChat', action: 'observe' }, exec), /微信/);
  await assert.rejects(tool.execute({ app: '../Calculator', action: 'observe' }, exec), /bundle ID/);
  await assert.rejects(tool.execute({ app, action: 'click', x: 4 }, exec), /x 和 y/);
  assert.deepEqual(calls, []);
});

const observationId = async ({tool, exec}) => {
  const result = await tool.execute({ app, action: 'observe' }, exec);
  return result.content.at(-1).text.split('Observation ID: ')[1];
};

test('native decline stops before reading or input and a different app cannot borrow approval', async () => {
  const { tool, calls, approvals, closes, exec } = fixture({allow: false});
  await assert.rejects(tool.execute({ app, action: 'observe' }, exec), /授权/);
  assert.equal(calls.length, 1);
  assert.equal(approvals.length, 1);
  assert.match(approvals[0], /com.apple.calculator.*查看/);
  assert.equal(closes.length, 1);
  const other = fixture({ request: { ...form, _meta: {...form._meta, tool_params: {app: 'com.apple.finder'} } } });
  await assert.rejects(other.tool.execute({ app, action: 'observe' }, other.exec), /授权/);
  assert.equal(other.approvals.length, 0);
});

test('one user approval covers exact native read, input, and read forms for one action', async () => {
  const run = fixture();
  const { tool, calls, approvals, closes, exec } = run;
  const observation = await observationId(run);
  await assert.rejects(tool.execute({ app, action: 'click', observation, index: 2 }, exec), /预期效果/);
  const result = await tool.execute({ app, action: 'click', observation, purpose: '查看计算结果', index: 2 }, exec);
  assert.equal(calls.length, 6);
  assert.match(calls[4], /await app\.click\(2\)/);
  assert.match(calls[5], /getAXStateAndScreenshot/);
  assert.equal(result.content[0].text, 'Native calculator fixture');
  assert.match(approvals[1], /com.apple.calculator.*点按.*查看计算结果/);
  assert.equal(approvals.length, 2);
  assert.equal(closes.length, 2);
});

test('already authorized app still requires consent for input and program text stays a literal', async () => {
  const run = fixture({nativeAsks: false});
  const { tool, calls, approvals, exec } = run;
  const observation = await observationId(run);
  const input = 'hi"); globalThis.unsafe = "bad';
  await tool.execute({ app, action: 'type', observation, purpose: '输入测试数据', text: input }, exec);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].includes(input), false);
  assert.ok(calls[4].includes(JSON.stringify(input)));
  assert.match(calls[4], /await app\.typeText\(/);
});

test('stale controls and stale approval are never used on a changed window', async () => {
  const run = fixture({changed: true});
  const { tool, calls, exec } = run;
  const observation = await observationId(run);
  const action = { app, action: 'click', observation, purpose: '查看计算结果', index: 2 };
  const result = await tool.execute(action, exec);
  assert.match(result.content.at(-1).text, /没有执行操作/);
  assert.ok(calls.every(code => !code.includes('app.click')));
  await assert.rejects(tool.execute(action, exec), /最新的界面观察标识/);
});

test('failed verification after input consumes observation and reports the unknown outcome', async () => {
  const run = fixture({verifyFails: true});
  const { tool, calls, exec } = run;
  const observation = await observationId(run);
  const action = { app, action: 'click', observation, purpose: '查看计算结果', index: 2 };
  await assert.rejects(tool.execute(action, exec), /已接收操作.*结果未能核验/);
  await assert.rejects(tool.execute(action, exec), /最新的界面观察标识/);
  assert.equal(calls.filter(code => code.includes('app.click')).length, 1);
});
