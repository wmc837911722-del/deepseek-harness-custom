const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[2], 'utf8');
const react = {
  createElement: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children }),
  useEffect() {},
  useRef(value) { return { current:value }; },
  useState(value) { return [value, () => {}]; },
};
const requests = [];
const sandbox = {
  URL, window: { __ModuleLoader__: { load({factory}) {
    factory(name => {
      if (name === 'react') return react;
      throw new Error('No runtime service required by this fixture ' + name);
    });
  } } },
  fetch: async (url, init) => {
    requests.push({url,init});
    return { ok:true, json:async () => ({ok:true}) };
  },
  testView: { data:{
    room:{ id:'cr-test', title:'验收协作', members:[{id:'a',available:true},{id:'b',available:true}] },
    items:[
      { id:'cm-record', at:Date.now(), from:'user', text:'给两位机器人任务', recipients:['a','b'],
        tasks:[{id:'task-a',botId:'a',stage:'failed',asking:false}], retryable:true },
      { id:'task-a:report', at:Date.now(), from:'a', text:'需要确认', status:'blocked', ticketId:'task-a' },
    ],
  }, reload() {} },
};
const marker = '    function ChatTab({ t, bot, env, toast }) {';
const hook = '    function useJson(path, ms = 0) {';
assert(source.includes(marker) && source.includes(hook));
const modified = source.replace(marker, '    globalThis.fixture = { CollaborationRoom, CollaborationMembers, store };\n' + marker)
  .replace(hook, hook + "\n      if (globalThis.testView) return globalThis.testView;");
vm.runInNewContext(modified, sandbox, { timeout:2000 });
const { CollaborationRoom, CollaborationMembers, store } = sandbox.fixture;
const t = (key) => ({ collaborationSharing:'成员共享会话记录。选择的机器人负责处理这条消息。', report_blocked:'受阻' })[key] ?? key;
store.state = { bots:[{id:'a',name:'研发',handle:'dev'},{id:'b',name:'测试',handle:'qa'}] };
function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string') return [node];
  if (typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (typeof node.tag === 'function') return expand(node.tag({ ...node.attrs, children:node.children }));
  return [node, ...expand(node.children)];
}
async function verify() {
  const nodes = expand(CollaborationRoom({t,bot:{id:'a'},roomId:'cr-test',onBack(){},onClose(){}}));
  assert(nodes.includes('成员共享会话记录。选择的机器人负责处理这条消息。'));
  assert(nodes.includes('受阻'));
  const blockedDetails = nodes.find((node) => node?.attrs?.['data-dsh-bots-collaboration-task'] === 'task-a');
  assert.equal(blockedDetails.tag, 'button');
  blockedDetails.attrs.onClick();
  assert.equal(store.nav.ticket, 'task-a');
  assert.equal(store.nav.view, 'tasks');
  assert.equal(requests.length, 0, 'task detail uses the established local navigation, not a send');
  const retry = nodes.find((node) => node?.attrs?.['data-dsh-bots-collaboration-retry'] === 'cm-record');
  await retry.attrs.onClick();
  assert.equal(requests[0].url, '/__dsh_bots/collaboration/a/cr-test');
  assert.deepEqual(JSON.parse(requests[0].init.body), { id:'record', text:'给两位机器人任务',recipients:['a','b'] });
  let checked;
  const picker = expand(CollaborationMembers({ t,label:'发送给',members:[{id:'a',available:true},{id:'b',available:false}],picked:[],onChange:(value) => { checked = Array.from(value); } }));
  const inputs = picker.filter((node) => node?.tag === 'input');
  assert.equal(inputs[1].attrs.disabled,true);
  assert.equal(inputs[0].attrs.checked,false);
  inputs[0].attrs.onChange({target:{checked:true}});
  assert.deepEqual(checked,['a']);
  console.log('collaboration client passed: shared-history copy, blocked task navigation, persisted retry payload, and recipient selection');
}
verify().catch((error) => {
  process.stderr.write(String(error.stack));
  process.exitCode = 1;
});
