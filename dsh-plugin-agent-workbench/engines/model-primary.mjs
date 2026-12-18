import { isAbsolute } from 'node:path'
import { exchange, inspectClaude } from './account-primary.mjs'
import { validEffort, validModel } from './model.mjs'

const pageSize = 50
const maxPages = 4
const maxModels = pageSize * maxPages
const sensitive = /(?:@[\w.-]+\.[a-z]{2,}\b|\b(?:sk-|ghp_|github_pat_|Bearer\s|https?:\/\/))/i
const modelId = value => validModel(value) && !sensitive.test(value) ? value : ''
const effortId = value => validEffort(value) && !sensitive.test(value) ? value.toLowerCase() : ''

// Capability lists are per model and per account. Do not infer effort levels
// from the model name or a single "supports effort" flag.
function reasoning(levels, suggested) {
  if (!Array.isArray(levels)) return
  const efforts = []
  for (const level of levels.slice(0,32)) {
    const name = typeof level === 'string' ? level : level?.reasoningEffort
    const id = effortId(name)
    if (id && !efforts.some(e=>e.id===id)) efforts.push({id,name})
  }
  if (!efforts.length) return
  const defaultEffort = effortId(suggested)
  return {efforts, ...(efforts.some(e=>e.id===defaultEffort) && {defaultEffort})}
}

// Project the two CLI protocols onto a bounded picker. In particular do not
// expose the config, account, command descriptions, metadata or raw errors.
function add(rows, id, name, capabilities, fast) {
  if (!id || rows.has(id) || rows.size >= maxModels) return
  const label = typeof name === 'string' && name.length <= 100 &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(name) && !sensitive.test(name) && name.trim()
  rows.set(id, { id, label:label || id, ...(capabilities && {reasoning:capabilities}),
    ...(fast!==undefined && {fast}) })
}

function codexModels(entry, options, rows) {
  return exchange(entry, options, ['--no-daemon','app-server','--stdio'], async request => {
    // Launch in a private directory, but resolve overrides for the real project.
    const { config } = await request('config/read', {
      cwd:options.workspace || options.cwd, includeLayers:false,
    }, 2400)
    const current = modelId(config.model)
    const params = { limit:pageSize, includeHidden:false }
    if (typeof config.model_provider === 'string' && config.model_provider) {
      params.modelProvider = config.model_provider
    }
    let fallback = ''
    const cursors = new Set()
    for (let i=0; i<maxPages; i++) {
      let page
      try { page = await request('model/list', params, 3000) }
      catch { break } // Older servers can still report the configured model.
      if (!Array.isArray(page.data)) break
      for (const item of page.data.slice(0, maxModels)) {
        if (!item || item.hidden) continue
        const id = modelId(item.model ?? item.id)
        // Only Fast maps to priority. Other tiers such as ultrafast are
        // separate products. Respect a model-specific capability list.
        const offered = Array.isArray(item.serviceTiers)
          ? item.serviceTiers.some(t=>t?.id==='priority')
          : item.serviceTiers==null && Array.isArray(item.additionalSpeedTiers) && item.additionalSpeedTiers.includes('fast')
        const tier = config.service_tier ?? item.defaultServiceTier
        // null means Fast is offered, but a third service tier is configured.
        // Leave it untouched until the user operates the switch.
        const preferred = tier==null || tier==='default' ? false : tier==='priority'||tier==='fast' ? true : null
        const fast = offered && config.features?.fast_mode!==false ? preferred : undefined
        add(rows, id, item.displayName, reasoning(item.supportedReasoningEfforts, item.defaultReasoningEffort), fast)
        if (item.isDefault === true && !fallback) fallback = id
      }
      const cursor = page.nextCursor
      if (rows.size >= maxModels || typeof cursor !== 'string' || !cursor ||
          cursor.length > 2048 || cursors.has(cursor)) break
      params.cursor = cursor
      cursors.add(cursor)
    }
    // A present but unrepresentable project override is not evidence that
    // the provider's default is in use.
    return {
      current:config.model == null || config.model === '' ? fallback : current,
      effort:effortId(config.model_reasoning_effort),
    }
  })
}

function claudeModels(entry, options, rows) {
  return inspectClaude(entry, options, async (request, init) => {
    const aliases = new Map()
    const fastModels = new Set()
    for (const item of Array.isArray(init.models) ? init.models.slice(0, maxModels) : []) {
      const value = modelId(item?.value)
      if (!value || item.hidden) continue
      // "default" is an SDK sentinel, not a concrete --model value. Multiple
      // aliases can also resolve to the same custom model on a given account.
      const id = modelId(item.resolvedModel) || (value === 'default' ? '' : value)
      if (id) aliases.set(value, id)
      if (id && item.supportsFastMode===true) fastModels.add(id)
      add(rows, id, value === 'default' ? id : item.displayName,
        item.supportsEffort !== false && reasoning(item.supportedEffortLevels))
    }
    try {
      const { applied, effective } = await request('get_settings', {}, 1800)
      if (effective && typeof effective==='object') {
        for (const id of fastModels) {
          const row=rows.get(id)
          if(row)row.fast=effective.fastMode===true && effective.fastModePerSessionOptIn!==true
        }
      }
      const selected = modelId(applied?.model)
      return {
        current:aliases.get(selected) || (selected === 'default' ? '' : selected),
        effort:effortId(applied?.effort),
      }
    } catch {
      // Older versions may only provide the model list. Never assume its first
      // alias or a recommended model is the user's selected model.
      return {current:''}
    }
  })
}

export async function primaryModels(entry, options) {
  try {
    if (!entry.env || !isAbsolute(entry.command) || !isAbsolute(options.cwd) ||
        (options.workspace !== undefined && !isAbsolute(options.workspace))) throw new Error()
    const rows = new Map()
    const {current,effort} = entry.id === 'codex' ? await codexModels(entry, options, rows)
      : entry.id === 'claude' ? await claudeModels(entry, options, rows) : {}
    if (!options.signal?.aborted && (current || rows.size)) {
      const supported = rows.get(current)?.reasoning?.efforts.some(e=>e.id===effort)
      return { current, models:[...rows.values()], ...(supported && {effort}) }
    }
  } catch { /* Keep raw CLI errors local. */ }
  throw new Error('暂时无法读取 CLI 模型')
}
