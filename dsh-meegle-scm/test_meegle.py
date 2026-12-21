"""Synthetic CLI and Harness responses. No login, repository or server needed."""

import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

with patch.dict(os.environ, {"HARNESS_MEEGLE_CONFIG": str(Path(__file__).with_name("config.example.json"))}):
    import feishu
    import watch


def detail(story=True):
    fields = {
        "example_story_plan": {"id": "10000001"},
        "example_story_version": [{"id": 10000002}],
        "example_story_surface": [{"label": "示例端"}],
    } if story else {
        "example_bug_version": [{"id": "10000002"}],
        "example_bug_surface": [{"label": "示例端"}],
    }
    return {
        "work_item_attribute": {
            "work_item_id": 12345 if story else 67890, "owned_project": {"key": "example_project"},
            "work_item_type": {"key": "story" if story else "example_bug"},
            "work_item_name": " 标题  示例 ", "work_item_status": {"name": "待修复"},
            "role_members": [{"key": "10000003", "members": [{"user_key": 10}]}],
        },
        "work_item_fields": [{"key": k, "value": v} for k, v in fields.items()],
    }


def fixture(*args):
    action = args[:2]
    if action == ("auth", "status"):
        return {"host": "PROJECT.EXAMPLE.INVALID.", "authenticated": True}
    if action == ("user", "me"):
        return {"user_key": 10}
    if action == ("mywork", "todo"):
        return {"total": 1, "list": [{"project_key": "example_project",
            "work_item_info": {"work_item_type_key": "story", "work_item_id": 12345},
            "node_info": {"node_name": "示例开发节点"}}]}
    if action == ("workitem", "get"):
        return detail("12345" in args)
    if action == ("workflow", "get-node"):
        return {"list": [{"basic": {"name": "示例开发节点", "status": "doing"},
            "assignees": {"owners": [{"key": "10"}]}}]}
    if action == ("workitem", "meta-roles"):
        return {"list": [{"role_id": "10000003", "role_name": "处理人"}]}
    if action == ("workitem", "meta-fields"):
        return {"list": [{"field_key": "work_item_status", "option": [{"option_name": "待修复"}]}]}
    if action == ("workitem", "query"):
        assert "'<id:10>'" in args[-1] and "待修复" in args[-1]
        return {"list": [{"group_infos": [{"group_id": 1}], "count": 1}], "data": {"1": [
            {"moql_field_list": [{"key": "work_item_id", "value": {"long_value": 67890}}]}]}}
    raise AssertionError(action)


