import { protocol } from './protocol.mjs'
export const acp = (io, options) => protocol(io, options.agent, options)
