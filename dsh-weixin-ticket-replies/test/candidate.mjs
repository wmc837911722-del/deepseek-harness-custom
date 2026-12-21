import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';

function candidate(variable, name, version) {
  const path = process.env[variable];
  if (!path) throw new Error('Set ' + variable + ' to an unpacked build candidate.');
  const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  if (manifest.name !== name || (version && manifest.version !== version)) {
    throw new Error('Unexpected ' + variable + ' candidate name or version.');
  }
  return resolve(path);
}

export const imPackage = candidate('DSH_IM_PACKAGE', '@xmanrui/dsh-im', '5.11.0+local.weixintickets.10');
export const botsPackage = () => candidate('DSH_BOTS_PACKAGE', '@kadaliao/dsh-bots');

export const imHostModule = filename =>
  pathToFileURL(join(imPackage, 'plugin-src/host/weixin-ticket-replies', filename)).href;
export const imTicketApprovals = pathToFileURL(join(imPackage, 'src/channels/weixin/ticket-approvals.mjs')).href;
