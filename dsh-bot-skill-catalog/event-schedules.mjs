import { rustCall } from './rust-core.mjs';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function project(ticket) {
  if (!ticket) return null;
  const { id, botId, ended, archivedAt } = ticket;
  return { id, botId, ended, archivedAt };
}

/** A temporary file is complete before it becomes visible as a rule, claim or result. */
function writeAtomically(path, value, exclusive = false) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
    return true;
  } catch (error) {
    if (exclusive && error.code === 'EEXIST') return false;
    throw error;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** One opt-in rule per source ticket. Claim before native delivery, so interrupted sends are never replayed. */
export function createEventSchedules({ directory, findTicket, findSchedule, runSchedule, flushTickets, isActive = () => true, maxWorking = () => 1, now = Date.now }) {
  const configPath = (id) => join(directory, `${id}.rule.json`);
  const claimPath = (id) => join(directory, `${id}.claim.json`);
  const statusPath = (id) => join(directory, `${id}.result.json`);
  const get = (ticketId) => {
    if (!rustCall('bots.validTicket', ticketId)) return null;
    const rule = read(configPath(ticketId));
    if (!rule || !rustCall('bots.events.rule', { ticketId, rule })) return null;
    return rule;
  };
  const ownedOpenTicket = (botId, ticketId) => {
    const source = findTicket(ticketId);
    rustCall('bots.events.owner', { ticket: project(source), ticketId, botId });
    return source;
  };
  const configRecords = () => {
    let entries;
    try {
      entries = readdirSync(directory);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return entries.filter((file) => file.endsWith('.rule.json')).map((file) => get(file.slice(0, -10))).filter(Boolean);
  };
  const view = (rule) => {
    const claim = read(claimPath(rule.ticketId));
    const result = claim?.state === 'claimed' ? read(statusPath(rule.ticketId)) : null;
    const source = claim ? null : findTicket(rule.ticketId);
    const waiting = rustCall('bots.events.waiting', { ticket: project(source), rule });
    const { actionPromptHash, ...visible } = rule;
    return { ...visible, ...(result ?? claim ?? { state: waiting }) };
  };
  const sourceCompleted = (ticket, rule) => rustCall('bots.events.completed', { ticket: project(ticket), rule });
  const deliver = async (ticket) => {
    if (!isActive()) return;
    const rule = get(ticket.id);
    if (!rule || !sourceCompleted(ticket, rule) || existsSync(claimPath(ticket.id)) || !flushTickets()) return;
    const completedAt = ticket.ended.at;
    let action;
    let preflightFailed = false;
    try {
      action = await findSchedule(rule.botId, rule.scheduleId);
    } catch {
      preflightFailed = true;
    }
    const latest = findTicket(rule.ticketId);
    if (!isActive() || !sourceCompleted(latest, rule) || latest.ended.at !== completedAt || !flushTickets()) return;
    const claim = { state: rustCall('bots.events.claim', {
      target: { status: action?.status, prompt: action?.prompt }, rule, failed: preflightFailed,
    }), at: now() };
    if (!writeAtomically(claimPath(rule.ticketId), claim, true) || claim.state !== 'claimed') return;
    const outcome = {};
    try {
      outcome.delivered = await runSchedule({
        botId: rule.botId, ticketId: rule.ticketId, scheduleId: rule.scheduleId,
        prompt: action.prompt, sessionId: action.target?.sessionId,
      });
    } catch {
      // The native scheduler may have accepted delivery before a failure reached this process.
      outcome.failed = true;
    }
    writeAtomically(statusPath(rule.ticketId), { state: rustCall('bots.events.result', outcome), at: now() });
  };
  // Serialize live notifications with recovery for the same Bot. The
  // exclusive disk claim still arbitrates races across plugin instances.
  const pending = new Map();
  const homes = new Map();
  const observe = async (ticket) => {
    if (!isActive() || !rustCall('bots.events.trigger', { ticket: project(ticket) })) return;
    const { id, botId } = ticket;
    if (pending.has(id)) return pending.get(id);
    const previous = homes.get(botId) ?? Promise.resolve();
    const done = previous.catch(() => {}).then(() => deliver(ticket)).finally(() => {
      pending.delete(id);
      if (homes.get(botId) === done) homes.delete(botId);
    });
    pending.set(id, done);
    homes.set(botId, done);
    return done;
  };
  return {
    async add({ botId, ticketId, scheduleId, confirmed, expectedPrompt } = {}) {
      rustCall('bots.events.confirm', { botId, ticketId, scheduleId, confirmed });
      ownedOpenTicket(botId, ticketId);
      const target = await findSchedule(botId, scheduleId);
      const actionPromptHash = rustCall('bots.events.confirmPrompt', {
        target: { status: target?.status, prompt: target?.prompt }, expected: expectedPrompt,
      });
      const source = ownedOpenTicket(botId, ticketId);
      const rule = {
        botId, ticketId, scheduleId, title: source.title, scheduleTitle: target.title,
        actionPromptHash, createdAt: now(),
      };
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!writeAtomically(configPath(ticketId), rule, true)) throw new Error('This task already has a one-time rule.');
      return view(rule);
    },
    list(botId) {
      const rules = configRecords();
      return rustCall('bots.events.list', { botId, rules }).map(i => view(rules[i]));
    },
    cancel(botId, ticketId) {
      const rule = get(ticketId);
      const state = rustCall('bots.events.cancel', { botId, ticketId, rule });
      if (!writeAtomically(claimPath(ticketId), { state, at: now() }, true)) {
        rustCall('bots.events.cancel', { botId, ticketId, rule, state: view(rule).state });
      }
      return view(rule);
    },
    observe,
    async recover() {
      const rules = configRecords();
      const lanes = rustCall('bots.events.recover', { rules, limit: maxWorking() });
      const errors = [];
      await Promise.all(lanes.map(async lane => {
        for (const index of lane) {
          if (!isActive()) break;
          try { await observe(findTicket(rules[index].ticketId)); }
          catch (error) { errors.push(error); }
        }
      }));
      if (errors.length) throw new AggregateError(errors, 'Some event rules could not be recovered.');
    },
  };
}
