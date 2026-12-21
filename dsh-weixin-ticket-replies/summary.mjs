import { rustCall } from './rust-core.mjs';

// Bots truncates previews by UTF-16 code units. Preserve an unmatched final
// high surrogate exactly across the UTF-8 bridge, without accepting a real
// replacement character in its place. Never trust this internal tag on input.
function encodePreview(row) {
  if (!row || typeof row !== 'object') return row;
  const { __imHighSurrogate, ...clean } = row;
  if (typeof row.text !== 'string' || row.text.isWellFormed()) return clean;
  const last = row.text.charCodeAt(row.text.length - 1);
  if (last >= 0xd800 && last <= 0xdbff && row.text.slice(0, -1).isWellFormed()) {
    clean.text = row.text.slice(0, -1);
    clean.__imHighSurrogate = last;
  } else clean.text = null;
  return clean;
}

function decodePreview(row) {
  if (row.__imHighSurrogate !== undefined) {
    row.text += String.fromCharCode(row.__imHighSurrogate);
    delete row.__imHighSurrogate;
  }
  return row;
}

export function logMessages(raw, ids) {
  // Keep ordinary JSONL in Rust, including visibility and patch checks.
  if (/\\u[dD][89a-fA-F]|__imHighSurrogate/u.test(raw)) {
    raw = raw.split('\n').map(line => {
      try { return JSON.stringify(encodePreview(JSON.parse(line))); }
      catch { return line; }
    }).join('\n');
  }
  return rustCall('im.messages', { raw, ids }).map(decodePreview);
}

export const matchingSummary = (row, evidence) => rustCall('im.matchingSummary', { row: encodePreview(row), evidence });
export const visibleSummary = row => rustCall('im.visibleSummary', encodePreview(row));

// Collect committed facts synchronously. Preserve ICU collation from the
// original ledger so an existing key stays stable across the upgrade.
export function candidates(messages, tickets, bindings, ledger, mode = 'all', current = true) {
  const ids = [...new Set(tickets.map(t => t?.id).filter(id => typeof id === 'string'))];
  const input = { messages: messages.map(encodePreview), tickets, bindings, mode, current };
  if (mode !== 'summary') {
    input.assignees = Object.fromEntries(ids.map(id => [id, ledger.dispatchAssignee(id)]));
    input.deliveries = Object.fromEntries(messages.filter(m => typeof m?.id === 'string')
      .map(m => [m.id, ledger.getDelivery(m.id)]));
  }
  if (mode !== 'worker' && messages.some(m => m?.weixinSummary)) {
    input.rpcs = Object.fromEntries(ids.map(id => [id, ledger.dispatchRpcs(id)]));
    input.order = Object.fromEntries(ids.sort((a,b) => a.localeCompare(b)).map((id, i) => [id, i]));
  }
  const result = rustCall('im.candidates', input);
  for (const row of result) decodePreview(row.message);
  return result;
}

export const summaryReports = (messages, tickets, bindings, ledger) =>
  candidates(messages, tickets, bindings, ledger, 'summary', false);

// Only the host knows how to preserve an unmatched UTF-16 code unit. The
// actual evidence comparison and the decision to send remain in Rust.
export function sameCandidate(expected, current) {
  const snapshot = ({ message, reportKey, text, binding, evidence, summaryTickets }) => ({
    message: encodePreview({ id: message.id, at: message.at, ticket: message.ticket, text: message.text }),
    reportKey, text, binding, evidence, summaryTickets,
  });
  return rustCall('im.fresh', { expected: snapshot(expected), current: current && snapshot(current) });
}
