import { rustCall } from './rust-core.mjs';
import { MAX_TEXT as MESSAGE_LIMIT } from './store.mjs';

// This is an initial staffing proposal, never a grant to create or re-create a Bot.
// Appointments still pass through bot_create under the existing actor's authority.
const modes = ['empty', 'lead_only', 'single_scope', 'multi_scope'];
export const planningInputs = {
  staffing: { type: 'string', required: true, enum: modes,
    description: '按用户授权和独立交付物选择。只建部门用 empty，只设负责人用 lead_only。需要执行团队时，单一专业用 single_scope，多个独立职责或需要独立复核用 multi_scope。负责人不计入专员。' },
  positions: { type: 'array', description: '只列执行岗，每岗独立一个 Bot，写清职责边界和可验收成果。单一专业恰好一岗，多项独立职责至少两岗。空部门和只设负责人不填。',
    items: { type: 'object', additionalProperties: false, properties: {
      name: { type: 'string', required: true, description: '独立岗位名称，建员时沿用。' },
      responsibility: { type: 'string', required: true, description: '本岗位主责，说明承接哪项需求、与上下游如何交接。' },
      deliverable: { type: 'string', required: true, description: '该岗位可单独核验的成果。' },
    } } },
};

export const planningInstructions = [
  '## 新建部门与分工',
  '组建部门属于总经理的组织管理职责。先看用户要的是规划、空部门、只设负责人还是可运转的团队。只讨论方案时不写入。仅当用户在 Bots 主聊天明确要求新建部门时才调用 bot_create_team。只建空部门或未授权配员用 empty。只要一人或只要负责人用 lead_only。遵守用户指定的人数、岗位和先确认再执行的要求。',
  '按目标拆出独立交付物、依赖和验收要求。不同专业、可并行的独立成果、执行与独立复核要分给不同 Bot。合并紧密相关的细步骤，不按平台数或动词数机械建员。',
  '用户要求组建团队承接多项独立职责时用 multi_scope，单一专业才用 single_scope。positions 逐岗写明专员岗位、主责和交付物，负责人另计。负责人简介和人设聚焦拆单、协调、验收和汇报，不将全链路交给负责人或一个全能专员。未授权建员时只建议分工。',
  '先核对创建回执。同名部门保持原状，重试先核对实际进度。按授权用返回的部门 ID 和 bot_create 的 lead=true 任命缺位的负责人。用 bot_send_message 把建组目标和每个岗位的职责、交付物、依赖及限制交给这位负责人，要求逐岗核对、复用或按授权建员。总经理不可直接建专员。建组与执行业务分开，未授权业务不得启动。',
  '收到负责人回报后用 bot_list 核对初始岗位到位情况，按原需求逐项核对实际岗位、分工和交付物。缺岗、重复兼岗或缺少凭据时沿原工单补齐。报告已建、复用和待补岗位，不能把规划、空部门或只建负责人说成团队已配齐。组织规划可逐岗简述，不受日常派单的简短回复限制。',
];

export function staffingPlan({ staffing, positions }) {
  return rustCall('bots.staff.plan', { staffing, positions, limit: MESSAGE_LIMIT });
}

export function savedPlan(value) {
  if (!value) return undefined;
  try { return staffingPlan(value); } catch { return undefined; }
}

export function staffingStatus(plan, team, roster) {
  return rustCall('bots.staff.status', {
    plan, team, roster: roster?.map(({ name, role, team, lead }) => ({ name, role, team, lead })),
  });
}

export const positionList = plan => rustCall('bots.staff.list', plan);
export const staffingBrief = plan => rustCall('bots.staff.brief', plan);
