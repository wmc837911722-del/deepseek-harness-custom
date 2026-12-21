import { setTimeout as delay } from 'node:timers/promises';
import { rustCall } from './rust-core.mjs';
import { locateSkill } from './skill-locator.mjs';

const MAX_BYTES = 14_000;
const CHAT_TOOL = 'mcp__secretary__recent_wechat_chat';

function inputText(messages) {
  const rows = messages.map(m => ({
    id: m?.id, role: m?.role, source: m?.source?.kind,
    blocks: (Array.isArray(m?.content) ? m.content : []).filter(b => b?.type === 'text').map(b => String(b.text ?? '').toWellFormed()),
  }));
  return rustCall('bots.teams.input', rows);
}

function bindings(bot) {
  return (bot.apps ?? []).map(({ enabled, template, serverName, config }) =>
    ({ enabled, template, serverName, mode: config?.args?.[1] }));
}

function contactWork(bot, text) {
  return rustCall('bots.skills.contact', { text, apps: bindings(bot) });
}

export function selectRoleSkills(bot, names, text, { router = false, hasReports = false } = {}) {
  const skills = bot.skills.map(({ enabled, name, id }) => ({ enabled, name, runtime: names[id] }));
  const indices = rustCall('bots.skills.select', { text, apps: bindings(bot), skills, router, hasReports });
  return indices.map(index => bot.skills[index]);
}

// Start from the actual incoming messages. The tool snapshot is frozen before
// pre-step, so readiness must run in the current Agent's tools.resolve call.
export function installSkillPreload({
  agent,
  currentBot,
  roleOptions,
  skillNames,
  registry,
  skillsApi,
  workingDirectory,
  tools,
  makeMessage,
  disposers
}) {
  if (!Object.keys(skillNames).length || !registry || !skillsApi || !workingDirectory || !tools || !agent.ctx?.on)
    return {};
  let needsChatTool = false,
    activeToolSet,
    attempted = false,
    disposed = false;
  disposers.push(() => {
    disposed = true;
  });
  disposers.push(
    agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message }) => {
      if (owner !== agent) return;
      const bot = currentBot();
      if (!bot) return;
      const text = inputText([message]);
      if (
        contactWork(bot, text) &&
        selectRoleSkills(bot, skillNames, text, roleOptions(bot)).some((s) => s.name === 'tracememo-reader')
      )
        needsChatTool = true;
    })
  );

  async function resolveTools(resolve, context) {
    if (needsChatTool && !attempted && !currentBot()?.tools?.deny?.includes(CHAT_TOOL)) {
      attempted = true;
      const end = performance.now() + 1000;
      while (!disposed && !tools.get(CHAT_TOOL, agent) && performance.now() < end) {
        await delay(Math.min(30, end - performance.now()), undefined, { signal: context.signal });
      }
    }
    needsChatTool = false;
    const result = await resolve(context);
    activeToolSet = result;
    return result;
  }

  disposers.push(
    agent.ctx.on('agent/pre-step', async ({ agent: owner, messages, signal }, next) => {
      const decision = await next();
      if (owner !== agent || decision.kind !== 'enter' || !activeToolSet?.view(agent).has('skill')) return decision;
      const bot = currentBot();
      if (!bot) return decision;
      const text = inputText(messages);
      const selected = selectRoleSkills(bot, skillNames, text, roleOptions(bot));
      if (!selected.length) return decision;
      const additions = [];
      let remaining = MAX_BYTES;
      let lookup;
      try {
        lookup = { scope: agent, signal, cwd: await workingDirectory.ensure(agent, signal) };
      } catch {
        signal.throwIfAborted();
        return decision;
      }
      for (const assigned of selected) {
        try {
          const name = skillNames[assigned.id];
          if (decision.messages.some((m) => m.source?.kind === 'skill-invocation' && m.source.name === name))
            continue;
          if (
            assigned.name === 'tracememo-reader' &&
            !activeToolSet.view(agent).has(CHAT_TOOL) &&
            contactWork(bot, text)
          )
            continue;
          let definition = await registry.get(name, lookup);
          signal.throwIfAborted();
          if (!definition || !skillsApi.isModelInvocable(definition)) continue;
          if (assigned.linked) {
            const fresh = locateSkill(assigned);
            if (!fresh || fresh.name !== assigned.name) continue;
            definition = {
              ...definition,
              content: fresh.content,
              resourceBase: { kind: 'directory', path: fresh.dir }
            };
          }
          const rendered = skillsApi.renderSkillContent(definition);
          const bytes = Buffer.byteLength(rendered);
          if (bytes > remaining) continue;
          remaining -= bytes;
          additions.push(
            makeMessage({
              source: { kind: 'skill-invocation', form: 'instructions', name },
              content: [{ type: 'text', text: rendered }]
            })
          );
        } catch {
          signal.throwIfAborted();
          // One unavailable skill must not discard an independent eligible skill.
        }
      }
      const fresh = currentBot();
      if (disposed || fresh?.id !== bot.id || !activeToolSet.view(agent).has('skill')) return decision;
      const authorized = additions.filter((message) =>
        fresh.skills.some((skill) => skill.enabled && skillNames[skill.id] === message.source.name)
      );
      return authorized.length ? { ...decision, messages: [...decision.messages, ...authorized] } : decision;
    })
  );
  return { resolveTools };
}
