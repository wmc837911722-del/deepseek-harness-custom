const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const filename = process.argv[2];
const source = fs.readFileSync(filename, 'utf8');
const marker = "    /** What is attached to a message being written:";
assert(source.includes(marker));
const react = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children }),
  useEffect(effect) { effects.push(effect); },
  useRef(value) { return { current: value }; },
  useState(value) { return [value, (next) => states.push(next)]; },
};
const states = [];
const effects = [];
const sandbox = { URL, AbortSignal, AbortController, setTimeout, window: { __ModuleLoader__: { load({ factory }) {
  factory(name => {
    if (name === 'react') return react;
    throw new Error('Isolated fixture does not expose ' + name);
  });
} } } };
const modified = source.replace(marker, '    globalThis.fixture = { replyResultLinks, LinkCards, MessageRow, ReplyResources, ReplyFileResource, replyFileSession, replyFileRefs, replyFilePreview, store, service: (fn) => { replyFileService = fn; } };\n' + marker);
vm.runInNewContext(modified, sandbox, { timeout: 2500 });

const { replyResultLinks, LinkCards, MessageRow, ReplyResources, ReplyFileResource, replyFileSession, replyFileRefs, replyFilePreview, store, service } = sandbox.fixture;
const t = (key, args) => ({ replyPreviewFile:'Preview ' + args?.name, replyPreviewUnavailable:'Could not preview' })[key] ?? key;
const desk = { id:'desk', name:'调度助手', handle:'desk', sessionId:'home:desk' };
const worker = { id:'worker', name:'研发助手', handle:'worker', sessionId:'home:worker' };
store.state = { bots:[desk, worker] };
store.tickets.set('task1', { view:{ id:'task1', botId:'worker', sessionId:'ticket:1' } });
const opened = [];
const reads = [];
const sessions = { byId:{ 'home:desk':{ cwd:'/fixture/home' }, 'ticket:1':{ cwd:'/fixture/task' } } };
let mountedSession;
let activePanel = 'bots';
let nextMount;
let adopting = true;
const navigated = [];
const sidebar = {
  mounted:{ getSnapshot:() => mountedSession },
  openResource(address) {
    if (adopting) {
      adopting = false;
      throw new Error('sidebarRight: no session surface is mounted');
    }
    opened.push(address);
  },
};
let stat = { ok:true, value:{ absolutePath:'/fixture/task/reports/结果 #1.pdf' } };
const workspaceFiles = { stat:async (sid, path, signal) => { reads.push({ sid, path, signal }); return stat; } };
const tabs = { candidates:() => ['file'] };
const resources = { sessions:{ list:{ getSnapshot:() => sessions } }, sidebarRight:sidebar, sidebarRightTabs:tabs, remote:{ workspaceFiles }, layout:{ panelInfo:{ getSnapshot:() => ({ activePanelId:activePanel }) } }, uiWorkspace:{ openSession(sid) {
  navigated.push(sid);
  activePanel = null;
  setTimeout(() => { mountedSession = nextMount ?? sid; }, 6);
} } };
service((name) => resources[name]);

const direct = 'https://example.test/progress.pdf';
const known = 'https://example.test/report/view-19';
const regular = 'https://example.test/wiki';
const text = `[进度 PDF](${direct}) [报告](${known}) [参考资料](${regular})`;
assert.deepEqual(Array.from(replyResultLinks(text, true), (item) => item.href), [direct, known]);
assert.deepEqual(Array.from(replyResultLinks(text, false), (item) => item.href), [direct]);
assert.equal(replyResultLinks('[缺陷单](https://example.test/issues/42) [验收证据](https://example.test/show/2) [PR #22](https://example.test/merge/22)',true).length, 3);
const numbered = '[#42](https://project.feishu.cn/fixture/bugs/detail/42) [#12](https://example.test/reference/12)';
assert.deepEqual(Array.from(replyResultLinks(numbered,true), (item) => item.href), ['https://project.feishu.cn/fixture/bugs/detail/42']);
assert.equal(replyResultLinks(numbered,false).length, 0);
assert.deepEqual(Array.from(replyResultLinks('`https://example.test/a.pdf`\n~~~\nhttps://example.test/b.pdf\n~~~\nhttps://user:pass@example.test/c.pdf\nfile:///private/a.pdf', true)), []);
assert.equal(replyResultLinks(`${direct} ${direct}`,true).length, 1);
const preserved = LinkCards({ t, text, except:[direct,known] });
assert.equal(preserved.attrs['data-dsh-bots-cards'], 1);
assert.equal(preserved.children[0][0].attrs.url, regular);
assert.equal(preserved.children[0][0].attrs.compact, true);
assert.equal(LinkCards({ t, text: text + ' https://example.test/extra', except:[direct,known] }), null);

