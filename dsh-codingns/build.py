"""Build Codingns4DSH against one immutable upstream input without running its scripts."""
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import runpy
import subprocess
import sys
import tarfile

from adapt import adapt, POLICIES

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CLIENT = runpy.run_path(str(ROOT / 'dsh-plugin-agent-workbench/scripts/codingns-package.py'))
VERSION = '0.3.0-rc.3+local.harness.5'
BUNDLE = 'data/build/dist/client/bundle.js'


def build(src, dest):
    payload = Path(src).read_bytes()
    if base64.b64encode(hashlib.sha512(payload).digest()).decode() != CLIENT['INTEGRITY']:
        raise ValueError('Expected published @jingyi0605/codingns4dsh@0.3.0-rc.3')
    subprocess.run([sys.executable, '-B', ROOT / 'scripts/build_rust.py', 'codingns'], check=True)
    files = {}

    def add(name, data, mode=0o644):
        parts = PurePosixPath(name).parts
        if not parts or parts[0] == '/' or '..' in parts or '\\' in name or name in files:
            raise ValueError(name)
        files[name] = (data, mode)

    changed = set()
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as package:
        for entry in package:
            if not entry.isfile() or not entry.name.startswith('package/'):
                raise ValueError(entry.name)
            name = entry.name[len('package/'):]
            data = original = package.extractfile(entry).read()
            if name == BUNDLE:
                data = CLIENT['adapt'](data.decode()).encode()
            elif name in ('package.json', 'version.json'):
                key = 'version' if name == 'package.json' else 'pluginVersion'
                item = json.loads(data)
                if item[key] != '0.3.0-rc.3':
                    raise ValueError(entry.name)
                item[key] = VERSION
                data = (json.dumps(item, ensure_ascii=False, indent=2) + '\n').encode()
            else:
                data = adapt(name, data)
            if original != data:
                changed.add(name)
            add(name, data, entry.mode & 0o777)
    missing = (set(POLICIES) | {BUNDLE, 'package.json', 'version.json'}) - changed
    if missing:
        raise ValueError(sorted(missing))
    for name in changed:
        files.pop(name + '.map', None)
    for name in ['host.mjs', 'rust-core.mjs', 'dsh_core.wasm']:
        add('lib/' + name, (HERE / name).read_bytes())
    add('RUST-NOTICE.txt', (
        'Codingns4DSH ' + VERSION + ' (GPL-3.0-or-later). Modified 2026-12-22.\n'
        'Host session, approval, routing, delivery and quota rules now use Rust/WebAssembly.\n'
        'Includes the local workbench client presentation. See the accompanying Harness source archive,\n'
        'dsh-codingns/build.py, rust/src/codingns and scripts/build_rust.py.\n'
    ).encode())
    output = Path(dest).resolve() / f'jingyi0605-codingns4dsh-{VERSION}.tgz'
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0, compresslevel=6) as stream:
        with tarfile.open(fileobj=stream, mode='w') as out:
            for name, (data, mode) in sorted(files.items()):
                info = tarfile.TarInfo('package/' + name)
                info.size = len(data)
                info.mode = mode
                out.addfile(info, io.BytesIO(data))
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output)


if __name__ == '__main__':
    build(*sys.argv[1:])
