//! Shared Windows launch policy. Do not search the project, inherited PATH,
//! PATHEXT or shell shims. The host checks files and supplies metadata only.
use serde_json::{json, Value};
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

pub(crate) fn local(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !path[2..].contains(|c: char| c.is_control() || ":;*?\"<>|".contains(c))
        && !path[3..].split(['\\', '/']).any(|p| {
            let name = p
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_lowercase();
            p.ends_with(['.', ' '])
                || matches!(
                    name.as_str(),
                    "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$"
                )
                || (name.starts_with("com") || name.starts_with("lpt"))
                    && matches!(
                        &name[3..],
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
        })
}

fn layout(a: &Value) -> Value {
    let path = |key: &str| {
        let value = text(&a[key]);
        if local(value) {
            value.trim_end_matches(['/', '\\']).replace('/', "\\")
        } else {
            String::new()
        }
    };
    let child = |base: &str, part: &str| {
        if base.is_empty() {
            String::new()
        } else {
            format!("{base}\\{part}")
        }
    };
    let fallback = |key: &str, default: String| {
        let value = path(key);
        if value.is_empty() {
            default
        } else {
            value
        }
    };
    let windows = fallback("systemRoot", fallback("windir", r"C:\Windows".into()));
    let program = fallback("programFiles", format!(r"{}\Program Files", &windows[..2]));
    let user = path("user");
    let app = fallback("appData", child(&user, r"AppData\Roaming"));
    let data = fallback("localAppData", child(&user, r"AppData\Local"));
    let mut apps = vec![program.clone()];
    if !data.is_empty() {
        apps.push(child(&data, "Programs"))
    }
    let managed = child(&data, r"dsh\agent-workbench\bin");
    let mut prefixes = vec![managed.clone(), child(&app, "npm"), child(&data, "npm")];
    prefixes.extend(apps.iter().map(|p| child(p, "nodejs")));
    prefixes.retain(|dir| !dir.is_empty());
    let mut bins = vec![
        managed,
        child(&user, r".local\bin"),
        child(&user, r".bun\bin"),
        child(&user, r"scoop\shims"),
    ];
    for dir in &prefixes {
        if !bins.contains(dir) {
            bins.push(dir.clone())
        }
    }
    bins.retain(|dir| !dir.is_empty());
    let mut nodes: Vec<String> = apps.iter().map(|p| child(p, r"nodejs\node.exe")).collect();
    let resources = path("resources");
    if !resources.is_empty() {
        nodes.push(child(
            &resources,
            r"runtime\primary-runtime\dependencies\node\bin\node.exe",
        ));
    }
    nodes.extend(bins.iter().map(|p| child(p, "node.exe")));
    json!({"windows":windows,"program":program,"user":user,"app":app,"data":data,"apps":apps,
        "prefixes":prefixes,"bins":bins,"nodes":nodes})
}

pub(crate) fn dispatch(op: &str, a: &Value) -> Result<Value, String> {
    match op {
        "layout" => Ok(layout(a)),
        "path" => Ok(json!(text(a)
            .split(';')
            .filter(|dir| local(dir))
            .collect::<Vec<_>>()
            .join(";"))),
        "local" => Ok(json!(local(text(a)))),
        "npm" => {
            let manifest = &a["manifest"];
            if manifest["name"] != a["package"] {
                return Ok(Value::Null);
            }
            let bin = &manifest["bin"];
            let selected = if bin.is_string() {
                text(bin)
            } else {
                text(&bin[text(&a["id"])])
            };
            let target = selected.strip_prefix("./").unwrap_or(selected);
            Ok(a["entries"]
                .as_array()
                .and_then(|paths| paths.iter().find(|path| **path == target))
                .cloned()
                .unwrap_or_default())
        }
        "bridge" => match text(&a["arch"]) {
            "x64" => Ok(json!("dsh-bridge-x64.exe")),
            "arm64" => Ok(json!("dsh-bridge-arm64.exe")),
            _ => Err("Windows 需要 x64 或 ARM64".into()),
        },
        "launch" => {
            let command = text(&a["command"]);
            if !local(command)
                || !command.to_ascii_lowercase().ends_with(".exe")
                || !matches!(text(&a["mode"]), "pty" | "chat" | "raw")
            {
                return Err("请选择 Windows 原生可执行文件".into());
            }
            Ok(Value::Null)
        }
        _ => Err("Unknown Windows launch operation".into()),
    }
}
