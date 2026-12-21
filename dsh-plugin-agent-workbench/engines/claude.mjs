import { protocol } from './protocol.mjs'
export const claude = (io, options) => protocol(io, 'claude', options)
