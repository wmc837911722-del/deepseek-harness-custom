import io
import json
import unittest
from unittest.mock import patch

import secretary


class ContextMediaTest(unittest.TestCase):
    def test_mcp_images_match_each_message_even_after_a_decode_failure(self):
        images = [{"type": "image", "mimeType": "image/png", "data": s} for s in ("AA==", "AQ==")]
        record = {"messages": [{"imageIndex": 1}, {"messageType": "text"}, {"imageIndex": 2}]}
        request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                   "params": {"name": "recent_wechat_chat", "arguments": {"limit": 10}}}
        with patch("secretary.read_chat_with_media", return_value=(record, images)) as read, \
                patch("secretary.normalize_image", side_effect=[(None, "图片无法解码"), (images[1], "静态图片")]), \
                patch("sys.argv", ["secretary.py", "context", "a" * 32]), \
                patch("sys.stdin", io.StringIO(json.dumps(request) + "\n")), \
                patch("sys.stdout", new_callable=io.StringIO) as out:
            secretary.main()
        read.assert_called_once_with("a" * 32, 10, include_images=True, photo_ref=None, media_kind=None,
                                     transcribe_voice=None)
        result = json.loads(out.getvalue())["result"]["content"]
        self.assertEqual(result[1:], [images[1]])
        rows = json.loads(result[0]["text"])["messages"]
        self.assertNotIn("imageIndex", rows[0])
        self.assertEqual(rows[0]["visualState"], "unavailable")
        self.assertEqual(rows[2]["imageIndex"], 1)
        self.assertEqual(rows[2]["visualDescription"], "静态图片")

    def test_tool_rejects_contact_overrides_and_ambiguous_selection(self):
        for args in ({"contact_id": "b"*32}, {"include_images": 1}, {"photo_ref": ""},
                     {"include_images": False, "photo_ref": "ref"}, {"url": "https://example.invalid"}):
            with self.subTest(args=args), self.assertRaises(secretary.SecretaryError):
                secretary.chat_content("a" * 32, args)

    def test_duplicate_or_out_of_range_media_references_stop_before_decoding(self):
        for indices in ((1,1),(-1,), (2,), (0,)):
            record = {"messages":[{"imageIndex":n} for n in indices]}
            with (patch("secretary.read_chat_with_media", return_value=(record, [{}])),
                  patch("secretary.normalize_image") as decode,
                  self.assertRaisesRegex(secretary.SecretaryError, "编号不一致")):
                secretary.chat_content("a" * 32, {})
            decode.assert_not_called()
