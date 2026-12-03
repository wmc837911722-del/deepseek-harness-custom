"""Build the local IM extension using the original 5.11.0 registry package."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


UPSTREAM_SHA256 = "5701bf76ab971591d2b234fc168ea52edc5440bb2af28489e7d5c77c59a4c251"
RELEASED_BASE_SHA256 = "cf9c8e57b957e5b9fa64e693bd7d5bcde20e2650e61000be2fbc03ab3cd20800"
SOURCE = Path(__file__).resolve().parent
PATCH = "upstream-5.11.0-to-local.7.patch"
APPROVAL_PATCH = "ticket-approval.patch"
LOCKFILE = "upstream-build-lock.json"
OVERLAYS = {
    "delivery.mjs": "plugin-src/host/weixin-ticket-replies/delivery.mjs",
    "reply-text.mjs": "src/channels/weixin/reply-text.mjs",
    "ticket-approvals.mjs": "src/channels/weixin/ticket-approvals.mjs",
}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build(upstream, output, node_modules=None):
    digest = sha256(upstream)
    if digest not in (UPSTREAM_SHA256, RELEASED_BASE_SHA256):
        raise ValueError("Expected the pinned upstream archive or the verified .7 archive from this repository's v1.0.0 release")

    with tempfile.TemporaryDirectory(prefix="dsh-im-build-") as tmp:
        work = Path(tmp)
        with tarfile.open(upstream) as archive:
            archive.extractall(work, filter="data")
        package = work / "package"
        patches = (PATCH, APPROVAL_PATCH) if digest == UPSTREAM_SHA256 else (APPROVAL_PATCH,)
        for patch in patches:
            subprocess.run(["patch", "--batch", "-F", "0", "-p1", "-i", str(SOURCE / patch)], cwd=package, check=True)
        for filename, target in OVERLAYS.items():
            shutil.copyfile(SOURCE / filename, package / target)

        if node_modules is None:
            shutil.copyfile(SOURCE / LOCKFILE, package / "package-lock.json")
            subprocess.run(
                ["npm", "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
                cwd=package,
                check=True,
            )
        else:
            if not node_modules.is_dir():
                raise ValueError("--node-modules must be a dependency directory")
            (package / "node_modules").symlink_to(node_modules.resolve(), target_is_directory=True)

        env = {**os.environ, "NODE_ENV": "development", "DSH_IM_CLIENT_ID": "@xmanrui/dsh-im"}
        subprocess.run(["npm", "run", "build", "--ignore-scripts"], cwd=package, env=env, check=True)
        packed = subprocess.run(
            ["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(work)],
            cwd=package,
            check=True,
            capture_output=True,
            text=True,
        )
        archive = work / json.loads(packed.stdout)[0]["filename"]
        digest = sha256(archive)
        destination = output.resolve() / digest[:16] / archive.name
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists():
            if sha256(destination) != digest:
                raise FileExistsError(destination)
        else:
            shutil.copyfile(archive, destination)
        return digest, destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--node-modules", type=Path, help="Reuse locally prepared dependencies for an offline build")
    print(*build(**vars(parser.parse_args())), sep="  ")