class Discovery(unittest.TestCase):
    @patch.object(feishu, "_meegle", side_effect=fixture)
    def test_scan_bound_account(self, cli):
        with self.assertRaisesRegex(RuntimeError, "绑定账号不符"):
            feishu.scan("11")
        self.assertEqual(cli.call_count, 2)
        candidates = feishu.scan("10")
        self.assertEqual([(r["id"], r["kind"]) for r in candidates], [("12345", "story"), ("67890", "bug")])
        self.assertEqual(candidates[1]["url"], "https://project.example.invalid/example/bugs/detail/67890")
        self.assertEqual(candidates[0]["title"], "标题 示例")

    def test_foreign_scope(self):
        user = {"user": "10", "item": "67890"}
        for key, value in [
            ("role_members", [{"key": "10000003", "members": ["11"]}]),
            ("work_item_status", {"name": "待测试"}),
            ("work_item_type", {"key": "story"}),
        ]:
            page = detail(False)
            page["work_item_attribute"][key] = value
            self.assertIsNone(feishu.policy("bug", detail=page, **user))
        page = detail(False)
        page["work_item_fields"][0]["value"].append({"id": 99})
        self.assertIsNone(feishu.policy("bug", detail=page, **user))
        page = detail()
        page["work_item_fields"][-1]["value"].append({"label": "别的端"})
        self.assertIsNone(feishu.policy("story", detail=page, item="12345", node="示例开发节点"))
        with self.assertRaisesRegex(RuntimeError, "回读"):
            feishu.policy("story", detail=page, item="67890", node="示例开发节点")

    def test_duplicate_or_incomplete_scan(self):
        page = fixture("mywork", "todo")
        first = feishu.policy("todos", page=page, number=1, seen=[])
        with self.assertRaisesRegex(RuntimeError, "分页重复"):
            feishu.policy("todos", page=page, number=2, seen=[first["signature"]])
        for ids in [["12345", "12345"], ["12345"]]:
            with self.assertRaisesRegex(RuntimeError, "分页"):
                feishu.policy("ids", ids=ids, scope={"count": 2})

    def test_todo_pages_count_all_rows_and_keep_large_identifiers(self):
        todo = fixture("mywork", "todo")["list"][0]
        item_id = 987654321012345678901234
        todo["work_item_info"]["work_item_id"] = item_id
        last = {"list": [todo], "total": 51}
        result = SimpleNamespace(returncode=0, stdout=json.dumps(last).encode())
        with patch.object(feishu.subprocess, "run", return_value=result):
            last = feishu._meegle("mywork", "todo")
        pages = [{"list": [{"project_key": "foreign"}] * 50, "total": 51}, last]
        with patch.object(feishu, "_meegle", side_effect=pages) as cli:
            self.assertEqual(list(feishu._todos()), [{"item": str(item_id), "node": "示例开发节点"}])
            self.assertEqual(cli.call_count, 2)
        with patch.object(feishu, "_meegle", return_value={"list": [], "total": 0}):
            self.assertEqual(list(feishu._todos()), [])

    def test_invalid_config_and_site(self):
        for delta in [{"host": "host/path"}, {"ownerColumn": "bad text"}, {"ready": "'"}]:
            with self.assertRaisesRegex(RuntimeError, "Meegle"):
                feishu.policy("validate", config={**feishu._SCOPE, **delta})
        with self.assertRaisesRegex(RuntimeError, "站点不符"):
            feishu.policy("auth", auth={"authenticated": True, "host": "other.invalid"})


