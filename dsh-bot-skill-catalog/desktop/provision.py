"""Provision the Desktop Operations lead through the local Harness Bots API."""

import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from rust_core import rust_call


BINDING = "desktop-operator.json"
DRAFT = "desktop-operator.draft.json"


def rule(operation, args):
    try:
        return rust_call("tools.provision." + operation, args)
    except ValueError as error:
        raise ProvisionError(str(error)) from None


class ProvisionError(RuntimeError):
    pass


def private_file(fd):
    info = os.fstat(fd)
    return stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600


@contextlib.contextmanager
def locked(cache):
    info = cache.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise ProvisionError("Harness Bots 缓存目录不可用于保存可信绑定。")
    lock = cache / "desktop-operator.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "rb+"):
        if not private_file(fd):
            raise ProvisionError("桌面操作 Bot 配置锁的权限不正确。")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield


def read_identity(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ProvisionError(f"无法安全读取 {path.name}。") from error
    with os.fdopen(fd, "rb") as file:
        if not private_file(fd):
            raise ProvisionError(f"{path.name} 的权限不正确。")
        try:
            value = json.loads(file.read(4097))
        except (ValueError, UnicodeError) as error:
            raise ProvisionError(f"{path.name} 格式无效。") from error
    return rule("identity", value)


def write_identity(path, bot_id):
    fd, staged = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            os.fchmod(file.fileno(), 0o600)
            json.dump({"version": 1, "botId": bot_id}, file)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        # Publish the complete file without replacing a binding created independently.
        os.link(staged, path)
        dir_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        os.unlink(staged)


def provision(api, cache):
    binding = cache / BINDING
    draft = cache / DRAFT
    with locked(cache):
        state = api("state")
        owner = state.get("primaryId")
        active = read_identity(binding)
        pending = read_identity(draft)
        created_team = None
        for _ in range(3):
            plan = rule("decide", {"state": state, "owner": owner, "binding": active,
                                   "draft": pending, "createdTeam": created_team})
            action = plan["action"]
            if action == "done":
                if plan["bind"]:
                    write_identity(binding, pending)
                if plan["clear"]:
                    draft.unlink()
                return plan["bot"]
            if action == "save":
                pending = rule("created", api(action, plan["payload"])["bot"])
                write_identity(draft, pending)
            elif action == "teams/create":
                created_team = api(action, plan["payload"])["team"]["id"]
                if not created_team:
                    raise ProvisionError("创建部门未返回有效标识。")
            else:
                raise ProvisionError("未知操作。")
            state = api("state")
        raise ProvisionError("桌面操作 Bot 配置未完成。")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def local_api(port):
    http = build_opener(ProxyHandler({}), NoRedirect())

    def call(route, payload=None):
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        request = Request(f"http://127.0.0.1:{port}/__dsh_bots/{route}", data=data,
                          headers={"Content-Type": "application/json"})
        with http.open(request, timeout=6) as response:
            result = json.load(response)
        if not isinstance(result, dict) or result.get("ok") is False:
            raise ProvisionError(f"Harness 未接受 {route} 请求。")
        return result

    return call


def running_api(cache):
    saved_bots = json.loads((cache / "bots.json").read_text(encoding="utf-8"))["bots"]
    primary = rule("primary", {"bots": saved_bots})
    listeners = subprocess.run(
        ["/usr/sbin/lsof", "-a", "-c", "DeepSeek", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"],
        capture_output=True, text=True, check=True, timeout=5,
    ).stdout
    matches = []
    for port in set(re.findall(r"^n127\.0\.0\.1:(\d+)$", listeners, flags=re.M)):
        api = local_api(int(port))
        try:
            state = api("state")
        except (OSError, ValueError, ProvisionError):
            continue
        if state.get("primaryId") == primary and isinstance(state.get("bots"), list) and isinstance(state.get("teams"), list):
            matches.append(api)
    if len(matches) != 1:
        raise ProvisionError("无法唯一核对当前运行的 DeepSeek Harness 与本地名册。")
    return matches[0]


def main():
    cache = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh") / "cache" / "bots"
    try:
        bot = provision(running_api(cache), cache)
    except (ProvisionError, OSError, URLError, ValueError, KeyError, subprocess.SubprocessError) as error:
        raise SystemExit(f"桌面操作 Bot 配置未完成。{error}") from None
    print(json.dumps({key: bot.get(key) for key in ("id", "handle", "name", "team", "lead", "model", "status", "sessionId")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
