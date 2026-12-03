import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pkg = resolve(process.argv[2] || join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const dir = mkdtempSync(join(tmpdir(), 'bots-first-office-'));
process.env.DSH_HOME = dir;
const { apply } = await import(pathToFileURL(join(pkg, 'index.js')));
const { departmentHead, visibleColleagues } = await import(pathToFileURL(join(pkg, 'lib/teams.mjs')));
const { personaText } = await import(pathToFileURL(join(pkg, 'lib/prompt.mjs')));
const defs = new Map(), hooks = new Map(), agents = new Map();
function agent(id) {
  if (agents.has(id)) return agents.get(id);
  const events = [];
  const session = { id, snapshotEvents: () => events };
  const receive = data => {
    const event = { seq: events.length + 1, type: 'user/message', data };
    events.push(event);
    for (const fn of hooks.get('session/event') ?? []) fn(session, event);
  };
  const modes = [];
  const instance = {
    session, ctx: { get() {} }, status: 'idle', pending: [], modes, receive, inject: receive,
    followup(message) { modes.push('followup'); receive(message); },
    steer(message) { modes.push('steer'); receive(message); },
  };
  agents.set(id, instance);
  return instance;
}
const services = { agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  sessionController: {
    resolveAgent: async id => ({ agent: agent(id) }),
    create: async ({ sessionId }) => ({ sessionId: agent(sessionId).session.id }),
  } };
const ctx = { get: name => services[name], on(name, fn) {
  if (!hooks.has(name)) hooks.set(name, []);
  hooks.get(name).push(fn);
}, tools: { register(tool) { defs.set(tool.name, tool); } }, effect(fn, name) { if (name === 'bots: tools') fn(); } };
const cache = join(dir, 'cache/bots');
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, 'seeded'), '');
try {
  let legacyId;
  if (process.argv[3]) {
    const prior = await import(pathToFileURL(join(resolve(process.argv[3]), 'index.js')));
    const previous = prior.apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
    const oldBoss = previous.store.save({ handle: 'prior-boss', name: 'Prior boss', role: 'primary', sessionId: 'prior-home' });
    const oldEmployee = previous.store.save({ handle: 'past-assistant', name: 'Past assistant', sessionId: 'past-home' });
    const result = await defs.get('bot_send_message').execute({ to: oldEmployee.handle, text: 'retiredfixture' }, { agent: agent(oldBoss.sessionId) });
    legacyId = result.ticket.id;
    defs.clear(); hooks.clear(); agents.clear();
  }
  const api = apply(ctx, {}, { prices: false, setTimeout: () => 0, clearTimeout() {} });
  api.settings.save({ tickets: { maxWorking: 32 } });
  api.slots.setMax(32);
  const create = (handle, team, extra = {}) => api.store.save({ handle, team, name: handle, sessionId: 'home-' + handle, ...extra });
  const router = create('router', undefined, { role: 'primary' });
  const office = create('office-coordinator', 'custom-team', { lead: true });
  const member = create('wx-' + '1'.repeat(24), office.team);
  const clerk = create('office-clerk', office.team);
  const dev = create('engineering-manager', 'engineering', { lead: true });
  const tester = create('test-engineer', dev.team);
  const solo = create('solo', undefined);
  const home = agent(router.sessionId);
  const submit = (args, sender = home) => defs.get('bot_send_message').execute({ text: '请核对实际联系人后处理', ...args }, { agent: sender });
  const input = text => home.receive({ role: 'user', id: 'fixture', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  input('请查看已提供的联系人需求。');
  const send = await submit({ to: member.handle });
  assert.equal(send.to.id, office.id);
  const ticket = api.tickets.get(send.ticket.id);
  assert.equal(ticket.botId, office.id);
  assert.equal(ticket.requester.botId, router.id);
  assert.match(ticket.text, new RegExp(member.handle));
  assert.ok(ticket.text.startsWith('请核对实际联系人后处理'));
  assert.match(ticket.text, /Verify the subject and scope against the original request/);
  assert.equal(api.tickets.list({ botId: member.id }).length, 0);
  const work = agent(ticket.sessionId);
  const own = await submit({ to: member.handle }, work);
  assert.equal(own.ticket.botId, member.id);
  await submit({ status: 'progress', text: 'Checked scope' }, agent(api.tickets.get(own.ticket.id).sessionId));
  assert.equal(api.tickets.get(own.ticket.id).reports.at(-1).status, 'progress');
  const other = await submit({ to: clerk.id });
  assert.equal(other.to.id, office.id);
  assert.match(other.ticket.text ?? api.tickets.get(other.ticket.id).text, new RegExp(clerk.id));
  assert.equal((await submit({ to: office.handle })).to.id, office.id);
  await assert.rejects(submit({ to: member.id, text: ' ' }), /empty/);
  await assert.rejects(submit({ status: 'done', to: member.id }), /only for reports|authorized department head/);
  assert.equal((await submit({ to: tester.id })).to.id, dev.id);
  assert.equal((await submit({ to: dev.id })).to.id, dev.id);
  await assert.rejects(submit({ to: solo.id }), /authorized department head/);
  assert.equal((await submit({ ticket: ticket.id, text: 'Follow up on the assigned ticket' })).to.id, office.id);
  await assert.rejects(submit({ ticket: ticket.id, to: member.id }), /ticket|task|authorized department head/);
  const roster = api.store.list();
  const prompt = personaText(router, roster, { dispatcher: 'router', teamNames: { [office.team]: 'Renamed department' } });
  assert.ok(prompt.includes('@office-coordinator') && prompt.includes('@engineering-manager'));
  for (const hidden of [member, clerk, tester, solo]) assert.ok(!prompt.includes(hidden.handle), hidden.handle);
  const listTool = defs.get('bot_list');
  const directory = await listTool.execute({}, { agent: home });
  assert.deepEqual(directory.bots.map(bot => bot.id).sort(), [office.id, dev.id].sort());
  for (const hidden of [member, clerk, tester, solo]) assert.ok(!directory.text.includes(hidden.handle));
  assert.equal((await listTool.execute({}, { agent: agent(office.sessionId) })).bots.some(bot => bot.id === member.id), true);
  assert.ok(api.store.list().some(bot => bot.id === tester.id), 'management still has the full roster');
  await assert.rejects(submit({ to: 'unknown-fixture' }), error => /authorized department head/.test(error.message)
    && !error.message.includes(clerk.handle));
  const recall = defs.get('bot_recall');
  await assert.rejects(recall.execute({ ref: 'bot/' + member.handle }, { agent: home }), /no bot/);
  assert.equal((await recall.execute({ ref: 'bot/' + office.handle }, { agent: home })).bot.name, office.name);
  const previousHead = create('past-department-head', 'past-department', { lead: true });
  const historical = await submit({ to: previousHead.handle, text: 'retiredfixture' });
  api.store.save({ id: previousHead.id, lead: false });
  for (const id of [historical.ticket.id, legacyId].filter(Boolean)) {
    assert.ok(api.tickets.get(id), 'the human management store retains the original ticket');
    await assert.rejects(submit({ ticket: id, text: 'additional instruction' }), /historical task|department head/i);
    for (const action of ['retry', 'status', 'stop', 'close']) {
      await assert.rejects(defs.get('bot_ticket').execute({ id, action }, { agent: home }), /department heads/);
    }
    await assert.rejects(recall.execute({ ref: 'ticket/' + id }, { agent: home }), /no task|no ticket/i);
    const all = await recall.execute({ ref: 'tickets' }, { agent: home });
    assert.ok(!all.text.includes(id));
    const found = await defs.get('memory_search').execute({ query: 'retiredfixture' }, { agent: home });
    assert.ok(!found.tickets.includes(id));
    assert.ok(!found.text.includes('@past-'));
  }
  let mutations = 0;
  const catalog = [{ id: 'past-schedule', target: { kind: 'session', sessionId: previousHead.sessionId } }];
  services.schedule = { catalog: async () => catalog, edit: () => { mutations++; }, run: () => { mutations++; } };
  for (const action of ['update', 'run', 'pause', 'resume', 'delete']) {
    await assert.rejects(defs.get('bot_schedule').execute({ id: 'past-schedule', action }, { agent: home }), /department heads/);
  }
  assert.equal(mutations, 0);
  await assert.rejects(defs.get('bot_create').execute({ name: 'Ordinary specialist' }, { agent: home }), /department heads only/);
  assert.equal(departmentHead([dev, tester], tester).id, dev.id);
  assert.equal(departmentHead([member, dev], member), null);
  assert.equal(departmentHead([office, { ...clerk, lead: true }, member], member), null);
  assert.deepEqual(visibleColleagues([office, { ...clerk, lead: true }, member], router), []);
  api.store.save({ id: office.id, lead: false });
  await assert.rejects(submit({ to: clerk.id }), /authorized department head/);
  await assert.rejects(submit({ to: member.id }), /authorized department head/);
  const feishu = create('meegle', 'feishu-project', { lead: true });
  const builder = create('builder', 'dev', { lead: true });
  const desktop = create('computer-operator', 'desktop', { lead: true });
  const frontend = create('frontend', builder.team);
  api.settings.save({ teams: { 'feishu-project': { name: '飞书项目部', tagline: '专管飞书工作项', custom: true } } });
  const dispatch = (to, text, from = home) => submit({ to: to.handle, text }, from);
  const lookup = '查询飞书中分配给我的缺陷数量，只读，不修改任何记录。';
  const fix = '修复飞书工单 https://project.feishu.cn/syb/bugs/detail/1234567890 对应的前端代码并跑测试。';
  const screenshot = '用 Chrome 截图核对工作项页面当前显示的按钮。';
  const count = api.tickets.list({ botId: desktop.id }).length;
  await assert.rejects(dispatch(desktop, lookup), /@meegle/);
  assert.equal(api.tickets.list({ botId: desktop.id }).length, count);
  assert.equal((await dispatch(feishu, lookup)).ticket.botId, feishu.id);
  await assert.rejects(dispatch(builder, '看看，我有几个缺陷'), /@meegle/);
  await assert.rejects(dispatch(desktop, '统计我负责的缺陷数量'), /@meegle/);
  await assert.rejects(dispatch(feishu, fix), /@builder/);
  assert.equal((await dispatch(builder, fix)).ticket.botId, builder.id);
  assert.equal((await dispatch(frontend, fix, agent(builder.sessionId))).ticket.botId, frontend.id);
  assert.equal((await dispatch(builder, '检查飞书缺陷对应的前端代码为什么没有生效')).ticket.botId, builder.id);
  assert.equal((await dispatch(builder, '实现浏览器截图功能')).ticket.botId, builder.id);
  assert.equal((await dispatch(builder, '测试飞书工单里描述的行为')).ticket.botId, builder.id);
  assert.equal((await dispatch(solo, '撰写新产品上线发布公告', agent(office.sessionId))).ticket.botId, solo.id);
  await assert.rejects(dispatch(builder, '查飞书工作项当前状态，然后修复前端代码。'), /拆/);
  await assert.rejects(dispatch(feishu, '把飞书缺陷流转到测试。'), /开发/);
  await assert.rejects(dispatch(desktop, '看看飞书'), /明确/);
  await assert.rejects(dispatch(feishu, screenshot), /@computer-operator/);
  assert.equal((await dispatch(desktop, screenshot)).ticket.botId, desktop.id);
  const transition = '请将飞书缺陷 #1234567890 流转到待修复开发节点。';
  const nextTurn = text => {
    for (const fn of hooks.get('session/event') ?? []) fn(home.session, { type: 'turn/end', data: {} });
    input(text);
  };
  nextTurn('查询飞书缺陷当前流转状态。');
  await assert.rejects(dispatch(feishu, transition), /没有明确授权/);
  await assert.rejects(dispatch(feishu, '发一条评论到飞书缺陷 #1234567890'), /开发/);
  await assert.rejects(dispatch(feishu, '把飞书缺陷 #1234567890 的优先级设到 P1'), /开发/);
  await assert.rejects(dispatch(feishu, '查询飞书缺陷 #1234567890 后流转到待开发。'), /明确授权/);
  await assert.rejects(dispatch(feishu, '先核对飞书缺陷 #1234567890 并将其流转到测试。'), /开发/);
  await assert.rejects(dispatch(feishu, '查询状态后把飞书缺陷 #1234567890 作废。'), /开发/);
  await assert.rejects(dispatch(feishu, '检查这个飞书缺陷 #1234567890 然后将状态变成测试。'), /开发/);
  await assert.rejects(dispatch(feishu, '检查这个飞书缺陷 #1234567890 然后将状态设成测试。'), /开发/);
  assert.equal((await dispatch(feishu, '核对飞书工作项是否已流转到测试。')).ticket.botId, feishu.id);
  assert.equal((await dispatch(feishu, '查询飞书缺陷当前流转状态。')).ticket.botId, feishu.id);
  nextTurn('这条飞书缺陷 #1234567890 能不能流转到待修复？先告诉我，不要修改。');
  await assert.rejects(dispatch(feishu, transition), /没有明确授权/);
  nextTurn('是飞书缺陷');
  await assert.rejects(dispatch(desktop, '请查询面板需求和工单，统计数量。'), /@meegle/);
  nextTurn('检查前端代码');
  await assert.rejects(dispatch(builder, lookup), /职责不符/);
  nextTurn(transition);
  await assert.rejects(dispatch(feishu, transition.replace('1234567890', '1234567891')), /没有明确授权/);
  await assert.rejects(dispatch(feishu, transition.replace('待修复', '开发中')), /没有明确授权/);
  assert.equal((await dispatch(feishu, transition)).ticket.botId, feishu.id);
  nextTurn(transition + '再把飞书缺陷 #1234567891 流转到待开发。');
  await assert.rejects(dispatch(feishu, transition.replace('待修复', '待开发')), /没有明确授权/);
  nextTurn('复述“把飞书缺陷 #1234567890 流转到待修复”这句话。');
  await assert.rejects(dispatch(feishu, transition), /没有明确授权/);
  nextTurn('我授权你查询飞书缺陷 #1234567890，飞书缺陷 #1234567890 被要求流转到待修复。');
  await assert.rejects(dispatch(feishu, transition), /没有明确授权/);
  nextTurn('查飞书工作项当前状态，然后修复前端代码。');
  assert.equal((await dispatch(feishu, lookup)).ticket.botId, feishu.id);
  assert.equal((await dispatch(builder, fix)).ticket.botId, builder.id);
  const testerRole = create('tester', builder.team);
  const reviewRole = create('review', builder.team);
  const feishuHome = agent(feishu.sessionId);
  const beforeDirect = feishuHome.session.snapshotEvents().length;
  const unclear = await api.panelSend(feishu, '你帮我修复');
  assert.equal(feishuHome.session.snapshotEvents().length, beforeDirect, 'an out-of-role request never reaches the specialist model');
  assert.equal(unclear.message.ticket, undefined);
  assert.match(api.store.messages({ bot: feishu.id }).at(-1).text, /发工单编号/);
  const forbiddenDirect = await api.panelSend(feishu, '删除飞书项目工作项 #1234567890');
  assert.equal(forbiddenDirect.message.ticket, undefined);
  assert.equal(feishuHome.session.snapshotEvents().length, beforeDirect);
  api.store.log({ from: feishu.id, to: 'user', chat: feishu.id, kind: 'reply',
    text: '联系人手机号 13800138000。', thread: `panel:${feishu.sessionId}` });
  const phone = await api.panelSend(feishu, '你帮我修复？');
  assert.equal(phone.message.ticket, undefined);
  const priorWorkItem = api.store.log({ from: feishu.id, to: 'user', chat: feishu.id, kind: 'reply',
    text: '当前飞书缺陷 #1234567890。', thread: `panel:${feishu.sessionId}` });
  const repair = await api.panelSend(feishu, '你帮我修复');
  const repairTask = api.tickets.get(repair.message.ticket);
  assert.equal(repairTask.botId, builder.id);
  assert.equal(repairTask.requester.botId, feishu.id);
  assert.equal(repairTask.origin.threadKey, `panel:${feishu.sessionId}`);
  assert.equal(repairTask.origin.said, '你帮我修复');
  assert.match(repairTask.text, /#1234567890/);
  assert.equal(feishuHome.session.snapshotEvents().length, beforeDirect);
  const correction = await api.panelSend(feishu, '你不应该自己处理。补充：先确认 #1234567890 的修复范围。');
  assert.equal(correction.message.ticket, repairTask.id, 'a correction stays attached to the work already delegated');
  assert.equal(correction.message.taskCorrection, true);
  assert.equal(api.tickets.list({ botId: builder.id }).filter(ticket => ticket.requester?.botId === feishu.id).length, 1);
  const badCorrection = await api.panelSend(feishu, '补充：把飞书缺陷 #1234567890 流转到测试。');
  assert.equal(badCorrection.message.ticket, undefined, 'steering cannot add an out-of-scope state change');
  assert.match(api.store.messages({ bot: feishu.id }).at(-1).text, /目标开发状态/);
  const quotedRepair = await api.panelSend(feishu, '请你帮我修复', { replyTo: priorWorkItem.id });
  assert.equal(api.tickets.get(quotedRepair.message.ticket).botId, builder.id);
  const reference = await api.panelSend(frontend, '帮我查一下飞书项目工作项 ABC-123 的状态。');
  assert.equal(api.tickets.get(reference.message.ticket).botId, feishu.id);
  const roleCorrection = await api.panelSend(frontend, '补充：修复飞书工单 ABC-123 对应的前端代码。');
  assert.equal(api.tickets.get(roleCorrection.message.ticket).botId, builder.id);
  const roleQuote = await api.panelSend(frontend, '请修复飞书工单 ABC-123 对应的前端代码。', { replyTo: reference.message.id });
  assert.equal(api.tickets.get(roleQuote.message.ticket).botId, builder.id, 'a referenced Feishu worker never receives a new coding request');
  const builderQuery = await api.panelSend(builder, '查询飞书缺陷 #1234567899 的状态。');
  const ownCorrection = await api.panelSend(builder, '补充：修复飞书工单 #1234567899 对应的前端代码。');
  assert.equal(api.tickets.get(ownCorrection.message.ticket).botId, builder.id, 'a human correction may open work for the owner of the original chat');
  const ownQuote = await api.panelSend(builder, '请修复飞书工单 #1234567899 对应的前端代码。', { replyTo: builderQuery.message.id });
  assert.equal(api.tickets.get(ownQuote.message.ticket).botId, builder.id);
  const existingQuery = api.tickets.get(reference.message.ticket);
  const queryMessage = api.store.log({ from: feishu.id, to: 'user', chat: feishu.id, kind: 'reply',
    text: '已查询飞书缺陷 #1234567890。', ticket: existingQuery.id, thread: `panel:${feishu.sessionId}` });
  const queryFollowup = await api.panelSend(feishu, '你帮我修复', { replyTo: queryMessage.id });
  assert.equal(api.tickets.get(queryFollowup.message.ticket).botId, builder.id);
  const codeReview = await api.panelSend(testerRole, '请审查前端代码');
  assert.equal(api.tickets.get(codeReview.message.ticket).botId, reviewRole.id);
  const visualCheck = await api.panelSend(builder, screenshot);
  assert.equal(api.tickets.get(visualCheck.message.ticket).botId, desktop.id);
  const ownLookup = await api.panelSend(feishu, lookup);
  assert.equal(ownLookup.message.ticket, undefined);
  assert.ok(feishuHome.session.snapshotEvents().length > beforeDirect, 'an in-role lookup reaches the specialist model');
  await submit({ status: 'done', text: '已完成研发修复并验证。' }, agent(repairTask.sessionId));
  assert.equal(api.tickets.get(repairTask.id).reports.at(-1).status, 'done');
  assert.ok(api.store.messages({ bot: feishu.id }).some(row =>
    row.ticket === repairTask.id && row.text === '已完成研发修复并验证。' && row.thread === repairTask.origin.threadKey));
  const soloHome = agent(solo.sessionId);
  soloHome.status = 'running';
  await api.panelSend(solo, '再补充一下刚才的要求。');
  assert.equal(soloHome.modes.at(-1), 'steer', 'human corrections enter the current turn, not the next-turn queue');
  const baselineTickets = new Set(api.tickets.list({ botId: builder.id }).map(t => t.id));
  const baselineMeegleEvents = feishuHome.session.snapshotEvents().length;
  const pairRepro = '9000000041，9000000042修复这两个';
  const batchReply = await api.panelSend(feishu, pairRepro);
  const repairBatch = api.tickets.list({ botId: builder.id }).filter(t => !baselineTickets.has(t.id));
  assert.equal(repairBatch.length, 2, 'a repair request with two explicit IDs opens two engineering tickets');
  assert.ok(repairBatch.some(t => t.id === batchReply.message.ticket));
  for (const item of ['9000000041', '9000000042']) {
    const assigned = repairBatch.find(t => t.title === '研发修复 #' + item);
    assert.ok(assigned);
    assert.equal(assigned.requester.botId, feishu.id);
    assert.equal(assigned.origin.threadKey, `panel:${feishu.sessionId}`);
    assert.deepEqual([...new Set(assigned.text.match(/\d{10}/gu))], [item]);
  }
  assert.equal(feishuHome.session.snapshotEvents().length, baselineMeegleEvents);
  const { directDepartmentDispatch } = await import(pathToFileURL(join(pkg, 'lib/department-dispatch.mjs')));
  const numbered = directDepartmentDispatch({ roster: api.store.list(), teamNames: { 'feishu-project': '飞书项目部' }, bot: feishu,
    text: pairRepro + '；参考历史工单 9000000043。不要提交或推送。' });
  assert.deepEqual(numbered.assignments.map(a => a.title), ['研发修复 #9000000041', '研发修复 #9000000042']);
  assert.ok(numbered.assignments.every(a => a.body.includes('不要提交或推送')));
  const planFirst = directDepartmentDispatch({ roster: api.store.list(), teamNames: { 'feishu-project': '飞书项目部' }, bot: feishu,
    text: pairRepro + '，先输出修复方案等我批准，再进行改动。' });
  assert.ok(planFirst.assignments.every(a => a.brief.includes('先输出修复方案等我批准，再进行改动。')));
  const countMismatch = directDepartmentDispatch({ roster: api.store.list(), teamNames: { 'feishu-project': '飞书项目部' }, bot: feishu,
    text: '9000000041，9000000042，9000000043修复这两个' });
  assert.match(countMismatch.reply, /数量不一致/);
  const qaNew = await api.routes.save.post({
    bot: { name: '高级软件测试工程师', handle: 'product-quality', team: builder.team },
  });
  assert.ok(qaNew.ok);
  const newTester = api.store.get(qaNew.bot.id);
  const qaWork = '请测试前端组件的行为。';
  const directTest = await api.panelSend(newTester, qaWork);
  assert.equal(directTest.message.ticket, undefined, 'a new QA bot works within its role regardless of its handle');
  assert.equal((await dispatch(newTester, qaWork, agent(builder.sessionId))).ticket.botId, newTester.id);
  await assert.rejects(dispatch(newTester, fix, agent(builder.sessionId)), /@builder|职责/);
  const projectStaff = await api.routes.save.post({
    bot: { name: '飞书项目专员', handle: 'project-desk', team: feishu.team },
  });
  assert.ok(projectStaff.ok);
  const newProjectStaff = api.store.get(projectStaff.bot.id);
  assert.equal((await api.panelSend(newProjectStaff, lookup)).message.ticket, undefined);
  assert.equal((await dispatch(newProjectStaff, lookup, agent(feishu.sessionId))).ticket.botId, newProjectStaff.id);
  api.store.save({ id: feishu.id, lead: false });
  api.store.save({ id: newProjectStaff.id, lead: true });
  nextTurn(lookup);
  assert.equal((await dispatch(feishu, lookup)).ticket.botId, newProjectStaff.id);
  api.store.save({ id: builder.id, lead: false });
  const replacement = create('delivery-lead', builder.team, { lead: true });
  nextTurn(fix);
  assert.equal((await dispatch(builder, fix)).ticket.botId, replacement.id);
  const finance = await api.routes.save.post({ bot: { name: '财务对账专员', handle: 'invoice-reviewer', bio: '负责发票月结和单据核对' } });
  assert.ok(finance.ok);
  const customRole = await api.panelSend(api.store.get(finance.bot.id), '帮我处理本月发票对账差异，列出缺失单据。');
  assert.equal(customRole.message.ticket, undefined);
  assert.equal(agent(customRole.sessionId).modes.at(-1), 'steer');
  console.log('Verified department-head routing and discovery, delegation, legacy tickets, schedules, management and report scope.');
} finally { rmSync(dir, { recursive: true, force: true }); }
