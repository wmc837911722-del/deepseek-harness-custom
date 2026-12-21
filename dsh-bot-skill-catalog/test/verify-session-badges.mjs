import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

// A small renderer fixture. Count state updates and changed React external-store snapshots,
// not DOM commits. Pass an optional previous package directory for the same idle trace.
function renderer(pkg, request) {
  const timers = new Map();
  const cleanup = [];
  const requests = [];
  let updates = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => { updates++; }],
    useEffect(fn) { cleanup.push(fn()); },
    useSyncExternalStore(subscribe, read) {
      let last = read();
      cleanup.push(subscribe(() => {
        const next = read();
        if (!Object.is(last, next)) updates++;
        last = next;
      }));
      return last;
    },
  };
  const context = {
    window: { __ModuleLoader__: { load({ factory }) { factory((id) => id === 'react' ? react : null); } } },
    document: { visibilityState: 'visible' },
    setInterval(fn, ms) { assert.ok(!timers.has(ms)); timers.set(ms, fn); return ms; },
    clearInterval(ms) { timers.delete(ms); },
    async fetch(path) {
      const json = JSON.stringify(await request(path));
      requests.push({ path, bytes: Buffer.byteLength(json) });
      return { ok: true, json: () => JSON.parse(json) };
    },
  };
  const marker = '    function SessionBadge(props) {';
  const source = readFileSync(join(pkg, 'client.js'), 'utf8');
  runInNewContext(source.replace(marker,
    '    globalThis.ui = { SessionRowAvatar, SessionBadge, store, subscribe, refreshState };\n' + marker), context);
  return {
    ...context.ui, timers, requests, document: context.document,
    updates: () => updates,
    close() { for (const off of cleanup) off?.(); assert.equal(timers.size, 0); },
  };
}

async function idle(pkg, request) {
  const ui = renderer(pkg, request);
  for (let i = 0; i < 24; i++) ui.SessionRowAvatar({ sessionId: 'home-' + i });
  ui.SessionBadge({ sessionId: 'home-0' });
  await ui.store.inflight;
  const initial = ui.updates();
  ui.requests.length = 0;
  for (let tick = 0; tick < 12; tick++) {
    ui.timers.get(5000)();
    await ui.store.inflight;
  }
  const report = {
    requests: ui.requests.length,
    full: ui.requests.filter(r => r.path === '/__dsh_bots/state').length,
    bytes: ui.requests.reduce((n, r) => n + r.bytes, 0),
    updates: ui.updates() - initial,
  };
  return { ui, report };
}