class Watch(unittest.TestCase):
    def test_conflict_and_recovery(self):
        with self.assertRaisesRegex(RuntimeError, "冲突"):
            watch.decide("project", key="k", path="/one", projects=[{"key": "k", "dir": "/other"}])
        card = {"title": "[飞书-example-12345] 需求", "status": "working", "id": "n"}
        self.assertEqual(watch.decide("card", item="12345", cards=[card])["action"], "verify")
        with self.assertRaisesRegex(RuntimeError, "多个"):
            watch.decide("card", item="12345", cards=[card, card])
        with self.assertRaisesRegex(RuntimeError, "人工处理"):
            watch.decide("card", item="12345", cards=[{**card, "status": "failed"}])
        self.assertEqual(watch.decide("dispatch", tickets=[{"stage": "queued"}]), "queued")

    def test_dispatch_request_stays_local(self):
        item = {"id": "12345", "kind": "story", "url": "https://example.invalid/12345"}
        target = watch.decide("worktree", item=item["id"])
        self.assertEqual(target["branch"], "codex/meegle-12345")
        create = watch.decide("create", item=item, path="/fixture", project="p", branch=target["branch"])
        self.assertIs(create["start"], False)
        self.assertEqual(create["assignee"], "@example-builder")
        self.assertIn("本次自动授权只到本地开发与验证", create["description"])

    def test_incomplete_todos_never_write_baseline_or_call_harness(self):
        first = {"total": 55, "list": [{"project_key": "foreign"}] * 50}
        for name, pages in [
            ("null", [{"total": 0, "list": None}]),
            ("object", [{"total": 0, "list": {}}]),
            ("no total", [{"list": []}]),
            ("short first", [{"total": 2, "list": [{}]}]),
            ("overrun", [{"total": 1, "list": [{}, {}]}]),
            ("empty last", [first, {"total": 55, "list": []}]),
            ("short last", [first, {"total": 55, "list": [{}] * 4}]),
            ("changed total", [first, {"total": 54, "list": [{}] * 4}]),
        ]:
            def cli(*args):
                if args[:2] == ("mywork", "todo"):
                    return pages[int(args[-1]) - 1]
                return fixture(*args)

            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                with (patch.object(watch, "STATE_DIR", root), patch.object(watch, "harness") as harness,
                      patch.object(feishu, "_meegle", side_effect=cli)):
                    with self.assertRaisesRegex(RuntimeError, "个人待办"):
                        watch.main(SimpleNamespace(check=False, baseline=True))
                    harness.assert_not_called()
                    self.assertFalse((root / "state.json").exists())

    def test_invalid_bug_groups_never_write_baseline_or_call_harness(self):
        zero = [{"group_infos": [{"group_id": 1}], "count": 0}]
        pages = [{"list": value} for value in (None, {}, False, 0, "")]
        pages.extend([{}, {"list": [], "data": {"1": [{}]}},
                      {"list": zero, "data": {"1": [{}]}}, {"list": zero, "data": {"1": None}}])
        for page in pages:
            def cli(*args):
                return page if args[:2] == ("workitem", "query") else fixture(*args)

            with self.subTest(page=page), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                with (patch.object(watch, "STATE_DIR", root), patch.object(watch, "harness") as harness,
                      patch.object(feishu, "_meegle", side_effect=cli)):
                    with self.assertRaisesRegex(RuntimeError, "飞书缺陷查询"):
                        watch.main(SimpleNamespace(check=False, baseline=True))
                    harness.assert_not_called()
                    self.assertFalse((root / "state.json").exists())

        for page in [{"list": []}, {"list": zero, "data": {"1": []}}]:
            with patch.object(feishu, "_meegle", side_effect=lambda *args:
                              page if args[:2] == ("workitem", "query") else fixture(*args)):
                self.assertEqual(feishu._pending_bug_ids("10"), [])

    def test_invalid_baseline_blocks_every_external_read(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with (patch.object(watch, "STATE_DIR", root), patch.object(watch, "scan") as scan,
                  patch.object(watch, "harness") as api):
                for delta in ({"account": None}, {"baseline": ["12345", "12345"]},
                              {"submitted": {"12345": "n2"}}, {"submitted": {"12346": None}}):
                    state = {"account": "10", "baseline": ["12345"], "submitted": {}, **delta}
                    (root/"state.json").write_text(json.dumps(state))
                    with self.assertRaisesRegex(RuntimeError, "巡检基线异常"):
                        watch.main(SimpleNamespace(check=False, baseline=False))
                    scan.assert_not_called()
                    api.assert_not_called()

    def test_receipts_cannot_repeat_or_override_a_baseline(self):
        state = {"account": "10", "baseline": ["12345"], "submitted": {"12346":"n2"}}
        for item, card, outcome in [("12345","n3","started"),("12346","n3","queued"),
                                    ("12347","../other","started"),("12347","n3","unknown")]:
            with self.assertRaises(RuntimeError):
                watch.decide("recordHandoff", state=state, item=item, card=card, outcome=outcome)
        result = watch.decide("recordHandoff", state=state, item="12347", card="n3", outcome="existing")
        self.assertIsNone(result["notice"])
        self.assertEqual(result["state"]["submitted"], {"12346":"n2","12347":"n3"})

    def test_watch_lock_excludes_concurrent_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with (patch.object(watch, "STATE_DIR", root), patch.object(watch, "scan") as scan,
                  watch.locked_file(root / "watch.lock", wait=False)):
                watch.main(SimpleNamespace(check=True, baseline=False))
                scan.assert_not_called()

    def test_baseline_and_single_handoff(self):
        items = [{"id": str(n), "kind": "bug"} for n in range(12345, 12348)]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            api = lambda path: {"items": [{"key": "EXAMPLE", "dir": str(root)}]} if path == "projects" else {"items": []}
            with (patch.object(watch, "STATE_DIR", root), patch.object(watch, "WORKTREES", root),
                  patch.object(watch, "harness", return_value=api), patch.object(watch, "identity", return_value="10"),
                  patch.object(watch, "scan", side_effect=[items[:1], items, items]),
                  patch.object(watch, "handoff", side_effect=[("n1", "queued"), ("n2", "started")]) as handoff):
                watch.main(SimpleNamespace(check=False, baseline=True))
                self.assertFalse(handoff.called)
                run = SimpleNamespace(check=False, baseline=False)
                watch.main(run)
                handoff.assert_called_once_with(api, items[1])
                watch.main(run)
                self.assertEqual(handoff.call_count, 2)
                state = json.loads((root / "state.json").read_text())
                self.assertEqual(state["submitted"], {"12346": "n1", "12347": "n2"})


if __name__ == "__main__":
    unittest.main()
