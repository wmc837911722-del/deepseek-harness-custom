import { rustCall } from './rust-core.mjs';

export const normalizeInvestigation = value => rustCall('bots.investigation.normalize', value);
export const normalizeInvestigationEvidence = value => rustCall('bots.investigation.evidence', value);
export class MissingInvestigationScope extends Error {}

// Keep journal events, credentials and unrelated ticket contents out of saved evidence.
function scope(ticket) {
  if (!ticket) return null;
  const { id, botId, investigation, ended, archivedAt, lastHumanAt, lastRequesterAt,
    startedAt, investigationAttemptAt } = ticket;
  return { id, botId, investigation, ended, archivedAt, lastHumanAt, lastRequesterAt, startedAt, investigationAttemptAt };
}

const links = children => children.map(child => ({
  ...scope(child), parentId: child?.parentId, requester: child?.requester,
  reports: Array.isArray(child?.reports) ? child.reports.slice(-1) : [],
}));

export function investigationExecution(ticket, events, evidence) {
  return rustCall('bots.investigation.execution', {
    ticket: scope(ticket), reference: evidence?.reference,
    events: events?.filter?.(event => event?.type === 'tool/call' || event?.type === 'tool/result'),
  }) ?? undefined;
}

export function investigationAssignment(input, { parent, target, projectDir, children = [] } = {}) {
  const result = rustCall('bots.investigation.assign', {
    input, parent: scope(parent), projectDir, children: links(children),
    target: target && { name: target.name, handle: target.handle, role: target.role, lead: target.lead, team: target.team },
  });
  if (result?.missingScope) throw new MissingInvestigationScope(result.missingScope);
  return result;
}

export function investigationReport(ticket, status, evidence, children = []) {
  return rustCall('bots.investigation.report', { ticket: scope(ticket), status, evidence, children: links(children) });
}
