"""Stage a benchmark-only Desktop profile. No real settings or accounts."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tarfile

BASE = ("@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-desktop-host")
NAMES = {"@kadaliao/dsh-bots", "@xmanrui/dsh-im", "@jingyi0605/codingns4dsh",
         "dsh-plugin-agent-workbench", "dsh-plugin-codex-cli", "dsh-plugin-git-env"}
RAIL = "dsh-plugin-macos-sidebar-rail"


def desktop(root):
    base = root if os.name == 'nt' else root / 'Contents'
    exe = base / ('DeepSeek Harness.exe' if os.name == 'nt' else 'MacOS/DeepSeek Harness')
    resources = base / ('resources' if os.name == 'nt' else 'Resources')
    return exe, resources / 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'


def stage(root, home, folder):
    exe, cli = desktop(root)
    packages = {}
    versions = {}
    for path in folder.rglob('*.tgz'):
        with tarfile.open(path) as archive:
            item = json.load(archive.extractfile('package/package.json'))
        name = item['name']
        if os.name == 'nt' and name == RAIL:
            continue
        if name in packages:
            raise ValueError('Duplicate ' + name)
        packages[name] = path
        versions[name] = item['version']
    if set(packages) != (NAMES if os.name == 'nt' else NAMES | {RAIL}):
        raise ValueError('Unexpected plugin set')
    home.mkdir(parents=True, exist_ok=False)
    profile = home / 'profiles/desktop'
    profile.mkdir(parents=True)
    (profile / 'package.json').write_text(json.dumps({
        'name': 'dsh-profile-desktop', 'private': True, 'dependencies': {},
        'dsh': {'profile': {'bundles': BASE}},
    }))
    (profile / 'pnpm-workspace.yaml').write_text("packages: ['.']\nnodeLinker: hoisted\nautoInstallPeers: false\n")
    for name in ['cordis.yml', 'cordis.patch.yml']:
        (profile / name).write_text('[]\n')
    env = dict(os.environ, DSH_HOME=str(home), ELECTRON_RUN_AS_NODE='1', DSH_TELEMETRY_MODE='OFF',
               npm_config_ignore_scripts='true')
    subprocess.run([exe, '--expose-internals', cli, 'plugin', '--profile', 'desktop',
                    'add', '--ignore-scripts', *[packages[k] for k in sorted(packages)]],
                   env=env, cwd=root, check=True, timeout=360)
    for name, version in versions.items():
        meta = json.loads((profile / 'node_modules' / name / 'package.json').read_bytes())
        if meta['name'] != name or meta['version'] != version:
            raise ValueError('Installed package mismatch ' + name)
    print(json.dumps(versions, sort_keys=True))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for param in ['desktop', 'new_home', 'packages']:
        parser.add_argument(param, type=Path)
    opts = parser.parse_args()
    stage(opts.desktop.resolve(), opts.new_home.resolve(), opts.packages.resolve())
