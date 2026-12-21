"""Scan the authorized Meegle queue and hand newly eligible items to Harness."""

import argparse
import os
from hashlib import blake2s
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from feishu import SPACE, identity, policy, scan
from rust_core import harness_ports, locked_file
from settings import require_settings, text


REPO = Path(text("repository_path")).expanduser().resolve()
STATE_DIR = Path(text("state_directory", str(Path.home() / ".local/state/harness-meegle"))).expanduser()
WORKTREES = STATE_DIR / "worktrees"
PROJECT_KEY = text("harness_project_key")
BUILDER_BOT = text("harness_builder_bot")
PROJECT_LABEL = text("project_label", "项目")
APP = text("harness_executable")
MARK_PREFIX = f"[飞书-{SPACE}-"


def decide(op, **args):
    return policy(op, config={"space": SPACE, "label": PROJECT_LABEL, "builder": BUILDER_BOT}, **args)


def command(*args):
    result = subprocess.run(args, capture_output=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} {args[1]} exited with {result.returncode}")
    return result.stdout.decode(errors="replace").strip()


def git(*args, directory=None):
    return command("git.exe" if os.name == "nt" else "/usr/bin/git", "-C", str(directory or REPO), *args)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def harness():
    ports = harness_ports(APP)
    if len(ports) != 1:
        raise RuntimeError("无法唯一确认 Harness 本机服务")
    base = f"http://127.0.0.1:{ports.pop()}/__dsh_bots/"
    opener = build_opener(ProxyHandler({}), NoRedirect())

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


def worktree(item_id, branch):
    if Path(git("rev-parse", "--show-toplevel")) != REPO:
        raise RuntimeError("目标仓库路径不匹配")
    path = WORKTREES / item_id
    if not path.exists():
        git("fetch", "origin", "refs/heads/dev:refs/remotes/origin/dev")
        git("worktree", "add", "-b", branch, str(path), "refs/remotes/origin/dev")
    if (path.is_symlink() or (os.name == "nt" and path.is_junction())
            or Path(git("rev-parse", "--show-toplevel", directory=path)) != path):
        raise RuntimeError("工单工作树路径不匹配")
    if git("branch", "--show-current", directory=path) != branch:
        raise RuntimeError("工单工作树分支已改变")
    common = git("rev-parse", "--path-format=absolute", "--git-common-dir", directory=path)
    if Path(common).resolve() != (REPO / ".git").resolve():
        raise RuntimeError("工单工作树不属于目标仓库")
    return path, branch


def project_for(api, item_id, path):
    key = "S" + blake2s(item_id.encode(), digest_size=4).hexdigest()[:5].upper()
    request = {"key": key, "path": str(path), "item": item_id}
    plan = decide("project", **request, projects=api("projects")["items"])
    if "create" in plan:
        created = api("projects/save", plan["create"])["project"]
        plan = decide("project", **request, projects=[created], created=True)
    return plan["id"]


def check_dispatch(api, card):
    ids = [decide("cardId", id=t.get("id")) for t in card["tickets"]]
    tickets = [api(f"tickets/{ticket}") for ticket in ids]
    return decide("dispatch", id=str(card["id"]), tickets=tickets)


def handoff(api, item):
    item_id = item["id"]
    target = decide("worktree", item=item_id)
    path, branch = worktree(item_id, target["branch"])
    project = project_for(api, item_id, path)
    query = urlencode({"project": project, "q": target["mark"], "archived": "all", "limit": 100})
    found = decide("card", item=item_id, cards=api(f"needs?{query}")["items"])
    if found["action"] == "verify":
        check_dispatch(api, api(f"needs/{found['id']}"))
    if found["action"] in ("verify", "existing"):
        return found["id"], "existing"
    if git("status", "--porcelain", directory=path):
        raise RuntimeError("工单工作树已有未提交改动，需先核对")
    if found["action"] == "create":
        payload = decide("create", item=item, path=str(path), branch=branch, project=project)
        found = api("needs/create", payload)
    card = decide("cardId", id=found.get("id"))
    started = api(f"needs/{card}/start", {"assignee": BUILDER_BOT})
    return card, check_dispatch(api, started)


def main(args):
    if not args.check:
        require_settings("repository_path", "harness_project_key", "harness_builder_bot")
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    state_path = STATE_DIR / "state.json"
    try:
        lock = locked_file(STATE_DIR / "watch.lock", wait=False)
    except BlockingIOError:
        print("巡检已在运行")
        return
    with lock:
        state = None
        if args.baseline:
            if state_path.exists():
                raise RuntimeError("巡检基线已建立")
            account = identity()
        elif args.check:
            account = None
        else:
            state = json.loads(state_path.read_text(encoding="utf-8"))
            account = decide("watchAccount", state=state)
        candidates = scan(expected_user=account)
        count = decide("select", candidates=candidates, mode="check")
        print(f"当前符合开发筛选的工单：{count}")
        if args.check:
            return
        api = harness()
        decide("project", projects=api("projects")["items"], root=True, key=PROJECT_KEY, path=str(WORKTREES))
        if args.baseline:
            state = decide("select", candidates=candidates, account=account, mode="baseline")
            save_state(state_path, state)
            print("已记录当前工单基线")
            return
        query = urlencode({"q": MARK_PREFIX, "status": "working", "limit": 100})
        pending = decide("select", candidates=candidates, working=api(f"needs?{query}")["items"], state=state, mode="run")
        if pending is None:
            print("有自动开发任务正在进行")
            return
        errors = []
        for item in pending:
            item_id = item["id"]
            try:
                card, outcome = handoff(api, item)
            except (RuntimeError, subprocess.SubprocessError) as error:
                errors.append(f"#{item_id} {error}")
                continue
            receipt = decide("recordHandoff", state=state, item=item_id, card=card, outcome=outcome)
            state = receipt["state"]
            save_state(state_path, state)
            if receipt["notice"]:
                print(f"{receipt['notice']}：飞书工单 #{item_id}，Harness 需求 {card}")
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
