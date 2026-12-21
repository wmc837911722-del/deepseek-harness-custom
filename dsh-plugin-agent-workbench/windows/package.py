"""Package the universal npm tarball and Windows launcher in a portable zip."""
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import sys
import tarfile
from zipfile import ZipFile, ZIP_DEFLATED

src = Path(__file__).resolve().parent
pkg = json.loads((src.parent / "package.json").read_text(encoding="utf-8"))
out = Path(sys.argv[1]).resolve()
version = pkg["version"]
tgz = out / (pkg["name"] + "-" + version + ".tgz")
files = {}
with tarfile.open(tgz) as archive:
    for entry in archive:
        if entry.isdir():
            continue
        path = PurePosixPath(entry.name).relative_to("package")
        if not entry.isfile() or ".." in path.parts or str(path) in files:
            raise ValueError(entry.name)
        files[str(path)] = sha256(archive.extractfile(entry).read()).hexdigest()
for required in ("dsh_core.wasm", "rust-core.mjs", "engines/protocol.mjs",
                 "dist/dsh-bridge-x64.exe", "dist/dsh-bridge-arm64.exe",
                 "windows/selfcheck.mjs", "dist/client.js", "dist/windows-licenses.txt"):
    if required not in files:
        raise ValueError("Missing " + required)
manifest = dict(version=version, hosts=["0.3.0-rc.4"],
                sha256=sha256(tgz.read_bytes()).hexdigest(), files=files)
target = out / ("DeepSeek-Harness-Workbench-Windows-" + version + ".zip")
with ZipFile(target, "w", ZIP_DEFLATED) as z:
    z.write(tgz, tgz.name)
    z.writestr("manifest.json", json.dumps(manifest, indent=2))
    for name in ("setup.cmd", "setup.mjs", "home.mjs", "upgrade.mjs", "versions.json", "README.txt"):
        text = (src / "setup" / name).read_text(encoding="utf-8")
        z.writestr(name, text.replace("\n", "\r\n").encode("utf-8"))
with ZipFile(target) as z:
    if z.testzip() or sha256(z.read(tgz.name)).hexdigest() != manifest["sha256"]:
        raise ValueError("ZIP validation failed")
(out / "SHA256SUMS.txt").write_text("".join(
    sha256(p.read_bytes()).hexdigest() + "  " + p.name + "\n" for p in (target, tgz)
), encoding="ascii")
print(target, len(files), "verified files")
