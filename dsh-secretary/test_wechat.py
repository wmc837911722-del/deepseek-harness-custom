import base64
import json
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from wechat import WeChatError, read_chat, resolve_contact


def contact(key: str, nickname: str, **fields) -> dict:
    return {
        "md5": key * 32,
        "m_nsUsrName": f"wxid_fixture_{key}",
        "m_nsNickName": nickname,
        "type": "user",
        **fields,
    }


def message_ref(key: str, message_id: str) -> str:
    value = json.dumps({"c": key * 32, "m": message_id}).encode()
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


class WeChatTests(unittest.TestCase):
    @patch("wechat._request")
    def test_exact_alias_resolves_only_one_private_contact(self, request):
        match = contact("a", "示例姓名", remark="示例甲", wechatId="fixture_a")
        request.return_value = {"contacts": [
            match,
            match,
            contact("b", "示例甲同学"),
            contact("c", "示例甲", type="group"),
            contact("d", "示例甲", isOfficialAccount=True),
            contact("e", "示例甲", m_nsUsrName="Unknown_fixture"),
        ]}
        self.assertEqual(resolve_contact("  示例甲  "), {"id": "a" * 32, "name": "示例甲"})
        path, = request.call_args.args
        self.assertEqual(parse_qs(urlsplit(path).query), {"filter": ["示例甲"], "type": ["user"]})

    @patch("wechat._request")
    def test_duplicate_names_fail_closed_but_exact_wechat_id_works(self, request):
        request.return_value = {"contacts": [
            contact("a", "示例甲", wechatId="fixture_a"),
            contact("b", "示例甲", wechatId="fixture_b"),
        ]}
        with self.assertRaisesRegex(WeChatError, "完全同名") as ambiguous:
            resolve_contact("示例甲")
        self.assertNotIn("fixture_b", str(ambiguous.exception))
        self.assertEqual(resolve_contact("ＦＩＸＴＵＲＥ＿Ｂ")["id"], "b" * 32)
        with self.assertRaisesRegex(WeChatError, "没有找到完全匹配"):
            resolve_contact("示例")

    @patch("wechat._request")
    def test_chat_query_is_scoped_bounded_and_preserves_speakers(self, request):
        request.return_value = {
            "status": "completed",
            "scope": {"kind": "contact", "conversationCount": 1},
            "target": {"type": "user", "displayName": "示例甲"},
            "messages": [
                {"messageRef": message_ref("a", "2"), "direction": "from_target", "timestamp": 2, "messageType": "voice",
                 "voiceTranscript": "示例回复", "attachment": {"url": "https://example.invalid/fixture"}},
                {"messageRef": message_ref("a", "1"), "direction": "to_target", "timestamp": 1,
                 "messageType": "image", "imageOcrText": "示例图片"},
            ],
        }
        result = read_chat("A" * 32, 3)
        path, payload = request.call_args.args
        self.assertEqual(path, "query/messages")
        self.assertEqual(payload["scope"], {"kind": "contact", "conversationId": "a" * 32})
        self.assertEqual(payload["order"], "desc")
        self.assertEqual(payload["limit"], 3)
        self.assertNotIn("target", payload)
        time_range = payload["timeRange"]
        self.assertEqual(time_range["kind"], "absolute")
        self.assertEqual(time_range["endTime"] - time_range["startTime"], 90 * 24 * 60 * 60)
        self.assertEqual(result["count"], 2)
        self.assertEqual([message["isSender"] for message in result["messages"]], [True, False])
        self.assertEqual(result["messages"][0]["imageOcrText"], "示例图片")
        self.assertEqual(result["messages"][1]["voiceTranscript"], "示例回复")
        self.assertNotIn("attachment", result["messages"][1])

    @patch("wechat._request")
    def test_chat_rejects_unverified_scope_or_bad_arguments(self, request):
        with self.assertRaises(WeChatError):
            read_chat("unverified nickname", 5)
        with self.assertRaises(WeChatError):
            read_chat("a" * 32, 51)
        request.assert_not_called()
        request.return_value = {
            "status": "completed",
            "scope": {"kind": "all", "conversationCount": 2},
            "target": {"type": "user", "displayName": "示例甲"},
            "messages": [],
        }
        with self.assertRaisesRegex(WeChatError, "专属单聊"):
            read_chat("a" * 32, 5)

    @patch("wechat._request")
    def test_chat_rejects_a_message_from_different_contact(self, request):
        request.return_value = {
            "status": "completed",
            "scope": {"kind": "contact", "conversationCount": 1},
            "target": {"type": "user", "displayName": "示例甲"},
            "messages": [
                {"messageRef": message_ref("b", "99"), "direction": "from_target", "text": "示例敏感文本"},
            ],
        }
        with self.assertRaisesRegex(WeChatError, "无法核对归属") as mismatch:
            read_chat("a" * 32, 5)
        self.assertNotIn("敏感文本", str(mismatch.exception))


if __name__ == "__main__":
    unittest.main()
