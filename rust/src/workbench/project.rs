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

const MAX_ITEMS: usize = 1000;
const BATCH: usize = 64;
const TEXT_BYTES: usize = 256 * 1024;

// Return indices so host dirents and locale-aware sorting stay outside Wasm.
// A hidden entry past the limit must not reveal itself through the "more" flag.
fn entries(a: &V, windows: bool) -> Answer {
    let names = list(&a["names"]);
    let count = a["count"]
        .as_u64()
        .filter(|n| *n <= MAX_ITEMS as u64)
        .ok_or("Invalid project entry count")? as usize;
    require(names.len() <= BATCH, "Too many directory entries")?;
    let mut indices = Vec::new();
    let mut limited = false;
    for (index, name) in names.iter().enumerate() {
        if !visible(strval(name), windows) {
            continue;
        }
        if count + indices.len() >= MAX_ITEMS {
            limited = true;
            break;
        }
        indices.push(index);
    }
    Ok(json!({"indices":indices,"limited":limited}))
}

fn status(a: &V, windows: bool) -> V {
    let data = strval(&a["result"]);
    let requested = a["rel"].as_str();
    let canonical = a["canonical"].as_str();
    let mut seen = HashSet::new();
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
        // Retain only requested rows for a diff, including paths beyond the
        // summary cap. Count unique paths without cloning long paths twice.
        if let Some(requested) = requested {
            if path != requested && (!windows || Some(path) != canonical) {
                continue;
            }
        } else {
            seen.insert(path);
            if changes.len() >= MAX_ITEMS && !changes.contains_key(path) {
                continue;
            }
        }
        let entry = changes.entry(path).or_insert_with(|| json!({"path":path}));
        if row.starts_with("??") {
            entry["untracked"] = json!(true)
        } else {
            entry["staged"] = json!(row.get(..1).unwrap_or("").trim());
            entry["modified"] = json!(row.get(1..2).unwrap_or("").trim());
        }
    }
    if let Some(requested) = requested {
        return changes
            .remove(requested)
            .or_else(|| canonical.and_then(|path| changes.remove(path)))
            .unwrap_or_default();
    }
    let rows: Vec<_> = changes.into_iter().map(|(_, entry)| entry).collect();
    let mut result = json!({"branch":initial.unwrap_or(branch),"hidden":hidden,"count":seen.len(),"unborn":initial.is_some()});
    if windows {
        let mut parents = serde_json::Map::new();
        for (index, row) in rows.iter().enumerate() {
            if let Some((parent, _)) = strval(&row["path"]).rsplit_once('/') {
                let indices = parents.entry(parent).or_insert_with(|| json!([]));
                if let Some(indices) = indices.as_array_mut() {
                    indices.push(json!(index));
                }
            }
        }
        result["parents"] = V::Object(parents);
    }
    result["changes"] = V::Array(rows);
    result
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
        "limits" => json!({"batch":BATCH,"text":TEXT_BYTES,"section":TEXT_BYTES*2,"pointer":8192}),
        "entries" => return entries(a, windows),
        "gitPointer" => {
            let raw = strval(a).trim();
            json!(raw
                .strip_prefix("gitdir: ")
                .filter(|s| !s.is_empty() && !s.contains(['\r', '\n', '\u{2028}', '\u{2029}'])))
        }
        "component" => json!(component(&strval(a).nfkc().collect::<String>())),
        "windows" => json!(windows_project(strval(a))),
        "visible" => json!(visible(strval(&a["name"]), windows)),
        "allowed" => json!(allowed(strval(&a["rel"]), windows)),
        "git" => json!({
            "timeout":6000,"maxBuffer":4*1024*1024,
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
        "status" => status(a, windows),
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
