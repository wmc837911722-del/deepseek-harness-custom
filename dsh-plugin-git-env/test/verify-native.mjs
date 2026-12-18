import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'test-git-env-native';
export const inject = ['llm', 'subprocess'];
const self = fileURLToPath(import.meta.url);
const remoteRef = 'refs/heads/dev';
const safeName = 'dsh.gitEnvTest';
const secretName = 'GIT_ENV_FIXTURE_API_KEY';
const command = [
  'test -z "${'+secretName+'+x}" && printf "CREDENTIAL_NOT_INHERITED\\n" || exit 69',
  'test -z "${GIT_CONFIG_COUNT+x}${GIT_CONFIG_KEY_0+x}${GIT_CONFIG_VALUE_0+x}${GIT_CONFIG_VALUE_17+x}" && printf "AMBIENT_GIT_TUPLE_REMOVED\\n" || :',
  'git rev-parse --is-inside-work-tree && git ls-remote --exit-code origin '+remoteRef,
].join('; ');

function git(args, cwd, env) {
  const item = spawnSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(item.status, 0, item.stderr);
  return item.stdout.trim();
}

function main(fixPath) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-environment-native-')));
  try {
    const home = join(root, 'dsh-home');
    const profile = join(home, 'profiles/headless');
    const modules = join(profile, 'node_modules');
    const probe = join(modules, 'dsh-plugin-git-env-native-test');
    mkdirSync(probe, { recursive: true });
    copyFileSync(self, join(probe, 'index.mjs'));
    const json = (path, value) => writeFileSync(path, JSON.stringify(value));
    json(join(probe, 'package.json'), {
      name: 'dsh-plugin-git-env-native-test', type: 'module', main: './index.mjs',
      exports: { '.': './index.mjs', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    });
    writeFileSync(join(probe, 'cordis.patch.yml'), '- insert:\n    - id: git-env-native-test\n      name: dsh-plugin-git-env-native-test\n');
    for (const name of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, name), '[]\n');
    const workspace = join(root, 'work');
    const childRepo = join(workspace, 'repo');
    const bareRemote = join(workspace, 'remote.git');
    mkdirSync(childRepo, { recursive: true });
    const safeGitEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: workspace, GIT_CONFIG_NOSYSTEM: '1' };
    git(['init', '--bare', '-q', bareRemote], workspace, safeGitEnv);
    git(['init', '--initial-branch=dev', '-q'], childRepo, safeGitEnv);
    git(['-c','user.name=Native Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','Test fixture'], childRepo, safeGitEnv);
    const expected = git(['rev-parse','HEAD'], childRepo, safeGitEnv);
    git(['remote','add','origin',bareRemote], childRepo, safeGitEnv);
    git(['push','-q','origin','dev'], childRepo, safeGitEnv);
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'];
    if (fixPath) {
      symlinkSync(resolve(fixPath), join(modules, 'dsh-plugin-git-env'));
      bundles.push('dsh-plugin-git-env');
    }
    bundles.push('dsh-plugin-git-env-native-test');
    json(join(profile, 'package.json'), { name: 'dsh-profile-headless', private: true, dsh: { profile: { bundles } } });
    const patch = join(root, 'setup.yml');
    writeFileSync(patch, `
- id: agent-default-model
  config:
    provider: git-env-fixture
    model: no-network-model
- id: agent-instructions
  disabled: true
- id: skill-filesystem
  disabled: true
`);
    const env = {...process.env};
    for (const key of Object.keys(env)) if (/^GIT_CONFIG_/.test(key)) delete env[key];
    Object.assign(env, {
      DSH_HOME: home, DSH_TELEMETRY_MODE: 'OFF', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'dsh.ambientTest', GIT_CONFIG_VALUE_0: 'ambient-test-value',
      GIT_CONFIG_VALUE_17: 'orphaned-value',
      [secretName]: 'sentinel-value-not-a-secret',
      DSH_GIT_TEST_EXPECT_PASS: fixPath ? '1' : '0', DSH_GIT_TEST_HEAD: expected,
    });
    const cli = process.env.DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
    const run = spawnSync(cli, [
      'headless','--patch',patch,'--json','--permission-mode','workspace-write','--approval-policy','never','Run the native Git environment regression',
    ], { cwd:workspace, env, encoding:'utf8', timeout:45000, maxBuffer:4_000_000 });
    if (existsSync(join(root,'error'))) throw new Error(readFileSync(join(root,'error'),'utf8'));
    assert.equal(run.status, 0, `${String(run.error??'')} ${run.stderr.slice(-1800)} ${run.stdout.slice(-1000)}`);
    console.log(readFileSync(join(root,'passed'),'utf8'));
  } finally {
    rmSync(root, { force:true, recursive:true });
  }
}