const finishedArtifact = { path:'/fixture/task/reports/结果 #1.pdf', name:'reports/结果 #1.pdf' };
assert.equal(replyFileSession({ ticket:'task1' }, worker), 'ticket:1');
assert.equal(replyFileSession({ ticket:'task1' }, desk), '');
assert.equal(replyFileSession({ ticket:'unknown', thread:'panel:home%3Aworker' }, worker), '');
assert.equal(replyFileSession({ thread:'panel:home%3Adesk:root' }, desk), 'home:desk');
assert.equal(replyFileSession({ thread:'panel:another:root' }, desk), '');
assert.equal(replyFileSession({ thread:'slack:app:channel' }, desk), '');
const address = 'dsh-resource://file/session/ticket%3A1/reports/%E7%BB%93%E6%9E%9C%20%231.pdf';
assert.equal(replyFilePreview(finishedArtifact, 'ticket:1').address, address);
assert.equal(replyFilePreview(finishedArtifact, 'unknown'), null);
assert.equal(replyFilePreview(finishedArtifact, 'home:desk'), null);
for (const bad of [
  { path:'/fixture/task/../private.pdf', name:'../private.pdf' },
  { path:'/fixture/task/../private.pdf', name:'reports/../../private.pdf' },
  { path:'/private/private.pdf', name:'/private/private.pdf' },
  { path:'/private/private.pdf', name:'reports/private.pdf' },
  { path:'/fixture/task/reports/name.pdf', name:'reports//name.pdf' },
]) assert.equal(replyFilePreview(bad, 'ticket:1'), null);
const originalWorkspace = resources.uiWorkspace;
resources.uiWorkspace = {};
assert.equal(replyFilePreview(finishedArtifact,'ticket:1'), null);
resources.uiWorkspace = originalWorkspace;
assert.equal(replyFilePreview(finishedArtifact,'ticket:1').address, address);
tabs.candidates = () => [];
assert.equal(replyFilePreview(finishedArtifact,'ticket:1'), null);
tabs.candidates = () => ['file'];

function flatten(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (typeof node.tag === 'function') return flatten(node.tag({ ...node.attrs, children: node.children }));
  return [node, ...flatten(node.children)];
}
function fileControl(file, sid) {
  return ReplyFileResource({ t, file, sessionId:sid }).children[0];
}
const m = { id:'m1', from:'worker', to:'user', kind:'reply', ticket:'task1', text, status:'done', files:[finishedArtifact], at:Date.now() };
const markdown = '[验收文件](/fixture/task/reports/结果%20%231.pdf) [另一个](</fixture/task/reports/另 一个.md>) ' +
 '[非工作区](/private/private.pdf) [隐私文件](/fixture/task/.env) [跳转](/fixture/task/reports/../../private.txt) [原始文件](file:///fixture/task/reports/raw.md) [损坏](/fixture/task/reports/invalid%path.pdf) ' +
 '`[代码链接](/fixture/task/reports/example.pdf)` /fixture/task/reports/not-a-markdown-link.md';
