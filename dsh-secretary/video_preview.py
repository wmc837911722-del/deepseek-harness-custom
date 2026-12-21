"""Make a visual preview of a self-contained MP4/MOV supplied by a verified message."""
import os
from pathlib import Path
import subprocess

from media_preview import LIMITS, decoded_preview
from rust_core import video_probe

MAX_VIDEO_BYTES = LIMITS["video"]["source"]
DECODE_TIMEOUT = LIMITS["video"]["timeout"]
_HELPER = Path.home() / ".local/share/dsh/secretary-media/video-preview"


class VideoPreviewError(Exception):
    """Safe to report with the original chat message."""


def video_preview(video_bytes):
    if not isinstance(video_bytes, bytes) or not 0 < len(video_bytes) <= MAX_VIDEO_BYTES:
        raise VideoPreviewError("视频为空或超过 64 MiB 的读取上限。")
    program = os.environ.get("DSH_SECRETARY_VIDEO_PREVIEW", str(_HELPER))
    try:
        if not video_probe(video_bytes):
            raise VideoPreviewError("未读取到包含视频数据的 MP4 或 MOV 文件。")
        result = subprocess.run([program], input=video_bytes, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=DECODE_TIMEOUT, check=False)
        return decoded_preview("video", result)
    except subprocess.TimeoutExpired:
        raise VideoPreviewError("视频抽帧超时。") from None
    except (OSError, RuntimeError, subprocess.SubprocessError):
        raise VideoPreviewError("本机视频预览组件不可用。") from None
    except ValueError as error:
        raise VideoPreviewError(str(error)) from None
