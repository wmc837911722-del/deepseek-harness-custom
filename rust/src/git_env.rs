//! Git subprocesses only need to identify inherited config keys. This can
//! be packaged independently from the rest of the workbench.
use serde_json::Value;

fn inherited(name: &str) -> bool {
    if name.eq_ignore_ascii_case("GIT_CONFIG_COUNT") {
        return true;
    }
    ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"]
        .iter()
        .any(|prefix| {
            name.split_at_checked(prefix.len())
                .is_some_and(|(head, index)| {
                    head.eq_ignore_ascii_case(prefix)
                        && !index.is_empty()
                        && index.bytes().all(|c| c.is_ascii_digit())
                })
        })
}

pub(super) fn select(args: Value) -> Value {
    let Value::Array(mut names) = args else {
        return Value::Array(Vec::new());
    };
    names.retain(|name| name.as_str().is_some_and(inherited));
    Value::Array(names)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_complete_ascii_group_keys_in_input_order() {
        let names = json!([
            "GIT_CONFIG_KEY_01",
            "Git_Config_count",
            "git_config_value_0",
            "GIT_CONFIG_KEY_１",
            "GIT_CONFIG_KEY_",
            "GIT_CONFIG_KEY_1\n",
            "GIT_CONFIG_KEY_01",
            "GIT_CONFIG_global",
            "GIT_CONFIG_工具",
            null,
            42
        ]);
        assert_eq!(
            select(names),
            json!([
                "GIT_CONFIG_KEY_01",
                "Git_Config_count",
                "git_config_value_0",
                "GIT_CONFIG_KEY_01"
            ])
        );
        assert_eq!(select(Value::Null), json!([]));
    }
}
