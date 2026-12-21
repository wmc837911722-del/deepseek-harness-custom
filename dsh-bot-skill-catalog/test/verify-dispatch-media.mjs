import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
if (!process.versions.electron) {
  const bin='/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
  const child=spawnSync(bin,[fileURLToPath(import.meta.url),...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit'});
  if(child.error) throw child.error;
  process.exit(child.status ?? 1);
}
const require=createRequire(import.meta.url)
const here = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai';
const { LocalAttachmentStore } = require(join(here, 'dsh-attachment-local'));
const { LocalFileSystem } = require(join(here, 'dsh-fs-local'));
const { Context } = require(join(here, 'cordis'));
const { LlmRuntime, projectFilesToText } = require(join(here, 'dsh-llm'));
async function attachmentFixture(dir) {
  const ctx = new Context();
  const attachments = new LocalAttachmentStore(ctx, { dshHome: dir });
  const fs = new LocalFileSystem(ctx,{diffBasisMaxBytes:4096});
  const access = {ctx:{get:n => n === 'attachments' ? attachments : n === 'fs' ? fs : undefined}};
  const files = new Map();
  async function file(key) {
    const bytes = Buffer.from('Original fixture bytes for '+key);
    const ref = await attachments.saveFile({data:bytes,name:key+'.pdf'});
    files.set(ref.attachmentId,bytes);
    return {type:'file',attachment:ref};
  }
  async function check(message) {
    const parts = projectFilesToText([message],ref=>LlmRuntime.prototype.fileReadPath.call(access,ref))[0];
    for (const b of message.content.filter(b=>b.type==='file')) {
      const path = attachments.fileHostPath(b.attachment);
      assert(parts.content.some(block=>block.type==='text' && block.text.includes(JSON.stringify(path))));
      assert.deepEqual(readFileSync(path),files.get(b.attachment.attachmentId));
    }
    for (const b of message.content.filter(b=>b.type==='image')) {
      const img = await attachments.readImage(b.attachment);
      assert.equal(img.ref.mediaType,b.attachment.mediaType);
      assert.ok(img.data.length > 24);
    }
  }
  async function image(key) {
    const sharp = require(require.resolve('sharp',{paths:[join(here,'dsh-attachment-local')]}));
    const rgb = Array.from(Buffer.from(key)).reduce((a,b)=>(a*31+b)>>>0,1);
    const bytes = await sharp({create:{width:3,height:3,channels:3,background:{r:rgb&255,g:(rgb>>8)&255,b:(rgb>>16)&255}}}).png().toBuffer();
    const ref = await attachments.saveImage({data:bytes,mediaType:'image/png',name:key+'.png'});
    return {type:'image',attachment:ref};
  }
  return {file,image,check};
};

const root=mkdtempSync(join(tmpdir(),'dsh-handoff-check-'))
const mod=process.argv[2] || join(process.env.HOME,'.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots')
process.env.DSH_HOME=root
const {apply}=await import(pathToFileURL(resolve(mod,'index.js')))
const data=join(root,'cache/bots')
mkdirSync(data,{recursive:true});writeFileSync(join(data,'seeded'),'')
const hooks={}, defs=new Map(), live=new Map()
function agent(id){
 if (!live.has(id)) {
  const events=[],rec={session:{id,snapshotEvents:()=>events},status:'idle',pending:[],ctx:{get:()=>null}}
  rec.receive=m=>{ const event={seq:events.length+1,type:'user/message',data:m}; events.push(event);for(const fn of hooks['session/event']??[])fn(rec.session,event) }
  rec.wakes = [];
  rec.followup=rec.steer=m=>{ rec.wakes.push(m.id); rec.receive(m); };
  rec.inject=rec.receive;
  rec.end=()=>{const e={type:'turn/end',seq:events.length+1,data:{reason:{kind:'completed'}}};events.push(e);for(const fn of hooks['session/event']??[])fn(rec.session,e)}
  live.set(id,rec)
 }
 return live.get(id)
}
const verifiedRpc = new Map();
const services={botMediaOrigins:{forMessage:(_id,m)=>verifiedRpc.get(m.source.rpcId)},agents:{get:id=>live.get(id),list:()=>[...live.values()]},sessionController:{resolveAgent:async id=>({agent:agent(id)})}}
const ctx={get:n=>services[n],on:(k,fn)=>(hooks[k]??=[]).push(fn),effect:(fn,label)=>{if(label==='bots: tools')fn()},tools:{register:d=>{defs.set(d.name,d)}}}
const api=apply(ctx,{}, {prices:false,setTimeout:()=>0,clearTimeout:()=>{}})
api.store.save({name:'Router',handle:'router',role:'primary',sessionId:'home-router'})
const lead=api.store.save({name:'Lead',handle:'lead',role:'worker',team:'delivery',lead:true,sessionId:'home-lead'})
const worker=api.store.save({name:'Worker',handle:'worker',role:'worker',team:'delivery',sessionId:'home-worker'})
const tool=defs.get('bot_send_message')
const msg=(id,blocks)=>({id,role:'user',source:{kind:'user'},content:[{type:'text',text:'test'},...blocks]})
const send=(from,args)=>tool.execute({text:'fixture dispatch',...args},{agent:from})
const ids=m=>m.content.filter(b=>b.type==='image'||b.type==='file').map(b=>b.attachment.attachmentId)
const lastInput=a=>a.session.snapshotEvents().findLast(e=>e.type==='user/message').data
try {
  const g=await attachmentFixture(root);
  const home=agent('home-router');
  const original=[await g.image('one'),await g.file('original')];
  const next=[await g.image('two'),await g.file('updated')];
  const extra=[await g.image('three'),await g.file('extra')];
  const verify = async (worker,blocks) => {
    const message=lastInput(worker);
    assert.deepEqual(ids(message), blocks.map(b=>b.attachment.attachmentId));
    await g.check(message);
  };
  home.receive(msg('fixture-1',original));
  const first=await send(home,{to:lead.handle, report_to:"thread"});
  const t=api.tickets.get(first.ticket.id);
  const manager=agent(t.sessionId);
  await verify(manager,original);
  assert.deepEqual(t.fileAttachments,[original[1].attachment]);
  manager.end();
  manager.receive(msg('fixture-2',next));
  const second=await send(manager,{to:worker.handle});
  const child=api.tickets.get(second.ticket.id), recipient=agent(child.sessionId);
  await verify(recipient,next);
  manager.end();
  manager.receive(msg('fixture-3',extra));
  await send(manager,{ticket:child.id});
  await verify(recipient,extra);
  // A second input may concern someone else even when only the first input has media.
  manager.receive(msg('other-person',[]));
  await assert.rejects(send(manager,{ticket:child.id}),/Multiple messages/);
  await send(manager,{ticket:child.id,images:[],files:[]});
  await verify(recipient,[]);
  await send(manager,{ticket:child.id,images:[],files:[extra[1].attachment.name]});
  await verify(recipient,[extra[1]]);
  manager.end();
  manager.receive(msg('text-only',[]));
  await send(manager,{ticket:child.id,images:[original[0].attachment.attachmentId],files:[original[1].attachment.attachmentId]});
  await verify(recipient,original);
  await assert.rejects(send(manager,{ticket:child.id,images:['foreignImage']}),/selected conversation/);
  await assert.rejects(send(manager,{ticket:child.id,files:['foreign-file.pdf']}),/this input/);
  home.end();
  // Two authenticated chats sharing one router session never share their attachments.
  const rpc=(name,blocks)=>({...msg(name,blocks),source:{kind:'user',rpcId:name}});
  verifiedRpc.set('wx-rpc-1','weixin:scopeA');
  verifiedRpc.set('wx-rpc-2','weixin:scopeB');
  home.receive(rpc('wx-rpc-1',original));
  home.receive(rpc('wx-rpc-2',extra));
  await assert.rejects(send(home,{to:lead.handle}),/separate conversations/);
  await assert.rejects(send(home,{ticket:t.id}),/separate conversations|another conversation/);
  home.end();
  home.receive(rpc('wx-rpc-2',extra));
  await assert.rejects(send(home,{to:lead.handle,images:[original[0].attachment.attachmentId]}),/selected conversation/);
  await assert.rejects(send(home,{to:lead.handle,files:[original[1].attachment.attachmentId]}),/this input/);
  // One supervisor-directed report explicitly returns only the selected media.
  recipient.end();
  recipient.receive(msg('report-material',extra));
  await send(recipient,{status:'question',images:[],files:[extra[1].attachment.attachmentId]});
  await verify(manager,[extra[1]]);
  assert.deepEqual(api.tickets.get(child.id).reports.at(-1).fileAttachments,[extra[1].attachment]);
  await assert.rejects(send(manager,{status:'question',images:[original[0].attachment.attachmentId]}),/requesting bot/);
  // The desktop WeChat RPC bridge posts the worker's visible root report to its bound owner.
  // Exercise that contract with real Bots files and a local SQLite ledger; only transport is faked.
  const fire = (type, data) => {
    const event = { type, data, seq: home.session.snapshotEvents().length + 1, time: Date.now() };
    home.session.snapshotEvents().push(event);
    for (const hook of hooks['session/event'] ?? []) hook(home.session, event);
  };
  async function rpcHandoff(target, callId) {
    home.end();
    home.receive(rpc('wx-rpc-1', []));
    const dispatch = {to: target, text: 'Verified RPC test ' + callId};
    home.status = 'running';
    fire('assistant/message', { message: { content: [{ type: 'tool-call', name: 'bot_send_message', arguments: JSON.stringify(dispatch), id: callId }] } });
    let sleeps = 0;
    const assignment = await tool.execute(dispatch, { agent: home, callId, concludeTurn: () => { sleeps++; } });
    assert.equal(sleeps, 1, 'verified WeChat delegation ends the current model turn');
    home.end();
    home.status = 'idle';
    const t = api.tickets.get(assignment.ticket.id);
    assert.equal(t.mediaScope, 'weixin:scopeA');
    assert.ok(!t.relay, 'the existing WeChat bridge owns the single direct delivery');
    return t;
  }
  const wx = await rpcHandoff(worker.handle, 'fixture-weixin-handoff');
  const { createDelivery, readBotReports } = await import(pathToFileURL(resolve(process.argv[3], 'plugin-src/host/weixin-ticket-replies/delivery.mjs')));
  const { openLedger } = await import(pathToFileURL(resolve(process.argv[3], 'plugin-src/host/weixin-ticket-replies/ledger.mjs')));
  const ledger = openLedger(join(root, 'fixture-ledger'));
  try {
    const sent = [];
    const bound = { ticketId: wx.id, sessionId: home.session.id, botId: 'fixture-account', toUserId: 'fixture-owner', boundAt: wx.createdAt };
    assert.ok(ledger.bindTicket(bound));
    services.botWeixinTicketDelivery = { state(ticketId, sessionId, rowId, at) {
      const row = ledger.getDelivery(rowId);
      if (ledger.getBinding(ticketId)?.sessionId === sessionId && row?.ticketId === ticketId && row.reportedAt === at) return row.state;
      return null;
    } };
    services.botMediaOrigins.forTicket = id => ledger.getBinding(id)?.toUserId === bound.toUserId ? wx.mediaScope : undefined;
    const delivery = createDelivery({ ledger, ...readBotReports(data), currentOwner: async () => bound.toUserId,
      send: async (...args) => { sent.push(args); return { sent: true }; } });
    const executor = agent(wx.sessionId);
    await send(executor, { status: 'progress', text: 'Progress only' });
    assert.equal((await delivery.reconcile()).sent, 0);
    for (const status of ['question', 'blocked']) {
      const count = home.wakes.length;
      await send(executor, {status, text: 'Needs the supervisor’s decision'});
      assert.equal(home.wakes.length, count + 1, status + ' resumes the coordinator');
      assert.ok(home.wakes.at(-1).startsWith('bots:action:' + wx.id + ':'));
      assert.equal((await delivery.reconcile()).sent, 0);
      home.end();
    }
    const result = 'Private result for the verified fixture';
    const timeline = join(data, 'messages.jsonl');
    renameSync(timeline, timeline + '.saved');
    mkdirSync(timeline);
    try {
      await send(executor, {status: 'done', text: result}).catch(error => assert.match(String(error), /directory|EISDIR|persist|write/i));
      assert.equal(wx.ended?.outcome, 'done', 'the terminal result is durable before the channel timeline');
      assert.ok(!api.slots.holds(wx.id), 'the worker released its slot despite the unavailable timeline');
      assert.ok(!home.wakes.some(id => id.startsWith('bots:receipt:' + wx.id + ':')), 'wait for the visible result to persist before waking A');
    } finally {
      rmdirSync(timeline);
      renameSync(timeline + '.saved', timeline);
    }
    const now = Date.now;
    try {
      Date.now = () => now() + 60_000;
      await api.ticketUpkeep();
      await api.ticketUpkeep();
    } finally { Date.now = now; }
    assert.equal((await delivery.reconcile()).sent, 1);
    assert.equal((await delivery.reconcile()).sent, 0);
    assert.deepEqual(sent, [[bound.botId, bound.toUserId, result]]);
    for (const notify of hooks['dsh-im/weixin-ticket-deliveries-updated'] ?? []) await notify();
    assert.ok(!(api.tickets.get(wx.id).requesterNotices ?? []).some(n => n.key.startsWith('receipt:')));
    assert.ok(!home.wakes.some(id => id.startsWith('bots:receipt:' + wx.id + ':')), 'confirmed direct delivery stays silent');
    // A receipt written by a previous installation still cannot produce an outbound reply.
    home.receive({ id: 'bots:receipt:' + wx.id + ':' + wx.ended.at, role: 'user',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: wx.sessionId },
      content: [{ type: 'text', text: '[Completion receipt]' }] });
    const messages = () => api.store.messages({ bot: api.store.find('router').id, limit: 100, roots: false });
    const textStep = text => fire('assistant/message', { message: { content: [{ type: 'text', text }] } });
    textStep('Fixture duplicated reply');
    assert.ok(!messages().some(m => m.text === 'Fixture duplicated reply'));
    home.receive(msg('user-followup', []));
    textStep('Fixture answer to independent user input');
    assert.ok(messages().some(m => m.text === 'Fixture answer to independent user input'));
    const stopped = await rpcHandoff(worker.handle, 'fixture-weixin-stop');
    assert.ok(ledger.bindTicket({ ...bound, ticketId: stopped.id, boundAt: stopped.createdAt }));
    await api.request('POST', '/tickets/' + stopped.id + '/stop', {});
    for (let i = 0; i < 20 && !home.wakes.some(id => id.startsWith('bots:action:' + stopped.id + ':')); i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(home.wakes.some(id => id.startsWith('bots:action:' + stopped.id + ':')), 'a stopped worker wakes A');
    assert.equal((await delivery.reconcile()).sent, 0);
  } finally { ledger.close(); }
  // Queued assignments contain the original references and queued additions even after reopening.
  home.end();
  api.slots.setMax(1);
  home.receive(msg('queued-request',original));
  const queuedReply=await send(home,{to:lead.handle});
  const queued=api.tickets.get(queuedReply.ticket.id);
  assert.equal(queued.startedAt,undefined);
  home.end();
  home.receive(msg('queued-addition',extra));
  await send(home,{ticket:queued.id});
  // Persisted ticket references and the authenticating scope survive module reopening.
  const {createTickets,sessionIdOf}=await import(pathToFileURL(resolve(mod,'lib/tickets.mjs')));
  const reopened=createTickets(data);
  assert.deepEqual(reopened.get(queued.id).images,[original[0].attachment.attachmentId,extra[0].attachment.attachmentId]);
  assert.deepEqual(reopened.get(queued.id).fileAttachments,[original[1].attachment,extra[1].attachment]);
  assert.deepEqual(reopened.bySession(sessionIdOf(child.id)).fileAttachments,[next[1].attachment]);
  assert.deepEqual(reopened.get(child.id).reports.at(-1).fileAttachments,[extra[1].attachment]);
  assert.equal(reopened.get(t.id).mediaScope,'panel:home-router');
  await g.check({role:'user',content:reopened.get(child.id).fileAttachments.map(attachment=>({type:'file',attachment}))});
  console.log('Verified native dispatch, nested tasks and follow-ups, explicit/empty subsets, mixed sources, historical access and persisted references against the installed Harness attachment store and model file projection.');
} finally {rmSync(root,{recursive:true,force:true})}
