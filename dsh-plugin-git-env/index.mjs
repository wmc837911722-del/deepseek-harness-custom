import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const provider = '@deepseek-ai/dsh-subprocess-local';
const resolveProvider = process.resourcesPath
  ? createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  : createRequire(import.meta.url);
const { LocalSubprocessRuntime } = await import(pathToFileURL(resolveProvider.resolve(provider)).href);

const countedGitConfig = /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_\d+)$/i;

function withIndependentGitConfig(spec) {
  // The native credential scrub already removes ambient KEY entries. Drop the
  // entire inherited group so orphaned counts and values cannot reach Git.
  const inherited = Object.keys(process.env).filter(name => countedGitConfig.test(name));
  if (inherited.length === 0) return spec;
  return {
    ...spec,
    env: {
      ...Object.fromEntries(inherited.map(name => [name, undefined])),
      ...spec.env,
    },
  };
}

export default class GitEnvironmentSubprocess extends LocalSubprocessRuntime {
  spawn(spec) {
    return super.spawn(withIndependentGitConfig(spec));
  }

  spawnTerminal(spec) {
    return super.spawnTerminal(withIndependentGitConfig(spec));
  }
}
