// The standalone installer runs before the plugin is available. Only known
// releases may be replaced. A matching current version is verified in place.
import { readFileSync } from 'node:fs'
const earlierVersions = new Set(JSON.parse(readFileSync(new URL('./versions.json',import.meta.url),'utf8')))

export function canUpgrade(installed, plugin, target) {
  return installed?.name === plugin && typeof installed.version === 'string' &&
    (installed.version === target || earlierVersions.has(installed.version))
}
