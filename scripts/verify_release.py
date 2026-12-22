"""Offline candidate build and host-compatibility checks for Harness Desktop."""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from build_rust import cargo_executable


ROOT = Path(__file__).resolve().parents[1]
BOTS = "@kadaliao/dsh-bots"
IM = "@xmanrui/dsh-im"
CODEX = "dsh-plugin-codex-cli"
GIT = "dsh-plugin-git-env"
RAIL = "dsh-plugin-macos-sidebar-rail"
WORKBENCH = "dsh-plugin-agent-workbench"
CODINGNS = "@jingyi0605/codingns4dsh"
LOCAL = (CODEX, GIT, RAIL, WORKBENCH)
PLUGINS = (CODEX, IM, BOTS, RAIL, GIT, WORKBENCH, CODINGNS)
APP = Path("/Applications/DeepSeek Harness.app/Contents")
CLI = APP / "Resources/runtime/cli/bin/dsh"
ELECTRON = APP / "MacOS/DeepSeek Harness"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def command(*args, cwd=ROOT, **kw):
    return subprocess.check_output(args, cwd=cwd, text=True, timeout=240, **kw).strip()


def pack_local(name, output):
    # npm preserves source modes. Git does not distinguish 0600 and 0644.
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / name
        shutil.copytree(ROOT / name, folder, ignore=shutil.ignore_patterns("node_modules", "*.tgz", ".DS_Store"))
        for file in folder.rglob("*"):
            if file.is_file():
                file.chmod(0o644)
        result = command("npm", "pack", "--ignore-scripts", "--json", "--pack-destination", output, cwd=folder)
        return output / json.loads(result)[0]["filename"]


def build(args, output):
    command(sys.executable, "-B", "scripts/build_rust.py", "codex", "workbench", "git-env", "tools")
    command("node", "build.mjs", cwd=ROOT / WORKBENCH)
    command("node", "windows/build.mjs", cwd=ROOT / WORKBENCH)
    packages = {}
    for name, script, upstream in (
        (BOTS, "dsh-bot-skill-catalog/build.py", args.bots),
        (IM, "dsh-weixin-ticket-replies/build_from_upstream.py", args.im),
        (CODINGNS, "dsh-codingns/build.py", args.codingns),
    ):
        result = command(sys.executable, "-B", script, upstream.resolve(), output)
        want, path = result.splitlines()[-1].split(maxsplit=1)
        if digest(Path(path)) != want:
            raise ValueError(f"Build digest mismatch for {name}")
        packages[name] = Path(path)
    for name in LOCAL:
        packages[name] = pack_local(name, output)
    return packages


def install(packages, work):
    # Install only into a newly created disposable profile, with no actual user data.
    profile = work / "profiles/desktop"
    profile.mkdir(parents=True)
    (profile / "package.json").write_text(json.dumps({
        "name": "dsh-profile-desktop", "private": True, "dependencies": {},
        "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", *PLUGINS]}},
    }))
    (profile / "pnpm-workspace.yaml").write_text("packages: ['.']\nnodeLinker: hoisted\nautoInstallPeers: false\n")
    for name in ("cordis.yml", "cordis.patch.yml"):
        (profile / name).write_text("[]\n")
    try:
        command(CLI, "plugin", "--profile", "desktop", "add", "--offline", "--ignore-scripts",
            *packages.values(), env={**os.environ, "DSH_HOME": str(work), "DSH_TELEMETRY_MODE": "OFF"})
    except subprocess.CalledProcessError as exc:
        print(exc.output[-2000:], file=sys.stderr)
        for log in (profile / ".plugin-manager/logs").glob("*/pnpm.log"):
            print(log.read_text()[-1600:], file=sys.stderr)
        raise
    modules = profile / "node_modules"
    manifest = {}
    for name, archive in packages.items():
        folder = modules / name
        meta = json.loads((folder / "package.json").read_text())
        if meta["name"] != name:
            raise ValueError(f"Unexpected installed package for {name}")
        with tarfile.open(archive) as tar:
            files = [m for m in tar if m.isfile()]
            for item in files:
                installed = folder / Path(item.name).relative_to("package")
                if installed.read_bytes() != tar.extractfile(item).read():
                    raise ValueError(f"Installed content differs for {name}/{item.name}")
        if name != RAIL:
            engine = folder / ("lib" if name in (BOTS, IM, CODINGNS) else "") / "dsh_core.wasm"
            command("node", "-e",
                    "const m=new WebAssembly.Module(require('node:fs').readFileSync(process.argv[1]));"
                    "if(WebAssembly.Module.imports(m).length) throw Error('Unexpected engine imports');"
                    "const api=new WebAssembly.Instance(m).exports;"
                    "for(const k of ['reserve_input','execute','result_size','memory'])if(!api[k])throw Error(k)",
                    engine)
        manifest[name] = {"version": meta["version"], "sha256": digest(archive), "files": len(files),
                          "archive": archive.name}
    return modules, manifest


