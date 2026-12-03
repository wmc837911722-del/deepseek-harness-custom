import io
import json
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import secretary
import wechat
from test_wechat import message_ref


CONTACT = "a" * 32
NOW = int(time.time()) - 10


def voice(number, **fields):
    return {"messageRef": message_ref("a", str(number)), "messageType": "voice", "timestamp": NOW * 1000,
            "direction": "to_target" if number % 2 else "from_target", **fields}


def response(rows):
    return {"status": "completed", "target": {"type": "user", "displayName": "示例"},
            "scope": {"kind": "contact", "conversationCount": 1}, "messages": rows}


class VoiceTest(unittest.TestCase):
    def test_normal_read_matches_each_result_by_reference_and_reuses_existing_text(self):
        rows = [voice(4), voice(3), voice(2, voiceTranscript="已有转写"),
                voice(1, messageType="text", text="普通消息")]
        def request(path, payload):
            if path == "query/messages":
                self.assertEqual(payload["scope"]["conversationId"], CONTACT)
                return response(rows)
            refs = payload["messageRefs"]
            self.assertEqual(refs, [rows[0]["messageRef"], rows[1]["messageRef"]])
            self.assertNotIn("force", payload)
            return {"status": "completed", "items": [
                {"messageRef": refs[1], "state": "pending", "code": "still_processing"},
                {"messageRef": message_ref("b", "4"), "state": "transcribed", "transcript": "其他会话"},
                {"messageRef": refs[0], "state": "transcribed", "transcript": " 新转写 "}]}
        with patch("wechat._request", side_effect=request):
            blocks = secretary.chat_content(CONTACT, {})
        self.assertEqual(len(blocks), 1)
        self.assertNotIn("其他会话", blocks[0]["text"])
        messages = json.loads(blocks[0]["text"])["messages"]
        self.assertEqual(messages[0]["text"], "普通消息")
        self.assertEqual(messages[1]["voiceTranscript"], "已有转写")
        self.assertEqual(messages[2]["voiceTranscriptCode"], "still_processing")
        self.assertTrue(messages[2]["isSender"])
        self.assertEqual(messages[3]["voiceTranscript"], "新转写")
        self.assertFalse(messages[3]["isSender"])

    def test_scope_and_targeted_retry_with_same_second_messages(self):
        target, other = voice(1), voice(2)
        ref = target["messageRef"]
        with patch("wechat._request", side_effect=[response([other, target]), {
                "status": "completed", "items": [{"messageRef": ref, "state": "transcribed", "transcript": "示例"}]}]) as req:
            block = secretary.chat_content(CONTACT, {"media_ref": f"{NOW}.{ref}", "include_images": False,
                                                     "transcribe_voice": True})[0]
            chat = json.loads(block["text"])
            self.assertEqual(len(chat["messages"]), 1)
            self.assertEqual(chat["messages"][0]["voiceTranscript"], "示例")
            self.assertEqual(req.call_args.args[1]["messageRefs"], [ref])
        with patch("wechat._request") as req:
            with self.assertRaises(wechat.WeChatError):
                wechat.read_chat_with_media(CONTACT, 2, photo_ref=f'{NOW}.{message_ref("b", "1")}')
            req.assert_not_called()

    def test_metadata_opt_out_and_voice_filter(self):
        for opts in ({"include_images": False}, {"transcribe_voice": False},
                     {"media_kind": "voice", "transcribe_voice": False}):
            with patch("wechat._request", return_value=response([voice(1)])) as req:
                secretary.chat_content(CONTACT, opts)
                self.assertEqual(req.call_count, 1)
        for args in ({"media_kind": "voice", "include_images": False}, {"transcribe_voice": True, "include_images": False}):
            with patch("wechat._request", side_effect=[response([voice(1)]), {"status":"voice_model_not_ready"}]) as req:
                block = secretary.chat_content(CONTACT, args)[0]
                if "media_kind" in args:
                    self.assertEqual(req.call_args_list[0].args[1]["messageTypes"], ["voice"])
                self.assertIn("voice_model_not_ready", block["text"])
        with self.assertRaises(secretary.SecretaryError):
            secretary.chat_content(CONTACT, {"transcribe_voice": "false"})

    def test_failures_and_ambiguous_replies_preserve_other_messages(self):
        ref = voice(1)["messageRef"]
        rows = [voice(3, voiceTranscriptState="failed"), voice(2, messageType="text", text="普通消息"), voice(1)]
        outcomes = [
            ({"status": "completed", "items": [{"messageRef": ref, "state": "transcribed", "transcript": "A"}]*2},
             "unverified_result"),
            ({"status": "completed", "items": [{"messageRef": ref, "state": "transcribed", "transcript": " "}]},
             "unverified_result"),
            ({"status": "completed", "items": [{"messageRef": ref, "state": "failed", "code": "recognition_timeout"}]},
             "recognition_timeout"),
            (wechat.WeChatError("本地失败"), "service_unavailable"),
            ({"status": "busy"}, "busy"),
        ]
        for outcome, code in outcomes:
            with self.subTest(code=code), patch("wechat._request", side_effect=[response(rows), outcome]):
                chat, _ = wechat.read_chat_with_media(CONTACT, 3)
                messages = chat["messages"]
                self.assertEqual(messages[0]["voiceTranscriptCode"], code)
                self.assertNotIn("voiceTranscript", messages[0])
                self.assertEqual(messages[1]["text"], "普通消息")
                self.assertEqual(messages[2]["voiceTranscriptCode"], "previously_failed")

    def test_large_batches_go_newest_first_and_share_wait_budget(self):
        rows = [voice(i) for i in range(50, 0, -1)]
        batches = []
        def request(path, payload):
            if path == "query/messages":
                return response(rows)
            batches.append(payload)
            return {"status": "completed", "items": [{"messageRef": ref, "state": "pending"} for ref in payload["messageRefs"]]}
        with patch("wechat._request", side_effect=request), patch("wechat.time.monotonic", side_effect=[1, 1, 7, 10]):
            result, _ = wechat.read_chat_with_media(CONTACT, 50)
        self.assertEqual([len(batch["messageRefs"]) for batch in batches], [20, 20, 10])
        self.assertEqual([ref for batch in batches for ref in batch["messageRefs"]], [r["messageRef"] for r in rows])
        self.assertEqual([batch["waitMs"] for batch in batches], [7000, 1000, 0])
        self.assertTrue(all(r["voiceTranscriptCode"] == "still_processing" for r in result["messages"]))

    def test_real_http_error_envelopes(self):
        for status, code in ((503, "voice_model_not_ready"), (429, "busy")):
            error = HTTPError("http://127.0.0.1", status, "", {}, io.BytesIO(json.dumps({"status": code}).encode()))
            with patch("wechat._credential", return_value="fixture"), patch("wechat.build_opener") as opener:
                opener.return_value.open.side_effect = error
                self.assertEqual(wechat._request("query/voice-transcribe", {})["status"], code)
        with patch("wechat._credential", return_value="fixture"), patch("wechat.build_opener") as opener:
            opener.return_value.open.side_effect = URLError("offline")
            with self.assertRaises(wechat.WeChatError):
                wechat._request("query/voice-transcribe", {})
