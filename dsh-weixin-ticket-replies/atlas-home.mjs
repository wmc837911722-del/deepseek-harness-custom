import { rustCall } from './rust-core.mjs';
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
  if (typeof state.atlasHomeFor !== 'function' || !rustCall('im.atlasOwner', { owner: ownerUserId, key })) return null;
  const previous = state.sessionFor(key);
  const workspace = harness.currentConversationWorkspace?.(key);
  if (!previous || typeof workspace !== 'string' || !isAbsolute(workspace)) return null;
  const [roster, topics, registry] = await Promise.all([
    readJson(join(home, 'cache/bots/bots.json')),
    readJson(join(home, 'cache/bots/topics.json')),
    readJson(join(home, 'storages/workspace.json')),
  ]);
  signal?.throwIfAborted();
  const decision = rustCall('im.atlas', {
    bots: roster?.bots, topics: topics?.bots, archived: registry?.global?.archivedSessionIds,
    spaces: Object.values(registry?.tables?.workspaces ?? {}).map(space => ({
      sessionIds: space?.sessionIds, path: typeof space?.path === 'string' && isAbsolute(space.path) ? resolve(space.path) : null,
    })),
    previous, workspace: resolve(workspace), enrolled: state.atlasHomeFor(key),
    stale: state.sessionFor(key) !== previous || harness.currentConversationWorkspace(key) !== workspace,
  });
  if (!decision) return null;
  if (decision.stale) throw Object.assign(new Error('微信会话绑定已变更。'), { code: 'workspace-session-stale' });
  if (decision.keep) return previous;
  const saved = await state.setSession(key, decision.session, {
    expectedSessionId: previous, atlasBotId: decision.id, title: decision.title ?? undefined,
  });
  if (saved === false) throw Object.assign(new Error('微信会话绑定已变更。'), { code: 'workspace-session-stale' });
  return decision.session;
}
