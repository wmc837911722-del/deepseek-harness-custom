import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import secretary
from secretary import TRACEMEMO_SKILL_DIR, WECHAT_POLICY_PATH, SecretaryError, ensure_bot


class SecretaryTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        for key in ("HARNESS_SECRETARY_PROVIDER", "HARNESS_SECRETARY_MODEL", "HARNESS_SECRETARY_REASONING"):
            os.environ.pop(key, None)
        self.team = {"id": "secretary", "name": {"zh": "联系人助理"}}
        self.bots = [{"id": "lead", "handle": "secretary-coordinator", "team": self.team["id"], "lead": True,
                      "apps": [secretary.app("provision")]}]
        self.saved = []
        cache = tempfile.TemporaryDirectory()
        self.addCleanup(cache.cleanup)
        self.lock = Path(cache.name) / "lock"

    def api(self, path, payload=None):
        if path == "state":
            return {"bots": self.bots, "teams": [self.team]}
        if path == "save":
            bot = {**payload["bot"], "id": f"test-{len(self.saved)}"}
            self.bots.append(bot)
            self.saved.append(bot)
            return {"ok": True, "bot": bot}
        self.fail(f"Unexpected route: {path}")

    def resolve(self, display_name, account_id):
        with patch("secretary.resolve_contact", return_value={"name": display_name, "id": account_id}):
            return ensure_bot(display_name, self.api, self.lock)

    def test_aliases_reuse_account_and_other_account_gets_distinct_bot(self):
        first = self.resolve("甲", "wxid_fixture_1")
        renamed = self.resolve("旧备注", "wxid_fixture_1")
        different = self.resolve("甲", "wxid_fixture_2")
        self.assertTrue(first["created"])
        self.assertEqual(first["name"], "联系人助理 · 甲")
        self.assertFalse(renamed["created"])
        self.assertEqual(first["handle"], renamed["handle"])
        self.assertNotEqual(first["handle"], different["handle"])
        self.assertEqual([bot["model"] for bot in self.saved], [None, None])
        for bot in self.saved:
            skills = {item["name"]: item for item in bot["skills"]}
            self.assertEqual(set(skills), {secretary.GUIDANCE_SKILL_NAME, "tracememo-reader"})
            self.assertTrue(all(item["enabled"] and item["linked"] for item in skills.values()))
            self.assertEqual(skills["tracememo-reader"]["dir"], str(TRACEMEMO_SKILL_DIR))
            self.assertIn(f"{bot['handle']}-tracememo-reader", bot["persona"])
            self.assertTrue(bot["persona"].endswith(WECHAT_POLICY_PATH.read_text().strip()))

    def test_explicit_model_and_optional_effort_apply_only_on_creation(self):
        os.environ.update(HARNESS_SECRETARY_PROVIDER=" alternate ", HARNESS_SECRETARY_MODEL=" selected ")
        self.resolve("甲", "wxid_fixture_1")
        selected = {"provider": "alternate", "model": "selected"}
        self.assertEqual(self.saved[0]["model"], selected)
        os.environ["HARNESS_SECRETARY_REASONING"] = " low "
        self.resolve("乙", "wxid_fixture_2")
        self.assertEqual(self.saved[1]["model"], {**selected, "reasoningEffort": "low"})
        self.saved[0]["model"] = {"provider": "custom", "model": "changed", "reasoningEffort": "medium"}
        self.assertFalse(self.resolve("甲", "wxid_fixture_1")["created"])
        self.assertEqual(self.saved[0]["model"], {"provider": "custom", "model": "changed", "reasoningEffort": "medium"})
        self.assertEqual(len(self.saved), 2)

    def test_incomplete_model_override_blocks_creation_but_never_reuse(self):
        self.resolve("甲", "wxid_fixture_1")
        for key in ("HARNESS_SECRETARY_PROVIDER", "HARNESS_SECRETARY_MODEL", "HARNESS_SECRETARY_REASONING"):
            with self.subTest(key=key), patch.dict(os.environ, {key: "only"}):
                self.assertFalse(self.resolve("甲", "wxid_fixture_1")["created"])
                with self.assertRaisesRegex(SecretaryError, "HARNESS_SECRETARY_PROVIDER"):
                    self.resolve("乙", "wxid_fixture_2")
        self.assertEqual(len(self.saved), 1)
        self.assertIsNone(self.saved[0]["model"])

    def test_explicit_model_accepts_store_limits(self):
        value = "𠮷" * 100
        effort = "a9_-" * 8
        os.environ.update(HARNESS_SECRETARY_PROVIDER=value, HARNESS_SECRETARY_MODEL=value,
                          HARNESS_SECRETARY_REASONING=effort)
        self.resolve("甲", "wxid_fixture_1")
        self.assertEqual(self.saved[0]["model"], {"provider": value, "model": value, "reasoningEffort": effort})

    def test_invalid_override_blocks_save_but_not_reuse(self):
        self.resolve("甲", "wxid_fixture_1")
        os.environ.update(HARNESS_SECRETARY_PROVIDER="provider", HARNESS_SECRETARY_MODEL="model")
        too_long = "𠮷" * 100 + "x"
        for key, value in (("PROVIDER", too_long), ("MODEL", too_long), ("REASONING", "a" * 33),
                           ("REASONING", "HIGH"), ("REASONING", "bad.value"), ("REASONING", "高")):
            with self.subTest(key=key, value=value), patch.dict(os.environ, {f"HARNESS_SECRETARY_{key}": value}):
                self.assertFalse(self.resolve("甲", "wxid_fixture_1")["created"])
                with self.assertRaisesRegex(SecretaryError, "UTF-16|HARNESS_SECRETARY_REASONING"):
                    self.resolve("乙", "wxid_fixture_2")
        self.assertEqual(len(self.saved), 1)

    def test_explicit_model_must_be_confirmed_on_creation(self):
        os.environ.update(HARNESS_SECRETARY_PROVIDER="provider", HARNESS_SECRETARY_MODEL="selected",
                          HARNESS_SECRETARY_REASONING="low")
        for index, field in enumerate(("provider", "model", "reasoningEffort", None)):
            def save_mismatch(path, payload=None):
                result = self.api(path, payload)
                if path == "save":
                    if field is None:
                        del result["bot"]["model"]
                    else:
                        result["bot"]["model"][field] = "different"
                return result

            contact = {"name": "甲", "id": f"wxid_fixture_{index}"}
            with self.subTest(field=field), patch("secretary.resolve_contact", return_value=contact):
                with self.assertRaisesRegex(SecretaryError, "模型配置与新建时指定的配置不一致"):
                    ensure_bot("甲", save_mismatch, self.lock)
                self.assertFalse(ensure_bot("甲", self.api, self.lock)["created"])
        self.assertEqual(len(self.saved), 4)

    def test_uses_existing_department_after_display_name_changes(self):
        self.team["name"] = {"zh": "改名后的助理团队"}
        created = self.resolve("甲", "wxid_fixture_1")
        self.assertTrue(created["created"])
        self.assertEqual(self.saved[0]["team"], self.team["id"])
        self.assertIn("替用户给微信联系人拟稿时，使用双方实际的称呼", self.saved[0]["persona"])

    def test_does_not_take_over_same_handle_for_unbound_existing_bot(self):
        self.resolve("甲", "wxid_fixture_1")
        self.saved[0]["apps"] = []
        with self.assertRaises(SecretaryError):
            self.resolve("甲", "wxid_fixture_1")
        self.assertEqual(len(self.saved), 1)

    def test_new_formal_office_head_with_provision_app_can_reuse_and_create_contact_bots(self):
        existing = self.resolve("甲", "wxid_fixture_1")
        old_head = self.bots[0]
        old_head["lead"] = False
        replacement = {"id": "successor", "handle": "office-manager", "team": self.team["id"], "lead": True,
                       "apps": [secretary.app("provision")], "persona": "自定义职责。"}
        self.bots.append(replacement)
        self.team["name"] = {"zh": "总裁办公室"}
        self.assertEqual(secretary.coordinator_team(self.api("state")), self.team["id"])
        self.assertEqual(self.resolve("另一个备注", "wxid_fixture_1")["handle"], existing["handle"])
        self.assertTrue(self.resolve("乙", "wxid_fixture_2")["created"])
        updates = secretary.reply_persona_updates(self.api("state"))
        self.assertEqual(set(updates), {replacement["id"]})
        self.assertIn("原样转报", updates[replacement["id"]])
        self.assertTrue(updates[replacement["id"]].startswith(replacement["persona"]))

    def test_new_head_does_not_get_contact_provision_from_name_or_other_departments(self):
        self.resolve("甲", "wxid_fixture_1")
        self.bots[0]["lead"] = False
        replacement = {"id": "successor", "handle": "office-manager", "name": "联系人助理主任",
                       "team": self.team["id"], "lead": True, "apps": []}
        other_head = {"id": "other", "handle": "other-manager", "name": "联系人助理主任",
                      "team": "research", "lead": True, "apps": [secretary.app("provision")]}
        self.bots.extend([replacement, other_head])
        state = {**self.api("state"), "teams": [self.team, {"id": "research", "name": {"zh": "研发部"}}]}
        with self.assertRaises(SecretaryError):
            secretary.coordinator_team(state)
        replacement["apps"] = [secretary.app("provision")]
        self.assertEqual(secretary.coordinator_team(state), self.team["id"])

    def test_moved_contacts_cannot_implicitly_reassign_the_established_office(self):
        self.resolve("甲", "wxid_fixture_1")
        self.saved[0]["team"] = "research"
        other_head = {"id": "other", "handle": "other-manager", "team": "research", "lead": True,
                      "apps": [secretary.app("provision")]}
        self.bots.append(other_head)
        state = {**self.api("state"), "teams": [self.team, {"id": "research", "name": {"zh": "研发部"}}]}
        with self.assertRaises(SecretaryError):
            secretary.coordinator_team(state)

    def test_new_assistant_does_not_report_success_if_trace_reader_was_not_saved(self):
        def saves_without_reader(path, payload=None):
            result = self.api(path, payload)
            if path == "save":
                result["bot"]["skills"] = [s for s in result["bot"]["skills"] if s["name"] != "tracememo-reader"]
            return result

        with patch("secretary.resolve_contact", return_value={"name": "甲", "id": "wxid_fixture_1"}):
            with self.assertRaisesRegex(SecretaryError, "tracememo-reader"):
                ensure_bot("甲", saves_without_reader, self.lock)

    def test_reuse_rejects_a_disabled_or_wrong_trace_reader_without_recreating_the_bot(self):
        self.resolve("甲", "wxid_fixture_1")
        reader = next(s for s in self.saved[0]["skills"] if s["name"] == "tracememo-reader")
        for delta in ({"enabled": False}, {"dir": str(self.lock.parent)}, {"linked": False}):
            with self.subTest(delta=delta), patch.dict(reader, delta), self.assertRaisesRegex(SecretaryError, "tracememo-reader"):
                self.resolve("另一个备注", "wxid_fixture_1")
        self.assertEqual(len(self.saved), 1)

    def test_new_assistant_anchors_reply_to_the_latest_exchange(self):
        self.resolve("甲", "wxid_fixture_1")
        persona = self.saved[0]["persona"]
        self.assertIn("最新一轮实际在聊什么", persona)
        self.assertIn("已经接过的旧话题", persona)
        self.assertIn("先给一句可直接复制的草稿", persona)
        self.assertIn("本轮已自动预读的技能无需重复调用", persona)
        self.assertTrue(persona.endswith(WECHAT_POLICY_PATH.read_text().strip()))

    def test_saved_persona_update_preserves_scope_and_custom_text(self):
        self.resolve("甲", "wxid_fixture_1")
        assistant = self.saved[0]
        assistant["persona"] = "用户自定义的助理规则。"
        lead = self.bots[0]
        lead["persona"] = "用户自定义的协调规则。"
        unbound = {**assistant, "id": "unbound", "apps": []}
        duplicate = {**assistant, "id": "unrelated", "handle": "unrelated"}
        other_team = {**assistant, "id": "office", "team": "other"}
        state = {**self.api("state"), "bots": [lead, assistant, unbound, duplicate, other_team]}

        changes = secretary.reply_persona_updates(state)
        self.assertEqual(set(changes), {lead["id"], assistant["id"]})
        self.assertTrue(changes[lead["id"]].startswith(lead["persona"]))
        self.assertIn("原样转报", changes[lead["id"]])
        self.assertTrue(changes[assistant["id"]].startswith(assistant["persona"]))
        self.assertIn("最新一轮实际在聊什么", changes[assistant["id"]])
        self.assertEqual(assistant["persona"], "用户自定义的助理规则。")
        for bot in (lead, assistant):
            bot["persona"] = changes[bot["id"]]
        self.assertEqual(secretary.reply_persona_updates(state), {})

    def test_duplicate_handle_rejected_even_when_first_matches(self):
        self.resolve("甲", "wxid_fixture_1")
        self.bots.append({**self.saved[0], "id":"duplicate"})
        with self.assertRaisesRegex(SecretaryError, "同标识"):
            self.resolve("甲", "wxid_fixture_1")
        self.assertEqual(len(self.saved), 1)

    def test_long_name_fits_the_harness_utf16_limit(self):
        self.resolve("🌕" * 50, "wxid_fixture_1")
        name = self.saved[0]["name"]
        self.assertLessEqual(len(name.encode("utf-16-le")), 120)
        self.assertTrue(name.endswith("🌕"))
