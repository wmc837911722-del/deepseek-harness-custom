"""Package the exact npm tarballs with a self-contained, two-platform manager."""
import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import stat
import struct
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SETUP = ROOT / "installer"
PLUGINS = ("@kadaliao/dsh-bots", "@xmanrui/dsh-im", "dsh-plugin-codex-cli",
           "dsh-plugin-git-env", "dsh-plugin-agent-workbench", "@jingyi0605/codingns4dsh")
RAIL = "dsh-plugin-macos-sidebar-rail"
ACTIONS = {"Install": "install", "Manage": "status", "Rollback": "rollback"}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def metadata(archive, name, windows):
    data = archive.read_bytes()
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        files = {}
        for entry in tar:
            if entry.isdir():
                continue
            path = PurePosixPath(entry.name).relative_to("package")
            if not entry.isfile() or ".." in path.parts or str(path) in files or "\\" in entry.name:
                raise ValueError(entry.name)
            files[str(path)] = digest(tar.extractfile(entry).read())
        meta = json.load(tar.extractfile("package/package.json"))
        if name != meta["name"] or meta["version"] not in archive.name:
            raise ValueError(archive.name)
        if name != RAIL:
            prefix = "lib/" if name.startswith("@") else ""
            wasm = tar.extractfile("package/" + prefix + "dsh_core.wasm").read()
            if not wasm.startswith(b"\0asm") or prefix + "rust-core.mjs" not in files:
                raise ValueError("Missing Rust engine in " + name)
        if windows and name in ("dsh-plugin-agent-workbench", "dsh-plugin-codex-cli"):
            for arch, machine in (("arm64", 0xaa64), ("x64", 0x8664)):
                pe = tar.extractfile(f"package/dist/dsh-bridge-{arch}.exe").read()
                offset = struct.unpack_from("<I", pe, 60)[0]
                if pe[:2] != b"MZ" or struct.unpack_from("<4sH", pe, offset) != (b"PE\0\0", machine):
                    raise ValueError(f"Windows bridge mismatch {arch}")
    return {"version": meta["version"], "archive": archive.name, "sha256": digest(data), "files": files}


def package(packages, output, platform):
    windows = platform == "win32"
    system = "Windows" if windows else "Mac"
    target = output / f"DeepSeek-Harness-{system}.zip"
    manifest = {"platform": platform, "packages": {}}
    payload = {}
    for name in PLUGINS + (() if windows else (RAIL,)):
        archive = Path(packages[name])
        manifest["packages"][name] = metadata(archive, name, windows)
        payload["installer/" + archive.name] = archive.read_bytes()
    for name in ("manager.mjs", "launch.mjs", "rust-core.mjs", "dsh_core.wasm"):
        payload["installer/" + name] = (SETUP / name).read_bytes()
    home = "dsh-plugin-agent-workbench/windows/setup/home.mjs"
    payload[home] = (ROOT / home).read_bytes()
    payload["installer/manifest.json"] = json.dumps(manifest, sort_keys=True).encode()
    template = (SETUP / ("windows.cmd" if windows else "mac.sh")).read_text(encoding="utf-8")
    ext = ".cmd" if windows else ".command"
    for title, action in ACTIONS.items():
        text = template.replace("@ACTION@", action)
        payload[title + ext] = (text.replace("\n", "\r\n") if windows else text).encode()
    payload["README.txt"] = (SETUP / "README.txt").read_bytes()
    if windows:
        tools = ROOT / "scripts/windows-memory"
        for file in ("Measure-Before.cmd", "Measure-After.cmd", "measure.mjs", "README.md"):
            resource = (tools / file).read_text(encoding="utf-8")
            if file.endswith(".cmd"):
                resource = resource.replace("\n", "\r\n")
            payload["Memory/" + file] = resource.encode("utf-8")
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for path, data in sorted(payload.items()):
            entry = zipfile.ZipInfo(f"DeepSeek-Harness-{system}/" + path, (2026, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | (0o755 if path.endswith(ext) else 0o644)) << 16
            z.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(target) as z:
        if z.testzip() or any(z.read(f"DeepSeek-Harness-{system}/" + key) != data for key, data in payload.items()):
            raise ValueError("Installer ZIP verification failed")
    print(target, len(manifest["packages"]), "plugins")
    return target


def from_report(folder):
    report = json.loads((folder / "manifest.json").read_text())
    packages = {}
    for name, item in report["packages"].items():
        path = folder / item["archive"]
        if digest(path.read_bytes()) != item["sha256"]:
            raise ValueError("Package changed since verification: " + name)
        packages[name] = path
    return packages


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(exist_ok=True, parents=True)
    archives = from_report(args.folder)
    for system in ("darwin", "win32"):
        package(archives, args.output, system)
