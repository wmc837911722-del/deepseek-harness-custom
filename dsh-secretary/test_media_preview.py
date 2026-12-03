"""Offline preview regression. Production decoder and tests only require macOS system tools."""
import base64
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from media_preview import normalize_image, MAX_SOURCE_BYTES

# Seven synthetic solid-color frames: red, yellow, green, blue, orange, purple, white.
ANIMATIONS = {
    "PNG": "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAIAAAACDbGyAAAACGFjVEwAAAAHAAAAADttHAAAAAAaZmNUTAAAAAAAAAAFAAAABQAAAAAAAAAAAAEACgAAOWtYUQAAABFJREFUeJxj/M+AAphQuSTzAVCRAQlXZkXLAAAAGmZjVEwAAAABAAAABQAAAAUAAAAAAAAAAAABAAoAAKIYsoUAAAAXZmRBVAAAAAJ4nGP8/58BGTCh8EjnAwCeQwIIZtE+BgAAABpmY1RMAAAAAwAAAAUAAAAFAAAAAAAAAAAAAQAKAABPjmFsAAAAFmZkQVQAAAAEeJxjZGhgQAZMKDzS+QAo4ACKlmVOggAAABpmY1RMAAAABQAAAAUAAAAFAAAAAAAAAAAAAQAKAACiRBMWAAAAF2ZkQVQAAAAGeJxjZGD4z4AEmJA5ZPABTpMBCZBczCkAAAAaZmNUTAAAAAcAAAAFAAAABQAAAAAAAAAAAAEACgAAT9LA/wAAABdmZEFUAAAACHicY/y/lAEZMKHwSOcDAILXAa5ASnO9AAAAGmZjVEwAAAAJAAAABQAAAAUAAAAAAAAAAAABAAoAAKKh8aMAAAAXZmRBVAAAAAp4nGNsYGhgQAJMyBwy+ABP4AEKkR8jbgAAABpmY1RMAAAACwAAAAUAAAAFAAAAAAAAAAAAAQAKAABPNyJKAAAAGGZkQVQAAAAMeJxj/P//PwMSYELmkMEHAOr2AwcHscm5AAAAAElFTkSuQmCC",
    "GIF": "R0lGODlhBQAFAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABQAFAAAICwABCBxIsKBBggEBACH5BAEKAAEALAAAAAAFAAUAgf//AAAAAAAAAAAAAAgLAAEIHEiwoEGCAQEAIfkEAQoAAQAsAAAAAAUABQCBAIAAAAAAAAAAAAAACAsAAQgcSLCgQYIBAQAh+QQBCgABACwAAAAABQAFAIEAAP8AAAAAAAAAAAAICwABCBxIsKBBggEBACH5BAEKAAEALAAAAAAFAAUAgf+lAAAAAAAAAAAAAAgLAAEIHEiwoEGCAQEAIfkEAQoAAQAsAAAAAAUABQCBgACAAAAAAAAAAAAACAsAAQgcSLCgQYIBAQAh+QQBCgABACwAAAAABQAFAIH///8AAAAAAAAAAAAICwABCBxIsKBBggEBADs=",
    "WEBP": "UklGRnYBAABXRUJQVlA4WAoAAAACAAAABAAABAAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAAJWUDhMDwAAAC8EAAEABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAABWUDhMEAAAAC8EAAEAB9D//kf/AxHR/wBBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAABWUDhMDwAAAC8EAAEAB1DAiP4HIqL/AQBBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAABWUDhMDwAAAC8EAAEABxDR//4HIqL/AQBBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAABWUDhMEAAAAC8EAAEAB9DS/kf/AxHR/wBBTk1GKAAAAAAAAAAAAAQAAAQAAGQAAABWUDhMEAAAAC8EAAEABxAFLGD/AxHR/wBBTk1GKgAAAAAAAAAAAAQAAAQAAGQAAABWUDhMEQAAAC8EAAEAB9D//ve//4GI6H8AAA==",
}

