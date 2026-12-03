"""Read a verified WeChat video from the TraceMemo-selected account's ordinary media cache."""

from contextlib import ExitStack
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat


MAX_VIDEO_BYTES = 64 * 1024 * 1024
_MAX_HASH_BYTES = 128 * 1024 * 1024
_MAX_ENTRIES = 20_000
_SETTINGS = Path.home() / "Library/Application Support/TraceMemo/settings.json"
_DIR_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class VideoSourceError(Exception):
    """Stable failure code safe to expose to the calling Bot."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _seconds(ts):
    if type(ts) is not int or ts <= 0:
        raise VideoSourceError("video_source_unverified")
    return ts // 1000 if ts >= 10**12 else ts


def _positive_size(value):
    if type(value) is int and value > 0:
        return value
    if isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,15}", value):
        return int(value)
    return None


def _source_claim(row, kind):
    metadata = row.get("contentData")
    if not isinstance(metadata, dict):
        raise VideoSourceError("video_source_unverified")
    filename = None
    if kind == "video" and metadata.get("type") == "video":
        hash_keys = ("md5", "newMd5", "rawMd5")
    elif kind == "file" and metadata.get("type") == "share" and str(metadata.get("typeVal")) in {"6", "74"}:
        filename = metadata.get("title")
        if (not isinstance(filename, str) or not filename or len(filename) > 255
                or re.search(r"[\x00-\x1f/\\]", filename)
                or Path(filename).suffix.lower() not in {".mp4", ".m4v", ".mov"}):
            raise VideoSourceError("video_source_unverified")
        hash_keys = ("md5", "fileMd5", "filemd5")
    else:
        raise VideoSourceError("video_source_unverified")
    digests = {v.lower() for k in hash_keys if isinstance(v := metadata.get(k), str)
               and re.fullmatch(r"[a-fA-F0-9]{32}", v)}
    size = next((s for k in ("byteLength", "sizeBytes", "fileSize", "totalLen", "totallen")
                 if (s := _positive_size(metadata.get(k))) is not None), None)
    if not digests or size is None:
        raise VideoSourceError("video_source_unverified")
    if size > MAX_VIDEO_BYTES:
        raise VideoSourceError("video_too_large")
    return digests, size, filename


def _configured_root():
    try:
        with _SETTINGS.open("rb") as f:
            data = f.read(128 * 1024 + 1)
        if len(data) > 128 * 1024:
            raise ValueError
        root = json.loads(data).get("dbRoot")
        if not isinstance(root, str) or not Path(root).is_absolute() or ".." in Path(root).parts:
            raise ValueError
        return Path(root)
    except (OSError, ValueError, AttributeError):
        raise VideoSourceError("video_account_unverified") from None


def _month_directory(stack, account_id, bucket, month):
    if not isinstance(account_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", account_id):
        raise VideoSourceError("video_account_unverified")
    root = _configured_root()
    account_name = re.compile(re.escape(account_id) + r"(?:_[0-9a-fA-F]{1,12})?")
    if root.name != "xwechat_files" and not account_name.fullmatch(root.name):
        raise VideoSourceError("video_account_unverified")

    def enter(directory, parent=None):
        opened = os.open(directory, _DIR_FLAGS, dir_fd=parent)
        stack.callback(os.close, opened)
        return opened

    # Pin every directory FD. Symlink replacements cannot redirect the following lookup.
    current = enter(root.anchor)
    for part in root.parts[1:]:
        current = enter(part, current)
    if root.name == "xwechat_files":
        accounts = [name for name in os.listdir(current) if account_name.fullmatch(name)]
        if len(accounts) != 1:
            raise VideoSourceError("video_account_unverified")
        current = enter(accounts[0], current)
    for part in ("msg", bucket, month):
        current = enter(part, current)
    return current


def _candidates(directory, filename, digests):
    if filename is None:
        # Native files commonly have a different opaque basename than their content MD5.
        pattern = re.compile(r"[0-9a-f]{32}(?:_raw)?\.mp4", re.IGNORECASE)
        preferred = {h + suffix for h in digests for suffix in (".mp4", "_raw.mp4")}
    else:
        path = Path(filename)
        pattern = re.compile(re.escape(path.stem) + r"(?:\(\d+\))?" + re.escape(path.suffix), re.IGNORECASE)
        preferred = {filename.lower()}
    with os.scandir(directory) as entries:
        names = []
        for i, entry in enumerate(entries):
            if i >= _MAX_ENTRIES:
                raise VideoSourceError("video_lookup_limit")
            if pattern.fullmatch(entry.name):
                names.append(entry.name)
    return sorted(names, key=lambda n: (n.lower() not in preferred, n))


def read_video_source(row, kind, timestamp, *, account_id=None):
    """row must already be matched to the authenticated chat, message id, time and direction."""
    if not isinstance(row, dict) or row.get("createTime") != _seconds(timestamp):
        raise VideoSourceError("video_source_unverified")
    digests, size, filename = _source_claim(row, kind)
    try:
        month = datetime.fromtimestamp(_seconds(timestamp)).strftime("%Y-%m")
        with ExitStack() as stack:
            directory = _month_directory(stack, account_id, "file" if filename else "video", month)
            budget = _MAX_HASH_BYTES
            for name in _candidates(directory, filename, digests):
                try:
                    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode) or info.st_size != size:
                        continue
                    if size > budget:
                        raise VideoSourceError("video_lookup_limit")
                    with os.fdopen(os.open(name, _FILE_FLAGS, dir_fd=directory), "rb") as f:
                        opened = os.fstat(f.fileno())
                        if not stat.S_ISREG(opened.st_mode) or opened.st_size != size:
                            continue
                        budget -= size
                        data = f.read(size + 1)
                except OSError:
                    continue
                if len(data) != size or hashlib.md5(data, usedforsecurity=False).hexdigest() not in digests:
                    continue
                # ISO BMFF and legacy QuickTime. The native decoder verifies the movie tracks.
                if len(data) < 12 or data[4:8] not in {b"ftyp", b"moov", b"wide", b"mdat", b"free", b"skip"}:
                    raise VideoSourceError("video_format_unsupported")
                return data
    except (OSError, ValueError, OverflowError):
        raise VideoSourceError("video_source_missing") from None
    raise VideoSourceError("video_source_missing")
