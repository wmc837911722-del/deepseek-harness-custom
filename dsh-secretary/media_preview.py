"""In-memory image decoding on macOS and Windows. Rust owns the admission and output rules."""
import base64
import binascii
import json
import os
from pathlib import Path
import subprocess

from rust_core import rust_call, windows_powershell

LIMITS = rust_call("tools.preview.limits")
MAX_SOURCE_BYTES = LIMITS["image"]["source"]
DECODE_TIMEOUT = LIMITS["image"]["timeout"]
_DEFAULT_PROGRAM = Path.home() / ".local/share/dsh/secretary-media/image-preview"

# Windows Imaging Component via the inbox WPF codec. Encode decoded pixels
# from the first frame only, without copying source metadata into the output.
_WIC = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$buffer = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($buffer)
$buffer.Position = 0
$dec = [Windows.Media.Imaging.BitmapDecoder]::Create($buffer, 'DelayCreation', 'None')
$f = $dec.Frames[0]
if ($f.PixelWidth -gt 8192 -or $f.PixelHeight -gt 8192 -or
    ([long]$f.PixelWidth * $f.PixelHeight) -gt 24000000) { exit 1 }
$src = [Windows.Media.Imaging.WriteableBitmap]::new($f)
$enc = [Windows.Media.Imaging.PngBitmapEncoder]::new()
$enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($src))
$out = [IO.MemoryStream]::new()
$enc.Save($out)
if ($out.Length -gt 4194304) { exit 1 }
@{data=[Convert]::ToBase64String($out.ToArray());mimeType='image/png';description='Windows preview, first frame only.'} | ConvertTo-Json -Compress
"""


def decoded_preview(kind, result):
    """Keep actual pixels out of JSON IPC. Only pass bounded descriptors to the Rust checker."""
    try:
        if result.returncode or len(result.stdout) > LIMITS[kind]["wire"]:
            raise ValueError
        preview = json.loads(result.stdout)
        data, caption = preview["data"], preview["description"]
        mime = "image/jpeg" if kind == "video" else preview["mimeType"]
        decoded = base64.b64decode(data, validate=True)
    except (KeyError, ValueError, TypeError, binascii.Error):
        data, caption, mime, decoded = None, None, None, b""
    block = rust_call("tools.preview.output", {
        "kind": kind, "exit": result.returncode, "wire": len(result.stdout),
        "size": len(decoded), "head": decoded[:8].hex(), "mime": mime,
        "description": caption,
    })
    block["data"] = data
    return block, caption


def normalize_image(block):
    if not isinstance(block, dict) or block.get("type") != "image":
        return None, "没有可读取的图片。"
    encoded = block.get("data")
    if not isinstance(encoded, str) or not encoded or len(encoded) > LIMITS["image"]["encoded"]:
        return None, "图片为空或超过单张 12 MiB 的读取范围。"
    try:
        source = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        return None, "图片数据格式不正确。"
    if not source or len(source) > MAX_SOURCE_BYTES:
        return None, "图片为空或超过单张 12 MiB 的读取范围。"
    program = os.environ.get("DSH_SECRETARY_IMAGE_PREVIEW")
    command = windows_powershell(_WIC) if os.name == "nt" and not program else [program or str(_DEFAULT_PROGRAM)]
    try:
        result = subprocess.run(command, input=source, capture_output=True, timeout=DECODE_TIMEOUT)
        return decoded_preview("image", result)
    except subprocess.TimeoutExpired:
        return None, "图片解码超时。"
    except (OSError, RuntimeError):
        return None, "本机图片预览组件不可用。"
    except ValueError as error:
        return None, str(error)
