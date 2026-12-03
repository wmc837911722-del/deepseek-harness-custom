// Frequently used on the first step of a Bot task. Other tools are indexed from
// the current request and get their original definitions before any execution.
const common = new Set([
  'skill', 'read', 'read_image', 'glob', 'grep', 'bash', 'edit', 'write',
  'bot_send_message', 'bot_reply', 'bot_recall', 'bot_ticket',
])

export function botToolDirectory(tools, messages, botSkillNames) {
  if (!botSkillNames || tools.length < 16) return
  const originalSize = JSON.stringify(tools).length
  if (originalSize < 24_000) return

  const preferred = new Set(common)
  const extensions = tools.filter(t => t.name.startsWith('mcp__'))
  if (extensions.length <= 4) for (const tool of extensions) preferred.add(tool.name)
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.content) if (block.type === 'tool-call') preferred.add(block.name)
  }
  const request = messages.findLast(msg => msg.role === 'user' &&
    (!msg.source || ['user', 'agent-message'].includes(msg.source.kind)))
  for (const block of request?.content ?? []) {
    if (block.type === 'text') for (const name of block.text.match(/[\w.-]+/g) ?? []) preferred.add(name)
  }
  const full = tools.filter(t => preferred.has(t.name))
  const directory = tools.filter(t => !preferred.has(t.name)).map(({ name, description }) => {
    const summary = typeof description === 'string' ? description.match(/^.{0,240}/su)[0] : ''
    return { name, description: summary.length < (description?.length ?? 0) ? summary + '…' : summary }
  })
  // A broad session can already use most of its tools; an extra discovery pass
  // would buy little if there were few definitions left to defer.
  if (JSON.stringify([full, directory]).length > originalSize * 0.75) return
  return { full, directory, deferred: new Set(directory.map(t => t.name)) }
}
