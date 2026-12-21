import { rustCall } from '../rust-core.mjs'

export const runtimePolicy = (op, args) => rustCall('workbench.runtime.' + op, args)
export const limits = Object.freeze(runtimePolicy('limits'))
