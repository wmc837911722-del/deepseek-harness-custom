export const validModel = id => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:/+@[\]-]{0,199}$/.test(id)
export const validEffort = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)
