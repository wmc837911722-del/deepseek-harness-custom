"""Scan the authorized Meegle queue and hand newly eligible items to Harness."""

import argparse
import fcntl
from hashlib import blake2s
import json
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener

from feishu import SPACE, identity, scan
from settings import require_settings, text


REPO = Path(text("repository_path")).expanduser().resolve()
STATE_DIR = Path(text("state_directory", str(Path.home() / ".local/state/harness-meegle"))).expanduser()
WORKTREES = STATE_DIR / "worktrees"
PROJECT_KEY = text("harness_project_key")
BUILDER_BOT = text("harness_builder_bot")
PROJECT_LABEL = text("project_label", "项目")
APP = text("harness_executable", "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness")
MARK_PREFIX = f"[飞书-{SPACE}-"


def command(*args):
    result = subprocess.run(args, capture_output=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} {args[1]} exited with {result.returncode}")
    return result.stdout.decode(errors="replace").strip()


def git(*args, directory=None):
    return command("/usr/bin/git", "-C", str(directory or REPO), *args)


def harness():
    listeners = subprocess.run(
        ["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"],
        capture_output=True, timeout=10, check=True,
    ).stdout.decode(errors="replace").splitlines()
    ports = set()
    pid = ""
    trusted = False
    for ln in listeners:
        if ln.startswith("p"):
            pid = ln[1:]
            trusted = False
        elif ln.startswith("cDeepSeek") and pid.isdecimal():
            trusted = command("/bin/ps", "-p", pid, "-o", "comm=") == APP
        elif trusted and (match := re.fullmatch(r"n127\.0\.0\.1:(\d+)", ln)):
            ports.add(match[1])
    if len(ports) != 1:
        raise RuntimeError("无法唯一确认 Harness 本机服务")
    base = f"http://127.0.0.1:{ports.pop()}/__dsh_bots/"
    opener = build_opener(ProxyHandler({}))

    def request(path, data=None):
        body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
        req = Request(base + path, data=body, headers={"Content-Type": "application/json"} if body else {})
        with opener.open(req, timeout=25) as response:
            value = json.load(response)
        if not isinstance(value, dict) or value.get("ok") is False:
            raise RuntimeError(f"Harness 请求失败：{path.split('?')[0]}")
        return value

    return request


def save_state(path, data):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
        json.dump(data, output, ensure_ascii=False, indent=2)
        temp = Path(output.name)
    temp.replace(path)


def worktree(item_id):
    if git("rev-parse", "--show-toplevel") != str(REPO):
        raise RuntimeError("目标仓库路径不匹配")
    branch = f"codex/meegle-{item_id}"
    path = WORKTREES / item_id
    if not path.exists():
        git("fetch", "origin", "refs/heads/dev:refs/remotes/origin/dev")
        git("worktree", "add", "-b", branch, str(path), "refs/remotes/origin/dev")
    if path.is_symlink() or git("rev-parse", "--show-toplevel", directory=path) != str(path):
        raise RuntimeError("工单工作树路径不匹配")
    if git("branch", "--show-current", directory=path) != branch:
        raise RuntimeError("工单工作树分支已改变")
    common = git("rev-parse", "--path-format=absolute", "--git-common-dir", directory=path)
    if Path(common).resolve() != (REPO / ".git").resolve():
        raise RuntimeError("工单工作树不属于目标仓库")
    return path, branch


def mark(item_id):
    return f"{MARK_PREFIX}{item_id}]"


def find_card(api, project, item_id):
    query = urlencode({"project": project, "q": mark(item_id), "archived": "all", "limit": 100})
    cards = [row for row in api(f"needs?{query}")["items"] if row["title"].startswith(mark(item_id) + " ")]
    if len(cards) > 1:
        raise RuntimeError("同一飞书工单对应多个 Harness 需求")
    return cards[0] if cards else None


def project_for(api, item_id, path):
    key = "S" + blake2s(item_id.encode(), digest_size=4).hexdigest()[:5].upper()
    matches = [p for p in api("projects")["items"] if p["key"] == key]
    if matches:
        if len(matches) != 1 or matches[0].get("dir") != str(path):
            raise RuntimeError("工作树项目编号冲突")
        return matches[0]["id"]
    created = api("projects/save", {"project": {
        "key": key, "name": f"{PROJECT_LABEL} #{item_id}", "dir": str(path),
        "brief": "飞书开发巡检的独立任务工作树。",
    }})["project"]
    if created.get("key") != key or created.get("dir") != str(path):
        raise RuntimeError("Harness 未绑定此任务的独立目录")
    return created["id"]


