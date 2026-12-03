import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readLinkedSkill } from './skills.mjs';

const development = ['karpathy-guidelines', 'tdd', 'diagnosing-bugs', 'project-code'];
const java = ['java-best-practices', 'java-spring-engineering', 'spring-boot-standards'];
const ui = ['vue-best-practices', 'vercel-react-best-practices', 'ui-ux-pro-max', 'impeccable'];
const motion = ['gsap-core', 'gsap-frameworks', 'gsap-react', 'gsap-performance',
  'gsap-timeline', 'gsap-scrolltrigger', 'gsap-plugins', 'gsap-utils'];

const roles = [
  { names: ['研发项目专员', '飞书项目专员', '飞书项目负责人'], dispatch: 'feishu', skills: ['meegle'] },
  { names: ['软件架构师', '架构师', '系统架构师', 'Software Architect', 'System Architect'],
    astra: true, dispatch: 'architect',
    skills: ['architecture-designer', 'agent-architect', 'diagnosing-bugs'],
    descriptions: { 'diagnosing-bugs': '根据复现证据定位根因，评估原设计并交付修改方案。业务代码修复由对应开发岗位执行。' } },
  { names: ['软件测试工程师', '测试工程师', '测试开发工程师', '质量保障工程师', 'QA Engineer', 'Software Tester', 'Test Engineer'],
    tests: true, dispatch: 'tester',
    template: ['Tester', 'Tester 测试'],
    skills: ['data-integrity-testing', 'verification-before-completion', 'project-qa', 'project-e2e'],
    descriptions: { 'data-integrity-testing': '在隔离测试环境编写和运行用例，核对接口结果、已提交数据和日志。发现不一致时记录复现步骤与证据，业务修复交给开发，修复后复测。' } },
  { names: ['研发经理', '研发负责人', '后端开发', '后端开发工程师', '后端工程师', 'Backend Engineer', 'Backend Developer', 'Engineering Manager'],
    template: ['Builder', 'Builder 开发'], dispatch: 'builder',
    skills: ['python-pro', ...development, 'data-integrity-testing', ...java] },
  { names: ['前端开发', '前端开发工程师', '前端工程师', 'Frontend Engineer', 'Front-end Engineer', 'Frontend Developer'],
    dispatch: 'frontend', skills: [...ui, ...development, ...motion] },
  { names: ['代码审查工程师', '代码审计工程师', '代码审查', 'Code Reviewer'],
    astra: true, dispatch: 'review',
    template: ['Review', 'Review 审查'],
    skills: ['code-review', 'data-integrity-testing', 'karpathy-guidelines', 'verification-before-completion', 'project-code'] },
  { names: ['故障排查工程师', '故障诊断工程师', '故障分析工程师', 'Debugging Engineer'],
    skills: ['diagnosing-bugs'] },
];

function skillDirectory(name) {
  const home = homedir();
  if (name === 'impeccable') return join(home, '.codex', 'skills', name);
  if (name.startsWith('project-') && process.env.DSH_PROJECT_SKILLS_DIR) return join(process.env.DSH_PROJECT_SKILLS_DIR, name);
  if (name === 'python-pro') {
    const base = join(home, '.dsh/bots/skills');
    const dirs = readdirSync(base).filter(dir => /^python-pro-[a-f0-9]+$/.test(dir));
    return dirs.length === 1 ? join(base, dirs[0]) : undefined;
  }
  if (name === 'verification-before-completion') {
    const base = join(home, '.codex/plugins/cache/openai-curated-remote/superpowers');
    const versions = readdirSync(base).filter(v => /^\d+\.\d+\.\d+$/.test(v));
    versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return versions.length ? join(base, versions[0], 'skills', name) : undefined;
  }
  return join(home, '.agents', 'skills', name === 'vercel-react-best-practices' ? 'react-best-practices' : name);
}

