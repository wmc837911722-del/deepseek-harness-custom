"""Compile only the public development profiles into the native Bots template."""

import base64
import json


TITLES = {
    "builder": ("Engineering Manager", "Leads delivery and implements backend changes."),
    "architect": ("Software Architect", "Investigates root causes and designs the implementation."),
    "frontend": ("Frontend Engineer", "Implements the UI, client state and API integration."),
    "tester": ("Software Tester", "Reproduces issues and checks edge cases and regressions."),
    "review": ("Code Reviewer", "Reviews the changes independently against requirements and evidence."),
}


def localized(zh, en):
    return {"zh": zh, "en": en}


def compile_development_team(source, package):
    directory = source.parent / "profiles" / "bot-teams" / "development"
    spec = json.loads((directory / "team.json").read_text(encoding="utf-8"))
    if (spec["schemaVersion"] != 1 or spec["lead"] != "builder"
            or [role["handle"] for role in spec["bots"]] != list(TITLES)):
        raise ValueError("Expected the five engineering roles led by @builder")

    team = {
        "id": "dev", "lead": spec["lead"], "color": spec["color"],
        "name": localized(spec["name"], "Engineering"),
        "tagline": localized(spec["tagline"], "Architecture, backend, frontend, testing and independent review."),
        "description": localized(
            "研发经理统筹交付并负责后端。软件架构师设计方案，前端开发工程师实现界面，软件测试工程师验收，代码审查工程师独立审查。",
            "The engineering manager owns backend work and delivery, supported by a software architect, "
            "a frontend engineer, a tester and an independent code reviewer.",
        ),
        "kickoff": localized(
            "请介绍研发部的五个岗位，确认项目、目标和验收条件，再交给研发经理 @builder 组织分工。",
            "Introduce the five engineering roles, confirm the project, goal and acceptance criteria, "
            "then hand the work to the engineering manager @builder.",
        ),
        "bots": [],
    }
    for role in spec["bots"]:
        key = role["handle"]
        title, bio = TITLES[key]
        if role["personaFile"] != f"personas/{key}.md" or role["avatarFile"] != f"avatars/{key}.jpg":
            raise ValueError(f"Unexpected paths for {key}")
        persona = (directory / role["personaFile"]).read_text(encoding="utf-8").strip()
        picture = (directory / role["avatarFile"]).read_bytes()
        if not persona or len(persona) > 20000 or not picture.startswith(b"\xff\xd8\xff"):
            raise ValueError(f"Invalid persona or picture for {key}")
        team["bots"].append({
            "key": key, "handle": key, "name": localized(role["name"], title),
            "bio": localized(role["bio"], bio), "color": role["avatarColor"],
            "persona": localized(persona, persona),
            "picture": base64.b64encode(picture).decode("ascii"),
            "model": {k: role["model"][k] for k in ("provider", "model", "reasoningEffort")},
            "deny": role["tools"]["deny"],
            "dshSkills": [skill["name"] for skill in role["skills"] if skill["enabled"]],
            "disabledSkills": [skill["name"] for skill in role["skills"] if not skill["enabled"]],
            "apps": [app["template"] for app in role["apps"] if app["enabled"]],
        })
    (package / "lib" / "development-team.mjs").write_text(
        "export const developmentTeam = " + json.dumps(team, ensure_ascii=False) + ";\n", encoding="utf-8"
    )
