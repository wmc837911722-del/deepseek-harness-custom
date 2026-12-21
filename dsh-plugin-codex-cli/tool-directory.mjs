import { codex } from './core.mjs'

// Keep potentially large tool definitions out of the Wasm boundary. Each
// decision is bound to the exact snapshot for this step, never a cached name.
export function toolDescriptor(tool, length = JSON.stringify(tool).length) {
  return [tool.name, tool.description, length, !!tool.parameters?.properties?.files]
}

export function botToolDirectory(tools, messages, botSkillNames) {
  const catalog = codex('directory', { descriptors:(tools??[]).map(t=>toolDescriptor(t)), messages, bot:!!botSkillNames })
  if (!catalog) return
  const full = catalog.full.map(i=>tools[i])
  const directory = catalog.directory.map(([i,summary])=>({name:tools[i].name,description:summary}))
  return {full,directory,deferred:new Set(directory.map(t=>t.name))}
}
