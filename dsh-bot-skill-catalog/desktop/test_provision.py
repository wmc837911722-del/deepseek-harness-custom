import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

from provision import BINDING, ProvisionError, provision


class Harness:
    def __init__(self):
        self.bots = [{"id": "bot-dispatcher", "handle": "atlas", "role": "primary"}]
        self.teams = []
        self.writes = []
        self.cut_after_team = False

    def __call__(self, route, payload=None):
        if route == "state":
            return deepcopy({"bots": self.bots, "teams": self.teams, "primaryId": "bot-dispatcher"})
        self.writes.append(route)
        if route == "save":
            bot = {**payload["bot"], "id": "bot-new-operator", "sessionId": None, "status": "offline"}
            self.bots.append(bot)
            return {"ok": True, "bot": deepcopy(bot)}
        if route == "teams/create":
            assert payload["members"] == [payload["lead"]] == ["bot-new-operator"]
            bot = next(bot for bot in self.bots if bot["id"] == payload["lead"])
            team = {"id": "team-information-technology", "name": {"zh": payload["name"]}, "custom": True}
            self.teams.append(team)
            bot.update({"team": team["id"], "lead": True})
            if self.cut_after_team:
                raise TimeoutError("fixture lost response after writing team")
            return {"ok": True, "team": deepcopy(team)}
        raise AssertionError(f"Unexpected route {route}")


class ProvisionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)
        self.api = Harness()

    def test_create_exact_head_and_repeat_without_writes(self):
        result = provision(self.api, self.cache)
        self.assertEqual(result["handle"], "computer-operator")
        self.assertEqual(result["name"], "桌面操作负责人")
        self.assertEqual(result["role"], "bot")
        self.assertEqual(result["lead"], True)
        self.assertIsNone(result["model"])
        self.assertEqual(result["apps"], [])
        self.assertIsNone(result["sessionId"])
        self.assertEqual(self.api.teams[0]["name"]["zh"], "信息技术部")
        binding = self.cache / BINDING
        self.assertEqual(json.loads(binding.read_text()), {"version": 1, "botId": result["id"]})
        self.assertEqual(binding.stat().st_mode & 0o777, 0o600)
        custom = {"provider": "custom", "model": "chosen", "reasoningEffort": "low"}
        self.api.bots[-1].update(bio="由本人更新", model=deepcopy(custom))
        reused = provision(self.api, self.cache)
        self.assertEqual(reused["bio"], "由本人更新")
        self.assertEqual(reused["model"], custom)
        self.assertEqual(self.api.writes, ["save", "teams/create"])
        self.assertEqual(self.api.bots[0], {"id": "bot-dispatcher", "handle": "atlas", "role": "primary"})

    def test_rejects_unowned_same_handle_without_touching_roster(self):
        self.api.bots.append({"id": "bot-unrelated", "handle": "computer-operator", "name": "桌面操作负责人"})
        with self.assertRaises(ProvisionError):
            provision(self.api, self.cache)
        self.assertEqual(self.api.writes, [])
        self.assertFalse((self.cache / BINDING).exists())

    def test_rejects_preexisting_department_without_touching_roster(self):
        self.api.teams.append({"id": "user-team", "name": {"zh": "信息技术部"}, "custom": True})
        with self.assertRaises(ProvisionError):
            provision(self.api, self.cache)
        self.assertEqual(self.api.writes, [])

    def test_recovers_only_journaled_bot_when_team_response_is_lost(self):
        self.api.cut_after_team = True
        with self.assertRaises(TimeoutError):
            provision(self.api, self.cache)
        self.assertFalse((self.cache / BINDING).exists())
        self.api.bots[-1]["model"] = {"provider": "alternate", "model": "different"}
        recovered = provision(self.api, self.cache)
        self.assertEqual(recovered["id"], "bot-new-operator")
        self.assertEqual(recovered["model"], {"provider": "alternate", "model": "different"})
        self.assertEqual(self.api.writes, ["save", "teams/create"])

    def test_recovery_still_checks_apps_and_session(self):
        self.api.cut_after_team = True
        with self.assertRaises(TimeoutError):
            provision(self.api, self.cache)
        bot = self.api.bots[-1]
        for field, changed in (("apps", [{"name": "other"}]), ("sessionId", "active"), ("persona", "other")):
            original = bot[field]
            bot[field] = changed
            with self.subTest(field=field), self.assertRaises(ProvisionError):
                provision(self.api, self.cache)
            bot[field] = original
        self.assertFalse((self.cache / BINDING).exists())
        self.assertEqual(self.api.writes, ["save", "teams/create"])

    def test_does_not_rebind_after_exact_bound_identity_is_removed(self):
        provision(self.api, self.cache)
        self.api.bots[-1]["id"] = "bot-lookalike"
        with self.assertRaises(ProvisionError):
            provision(self.api, self.cache)
        self.assertEqual(self.api.writes, ["save", "teams/create"])

    def test_rejects_insecure_or_symlinked_binding(self):
        binding = self.cache / BINDING
        target = self.cache / "candidate"
        target.write_text('{"version":1,"botId":"bot-unrelated"}')
        binding.symlink_to(target)
        with self.assertRaises(ProvisionError):
            provision(self.api, self.cache)
        binding.unlink()
        target.rename(binding)
        binding.chmod(0o644)
        with self.assertRaises(ProvisionError):
            provision(self.api, self.cache)
        self.assertEqual(self.api.writes, [])


if __name__ == "__main__":
    unittest.main()
