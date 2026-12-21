import { isAbsolute } from 'node:path'
import { exchange, inspectClaude } from './account-primary.mjs'
import { rustCall } from '../rust-core.mjs'

async function codexModels(entry, options) {
  return exchange(entry, options, async (request, init, spec) => {
    const { config: raw } = await request({
      ...spec.config, params: { ...spec.config.params, cwd: options.workspace || options.cwd },
    })
    if (!raw) throw new Error()
    const { model, model_provider, model_reasoning_effort, service_tier } = raw
    const config = { model, model_provider, model_reasoning_effort, service_tier, features: { fast_mode: raw.features?.fast_mode } }
    const pages = []
    for (;;) {
      const params = rustCall('workbench.accounts.page', { config, pages })
      if (!params) break
      try { pages.push(await request({ ...spec.models, params })) }
      catch { break } // A legacy CLI may still report the configured model.
    }
    return rustCall('workbench.accounts.models', { agent:entry.id, config, pages })
  })
}

async function claudeModels(entry, options) {
  return inspectClaude(entry, options, async (request, init, spec) => {
    let settings
    try {
      const { applied, effective } = await request(spec.settings)
      settings = {
        applied: { model: applied?.model, effort: applied?.effort },
        effective: effective && typeof effective === 'object' && !Array.isArray(effective)
          ? { fastMode: effective.fastMode, fastModePerSessionOptIn: effective.fastModePerSessionOptIn } : undefined,
      }
    }
    catch { /* Older versions provide the list without the selected model. */ }
    return rustCall('workbench.accounts.models', { agent:entry.id, models:init.models, settings })
  })
}

export async function primaryModels(entry, options) {
  try {
    if (!entry.env || !isAbsolute(entry.command) || !isAbsolute(options.cwd) ||
        (options.workspace !== undefined && !isAbsolute(options.workspace))) throw new Error()
    const result = entry.id === 'codex' ? await codexModels(entry, options)
      : entry.id === 'claude' ? await claudeModels(entry, options) : null
    if (result && !options.signal?.aborted) return result
  } catch { /* Keep raw CLI errors local. */ }
  throw new Error('暂时无法读取 CLI 模型')
}
