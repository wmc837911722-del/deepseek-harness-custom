import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { departmentHead } from './teams.mjs';

export const DESKTOP_TOOL = 'codex_desktop_use';
const bundle = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const actions = {
  observe: '查看当前窗口和截图',
  click: '点按',
  type: '输入文字',
  key: '按键',
  scroll: '滚动',
  drag: '拖动',
};
const nativeActions = { click: 'click', type: 'type_text', key: 'press_key', scroll: 'scroll', drag: 'drag' };
const observe = 'await app.getAXStateAndScreenshot({disableDiffing:true});';

export function desktopOperatorOf(directory, roster) {
  let fd;
  try {
    fd = openSync(join(directory, 'desktop-operator.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 512) return;
    const raw = Buffer.alloc(513);
    const binding = JSON.parse(raw.subarray(0, readSync(fd, raw)).toString('utf8'));
    if (binding?.version !== 1 || typeof binding.botId !== 'string' || !/^bot-[a-z0-9-]{1,36}$/.test(binding.botId)) return;
    const bot = roster.find(member => member.id === binding.botId);
    if (bot && departmentHead(roster, bot)?.id === bot.id) return bot;
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const string = (description) => ({ type: 'string', description });
const integer = (description) => ({ type: 'integer', minimum: 0, maximum: 20000, description });
export const desktopInput = {
  type: 'object',
  additionalProperties: false,
  required: ['app', 'action'],
  properties: {
    app: string('Exact macOS bundle ID, for example com.google.Chrome or com.apple.calculator.'),
    action: { type: 'string', enum: Object.keys(actions), description: 'Observe an app or perform exactly one authorized action.' },
    observation: string('For input actions, the observation ID from the latest observation in this conversation for this app.'),
    purpose: string('For input actions, the target control and intended effect, such as “Open Advanced Search”. Do not include confidential text.'),
    index: integer('Accessibility element index from the latest state for this app.'),
    x: integer('Screenshot x coordinate for click, scroll, or the start of a drag.'),
    y: integer('Screenshot y coordinate for click, scroll, or the start of a drag.'),
    toX: integer('Destination screenshot x coordinate for drag.'),
    toY: integer('Destination screenshot y coordinate for drag.'),
    text: string('Text to enter into the already focused control. Use separate actions to submit.'),
    key: string('One key or key combination, such as Return or super+f.'),
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
  },
};

function stepOf(args) {
  const { app, action, index, x, y, toX, toY, text, key, direction } = args;
  if (typeof app !== 'string' || app.length > 180 || !bundle.test(app)) throw new Error('需要准确的 macOS bundle ID。');
  const coordinate = value => Number.isInteger(value) && value >= 0 && value <= 20000;
  const position = () => {
    if (Number.isInteger(index) && coordinate(index) && x === undefined && y === undefined) return index;
    if (index === undefined && coordinate(x) && coordinate(y)) return [x, y];
    throw new Error('请提供界面元素编号，或同时提供 x 和 y。');
  };
  const literal = JSON.stringify;
  switch (action) {
    case 'observe':
      return { code: observe, target: '' };
    case 'click': {
      const target = position();
      return { code: `await app.click(${literal(target)});`, target: `（目标 ${literal(target)}）` };
    }
    case 'type':
      if (typeof text !== 'string' || !text.trim() || text.length > 4000 || /[\x00-\x1f\x7f]/.test(text)) {
        throw new Error('请输入一段非空的单行文本，提交请另行操作。');
      }
      return { code: `await app.typeText(${literal(text)});`, target: `（${text.length} 个字符）` };
    case 'key':
      if (typeof key !== 'string' || !/^[a-zA-Z0-9_]+(?:\+[a-zA-Z0-9_]+){0,4}$/.test(key) || key.length > 48) throw new Error('请提供一个有效的快捷键。');
      return { code: `await app.pressKey(${literal(key)});`, target: `（${key}）` };
    case 'scroll': {
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('请提供有效的滚动方向。');
      const target = position();
      return { code: `await app.scroll(${literal(target)}, ${literal(direction)}, 1);`, target: `（${direction}，目标 ${literal(target)}）` };
    }
    case 'drag':
      if (![x, y, toX, toY].every(coordinate)) throw new Error('请提供拖动的起点和终点坐标。');
      return { code: `await app.drag(${literal([x, y])}, ${literal([toX, toY])});`, target: `（${x}, ${y} → ${toX}, ${toY}）` };
    default:
      throw new Error('不支持的 Codex 桌面操作。');
  }
}

function isAppApproval(form, app, nativeTool) {
  const meta = form?._meta;
  return form?.mode === 'form' && form.requestedSchema?.type === 'object' &&
    Object.keys(form.requestedSchema.properties ?? {}).length === 0 &&
    meta?.codex_approval_kind === 'mcp_tool_call' && meta.connector_id === 'computer-use' &&
    meta.tool_name === nativeTool && meta.tool_params?.app?.toLowerCase() === app.toLowerCase();
}

function fingerprint(content, type, field) {
  const values = content.filter(item => item.type === type).map(item => item[field]);
  if (!values.length) return null;
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function desktopTool({ authorized, requestApproval, createClient }) {
  let busy = false;
  const observations = new Map();
  return {
    async execute(args, exec) {
      const requireOperator = () => {
        exec.signal?.throwIfAborted();
        if (!authorized(exec)) throw new Error('只有已绑定的桌面操作负责人可以调用 Codex 桌面工具。');
      };
      requireOperator();
      const step = stepOf(args);
      const { app, action, purpose } = args;
      const sessionId = exec.agent?.session?.id;
      if (!sessionId) throw new Error('没有可用于授权的 Harness 会话。');
      const previous = observations.get(sessionId);
      if (action !== 'observe' &&
          (!previous || previous.id !== args.observation || previous.app !== app || previous.expires < Date.now())) {
        throw new Error('请先在当前任务中观察这个应用，获得最新的界面观察标识。');
      }
      if (action !== 'observe' && (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 160 || /[\x00-\x1f\x7f]/.test(purpose))) {
        throw new Error('请说明要操作的界面控件和这一步的预期效果。');
      }
      if (busy) throw new Error('Codex 桌面正在处理另一项操作。请等待原操作结束。');
      busy = true;
      const detail = `允许 Codex 桌面在 ${app} 中${actions[action]}${step.target}${purpose ? `，以便${purpose.trim()}` : ''}？`;
      let client;
      let allowed = false;
      let asked = false;
      let nativeTool = 'get_app_state';
      let nativeAsked = false;
      try {
        const approve = async (signal = exec.signal) => {
          requireOperator();
          asked = true;
          allowed = await requestApproval(exec, detail, signal);
          signal?.throwIfAborted();
          requireOperator();
          return allowed;
        };
        const call = (program, title, expectedTool = 'get_app_state') => {
          nativeTool = expectedTool;
          nativeAsked = false;
          return client.call(program, title);
        };
        client = createClient({
          signal: exec.signal,
          approve: async (form, { signal } = {}) => {
            if (nativeAsked || !isAppApproval(form, app, nativeTool)) return 'decline';
            nativeAsked = true;
            signal?.throwIfAborted();
            requireOperator();
            return (asked ? allowed : await approve(signal)) ? 'accept' : 'decline';
          },
        });
        await call(`let app = await cua.getApp(${JSON.stringify(app)});`, 'Selecting the native app');
        if (action !== 'observe' && !allowed) {
          const timeout = AbortSignal.timeout(80000);
          const signal = exec.signal ? AbortSignal.any([exec.signal, timeout]) : timeout;
          if (asked || !await approve(signal)) throw new Error('本次 Codex 桌面操作未获授权。');
        }
        requireOperator();
        let content = await call(observe, 'Observing the native desktop');
        if (action !== 'observe') {
          const byCoordinate = args.x !== undefined;
          const hasSameTree = previous.tree && fingerprint(content, 'text', 'text') === previous.tree;
          const hasSameImage = previous.image && fingerprint(content, 'image', 'data') === previous.image;
          if (!hasSameTree || (byCoordinate && !hasSameImage)) {
            observations.delete(sessionId);
            return observationResult(content, '桌面界面已变化。这次没有执行操作。请核对新状态。');
          }
          // Never replay an input if the tool or the following verification fails.
          observations.delete(sessionId);
          requireOperator();
          try {
            await call(step.code, 'Performing the authorized desktop action', nativeActions[action]);
            requireOperator();
            content = await call(observe, 'Verifying the resulting desktop state');
          } catch (error) {
            exec.signal?.throwIfAborted();
            throw new Error('Codex 桌面已接收操作，但结果未能核验。请先重新查看界面，再决定是否需要重试。', { cause: error });
          }
        }
        return observationResult(content);
      } catch (error) {
        if (!exec.signal?.aborted && ((asked && !allowed) || /not approved|declined/i.test(error.message))) {
          throw new Error('Codex 桌面应用或操作未获授权。');
        }
        throw error;
      } finally {
        try { await client?.close(); }
        finally { busy = false; }
      }

      function observationResult(content, note = '') {
        const id = randomUUID();
        const tree = fingerprint(content, 'text', 'text');
        const image = fingerprint(content, 'image', 'data');
        if (!(tree || image)) throw new Error('Codex 没有返回可以核对的桌面窗口状态。');
        observations.delete(sessionId);
        if (observations.size >= 64) observations.delete(observations.keys().next().value);
        observations.set(sessionId, { id, app, tree, image, expires: Date.now() + 300000 });
        return { content: [...content, { type: 'text', text: `${note ? `${note}\n` : ''}Observation ID: ${id}` }] };
      }
    },
  };
}
