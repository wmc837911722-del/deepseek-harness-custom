"""Create a model-readable still or ordered montage using the bundled macOS decoder."""
import base64
import binascii
import json
import os
from pathlib import Path
import subprocess

MAX_SOURCE_BYTES = 12 * 1024 * 1024
MAX_PREVIEW_BYTES = 4 * 1024 * 1024
DECODE_TIMEOUT = 6
_DEFAULT_PROGRAM = Path.home() / ".local/share/dsh/secretary-media/image-preview"


def normalize_image(block):
    """Return an MCP image and its caption, or (None, a non-sensitive reason)."""
    if not isinstance(block, dict) or block.get("type") != "image":
        return None, "没有可读取的图片。"
    encoded = block.get("data")
    if not isinstance(encoded, str) or not encoded or len(encoded) > 4 * ((MAX_SOURCE_BYTES + 2) // 3):
        return None, "图片为空或超过单张 12 MiB 的读取范围。"
    try:
        source = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        return None, "图片数据格式不正确。"
    if not source or len(source) > MAX_SOURCE_BYTES:
        return None, "图片为空或超过单张 12 MiB 的读取范围。"
    program = os.environ.get("DSH_SECRETARY_IMAGE_PREVIEW", str(_DEFAULT_PROGRAM))
    try:
        decoded = subprocess.run([program], input=source, capture_output=True, timeout=DECODE_TIMEOUT)
    except subprocess.TimeoutExpired:
        return None, "图片解码超时。"
    except OSError:
        return None, "本机图片预览组件不可用。"
    if decoded.returncode or len(decoded.stdout) > 4 * ((MAX_PREVIEW_BYTES + 2) // 3) + 4096:
        return None, "图片损坏、格式不受支持或超过安全解码范围。"
    try:
        preview = json.loads(decoded.stdout)
        data, mime, caption = preview["data"], preview["mimeType"], preview["description"]
        if not isinstance(data, str) or not data or mime not in ("image/png", "image/jpeg") or not isinstance(caption, str):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        return None, "本机图片预览组件未能生成有效画面。"
    return {"type": "image", "mimeType": mime, "data": data}, caption
