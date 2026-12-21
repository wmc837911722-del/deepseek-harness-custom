import { rustCall } from './rust-core.mjs';
import { attachmentRefs } from './files.mjs';

// Only the IM listener can derive this scope. Save opaque references alongside
// the existing image IDs. Never persist upload receipts, native paths or bytes.
export function mobileFiles(scope, content) {
  if (!Array.isArray(content) || !rustCall('bots.delivery.prepare', { scope })) return {};
  const inboundFiles = attachmentRefs(content.filter(b => b?.type === 'file').map(b => b.attachment));
  return inboundFiles.length ? { inboundFiles } : {};
}

// A second message can name an earlier upload. An explicit selector and a
// single current verified source are both required, even for a ticket follow-up.
export function earlierUploads(store, bot, thread, scope, origins, ticketKey) {
  if (!rustCall('bots.delivery.source', { bot, scope, origins: Array.from(origins?.keys() ?? []), ticketKey })) return [];
  const messages = store.messages({ bot, limit: 2000, roots: false });
  const rows = messages.map(({ kind, from, to, thread, mediaScope, ticket, via, hidden, movedTo, notSent }) =>
    ({ kind, from, to, thread, mediaScope, ticket, via, hidden, movedTo, notSent }));
  return rustCall('bots.delivery.uploads', { bot, thread, scope, rows }).map(index => messages[index]);
}
