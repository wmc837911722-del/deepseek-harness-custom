import { basename, dirname, isAbsolute } from 'node:path';
import { rustCall } from './rust-core.mjs';

const identity = bot => bot && ({
  id: bot.id, name: bot.name, team: bot.team, handle: bot.handle, lead: bot.lead, role: bot.role,
});

export const teamIdFor = (name, taken) => rustCall('bots.teams.id', { name, taken: [...taken] });
export const namesBot = (text, bot) => rustCall('bots.teams.names', { text, bot: identity(bot) });

export function departmentHead(roster, member) {
  const index = rustCall('bots.teams.head', { roster: roster.map(identity), bot: identity(member) });
  return index === null ? null : roster[index];
}

export function visibleColleagues(roster, actor) {
  const indices = rustCall('bots.teams.visible', { roster: roster.map(identity), role: actor?.role });
  return indices.map(index => roster[index]);
}

function bindings(bot) {
  return (bot.apps ?? []).filter(app => app.enabled && app.template === 'mcp-stdio' && app.serverName === 'secretary');
}

// Paths must pass the host platform's path checks. Only project the matching
// executable and its arguments, never the MCP environment.
function officeIdentity(bot) {
  const result = identity(bot);
  for (const app of bindings(bot)) {
    const { command, args } = app.config ?? {};
    if (typeof command !== 'string' || !isAbsolute(command) || !Array.isArray(args) ||
        typeof args[0] !== 'string' || !isAbsolute(args[0]) || basename(args[0]) !== 'secretary.py' ||
        basename(dirname(args[0])) !== 'dsh-secretary') continue;
    if (args[1] === 'provision' && args.length === 2) result.provision ??= { command, args };
    if (args[1] === 'context' && args.length === 3) result.context ??= { command, args };
  }
  return result;
}

export function isContactOfficeLead(bot, roster, teamNames) {
  return rustCall('bots.teams.office', { bot: officeIdentity(bot), roster: roster.map(officeIdentity), teamNames });
}

function contactIdentity(bot) {
  const links = bindings(bot);
  const args = links.length === 1 && links[0].config?.args;
  const contact = Array.isArray(args) && args.length === 3 && args[1] === 'context' ? args[2] : undefined;
  return { ...identity(bot), contact };
}

export function turnNamesBot(texts, bot, roster) {
  texts = texts.map(text => String(text ?? '').toWellFormed());
  return rustCall('bots.teams.turn', { texts, bot: contactIdentity(bot), roster: roster.map(contactIdentity) });
}

export function checkTeam(team, zh, aliases, teams, roster) {
  rustCall('bots.teams.preflight', {
    id: team.id, lead: team.lead, handles: team.bots.map(b => b.handle), zh, aliases,
    teams: teams.map(({ id, name }) => ({ id, name })), roster: roster.map(identity),
  });
}
