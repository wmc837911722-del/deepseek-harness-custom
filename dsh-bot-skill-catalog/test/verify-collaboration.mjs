import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const app = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), 'dsh-collaboration-fixture-'));
process.env.DSH_HOME = dir;
const { apply } = await import(pathToFileURL(join(app, 'index.js')));
const cache = join(dir, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');

const definitions = new Map();
const hooks = new Map();
const active = new Map();
const inbox = new Map();
const scopes = new Map();
function agent(id) {
  if (active.has(id)) return active.get(id);
  const events = [];
  const deny = new Set();
  scopes.set(id, deny);
  const scoped = {
    restrict: ({ deny: names }) => {
      names.forEach((name) => deny.add(name));
      return () => names.forEach((name) => deny.delete(name));
    },
  };
  const made = {
    session: { id, snapshotEvents: () => events }, ctx: { get: (name) => name === 'tools' ? scoped : undefined },
    status: 'idle', pending: [],
  };
  inbox.set(id, []);
  const receive = (data) => {
    inbox.get(id).push(data);
    const event = { seq: events.length + 1, type:'user/message', data };
    events.push(event);
    for (const fn of hooks.get('session/event') ?? []) fn(made.session, event);
  };
  made.receive = made.inject = made.followup = made.steer = receive;
  active.set(id, made);
  return made;
}
const services = {
  agents: { get: (id) => active.get(id), list: () => [...active.values()] },
  sessionController: { resolveAgent: async (id) => ({ agent: agent(id) }) },
};
const ctx = {
  get: (name) => services[name],
  on(name, fn) {
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(fn);
  },
  tools: {
    register(tool) { definitions.set(tool.name, tool); },
    definitions: () => [...definitions.values(), {name:'bash'}],
  },
  effect(fn, name) { if (name === 'bots: tools') fn(); },
};
let at = 1796197000000;
const makeApi = () => apply(ctx, {}, { prices:false, now: () => ++at, setTimeout: () => 0, clearTimeout() {} });
let api = makeApi();
const make = (handle, extra = {}) => api.store.save({ name:handle, handle, sessionId:'home-' + handle, ...extra });
const owner = make('router', {role:'primary'});
const first = make('first', { tools:{ deny:['bash'] } });
const second = make('second');
const outsider = make('outsider');
const workerIds = [first.id, second.id];
const base = (bot, room) => '/collaboration/' + bot.id + (room ? '/' + room : '');
const send = (bot, room, data) => api.request('POST', base(bot, room), data);
const read = (bot, room) => api.request('GET', base(bot, room));
const call = (name, args, id) => Promise.resolve().then(() => definitions.get(name).execute(args, { agent:agent(id) }));
const groupTasks = (room, id) => api.tickets.list().filter((ticket) => ticket.origin.ids?.chat === room && (!id || ticket.origin.ids.message === 'cm-' + id));

try {
  await assert.rejects(send(owner, undefined, {title:'test', members:[first.id]}), /two to six/);
  await assert.rejects(send(owner, undefined, {title:'test', members:[first.id, first.id]}), /two to six/);
  await assert.rejects(send(owner, undefined, {title:'test', members:[owner.id, first.id]}), /existing workers/);
  const { room } = await send(owner, undefined, { title:'Shared QA', members:workerIds });
  assert.equal(api.tickets.list().length, 0, 'creating a room must not awaken anyone');
  assert.deepEqual((await read(first, room.id)).room.members.map((item) => item.id), workerIds);
  assert.equal((await read(second)).rooms[0].id, room.id);
  assert.equal((await read(outsider)).rooms.length, 0);
  await assert.rejects(read(outsider, room.id), /no such collaboration/);
  await assert.rejects(send(outsider, room.id, {id:randomUUID(), text:'No access', recipients:workerIds}), /no such collaboration/);
  await assert.rejects(send(owner, room.id, {id:randomUUID(),text:'No recipient',recipients:[]}), /recipients/);
  await assert.rejects(send(owner, room.id, {id:randomUUID(),text:'Outside',recipients:[outsider.id]}), /recipients/);

  const originalCreate = api.tickets.create;
  let calls = 0;
  api.tickets.create = (...args) => {
    if (++calls === 2) throw new Error('injected second ticket failure');
    return originalCreate(...args);
  };
  const message = { id:randomUUID(), text:'协作发送，不能自动传播到其他 Bot。', recipients:workerIds };
  await assert.rejects(send(owner, room.id, message), /injected second ticket failure/);
  assert.equal(groupTasks(room.id, message.id).length, 1);
  definitions.clear();
  hooks.clear();
  api = makeApi();
  assert.equal(groupTasks(room.id, message.id).length, 1, 'the first native ticket survives reopening the host');
  assert.equal((await read(owner, room.id)).items[0].retryable, true, 'history can offer the original incomplete send after restart');
  await assert.rejects(send(owner, room.id, {...message, recipients:[second.id]}), /different message/);
  const replies = await Promise.all([send(owner, room.id, message), send(owner, room.id, message)]);
  assert(replies.every((value) => value.ok));
  const tasks = groupTasks(room.id, message.id);
  assert.equal(tasks.length, 2, 'same send retries or concurrent requests must create exactly one task per selected Bot');
  assert.equal((await read(owner, room.id)).items.length, 1, 'one durable user event for the send');
  assert.equal((await read(owner, room.id)).items[0].retryable, false);
  assert.deepEqual(tasks.map((ticket) => ticket.botId).sort(), [...workerIds].sort());
  assert(tasks.every((ticket) => ticket.requester.kind === 'user' && ticket.sessionId && !ticket.origin.threadKey));
  assert.equal(tasks[0].text, tasks[1].text, 'partial replay must preserve the original context exactly');
  await assert.rejects(send(owner, room.id, {...message, text:'Tampered'}), /different message/);

  const workerTask = tasks.find(({botId}) => botId === first.id);
  assert.equal(inbox.get(workerTask.sessionId).length, 1, 'native assigned once');
  assert.match(inbox.get(workerTask.sessionId)[0].content[0].text, /Do not contact, delegate to, or wake other Bots/);
  assert(scopes.get(workerTask.sessionId).has('bash'), 'inherits the member’s pre-existing tool restriction');
  assert(scopes.get(workerTask.sessionId).has('bot_schedule'), 'room adds no ability to schedule');
  await assert.rejects(call('bot_send_message', {to:second.handle,text:'No implicit send'}, workerTask.sessionId), /only the user can|Only the user can/);
  await assert.rejects(call('bot_send_message', {to:outsider.handle,status:'done',text:'No send'}, workerTask.sessionId), /only the user can|Only the user can/);
  await assert.rejects(call('bot_reply', {text:'No external reply'}, workerTask.sessionId), /Only the user/);
  await assert.rejects(call('bot_ticket', {id:workerTask.id,action:'retry'}, outsider.sessionId), /not asked for/);
  await assert.rejects(call('bot_recall', {ref:'ticket/' + workerTask.id}, outsider.sessionId), /no task|no ticket/i);
  assert.equal((await call('memory_search', {query:'自动传播'}, outsider.sessionId)).tickets.length, 0);

  await call('bot_send_message', {status:'progress',text:'合成协作进展'}, workerTask.sessionId);
  await call('bot_send_message', {status:'done',text:'合成协作成果'}, workerTask.sessionId);
  const history = await read(second, room.id);
  assert.deepEqual(history.items.map(({from}) => from), ['user', first.id, first.id]);
  assert.deepEqual(history.items.slice(1).map(({text}) => text), ['合成协作进展', '合成协作成果']);
  const native = await api.request('GET', '/messages?bot=' + first.id);
  assert.equal(native.items.length, 0, 'collaboration content must stay out of normal Bot chat');
  assert.equal(groupTasks(room.id).length, 2, 'one report must not awaken or start another worker');

  const next = {id:randomUUID(),text:'Only the second participant this time.',recipients:[second.id]};
  await send(first, room.id, next);
  const [nextTask] = groupTasks(room.id, next.id);
  assert.equal(nextTask.botId, second.id);
  assert.match(nextTask.text,/合成协作成果/);
  assert.equal(groupTasks(room.id, next.id).length, 1);
  assert(!groupTasks(room.id).some((ticket) => ticket.botId === outsider.id));
  assert.deepEqual((await api.request('GET','/messages')).items, []);

  const ordinary = api.tickets.create({title:'Old ordinary ticket',text:'Ordinary',botId:outsider.id,requester:{kind:'user'}});
  api.tickets.end(ordinary.id,{by:'user',outcome:'done'});
  api.tickets.archive(ordinary.id);
  api.tickets.archive(workerTask.id);
  api.tickets.prune({keepEnded:0});
  assert.equal(api.tickets.get(ordinary.id),undefined,'ordinary retention still prunes');
  assert(api.tickets.get(workerTask.id),'room ticket archived but retained for report history and retry deduplication');
  const old = api.store.log({from:'user',to:outsider.id,text:'Ordinary first record'});
  for (let i=0;i<6001;i++) api.store.log({from:'user',to:outsider.id,text:'Ordinary record ' + i});
  assert.equal(api.store.message(old.id),undefined,'ordinary chat really compacted');
  assert.equal((await read(second,room.id)).items[2].text,'合成协作成果');
  await send(owner,room.id,message);
  assert.equal(groupTasks(room.id,message.id).length,2,'retention must not replay an archived room send');
  console.log('collaboration native host passed: membership, role, isolation, partial restart and concurrent retry, reports, no cascade, and independent retention');
} finally {
  api.tickets.flush();
  rmSync(dir, {recursive:true,force:true});
}
