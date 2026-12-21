import base64
import hashlib
import http.client
from io import BytesIO
import ssl
from urllib.error import HTTPError, URLError
import json
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import wechat


CONTACT = "a" * 32
TALKER = "wxid_fixture_1"
NOW = int(time.time()) - 10
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=")
GIF = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
CDN = "http://wxapp.tc.qq.com/275/20304/stodownload?filekey=fixture"
LOCAL = "/api/v1/media/image%3A" + "1" * 64


def item(id, kind):
    reference = base64.urlsafe_b64encode(json.dumps({"c": CONTACT, "m": id}).encode()).decode().rstrip("=")
    return {"messageRef": reference, "messageType": kind, "direction": "from_target", "timestamp": NOW * 1000}


def record(id, kind):
    result = {"sessionId": TALKER, "id": id, "type": "图片" if kind == "image" else "表情包",
              "isSender": False, "createTime": NOW}
    if kind == "image":
        result["media"] = {"type": "image", "available": True, "url": LOCAL}
    else:
        result["contentData"] = {"type": "sticker", "md5": hashlib.md5(GIF).hexdigest(), "url": CDN}
    return result


class MediaTests(unittest.TestCase):
    @patch("wechat._VIDEO_SUPPORTED", True)
    def test_damaged_account_lookup_leaves_other_media_and_text_available(self):
        self.query = [item("3", "video"), item("2", "image"), item("1", "text")]
        self.chat = [dict(record("3", "image"), type="视频"), record("2", "image")]

        def endpoint(path, payload=None):
            result = self.request(path, payload)
            if payload and payload.get("direction") == "to_target":
                result["messages"] = [None]
            return result

        with patch("wechat._request", side_effect=endpoint), patch("wechat._image_bytes", return_value=PNG):
            result, blocks = wechat.read_chat_with_media(CONTACT, 5)
        text, photo, video = result["messages"]
        self.assertEqual(text["messageType"], "text")
        self.assertEqual(photo["imageIndex"], 1)
        self.assertEqual(len(blocks), 1)
        self.assertEqual(video["visualState"], "video_account_unverified")
        self.assertNotIn("imageIndex", video)

    def test_unsupported_history_video_uses_no_cache_or_account_probe_and_keeps_all_images(self):
        self.query = [item("6", "video"), dict(item("5", "file"), attachment={"name":"fixture.mp4"}),
                      item("4", "image"), item("3", "image"), item("2", "image"),
                      dict(item("1", "text"), text="fixture text")]
        self.chat = [record(i,"image") for i in ("2","3","4")]
        with (patch("wechat._VIDEO_SUPPORTED", False), patch("wechat._account_for_video") as account,
              patch("wechat.read_video_source") as source, patch("wechat.video_preview") as decode):
            rows, blocks, fetch = self.run_read()
        account.assert_not_called()
        source.assert_not_called()
        decode.assert_not_called()
        self.assertEqual(rows[0]["text"], "fixture text")
        self.assertEqual(len(blocks), 3)
        self.assertEqual(fetch.call_count, 3)
        for row in rows[-2:]:
            self.assertEqual(row["timestamp"], NOW * 1000)
            self.assertEqual(row["visualState"], "video_source_platform_unsupported")
            self.assertIn("未读取", row["visualDescription"])
            self.assertNotIn("imageIndex", row)

    def test_filter_does_not_hide_native_video_behind_a_more_recent_document(self):
        pdf = dict(item("2", "file"), attachment={"name": "fixture.pdf"})
        movie = dict(item("3", "file"), attachment={"name": "fixture.MP4"})
        movie["timestamp"] += 1000

        def endpoint(path, payload):
            self.assertEqual(path, "query/messages")
            result = self.request(path, payload)
            result["messages"] = [pdf, movie] if payload["messageTypes"] == ["file"] else [item("1", "video")]
            return result

        with patch("wechat._request", side_effect=endpoint), patch("wechat.read_video_source") as fetch:
            result, blocks = wechat.read_chat_with_media(CONTACT, 2, media_kind="video", include_images=False)
        self.assertEqual([row["messageType"] for row in result["messages"]], ["video", "file"])
        self.assertTrue(all(row.get("mediaRef") for row in result["messages"]))
        self.assertTrue(result["messages"][1]["videoFile"])
        self.assertEqual(blocks, [])
        fetch.assert_not_called()

    def setUp(self):
        self.query = [item("2","sticker"), item("1","image")]
        self.chat = [record("1","image"), record("2","sticker")]
        self.identity = {"md5": CONTACT, "m_nsUsrName": TALKER, "type": "user"}

    def request(self, path, payload=None):
        if path == "query/messages":
            return {"status": "completed", "scope": {"kind": "contact", "conversationCount": 1},
                    "target": {"type":"user", "displayName":"Fixture"}, "messages": self.query}
        params = parse_qs(urlsplit(path).query)
        self.assertEqual(urlsplit(path).path, "chatlog")
        self.assertEqual(params["talker"], [CONTACT])
        self.assertEqual(params["startTime"], [str(NOW)])
        self.assertEqual(params["endTime"], [str(NOW)])
        return {"contact":self.identity, "messages": self.chat}

    def run_read(self, **options):
        with patch("wechat._request", side_effect=self.request), patch("wechat._image_bytes", side_effect=lambda url, **kw: GIF if url.startswith("https://") else PNG) as fetch:
            data, blocks = wechat.read_chat_with_media(CONTACT, 10, **options)
        return data["messages"], blocks, fetch

    def test_photo_and_sticker_become_ordered_real_image_blocks(self):
        rows, imgs, fetch = self.run_read()
        self.assertEqual([r["imageIndex"] for r in rows], [2,1])
        self.assertEqual(imgs,[{"type":"image","mimeType":t,"data":base64.b64encode(b).decode()} for t,b in (("image/gif",GIF),("image/png", PNG))])
        self.assertEqual(fetch.call_count,2)
        dated = rows[0]["photoRef"]
        rows, imgs, _ = self.run_read(photo_ref=dated)
        self.assertEqual(len(rows),1)
        self.assertEqual(imgs[0]["mimeType"],"image/png")
        self.assertEqual(len(imgs),1)

    def test_unavailable_missing_and_unreadable_leave_original_messages(self):
        self.chat[0].pop("media")
        self.chat[1]["contentData"]["md5"] = "2"*32
        rows, imgs, _ = self.run_read()
        self.assertEqual(len(rows),2)
        self.assertEqual(imgs,[])
        self.assertTrue(all(r.get("visualState") and "imageIndex" not in r for r in rows))

    def test_contact_message_and_media_destinations_are_verified(self):
        for edit in ("contact", "talker", "local_url", "cdn_url", "ambiguous", "direction"):
            with self.subTest(edit=edit):
                self.setUp()
                if edit=="contact": self.identity["md5"]="b"*32
                if edit=="talker": self.chat[0]["sessionId"]="wrong"
                if edit=="local_url": self.chat[0]["media"]["url"]="https://other.invalid/img"
                if edit=="cdn_url": self.chat[1]["contentData"]["url"]="https://wxapp.tc.qq.com.evil.invalid/275/20304/stodownload?filekey=fixture"
                if edit=="ambiguous": self.chat.append(self.chat[0].copy())
                if edit=="direction": self.chat[0]["isSender"]=True
                rows, imgs, fetch = self.run_read()
                self.assertLessEqual(len(imgs), 0 if edit=="contact" else 1)
                self.assertLessEqual(fetch.call_count, 0 if edit=="contact" else 1)

    def test_expired_local_media_is_resolved_again_with_same_contact_and_message(self):
        self.query = [item("1", "image")]
        refreshed = "/api/v1/media/image%3A" + "2"*64
        requests = []
        def endpoint(path, payload=None):
            if path != "query/messages":
                requests.append(path)
                if len(requests) > 1:
                    self.chat[0]["media"]["url"] = refreshed
            return self.request(path, payload)
        def download(url, *, local):
            self.assertTrue(local)
            if url != refreshed:
                raise wechat._Unavailable("local_media_not_found")
            return PNG
        with patch("wechat._request", side_effect=endpoint), patch("wechat._image_bytes", side_effect=download):
            _, imgs = wechat.read_chat_with_media(CONTACT, 10)
        self.assertEqual(len(imgs), 1)
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0], requests[1])
        with patch("wechat._request",side_effect=self.request) as query, patch("wechat._image_bytes",side_effect=wechat._Unavailable("local_media_not_found")):
            meta, imgs = wechat.read_chat_with_media(CONTACT,10)
        self.assertEqual(query.call_count, 3)
        self.assertEqual(imgs, [])
        self.assertEqual(meta["messages"][0]["visualState"], "local_media_missing")

    def test_network_reader_caps_data_and_sends_authorization_only_to_loopback(self):
        class Response(BytesIO):
            headers = {}
        with patch("wechat.build_opener") as opener, patch("wechat._credential", return_value="fixture") as cred:
            opener.return_value.open.return_value = Response(GIF)
            self.assertEqual(wechat._image_bytes(CDN.replace("http:", "https:"),local=False), GIF)
            req = opener.return_value.open.call_args.args[0]
            self.assertFalse(req.has_header("Authorization"))
            self.assertIsInstance(opener.call_args.args[1], wechat._NoRedirect)
            self.assertEqual(opener.call_args.args[0].proxies, {})
            cred.assert_not_called()
            opener.return_value.open.return_value = Response(PNG)
            with patch("wechat._MAX_MEDIA", 8), self.assertRaisesRegex(wechat._Unavailable,"image_too_large"):
                wechat._image_bytes(LOCAL,local=True)
            req = opener.return_value.open.call_args.args[0]
            self.assertTrue(req.has_header("Authorization"))
            self.assertEqual(urlsplit(req.full_url).netloc, "127.0.0.1:6131")
            bad = HTTPError("http://unused.invalid",404,"not found",{},None)
            opener.return_value.open.side_effect = bad
            with self.assertRaisesRegex(wechat._Unavailable,"local_media_not_found"):
                wechat._image_bytes(LOCAL,local=True)
            opener.return_value.open.side_effect = URLError(ssl.SSLCertVerificationError(1, "fixture"))
            with self.assertRaisesRegex(wechat._Unavailable, "sticker_cdn_tls_unverified"):
                wechat._image_bytes(CDN.replace("http:", "https:"), local=False)

    def test_truncated_chatlog_keeps_chat_text_and_another_groups_photo(self):
        self.query[0]["timestamp"] = (NOW + 1) * 1000
        self.query.append({**item("0", "text"), "text": "fixture text"})
        real_request = wechat._request
        def read(path, payload=None):
            if path == "query/messages" or parse_qs(urlsplit(path).query)["startTime"] == [str(NOW)]:
                return self.request(path, payload)
            return real_request(path, payload)
        with patch("wechat._request", side_effect=read), patch("wechat._credential", return_value="fixture"), patch("wechat.build_opener") as opener, patch("wechat._image_bytes", return_value=PNG):
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.side_effect = http.client.IncompleteRead(b"")
            meta, imgs = wechat.read_chat_with_media(CONTACT, 10)
        self.assertEqual(meta["count"], 3)
        self.assertEqual(meta["messages"][0]["text"], "fixture text")
        self.assertEqual(meta["messages"][1]["visualState"], "attached")
        self.assertEqual(meta["messages"][2]["visualState"], "local_media_unavailable")
        self.assertEqual(imgs[0]["mimeType"], "image/png")

    def test_same_second_group_is_resolved_once_even_with_multiple_message_ids(self):
        with patch("wechat._request", side_effect=self.request) as query, patch("wechat._image_bytes",side_effect=lambda u, **k: GIF if u.startswith("https") else PNG):
            _, imgs = wechat.read_chat_with_media(CONTACT,10)
        self.assertEqual(len(imgs),2)
        self.assertEqual(query.call_count,2)  # query/messages and one chatlog

    def test_explicit_scope_and_resource_budgets(self):
        self.query=[item(str(i),"image") for i in (4,3,2,1)]
        self.chat=[record(str(i),"image") for i in (1,2,3,4)]
        untouched, imgs, fetch=self.run_read(include_images=False)
        self.assertEqual(imgs,[]); fetch.assert_not_called()
        rows, imgs, fetch=self.run_read()
        self.assertEqual(len(imgs),3); self.assertEqual(fetch.call_count,3)
        self.assertNotIn("imageIndex",rows[0])
        with self.assertRaises(wechat.WeChatError):
            wechat.read_chat_with_media("b"*32,1,photo_ref=rows[0]["photoRef"])
        with self.assertRaises(wechat.WeChatError):
            wechat.read_chat_with_media(CONTACT,1,photo_ref="https://example.invalid/")
        with patch("wechat._MAX_MEDIA_TOTAL",len(PNG)*2):
            _,imgs,_=self.run_read()
        self.assertEqual(len(imgs),2)


if __name__=="__main__":
    unittest.main()
