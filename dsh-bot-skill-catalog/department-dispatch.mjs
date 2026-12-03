import { departmentHead } from './teams.mjs';
import { standardDispatchRole } from './role-skill-defaults.mjs';

const FEISHU_TEAM = '飞书项目部';
const PROJECT = /飞书项目|meegle|project\.feishu\.cn|project\.larksuite\.com/iu;
const ISSUE = /工作项|工单|缺陷|故障单|个人待办|开发节点|需求/iu;
const READ = /查询|统计|筛选|列出|核对|确认|查看|检查|多少|几个|是否|告诉我|汇报|回报|^查/u;
const MOVE = /(?:流转|迁移|推进|流到|转到|转成|回退|退回|标记为|改为|改成)(?:(?:到|至|为|成)|(?=待修复|待开发|开发中|开发节点|测试|验证|验收|发布|已完成|关闭|待发))|(?:把|将).{0,24}(?:流转|迁移|推进|回退)\s*$/u;
const FIELD_WRITE = /(?:新建|创建|删除|关闭|提交|更改|修改|更新|设置|填写|改动|变更|编辑|调整|分配|重分配|作废).{0,12}(?:工作项|工单|缺陷|节点|状态|字段|负责[人者]|排期|估分|标签|记录)|(?:工作项|工单|缺陷|节点|状态|字段|负责[人者]|排期|估分|标签|记录|优先级).{0,16}(?:改为|改成|设为|设到|设成|置为|变更为|变成|提给|交给|作废)|(?:发|写|添加|发送).{0,6}评论/u;
const OUTSIDE_DEV = /测[试試]|验收|验证|发布|上线|关闭|已完成|已修复|已解决|审批|评审|releas|\bqa\b/iu;
const DEV_NODES = /待修复|修复中|待开发|开发中|开发节点|研发节点/gu;
const CODE = /改代码|修改代码|代码修复|代码审查|跑.{0,5}测试|加.{0,5}测试|git\s|cherry-pick|pull request|(?:修复|修改|编写|新增|开发|实现|重构|审查|评估|排查|验收|验证|测试|定位|执行|检查|构建|部署|发布).{0,24}(?:代码|前端|后端|接口|架构|MR\b|\bPR\b|补丁|提交|回归|构建|SCM|服务|环境|流水线|镜像|功能|组件|弹窗|表单)|^(?:请)?(?:修复|复现)(?:一下)?(?:这个|这条|该)?(?:飞书(?:项目)?)?(?:缺陷|工作项|工单)|^(?:请)?(?:测试|验证).{0,25}(?:行为|用例)/iu;
const UI = /截图|截屏|录屏|可视验收|视觉验收|通过界面(?:点击|输入|滚动)|(?:查看|看看).{0,14}(?:电脑屏幕|本机桌面)|(?:点击|拖动|滚动|切换).{0,18}(?:按钮|页面|标签页|应用窗口)|(?:打开|切换到).{0,12}(?:Chrome|浏览器|窗口|标签页)/iu;
const NONPROJECT_FEISHU = /飞书(?:云文档|文档|多维表格|会议|邮箱|群聊|消息)/u;
const DISCUSSION = /(?:不要|请勿|禁止|不得|不做|不能|不用|无需|只读|只查询|能不能|能否|可不可以|是否|怎么|如何|建议|先告诉|什么条件|到哪|到哪一步|了没|了吗|吗[。！!？?]?$)/u;
const REPORTED = /被(?:要求|通知|指示|安排)|有人(?:要求|说)|转述|引用|复述|据说/u;
const READ_PREFIX = /^(?:(?:请|先|帮我|帮忙|顺便)\s*)*(?:查询|核对|确认|查看|检查|统计|查一下|看看|查)/u;
const WRITE_REQUEST = /^(?:(?:请|现在|直接|帮我|麻烦|先|再|然后)\s*)*(?:把|将|给|流转|推进|回退|(?:飞书(?:项目)?)?(?:缺陷|需求|工作项|工单)\s*[#＃]?\s*\d{6,})/u;
const ISSUE_ID = /(?<!\d)\d{6,}(?!\d)/gu;
const FOLLOW_UP_WRITE = /(?:完成后|之后|以后|然后|并且|后|并|再)(?=\s*(?:请\s*)?(?:流转|迁移|回退|转到|关闭|删除|作废|修改|更新|设置|发送评论|把|将))/gu;
const FIELD_COMMAND = /^(?:请\s*)?(?:把|将).{0,30}(?:工单|缺陷|工作项|状态|节点|阶段|优先级|负责人|排期)/u;
const REPAIR = /^(?:(?:请|你|帮我|帮忙|给我|麻烦|就|现在)\s*)*(?:#?\d{9,}\s*)?(?:修复|修一下|修好)/u;
const NEEDS_ITEM = /^(?:(?:请|你|帮我|给我|麻烦|就|现在)\s*)*(?:修复|修一下|改一下|改好)(?:一下|它|这个|这条|该)?(?:缺陷|工作项|工单|问题)?[吧。！!？?\s]*$/u;
const PERSONAL_OFFICE = /会议纪要|办公日程|董事长办公室|秘书事务|沟通建议|回复建议/u;
const UNCLEAR_ACTION = /^(?:(?:你|请|帮我|给我|麻烦|现在)\s*)+(?:执行|新建|创建|发送|操作|处理|删除|修改|更新|发布|提交|写|改|做)/u;
const LEGACY_ENGINEERING = new Set(['builder', 'frontend', 'tester', 'review', 'architect']);
const NUMBERED_REPAIR = /^(?:(?:请|你|帮我|帮忙|给我|麻烦|现在|把|将)\s*)*(?:(#?\d{9,}(?:[、,和与及\s]+#?\d{9,})*)\s*(?:修复|修一下|修好)|(?:修复|修一下|修好)\s*(?:飞书)?(?:缺陷|工单|工作项)?\s*[:：]?\s*(#?\d{9,}(?:[、,和与及\s]+#?\d{9,})*))/u;

function numberedRepairs(text) {
  const input = text.trim();
  const normalized = input.normalize('NFKC');
  const match = NUMBERED_REPAIR.exec(normalized);
  const remaining = match && normalized.slice(match[0].length).split(/[，,。；;！!\n]/u, 1)[0];
  if (!match || /(?:是否|能否|能不能|可不可以|怎么|如何|吗|[?？])/u.test(remaining)) return null;
  const list = match[1] ?? match[2];
  const count = /这([一二三四五六七八九十两]|\d+)[个条项]/u.exec(remaining)?.[1];
  const expected = count ? Number(count) || '一二三四五六七八九十'.indexOf(count === '两' ? '二' : count) + 1 : undefined;
  return { ids: [...new Set(list.match(/\d{9,}/gu))], list, listOffset: match[0].indexOf(list), input, expected };
}

function dispatchRole(bot) {
  return standardDispatchRole(bot) ?? (LEGACY_ENGINEERING.has(bot.handle) ? bot.handle : undefined);
}

function organization(roster, teamNames) {
  const feishuTeam = Object.keys(teamNames).find(id => teamNames[id] === FEISHU_TEAM);
  const namedEngineeringTeam = Object.keys(teamNames).find(id => /^(?:研发部|开发部|Engineering|Development)$/iu.test(teamNames[id]));
  const engineeringTeam = roster.some(bot => bot.team === 'dev') ? 'dev'
    : namedEngineeringTeam ?? roster.find(bot => bot.handle === 'builder')?.team;
  const byHandle = handle => roster.find(bot => bot.handle === handle);
  return {
    feishuTeam,
    feishu: departmentHead(roster, { team: feishuTeam }),
    engineeringTeam,
    builder: departmentHead(roster, { team: engineeringTeam }),
    desktop: byHandle('computer-operator'),
    office: byHandle('secretary-coordinator'),
  };
}

function feishuMember(bot, { feishuTeam, feishu }) {
  return !!feishu && bot.team === feishuTeam
    && (bot.id === feishu.id || standardDispatchRole(bot) === 'feishu');
}

function engineeringOwner(bot, role, roster, { builder, engineeringTeam }) {
  if (bot.role !== 'primary' && bot.team === engineeringTeam && dispatchRole(bot) === role) return bot;
  if (!builder || !bot.team || bot.team !== engineeringTeam) return builder;
  const candidates = roster.filter(member => member.role !== 'primary'
    && member.team === engineeringTeam && dispatchRole(member) === role);
  return candidates.length === 1 ? candidates[0] : builder;
}

function engineeringRole(text) {
  if (/代码审查|审查.{0,10}(?:代码|变更|合并请求)|code review/iu.test(text)) return 'review';
  if (/架构评估|架构设计|技术方案|评估.{0,10}架构/u.test(text)) return 'architect';
  if (/测试|用例|验收|复现/u.test(text) && !/修复|改代码|实现|修改/u.test(text)) return 'tester';
  return /前端|页面|交互|组件|样式/u.test(text) ? 'frontend' : 'builder';
}

export function workItems(text) {
  if (!text) return [];
  const candidates = PROJECT.test(text) || ISSUE.test(text) ? text : text.replace(/^\s*[-*].*$/gmu, '');
  const matches = candidates.matchAll(/(?:https?:\/\/project\.(?:feishu\.cn|larksuite\.com)\/[^\s]*?\/detail\/|(?:缺陷|工作项|工单|编号)\s*[：:]?\s*[#`]?\s*|^\s*[-*]\s+[#`]?|#)(\d{9,}|[A-Z][A-Z0-9]+-\d+)(?!\d)/gmu);
  return [...new Set([...matches].map(match => match[1]))];
}

/** A panel message addressed to the wrong configured role becomes a linked task. */
export function directDepartmentDispatch({ roster, teamNames, bot, text, context }) {
  if (bot.role === 'primary') return null;
  const org = organization(roster, teamNames);
  if (!org.feishuTeam) return null;
  const request = intent(text);
  const { scopes, ambiguous } = request;
  const numbered = numberedRepairs(text);
  const repairIds = numbered?.ids ?? [];
  if (numbered?.expected !== undefined && numbered.expected !== repairIds.length) {
    return { reply: '消息中的工单编号数和要修复的数量不一致。请确认具体需要修复哪些工单。' };
  }
  if (!scopes.size && (repairIds.length || REPAIR.test(text) || NEEDS_ITEM.test(text)) && !DISCUSSION.test(text)) scopes.add('engineering');
  if (!scopes.size && PERSONAL_OFFICE.test(text)) scopes.add('office');
  if (!scopes.size && feishuMember(bot, org) && request.read && /(?<!\d)\d{9,}(?!\d)/u.test(text)) scopes.add('feishu');
  if (scopes.size > 1 || ambiguous) {
    return { reply: '请明确这一步要交付的结果。飞书工单处理、代码实施和界面验收分别由对应岗位负责。' };
  }
  const [scope] = scopes;
  if (!scope) {
    const customDuty = !dispatchRole(bot) && !feishuMember(bot, org)
      && ![org.desktop?.id, org.office?.id].includes(bot.id)
      && Boolean(bot.bio?.trim() || bot.persona?.trim());
    return !customDuty && UNCLEAR_ACTION.test(text)
      ? { reply: '请说明要处理的对象和交付结果，我会按职责转给对应的 Bot。' } : null;
  }
  let owner;
  if (scope === 'engineering') {
    owner = engineeringOwner(bot, engineeringRole(text), roster, org);
  } else if (scope === 'feishu') {
    if (request.unsupportedWrite || (request.write && (request.transitions.length !== 1
      || !request.authorizedTransitions.has(request.transitions[0])))) {
      return { reply: '飞书这一步仅限只读查询和明确指明工单编号、目标开发状态的开发节点流转。' };
    }
    if (feishuMember(bot, org)) return null;
    if (!request.read && !request.write) return { reply: '请明确要查询的飞书工作项和期望结果。' };
    owner = org.feishu;
  } else if (scope === 'desktop') {
    owner = org.desktop;
  } else {
    owner = org.office;
    if (bot.team && bot.team === owner?.team) return null;
  }
  if (bot.id === owner?.id) return null;
  if (!owner) return { reply: '这个请求超出当前 Bot 的职责，暂时没有找到对应的负责人。' };
  let item;
  if (scope === 'engineering' && repairIds.length > 1) {
    return {
      owner,
      assignments: repairIds.map(id => {
        const { input, list, listOffset } = numbered;
        const body = `${input.slice(0, listOffset)}#${id}${input.slice(listOffset + list.length)}`
          .replace(/(?:修复|修一下|修好)这[一二三四五六七八九十两\d]+(?:个|条|项)/u, '修复此项');
        return {
          title: `研发修复 #${id}`,
          body,
          brief: `仅处理飞书工作项 #${id}。保留用户的限制。先核对工单及现有本地改动，已有修复先验证，并在本任务回报结果。\n\n${body}`,
        };
      }),
    };
  }
  if (scope === 'engineering' && NEEDS_ITEM.test(text)) {
    const ids = workItems(context?.());
    if (ids.length !== 1) return { reply: '要修复哪一条工作项？请发工单编号、详情链接或把要修的问题说清楚。' };
    [item] = ids;
  }
  return {
    owner,
    title: scope === 'engineering' && (repairIds.length || REPAIR.test(text)) ? `研发修复${item || repairIds[0] ? ` #${item ?? repairIds[0]}` : ''}` : undefined,
    brief: `按用户原话和已授权的范围处理，并在本任务回复实际结果。\n\n用户原话：${text}${item ? `\n关联工作项：#${item}。` : ''}`,
  };
}

function transitionOf(part) {
  const movement = MOVE.exec(part);
  if (!movement) return null;
  const before = part.slice(0, movement.index);
  const after = part.slice(movement.index + movement[0].length);
  const ids = [...new Set(before.match(ISSUE_ID))];
  const nodes = [...new Set(after.match(DEV_NODES))].filter(node => !node.endsWith('节点'));
  return ids.length === 1 && nodes.length === 1 ? `${ids[0]}:${nodes[0]}` : null;
}

function intent(text) {
  const raw = String(text ?? '').normalize('NFKC');
  const brief = raw
    .replace(/<dsh_im_(source|source_guidance|reply_to)>[\s\S]*?<\/dsh_im_\1>/gu, '')
    .replace(/^\[Department routing\][^\n]*$|^\s*>[^\n]*$/gmu, '')
    .replace(/[“「『](待修复|修复中|待开发|开发中)[”」』]/gu, '$1')
    .replace(/[“「『][^”」』\n]*[”」』]/gu, '')
    .split(/(?:^|\n)\s*<dsh_im_files>/u, 1)[0];
  const clauses = brief
    .replace(/https?:\/\/project\.(?:feishu\.cn|larksuite\.com)\/[^\s，；。！？、）)]*?\/detail\/(\d{6,})\b[^\s，；。！？、）)]*/giu, ' #$1 ')
    .replace(/https?:\/\/[^\s，；。！？、）)]+/gu, '')
    .replace(FOLLOW_UP_WRITE, '\n')
    .split(/[\n，,。；;！!？?]|(?:然后|同时|并且|并(?=修复|查|改|截图|跑测试)|再(?=修复|查|改|截图|跑测试))/u)
    .map(part => part.trim())
    .filter(part => part && !/^(?:请勿|勿|禁止|不要|不用|无需|不(?:得|能|应|许|必|修改|流转|写入|更新|创建|删除|关闭|变更|改动|测试))/.test(part));
  const hasIssue = ISSUE.test(brief);
  const hasProject = PROJECT.test(brief) || (brief.includes('飞书') && hasIssue && !NONPROJECT_FEISHU.test(brief));
  const localPanel = /Harness|本机面板|本地面板|Bots? 面板|面板需求/u.test(brief) && !hasProject;
  const writes = clauses.filter(part => !DISCUSSION.test(part) && !READ_PREFIX.test(part)
    && (FIELD_WRITE.test(part) || MOVE.test(part) || /^作废/u.test(part) || (FIELD_COMMAND.test(part) && !READ.test(part))));
  const isRead = part => (READ.test(part) || READ_PREFIX.test(part) || /几条|几项|几张/u.test(part)) && !CODE.test(part);
  const hasRead = clauses.some(isRead);
  const hasCode = !!numberedRepairs(brief)
    || clauses.some(part => (CODE.test(part) || /(?:做|跑|执行).{0,4}回归测试/u.test(part)) && !(hasProject && MOVE.test(part)));
  const hasUI = clauses.some(part => UI.test(part) && !CODE.test(part) && !/(?:截图|图片).{0,8}(?:参考|附件|已发|提供)/u.test(part));
  const hasProjectStep = (hasProject && (hasRead || writes.length || (!hasCode && !hasUI && hasIssue)))
    || (!localPanel && hasIssue && (hasRead || /几条|几项|几张/u.test(brief))
      && /我(?:的|有|负责|需要开发)|分配给我|缺陷(?:的)?数量|多少.{0,5}缺陷|几个.{0,5}缺陷/u.test(brief));
  const scopes = new Set();
  if (hasProjectStep && (!hasUI || writes.length || clauses.some(part => !UI.test(part) && isRead(part)))) scopes.add('feishu');
  if (hasCode) scopes.add('engineering');
  if (hasUI && (!hasProjectStep || /截图|截屏|录屏|可视验收|视觉验收|点击|拖动|滚动/u.test(brief))) scopes.add('desktop');
  return {
    scopes,
    read: hasRead,
    write: hasProjectStep && writes.length > 0,
    unsupportedWrite: hasProjectStep && writes.some(part => !MOVE.test(part) || OUTSIDE_DEV.test(part) || !part.match(DEV_NODES)),
    authorizedTransitions: !DISCUSSION.test(brief) && !/[?？]/u.test(brief.replace(/https?:\/\/\S+/gu, ''))
      ? new Set(writes.filter(part => WRITE_REQUEST.test(part) && !REPORTED.test(part)).map(transitionOf).filter(Boolean)) : new Set(),
    transitions: writes.map(transitionOf),
    ambiguous: !scopes.size && /飞书项目|飞书研究院|(?:看看|查看|查一下|查|看一下|看下)飞书[。]?$/u.test(brief.trim()),
  };
}

/** Enforce the separated Feishu team's dispatch contract before work is queued. */
export function checkDepartmentDispatch({ roster, teamNames, sender, target, brief, original }) {
  const org = organization(roster, teamNames);
  const { feishuTeam, feishu, engineeringTeam, builder, desktop } = org;
  if (!feishuTeam) return;
  const feishuOwner = feishu ? `飞书项目部负责人 @${feishu.handle}` : '飞书项目部（当前没有唯一负责人）';
  const announced = intent(original);
  const submitted = intent(brief);
  if (announced.ambiguous) throw new Error('请先向用户明确具体飞书项目或期望交付的结果，再派单。');
  if (submitted.scopes.size > 1) throw new Error('请把飞书工作项、研发实施和本机界面操作拆成独立任务，分别派给对应负责人。');
  if (announced.unsupportedWrite || submitted.unsupportedWrite) {
    throw new Error('飞书工作项写入仅限用户明确授权的开发节点流转，查询保持只读。');
  }
  const [scope] = announced.scopes.size === 1 ? announced.scopes : submitted.scopes;
  if (submitted.write && (submitted.transitions.length !== 1 || !announced.authorizedTransitions.has(submitted.transitions[0]))) {
    throw new Error('原请求没有明确授权这些工作项和目标开发节点，请保持只读或向用户确认。');
  }
  if (announced.scopes.size > 1 && (!scope || !announced.scopes.has(scope))) {
    throw new Error('请从原请求中明确一个交付结果，拆成独立任务后再派单。');
  }
  if (announced.scopes.size === 1 && !submitted.scopes.has(scope)) {
    throw new Error(scope === 'feishu'
      ? `请改派原请求中的飞书项目事项，由${feishuOwner}处理。`
      : '派单说明与原请求的职责不符，请写明原请求的交付结果。');
  }
  if (scope === 'feishu') {
    if (!feishu || (target.id !== feishu.id && (sender.team !== feishuTeam || !feishuMember(target, org)))) {
      throw new Error(`飞书项目的查询和已授权开发节点操作交给${feishuOwner}。`);
    }
    if (!submitted.read && !submitted.write) throw new Error('请明确派单是只读查询，还是用户明确授权的开发节点流转。');
  } else if (scope === 'engineering' && target.id !== builder?.id) {
    const role = engineeringRole(brief);
    if (!builder || sender.role === 'primary' || target.team !== engineeringTeam || dispatchRole(target) !== role) {
      const owner = builder ? `研发负责人 @${builder.handle}` : '研发部（当前没有唯一负责人）';
      throw new Error(`代码、架构、测试和审查交给${owner}，部门内按岗位职责分派。`);
    }
  } else if (scope === 'desktop' && target.id !== desktop?.id) {
    throw new Error('需要实际操作本机界面或可视验收的步骤交给 @computer-operator。');
  } else if (!scope && (submitted.ambiguous || feishuMember(target, org) || target.id === desktop?.id)) {
    throw new Error('请先明确飞书工作项或必须操作的本机界面及预期结果，再派给对应负责人。');
  }
}
