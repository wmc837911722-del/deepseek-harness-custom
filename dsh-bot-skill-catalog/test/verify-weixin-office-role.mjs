import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageDir = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const { personaText } = await import(pathToFileURL(join(packageDir, 'lib/prompt.mjs')));
const relay = '将面向用户的正文原样转报';
const office = 'office-fixture';
function app(mode, ...rest) {
  return {
    enabled: true, template: 'mcp-stdio', serverName: 'secretary',
    config: { command: '/usr/bin/python3', args: ['/fixture/dsh-secretary/secretary.py', mode, ...rest] },
  };
}
const lead = {
  id: 'verified-owner', handle: 'new-office-manager', role: 'bot', lead: true, team: office,
  name: '实际负责人', apps: [app('provision')], skills: [], persona: '自定义协作说明。',
};
const fakeContact = 'test-binding';
const contact = {
  id: 'contact', handle: 'wx-' + createHash('sha256').update(fakeContact).digest('hex').slice(0, 24),
  role: 'bot', team: office, name: 'Synthetic contact', apps: [app('context', fakeContact)], skills: [],
};
const prompt = (bot, teamName = '董事长办公室', workers = [], options = {}) =>
  personaText(bot, [bot, ...workers], { teamNames: { [office]: teamName }, ...options });
assert.ok(prompt(lead).includes(relay), 'first turn of a newly named lead with the office provision app');
assert.ok(prompt(lead, '改名后的部门', [contact]).includes(relay), 'the actual scoped contact bindings preserve office lineage');
assert.ok(!prompt({ ...lead, name: '董事长办公室主任', apps: [] }).includes(relay), 'a title grants nothing');
assert.ok(!prompt(lead, '研发部').includes(relay), 'an unrelated team with the app is not the office');
const former = { ...lead, id: 'former', handle: 'office-coordinator', team: 'other-department', lead: false };
assert.ok(!prompt(lead, '董事长办公室', [contact, former]).includes(relay), 'conflicting lineage cannot silently reassign the office');
assert.ok(!prompt(lead, '董事长办公室', [contact, { ...former, handle: 'secretary-coordinator' }]).includes(relay), 'existing office handle must still protect conflicting lineage');
assert.ok(!prompt(lead, '董事长办公室', [{ ...lead, id: 'ambiguous', handle: 'second-lead' }]).includes(relay));
assert.ok(!prompt({ ...lead, persona: '## 转报联系人助理的回复建议\nExisting rule.' }).includes(relay));
assert.ok(prompt(lead).includes(lead.persona), 'custom persona remains intact');
console.log('Verified qualified replacement office lead gets relay rules on first prompt without extra tools or duplicate instructions.');