const local = replyFileRefs({ text:markdown, files:[finishedArtifact] }, 'ticket:1');
assert.deepEqual(Array.from(local, ref => ref.name), ['reports/结果 #1.pdf', 'reports/另 一个.md']);
assert.equal(replyFileRefs({ text:markdown }, 'unknown').length, 0);
assert.equal(replyFileRefs({ text:markdown, error:'failure' }, 'ticket:1').length, 0);
const reply = flatten(MessageRow({ t,m,botId:'desk',grouped:false,names:new Map() }));
assert.equal(reply.filter((node) => node.attrs['data-dsh-bots-reply-link']).length, 2);
assert.equal(reply.filter((node) => node.attrs['data-dsh-bots-reply-file']).length, 1);
assert.equal(reply.filter((node) => node.attrs['data-dsh-bots-cards']).length, 1);
const errorReply = flatten(MessageRow({ t,m:{ ...m,error:'failed' },botId:'desk',grouped:false,names:new Map() }));
assert.equal(errorReply.filter((node) => node.attrs['data-dsh-bots-reply-link']).length, 0);
assert.equal(errorReply.filter((node) => node.attrs['data-dsh-bots-cards']).length, 1);
const inertFile = fileControl({ name:'/private/secret.pdf',path:'/private/secret.pdf' },'ticket:1');
assert.equal(inertFile.tag, 'span');
assert.equal(inertFile.attrs.title, 'secret.pdf');
assert.equal(inertFile.attrs.onClick, undefined);
assert(!JSON.stringify(inertFile).includes('/private'));
assert.equal(ReplyResources({ t,files:[],links:[],sessionId:'ticket:1' }), null);

async function checkOpen() {
  const lookup = [];
  sandbox.fetch = async (path) => {
    lookup.push(path);
    return { ok: true, json: async () => ({ id: 'first-visit', botId: 'worker', sessionId: 'ticket:1' }) };
  };
  const directReply = { ...m, ticket: 'first-visit', text: '[验收文件](/fixture/task/reports/结果%20%231.pdf)', files: [] };
  effects.length = 0;
  const directRow = () => flatten(MessageRow({ t, m: directReply, botId: 'worker', grouped: false, names: new Map() }));
  assert.equal(directRow().filter((node) => node.attrs['data-dsh-bots-reply-file']).length, 0);
  for (const effect of effects.splice(0)) effect();
  await store.tickets.get('first-visit')?.p;
  assert.deepEqual(lookup, ['/__dsh_bots/tickets/first-visit']);
  assert.ok(directRow().some((node) => node.tag === 'button' && node.attrs['aria-label'] === 'Preview 结果 #1.pdf'));

  const button = fileControl(finishedArtifact, 'ticket:1');
  assert.equal(button.tag,'button');
  assert.equal(button.attrs['aria-label'],'Preview 结果 #1.pdf');
  await button.attrs.onClick();
  assert.equal(reads[0].sid, 'ticket:1');
  assert.equal(reads[0].path, 'reports/结果 #1.pdf');
  assert.equal(navigated[0], 'ticket:1');
  assert.equal(opened[0], address);
  stat = { ok:false };
  await button.attrs.onClick();
  assert.equal(opened.length, 1);
  assert.equal(states.at(-1), 'failed');
  stat = { ok:true, value:{ absolutePath:'/private/redirected.pdf' } };
  await button.attrs.onClick();
  assert.equal(opened.length, 1);
  assert.equal(states.at(-1), 'failed');
  assert.equal(navigated.length, 1);
  stat = { ok:true, value:{ absolutePath:'/fixture/task/reports/结果 #1.pdf' } };
  mountedSession = undefined;
  activePanel = 'bots';
  nextMount = 'another-chat';
  await button.attrs.onClick();
  assert.equal(opened.length, 1);
  assert.equal(mountedSession, 'another-chat');
  assert.equal(navigated.length, 2);
  mountedSession = undefined;
  activePanel = 'bots';
  const originalStat = workspaceFiles.stat;
  workspaceFiles.stat = async () => { activePanel = 'another-panel'; return stat; };
  await button.attrs.onClick();
  workspaceFiles.stat = originalStat;
  assert.equal(opened.length, 1);
  assert.equal(navigated.length, 2);
  process.stdout.write('reply deliverables: rendering, named links, local Markdown constraints, unchanged ordinary previews, exact native-session navigation, denied/redirected stat, and host-confirmed open passed\n');
}
checkOpen().catch((error) => {
  process.stderr.write(String(error.stack));
  process.exitCode = 1;
});
