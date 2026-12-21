"""Build on the installed WeChat ticket-reply release with its pinned host build dependencies."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

from build_from_upstream import stage_engine


TICKETS_1_SHA256 = "efbe7b215f87721e7b60c87113a9d94c54a9b13460d258116e085d0aa101ed4e"
TICKETS_2_SHA256 = "3e6dc9d8015720ae1453ec94a7d55d6c3e3a40b1496beb718fd5a825626ea15b"
TICKETS_3_SHA256 = "dfd4a686ed8b91c3b6a608069422fe45a3a164f52b4a2397489758b4b5dacd44"
TICKETS_4_SHA256 = "06b48bedb556cdc0115bc3a6f36ea7b28712f6b2a68894232c8a3f0a1246aa68"
TICKETS_5_SHA256 = "325c9f253492f26f0a61f50cd00e2311c8a5597e45af7c16d24efed3e1b2a97b"
TICKETS_6_SHA256 = "ef871a33f036037da54500e01f95956a4371c54b51a413be08d8e9972c903b28"


def build(baseline, dependencies, output):
    base_digest = hashlib.sha256(baseline.read_bytes()).hexdigest()
    if base_digest not in (TICKETS_1_SHA256, TICKETS_2_SHA256, TICKETS_3_SHA256, TICKETS_4_SHA256, TICKETS_5_SHA256, TICKETS_6_SHA256):
        raise ValueError("Expected a pinned 5.11.0+local.weixintickets baseline (.1 through .6)")
    source = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as t:
        work = Path(t)
        pkg = work / "package"
        with tarfile.open(baseline) as archive:
            archive.extractall(work, filter="data")
        (pkg / "node_modules").symlink_to(dependencies.resolve(), target_is_directory=True)
        build_host = ["node", "plugin-src/host/build.mjs"]
        if base_digest == TICKETS_1_SHA256:
            patch = source / "inbound-multimodal.patch"
            version = "5.11.0+local.weixintickets.2"
        else:
            # The release tarball omits its dev lock. Confirm the supplied
            # offline toolchain reproduces its installed runtime byte for byte.
            host_bundle = pkg / "lib/index.js"
            original_digest = hashlib.sha256(host_bundle.read_bytes()).digest()
            subprocess.run(build_host, cwd=pkg, check=True)
            if hashlib.sha256(host_bundle.read_bytes()).digest() != original_digest:
                raise ValueError("Build dependencies do not reproduce the pinned baseline host bundle")
            if base_digest == TICKETS_2_SHA256:
                patch = source / "weixin-atlas-home.patch"
                version = "5.11.0+local.weixintickets.3"
            elif base_digest == TICKETS_3_SHA256:
                patch = source / "weixin-finish-delivery.patch"
                version = "5.11.0+local.weixintickets.4"
            elif base_digest == TICKETS_4_SHA256:
                patch = source / "weixin-dispatch-answer.patch"
                version = "5.11.0+local.weixintickets.5"
                stage_engine(pkg)
                ticket_source = pkg / "plugin-src/host/weixin-ticket-replies"
                for filename in ("capture.mjs", "delivery.mjs", "install.mjs", "ledger.mjs", "summary.mjs"):
                    shutil.copyfile(source / filename, ticket_source / filename)
                shutil.copyfile(source / "reply-text.mjs", pkg / "src/channels/weixin/reply-text.mjs")
                (ticket_source / "reply-text.mjs").write_text(
                    "export { weixinAnswerText } from '../../../src/channels/weixin/reply-text.mjs';\n"
                )
            elif base_digest == TICKETS_5_SHA256:
                patch = source / "weixin-confirmed-dispatch-answer.patch"
                version = "5.11.0+local.weixintickets.6"
            else:
                patch = None
                version = "5.11.0+local.weixintickets.7"
                stage_engine(pkg)
                shutil.copyfile(source / "atlas-home.mjs", pkg / "src/channels/weixin/atlas-home.mjs")
        if patch is not None:
            subprocess.run(["patch", "--batch", "-F", "0", "-p1", "-i", str(patch)], cwd=pkg, check=True)
        manifest = pkg / "package.json"
        data = json.loads(manifest.read_text())
        data["version"] = version
        manifest.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        subprocess.run(build_host, cwd=pkg, check=True)
        run = subprocess.run(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", t],
                             cwd=pkg, check=True, capture_output=True, text=True)
        tar = work / json.loads(run.stdout)[0]["filename"]
        digest = hashlib.sha256(tar.read_bytes()).hexdigest()
        target = output.resolve() / digest[:16] / tar.name
        target.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() != digest:
            raise FileExistsError(target)
        if not target.exists():
            shutil.copyfile(tar, target)
            target.chmod(0o600)
        print(digest, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for parameter in ("baseline", "dependencies", "output"):
        parser.add_argument(parameter, type=Path)
    build(**vars(parser.parse_args()))
