"""Build installers from pinned inputs on CI, or from already verified desktop packages."""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile
from package_desktop import ROOT, package, from_report, digest
from verify_release import build


def build_desktop(args):
    out = args.output.resolve()
    out.mkdir(exist_ok=True, parents=True)
    subprocess.run([sys.executable, "-B", ROOT / "scripts/build_rust.py", "installer"], check=True)
    with tempfile.TemporaryDirectory() as work:
        if args.verified:
            packages = from_report(args.verified)
        else:
            if not args.bots or not args.im or not args.codingns:
                raise ValueError("Supply --verified FOLDER or --bots TGZ --im TGZ --codingns TGZ")
            packages = build(args, Path(work))
        archives = [package(packages, out, system) for system in ("darwin", "win32")]
        (out / "desktop-sha256.txt").write_text("".join(
            f"{digest(f.read_bytes())}  {f.name}\n" for f in archives), encoding="utf-8")


def build_extras(args):
    import zipfile
    import stat
    import struct
    if args.system not in ("Mac", "Windows-x64", "Windows-arm64"):
        raise ValueError("Specify --system and a previously built --executable")
    windows = args.system.startswith("Windows")
    binary = args.executable.read_bytes()
    if windows:
        offset = struct.unpack_from("<I", binary, 60)[0]
        machine = 0x8664 if args.system.endswith("x64") else 0xaa64
        if binary[:2] != b"MZ" or struct.unpack_from("<4sH", binary, offset) != (b"PE\0\0", machine):
            raise ValueError("Invalid Windows executable")
    else:
        if set(subprocess.check_output(["lipo", "-archs", args.executable], text=True).split()) != {"arm64", "x86_64"}:
            raise ValueError("Mac universal binary required")
    args.output.mkdir(exist_ok=True, parents=True)
    target = args.output / ("Harness-Tools-" + args.system + ".zip")
    entries = {}
    packages = ["dsh-secretary", "dsh-meegle-scm", "claude-codex-workflow"]
    if not windows:
        packages.append("dsh-bot-skill-catalog/desktop")
    for name in packages:
        base = ROOT / name
        files = [f for f in (ROOT / "scripts/tool-files.txt").read_text(encoding="utf-8").splitlines()
                 if f.startswith(name + "/")]
        for f in files:
            if ".." in Path(f).parts or not (ROOT / f).is_file():
                raise ValueError("Missing or invalid tool path " + f)
            if Path(f).suffix not in {".py", ".md", ".swift", ".json", ".sh", ".example", ".txt"}:
                raise ValueError("Unexpected tools file " + f)
            if (ROOT / f).is_symlink():
                raise ValueError("Linked file " + f)
            entries[f] = (ROOT / f).read_bytes()
        if name.startswith("dsh-"):
            entries[name + "/rust_core.py"] = (ROOT / "rust/rust_core.py").read_bytes()
        else:
            base /= "workflow"
        entries[str(base.relative_to(ROOT).as_posix()) + "/dsh-tools" + (".exe" if windows else "")] = binary
    entries["scripts/check_secretary.py"] = (ROOT / "scripts/check_secretary.py").read_bytes()
    with zipfile.ZipFile(target, "w") as archive:
        for name, data in sorted(entries.items()):
            item = zipfile.ZipInfo("Harness-Tools/" + name)
            item.create_system = 3
            item.external_attr = (stat.S_IFREG | (0o755 if name.endswith((".sh", "/dsh-tools", ".exe")) else 0o644)) << 16
            archive.writestr(item, data, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(target) as archive:
        if archive.testzip():
            raise ValueError("Tools ZIP failed verification")
    print(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--bots", type=Path)
    parser.add_argument("--im", type=Path)
    parser.add_argument("--codingns", type=Path)
    parser.add_argument("--verified", type=Path)
    parser.add_argument("--system")
    parser.add_argument("--executable", type=Path)
    args = parser.parse_args()
    if args.executable:
        build_extras(args)
    else:
        build_desktop(args)
