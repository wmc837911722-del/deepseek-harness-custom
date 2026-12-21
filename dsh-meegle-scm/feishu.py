"""Read-only discovery for the configured part of a Meegle project."""

from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator
from pathlib import Path
from os.path import expanduser

from rust_core import rust_call
from settings import require_settings, strings, text

HOST = text("meegle_host").lower().rstrip(".")
PROJECT = text("project_id")
SPACE = text("project_slug")
SCM_PLAN = text("plan_id")
SCM_VERSIONS = strings("version_ids")
BUG_TYPE = text("bug_type_id")
BUG_OWNER = text("bug_owner_role_id")
BUG_ROLE_NAME = text("bug_owner_role_name", "处理人")
BUG_OWNER_COLUMN = text("bug_owner_mql_column", "__处理人")
BUG_READY = text("bug_ready_status", "待修复")
DEVELOPMENT_NODES = strings("development_nodes")
REPO_SURFACES = strings("repository_surfaces")
STORY_PLAN = text("story_plan_field")
STORY_VERSION = text("story_version_field")
STORY_SURFACE = text("story_surface_field")
BUG_VERSION = text("bug_version_field")
BUG_SURFACE = text("bug_surface_field")
NODE = expanduser(text("node_path", "node"))
CLI = Path(text("meegle_cli")).expanduser()


def _meegle(*arguments: str) -> dict:
    operation = " ".join(arguments[:2])
    try:
        result = subprocess.run(
            [str(NODE), str(CLI), *arguments, "--format", "json"],
            capture_output=True,
            timeout=40,
            check=False,
        )
        # Meegle numeric identifiers may occupy 24 decimal digits. Preserve
        # their exact text through the JSON boundary when they exceed u64.
        response = json.loads(result.stdout, parse_int=lambda n: n if len(n) > 19 else int(n)) if not result.returncode else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        raise RuntimeError(f"Meegle 查询失败 ({operation})") from None
    if result.returncode:
        raise RuntimeError(f"Meegle 查询失败 ({operation})")
    if not isinstance(response, dict) or response.get("error"):
        raise RuntimeError(f"Meegle 查询返回异常 ({operation})")
    return response


_SCOPE = {
    "host": HOST, "space": SPACE, "project": PROJECT, "plan": SCM_PLAN, "versions": sorted(SCM_VERSIONS),
    "bugType": BUG_TYPE, "owner": BUG_OWNER, "ownerName": BUG_ROLE_NAME,
    "ownerColumn": BUG_OWNER_COLUMN, "ready": BUG_READY,
    "nodes": sorted(DEVELOPMENT_NODES), "surfaces": sorted(REPO_SURFACES),
    "storyFields": {"plan": STORY_PLAN, "version": STORY_VERSION, "surface": STORY_SURFACE},
    "bugFields": {"version": BUG_VERSION, "surface": BUG_SURFACE},
}


def policy(operation, **args):
    try:
        return rust_call("tools.meegle." + operation, {"config": _SCOPE, **args})
    except ValueError as error:
        raise RuntimeError(str(error)) from None


def identity(expected_user: str | None = None) -> str:
    """Check the live auth scope before querying any work items."""
    require_settings(
        "meegle_host", "meegle_cli", "project_id", "project_slug", "plan_id", "version_ids",
        "bug_type_id", "bug_owner_role_id", "development_nodes", "repository_surfaces",
        "story_plan_field", "story_version_field", "story_surface_field", "bug_version_field", "bug_surface_field",
    )
    policy("validate")
    auth = _meegle("auth", "status")
    policy("auth", auth={"authenticated": auth.get("authenticated"), "host": auth.get("host")})
    return policy("identity", user=_meegle("user", "me").get("user_key"), expected=expected_user)


def _todos() -> Iterator[dict]:
    seen = []
    cursor = None
    for number in range(1, 501):
        page = _meegle("mywork", "todo", "--action", "todo", "--page-num", str(number))
        plan = policy("todos", page=page, number=number, seen=seen, cursor=cursor)
        yield from plan["items"]
        if not plan["more"]:
            return
        cursor = plan["cursor"]
        seen.append(plan["signature"])
    raise RuntimeError("飞书个人待办页数超过查询上限")


def _detail(item: str, *keys: str) -> dict:
    return _meegle(
        "workitem", "get", "--project-key", PROJECT, "--work-item-id", item,
        "--fields", json.dumps(keys, ensure_ascii=False),
    )


def _story(todo: dict, user: str) -> dict | None:
    item = todo["item"]
    detail = _detail(item, STORY_PLAN, STORY_VERSION, STORY_SURFACE)
    source = policy("story", **todo, detail=detail)
    if not source:
        return None
    workflow = _meegle(
        "workflow", "get-node", "--project-key", PROJECT, "--work-item-id", item,
        "--node-id-list", json.dumps([source["node"]], ensure_ascii=False), "--page-num", "1",
    )
    return policy("workflow", workflow=workflow, source=source, user=user)


def _pending_bug_ids(user: str) -> list[str]:
    work = ("--project-key", PROJECT, "--work-item-type", BUG_TYPE)
    roles = _meegle("workitem", "meta-roles", *work)
    fields = _meegle("workitem", "meta-fields", *work, "--field-keys", '["work_item_status"]')
    query = policy("bugQuery", user=user, roles=roles, fields=fields)
    arguments = ("workitem", "query", "--project-key", PROJECT)
    first = _meegle(*arguments, "--mql", query)
    scope = policy("group", first=first)
    if not scope:
        return []
    ids = []
    for number in range(1, scope["pages"] + 1):
        page = first if number == 1 else _meegle(
            *arguments, "--session-id", first["session_id"], "--group-pagination-list",
            json.dumps([{"group_id": scope["group"], "page_num": number}]),
        )
        ids.extend(policy("page", scope=scope, page=page))
    return policy("ids", scope=scope, ids=ids)


def scan(expected_user: str | None = None) -> list[dict]:
    """Return eligible candidates. Refuse to scan under a different account."""
    user = identity(expected_user)
    found = {}
    for todo in _todos():
        if candidate := _story(todo, user):
            found[candidate["id"]] = candidate
    for item in _pending_bug_ids(user):
        detail = _detail(item, BUG_VERSION, BUG_SURFACE)
        if candidate := policy("bug", item=item, user=user, detail=detail):
            found[item] = candidate
    return list(found.values())
