"""Run with python3 verify-headless.py [package directory] [--root-only]. Desktop is the default."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parent
real_home = Path(os.environ.get("DSH_HOME", Path.home() / ".dsh"))
root_only = "--root-only" in sys.argv[1:]
args = [a for a in sys.argv[1:] if a != "--root-only"]
package = (Path(args[0]) if args else real_home / "profiles/desktop/node_modules/@kadaliao/dsh-bots").resolve()
cli = os.environ.get("DSH_CLI") or shutil.which("dsh") or "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
roster = json.loads((real_home / "cache/bots/bots.json").read_text())["bots"]
assert roster, "No configured Bots to check"


def write(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False))


with TemporaryDirectory(prefix="dsh-role-catalog-") as temp:
    root = Path(temp)
    home = root / "home"
    profile = home / "profiles/headless"
    plugin = profile / "node_modules/dsh-plugin-catalog-check"
    plugin.mkdir(parents=True)
    (plugin.parent / "@kadaliao").mkdir()
    (plugin.parent / "@kadaliao/dsh-bots").symlink_to(package)
    shutil.copy(here / "probe.mjs", plugin / "index.mjs")
    executable = root / "stub-cli.cjs"
    shutil.copy(here / "stub-cli.cjs", executable)
    executable.chmod(0o700)
    write(plugin / "package.json", {"name":plugin.name, "type":"module", "main":"index.mjs",
          "exports":{".":"./index.mjs","./package.json":"./package.json","./cordis.patch.yml":"./cordis.patch.yml"},
          "dsh":{"bundle":{"patch":"./cordis.patch.yml"}}})
    (plugin / "cordis.patch.yml").write_text("- insert:\n    - id: catalog-check\n      name: dsh-plugin-catalog-check\n")
    bundles = ["@deepseek-ai/dsh-base"]
    if not root_only:
        bundles.append("@deepseek-ai/dsh-web-app")
    bundles += ["@deepseek-ai/dsh-headless","@kadaliao/dsh-bots",plugin.name]
    write(profile / "package.json", {"name":"dsh-profile-headless", "private":True, "dsh":{"profile":{"bundles":bundles}}})
    for filename in ("cordis.yml", "cordis.patch.yml"):
        (profile / filename).write_text("[]\n")
    patch = root / "select.yml"
    patch.write_text("""- id: agent-default-model
  config:
    provider: catalog-check
    model: fixture
- id: agent-instructions
  disabled: true
- id: skill-filesystem
  disabled: true
- id: bots
  disabled: true
""" + ("" if root_only else """- id: web-startup
  disabled: true
- id: webserver
  disabled: true
- id: web-runtime
  disabled: true
- id: connection
  disabled: true
"""))
    cache = home / "cache/bots"
    cache.mkdir(parents=True)
    (cache / "seeded").touch()
    roles, tickets = [], []
    for i, bot in enumerate(roster):
        skills = [{**{k:s[k] for k in ("id","name","source","enabled") if k in s},
                   "description":"Fixture", "content":"Fixture skill body"} for s in bot.get("skills", [])]
        role = {"id":f"fixture-bot-{i}", "handle":bot["handle"], "name":f"Fixture {i}", "role":bot["role"],
                "sessionId":f"fixture-home-{i}", "skills":skills, "persona":"Fixture", "bio":"Fixture", "apps":[],
                "model":{"provider":"catalog-check","model":"fixture"}}
        role.update({key: bot[key] for key in ("team", "lead") if key in bot})
        ticket = {"id":f"fixture{i}", "botId":role["id"], "sessionId":f"ticket-fixture{i}", "title":"Fixture",
                  "text":"Fixture", "requester":{"kind":"session","sessionId":roles[0]["sessionId"] if roles else role["sessionId"]},
                  "createdAt":1700000000000,"updatedAt":1700000000000,"ended":{"at":1700000000001,"by":"worker","outcome":"done"}}
        roles.append(role)
        tickets.append(ticket)
    owner = next((r for r in roles if r["skills"]), roles[0])
    discussion = {"key":"panel:fixture-discussion","botId":owner["id"],"sessionId":"fixture-discussion","rootId":"fixture-root",
                  "source":{"sessionId":owner["sessionId"]}}
    write(cache / "discussions.json", {"items":{discussion["key"]:discussion},"anchors":{},"seen":{},"told":{}})
    write(cache / "bots.json", {"version":1,"bots":roles})
    write(cache / "tickets.json", {"version":1,"tickets":tickets})
    write(root / "fixture.json", {"roles":roles,"discussionOwner":owner["id"],"desktop":not root_only})
    workdir = root / "work"
    workdir.mkdir()
    env = {**os.environ, "DSH_HOME":str(home),"TEST_BOTS_ENTRY":str(package / "index.js"),
           "TEST_CODEX_ENTRY":str(here.parent.parent / "dsh-plugin-codex-cli/index.mjs")}
    run = subprocess.run([cli,"headless","--patch",str(patch),"--json","--permission-mode","read-only",
                          "--approval-policy","never","Catalog check"], cwd=workdir,env=env,capture_output=True,text=True,timeout=90)
    if (root / "error.txt").exists():
        sys.exit((root / "error.txt").read_text())
    if run.returncode or not (root / "passed.txt").exists():
        sys.exit(f"Harness {run.returncode}\n{run.stderr[-2000:]}\n{run.stdout[-2000:]}")
    print((root / "passed.txt").read_text())
