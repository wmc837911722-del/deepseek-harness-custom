use super::*;
use unicode_normalization::UnicodeNormalization;

fn component(key: &str) -> bool {
    !key.is_empty()
        && !re!(r#"[<>:"/\\|?*\p{Cc}\p{Cf}\u{FFFD}]|[. ]$|~[0-9]+(\.|$)"#).is_match(key)
        && !re!(r"(?i)^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9]|lpt[0-9]) *(\.|$)")
            .is_match(key)
}
fn windows_project(s: &str) -> bool {
    re!(r"^[A-Za-z]:[\\/]").is_match(s)
        && s[3..]
            .strip_suffix(['\\', '/'])
            .unwrap_or(&s[3..])
            .split(['\\', '/'])
            .all(|k| component(&k.nfkc().collect::<String>()))
}
fn visible(name: &str, windows: bool) -> bool {
    let key = name.nfkc().collect::<String>();
    !matches!(key.as_str(),""|"."|"..") && (!windows || component(&key)) &&
    !re!(r"[/\\\p{Cc}\p{Cf}\u{FFFD}]").is_match(&key) &&
    !re!(r"(?i)^(?:\.git|\.DS_Store|\.env(?:rc)?(?:[._-].*)?|\.(?:aws|ssh|gnupg|kube|docker|claude|codex|dsh|netrc|gitconfig|yarnrc(?:\.yml)?|npmrc|pypirc|git-credentials|config|gcloud|azure|password-store|bash_history|zsh_history)|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|p12|pfx|key|keystore|jks|kdbx))$").is_match(&key) &&
    !re!(r"(?i)^(?:\.|.*[._-])?(?:auth|credentials?|secrets?|tokens?|private[._-]?key)(?:\.(?:json|ya?ml|toml|xml|plist|txt|ini|env|properties|cfg|bak)(?:\..*)?)?$").is_match(&key)
}
fn allowed(path: &str, windows: bool) -> bool {
    len(path) <= 4096 && path.split('/').all(|k| visible(k, windows))
}

fn status(data: &str, windows: bool) -> V {
    let mut rows = data.split('\0');
    let first = rows.next().unwrap_or("");
    let branch = first.strip_prefix("## ").unwrap_or(first);
    let initial = branch
        .strip_prefix("No commits yet on ")
        .or_else(|| branch.strip_prefix("Initial commit on "));
    let mut hidden = 0;
    let mut changes = serde_json::Map::new();
    for row in rows.filter(|s| !s.is_empty()) {
        let Some(path) = row.get(3..).filter(|path| allowed(path, windows)) else {
            hidden += 1;
            continue;
        };
        let entry = changes.entry(path).or_insert_with(|| json!({"path":path}));
        if row.starts_with("??") {
            entry["untracked"] = json!(true)
        } else {
            entry["staged"] = json!(row.get(..1).unwrap_or("").trim());
            entry["modified"] = json!(row.get(1..2).unwrap_or("").trim());
        }
    }
    json!({"branch":initial.unwrap_or(branch),"changes":changes,"hidden":hidden,"unborn":initial.is_some()})
}

fn filters(keys: &str) -> V {
    let mut seen = HashSet::new();
    let mut options = vec![];
    for key in keys.split('\0').filter(|s| seen.insert(*s)) {
        // Git can launch arbitrary filter commands even for status and diff.
        if re!(r"(?is)^filter\..+\.(clean|smudge|process|required)$").is_match(key) {
            let value = if key.to_lowercase().ends_with(".required") {
                "false"
            } else {
                ""
            };
            options.extend(["-c".to_owned(), format!("{key}={value}")])
        }
    }
    json!(options)
}

pub(super) fn dispatch(op: &str, a: &V) -> Answer {
    let windows = a["windows"] == true;
    Ok(match op {
        "component" => json!(component(&strval(a).nfkc().collect::<String>())),
        "windows" => json!(windows_project(strval(a))),
        "visible" => json!(visible(strval(&a["name"]), windows)),
        "allowed" => json!(allowed(strval(&a["rel"]), windows)),
        "git" => json!({
            "options":["--no-pager","--no-optional-locks","--literal-pathspecs","-c","core.fsmonitor=false",
                "-c","core.hooksPath=/dev/null","-c","log.showSignature=false","-c","status.submoduleSummary=false",
                "-c","core.quotePath=false","-c","core.untrackedCache=false"],
            "env":{"LC_ALL":"C","HOME":"/dev/null","GIT_DIR":a["git"],"GIT_WORK_TREE":a["root"],
                "GIT_TERMINAL_PROMPT":"0","GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null",
                "GIT_ALLOW_PROTOCOL":"","GIT_NO_LAZY_FETCH":"1","GIT_ATTR_NOSYSTEM":"1"},
            "config":["config","--null","--name-only","--list"],
            "status":["status","--porcelain=v1","-b","-z","--no-renames","--ignore-submodules=all","-uall"],
            "log":["log","-6","--no-show-signature","--format=%h%x00%s","--"]
        }),
        "filters" => filters(strval(a)),
        "status" => status(strval(&a["result"]), windows),
        "commits" => json!(strval(a)
            .trim_end()
            .lines()
            .filter(|s| !s.is_empty())
            .map(|line| {
                let mut parts = line.split('\0');
                json!({"hash":parts.next(),"subject":head(parts.next().unwrap_or(""),256)})
            })
            .collect::<Vec<_>>()),
        "diff" => {
            let rel = &a["rel"];
            require(
                allowed(strval(rel), windows),
                "只能读取项目内的普通文件和目录，敏感路径及链接已隐藏",
            )?;
            let mut sections = vec![];
            for (key, title) in [("staged", "已暂存"), ("modified", "未暂存")] {
                if !truth(&a["entry"][key]) {
                    continue;
                }
                let mut args = vec!["diff"];
                if key == "staged" {
                    args.push("--cached")
                }
                args.extend([
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-color",
                    "--no-renames",
                    "--ignore-submodules=all",
                    "--",
                    strval(rel),
                ]);
                sections.push(json!({"title":title,"args":args}))
            }
            if truth(&a["entry"]["untracked"]) && truth(&a["exists"]) {
                sections.push(json!({"title":"未跟踪"}))
            }
            json!(sections)
        }
        "untracked" => {
            let text = strval(a);
            json!(if text.is_empty() {
                String::new()
            } else {
                format!(
                    "+{}",
                    text.strip_suffix('\n').unwrap_or(text).replace('\n', "\n+")
                )
            })
        }
        _ => return Err("Unknown project operation".into()),
    })
}
