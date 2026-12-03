import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const pkg = resolve(process.argv[2]);
const { SCREENSHOT_TOOL, screenshotInput, desktopTool } = await import(pathToFileURL(join(pkg, 'lib/desktop-operator.mjs')));
const app = 'com.apple.calculator';
const caller = { session: { id: 'fixture-bot-session' } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLMsAAAAASUVORK5CYII=';
const image = { type: 'image', mimeType: 'image/png', data: png };
const nativeForm = (target, tool = 'get_app_state') => ({
  mode: 'form', requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', tool_name: tool, tool_params: { app: target } },
});

function fixture({ allowed = true, nativeTarget = app, nativeTool, twice = false, beforeDecision, beforeImage, response = [image], authorize } = {}) {
  const calls = [], decisions = [], nativeDecisions = [];
  let connected = 0;
  let closed = 0;
  const abort = new AbortController();
  const exec = { agent: caller, callId: 'screenshot-fixture', signal: abort.signal };
  const tool = desktopTool({
    authorized: current => current.agent === caller,
    requestApproval: async () => true,
    authorizedCapture: authorize ?? ((current, target) => current.agent === caller && target === app),
    requestCaptureApproval: async (current, reason, signal, target) => {
      decisions.push([current, reason, target]);
      await beforeDecision?.(signal);
      return allowed;
    },
    createClient({ approve }) {
      connected++;
      return {
        async call(code) {
          calls.push(code);
          if (nativeTarget !== null) {
            nativeDecisions.push(await approve(nativeForm(nativeTarget, nativeTool)));
            if (twice) nativeDecisions.push(await approve(nativeForm(nativeTarget, nativeTool)));
          }
          if (!code.includes('getAXStateAndScreenshot')) return [];
          beforeImage?.();
          return response;
        },
        async close() { closed++; },
      };
    },
  });
  return { tool, exec, abort, calls, decisions, nativeDecisions, get connected() { return connected; }, get closed() { return closed; } };
}

test('the screenshot schema lets the model supply only the exact application identifier', () => {
  assert.equal(SCREENSHOT_TOOL, 'codex_desktop_screenshot');
  assert.deepEqual(screenshotInput.required, ['app']);
  assert.deepEqual(Object.keys(screenshotInput.properties), ['app']);
  assert.equal(screenshotInput.additionalProperties, false);
});

test('one independently authorized, exact-app observation yields only a sanitized screenshot', async () => {
  const run = fixture({ response: [{ type: 'text', text: 'AX tree and Observation ID' }, { ...image, unknown: 'drop' }] });
  const result = await run.tool.capture({ app }, run.exec);
  assert.deepEqual(result, { content: [image] });
  assert.equal(run.decisions.length, 1);
  assert.equal(run.decisions[0][0], run.exec);
  assert.match(run.decisions[0][1], /com\.apple\.calculator.*交给此任务使用的模型/);
  assert.equal(run.decisions[0][2], app);
  assert.deepEqual(run.nativeDecisions, ['accept', 'accept']);
  assert.deepEqual(run.calls, ['let app = await cua.getApp("com.apple.calculator");', 'await app.getAXStateAndScreenshot({disableDiffing:true});']);
  assert.equal(run.closed, 1);
  await assert.rejects(run.tool.execute({ app, action: 'click', observation: 'made-up', index: 1 }, run.exec), /观察/);
});

test('calling a permitted app still needs the independent authorization when native has no prompt', async () => {
  const yes = fixture({ nativeTarget: null });
  await yes.tool.capture({ app }, yes.exec);
  assert.equal(yes.decisions.length, 1);
  const no = fixture({ allowed: false, nativeTarget: null });
  await assert.rejects(no.tool.capture({ app }, no.exec), /授权/);
  assert.equal(no.connected, 0);
  assert.deepEqual(no.calls, []);
});

test('rejects private WeChat and extra input arguments before authorizing or contacting the runtime', async () => {
  const run = fixture({ authorize: () => true });
  await assert.rejects(run.tool.capture({ app: 'com.tencent.WeChAt' }, run.exec), /微信/);
  await assert.rejects(run.tool.capture({ app: 'com.tencent.XinWeChat' }, run.exec), /微信/);
  await assert.rejects(run.tool.capture({ app: 'com.tencent.WeiXin' }, run.exec), /微信/);
  await assert.rejects(run.tool.capture({ app, action: 'click' }, run.exec), /app|截图/);
  const scoped = fixture();
  await assert.rejects(scoped.tool.capture({ app: 'com.google.Chrome' }, scoped.exec), /授权/);
  assert.equal(run.connected + scoped.connected, 0);
  assert.equal(run.decisions.length + scoped.decisions.length, 0);
});

test('fails closed for an unexpected app, mutation, or duplicate native approval', async () => {
  for (const options of [{ nativeTarget: 'com.apple.finder' }, { nativeTarget: 42 }, { nativeTool: 'click' }, { twice: true }]) {
    const run = fixture(options);
    await assert.rejects(run.tool.capture({ app }, run.exec), /授权/);
    assert.ok(run.nativeDecisions.includes('decline'));
    assert.equal(run.closed, 1);
    assert.equal(run.calls.length, 1);
  }
});

test('cancelled and no-longer-authorized requests cannot start a runtime', async () => {
  const cancelled = fixture({ beforeDecision: () => cancelled.abort.abort(new Error('synthetic cancel')) });
  await assert.rejects(cancelled.tool.capture({ app }, cancelled.exec), /synthetic cancel/);
  assert.equal(cancelled.connected, 0);
  let allowed = true;
  const changed = fixture({ authorize: () => allowed, beforeDecision: () => { allowed = false; } });
  await assert.rejects(changed.tool.capture({ app }, changed.exec), /授权/);
  assert.equal(changed.connected, 0);
});

test('discard pixels if the task is cancelled or permission is withdrawn during capture', async () => {
  const cancelled = fixture({ beforeImage: () => cancelled.abort.abort(new Error('synthetic cancel')) });
  await assert.rejects(cancelled.tool.capture({ app }, cancelled.exec), /synthetic cancel/);
  assert.equal(cancelled.closed, 1);
  let allowed = true;
  const changed = fixture({ authorize: () => allowed, beforeImage: () => { allowed = false; } });
  await assert.rejects(changed.tool.capture({ app }, changed.exec), /授权/);
  assert.equal(changed.closed, 1);
});

test('drops non-image, multiple-image, and falsely identified screen results', async () => {
  const invalid = [
    [{ type: 'text', text: 'error containing sensitive fake text' }],
    [image, image],
    [{ ...image, mimeType: 'image/gif' }],
    [{ ...image, data: 'bm90LWFuLWltYWdl' }],
    [{ ...image, data: png + '?' }],
  ];
  for (const response of invalid) {
    const run = fixture({ response });
    await assert.rejects(run.tool.capture({ app }, run.exec), /截图/);
    assert.equal(run.closed, 1);
  }
});

test('screenshot and full desktop operations share one busy slot and release it on completion', async () => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const run = fixture({ beforeDecision: () => gate });
  const captured = run.tool.capture({ app }, run.exec);
  await assert.rejects(run.tool.execute({ app, action: 'observe' }, run.exec), /正在处理/);
  await assert.rejects(run.tool.capture({ app }, run.exec), /正在处理/);
  finish();
  await captured;
  assert.equal(run.closed, 1);
  await run.tool.execute({ app, action: 'observe' }, run.exec);
  assert.equal(run.closed, 2);
});
