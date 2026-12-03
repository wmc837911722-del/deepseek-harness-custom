"""Make a visual preview of a self-contained MP4/MOV supplied by a verified message."""

import base64
import binascii
import json
import os
from pathlib import Path
import subprocess


MAX_VIDEO_BYTES = 64 * 1024 * 1024
MAX_PREVIEW_BYTES = 3 * 1024 * 1024
DECODE_TIMEOUT = 15
_HELPER = Path.home() / ".local/share/dsh/secretary-media/video-preview"


class VideoPreviewError(Exception):
    """Safe to report with the original chat message."""


def _is_movie(data):
    # Accept ordinary MP4s and QuickTime MOVs (including older MOVs without ftyp).
    # A playlist or external URL must never be handed to AVFoundation.
    offset = 0
    movie = media = False
    for _ in range(32768):
        if len(data) - offset < 8:
            return False
        size = int.from_bytes(data[offset:offset + 4], "big")
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1:
            header = 16
            if len(data) - offset < header:
                return False
            size = int.from_bytes(data[offset + 8:offset + 16], "big")
        elif size == 0:
            size = len(data) - offset
        if size < header or size > len(data) - offset:
            return False
        movie |= kind == b"moov"
        media |= kind == b"mdat" and size > header
        offset += size
        if movie and media:
            return True
    return False


def video_preview(video_bytes):
    """Return one MCP image and a description of the actual timestamps and audio evidence."""
    if not isinstance(video_bytes, bytes) or not 0 < len(video_bytes) <= MAX_VIDEO_BYTES:
        raise VideoPreviewError("视频为空或超过 64 MiB 的读取上限。")
    if not _is_movie(video_bytes):
        raise VideoPreviewError("未读取到包含视频数据的 MP4 或 MOV 文件。")
    program = os.environ.get("DSH_SECRETARY_VIDEO_PREVIEW", str(_HELPER))
    try:
        # The helper serves these bytes to AVFoundation in memory. Process death cannot leave a source file.
        completed = subprocess.run([program], input=video_bytes, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, timeout=DECODE_TIMEOUT, check=False)
    except subprocess.TimeoutExpired:
        raise VideoPreviewError("视频抽帧超时。") from None
    except OSError:
        raise VideoPreviewError("本机视频预览组件不可用。") from None
    if completed.returncode or len(completed.stdout) > (MAX_PREVIEW_BYTES * 4 // 3 + 8192):
        raise VideoPreviewError("视频无法解码、没有可读取的视频轨道，或超出预览范围。")
    try:
        preview = json.loads(completed.stdout)
        data, description = preview["data"], preview["description"]
        if not isinstance(description, str) or not description or not isinstance(data, str):
            raise ValueError
        if not base64.b64decode(data, validate=True).startswith(b"\xff\xd8\xff"):
            raise ValueError
    except (KeyError, TypeError, ValueError, binascii.Error):
        raise VideoPreviewError("本机未能生成有效的视频预览。") from None
    return {"type": "image", "mimeType": "image/jpeg", "data": data}, description
