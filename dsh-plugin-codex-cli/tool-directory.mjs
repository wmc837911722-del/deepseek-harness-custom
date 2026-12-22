import { codex } from './core.mjs'

// Keep potentially large tool definitions out of the Wasm boundary. Each
// decision is bound to the exact snapshot for this step, never a cached name.
export function toolDescriptor(tool, length = JSON.stringify(tool).length) {
  return [tool.name, tool.description, length, !!tool.parameters?.properties?.files]
}

// Send one string instead of allocating and decoding a JSON array per tool.
// The lowest bit of each UTF-16 length field carries the attachment flag.
// A delimiter in either string selects the ordinary tuple representation.
export function descriptorWire(rows) {
  if (!rows?.length) return rows
  let packed = ''
  for (let i = 0; i < rows.length; i++) {
    const [name, description, size, files] = rows[i]
    if (typeof name !== 'string' || name.includes('|') ||
        (description != null && (typeof description !== 'string' || description.includes('|')))) return rows
    if (i) packed += '|'
    packed += name + '|' + (description ?? '') + '|' + (2 * size + Number(files))
  }
  return packed
}

// Rust decides which definitions are needed, in original index order, and
// supplies UTF-16 slice positions for the descriptions that need truncation.
// Never reread a mutable tool or share its details with another request.
export function directoryEntries(descriptors, { full, cuts }) {
  const entries = []
  let next = 0
  for (let i = 0; i < descriptors.length; i++) {
    if (i === full[next]) {
      next++
      continue
    }
    const [name, raw] = descriptors[i]
    const description = typeof raw === 'string' ? raw : ''
    entries.push({ name, description: Object.hasOwn(cuts, i) ? description.slice(0, cuts[i]) + '…' : description })
  }
  return entries
}

export function botToolDirectory(tools, messages, botSkillNames) {
  const descriptors = (tools ?? []).map(tool => toolDescriptor(tool))
  const catalog = codex('directory', { descriptors: descriptorWire(descriptors), messages, bot: !!botSkillNames })
  if (!catalog) return
  const full = catalog.full.map(i => tools[i])
  const directory = directoryEntries(descriptors, catalog)
  return { full, directory, deferred: new Set(directory.map(t => t.name)) }
}
