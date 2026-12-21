"""Run the deployed-file checker against two synthetic file trees."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check_secretary.py"
ENGINE = "dsh-tools.exe" if os.name == "nt" else "dsh-tools"
SOURCES = ("secretary.py", "wechat.py", "media_preview.py", "video_preview.py",
           "video_source.py", "image-preview.swift", "video-preview.swift")
RUNTIME = ("rust_core.py", ENGINE)


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.script = self.root / "repo/scripts/check_secretary.py"
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.script)
        self.public = self.root / "repo/dsh-secretary"
        self.private = self.root / "private"
        self.manifest = self.root / "manifest.json"
        for folder in (self.public, self.private):
            folder.mkdir()
            for filename in (*SOURCES, *RUNTIME):
                (folder / filename).write_bytes(b"synthetic contents only")
            (folder / ENGINE).chmod(0o755)

    def invoke(self, option, *, ok=True):
        result = subprocess.run(
            [sys.executable, "-IB", str(self.script), str(self.private), option, str(self.manifest)],
            cwd=self.root, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result

    def test_records_both_runtime_files_and_permits_private_source_variants(self):
        (self.private / "wechat.py").write_bytes(b"private fixture")
        self.invoke("--record")
        data = json.loads(self.manifest.read_text())
        self.assertEqual(data["version"], 2)
        for label in ("public", "private"):
            self.assertEqual(set(data[label]), set((*SOURCES, *RUNTIME)))
            for name in RUNTIME:
                self.assertEqual(data[label][name], hashlib.sha256(b"synthetic contents only").hexdigest())
        self.assertIn("Private variants: wechat.py", self.invoke("--check").stdout)
        self.assertNotIn(str(self.root), self.manifest.read_text())

    def test_detects_replacement_or_removal_on_either_side(self):
        self.invoke("--record")
        for folder, label in ((self.private, "private"), (self.public, "public")):
            for name in RUNTIME:
                with self.subTest(label=label, name=name):
                    file = folder / name
                    data = file.read_bytes()
                    file.write_bytes(b"unexpected")
                    self.assertIn(f"Changed {label} files: {name}", self.invoke("--check", ok=False).stderr)
                    file.unlink()
                    self.assertIn(name, self.invoke("--check", ok=False).stderr)
                    file.write_bytes(data)
                    if name == ENGINE:
                        file.chmod(0o755)
        self.invoke("--check")

    def test_legacy_inventory_records_missing_but_cannot_pass_verification(self):
        for name in RUNTIME:
            (self.private / name).unlink()
        result = self.invoke("--record")
        self.assertIn("legacy", result.stderr)
        data = json.loads(self.manifest.read_text())
        for name in RUNTIME:
            self.assertEqual(data["private"][name], "missing")
        self.assertIn("Missing private runtime files", self.invoke("--check", ok=False).stderr)

    def test_legacy_manifest_requires_explicit_new_baseline(self):
        old = {label: {name: "old" for name in SOURCES} for label in ("private", "public")}
        self.manifest.write_text(json.dumps(old))
        self.assertIn("--record", self.invoke("--check", ok=False).stderr)
        self.invoke("--record", ok=False)
        self.assertEqual(json.loads(self.manifest.read_text()), old)

    def test_public_build_is_required_and_sha_only_manifest_cannot_omit_a_dependency(self):
        (self.public / ENGINE).unlink()
        self.assertIn("scripts/build_rust.py tools", self.invoke("--record", ok=False).stderr)
        self.assertFalse(self.manifest.exists())
        shutil.copy2(self.private / ENGINE, self.public / ENGINE)
        self.invoke("--record")
        data = json.loads(self.manifest.read_text())
        del data["public"][ENGINE]
        self.manifest.write_text(json.dumps(data))
        self.assertIn("Invalid public file list", self.invoke("--check", ok=False).stderr)

    @unittest.skipIf(os.name == "nt", "POSIX executable and link semantics")
    def test_non_executable_engine_and_duplicate_link_are_rejected(self):
        self.invoke("--record")
        engine = self.private / ENGINE
        engine.chmod(0o644)
        self.assertIn("execute permission", self.invoke("--check", ok=False).stderr)
        engine.unlink()
        engine.symlink_to(self.public / ENGINE)
        self.assertIn("regular file", self.invoke("--check", ok=False).stderr)


if __name__ == "__main__":
    unittest.main()
