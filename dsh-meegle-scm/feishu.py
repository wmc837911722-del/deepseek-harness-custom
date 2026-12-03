"""Read-only discovery for the configured part of a Meegle project."""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path
from os.path import expanduser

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
        response = json.loads(result.stdout) if not result.returncode else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        raise RuntimeError(f"Meegle 查询失败 ({operation})") from None
    if result.returncode:
        raise RuntimeError(f"Meegle 查询失败 ({operation})")
    if not isinstance(response, dict) or response.get("error"):
        raise RuntimeError(f"Meegle 查询返回异常 ({operation})")
    return response


def _id(value: object) -> str:
    if isinstance(value, (int, str)) and re.fullmatch(r"[0-9]{1,24}", str(value)):
        return str(value)
    return ""


def identity() -> str:
    """Check the live auth scope and return the current account's stable key."""
    require_settings(
        "meegle_host", "meegle_cli", "project_id", "project_slug", "plan_id", "version_ids",
        "bug_type_id", "bug_owner_role_id", "development_nodes", "repository_surfaces",
        "story_plan_field", "story_version_field", "story_surface_field", "bug_version_field", "bug_surface_field",
    )
    if not re.fullmatch(r"[a-z0-9.-]+", HOST) or not re.fullmatch(r"[A-Za-z0-9_-]+", SPACE):
        raise RuntimeError("Meegle host or project slug is invalid")
    if not all(re.fullmatch(r"[A-Za-z0-9_-]+", value) for value in (PROJECT, BUG_TYPE)):
        raise RuntimeError("Meegle project or bug type ID is invalid")
    if not re.fullmatch(r"\w+", BUG_OWNER_COLUMN) or any(char in BUG_READY for char in ("'", "\\", "\r", "\n")):
        raise RuntimeError("Meegle query scope contains unsupported characters")
    auth = _meegle("auth", "status")
    host = (auth.get("host") or "").lower().rstrip(".")
    if auth.get("authenticated") is not True or host != HOST:
        raise RuntimeError("飞书项目登录失效或站点不符")
    user = _id(_meegle("user", "me").get("user_key"))
    if not user:
        raise RuntimeError("飞书项目未返回当前账号标识")
    return user


def _todos() -> Iterator[dict]:
    seen = set()
    for index in range(1, 501):
        response = _meegle("mywork", "todo", "--action", "todo", "--page-num", str(index))
        rows = response["list"] or []
        if not rows:
            return
        signature = json.dumps(rows, sort_keys=True, ensure_ascii=False)
        if signature in seen:
            raise RuntimeError("飞书个人待办分页重复")
        seen.add(signature)
        yield from rows
        if index * 50 >= response["total"]:
            return
    raise RuntimeError("飞书个人待办页数超过查询上限")


def _scope_fields(item: str, *keys: str) -> tuple[dict, dict]:
    detail = _meegle(
        "workitem", "get", "--project-key", PROJECT, "--work-item-id", item,
        "--fields", json.dumps(keys, ensure_ascii=False),
    )
    info = detail["work_item_attribute"]
    if _id(info.get("work_item_id")) != item or (info.get("owned_project") or {}).get("key") != PROJECT:
        raise RuntimeError("飞书工作项回读与配置的项目不符")
    return info, {
        field["key"]: field["value"] for field in detail.get("work_item_fields", [])
    }


def _related_ids(value: object) -> set[str]:
    if value is None:
        return set()
    records = value if isinstance(value, list) else [value]
    return {_id(row.get("id")) if isinstance(row, dict) else "" for row in records}


def _owns(people: list, user: str) -> bool:
    return any(
        _id((p.get("user_key") or p.get("key")) if isinstance(p, dict) else p) == user
        for p in people
    )


def _repo_surfaces(fields: dict, key: str) -> bool:
    ends = fields.get(key) or []
    return bool(ends) and all(
        isinstance(end, dict) and end.get("label") in REPO_SURFACES for end in ends
    )


def _candidate(item: str, kind: str, title: object, stage: str, signal: str) -> dict:
    safe_title = " ".join(title.split())[:180] if isinstance(title, str) else ""
    if not safe_title:
        raise RuntimeError("飞书工单缺少标题")
    path = "story" if kind == "story" else "bugs"
    return {
        "id": item,
        "kind": kind,
        "title": safe_title,
        "stage": stage,
        "url": f"https://{HOST}/{SPACE}/{path}/detail/{item}",
        "signal": signal,
    }