function roleTitle(name) {
  return String(name ?? '').trim().toLowerCase()
    .replace(/^(?:初级|中级|高级|资深)\s*|^(?:junior|senior)\s+/, '');
}

function engineeringRole(bot, title) {
  return roles.find(r => r.names.some(name => name.toLowerCase() === title) ||
    (bot.team === 'dev' && r.template?.some(name => name.toLowerCase() === title)));
}

function reservedRole(bot) {
  const handle = typeof bot.handle === 'string' ? bot.handle.slice(0, 32).trim().toLowerCase() : '';
  return bot.role === 'primary' || handle.startsWith('wx-');
}

export function standardDispatchRole(bot) {
  return reservedRole(bot) ? undefined : engineeringRole(bot, roleTitle(bot.name))?.dispatch;
}

export function isAstraSpecialist(bot) {
  return !reservedRole(bot) && engineeringRole(bot, roleTitle(bot.name))?.astra === true;
}

function canSetEngineeringDefaults(bot, departmentName) {
  return !reservedRole(bot) && (!bot.team || bot.team === 'dev' ||
    Boolean(departmentName && departmentName !== '董事长办公室'));
}

const testerDesktopPolicy = [
  '## 桌面与浏览器验收',
  '原生应用的点按、输入、拖动、截图和可见验收由 Codex 桌面端的 Computer Use 实际执行。交接时写明目标应用及窗口、步骤和预期结果。缺少桌面操作通路或可见证据时，标为「待 Codex 桌面验收」并反馈给请求者。',
  '网页测试优先使用本机 Google Chrome。先检查已打开的窗口和标签页，复用已有目标页。本机 Chrome 无法完成时才使用 Codex 内置浏览器。接口、命令与单元测试由测试岗位自行执行。'
].join('\n');

export function addRolePersonaDefaults(bot, departmentName) {
  if (!canSetEngineeringDefaults(bot, departmentName) || !engineeringRole(bot, roleTitle(bot.name))?.tests) return bot.persona;
  const persona = typeof bot.persona === 'string' ? bot.persona : '';
  if (persona.includes(testerDesktopPolicy)) return persona;
  return [persona, testerDesktopPolicy].filter(Boolean).join('\n\n');
}

// Treat the prior SCM role defaults as the same skill when they are already attached.
export const canonicalRoleSkillName = (name) => /^(scm)-(?:code|qa|e2e|release)$/.test(name)
  ? name.replace(/^scm-/, 'project-') : name;

// A known job can belong to any department. Keep the office, contacts and unknown
// department records isolated. Project-specific skills are optional and scoped to engineering.
export function addRoleSkillDefaults(bot, departmentName) {
  const chosen = Array.isArray(bot.skills) ? [...bot.skills] : [];
  const developmentScope = !bot.team || bot.team === 'dev';
  if (!canSetEngineeringDefaults(bot, departmentName)) return chosen;
  const title = roleTitle(bot.name);
  const role = engineeringRole(bot, title);
  if (!role) return chosen;
  const names = new Set(chosen.map(s => typeof s?.name === 'string' ? canonicalRoleSkillName(s.name.slice(0, 80).trim().toLowerCase()) : ''));
  const defaults = title === '研发经理' || title === '研发负责人' || title === 'engineering manager'
    ? [...role.skills, 'project-release'] : role.skills;
  for (const name of defaults) {
    if (names.has(name) || (!developmentScope && name.startsWith('project-'))) continue;
    let dir;
    try { dir = skillDirectory(name); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    const skill = dir && readLinkedSkill(dir);
    if (!skill || skill.name !== name) continue;
    const entry = { name, description: role.descriptions?.[name] ?? skill.description, enabled: true };
    if (dir.startsWith(join(homedir(), '.agents', 'skills') + '/')) {
      chosen.push({ ...entry, source: 'dsh' });
    } else {
      chosen.push({ ...entry, source: 'import', linked: true, dir, origin: dir, content: skill.content });
    }
  }
  return chosen;
}
