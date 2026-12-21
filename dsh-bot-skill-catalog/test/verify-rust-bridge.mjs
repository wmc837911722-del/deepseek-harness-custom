import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const root = resolve(process.argv[2]);
const load = path => import(pathToFileURL(join(root, path)));
const { rustCall } = await load('lib/rust-core.mjs');
const wasm = new WebAssembly.Module(readFileSync(join(root, 'lib/dsh_core.wasm')));
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
assert.throws(() => rustCall('codex.policy', {}), /Unsupported domain/);
const { turnNamesBot } = await load('lib/teams.mjs');
const assistant = (id, prefix) => ({
  team: 'office', id, name: prefix + ' · 小王',
  handle: 'wx-' + createHash('sha256').update(id).digest('hex').slice(0, 24),
  apps: [{ enabled: true, serverName: 'secretary', template: 'mcp-stdio', config: { args: ['fixture', 'context', id] } }],
});
const lead = { handle: 'secretary-coordinator', lead: true, team: 'office' };
const current = assistant('first', '联系人助理');
const prior = assistant('second', '董事长助理');
for (const bot of [current, prior]) {
  assert.equal(turnNamesBot(['看看小王'], bot, [lead, bot]), true);
  assert.equal(turnNamesBot(['看看小王'], bot, [lead, current, prior]), false);
  assert.equal(turnNamesBot(['不要看小王'], bot, [lead, bot]), false);
}
const { apply } = await load('role-skill-catalog.mjs');
let lookup;
apply({ on(key, fn) { assert.equal(key, 'internal/get'); lookup = fn; } });
const agent = { session: { id: 'ordinary' } };
const caller = {
  fiber: { entry: { options: { name: '@deepseek-ai/dsh-agent-loop' } } },
  get: () => ({ ownsAgent: () => false, resolveTools: () => assert.fail('ordinary session intercepted') }),
};
const prompt = lookup(caller, 'systemPrompt', null, () => ({ assemble: context => context }));
const context = { scope: agent, toolStep: { agent, constructor: { capture: () => assert.fail('step recaptured') } } };
assert.equal(await prompt.assemble(context), context);

const { mountMcp } = await load('lib/mcp-host.mjs');
let released, starts = 0;
const cleanup = new Promise(resolve => { released = resolve; });
class Host {
  validate(config) { return config; }
  mount() { starts++; return { ready: Promise.resolve(starts), dispose: () => cleanup }; }
}
const scoped = { ctx: { isolate: name => ({ name }) } };
const attach = () => mountMcp(scoped, { McpClientHost: Host }, { serverName: 'fake' });
const first = attach();
assert.equal(await first.ready, 1);
const stopping = first.dispose();
const second = attach();
await Promise.resolve();
assert.equal(starts, 1);
released({ closeConfirmed: true });
await stopping;
assert.equal(await second.ready, 2);
await second.dispose();
console.log('PASS Rust isolation, assistant aliases, non-Bot tools and scoped MCP replacement');
