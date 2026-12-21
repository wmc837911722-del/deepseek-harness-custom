import { rustCall } from '../rust-core.mjs'
export const validModel = id => rustCall('workbench.model', id ?? null)
export const validEffort = value => rustCall('workbench.effort', value ?? null)
