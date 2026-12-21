import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { rustCall } from './rust-core.mjs';

export const DESKTOP_TOOL = 'codex_desktop_use';
export const SCREENSHOT_TOOL = 'codex_desktop_screenshot';
const maxScreenshotBytes = 16 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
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
    const index = rustCall('bots.desktop.operator', {
      binding, roster: roster.map(({ id, team, lead, role }) => ({ id, team, lead, role })),
    });
    return index === null ? undefined : roster[index];
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const string = (description) => ({ type: 'string', description });
const integer = (description) => ({ type: 'integer', minimum: 0, maximum: 20000, description });
export const screenshotInput = {
  type: 'object',
  additionalProperties: false,
  required: ['app'],
  properties: { app: string('Exact macOS bundle ID of an app permitted for screenshots.') },
};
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
  const target = rustCall('bots.desktop.step', { app, action, index, x, y, toX, toY, text, key, direction });
  const literal = JSON.stringify;
  switch (action) {
    case 'observe':
      return { code: observe, target: '' };
    case 'click': {
      return { code: `await app.click(${literal(target)});`, target: `（目标 ${literal(target)}）` };
    }
    case 'type':
      return { code: `await app.typeText(${literal(text)});`, target: `（${text.length} 个字符）` };
    case 'key':
      return { code: `await app.pressKey(${literal(key)});`, target: `（${key}）` };
    case 'scroll': {
      return { code: `await app.scroll(${literal(target)}, ${literal(direction)}, 1);`, target: `（${direction}，目标 ${literal(target)}）` };
    }
    case 'drag':
      return { code: `await app.drag(${literal([x, y])}, ${literal([toX, toY])});`, target: `（${x}, ${y} → ${toX}, ${toY}）` };
    default:
      throw new Error('不支持的 Codex 桌面操作。');
  }
}

function isAppApproval(form, app, nativeTool) {
  const meta = form?._meta;
  return rustCall('bots.desktop.approval', {
    mode: form?.mode, schema: form?.requestedSchema?.type,
    fieldCount: Object.keys(form?.requestedSchema?.properties ?? {}).length,
    kind: meta?.codex_approval_kind, connector: meta?.connector_id,
    tool: meta?.tool_name, expected: nativeTool, app, requested: meta?.tool_params?.app,
  });
}

function fingerprint(content, type, field) {
  const values = content.filter(item => item.type === type).map(item => item[field]);
  if (!values.length) return null;
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function screenshotResult(content) {
  const images = Array.isArray(content) ? content.filter(item => item?.type === 'image') : [];
  const { data, mimeType } = images.length === 1 ? images[0] : {};
  if (!['image/png', 'image/jpeg'].includes(mimeType) || typeof data !== 'string' ||
      data.length > Math.ceil(maxScreenshotBytes / 3) * 4) {
    throw new Error('Codex 桌面未返回单张可用的 PNG 或 JPEG 截图。');
  }
  const bytes = Buffer.from(data, 'base64');
  const matchesFormat = mimeType === 'image/png'
    ? bytes.length >= 45 && bytes.subarray(0, 8).equals(pngSignature) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' &&
      bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 && bytes.subarray(-12).equals(pngEnd)
    : bytes.length > 5 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  if (bytes.length > maxScreenshotBytes || !matchesFormat || bytes.toString('base64') !== data) {
    throw new Error('Codex 桌面返回的截图格式无效。');
  }
  return { content: [{ type: 'image', mimeType, data }] };
}

export function desktopTool({ authorized, requestApproval, createClient, authorizedCapture, requestCaptureApproval }) {
  let busy = false;
  const observations = new Map();
  return {
    async capture(args, exec) {
      const app = args?.app;
      rustCall('bots.desktop.capture', {
        app, singleApp: Boolean(args && Object.hasOwn(args, 'app') && Object.keys(args).length === 1),
      });
      const sessionId = exec.agent?.session?.id;
      const requireCapture = () => {
        exec.signal?.throwIfAborted();
        if (!sessionId || exec.agent?.session?.id !== sessionId || authorizedCapture?.(exec, app) !== true) {
          throw new Error('当前会话未获得该应用的截图授权。');
        }
      };
      requireCapture();
      if (busy) throw new Error('Codex 桌面正在处理另一项操作。请等待原操作结束。');
      busy = true;
      let client;
      let nativeAsked = false;
      let unexpectedApproval = false;
      try {
        const timeout = AbortSignal.timeout(80000);
        const signal = exec.signal ? AbortSignal.any([exec.signal, timeout]) : timeout;
        const allowed = await requestCaptureApproval?.(exec, `允许截取 ${app} 当前窗口，并将画面交给此任务使用的模型？`, signal, app);
        signal.throwIfAborted();
        requireCapture();
        if (allowed !== true) throw new Error('本次截图未获授权。');

        client = createClient({
          signal: exec.signal,
          approve: async (form, { signal: nativeSignal } = {}) => {
            if (unexpectedApproval || nativeAsked || typeof form?._meta?.tool_params?.app !== 'string' ||
                !isAppApproval(form, app, 'get_app_state')) {
              unexpectedApproval = true;
              return 'decline';
            }
            nativeAsked = true;
            nativeSignal?.throwIfAborted();
            requireCapture();
            return 'accept';
          },
        });
        const read = async (program, title) => {
          requireCapture();
          nativeAsked = false;
          try {
            return await client.call(program, title);
          } finally {
            requireCapture();
            if (unexpectedApproval) throw new Error('原生请求与本次截图授权不匹配。');
          }
        };
        await read(`let app = await cua.getApp(${JSON.stringify(app)});`, 'Selecting the app for the authorized screenshot');
        return screenshotResult(await read(observe, 'Capturing the authorized app window'));
      } finally {
        try { await client?.close(); }
        finally { busy = false; }
      }
    },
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
      rustCall('bots.desktop.check', {
        app, action, purpose, previous, observation: args.observation, now: Date.now(),
      });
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