const pkg = process.argv[2];
const home = mkdtempSync(join(tmpdir(), 'bots-badges-'));
process.env.HOME = process.env.USERPROFILE = process.env.DSH_HOME = home;
globalThis.fetch = async () => { throw new Error('Network disabled'); };
try {
  const cache = join(home, 'cache', 'bots');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'seeded'), '');
  const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
  let scans = 0;
  const services = { agents: new Map(), skills: { list() { scans++; return []; } } };
  const api = apply({ get: key => services[key], on() {}, effect() {} }, {}, { prices: false, sweep: false, setTimeout: () => 0 });
  const request = path => api.request('GET', path);
  const bots = Array.from({ length: 12 }, (_, i) => api.store.save({
    name: 'Fixture ' + i, handle: 'bot-' + i, sessionId: 'home-' + i,
    skills: [{ name: 'fixture', source: 'own', content: 'x'.repeat(8192) }],
  }));
  const task = api.tickets.create({ botId: bots[0].id, title: 'Fixture task' });
  api.tickets.start(task.id);
  const missing = api.tickets.create({ botId: 'deleted', title: 'Dangling task' });
  api.tickets.start(missing.id);
  const compact = await request('/state?view=badges');
  assert.equal(scans, 0);
  assert.equal(compact.sessionMap['ticket-' + task.id], bots[0].id);
  assert.equal(compact.sessionMap['ticket-' + missing.id], undefined);
  assert.deepEqual(Object.keys(compact).sort(), ['at', 'bots', 'rotatedAt', 'sessionMap']);
  for (const bot of compact.bots) assert.deepEqual(Object.keys(bot).sort(), ['avatar', 'handle', 'id', 'name', 'role', 'status']);
  const { ui, report } = await idle(pkg, request);
  assert.equal(scans, 0);
  assert.equal(ui.store.state, null);
  assert.equal(ui.timers.size, 1);
  assert.equal(report.requests, 12);
  assert.equal(report.full, 0);
  assert.equal(report.updates, 0);
  const full = await request('/state');
  assert.deepEqual(full.sessionMap, compact.sessionMap);
  assert.equal(full.ticketMap['ticket-' + task.id], task.id);
  assert.equal(full.bots[0].skills[0].content.length, 8192);
  assert.ok(report.bytes < 12 * Buffer.byteLength(JSON.stringify(full)) / 10);
  console.log('Idle badge trace, 12 polls', report);
  if (process.argv[3]) {
    const previous = await idle(process.argv[3], request);
    console.log('Previous client, same host', previous.report);
    previous.ui.close();
  }

  const before = ui.updates();
  services.agents.set('home-0', { status: 'running' });
  await ui.refreshState();
  assert.equal(ui.updates() - before, 1, 'running changes only the header');
  api.store.save({ id: bots[0].id, name: 'Renamed' });
  await ui.refreshState();
  assert.equal(ui.updates() - before, 3, 'rename updates one header and one row');
  ui.document.visibilityState = 'hidden';
  ui.timers.get(5000)();
  assert.equal(ui.store.inflight, null);
  ui.document.visibilityState = 'visible';
  const closePanel = ui.subscribe(() => {});
  const closeCard = ui.subscribe(() => {});
  await ui.store.inflight;
  assert.ok(ui.store.state.bots[0].skills);
  ui.timers.get(1500)();
  await ui.store.liveInflight;
  assert.ok(ui.store.live);
  closePanel();
  assert.ok(ui.store.state);
  closeCard();
  assert.equal(ui.store.state, null);
  assert.equal(ui.store.live, null);
  assert.equal(ui.timers.size, 1);
  ui.close();
  assert.equal(ui.store.badges.size, 0);

  // An old host returns a full state for any query. A delayed badge response must
  // neither retain full state nor overwrite the first full refresh after panel open.
  const legacy = renderer(pkg, () => full);
  legacy.SessionRowAvatar({ sessionId: 'home-0' });
  await legacy.store.inflight;
  assert.equal(legacy.store.state, null);
  assert.equal(legacy.SessionRowAvatar({ sessionId: 'home-0' }).props['data-dsh-bots-row-avatar'], bots[0].id);
  legacy.close();
  const delayed = Promise.withResolvers();
  const race = renderer(pkg, path => path.includes('?') ? delayed.promise : request(path));
  race.SessionRowAvatar({ sessionId: 'home-0' });
  const stale = race.store.inflight;
  await Promise.resolve();
  const close = race.subscribe(() => {});
  await race.store.inflight;
  delayed.resolve(compact);
  await stale;
  assert.equal(race.store.badges.get(bots[0].id).face.name, 'Renamed');
  close();
  race.close();

  // Closing the last detail view must not let an old full request block badge polls
  // or publish stale state into a newly mounted detail view.
  const pending = Promise.withResolvers();
  let calls = 0;
  const again = renderer(pkg, path => !path.includes('?') && ++calls === 1 ? pending.promise : request(path));
  again.SessionRowAvatar({ sessionId: 'home-0' });
  await again.store.inflight;
  const hide = again.subscribe(() => {});
  const old = again.store.inflight;
  await Promise.resolve();
  hide();
  assert.equal(again.store.inflight, null);
  again.timers.get(5000)();
  assert.notEqual(again.store.inflight, old);
  await again.store.inflight;
  const hideAgain = again.subscribe(() => {});
  await again.store.inflight;
  assert.equal(calls, 2);
  pending.resolve(full);
  await old;
  assert.equal(again.store.state.bots[0].name, 'Renamed');
  hideAgain();
  again.timers.get(5000)();
  const last = again.store.inflight;
  again.close();
  assert.equal(again.store.inflight, null);
  await last;
  assert.equal(again.store.badges.size, 0);
} finally {
  rmSync(home, { recursive: true, force: true });
}