def verify(modules, work, logs):
    bots, im = modules / BOTS, modules / IM
    home = work / "test-home"
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
    env.update(HOME=str(home), DSH_HOME=str(home / ".dsh"), DSH_TELEMETRY_MODE="OFF",
               DSH_IM_PACKAGE=str(im), DSH_BOTS_PACKAGE=str(bots), DSH_CLI=str(CLI))
    failed = []
    def run(label, *args, cwd=ROOT, **overrides):
        with (logs / (label + ".log")).open("w") as log:
            result = subprocess.run(args, cwd=cwd, env={**env, **overrides}, timeout=120,
                                    stdout=log, stderr=subprocess.STDOUT)
        print(label, result.returncode, flush=True)
        if result.returncode:
            failed.append(label)

    # Test package contents, not adjacent source copies or previous desktop installs.
    shutil.copytree(ROOT / CODEX / "test", modules / CODEX / "test")
    run("codex", "node", "--test", *sorted((modules / CODEX / "test").glob("*.test.mjs")))
    run("codingns", "node", ROOT / "dsh-codingns/test/verify.mjs", modules / CODINGNS)
    run("codingns-lazy", "node", ROOT / "dsh-codingns/test/verify-lazy.mjs", modules / CODINGNS)
    run("im-lazy", "node", ROOT / "dsh-weixin-ticket-replies/test/verify-lazy-host.mjs", im)
    run("im", "node", "--test", *sorted((ROOT / "dsh-weixin-ticket-replies/test").glob("*.test.mjs")))
    shutil.copytree(ROOT / GIT / "test", modules / GIT / "test")
    run("git-policy", "node", "--test", modules / GIT / "test/policy.test.mjs")
    run("meegle", sys.executable, "-B", ROOT / "dsh-meegle-scm/test_meegle.py")
    run("git-provider", ELECTRON, modules / GIT / "test/verify-provider.mjs", ELECTRON_RUN_AS_NODE="1")
    run("git-terminal", "node", modules / GIT / "test/verify-native.mjs", modules / GIT)
    run("workbench", "node", "--test", *sorted((ROOT / WORKBENCH / "test").glob("*.mjs")), cwd=ROOT / WORKBENCH)
    for package in (WORKBENCH, RAIL):
        shutil.copytree(ROOT / package / "test", modules / package / "test")
    run("rail", "node", "--test", *sorted((modules / RAIL / "test").glob("*.test.mjs")))
    run("workbench-package", "node", "--test",
        *(modules / WORKBENCH / "test" / name for name in ("host.mjs", "engines.test.mjs", "project.mjs", "terminal.mjs")),
        cwd=modules / WORKBENCH)
    for scenario in ("agent-loop", "codex-gate"):
        run(scenario, "bash", ROOT / "claude-codex-workflow/tests" / ("test-" + scenario + ".sh"))
    run("provision", sys.executable, "-B", "-m", "unittest", "discover", "-s", ROOT / "dsh-bot-skill-catalog/desktop")
    run("secretary", sys.executable, "-B", "-m", "unittest", "discover", "-s", ROOT / "dsh-secretary")
    run("sidebar", "node", ROOT / "scripts/verify_sidebar.cjs", modules / RAIL, bots)
    for test in sorted((ROOT / "dsh-bot-skill-catalog/test").glob("verify-*.*js")):
        # The real desktop operator test captures native windows. This suite uses fixtures only.
        if test.name == "verify-desktop-native.mjs":
            continue
        inputs = [bots]
        if test.suffix == ".cjs" and test.stem not in ("verify-release-source", "verify-shared-mac-work"):
            inputs = [bots / "client.js"]
        if test.stem == "verify-event-schedules":
            inputs = [bots / "lib/event-schedules.mjs"]
        if test.stem in ("verify-weixin-finish", "verify-dispatch-media"):
            inputs.append(im)
        if test.stem == "verify-ui-maintenance":
            inputs.append(modules / RAIL)
        run(test.stem, "node", test, *inputs)
    if failed:
        raise RuntimeError("Failed checks: " + ", ".join(failed))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bots", type=Path, help="upstream Bots 0.21.0 tarball")
    parser.add_argument("im", type=Path, help="upstream IM 5.11.0 or pinned .7 tarball")
    parser.add_argument("--codingns", type=Path, required=True, help="upstream Codingns4DSH 0.3.0-rc.3 tarball")
    parser.add_argument("output", type=Path, help="new directory for the verified candidate")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    logs = output / "checks"
    logs.mkdir()
    os.environ.update(CARGO_NET_OFFLINE="true", npm_config_offline="true", npm_config_audit="false", npm_config_fund="false")
    with tempfile.TemporaryDirectory(prefix="dsh-verify-") as tmp:
        work = Path(tmp)
        packages = build(args, work)
        modules, manifest = install(packages, work)
        verify(modules, work, logs)
        for archive in packages.values():
            shutil.copyfile(archive, output / archive.name)
    report = {
        "revision": command("git", "rev-parse", "HEAD"),
        "dirty": bool(command("git", "--no-optional-locks", "status", "--porcelain", "--untracked-files=all")),
        "runtime": json.loads((APP / "Resources/runtime/primary-runtime/runtime.json").read_text())["desktopVersion"],
        "node": command("node", "--version"), "npm": command("npm", "--version"),
        "python": sys.version.split()[0],
        "cargo": command(cargo_executable(), "--version"), "go": command("go", "version"),
        "rust_lock": digest(ROOT / "Cargo.lock"),
        "native_engine": digest(ROOT / "dsh-secretary/dsh-tools"),
        "inputs": {"bots": digest(args.bots), "im": digest(args.im), "codingns": digest(args.codingns)},
        "packages": manifest, "checks": sorted(f.stem for f in logs.glob("*.log")),
    }
    (output / "manifest.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
