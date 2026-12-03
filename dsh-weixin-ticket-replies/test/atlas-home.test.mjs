import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const pkg = process.env.DSH_IM_PACKAGE || join(homedir(), '.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im');
const moduleUrl = path => pathToFileURL(join(pkg, 'src/channels', path));
const { resolveWeixinAtlasHome } = await import(moduleUrl('weixin/atlas-home.mjs'));
const { WeixinStateStore } = await import(moduleUrl('weixin/state-store.mjs'));
const { WeixinHarnessBridge } = await import(moduleUrl('weixin/weixin-bridge.mjs'));
const { askInWorkspaceSession } = await import(moduleUrl('shared/workspace-session.mjs'));
const { messageDiagnosticError } = await import(moduleUrl('shared/connection-error.mjs'));
const { createBindingAnnouncer } = await import(pathToFileURL(join(pkg, 'plugin-src/host/channels/shared/binding-events.mjs')));
const owner = 'fixture', key = `p2p:${owner}`;

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'wx-atlas-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, 'work');
  await mkdir(join(home, 'cache/bots'), { recursive: true });
  await mkdir(join(home, 'storages'));
  const save = (name, value) => writeFile(join(home, name), JSON.stringify(value));
  const file = join(home, 'state.json');
  const state = await new WeixinStateStore(file).load();
  await state.setSession(key, 'old');
  const harness = { currentConversationWorkspace: () => workspace };
  async function publish({ current = 'new', topic = current, history = ['old'], archived = ['old'],
    rooms = [{ path: workspace, sessionIds: ['old', current] }], handle = 'fixture-primary', botId = 'primary' } = {}) {
    await Promise.all([
      save('cache/bots/bots.json', { bots: [{ id: botId, role: 'primary', handle, name: '总经理', sessionId: current }] }),
      save('cache/bots/topics.json', { bots: { [botId]: { current: { sessionId: topic },
        history: history.map(sessionId => ({ sessionId, endedAt: 1234, reason: 'idle' })) } } }),
      save('storages/workspace.json', { global: { archivedSessionIds: archived },
        tables: { workspaces: Object.fromEntries(rooms.map((room, i) => [i, room])) } }),
    ]);
  }
  await publish();
  const resolveHome = (overrides = {}) => resolveWeixinAtlasHome({ state, harness, key, ownerUserId: owner, home, ...overrides });
  return { state, file, home, harness, publish, resolveHome, workspace };
}

test('existing owner binding follows the confirmed archived topic and survives restart and history eviction', async t => {
  const f = await setup(t);
  assert.equal(await f.resolveHome(), 'new');
  assert.equal(f.state.sessionFor(key), 'new');
  assert.equal(f.state.atlasHomeFor(key), 'primary');
  assert.ok(f.state.snapshot().rings[key]);
  const restarted = await new WeixinStateStore(f.file).load();
  await f.publish({ current: 'latest', archived: ['old', 'new'], history: [] });
  assert.equal(await f.resolveHome({ state: restarted }), 'latest');
  assert.equal(restarted.sessionFor(key), 'latest');
});

test('current home enrollment survives more than 50 rotations, and manual selection removes enrollment', async t => {
  const f = await setup(t);
  await f.publish({ current: 'old', history: [], archived: [] });
  assert.equal(await f.resolveHome(), 'old');
  await f.publish({ archived: ['old'], history: [] });
  assert.equal(await f.resolveHome(), 'new');
  await f.state.setSession(key, 'ordinary');
  assert.equal(f.state.atlasHomeFor(key), null);
  await f.publish({ current: 'latest', history: [], archived: ['ordinary', 'new'] });
  assert.equal(await f.resolveHome(), null);
  assert.equal(f.state.sessionFor(key), 'ordinary');
  await f.state.clearSession(key);
  assert.equal(await f.resolveHome(), null);
});

test('other private chats, another bot, unrelated sessions, and another workspace are left alone', async t => {
  const f = await setup(t);
  await f.state.setSession('p2p:someone-else', 'old');
  assert.equal(await f.resolveHome({ key: 'p2p:someone-else' }), null);
  await f.publish({ botId: 'unrelated', history: [] });
  assert.equal(await f.resolveHome(), null);
  await f.publish({ rooms: [{ path: '/different', sessionIds: ['new'] }] });
  assert.equal(await f.resolveHome(), null);
  await f.publish({ rooms: [{ path: f.workspace, sessionIds: [] }] });
  assert.equal(await f.resolveHome(), null);
  await f.publish({ history: [], archived: ['old'] });
  assert.equal(await f.resolveHome(), null);
  assert.equal(f.state.sessionFor(key), 'old');
});

test('the explicit owner choice enrolls a newly named primary and follows its rotations', async t => {
  const f = await setup(t);
  await f.state.setSession(key, 'fresh');
  await f.publish({ botId: 'created-primary', handle: 'new-manager', current: 'fresh', history: [], archived: ['old'] });
  assert.equal(await f.resolveHome(), 'fresh');
  assert.equal(f.state.atlasHomeFor(key), 'created-primary');
  const reopened = await new WeixinStateStore(f.file).load();
  await f.publish({ botId: 'created-primary', handle: 'renamed-manager', current: 'latest', history: [], archived: ['old', 'fresh'] });
  assert.equal(await f.resolveHome({ state: reopened }), 'latest');
  assert.equal(reopened.atlasHomeFor(key), 'created-primary');
});

test('a changed primary cannot inherit another enrolled Bot solely from topic history', async t => {
  const f = await setup(t);
  await f.resolveHome();
  await f.publish({ botId: 'unrelated', current: 'latest', history: ['new'], archived: ['old', 'new'] });
  assert.equal(await f.resolveHome(), null);
  assert.equal(f.state.atlasHomeFor(key), 'primary');
  assert.equal(f.state.sessionFor(key), 'new');
});

