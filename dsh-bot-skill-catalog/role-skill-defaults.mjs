import { rustCall } from './rust-core.mjs';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readLinkedSkill } from './skills.mjs';

function skillLocation(name) {
  const home = homedir();
  const roots = {
    codex: join(home, '.codex', 'skills'),
    project: process.env.DSH_PROJECT_SKILLS_DIR,
    custom: join(home, '.dsh', 'bots', 'skills'),
    superpowers: join(home, '.codex', 'plugins', 'cache', 'openai-curated-remote', 'superpowers'),
    agents: join(home, '.agents', 'skills'),
  };
  const locate = dirs => rustCall('bots.skills.location', { name, project: !!roots.project, dirs });
  const first = locate();
  const root = roots[first.root];
  const parts = first.path ?? locate(readdirSync(root)).path;
  return { dir: parts ? join(root, ...parts) : undefined, native: first.root === 'agents' };
}

function defaults(bot, departmentName) {
  const { name, role, team, handle } = bot;
  return rustCall('bots.skills.defaults', {
    name, role, team, handle: handle?.slice?.(0, 32), departmentName,
    chosen: Array.isArray(bot.skills) ? bot.skills.map(skill => skill?.name?.slice?.(0, 80)) : [],
  });
}

const testerDesktopPolicy = [
  '## 桌面与浏览器验收',
  '原生应用的点按、输入、拖动、截图和可见验收由 Codex 桌面端的 Computer Use 实际执行。交接时写明目标应用及窗口、步骤和预期结果。缺少桌面操作通路或可见证据时，标为「待 Codex 桌面验收」并反馈给请求者。',
  '网页测试优先使用本机 Google Chrome。先检查已打开的窗口和标签页，复用已有目标页。本机 Chrome 无法完成时才使用 Codex 内置浏览器。接口、命令与单元测试由测试岗位自行执行。'
].join('\n');

export function addRolePersonaDefaults(bot, departmentName) {
  if (!defaults(bot, departmentName)?.tests) return bot.persona;
  const persona = typeof bot.persona === 'string' ? bot.persona : '';
  if (persona.includes(testerDesktopPolicy)) return persona;
  return [persona, testerDesktopPolicy].filter(Boolean).join('\n\n');
}

// Treat the prior SCM role defaults as the same skill when they are already attached.
export const canonicalRoleSkillName = name => rustCall('bots.skills.canonical', name);

export function addRoleSkillDefaults(bot, departmentName) {
  const chosen = Array.isArray(bot.skills) ? [...bot.skills] : [];
  const role = defaults(bot, departmentName);
  for (const name of role?.skills ?? []) {
    let dir, native;
    try { ({ dir, native } = skillLocation(name)); }
    catch (error) {
      // Optional local skill directories may be protected by the OS.
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) continue;
      throw error;
    }
    const skill = dir && readLinkedSkill(dir);
    if (!skill || skill.name !== name) continue;
    const entry = { name, description: role.descriptions?.[name] ?? skill.description, enabled: true };
    if (native) {
      chosen.push({ ...entry, source: 'dsh' });
    } else {
      chosen.push({ ...entry, source: 'import', linked: true, dir, origin: dir, content: skill.content });
    }
  }
  return chosen;
}