@unittest.skipUnless(sys.platform == "darwin" and shutil.which("xcrun"), "requires macOS ImageIO")
class PreviewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        cls.work = Path(work.name)
        binary = cls.work / "image-preview"
        subprocess.run(["xcrun", "swiftc", "-O", str(Path(__file__).with_name("image-preview.swift")),
                        "-o", str(binary)], check=True, capture_output=True)
        env = patch.dict(os.environ, DSH_SECRETARY_IMAGE_PREVIEW=str(binary))
        env.start()
        cls.addClassCleanup(env.stop)

    def pixels(self, block):
        png, bmp = self.work / "result.png", self.work / "result.bmp"
        png.write_bytes(base64.b64decode(block["data"], validate=True))
        subprocess.run(["/usr/bin/sips", "-s", "format", "bmp", str(png), "--out", str(bmp)],
                       check=True, capture_output=True)
        raw = bmp.read_bytes()
        w, signed_h = struct.unpack_from("<ii", raw, 18)
        bpp, compression = struct.unpack_from("<HI", raw, 28)
        self.assertIn(compression, (0, 3))
        if compression == 3:
            self.assertEqual(struct.unpack_from("<III", raw, 54), (0xFF0000, 0xFF00, 0xFF))
        self.assertIn(bpp, (24, 32))
        bits = bpp // 8
        stride = ((w * bits + 3) // 4) * 4
        start = struct.unpack_from("<I", raw, 10)[0]
        def pixel(x, y):
            row = y if signed_h < 0 else signed_h - y - 1
            offset = start + row * stride + x * bits
            return tuple(reversed(raw[offset:offset + 3]))
        return (w, abs(signed_h)), pixel

    def test_ordered_frames(self):
        for kind, data in ANIMATIONS.items():
            with self.subTest(kind=kind):
                block, description = normalize_image({"type": "image", "mimeType": "image/" + kind.lower(), "data": data})
                self.assertIsNotNone(block, description)
                self.assertEqual(block["mimeType"], "image/png")
                self.assertIn("第 1、3、5、7 帧", description)
                size, pixel = self.pixels(block)
                self.assertEqual(size, (14, 14))
                self.assertEqual([pixel(x, y) for x, y in [(2, 2), (11, 2), (2, 11), (11, 11)]],
                                 [(255, 0, 0), (0, 128, 0), (255, 165, 0), (255, 255, 255)])

    def test_static_orientation_and_metadata(self):
        source = "/9j/4AAQSkZJRgABAQAAAQABAAD/4QBGRXhpZgAATU0AKgAAAAgAAgESAAMAAAABAAYAAAE7AAIAAAAXAAAAJgAAAABwcml2YXRlLWFydGlzdC1maXh0dXJlAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAFAAcDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3Ciiiv89z/Hc//9k="
        block, description = normalize_image({"type": "image", "mimeType": "image/jpeg", "data": source})
        self.assertIsNotNone(block, description)
        self.assertIn("静态图片", description)
        self.assertNotIn(b"private-artist-fixture", base64.b64decode(block["data"]))
        size, pixel = self.pixels(block)
        self.assertEqual(size, (5, 7))
        self.assertTrue(all(abs(left - right) <= 4 for left, right in zip(pixel(2, 3), (19, 249, 40))))

    def test_invalid_and_limits(self):
        for data in ("%%", base64.b64encode(b"truncated-not-a-photo").decode(), "a" * (4 * ((MAX_SOURCE_BYTES+2)//3) + 1)):
            with self.subTest(size=len(data)):
                block, reason = normalize_image({"type": "image", "data": data})
                self.assertIsNone(block)
                self.assertTrue(reason)
        with patch("media_preview.subprocess.run", side_effect=subprocess.TimeoutExpired("decoder", 6)):
            block, reason = normalize_image({"type": "image", "data": ANIMATIONS["GIF"]})
            self.assertIsNone(block)
            self.assertIn("超时", reason)


if __name__ == "__main__":
    unittest.main()
