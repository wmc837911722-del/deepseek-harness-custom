const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function BotWorkPreview(';
const context = { window: { __ModuleLoader__: { load(entry) { context.entry = entry; } } } };
const exportHelper = '    globalThis.watchNativeWork = typeof watchNativeWork === "function" ? watchNativeWork : null;\n';
runInNewContext(source.replace(marker, exportHelper + marker), context);
context.entry.factory((id) => {
  if (id === 'react') return { createElement() {}, useEffect() {}, useRef() {}, useState() {} };
  throw new Error('Optional module omitted');
});
const watchNativeWork = context.watchNativeWork;
const png = { attachmentId: 'approved-image', mediaType: 'image/png', width: 253, height: 335, bytes: 1323 };
const picture = { type: 'image', attachment: png };
const tool = 'codex_desktop_use';
function appendFixture() {
  let seq = 0;
  const event = (type, data) => ({ type: 'event', event: { type, data, seq: ++seq, time: Date.now() } });
  return {
    event,
    start: (turn) => event('turn/start', { turn }),
    end: (turn) => event('turn/end', { turn }),
    call: (id, turn, app = 'com.apple.calculator', name = tool) => event('tool/call', { callId: id, name, turn, step: 1, arguments: JSON.stringify({ app }) }),
    ask: (id) => event('approval/asked', { id: `ask-${id}`, callId: id, toolName: tool }),
    grant: (id, outcome = 'allowed-once') => event('approval/decided', { id: `ask-${id}`, outcome }),
    result: (id, turn, content = [picture], isError = false) => event('tool/result', { turn, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, isError, content } }),
  };
}
function feed(initial = []) {
  let value = { entries: initial, revision: 1, change: { kind: 'replace', entries: initial } };
  const subscribers = new Set();
  function publish(kind, change, full) {
    value = { entries: full, revision: value.revision + 1, change: { kind, entries: change } };
    for (const notify of subscribers) notify();
  }
  return {
    getSnapshot: () => value,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    append(...entries) { publish('append', entries, [...value.entries, ...entries]); },
    replace(...entries) { publish('replace', entries, entries); },
    prepend(...entries) { publish('prepend', entries, [...entries, ...value.entries]); },
  };
}

test('shows future allowed Calculator results from the active turn but no completed history', () => {
  assert.equal(typeof watchNativeWork, 'function');
  const e = appendFixture();
  const source = feed([
    e.start(1), e.call('old', 1), e.ask('old'), e.grant('old'), e.result('old', 1), e.end(1),
    e.start(2), e.call('live', 2, 'COM.Apple.Calculator'), e.ask('live'), e.grant('live'),
  ]);
  const seen = [];
  const stop = watchNativeWork(source, () => true, (attachment) => seen.push(attachment.attachmentId), () => {});
  assert.deepEqual(seen, []);
  source.append(e.result('live', 2));
  assert.deepEqual(seen, ['approved-image']);
  stop();
  source.append(e.call('after-close', 2), e.ask('after-close'), e.grant('after-close'), e.result('after-close', 2));
  assert.deepEqual(seen, ['approved-image']);
});

test('ignores unapproved, rejected, unrelated, malformed and non-Calculator results', () => {
  assert.equal(typeof watchNativeWork, 'function');
  const e = appendFixture();
  const source = feed([e.start(1)]);
  const seen = [];
  let belongsToBot = true;
  watchNativeWork(source, () => belongsToBot, (attachment) => seen.push(attachment), () => {});
  source.append(e.call('no-grant', 1), e.result('no-grant', 1));
  source.append(e.call('rejected', 1), e.ask('rejected'), e.grant('rejected', 'rejected'), e.result('rejected', 1));
  source.append(e.call('browser', 1, 'com.google.Chrome'), e.ask('browser'), e.grant('browser'), e.result('browser', 1));
  source.append(e.call('non-tool', 1, 'com.apple.calculator', 'other_tool'), e.ask('non-tool'), e.grant('non-tool'), e.result('non-tool', 1));
  source.append(e.call('personal', 1, 'com.tencent.xinWeChat'), e.ask('personal'), e.grant('personal'), e.result('personal', 1));
  source.append(e.call('block', 1), e.ask('block'), e.grant('block'), e.result('block', 1, [picture, picture]));
  source.append(e.call('error', 1), e.ask('error'), e.grant('error'), e.result('error', 1, [picture], true));
  source.append(e.call('other-turn', 1), e.ask('other-turn'), e.grant('other-turn'), e.result('other-turn', 2));
  belongsToBot = false;
  source.append(e.call('moved', 1), e.ask('moved'), e.grant('moved'), e.result('moved', 1));
  assert.deepEqual(seen, []);
});

test('reconnect, older pages and a finished turn never replay a frame', () => {
  assert.equal(typeof watchNativeWork, 'function');
  const e = appendFixture();
  const source = feed([e.start(1)]);
  const seen = [];
  let clears = 0;
  watchNativeWork(source, () => true, (attachment) => seen.push(attachment), () => { clears++; });
  source.prepend(e.call('older', 1), e.ask('older'), e.grant('older'), e.result('older', 1));
  source.replace(e.start(2), e.call('replay', 2), e.ask('replay'), e.grant('replay'), e.result('replay', 2));
  source.append(e.call('closed', 2), e.ask('closed'), e.grant('closed'), e.end(2), e.result('closed', 2));
  assert.ok(clears > 0);
  assert.deepEqual(seen, []);
});
