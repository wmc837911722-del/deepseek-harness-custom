"""Build the local Bots bundle from the unmodified upstream npm tarball."""

import argparse
import hashlib
import json
import re
import shutil
import sys
import subprocess
import tarfile
import tempfile
from pathlib import Path

from development_team import compile_development_team


UPSTREAM_SHA256 = "d09cf06775d63ecaf7ca2f561974928b0a1d646da5073c9bf7538a25be10ab06"
REPOSITORY = "https://github.com/wmc837911722-del/deepseek-harness-custom"
WRAPPER = "role-skill-catalog.mjs"
BUNDLE_PATCH = """- insert:
    - id: bots-role-skill-catalog
      name: '@kadaliao/dsh-bots/role-skill-catalog'
"""


# One independent delta per upstream file. Each applies to a pristine 0.21.0
# source, never to the output of another delta.
BASE_FILES = (
    "lib/channels/github.mjs",
    "lib/projects.mjs",
    "lib/memory.mjs",
    "lib/usage.mjs",
    "lib/prices.mjs",
    "lib/topics.mjs",
    "lib/discussions.mjs",
    "lib/threads.mjs",
    "lib/needs.mjs",
    "lib/watchdog.mjs",
    "index.js", "client.js", "lib/teams.mjs", "lib/team-migration.mjs", "lib/settings.mjs", "lib/files.mjs", "lib/tickets.mjs",
    "lib/prompt.mjs", "lib/store.mjs", "lib/activity.mjs", "lib/cards.mjs",
)
MODULES = (
    "rust-core.mjs", "dsh_core.wasm", "mcp-host.mjs",
    "team-policy.mjs", "team-planning.mjs", "model-policy.mjs", "model-routes.mjs", "skill-locator.mjs", "delivery-bridge.mjs", "mobile-media.mjs",
    "skill-preload.mjs", "event-schedules.mjs", "role-skill-defaults.mjs",
    "desktop-operator.mjs", "desktop-client.mjs", "bot-permissions.mjs", "engineering-investigation.mjs", "ticket-queue.mjs",
)


def apply_patch(package, patch):
    subprocess.run(
        ["patch", "--batch", "--forward", "--no-backup-if-mismatch", "-F", "0", "-p1", "-i", str(patch)],
        cwd=package, check=True,
    )


def build(upstream, output):
    if hashlib.sha256(upstream.read_bytes()).hexdigest() != UPSTREAM_SHA256:
        raise ValueError("Expected the original @kadaliao/dsh-bots 0.21.0 npm tarball")
    source = Path(__file__).resolve().parent
    subprocess.run([sys.executable, "-B", source.parent / "scripts/build_rust.py", "bots"], check=True)
    with tempfile.TemporaryDirectory() as temp:
        workdir = Path(temp)
        package = workdir / "package"
        with tarfile.open(upstream) as original:
            original.extractall(workdir, filter="data")
        for name in BASE_FILES:
            apply_patch(package, source / "overlays" / (Path(name).name + ".patch"))
        shutil.copyfile(source / WRAPPER, package / WRAPPER)
        for filename in MODULES:
            shutil.copyfile(source / filename, package / "lib" / filename)
        compile_development_team(source, package)
        manifest = package / "package.json"
        data = json.loads(manifest.read_text())
        upstream_version = data["version"]
        build_version = (source / "VERSION").read_text().strip()
        if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", build_version):
            raise ValueError("VERSION must be a stable semantic version")
        data["version"] = build_version
        data["repository"] = {"type": "git", "url": f"git+{REPOSITORY}.git", "directory": "dsh-bot-skill-catalog"}
        data["homepage"] = REPOSITORY
        data["bugs"] = {"url": f"{REPOSITORY}/issues"}
        # The desktop client is prebundled and compares its own version with the host manifest.
        client = package / "client.js"
        client_source = client.read_text()
        routes = subprocess.run(
            ["node", "--input-type=module", "-e",
             "import { browserRoutes } from './model-routes.mjs'; process.stdout.write(browserRoutes());"],
            cwd=source, capture_output=True, check=True, text=True,
        ).stdout
        if client_source.count("__MODEL_ROUTES__") != 1:
            raise ValueError("Expected one model routing block")
        client_source = client_source.replace("__MODEL_ROUTES__", routes)
        if client_source.count("__DSH_BOTS_THEME__") != 1:
            raise ValueError("Expected one Bots theme block")
        client_source = client_source.replace("__DSH_BOTS_THEME__", (source / "bots-theme.css").read_text())
        original_version = f"const BOTS_VERSION = '{upstream_version}';"
        if client_source.count(original_version) != 1:
            raise ValueError("Expected exactly one upstream version declaration in client.js")
        release_constants = f"const BOTS_VERSION = '{build_version}';\n    const BOTS_REPOSITORY = {json.dumps(REPOSITORY)};"
        client.write_text(client_source.replace(original_version, release_constants))
        data["exports"]["./role-skill-catalog"] = "./" + WRAPPER
        data["files"].extend([WRAPPER, "lib/dsh_core.wasm"])
        manifest.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        overlay = package / "cordis.patch.yml"
        overlay.write_text(overlay.read_text().rstrip("\n") + "\n" + BUNDLE_PATCH)
        # Ensure reproducible permissions even when the caller uses a private umask.
        for path in [package / WRAPPER, package / "lib/development-team.mjs", *(package / "lib" / f for f in MODULES)]:
            path.chmod(0o644)
        packed = subprocess.run(
            ["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(workdir)],
            cwd=package, check=True, capture_output=True, text=True,
        )
        tarball = workdir / json.loads(packed.stdout)[0]["filename"]
        # Verify npm's inclusion rules preserved every unrelated upstream asset.
        with tarfile.open(tarball) as final, tarfile.open(upstream) as original:
            files = {m.name for m in original if m.isfile()}
            additions = {"package/lib/development-team.mjs", "package/" + WRAPPER, *("package/lib/" + name for name in MODULES)}
            if {m.name for m in final if m.isfile()} != files | additions:
                raise ValueError("Packaged file list differs from the expected file list")
            changed = {"package/package.json", "package/cordis.patch.yml", *("package/" + name for name in BASE_FILES)}
            for name in files - changed:
                if original.extractfile(name).read() != final.extractfile(name).read():
                    raise ValueError(f"Unexpected change in {name}")
        digest = hashlib.sha256(tarball.read_bytes()).hexdigest()
        destination = output.resolve() / digest[:16] / tarball.name
        destination.parent.mkdir(exist_ok=True, parents=True)
        if destination.exists() and hashlib.sha256(destination.read_bytes()).hexdigest() != digest:
            raise FileExistsError(destination)
        if not destination.exists():
            shutil.copyfile(tarball, destination)
        return digest, destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("output", type=Path)
    print(*build(**vars(parser.parse_args())), sep="  ")