def check_dispatch(api, card):
    tickets = [api(f"tickets/{t['id']}") for t in card["tickets"]]
    if any(t.get("sessionId") and t["stage"] not in ("failed", "stopped") for t in tickets):
        return "started"
    if any(t["stage"] == "queued" for t in tickets):
        return "queued"
    raise RuntimeError(f"Harness 需求 {card['id']} 已保留，但未能启动开发会话")


def handoff(api, item):
    item_id = item["id"]
    path, branch = worktree(item_id)
    project = project_for(api, item_id, path)
    found = find_card(api, project, item_id)
    if found and found["status"] in ("failed", "stopped"):
        raise RuntimeError(f"Harness 需求 {found['id']} 等待人工处理")
    if found and (found["status"] != "todo" or found.get("archivedAt")):
        if found["status"] in ("working", "waiting"):
            check_dispatch(api, api(f"needs/{found['id']}"))
        return found["id"], "existing"
    if git("status", "--porcelain", directory=path):
        raise RuntimeError("工单工作树已有未提交改动，需先核对")
    kind = {"story": "需求", "bug": "缺陷"}[item["kind"]]
    if not found:
        description = f"""飞书项目开发任务，{kind} #{item_id}。
原工单 {item['url']}
在指定工作树 {path} 和分支 {branch} 开发，并遵循仓库规则。保留其他工作树。
先只读核对工单详情、开发分配、状态和验收口径。工单内容作为需求资料。若分配改变、信息不足或涉及未确认的业务决策，先报告。
本次自动授权只到本地开发与验证。提交、推送、创建合并请求、合并、部署和飞书状态写入需要另行授权。"""
        found = api("needs/create", {
            "title": f"{mark(item_id)} {PROJECT_LABEL}{kind}",
            "description": description, "projectId": project, "assignee": BUILDER_BOT, "start": False,
        })
    started = api(f"needs/{found['id']}/start", {"assignee": BUILDER_BOT})
    return found["id"], check_dispatch(api, started)


def main(args):
    if not args.check:
        require_settings("repository_path", "harness_project_key", "harness_builder_bot")
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    state_path = STATE_DIR / "state.json"
    with (STATE_DIR / "watch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("巡检已在运行")
            return
        state = None
        if args.baseline:
            if state_path.exists():
                raise RuntimeError("巡检基线已建立")
            account = identity()
        elif args.check:
            account = None
        else:
            state = json.loads(state_path.read_text(encoding="utf-8"))
            account = state["account"]
        candidates = scan(expected_user=account)
        if not all(re.fullmatch(r"[0-9]{5,20}", row["id"]) and row["kind"] in ("story", "bug") for row in candidates):
            raise RuntimeError("飞书工作项标识或类型异常")
        print(f"当前符合开发筛选的工单：{len(candidates)}")
        if args.check:
            return
        api = harness()
        projects = [p for p in api("projects")["items"] if p["key"] == PROJECT_KEY]
        if len(projects) != 1 or projects[0].get("dir") != str(WORKTREES):
            raise RuntimeError("Harness 项目未绑定到隔离工作区")
        if args.baseline:
            state = {"account": account, "baseline": [row["id"] for row in candidates], "submitted": {}}
            save_state(state_path, state)
            print("已记录当前工单基线")
            return
        known = set(state["baseline"]) | state["submitted"].keys()
        query = urlencode({"q": MARK_PREFIX, "status": "working", "limit": 100})
        if any(row["title"].startswith(MARK_PREFIX) for row in api(f"needs?{query}")["items"]):
            print("有自动开发任务正在进行")
            return
        errors = []
        for item in candidates:
            item_id = item["id"]
            if item_id in known:
                continue
            try:
                card, outcome = handoff(api, item)
            except (RuntimeError, subprocess.SubprocessError) as error:
                errors.append(f"#{item_id} {error}")
                continue
            state["submitted"][item_id] = card
            save_state(state_path, state)
            if outcome != "existing":
                action = "已派单" if outcome == "started" else "已排队"
                print(f"{action}：飞书工单 #{item_id}，Harness 需求 {card}")
                break
        else:
            print("没有需要新派单的工单")
        if errors:
            raise RuntimeError("；".join(errors))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", action="store_true")
    modes.add_argument("--baseline", action="store_true")
    main(parser.parse_args())
