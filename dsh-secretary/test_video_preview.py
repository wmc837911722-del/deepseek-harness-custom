"""Real AVFoundation MP4/MOV fixtures with four solid colors and a 40 ms single-frame clip."""

import base64
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import zlib

import video_preview


# Synthetic 32×32 H.264 frames from AVAssetWriter: red, green, blue, yellow.
# The audio version adds 2 seconds of silent PCM; the test checks track presence, not speech.
COLORS = zlib.decompress(base64.b64decode(
    b"eNpjYGCQSSupLMgtMDFiYGBgzCzOzwWyDWH83JTEEgYwYDwEJMzYWHXdw7zuxPg42095f1TQ5qLzCkYGBmYGRmYwycTA+IyB"
    b"G8QEIyY/HuaJ9owNQJ2OqjsU5O9xPD72v6n2ZMd1PtVevg9XVRhcFBt/WARcOeO0O3fN+zmKtZWvQ3d9LZScV22p8mnSm9XR"
    b"PwwYGD0OMP6S2JoANESKjVUU3XqIxSArXFR3CDD/f9Ncucr+4IvgkCKOafNXzb66oYHj2ZVLFin962POnWmeluxnwcDzX/Pr"
    b"KbF1E0ReKMlqh1vtNQibxsCw5AMjO8eOAIK2uAE9wvr/I1PxxPoD7x3XBe2cVH7rs0qcACPr0u5dxhHrXppFHAldVOX1kDco"
    b"+freH2wnet4Lz93Ie/TTVOWW6VnJku4NHB5Z8g4E7XEG+obx/4cWU7b6xrs8Db+dVq2N+vzcaQHDxuneTzOd1+45tT1g44Z7"
    b"sjarAqN5pL7onr2gYWGrf9Ak6JcDg0y0A8sBFxOgMUz7cvPzy4DG5eSWZaSA4vG5ScNzEAbKRTAwsGxgAMYfIwMSQOFg8h0Y"
    b"8AImIPIqKUrMBrJjSrLBdjIi7ISZBrSXAb89WO1VgGIGBpXUlJJiIC2TmlNcgtABNZcRkmJzUzITQTpyU7D7PfQIWLVhRkpO"
    b"EcyessyUVGR7nfOLUhV8U4EmKYQBpfLBuSQ3My8NyBApy4V4EEm9SgpETialKDUNySs8pUU5ChA2o2ZxSVIOkL2wuKQ4BUnN"
    b"xMSyZEMcwQHyuAKDB5D2wKkCHUj8/w8k1YGmOjOmMHD/f8jAow6k14TzmDe6cQQwMrBovLPZ8PfHD5BirrTM1BywmVzJGUW5"
    b"EAOKS8ChDLOOBUjpAGmB4pSSArCbgADkWaBHkpHUMUJSAphWAcpVITkKaAZDPRCDAicDiFMh9iTnI1IQA9AORkEAQy8HRA=="
))

SINGLE = zlib.decompress(base64.b64decode(
    b"eNpjYGAQSSupLCgsUVBgAAIozVGemZIKpNtzUxJLgLQZG6uue5jXnRgfZ/sp748K2lx0XsHIwMDMwMgMJpkYGJ8xcIOYYMSU"
    b"xMM80Z6xAajTUXWHgvw9jsfH/jfVnuy4zqfay/fhqgqDi2LjD4uAK2ecdueueT9Hsbbydeiur4WS86otVT5NerM6+ocBA6PH"
    b"AcZfElsTgOYJ5+bnlwENy8kty0gBOfO5ScNzEGZgYIoAciUYgI5hZEACKBxMvgMDXsAERPNLihKzgeyYkmywnfwIO+GmSWDo"
    b"JMZeBShmYHApSSwABa9Ick5qGgOqnEhBUT6GWGoehphKakpJMZCWSc0pLkGyVQJhP+Pl3JTMRJCO3BSs4acRegSs2jAjJacI"
    b"xMjNyCkqAyaBxIKCHJjbBZzzi1IVfFOBRimEAeXygQZX5WbmgRwkUpYLNpiRwaGBAQSBwAJmWArQsMSczGJkw8SRDHNJLElU"
    b"8EjMS8lJBalXSYGYKZNSBA0UiDd4QGZA2IxMxSVJILMmFpcUpyCpaUwsSzbEDHomCFYAQg8g0wOmgtVDz8jMBE9CkPj/H0iq"
    b"A011Zkxh4P7/kIFHHUivCecxb3TjCGBkYNF4Z7Ph748fcA3FJeDYgDkAhDWAmLc4paQAFnEyQFcnoymCYRGgXBVUrh4hlpyP"
    b"pF4FAO/Bo3c="
))