def _story(todo: dict, user: str) -> dict | None:
    work = todo.get("work_item_info") or {}
    node = (todo.get("node_info") or {}).get("node_name")
    item = _id(work.get("work_item_id"))
    if todo.get("project_key") != PROJECT or work.get("work_item_type_key") != "story":
        return None
    if not item or node not in DEVELOPMENT_NODES:
        return None
    info, fields = _scope_fields(item, STORY_PLAN, STORY_VERSION, STORY_SURFACE)
    if (info.get("work_item_type") or {}).get("key") != "story":
        return None
    plan = _related_ids(fields.get(STORY_PLAN))
    version = _related_ids(fields.get(STORY_VERSION))
    if plan - {SCM_PLAN} or version - SCM_VERSIONS or not (plan or version):
        return None
    if not _repo_surfaces(fields, STORY_SURFACE):
        return None
    detail = _meegle(
        "workflow", "get-node", "--project-key", PROJECT, "--work-item-id", item,
        "--node-id-list", json.dumps([node], ensure_ascii=False), "--page-num", "1",
    )
    for match in detail.get("list") or []:
        basic = match["basic"]
        owners = (match.get("assignees") or {}).get("owners") or []
        if basic.get("name") == node and basic.get("status") == "doing" and _owns(owners, user):
            return _candidate(item, "story", info.get("work_item_name"), node, "本人负责的开发节点")
    return None


def _pending_bug_ids(user: str) -> Iterator[str]:
    work = ("--project-key", PROJECT, "--work-item-type", BUG_TYPE)
    roles = _meegle("workitem", "meta-roles", *work)
    if not any(r.get("role_id") == BUG_OWNER and r.get("role_name") == BUG_ROLE_NAME for r in roles["list"]):
        raise RuntimeError("缺陷处理人角色未匹配")
    fields = _meegle("workitem", "meta-fields", *work, "--field-keys", '["work_item_status"]')
    if not any(
        f.get("field_key") == "work_item_status"
        and any(o.get("option_name") == BUG_READY for o in f.get("option") or [])
        for f in fields["list"]
    ):
        raise RuntimeError("缺陷待修复状态未匹配")
    query = (
        f"SELECT `work_item_id` FROM `{PROJECT}`.`{BUG_TYPE}` "
        f"WHERE array_contains(`{BUG_OWNER_COLUMN}`, '<id:{user}>') "
        f"AND `work_item_status` = '{BUG_READY}'"
    )
    arguments = ("workitem", "query", "--project-key", PROJECT)
    first = _meegle(*arguments, "--mql", query)
    groups = first["list"] or []
    if not groups:
        return
    if len(groups) != 1 or len(groups[0]["group_infos"]) != 1:
        raise RuntimeError("飞书缺陷查询返回意外分组")
    group = str(groups[0]["group_infos"][0]["group_id"])
    count = groups[0]["count"]
    pages = (count + 49) // 50
    if pages > 500:
        raise RuntimeError("飞书缺陷候选结果超过查询上限")
    seen = set()
    for number in range(1, pages + 1):
        page = first if number == 1 else _meegle(
            *arguments, "--session-id", first["session_id"], "--group-pagination-list",
            json.dumps([{"group_id": group, "page_num": number}]),
        )
        for row in page["data"][group]:
            item = next(
                (_id(field["value"]["long_value"]) for field in row["moql_field_list"]
                 if field.get("key") == "work_item_id"),
                "",
            )
            if not item or item in seen:
                raise RuntimeError("飞书缺陷分页包含无效或重复编号")
            seen.add(item)
            yield item
    if len(seen) != count:
        raise RuntimeError("飞书缺陷分页结果不完整")


def _bug(item: str, user: str) -> dict | None:
    info, fields = _scope_fields(item, BUG_VERSION, BUG_SURFACE)
    if (info.get("work_item_type") or {}).get("key") != BUG_TYPE:
        return None
    if (info.get("work_item_status") or {}).get("name") != BUG_READY:
        return None
    roles = info.get("role_members") or []
    if not any(role.get("key") == BUG_OWNER and _owns(role.get("members") or [], user) for role in roles):
        return None
    version = _related_ids(fields.get(BUG_VERSION))
    if not version or version - SCM_VERSIONS:
        return None
    if not _repo_surfaces(fields, BUG_SURFACE):
        return None
    return _candidate(item, "bug", info.get("work_item_name"), BUG_READY, "本人是缺陷处理人，当前待修复")


def scan(expected_user: str | None = None) -> list[dict]:
    """Return eligible candidates. Refuse to scan under a different account."""
    user = identity()
    if expected_user is not None and user != expected_user:
        raise RuntimeError("飞书项目当前登录账号与巡检绑定账号不符")
    found = {}
    for todo in _todos():
        if candidate := _story(todo, user):
            found[candidate["id"]] = candidate
    for item in _pending_bug_ids(user):
        if candidate := _bug(item, user):
            found[item] = candidate
    return list(found.values())
