//! The package set, upgrade paths and recovery decisions are shared by both launchers.
//! JS only supplies observations and carries out filesystem and Desktop CLI operations.
use serde_json::{json, Value};
const BOTS: &str = "@kadaliao/dsh-bots";
const IM: &str = "@xmanrui/dsh-im";
const CODEX: &str = "dsh-plugin-codex-cli";
const GIT: &str = "dsh-plugin-git-env";
const RAIL: &str = "dsh-plugin-macos-sidebar-rail";
const BENCH: &str = "dsh-plugin-agent-workbench";
const CODINGNS: &str = "@jingyi0605/codingns4dsh";
const COMMON: [&str; 6] = [CODEX, IM, BOTS, GIT, BENCH, CODINGNS];

fn supported(name: &str, version: &str) -> bool {
    let range = |prefix: &str, from: u16, to: u16| {
        version
            .strip_prefix(prefix)
            .and_then(|s| s.parse::<u16>().ok().filter(|n| n.to_string() == s))
            .is_some_and(|n| (from..=to).contains(&n))
    };
    match name {
        CODINGNS => version == "0.3.0-rc.3" || range("0.3.0-rc.3+local.harness.", 1, 5),
        BOTS => {
            matches!(version, "1.1.0" | "1.1.1" | "1.1.2" | "1.1.3" | "1.1.4")
                || range("1.0.", 0, 21)
        }
        IM => range("5.11.0+local.weixintickets.", 4, 13),
        CODEX => {
            matches!(version, "0.5.0" | "0.5.1" | "0.5.2" | "0.5.3" | "0.5.4")
                || range("0.3.", 3, 6)
                || range("0.4.", 0, 6)
        }
        GIT => matches!(version, "0.1.0" | "0.1.1" | "0.2.0" | "0.2.1" | "0.2.2"),
        RAIL => range("0.1.", 1, 3),
        BENCH => serde_json::from_str::<Vec<&str>>(include_str!(
            "../../dsh-plugin-agent-workbench/windows/setup/versions.json"
        ))
        .is_ok_and(|versions| versions.contains(&version)),
        _ => false,
    }
}
fn plugins(a: &Value) -> Result<Vec<&'static str>, String> {
    let mut plugins = COMMON.to_vec();
    match a["platform"].as_str() {
        Some("darwin") => plugins.push(RAIL),
        Some("win32") => (),
        _ => return Err("需要 macOS 或 Windows".into()),
    }
    if !matches!(a["arch"].as_str(), Some("arm64" | "x64")) {
        return Err("需要 64 位桌面客户端".into());
    }
    if a["host"] != "0.3.0-rc.4" {
        return Err(
            "请使用已适配的 DeepSeek Harness Desktop 0.3.0-rc.4，其他版本暂不自动覆盖".into(),
        );
    }
    let manifest = &a["manifest"];
    if manifest["platform"] != a["platform"]
        || manifest["packages"].as_object().map(|m| m.len()) != Some(plugins.len())
    {
        return Err("请重新下载与系统匹配的完整安装包".into());
    }
    for name in &plugins {
        let pkg = &manifest["packages"][*name];
        if !pkg["version"].as_str().is_some_and(|v| !v.is_empty())
            || !pkg["files"].as_object().is_some_and(|m| !m.is_empty())
        {
            return Err(format!("安装清单缺少 {name}"));
        }
    }
    Ok(plugins)
}
fn plan(a: &Value) -> Result<Value, String> {
    let mut changes = vec![];
    let mut rows = vec![];
    let mut blocked = vec![];
    for name in plugins(a)? {
        let seen = &a["installed"][name];
        let target = &a["manifest"]["packages"][name]["version"];
        let version = seen["version"].as_str().unwrap_or("");
        let state = if seen.is_null() {
            "install"
        } else if seen["name"] != name {
            "conflict"
        } else if seen["version"] == *target {
            if seen["verified"] == true && seen["registered"] == true {
                "healthy"
            } else {
                "repair"
            }
        } else if supported(name, version) {
            "upgrade"
        } else {
            "conflict"
        };
        match state {
            "healthy" => (),
            "conflict" => blocked.push(name),
            _ => changes.push(name),
        }
        rows.push(json!({"name":name,"installed":version,"target":target,"state":state}));
    }
    Ok(json!({"rows":rows,"changes":changes,"blocked":blocked}))
}
fn validate(a: &Value) -> Result<Value, String> {
    let names = plugins(a)?;
    let before = &a["before"];
    let after = &a["after"];
    let deps = |v: &Value| {
        v["dependencies"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(k, _)| !names.contains(&k.as_str()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let bundles = |v: &Value| {
        v["dsh"]["profile"]["bundles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| !names.contains(&v.as_str().unwrap_or_default()))
            .cloned()
            .collect::<Vec<_>>()
    };
    if deps(before) != deps(after) || bundles(before) != bundles(after) {
        return Err("其他插件的依赖或注册顺序发生变化".into());
    }
    let report = plan(a)?;
    if report["rows"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["state"] != "healthy")
    {
        return Err("安装后的文件或插件注册不完整".into());
    }
    Ok(json!(true))
}
fn restore(a: &Value) -> Result<Value, String> {
    if a["busy"] != false {
        return Err("请等待任务完成，完全退出 Harness 后再试".into());
    }
    if a["backupValid"] != true {
        return Err("备份缺失或损坏，已停止恢复".into());
    }
    match a["phase"].as_str() {
        Some("committed") if a["unchanged"] == true => Ok(json!("restore")),
        Some("pending" | "restoring") => Ok(json!("recover")),
        _ => Err("没有可回滚的版本，或安装后配置和插件已变更，已保留现状".into()),
    }
}
pub fn dispatch(op: &str, args: Value) -> Result<Value, String> {
    match op {
        "plugins" => plugins(&args).map(|v| json!(v)),
        "plan" => plan(&args),
        "validate" => validate(&args),
        "restore" => restore(&args),
        _ => Err("未知安装指令".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value {
        let mut input = json!({"platform":"win32","arch":"x64","host":"0.3.0-rc.4","manifest":{"platform":"win32","packages":{}},"installed":{}});
        for name in COMMON {
            input["manifest"]["packages"][name] =
                json!({"version":"current","files":{"index":"ok"}});
            input["installed"][name] =
                json!({"name":name,"version":"current","registered":true,"verified":true});
        }
        input
    }
    #[test]
    fn reject_mixed_platforms_and_unknown_upgrades() {
        let mut data = sample();
        assert_eq!(plan(&data).unwrap()["changes"], json!([]));
        data["installed"][BOTS]["version"] = json!("1.0.21");
        data["installed"][BENCH]["version"] = json!("1.9.2");
        data["installed"][IM]["version"] = json!("5.11.0+local.weixintickets.9");
        data["installed"][GIT]["version"] = json!("9.0.0");
        let p = plan(&data).unwrap();
        assert_eq!(p["changes"], json!([IM, BOTS, BENCH]));
        assert_eq!(p["blocked"], json!([GIT]));
        data["platform"] = json!("darwin");
        assert!(plan(&data).is_err());
    }
    #[test]
    fn collateral_changes_or_corrupt_packages_cannot_pass() {
        let mut data = sample();
        data["before"] = json!({"dependencies":{"other":"1"}});
        assert!(validate(&data).is_err());
        data["after"] = data["before"].clone();
        assert!(validate(&data).is_ok());
        data["installed"][IM]["verified"] = json!(false);
        assert!(validate(&data).is_err());
        assert_eq!(plan(&data).unwrap()["changes"], json!([IM]));
    }
    #[test]
    fn upgrade_from_v1_1_3() {
        let mut data = sample();
        for (name, version) in [
            (BOTS, "1.1.3"),
            (IM, "5.11.0+local.weixintickets.13"),
            (CODEX, "0.5.4"),
            (GIT, "0.2.2"),
            (BENCH, "1.10.5"),
            (CODINGNS, "0.3.0-rc.3+local.harness.4"),
        ] {
            data["installed"][name]["version"] = json!(version);
        }
        let result = plan(&data).unwrap();
        assert_eq!(result["changes"], json!(COMMON));
        assert_eq!(result["blocked"], json!([]));
    }

    #[test]
    fn upgrade_from_v1_1_4() {
        let mut data = sample();
        for (name, version) in [
            (BOTS, "1.1.4"),
            (BENCH, "1.10.6"),
            (CODINGNS, "0.3.0-rc.3+local.harness.5"),
        ] {
            data["installed"][name]["version"] = json!(version);
        }
        let result = plan(&data).unwrap();
        assert_eq!(result["changes"], json!([BOTS, BENCH, CODINGNS]));
        assert_eq!(result["blocked"], json!([]));
    }

    #[test]
    fn upgrade_from_v1_1_0() {
        let mut data = sample();
        for (name, version) in [
            (BOTS, "1.1.0"),
            (IM, "5.11.0+local.weixintickets.10"),
            (CODEX, "0.5.0"),
            (GIT, "0.2.0"),
            (BENCH, "1.10.0"),
            (CODINGNS, "0.3.0-rc.3+local.harness.3"),
        ] {
            data["installed"][name]["version"] = json!(version);
        }
        let result = plan(&data).unwrap();
        assert_eq!(result["changes"], json!(COMMON));
        assert_eq!(result["blocked"], json!([]));
        assert!(result["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["state"] == "upgrade"));
        data["installed"][CODEX]["version"] = json!("0.5.0-custom");
        assert_eq!(plan(&data).unwrap()["blocked"], json!([CODEX]));
    }

    #[test]
    fn existing_bots_and_im_upgrades_are_detected_with_both_desktop_builds() {
        for (codex, workbench) in [("0.5.1", "1.10.1"), ("0.5.2", "1.10.2")] {
            let mut data = sample();
            data["installed"][CODEX]["version"] = json!(codex);
            data["installed"][BENCH]["version"] = json!(workbench);
            data["installed"][IM]["version"] = json!("5.11.0+local.weixintickets.11");
            data["installed"][BOTS]["version"] = json!("1.1.1");
            let result = plan(&data).unwrap();
            assert_eq!(result["blocked"], json!([]));
            assert_eq!(result["changes"], json!([CODEX, IM, BOTS, BENCH]));
        }
    }

    #[test]
    fn codingns_install_and_known_upgrades_only() {
        let mut data = sample();
        data["installed"].as_object_mut().unwrap().remove(CODINGNS);
        assert_eq!(plan(&data).unwrap()["changes"], json!([CODINGNS]));
        for v in [
            "0.3.0-rc.3",
            "0.3.0-rc.3+local.harness.3",
            "0.3.0-rc.3+local.harness.99",
            "0.3.0",
        ] {
            data["installed"][CODINGNS] = json!({"name":CODINGNS,"version":v});
            let result = plan(&data).unwrap();
            if v == "0.3.0-rc.3" || v.ends_with("harness.3") {
                assert_eq!(result["changes"], json!([CODINGNS]));
            } else {
                assert_eq!(result["blocked"], json!([CODINGNS]));
            }
        }
    }

    #[test]
    fn supports_previously_published_workbenches() {
        for version in ["1.0.0", "1.6.1", "1.9.2", "1.10.0", "1.10.1", "1.10.3"] {
            assert!(supported(BENCH, version));
        }
        for version in ["1.9.3", "1.6.1-modified", "2.0.0"] {
            assert!(!supported(BENCH, version));
        }
    }

    #[test]
    fn protect_concurrent_changes() {
        let mut data =
            json!({"busy":false,"backupValid":true,"phase":"committed","unchanged":false});
        assert!(restore(&data).is_err());
        data["phase"] = json!("pending");
        assert!(restore(&data).is_ok());
        data["busy"] = json!(true);
        assert!(restore(&data).is_err());
    }
}