AUDIO = zlib.decompress(base64.b64decode(
    b"eNrt1H9sE2UYB/DnbmutUKDGokBGKNJlGF2EOLGauXXrAg0qGcONxS3Gs3dLC3dr6R0lw4x1wh8mShQi4w9/xrDEDJjbH8Y5"
    b"JY4EjC5o1EBIjJIQI8NI3ARJGoyc73u9rrVsQGL87/vZru/bu/ee5/3xpETk7TC6EtsMn48Yu3XtiMkK0a5RTZYMAgAAAAAA"
    b"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADIW+N0VK5rWf9j+1Oh2jcm"
    b"T95V/V3oA4GohIQS61Mk4QLN5V3rX9zgLtlXK6TZm3XlI75l51w/f2G+1P3Vy2fnl++dP3XGTw3LezOBxtOn6j/Vjky+tby7"
    b"67fm0avbFr/z4mP+y/svHW7LrCIhPCZcW/TR8yzIEqdjYXH6bGKeoqF8xFNiXtrdNVB7/OKmZ5KuvncH3jwzlHZdOP19QH7t"
    b"w/ZvTu3ui2wIkNu8/+r4PYOvey/et/SBzY8fW9XSR3RoSrjDNdJ4yyxr2UIc5h+ivq9nbLJusOmT/Tt+uOJ/ziM4+l8Zfbh1"
    b"8Nc1rSea39+5/vy8psjZYxnnl69O3v328LyTlw+s2HNwS2TxurQrvGVZ8JZ5Qmw1gjm15xFnT+9P7vRf9QNHn70yUf8eDR98"
    b"8pdY6Ohn4x83Dg+dW1o9sLHNveTPyq+/XRl44qHjVU3XglTWFiwda6hiYRybtHg8xcKpWioq8yOcqEpP8ItIbCUqHSJ2fkLh"
    b"GQtFZ170PXjzCmELEMeNpLSV9duNrVbOBfmcuWgsb3GK28nrsy922IaUMFjrjahKB/37mTeRjN9wT+m84Z5fkQ2dtWWKqhv5"
    b"rPbcspO6rskxib+hyTPvX/MJa/TqqKwmeUeLqslUTFakRELNzd0TiicV39MKC+VrYc/iLHC/FuvkE/KmNCuwQME08T8mkAsm"
    b"s2CSGtMLg91bEKxBMiRfWOqUVYWP98vZmGVy0t6U7DLcPEa2L1Tqxgs8Vr9u6HLBmANSKrJ6lhLgG+ajMGvDuRHOCj6+YvZC"
    b"WGSa7JOPCgkyzTXPk7uCtUc2ux/tXetqFKh05e/VQ39nMnzwnI6YolpZ50SiSS0fRDesE8pNqpQ1D/IN1WUjYc2L4Qtmi4kU"
    b"jOOXaLd+9mxnwcRYDOphF9+gKLuUbJ5I3H7O3uv2E+26k3UX3qSSxf9UyXm3U4V7Z69C/lNSk56pCvX49s7ZqrBuuxzjVVhl"
    b"V6FHz1Zhzv9YgTRmV2BrUQWG1UREm/4uTv+geMzr05sYDn4+vX1Cj70uHr/gwIuKpiZt35+hSKzfYd73FhSJaL9TVBTEiqLm"
    b"0D9ts3jA"
))