function* emit(nameOrText, args) {
  const isCall = args !== undefined;
  const block = isCall
    ? {type:'tool-call', id:randomUUID(), name:nameOrText, arguments:JSON.stringify(args)}
    : {type:'text', text:nameOrText};
  yield {type:'block-start', index:0, blockType:block.type};
  yield isCall ? {type:'tool-call-delta', index:0, id:block.id, name:block.name, argumentsDelta:block.arguments}
    : {type:'text-delta', index:0, text:block.text};
  yield {type:'block-end', index:0, block};
  yield {type:'finish', reason:{kind:isCall ? 'tool-calls' : 'stop'}};
}

export async function apply(ctx) {
  const root = dirname(process.env.DSH_HOME);
  const cwd = join(root,'work','repo');
  const expected = process.env.DSH_GIT_TEST_HEAD;
  const fixed = process.env.DSH_GIT_TEST_EXPECT_PASS === '1';
  const model = { id:'no-network-model', name:'Offline Git Test', provider:'git-env-fixture', inputModalities:['text'] };
  let step = 0;
  async function checkTerminal(env, commandToRun) {
    const terminal = await ctx.subprocess.spawnTerminal({
      argv:['/bin/bash','-c',commandToRun], cwd, env, rows:27, cols:160, terminalType:'xterm', graceMs:1000,
      signal:AbortSignal.timeout(9000),
    });
    try {
      const read = (async () => { let result = ''; for await (const chunk of terminal.output) result+=chunk; return result; })();
      const [status, output] = await Promise.all([terminal.done, read]);
      return { status, output };
    } finally {
      await terminal.terminate();
    }
  }
  async function* stream(options) {
    if (options.messages.some(message => message.source?.kind === 'dsh-session-title-llm')) {
      yield* emit('Git environment verification');
      return;
    }
    try {
      if (step++ === 0) {
        assert.ok(options.tools.some(tool=>tool.name==='bash'), 'Native bash is registered');
        yield* emit('bash',{description:'Validate Git with the real Harness Bash tool',command,workdir:cwd});
        return;
      }
      // The assistant's command also contains the success markers. Only
      // output returned by the Bash tool can prove the checks actually ran.
      const results = options.messages.filter(message => message.role === 'tool');
      assert.ok(results.length, 'Native Bash returned a tool result');
      const text = JSON.stringify(results.map(message => message.content));
      assert.match(text, /CREDENTIAL_NOT_INHERITED/);
      const raw = await checkTerminal(undefined,command);
      assert.match(raw.output,/CREDENTIAL_NOT_INHERITED/);
      if (fixed) {
        assert.equal(raw.status.exitCode, 0);
        assert.match(text, /AMBIENT_GIT_TUPLE_REMOVED/);
        assert.match(raw.output, /AMBIENT_GIT_TUPLE_REMOVED/);
        assert.match(text,new RegExp(expected+'[\\\\t\\t]+'+remoteRef));
        assert.match(raw.output,new RegExp(expected+'\\s+'+remoteRef));
      } else {
        assert.match(text,/missing config key GIT_CONFIG_KEY_0/);
        assert.match(raw.output,/missing config key GIT_CONFIG_KEY_0/);
      }
      const explicit = await checkTerminal({
        GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:safeName, GIT_CONFIG_VALUE_0:'trusted explicit config',
      },'git config --get '+safeName);
      assert.equal(explicit.status.exitCode, 0);
      assert.match(explicit.output,/trusted explicit config/);
      writeFileSync(join(root,'passed'), `${fixed?'GREEN fixed plugin':'RED stock provider'}: native Bash tool, native terminal, dummy API key filtering, explicit trusted Git override`);
      yield* emit('Verification finished.');
    } catch(error) {
      writeFileSync(join(root,'error'),error.stack??String(error));
      throw error;
    }
  }
  ctx.llm.registerAdapter([model.provider], {
    providerInfo:()=>({id:model.provider,name:model.name}), listModels:async()=>[model],
    resolveModel:async()=>model, providerRetryPolicy:()=>undefined, imageRequestPricing:()=>undefined, imageRequestTarget:()=>undefined,
    prepareCall:async()=>({model,stream}), stream,
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  if (!process.argv[2]) {
    main();
    main(dirname(dirname(self)));
  } else {
    main(process.argv[2] === '--stock-only' ? undefined : process.argv[2]);
  }
}