test('partial rotation cannot prematurely move the owner to a provisional or archived destination', async t => {
  const f = await setup(t);
  await f.publish({ topic: 'old' });
  assert.equal(await f.resolveHome(), 'old');
  await f.publish({ archived: ['old', 'new'] });
  assert.equal(await f.resolveHome(), 'old');
  assert.equal(f.state.sessionFor(key), 'old');
});

test('topic rotation still follows the new published home when archiving the previous one failed', async t => {
  const f = await setup(t);
  await f.publish({ archived: [] });
  assert.equal(await f.resolveHome(), 'new');
  assert.equal(f.state.sessionFor(key), 'new');
});

test('the production announcer preserves compare-and-set, stamps, and silent ring repair', async t => {
  const f = await setup(t);
  const events = [];
  const announcer = createBindingAnnouncer({ channel: 'weixin', emit: (event, payload) => events.push([event, payload.sessionId]) });
  announcer.wrap('fixture-bot', f.state);
  assert.equal(await f.resolveHome(), 'new');
  assert.deepEqual(events, [['dsh-im/session-unbind', 'old'], ['dsh-im/session-pre-bind', 'new']]);
  events.length = 0;
  assert.equal(await f.state.setSession(key, 'wrong', { expectedSessionId: 'old', atlasBotId: 'primary' }), false);
  assert.equal(f.state.atlasHomeFor(key), 'primary');
  const ring = f.state.ringFor(key);
  await f.state.dropSessionRing(key, ring.entries[0].n);
  assert.equal(await f.resolveHome(), 'new');
  const reloaded = await new WeixinStateStore(f.file).load();
  const repaired = reloaded.ringFor(key);
  assert.equal(repaired.visits[repaired.visitIndex], repaired.entries.find(item => item.sessionId === 'new').n);
  assert.equal(reloaded.atlasHomeFor(key), 'primary');
  assert.deepEqual(events, []);
});

test('a failed atomic route write leaves the old persisted state intact and retries successfully', async t => {
  const f = await setup(t);
  await mkdir(`${f.file}.tmp`);
  await assert.rejects(f.resolveHome());
  const old = await new WeixinStateStore(f.file).load();
  assert.equal(old.sessionFor(key), 'old');
  assert.equal(old.atlasHomeFor(key), null);
  assert.equal(old.ringFor(key), null);
  await rm(`${f.file}.tmp`, { recursive: true });
  assert.equal(await f.resolveHome(), 'new');
  const reloaded = await new WeixinStateStore(f.file).load();
  const ring = reloaded.ringFor(key);
  assert.equal(reloaded.sessionFor(key), 'new');
  assert.equal(reloaded.atlasHomeFor(key), 'primary');
  assert.equal(ring.visits[ring.visitIndex], ring.entries.find(item => item.sessionId === 'new').n);
});

test('the store rejects stale reassignment and clears enrolled identities with their sessions', async t => {
  const f = await setup(t);
  await f.resolveHome();
  assert.equal(await f.state.setSession(key, 'newer', { expectedSessionId: 'old', atlasBotId: 'primary' }), false);
  assert.equal(f.state.sessionFor(key), 'new');
  await f.state.clearSessions();
  assert.equal(f.state.atlasHomeFor(key), null);
  assert.equal((await new WeixinStateStore(f.file).load()).atlasHomeFor(key), null);
});

test('normal WeChat ingress submits once on the current home, including duplicate delivery', async t => {
  const f = await setup(t);
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = f.home;
  t.after(() => { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; });
  const asked = [], sent = [];
  const bridge = new WeixinHarnessBridge({
    state: f.state, token: 'fixture', ownerUserId: owner, baseUrl: 'https://example.invalid',
    api: { sendText: async ({ text }) => { sent.push(text); } },
    harness: { ...f.harness, sessionExists: async () => true,
      ask: async (session, text) => { asked.push([session, text]); return '完成'; } },
  });
  const msg = { message_id: 'in-01', message_type: 1, from_user_id: owner,
    item_list: [{ type: 1, text_item: { text: '查看需求' } }] };
  await Promise.all([bridge.accept(msg), bridge.accept(msg)]);
  await bridge.waitForIdle();
  assert.deepEqual(asked, [['new', '查看需求']]);
  assert.deepEqual(sent, ['完成']);
});

test('an explicitly configured native DS Bot binding always wins', async t => {
  const f = await setup(t);
  let fallback = 0;
  const result = await askInWorkspaceSession({ key, state: f.state, text: '问',
    harness: { resolveDsBotSession: async () => 'native', sessionExists: async () => true, ask: async id => id },
    resolveBotHome: async () => { fallback++; return f.resolveHome(); } });
  assert.equal(result.sessionId, 'native');
  assert.equal(fallback, 0);
});

for (const submissionState of ['not-submitted', 'unknown', 'accepted']) {
  test(`rotation during ask with submission state ${submissionState}`, async t => {
    const f = await setup(t);
    await f.publish({ current: 'old', archived: [], history: [] });
    const calls = [];
    const request = askInWorkspaceSession({ key, state: f.state, text: '问', resolveBotHome: f.resolveHome,
      harness: { sessionExists: async () => true, ask: async id => {
        calls.push(id);
        if (id === 'new') return 'done';
        await f.publish();
        throw messageDiagnosticError(Object.assign(new Error('archived'), { code: 'session-archived' }), { submissionState });
      } } });
    if (submissionState === 'not-submitted') {
      assert.equal((await request).answer, 'done');
      assert.deepEqual(calls, ['old', 'new']);
    } else {
      await assert.rejects(request, { code: 'session-archived' });
      assert.deepEqual(calls, ['old']);
    }
  });
}