@unittest.skipUnless(sys.platform == "darwin", "AVFoundation fixture requires macOS")
class VideoPreviewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.scratch.cleanup)
        cls.root = Path(cls.scratch.name)
        cls.helper = cls.root / "video-preview"
        subprocess.run(["xcrun", "swiftc", "-O", "-parse-as-library",
                        str(Path(__file__).with_name("video-preview.swift")), "-o", str(cls.helper)],
                       check=True, timeout=60)

    def preview(self, data):
        with patch.dict(os.environ, DSH_SECRETARY_VIDEO_PREVIEW=str(self.helper)):
            return video_preview.video_preview(data)

    def test_four_frames_match_actual_times_and_colors(self):
        block, caption = self.preview(COLORS)
        self.assertIn("2.000 秒", caption)
        self.assertIn("实际抽取 4 帧", caption)
        self.assertIn("0.000、0.500、1.000、1.500", caption)
        self.assertIn("无音轨", caption)
        self.assertEqual(block["mimeType"], "image/jpeg")
        image = self.root / "sheet.jpg"
        image.write_bytes(base64.b64decode(block["data"], validate=True))
        bmp = self.root / "pixels.bmp"
        subprocess.run(["/usr/bin/sips", "-s", "format", "bmp", str(image), "--out", str(bmp)],
                       check=True, capture_output=True, timeout=8)
        pixels = bmp.read_bytes()
        start = struct.unpack_from("<I", pixels, 10)[0]
        width, height, _, bits = struct.unpack_from("<iiHH", pixels, 18)
        self.assertIn(bits, (24, 32))
        self.assertEqual((width, abs(height)), (68, 68))
        stride = (width * bits + 31) // 32 * 4
        for (x, y), color in zip(((16, 16), (52, 16), (16, 52), (52, 52)),
                                  ((248, 0, 0), (0, 248, 0), (0, 0, 248), (248, 248, 0))):
            row = y if height < 0 else height - y - 1
            offset = start + row * stride + x * bits // 8
            rgb = pixels[offset:offset + 3][::-1]
            self.assertTrue(all(p > 180 if q else p < 80 for p, q in zip(rgb, color)), (rgb, color))

    def test_short_and_audio_tracks(self):
        _, caption = self.preview(SINGLE)
        self.assertIn("0.040 秒", caption)
        self.assertIn("实际抽取 1 帧", caption)
        self.assertIn("0.000 秒", caption)
        _, caption = self.preview(AUDIO)
        self.assertIn("有音轨，未转写声音", caption)

    def test_playlist_corruption_size_timeout_and_cleanup(self):
        for data in (b"", b"#EXTM3U\n", b"https://example.invalid/movie.mp4", b"\0\0\0\x08moov"):
            with self.subTest(data=data), self.assertRaises(video_preview.VideoPreviewError):
                self.preview(data)
        with patch.object(video_preview, "MAX_VIDEO_BYTES", 32), self.assertRaises(video_preview.VideoPreviewError):
            self.preview(COLORS)
        malformed = b"\0\0\x00\x08moov\0\0\x00\x09mdat!"
        with self.assertRaises(video_preview.VideoPreviewError):
            self.preview(malformed)

        def timeout(_command, **kwargs):
            self.assertIs(kwargs["input"], COLORS)
            self.assertNotIn("cwd", kwargs)
            raise subprocess.TimeoutExpired("video-preview", 15)
        with patch.object(subprocess, "run", side_effect=timeout), self.assertRaisesRegex(
                video_preview.VideoPreviewError, "超时"):
            self.preview(COLORS)

    def test_parent_termination_leaves_no_source_and_concurrent_job_finishes(self):
        # Pause two live MCP-side callers while their separate helper processes hold the input.
        # Both helpers receive the real bytes on stdin. Only readiness flags live on disk.
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            control = Path(directory)
            temp = control / "tmp"
            temp.mkdir()
            pause = control / "pause"
            pause.write_text(f"#!{sys.executable}\n" + """
import os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ["CONTROL"])
movie = sys.stdin.buffer.read()
(root / os.environ["READY"]).touch()
for _ in range(600):
    if (root / "release").exists():
        break
    time.sleep(.02)
else:
    sys.exit(2)
native = subprocess.run([os.environ["NATIVE"]], input=movie, capture_output=True)
try:
    sys.stdout.buffer.write(native.stdout)
    sys.stdout.buffer.flush()
except BrokenPipeError:
    pass
sys.exit(native.returncode)
""")
            pause.chmod(0o700)
            processes = []
            def launch(tag):
                env = dict(os.environ, TMPDIR=str(temp), CONTROL=str(control), READY=tag,
                           DSH_SECRETARY_VIDEO_PREVIEW=str(pause), NATIVE=str(self.helper))
                cmd = "from test_video_preview import COLORS; from video_preview import video_preview; " \
                      "assert '4 帧' in video_preview(COLORS)[1]"
                child = subprocess.Popen([sys.executable, "-c", cmd], cwd=Path(__file__).parent,
                                         env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                processes.append(child)
                deadline = time.monotonic() + 6
                while time.monotonic() < deadline and not (control / tag).exists():
                    if child.poll() is not None:
                        self.fail("worker exited before its helper received the bytes")
                    time.sleep(.02)
                self.assertTrue((control / tag).is_file())
                return child

            try:
                terminated = launch("terminate")
                killed = launch("kill")
                survivor = launch("survive")
                for worker, sig in ((terminated, signal.SIGTERM), (killed, signal.SIGKILL)):
                    worker.send_signal(sig)
                    self.assertEqual(worker.wait(timeout=2), -sig)
                self.assertEqual(list(temp.rglob("*")), [])
                launch("replacement")
                (control / "release").touch()
                self.assertEqual(survivor.wait(timeout=6), 0)
                self.assertEqual(processes[-1].wait(timeout=6), 0)
                self.assertEqual(list(temp.rglob("*")), [])
            finally:
                (control / "release").touch()
                for worker in processes:
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait()
