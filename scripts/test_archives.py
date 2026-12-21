"""CI smoke tests from the actual zip files, without the user's profile or a desktop installation."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def run(folder):
    with tempfile.TemporaryDirectory() as work:
        base = Path(work)
        env = {**os.environ, "HOME": str(base), "DSH_HOME": str(base / ".dsh"), "DSH_TELEMETRY_MODE": "OFF"}
        for platform in ("Windows", "Mac"):
            name = "DeepSeek-Harness-" + platform
            with zipfile.ZipFile(folder / (name + ".zip")) as archive:
                if archive.testzip():
                    raise RuntimeError("Installer ZIP verification failed")
                if platform == "Mac" and not (archive.getinfo(name + "/Install.command").external_attr >> 16) & 0o111:
                    raise RuntimeError("Missing executable mode")
                archive.extractall(base)
            payload = base / name / "installer"
            manifest = json.loads((payload / "manifest.json").read_text())
            expected = 7 if platform == "Mac" else 6
            if len(manifest["packages"]) != expected:
                raise RuntimeError("Unexpected plugin count")
            for plugin, item in manifest["packages"].items():
                tgz = payload / item["archive"]
                if hashlib.sha256(tgz.read_bytes()).hexdigest() != item["sha256"]:
                    raise RuntimeError("Archive mismatch")
                dest = base / name / "staged" / plugin
                with tarfile.open(tgz) as tar:
                    tar.extractall(dest, filter="data")
                for path, digest in item["files"].items():
                    if hashlib.sha256((dest / "package" / path).read_bytes()).hexdigest() != digest:
                        raise RuntimeError("Unpacked content mismatch")
            subprocess.run(["node", ROOT / "dsh-codingns/test/verify.mjs",
                            base / name / "staged/@jingyi0605/codingns4dsh/package"],
                           env=env, check=True, timeout=90)
            print(platform, expected, "archives checked")
        env["DSH_BOTS_PACKAGE"] = str(base / name / "staged/@kadaliao/dsh-bots/package")
        env["DSH_IM_PACKAGE"] = str(base / name / "staged/@xmanrui/dsh-im/package")
        tests = ROOT / "dsh-bot-skill-catalog/test"
        for label in ("rust-bridge", "role-skills", "development-team", "ticket-queue", "team-create"):
            subprocess.run(["node", tests / f"verify-{label}.mjs", env["DSH_BOTS_PACKAGE"]],
                           env=env, check=True, timeout=90)
        subprocess.run(["node", "--test", *sorted((ROOT / "dsh-weixin-ticket-replies/test").glob("*.test.mjs"))],
                       cwd=ROOT, env=env, check=True, timeout=180)


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve())
