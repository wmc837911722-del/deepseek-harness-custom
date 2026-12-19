"""Build the local Bots bundle from the unmodified upstream npm tarball."""

import argparse
import hashlib
import json
import re
import shutil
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


def build(upstream, output):
    if hashlib.sha256(upstream.read_bytes()).hexdigest() != UPSTREAM_SHA256:
        raise ValueError("Expected the original @kadaliao/dsh-bots 0.21.0 npm tarball")
    source = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as temp:
        workdir = Path(temp)
        package = workdir / "package"
        with tarfile.open(upstream) as original:
            original.extractall(workdir, filter="data")
        for patch in (
            "bots.patch", "dispatch-speed.patch", "dispatch-media.patch",
            "coordination-engine.patch", "coordination-prompt.patch", "coordination-report.patch", "coordination-wait.patch",
            "coordination-sleep.patch", "role-skill-defaults.patch",
            "first-dispatch.patch", "weixin-finish.patch", "model-inheritance.patch", "office-ticket-skills.patch",
            "department-lead-model.patch", "weixin-summary.patch", "weixin-dispatch-receipt.patch",
            "new-bot-model-defaults.patch", "weixin-office-role-policy.patch",
            "desktop-prompt.patch", "desktop-host.patch", "chat-activity-disclosure.patch",
            "chat-scroll-follow.patch", "chat-activity-participants.patch",
            "chat-worker-reply.patch",
            "chat-work-status.patch", "chat-reply-results.patch",
            "work-preview.patch", "event-routines.patch", "bot-collaboration.patch", "live-work-preview.patch",
            "rail-destinations.patch", "destination-controls.patch", "apps-destination.patch",
            "shared-mac-work.patch", "needs-filter-layout.patch", "release-source.patch",
            "auto-approval-default.patch", "desktop-screenshot.patch", "bot-permissions.patch", "ai-duty-handoff.patch",
            "schedule-layout.patch", "development-team.patch",
        ):
            subprocess.run(
                ["patch", "--batch", "--no-backup-if-mismatch", "-p1", "-i", str(source / patch)],
                cwd=package, check=True,
            )
        compile_development_team(source, package)
        shutil.copyfile(source / WRAPPER, package / WRAPPER)
        shutil.copyfile(source / "role-skill-defaults.mjs", package / "lib/role-skill-defaults.mjs")
        for filename in ("desktop-operator.mjs", "desktop-client.mjs", "bot-permissions.mjs"):
            shutil.copyfile(source / filename, package / "lib" / filename)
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
        original_version = f"const BOTS_VERSION = '{upstream_version}';"
        if client_source.count(original_version) != 1:
            raise ValueError("Expected exactly one upstream version declaration in client.js")
        release_constants = f"const BOTS_VERSION = '{build_version}';\n    const BOTS_REPOSITORY = {json.dumps(REPOSITORY)};"
        client.write_text(client_source.replace(original_version, release_constants))
        data["exports"]["./role-skill-catalog"] = "./" + WRAPPER
        data["files"].append(WRAPPER)
        manifest.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        overlay = package / "cordis.patch.yml"
        overlay.write_text(overlay.read_text().rstrip("\n") + "\n" + BUNDLE_PATCH)
        packed = subprocess.run(
            ["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(workdir)],
            cwd=package, check=True, capture_output=True, text=True,
        )
        tarball = workdir / json.loads(packed.stdout)[0]["filename"]
        # Verify npm's inclusion rules preserved every unrelated upstream asset.
        with tarfile.open(tarball) as final, tarfile.open(upstream) as original:
            files = {m.name for m in original if m.isfile()}
            additions = {"package/" + WRAPPER, "package/lib/role-skill-defaults.mjs", "package/lib/skill-preload.mjs",
                         "package/lib/desktop-operator.mjs", "package/lib/desktop-client.mjs", "package/lib/event-schedules.mjs",
                         "package/lib/bot-permissions.mjs", "package/lib/development-team.mjs"}
            if {m.name for m in final if m.isfile()} != files | additions:
                raise ValueError("Packaged file list differs from the expected file list")
            changed = {"package/index.js", "package/client.js", "package/package.json", "package/cordis.patch.yml",
                       "package/lib/teams.mjs", "package/lib/team-migration.mjs", "package/lib/files.mjs", "package/lib/tickets.mjs",
                       "package/lib/prompt.mjs", "package/lib/store.mjs", "package/lib/activity.mjs"}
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
