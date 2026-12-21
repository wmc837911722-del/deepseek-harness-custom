import { isAbsolute } from 'node:path'
import { exchange, inspectClaude } from './account-primary.mjs'
import { rustCall } from '../rust-core.mjs'

async function codexModels(entry, options) {
  const { codex } = rustCall('workbench.accounts.probe')
  return exchange(entry, options, codex.flags, async request => {
    const { config } = await request('config/read', {
      cwd: options.workspace || options.cwd, includeLayers: false,
    }, 2400)
    if (!config) throw new Error()
    const pages = []
    for (;;) {
      const params = rustCall('workbench.accounts.page', { config, pages })
      if (!params) break
      try { pages.push(await request('model/list', params, 3000)) }
      catch { break } // A legacy CLI may still report the configured model.
    }
    return rustCall('workbench.accounts.models', { agent:entry.id, config, pages })
  })
}

async function claudeModels(entry, options) {
  return inspectClaude(entry, options, async (request, init) => {
    let settings
    try { settings = await request('get_settings', {}, 1800) }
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
