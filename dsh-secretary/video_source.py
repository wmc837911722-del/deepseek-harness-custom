"""Read verified video bytes from a pinned, account-specific media directory."""

from contextlib import ExitStack
from datetime import datetime
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import stat

from media_preview import LIMITS
from rust_core import rust_call

MAX_VIDEO_BYTES = LIMITS["video"]["source"]
_SETTINGS = Path.home() / "Library/Application Support/TraceMemo/settings.json"


class VideoSourceError(Exception):
    """Stable failure code safe to expose to the calling Bot."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _policy(op, **facts):
    try:
        return rust_call("tools.preview." + op, facts)
    except ValueError as error:
        code = str(error)
        raise VideoSourceError(code if code.startswith("video_") else "video_source_unverified") from None
    except RuntimeError:
        raise VideoSourceError("video_source_unverified") from None


def _configured_root():
    try:
        maximum = LIMITS["video"]["settings"]
        with _SETTINGS.open("rb") as f:
            data = f.read(maximum + 1)
        if len(data) > maximum:
            raise ValueError
        root = json.loads(data).get("dbRoot")
        if not isinstance(root, str) or not Path(root).is_absolute() or ".." in Path(root).parts:
            raise ValueError
        return Path(root)
    except (OSError, ValueError, AttributeError):
        raise VideoSourceError("video_account_unverified") from None


def _month_directory(stack, account_id, bucket, month):
    root = _configured_root()

    def enter(directory, parent=None):
        opened = os.open(directory, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=parent)
        stack.callback(os.close, opened)
        return opened

    # Pin every directory FD. Symlink replacements cannot redirect the following lookup.
    current = enter(root.anchor)
    for part in root.parts[1:]:
        current = enter(part, current)
    names = os.listdir(current) if root.name == "xwechat_files" else []
    account = _policy("account", root=root.name, names=names, accountId=account_id)
    if account:
        current = enter(account, current)
    for part in ("msg", bucket, month):
        current = enter(part, current)
    return current


def _candidates(directory, claim):
    with os.scandir(directory) as entries:
        names = [e.name for e in islice(entries, LIMITS["video"]["entries"] + 1)]
    return _policy("candidates", claim=claim, names=names)


def read_video_source(row, kind, timestamp, *, account_id=None):
    """row must already be matched to the authenticated chat, message id, time and direction."""
    claim = _policy("claim", row=row, kind=kind, timestamp=timestamp, accountId=account_id)
    # Never emulate openat/no-follow with path concatenation or follow a junction.
    if os.name == "nt":
        raise VideoSourceError("video_source_platform_unsupported")
    size, budget = claim["size"], claim["budget"]
    try:
        month = datetime.fromtimestamp(claim["seconds"]).strftime("%Y-%m")
        with ExitStack() as stack:
            directory = _month_directory(stack, account_id, claim["bucket"], month)
            for name in _candidates(directory, claim):
                try:
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode) or info.st_size != size:
                        continue
                    if size > budget:
                        raise VideoSourceError("video_lookup_limit")
                    with os.fdopen(os.open(name, flags, dir_fd=directory), "rb") as f:
                        opened = os.fstat(f.fileno())
                        if not stat.S_ISREG(opened.st_mode) or opened.st_size != size:
                            continue
                        budget -= size
                        data = f.read(size + 1)
                except OSError:
                    continue
                digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
                if _policy("verify", claim=claim, size=len(data), digest=digest, box=data[4:8].decode("ascii", "replace")):
                    return data
    except (OSError, ValueError, OverflowError):
        raise VideoSourceError("video_source_missing") from None
    raise VideoSourceError("video_source_missing")
