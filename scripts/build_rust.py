"""Build and stage a separate, self-contained Rust engine per host plugin."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PACKAGES = {
    "installer": ["installer"],
    "codingns": ["dsh-codingns"],
    "bots": ["dsh-bot-skill-catalog"],
    "codex": ["dsh-plugin-codex-cli"],
    "im": ["dsh-weixin-ticket-replies"],
    "workbench": ["dsh-plugin-agent-workbench"],
    "git-env": ["dsh-plugin-git-env"],
}


def stage(source, dest, mode=0o644):
    content = source.read_bytes()
    if dest.is_file() and dest.read_bytes() == content and dest.stat().st_mode & 0o777 == mode:
        return
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as temp:
        temp.write(content)
    path = Path(temp.name)
    try:
        path.chmod(mode)
        path.replace(dest)
    finally:
        path.unlink(missing_ok=True)


def cargo_executable():
    return shutil.which("cargo") or str(Path.home() / ".cargo" / "bin" / ("cargo.exe" if os.name == "nt" else "cargo"))


def build(domain):
    cargo = cargo_executable()
    # Never include local checkout names or the builder's home in distributed artifacts.
    for source, label in [(ROOT, "/workspace"), (Path.home(), "/home/build")]:
        flag = f"--remap-path-prefix={source}={label}"
        flags = os.environ.get("CARGO_ENCODED_RUSTFLAGS")
        if flags is None:
            flags = chr(31).join(os.environ.get("RUSTFLAGS", "").split())
        if flag not in flags.split(chr(31)):
            os.environ["CARGO_ENCODED_RUSTFLAGS"] = chr(31).join(filter(None, (flags, flag)))
    target = ROOT / "target" / domain
    args = [cargo, "build", "--release", "--locked", "--no-default-features", "--features", domain,
            "--target-dir", str(target)]
    if domain == "tools":
        subprocess.run(args + ["--bin", "dsh-tools"], cwd=ROOT, check=True)
        exe = "dsh-tools.exe" if os.name == "nt" else "dsh-tools"
        stage(target / "release" / exe, ROOT / "claude-codex-workflow/workflow" / exe, 0o755)
        for package in ("dsh-secretary", "dsh-meegle-scm", "dsh-bot-skill-catalog/desktop"):
            stage(ROOT / "rust/rust_core.py", ROOT / package / "rust_core.py")
            stage(target / "release" / exe, ROOT / package / exe, 0o755)
        return
    subprocess.run(args + ["--lib", "--target", "wasm32-unknown-unknown"], cwd=ROOT, check=True)
    wasm = target / "wasm32-unknown-unknown/release/dsh_core.wasm"
    for package in PACKAGES[domain]:
        stage(wasm, ROOT / package / wasm.name)
        stage(ROOT / "rust/rust-core.mjs", ROOT / package / "rust-core.mjs")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("domains", nargs="*")
    selected = parser.parse_args().domains or [*PACKAGES, "tools"]
    for name in selected:
        if name not in (*PACKAGES, "tools"):
            parser.error(f"Unknown module: {name}")
        build(name)
