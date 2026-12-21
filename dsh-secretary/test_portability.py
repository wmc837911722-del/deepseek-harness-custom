"""Offline operating-system boundaries using fixture paths and protocol replies."""
import base64
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

import media_preview
import rust_core
import video_source


class PlatformTest(unittest.TestCase):
    def test_unrelated_local_listener_cannot_be_selected(self):
        app = "/fixture/DeepSeek Harness"
        rows = (b"p20\ncDeepSeek\nn127.0.0.1:1111\np22\ncDeepSeek\n"
                b"n127.0.0.1:2222\nn*:3333\nn127.0.0.1:65538\n")
        results = [SimpleNamespace(stdout=rows), SimpleNamespace(returncode=0, stdout=b"/other/app"),
                   SimpleNamespace(returncode=0, stdout=app.encode())]
        with patch("rust_core.os.name", "posix"), patch("rust_core.subprocess.run", side_effect=results):
            self.assertEqual(rust_core.harness_ports(app), {"2222"})

    def test_windows_uses_verified_path_not_process_name(self):
        from pathlib import PureWindowsPath
        app = r"C:\Fixture\DeepSeek Harness.exe"
        listeners = [{"path": app, "port": 3000}, {"path": app, "port": 0},
                     {"path": r"C:\Other\DeepSeek Harness.exe", "port": 4000}]
        with (patch("rust_core.os.name", "nt"), patch("rust_core.Path", PureWindowsPath),
              patch.dict(os.environ, {"SystemRoot": r"C:\Windows"}),
              patch("rust_core.subprocess.run", return_value=SimpleNamespace(
                  stdout=json.dumps(listeners).encode())) as run):
            self.assertEqual(rust_core.harness_ports(app), {"3000"})
            args = run.call_args.args[0]
            self.assertIn("127.0.0.1", args[-1])
            self.assertNotIn(app, args[-1])

    def test_rejects_lock_aliases(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fixture"
            path.touch()
            second = path.with_name("lock")
            os.link(path, second)
            with self.assertRaises(OSError):
                rust_core.locked_file(second, wait=False)

    def test_preview_does_not_trust_mime_or_empty_description(self):
        for mime, description in [("image/jpeg", "text"), ("image/png", " ")]:
            reply = {"mimeType":mime,"description":description,
                     "data":base64.b64encode(b"\x89PNG\r\n\x1a\nfixture").decode()}
            with self.assertRaises(ValueError):
                media_preview.decoded_preview("image", SimpleNamespace(stdout=json.dumps(reply).encode(),returncode=0))

    def test_windows_does_not_fall_back_to_unpinned_video_lookup(self):
        row = {"createTime": 100, "contentData": {"type":"video", "byteLength": 16, "md5":"a"*32}}
        with patch("video_source.os.name", "nt"), patch("video_source._configured_root") as settings:
            with self.assertRaisesRegex(video_source.VideoSourceError, "video_source_platform_unsupported"):
                video_source.read_video_source(row, "video", 100, account_id="fixture")
            settings.assert_not_called()
