"""Resolve a named contact and read only that verified TraceMemo conversation."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from media_preview import LIMITS
from rust_core import rust_call
from video_preview import VideoPreviewError, video_preview
from video_source import VideoSourceError, read_video_source


_BASE = "http://127.0.0.1:6131/api/v1/"
_KEYCHAIN = Path.home() / ".local/share/tracememo-reader" / ("keychain.exe" if os.name == "nt" else "keychain")
_MAX_RESPONSE_BYTES = LIMITS["response"]
MAX_MESSAGES = 50
_MAX_MEDIA = LIMITS["media"]
_MAX_MEDIA_TOTAL = LIMITS["totalMedia"]
_VIDEO_SUPPORTED = os.name != "nt"
_VOICE_ROUTE = "query/voice-transcribe"


class WeChatError(Exception):
    """A safe, actionable error for the user."""


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # The local credential must stay on the authenticated loopback request.
        return None


def _credential() -> str:
    try:
        credential = subprocess.run(
            [str(_KEYCHAIN), "get"], capture_output=True, text=True, check=True, timeout=6
        ).stdout.strip()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        raise WeChatError("TraceMemo 授权不可用，请检查本机 TraceMemo 的读取授权。") from None
    if not re.fullmatch(r"[A-Za-z0-9_-]+", credential):
        raise WeChatError("TraceMemo 授权不可用，请检查本机 TraceMemo 的读取授权。")

    return credential


def _request(path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = Request(
        _BASE + path,
        data=data,
        headers={"Authorization": f"Bearer {_credential()}", "Content-Type": "application/json"},
    )
    try:
        opener = build_opener(ProxyHandler({}), _NoRedirect())
        try:
            response = opener.open(request, timeout=20)
        except HTTPError as error:
            if path != _VOICE_ROUTE or error.code not in (429, 503):
                error.close()
                raise
            # The Query API returns structured readiness and queue states on these codes.
            response = error
        with response as stream:
            body = stream.read(_MAX_RESPONSE_BYTES + 1)
        if len(body) > _MAX_RESPONSE_BYTES:
            raise WeChatError("TraceMemo 返回的数据超过读取上限，请缩小查询范围。")
        result = json.loads(body)
    except (OSError, ValueError, http.client.HTTPException):
        raise WeChatError("TraceMemo 暂时无法读取，请确认桌面端已启动、已解锁并开启本地 API。") from None
    if not isinstance(result, dict):
        raise WeChatError("TraceMemo 返回了无法识别的结果。")
    return result


class _Unavailable(Exception):
    """A public media state; never include signed URLs or raw transport errors."""


def _rules(operation: str, **arguments):
    try:
        return rust_call("tools.wechat." + operation, arguments)
    except ValueError as error:
        # The engine returns public messages for the bound query and stable
        # per-media codes for recoverable errors. Do not expose codec errors.
        reason = str(error)
        if re.fullmatch(r"[a-z_]+", reason):
            raise _Unavailable(reason) from None
        if reason.startswith(("TraceMemo ", "请", "有多个", "没有找到", "会话", "聊天", "媒体", "该媒体")):
            raise WeChatError(reason) from None
        raise WeChatError("TraceMemo 返回了无法识别的结果。") from None
    except RuntimeError:
        raise WeChatError("本地联系人读取服务不可用，请检查秘书工具安装。") from None


def resolve_contact(name: str) -> dict[str, str]:
    query = _rules("name", name=name if isinstance(name, str) else None)
    params = urlencode({"filter": query, "type": "user"})
    contacts = _request(f"contact?{params}").get("contacts")
    return _rules("resolve", query=query, contacts=contacts)


def _chat(contact_id: str, limit: int, *, at: int | None = None, reference: str | None = None,
          message_type=None, direction="any") -> dict[str, Any]:
    payload = _rules("query", cid=contact_id, limit=limit, now=int(time.time()), at=at,
                     direction=direction, messageType=message_type)
    result = _request("query/messages", payload)
    return _rules("chat", cid=contact_id, limit=limit, result=result, at=at,
                  reference=reference, direction=direction)


def read_chat(contact_id: str, limit: int) -> dict[str, Any]:
    return _chat(contact_id, limit)


def _fill_voice_transcripts(messages: list[dict]) -> None:
    plan = _rules("voicePlan", messages=messages)
    for index, fields in plan["patches"]:
        messages[index].update(fields)
    deadline = time.monotonic() + plan["waitSeconds"]
    failure = None
    for batch in plan["batches"]:
        result = {}
        if failure is None:
            try:
                result = _request(_VOICE_ROUTE, {
                    "messageRefs": batch,
                    "waitMs": max(0, int((deadline - time.monotonic()) * 1000)),
                })
            except WeChatError:
                pass
        update = _rules("voiceBatch", batch=batch, result=result, failure=failure)
        failure = update["failure"]
        for ref, fields in update["fields"].items():
            for index in plan["pending"][ref]:
                messages[index].update(fields)


def _recent_videos(cid: str, limit: int) -> dict:
    videos = _chat(cid, limit, message_type="video")
    files = _chat(cid, MAX_MESSAGES, message_type="file")
    return _rules("videos", videos=videos, files=files, limit=limit)


def _image_bytes(url: str, *, local: bool) -> bytes:
    # Local URLs are validated TraceMemo relative media paths. Tencent never receives its token.
    if local:
        request = Request(_BASE + url.removeprefix("/api/v1/"), headers={"Authorization": f"Bearer {_credential()}"})
    else:
        request = Request(url)
    try:
        opener = build_opener(ProxyHandler({}), _NoRedirect())
        with opener.open(request, timeout=6) as response:
            declared = response.headers.get("Content-Length")
            if declared and declared.isdecimal() and int(declared) > _MAX_MEDIA:
                raise _Unavailable("image_too_large")
            raw = response.read(_MAX_MEDIA + 1)
    except HTTPError as exc:
        if local and exc.code == 404:
            raise _Unavailable("local_media_not_found") from None
        raise _Unavailable("local_media_unavailable" if local else "sticker_cdn_unavailable") from None
    except URLError as exc:
        if not local and isinstance(exc.reason, ssl.SSLCertVerificationError):
            raise _Unavailable("sticker_cdn_tls_unverified") from None
        raise _Unavailable("local_media_unavailable" if local else "sticker_cdn_unavailable") from None
    except (OSError, http.client.HTTPException):
        raise _Unavailable("local_media_unavailable" if local else "sticker_cdn_unavailable") from None
    if len(raw) > _MAX_MEDIA:
        raise _Unavailable("image_too_large")
    return raw


def _photo_resource(row: dict, kind: str) -> tuple[str, bytes]:
    source = _rules("photo", row=row, kind=kind)
    raw = _image_bytes(source["url"], local=source["local"])
    expected = source.get("md5")
    actual = hashlib.md5(raw, usedforsecurity=False).hexdigest() if expected else None
    mime = _rules("mime", head=raw[:12].hex(), expected=expected, actual=actual)
    return mime, raw


def _scoped_log(cid: str, timestamp: int) -> tuple[str, list]:
    params = urlencode({"talker": cid, "startTime": timestamp, "endTime": timestamp})
    result = _request("chatlog?" + params)
    username, rows = _rules("log", cid=cid, result=result)
    return username, rows


def _verified_row(cid, reference, timestamp, is_sender, log):
    return _rules("row", cid=cid, reference=reference, timestamp=timestamp, isSender=is_sender, log=log)


def _account_for_video(cid, row):
    if row.get("isSender") is True:
        return row.get("senderId")
    # Verify one outgoing message in this same conversation before opening a
    # local video cache for the account.
    sent = _chat(cid, 1, direction="to_target")
    log = _scoped_log(cid, sent["seconds"])
    return _verified_row(cid, sent["reference"], sent["timestamp"], True, log).get("senderId")


def _read_visual(message: dict, cid: str, log: tuple[str, list]) -> tuple:
    kind = message["messageType"]
    reference = message["mediaRef"].split(".", 1)[1]
    row = _verified_row(cid, reference, message["timestamp"], message["isSender"], log)
    if kind in ("video", "file"):
        try:
            source = read_video_source(row, kind, message["timestamp"], account_id=_account_for_video(cid, row))
            block, description = video_preview(source)
        except VideoSourceError as exc:
            raise _Unavailable(exc.code) from None
        except VideoPreviewError as exc:
            return "video_preview_unavailable", None, None, str(exc)
        return "attached", block["mimeType"], base64.b64decode(block["data"], validate=True), description
    mime, raw = _photo_resource(row, kind)
    return "attached", mime, raw, None


def _read_visual_group(cid: str, timestamp: int, group: list[dict]) -> dict:
    # Images sent together can share a timestamp. The message id still selects each exact one.
    outcomes = {}
    pending = group
    for attempt in range(2):
        try:
            log = _scoped_log(cid, timestamp)
        except (WeChatError, _Unavailable) as error:
            state = str(error) if isinstance(error, _Unavailable) else "local_media_unavailable"
            outcomes.update({row["mediaRef"]: (state, None, None, None) for row in pending})
            break
        retry = []
        for row in pending:
            try:
                outcome = _read_visual(row, cid, log)
            except _Unavailable as error:
                state = _rules("retry", state=str(error), attempt=attempt)
                if state is None:
                    retry.append(row)
                    continue
                outcome = (state, None, None, None)
            except WeChatError:
                outcome = ("local_media_unavailable", None, None, None)
            outcomes[row["mediaRef"]] = outcome
        if not retry:
            break
        # TraceMemo's media URLs expire on reconnect. Refresh only the same bound message(s).
        pending = retry
    return outcomes


def read_chat_with_media(contact_id: str, limit: int, *, photo_ref: str | None = None,
                         include_images: bool = True, media_kind: str | None = None,
                         transcribe_voice: bool | None = None) -> tuple[dict, list]:
    plan = _rules("plan", cid=contact_id, limit=limit, photoRef=photo_ref, includeImages=include_images,
                  mediaKind=media_kind, transcribeVoice=transcribe_voice, now=int(time.time()))
    cid = plan["cid"]
    if "reference" in plan:
        result = _chat(cid, MAX_MESSAGES, at=plan["at"], reference=plan["reference"])
    elif plan["videos"]:
        result = _recent_videos(cid, limit)
    else:
        result = _chat(cid, limit, message_type=media_kind)

    messages = result["messages"]
    if plan["transcribe"]:
        _fill_voice_transcripts(messages)

    visual = _rules("visual", messages=messages, includeImages=include_images, videoSupported=_VIDEO_SUPPORTED)
    for index, state in visual["states"]:
        messages[index]["visualState"] = state
    for index, description in visual["descriptions"]:
        messages[index]["visualDescription"] = description
    groups = visual["groups"]
    if not groups:
        return result, []
    with ThreadPoolExecutor(max_workers=len(groups)) as pool:
        tasks = [pool.submit(_read_visual_group, cid, int(ts), [messages[i] for i in indices])
                 for ts, indices in groups.items()]
        outcomes = {ref: outcome for task in tasks for ref, outcome in task.result().items()}
    selected = [messages[i] for i in visual["selected"]]
    resources = [outcomes[row["mediaRef"]] for row in selected]
    updates = _rules("allocate", budget=_MAX_MEDIA_TOTAL, outcomes=[
        {"state": state, "size": len(raw) if raw is not None else None, "description": description}
        for state, _, raw, description in resources
    ])
    blocks = []
    for row, fields, (_, mime, raw, _) in zip(selected, updates, resources, strict=True):
        row.update(fields)
        if "imageIndex" in fields:
            blocks.append({"type": "image", "mimeType": mime, "data": base64.b64encode(raw).decode("ascii")})
    return result, blocks
