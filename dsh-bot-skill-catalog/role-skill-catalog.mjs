export const name = 'bot-role-skill-catalog'

export function apply(ctx) {
  // Native tools are mounted per preset. Intercept the tool's service lookup at use
  // time so both existing and newly mounted presets retain their own tool identity.
  ctx.on('internal/get', (caller, property, _error, next) => {
    const registry = next()
    if (property === 'tools' && typeof registry?.resolve === 'function' &&
      caller.fiber.entry?.options.name === '@deepseek-ai/dsh-agent-loop') {
      return new Proxy(registry, {
        get(target, key) {
          if (key === 'resolve') return context => {
            const resolve = target.resolve.bind(target)
            const catalog = caller.get('botSkillCatalog')
            return catalog?.resolveTools ? catalog.resolveTools(context, resolve) : resolve(context)
          }
          const member = Reflect.get(target, key, target)
          return typeof member === 'function' && key !== 'constructor' ? member.bind(target) : member
        },
      })
    }
    if (property !== 'skills' || registry == null || caller.fiber.entry?.options.name !== '@deepseek-ai/dsh-tool-skill') {
      return registry
    }
    async function snapshot(options) {
      const result = await registry.snapshot(options)
      const sessionId = options?.scope?.session?.id
      const names = sessionId && caller.get('botSkillCatalog')?.namesFor(sessionId)
      if (!names) return result
      return { ...result, skills: result.skills.filter(skill => names.has(skill.name)) }
    }
    return new Proxy(registry, {
      get(target, key) {
        if (key === 'snapshot') return snapshot
        const member = Reflect.get(target, key, target)
        // Native list() calls this.snapshot(); keep every original method bound to the registry.
        return typeof member === 'function' && key !== 'constructor' ? member.bind(target) : member
      },
    })
  })
}
