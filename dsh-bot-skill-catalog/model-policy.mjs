import { rustCall } from './rust-core.mjs';
import { speedOf } from './model-routes.mjs';

export function describeRoute(row) {
  const speed = speedOf(row.provider);
  return speed ? { ...row, speed } : row;
}

export function modelDetails(bot) {
  return bot.model ? describeRoute(selectionOf(bot.model)) : null;
}

export function selectionOf(model) {
  return rustCall('bots.model.selection', { input: projectModel(model) });
}

export function projectModel(model) {
  if (!model) return null;
  const { provider, model: id, reasoningEffort } = model;
  return { provider, model: id, reasoningEffort };
}

export function configuredModel(choice, previous) {
  return rustCall('bots.model.configured', {
    input: { ...choice, efforts: [...choice.efforts] }, previous,
  });
}

export function modelRequest(input, previous) {
  return rustCall('bots.model.request', { input, previous });
}

export function createModelPolicy(getProvider) {
  async function checkModel(input) {
    const choice = rustCall('bots.model.validate', { input });
    const { provider, model } = choice;
    const llm = getProvider();
    let rows;
    let info;
    try {
      rows = await llm?.listModels?.(provider, AbortSignal.timeout(5000));
      if (rows?.some((row) => row.id === model)) {
        info = await llm?.resolveModelInfo?.(provider, model, AbortSignal.timeout(5000));
      }
    } catch {
      throw new Error('暂时无法核对所选模型，请检查模型来源是否可用。');
    }
    const efforts = new Set((info?.reasoning?.efforts ?? []).map(row => row.id));
    const result = rustCall('bots.model.check', {
      input: choice, ids: rows?.map(row => row.id), efforts: [...efforts],
      defaultEffort: info?.reasoning?.defaultEffort,
    });
    return { ...result, efforts };
  }

  async function prepareModelChanges(input, bots) {
    const checks = new Map();
    return Promise.all(bots.map(async (bot) => {
      const req = modelRequest(input, bot.model);
      if (!checks.has(req.provider)) checks.set(req.provider, checkModel(req));
      const model = configuredModel(await checks.get(req.provider), bot.model);
      return { id: bot.id, model };
    }));
  }

  return { checkModel, prepareModelChanges };
}
