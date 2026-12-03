"""Resolve a named contact and read only that verified TraceMemo conversation."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
from pathlib import Path
import re
import ssl
import subprocess
import time
from typing import Any
import unicodedata
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from video_preview import VideoPreviewError, video_preview
from video_source import VideoSourceError, read_video_source


_BASE = "http://127.0.0.1:6131/api/v1/"
_KEYCHAIN = Path.home() / ".local/share/tracememo-reader/keychain"
_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_MESSAGES = 50
_DAYS = 90
_MAX_MEDIA = 8 * 1024 * 1024
_MAX_MEDIA_TOTAL = 12 * 1024 * 1024
_MAX_IMAGES = 3
_VOICE_ROUTE = "query/voice-transcribe"
_VOICE_BATCH_SIZE = 20  # TraceMemo's public per-request limit.
_VOICE_WAIT_SECONDS = 7
_STICKER_HOSTS = {"vweixinf.tc.qq.com", "wxapp.tc.qq.com"}
_CONTACT_ID = re.compile(r"[a-fA-F0-9]{32}")
_ALIAS_FIELDS = ("remark", "m_nsNickName", "wechatNickname", "alias", "wechatId", "wxid", "m_nsUsrName")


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


def _exact(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return unicodedata.normalize("NFKC", value).strip().lower()


def resolve_contact(name: str) -> dict[str, str]:
    query = unicodedata.normalize("NFKC", name).strip() if isinstance(name, str) else ""
    if not query or len(query) > 160 or any(ord(char) < 32 or ord(char) == 127 for char in query):
        raise WeChatError("请提供完整的微信备注、昵称或微信号。")

    params = urlencode({"filter": query, "type": "user"})
    contacts = _request(f"contact?{params}").get("contacts")
    if not isinstance(contacts, list):
        raise WeChatError("TraceMemo 返回了无法识别的联系人结果。")

    matches: dict[str, str] = {}
    for contact in contacts:
        if not isinstance(contact, dict) or contact.get("type") != "user" or contact.get("isOfficialAccount"):
            continue
        contact_id = contact.get("md5")
        username = _exact(contact.get("m_nsUsrName"))
        if not isinstance(contact_id, str) or not _CONTACT_ID.fullmatch(contact_id):
            continue
        if not username or username.startswith(("unknown_", "gh_")) or username.endswith("@chatroom"):
            continue
        if query.lower() in {_exact(contact.get(field)) for field in _ALIAS_FIELDS}:
            display_name = next(
                (contact[field].strip() for field in _ALIAS_FIELDS[:3] if _exact(contact.get(field))),
                query,
            )
            matches[contact_id.lower()] = " ".join(display_name.split())

    if len(matches) != 1:
        if matches:
            raise WeChatError("有多个完全同名的微信联系人，请提供准确微信号或唯一备注。")
        raise WeChatError("没有找到完全匹配的微信单聊联系人，请核对备注、昵称或微信号。")
    contact_id, display_name = next(iter(matches.items()))
    return {"id": contact_id, "name": display_name}


def _message_id(reference: object, contact_id: str) -> str | None:
    try:
        if not isinstance(reference, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,1024}", reference):
            raise ValueError
        padded = reference + "=" * (-len(reference) % 4)
        identity = json.loads(base64.b64decode(padded, altchars=b"-_", validate=True))
        if not isinstance(identity, dict) or identity.get("c") != contact_id:
            raise ValueError
    except ValueError:
        raise WeChatError("TraceMemo 返回了无法核对归属的消息，本次结果已停止读取。") from None

    mid = identity.get("m")
    return str(mid) if type(mid) in (str, int) and mid != "" else None


def _message(row: object, contact_id: str) -> dict[str, Any]:
    if not isinstance(row, dict) or row.get("direction") not in ("to_target", "from_target"):
        raise WeChatError("TraceMemo 返回的消息缺少可核对的说话人。")
    mid = _message_id(row.get("messageRef"), contact_id)
    is_sender = row["direction"] == "to_target"
    result: dict[str, Any] = {"isSender": is_sender}
    for key in (
        "datetime", "sender", "messageType", "text", "imageOcrText", "imageTextState",
        "voiceTranscript", "voiceTranscriptState",
    ):
        if isinstance(row.get(key), str):
            result[key] = row[key]
    if type(row.get("timestamp")) is int and row["timestamp"] > 0:
        result["timestamp"] = row["timestamp"]
        kind = result.get("messageType")
        attachment = row.get("attachment")
        if kind == "file" and isinstance(attachment, dict):
            name = attachment.get("name")
            if isinstance(name, str) and name.lower().endswith((".mp4", ".mov", ".m4v")):
                result["videoFile"] = True
        if kind in ("image", "sticker", "video", "voice") or result.get("videoFile"):
            if mid is not None:
                result["mediaRef"] = f'{_seconds(row["timestamp"])}.{row["messageRef"]}'
                if kind in ("image", "sticker"):
                    result["photoRef"] = result["mediaRef"]
    return result


def _seconds(ts: int) -> int:
    # query/messages reports milliseconds; chatlog createTime and API ranges use Unix seconds.
    return ts // 1000 if ts >= 10**12 else ts


def _query(contact_id: str, limit: int, *, at: int | None = None, message_type=None, direction="any"):
    if not isinstance(contact_id, str) or not _CONTACT_ID.fullmatch(contact_id):
        raise WeChatError("会话标识无效，请先核实微信联系人。")
    if type(limit) is not int or not 1 <= limit <= MAX_MESSAGES:
        raise WeChatError(f"聊天条数请指定为 1 至 {MAX_MESSAGES}。")

    contact_id = contact_id.lower()
    end = int(time.time()) if at is None else at
    start = end - _DAYS * 24 * 60 * 60 if at is None else at
    result = _request("query/messages", {
        "scope": {"kind": "contact", "conversationId": contact_id},
        "timeRange": {"kind": "absolute", "startTime": start, "endTime": end},
        "direction": direction,
        "order": "desc",
        "limit": limit,
        **({"messageTypes": [message_type]} if message_type else {}),
    })
    scope = result.get("scope")
    target = result.get("target")
    rows = result.get("messages")
    if (
        result.get("status") != "completed"
        or not isinstance(scope, dict) or scope.get("kind") != "contact" or scope.get("conversationCount") != 1
        or not isinstance(target, dict) or target.get("type") != "user"
        or not isinstance(rows, list) or len(rows) > limit
    ):
        raise WeChatError("TraceMemo 未能返回可确认的专属单聊结果，请检查联系人和数据状态。")

    return target, rows


def _chat(contact_id: str, limit: int, *, at: int | None = None, reference: str | None = None, message_type=None) -> dict[str, Any]:
    target, rows = _query(contact_id, limit, at=at, message_type=message_type)
    contact_id = contact_id.lower()
    messages = []
    for row in reversed(rows):
        message = _message(row, contact_id)
        if reference is not None and row["messageRef"] != reference:
            continue
        messages.append(message)
    if reference is not None and (len(messages) != 1 or messages[0].get("mediaRef") != f"{at}.{reference}"):
        raise WeChatError("该媒体引用在绑定的会话或时间范围内已无法核实。")

    # The API selects newest first. Chronological evidence is easier to interpret.
    return {
        "contact": {"id": contact_id, "name": target.get("displayName", "")},
        "count": len(messages),
        "rangeDays": _DAYS,
        "messages": messages,
    }


def read_chat(contact_id: str, limit: int) -> dict[str, Any]:
    return _chat(contact_id, limit)


def _fill_voice_transcripts(messages: list[dict]) -> None:
    # Every mediaRef here comes from the verified contact query, including on a targeted reread.
    missing = {}
    for row in reversed(messages):
        if row.get("messageType") != "voice":
            continue
        if row.get("voiceTranscript", "").strip():
            row["voiceTranscriptState"] = "transcribed"
            continue
        if row.get("voiceTranscriptState") == "failed":
            row["voiceTranscriptCode"] = "previously_failed"
            continue
        if "mediaRef" not in row:
            row.update(voiceTranscriptState="unavailable", voiceTranscriptCode="message_unverified")
            continue
        ref = row["mediaRef"].split(".", 1)[1]
        missing.setdefault(ref, []).append(row)

    refs = list(missing)
    deadline = time.monotonic() + _VOICE_WAIT_SECONDS
    service_error = None
    for start in range(0, len(refs), _VOICE_BATCH_SIZE):
        batch = refs[start:start + _VOICE_BATCH_SIZE]
        items = {}
        if service_error is None:
            try:
                result = _request(_VOICE_ROUTE, {
                    "messageRefs": batch,
                    "waitMs": max(0, int((deadline - time.monotonic()) * 1000)),
                })
            except WeChatError:
                result = {}
            status = result.get("status")
            if status == "completed" and isinstance(result.get("items"), list):
                for item in result["items"]:
                    if isinstance(item, dict) and isinstance(ref := item.get("messageRef"), str) and ref in batch:
                        # Conflicting/multiple results for one ref cannot establish its wording.
                        items[ref] = item if ref not in items else {}
            else:
                service_error = status if status in (
                    "busy", "voice_model_not_ready", "voice_transcription_unavailable", "knowledge_unavailable"
                ) else "service_unavailable"
        for ref in batch:
            item = items.get(ref, {})
            state = item.get("state")
            transcript = item.get("transcript")
            if state == "transcribed" and isinstance(transcript, str) and transcript.strip():
                fields = {"voiceTranscriptState": "transcribed", "voiceTranscript": transcript.strip()}
            elif state == "pending":
                fields = {"voiceTranscriptState": "pending", "voiceTranscriptCode": "still_processing"}
            elif state == "failed":
                code = item.get("code")
                if code not in ("previously_failed", "recognition_timeout", "recognition_failed", "cancelled",
                                "voice_model_not_ready", "not_connected", "invalid_message_ref",
                                "message_not_found", "not_voice_message"):
                    code = "recognition_failed"
                fields = {"voiceTranscriptState": "failed", "voiceTranscriptCode": code}
            else:
                fields = {"voiceTranscriptState": "unavailable", "voiceTranscriptCode": service_error or "unverified_result"}
            for row in missing[ref]:
                row.update(fields)


def _recent_videos(cid: str, limit: int) -> dict:
    videos = _chat(cid, limit, message_type="video")
    files = _chat(cid, MAX_MESSAGES, message_type="file")
    candidates = [row for row in videos["messages"] if row.get("messageType") == "video"]
    candidates.extend(row for row in files["messages"] if row.get("videoFile"))
    videos["messages"] = sorted(candidates, key=lambda row: row.get("timestamp", 0))[-limit:]
    videos["count"] = len(videos["messages"])
    if len(files["messages"]) == MAX_MESSAGES:
        videos["fileScanLimit"] = MAX_MESSAGES
    return videos


class _Unavailable(Exception):
    """A public media state; never include signed URLs or raw transport errors."""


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


def _sticker_url(value: object) -> str:
    if not isinstance(value, str) or len(value) > 8192 or not value.isascii() or any(ord(c) <= 32 or ord(c) == 127 for c in value):
        raise _Unavailable("sticker_media_unavailable")
    try:
        u = urlsplit(value)
    except ValueError:
        raise _Unavailable("sticker_media_unavailable") from None
    if (u.scheme not in ("http", "https") or u.netloc not in _STICKER_HOSTS or u.fragment or
            not re.fullmatch(r"/[0-9]{1,5}/[0-9]{1,8}/stodownload", u.path) or not u.query):
        raise _Unavailable("sticker_media_unavailable")
    return urlunsplit(("https", u.netloc, u.path, u.query, ""))


def _photo_resource(row: dict, kind: str) -> tuple[str, bytes]:
    media = row.get("media")
    if isinstance(media, dict) and media.get("available") is True and media.get("type") == "image":
        url = media.get("url")
        if not isinstance(url, str) or not re.fullmatch(r"/api/v1/media/[A-Za-z0-9_-]{1,64}(?:(?:%3[Aa]|:)[A-Za-z0-9_-]{1,128})?", url):
            raise _Unavailable("local_media_unverified")
        raw = _image_bytes(url, local=True)
    elif kind == "sticker":
        data = row.get("contentData")
        if not isinstance(data, dict) or data.get("type") != "sticker" or not re.fullmatch(r"[0-9a-fA-F]{32}", str(data.get("md5", ""))):
            raise _Unavailable("sticker_media_unavailable")
        raw = _image_bytes(_sticker_url(data.get("url")), local=False)
        if hashlib.md5(raw, usedforsecurity=False).hexdigest() != data["md5"].lower():
            raise _Unavailable("sticker_content_unverified")
    else:
        raise _Unavailable("local_media_missing")
    # Some official CDN responses label GIF bytes as image/jpg.
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif raw.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif raw.startswith((b"GIF87a", b"GIF89a")):
        mime = "image/gif"
    elif raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        raise _Unavailable("unsupported_image_data")
    return mime, raw


def _scoped_log(cid: str, timestamp: int) -> tuple[str, list]:
    params = urlencode({"talker": cid, "startTime": timestamp, "endTime": timestamp})
    result = _request("chatlog?" + params)
    contact = result.get("contact")
    if (not isinstance(contact, dict) or contact.get("md5") != cid or contact.get("type") != "user" or
            not isinstance(contact.get("m_nsUsrName"), str) or not contact["m_nsUsrName"]):
        raise _Unavailable("contact_unverified")
    rows = result.get("messages")
    if not isinstance(rows, list):
        raise _Unavailable("message_unverified")
    return contact["m_nsUsrName"], rows


def _verified_row(cid, reference, timestamp, is_sender, log):
    username, rows = log
    mid = _message_id(reference, cid)
    matches = [row for row in rows if isinstance(row, dict) and str(row.get("id", "")) == mid]
    if len(matches) != 1:
        raise _Unavailable("message_unverified")
    row = matches[0]
    if (row.get("sessionId") != username or row.get("createTime") != _seconds(timestamp) or
            row.get("isSender") is not is_sender):
        raise _Unavailable("message_unverified")
    return row


def _account_for_video(cid, row):
    if row.get("isSender") is True:
        return row.get("senderId")
    # TraceMemo's settings select a cache directory. Prove whose account it is using
    # a single outgoing message from the same bound chat before opening that directory.
    _, sent = _query(cid, 1, direction="to_target")
    if len(sent) != 1 or not isinstance(sent[0], dict) or sent[0].get("direction") != "to_target":
        raise _Unavailable("video_account_unverified")
    item = sent[0]
    msg = _message(item, cid)
    if not msg.get("timestamp"):
        raise _Unavailable("video_account_unverified")
    log = _scoped_log(cid, _seconds(msg["timestamp"]))
    return _verified_row(cid, item["messageRef"], msg["timestamp"], True, log).get("senderId")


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
    if row.get("type") not in (("图片", "image") if kind == "image" else ("表情包", "sticker")):
        raise _Unavailable("message_unverified")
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
                state = str(error)
                if state == "local_media_not_found":
                    if attempt == 0:
                        retry.append(row)
                        continue
                    state = "local_media_missing"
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
    if not isinstance(contact_id, str) or not _CONTACT_ID.fullmatch(contact_id):
        raise WeChatError("会话标识无效，请先核实微信联系人。")
    if (type(limit) is not int or not 1 <= limit <= MAX_MESSAGES or type(include_images) is not bool
            or (transcribe_voice is not None and type(transcribe_voice) is not bool)
            or media_kind not in (None, "video", "voice") or (photo_ref is not None and media_kind is not None)):
        raise WeChatError("聊天读取参数无效。")
    cid = contact_id.lower()
    if photo_ref is not None:
        if not isinstance(photo_ref, str) or not (match := re.fullmatch(r"([0-9]{1,11})\.([a-zA-Z0-9_-]{1,1024})", photo_ref)):
            raise WeChatError("媒体引用无效，请使用本会话返回的 mediaRef。")
        ts, reference = int(match[1]), match[2]
        _message_id(reference, cid)
        now = int(time.time())
        if not now - _DAYS * 86400 <= ts <= now:
            raise WeChatError("该媒体超出可读取的时间范围。")
        result = _chat(cid, MAX_MESSAGES, at=ts, reference=reference)
    elif media_kind == "video":
        result = _recent_videos(cid, limit)
    else:
        result = _chat(cid, limit, message_type=media_kind)

    if transcribe_voice is None:
        transcribe_voice = include_images or media_kind == "voice"
    if transcribe_voice:
        _fill_voice_transcripts(result["messages"])

    visual = [row for row in result["messages"] if row.get("messageType") in ("image", "sticker", "video") or row.get("videoFile")]
    for row in visual:
        row["visualState"] = ("not_selected" if include_images else "not_requested") if "mediaRef" in row else "message_unverified"
    if not include_images:
        return result, []
    selected = []
    video_selected = False
    for row in reversed(visual):
        video = row.get("messageType") in ("video", "file")
        if "mediaRef" not in row or (video and video_selected):
            continue
        selected.append(row)
        video_selected |= video
        if len(selected) == _MAX_IMAGES:
            break
    if not selected:
        return result, []
    by_time = {}
    for row in selected:
        by_time.setdefault(_seconds(row["timestamp"]), []).append(row)
    with ThreadPoolExecutor(max_workers=len(by_time)) as pool:
        groups = [pool.submit(_read_visual_group, cid, ts, group) for ts, group in by_time.items()]
        outcomes = {ref: outcome for task in groups for ref, outcome in task.result().items()}
    blocks = []
    total = 0
    for row in selected:
        state, mime, raw, description = outcomes[row["mediaRef"]]
        row["visualState"] = state
        if raw is None:
            if description:
                row["visualDescription"] = description
            continue
        if len(raw) + total > _MAX_MEDIA_TOTAL:
            row["visualState"] = "image_budget_reached"
            continue
        total += len(raw)
        blocks.append({"type": "image", "mimeType": mime, "data": base64.b64encode(raw).decode("ascii")})
        row["imageIndex"] = len(blocks)
        if description:
            row["visualDescription"] = description
    return result, blocks
