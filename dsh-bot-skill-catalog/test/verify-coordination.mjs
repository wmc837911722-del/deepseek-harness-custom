import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageRoot = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'))
const { personaText } = await import(pathToFileURL(join(packageRoot, 'lib/prompt.mjs')))
const teamNames = { engineering: '研发部', support: '办公室' }
function member(handle, team, extra = {}) {
  return { id: handle, handle, name: handle, role: 'bot', team, skills: [], bio: handle + ' scope',
    persona: 'Approval is required before deployment.', ...extra }
}
const roster = [
  member('primary', '', { role: 'primary' }), member('manager', 'engineering', { lead: true }),
  member('implementer', 'engineering'), member('tester', 'engineering'),
  member('support-lead', 'support', { lead: true }), member('support-agent', 'support'),
]
function render(bot, ticket, members = roster) {
  const out = personaText(bot, members, { dispatcher: 'router', tickets: true, teamNames, ticket })
  assert.ok(out.includes(bot.persona))
  return out
}
for (const bot of roster) {
  const ticket = { id: 'ticket-unit', title: 'Fixture', requester: { kind: 'bot', botId: 'manager' } }
  for (const [mode, out] of [['home', render(bot)], ['ticket', render(bot, ticket)]]) {
    assert.match(out, /ready, independent assignments in the same model response/, bot.handle + ' ' + mode)
    assert.match(out, /when the roster lacks .*details/, bot.handle + ' ' + mode)
    for (const peer of roster) {
      const visible = bot.role !== 'primary' || peer.id === bot.id || peer.lead === true;
      assert.equal(out.includes('@' + peer.handle), visible, bot.handle + ' sees ' + peer.handle);
    }
    assert.ok(!out.includes('each opens a task whose report comes back to you'))
    if (mode === 'ticket') {
      assert.match(out, /leave out `to` and give a `status`/)
      assert.match(out, /A colleague named in the brief is not automatically the requester/)
      assert.match(out, /Use `to` when assigning separate work/)
    }
  }
}
const lead = roster.find(bot => bot.lead)
const homeLead = render(lead)
const ticketLead = render(lead, { id: 'lead-ticket', title: 'Fixture', requester: { kind: 'user' } })
for (const prompt of [homeLead, ticketLead]) {
  const section = prompt.split('## You lead ')[1]
  assert.ok(section)
  if (prompt === homeLead) assert.ok(section.includes('report_to: "me"'))
  if (prompt === ticketLead) assert.match(section, /sub-task reports return to this task automatically/)
  assert.ok(!section.includes('a plan bigger than a quick fix you check with the person'))
}
for (const bot of roster) {
  const legacy = personaText(bot, roster, {dispatcher: 'hands-on', tickets: false, teamNames})
  assert.match(legacy, /ready, independent assignments in the same model response/)
  assert.match(legacy, /Bot message from @/)
  assert.ok(!legacy.includes('A colleague named in the brief is not automatically the requester'))
}
const solo = member('solo', '', { role: 'primary' })
assert.ok(!render(solo, undefined, [solo]).includes('ready, independent assignments'))
console.log('Verified shared handoff instructions in 12 home/task and 6 legacy direct-message cases, team-lead return routes and a solo bot.')
