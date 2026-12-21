import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseSkillMd, readLinkedSkill } from './skills.mjs';
import { rustCall } from './rust-core.mjs';

// A moved cache entry must retain the same publisher, package, skill and major
// version. Keep the saved location and snapshot intact for offline fallback.
export function locateSkill(skill, home = homedir()) {
  const { dir, name } = skill;
  if (!dir || !skill.linked) return null;
  const root = join(home, '.codex/plugins/cache/openai-curated-remote/superpowers');
  const parts = relative(root, dir).split(sep);
  const version = parts[0];
  const upgrades = dirs => rustCall('bots.skills.upgrades', { version, name, dirs });
  if (parts.length !== 3 || parts[1] !== 'skills' || join(root, ...parts) !== dir ||
      parts[2] !== name || upgrades([]) === null) {
    const linked = readLinkedSkill(dir);
    return linked ? { ...linked, dir } : null;
  }
  try {
    // On macOS a canonical home can itself have a /private prefix.
    const canonicalRoot = join(realpathSync(home), relative(home, root));
    if (realpathSync(root) !== canonicalRoot) return null;
    const choices = existsSync(dir) ? [version] : upgrades(readdirSync(root));
    for (const value of choices) {
      const path = join(canonicalRoot, value, 'skills', name);
      const file = join(path, 'SKILL.md');
      if (!existsSync(file)) continue;
      if (realpathSync(file) !== file) return null;
      const stat = statSync(file);
      if (!stat.isFile()) return null;
      const meta = parseSkillMd(readFileSync(file, 'utf8'));
      if (meta.name !== name || !meta.body.trim()) return null;
      return { name, description: meta.description, content: meta.body.trim(), dir: path,
        stamp: value + '/' + stat.mtimeMs + ':' + stat.size, ...(value !== version && { resolvedVersion: value }) };
    }
  } catch {
    // Access failures cannot silently select a different package.
  }
  return null;
}
