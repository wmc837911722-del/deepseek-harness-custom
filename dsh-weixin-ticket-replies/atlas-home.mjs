import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

// Called inside the channel's per-conversation binding lock, after native DS Bot
// bindings have had the first chance to resolve. Never infer membership by title.
export async function resolveWeixinAtlasHome({
  state, harness, key, ownerUserId, signal,
  home = process.env.DSH_HOME || join(homedir(), '.dsh'),
}) {
  if (!ownerUserId || key !== `p2p:${ownerUserId}` || typeof state.atlasHomeFor !== 'function') return null;
  const previous = state.sessionFor(key);
  const workspace = harness.currentConversationWorkspace?.(key);
  if (!previous || typeof workspace !== 'string' || !isAbsolute(workspace)) return null;
  const [roster, topics, registry] = await Promise.all([
    readJson(join(home, 'cache/bots/bots.json')),
    readJson(join(home, 'cache/bots/topics.json')),
    readJson(join(home, 'storages/workspace.json')),
  ]);
  signal?.throwIfAborted();
  if (!Array.isArray(roster?.bots) || !Array.isArray(registry?.global?.archivedSessionIds)) return null;
  const primaries = roster.bots.filter(bot => bot?.role === 'primary');
  const bot = primaries[0];
  if (primaries.length !== 1 || !bot.id || !bot.sessionId) return null;
  const topic = topics?.bots?.[bot.id];
  const enrolledBotId = state.atlasHomeFor(key);
  // A verified enrollment names one Bot. Changing the dispatcher never
  // transfers it to another Bot; manual session binding clears the stamp.
  if (enrolledBotId && enrolledBotId !== bot.id) return null;
  const ownsPrevious = enrolledBotId === bot.id
    || topic?.current?.sessionId === previous
    || (Array.isArray(topic?.history) && topic.history.some(item => item?.sessionId === previous));
  if (!ownsPrevious) return null;
  if (state.sessionFor(key) !== previous || harness.currentConversationWorkspace(key) !== workspace) {
    throw Object.assign(new Error('微信会话绑定已变更。'), { code: 'workspace-session-stale' });
  }
  const archived = registry.global.archivedSessionIds;
  const next = bot.sessionId;
  // Bot store, workspace registry and topic history commit separately during a
  // rotation. Keep the old binding while the new topic is being published.
  if (topic?.current?.sessionId !== next || archived.includes(next)) return previous;
  const spaces = Object.values(registry.tables?.workspaces ?? {});
  const owners = spaces.filter(space => Array.isArray(space?.sessionIds) && space.sessionIds.includes(next));
  if (owners.length !== 1 || typeof owners[0].path !== 'string' || !isAbsolute(owners[0].path)
    || resolve(owners[0].path) !== resolve(workspace)) return null;
  // A concurrent /new, /go or workspace switch must win. The persisted stamp
  // only applies to this exact binding, even after Bots trims its 50-topic history.
  const saved = await state.setSession(key, next, { expectedSessionId: previous, atlasBotId: bot.id, title: bot.name });
  if (saved === false) throw Object.assign(new Error('微信会话绑定已变更。'), { code: 'workspace-session-stale' });
  return next;
}
