use super::*;

fn tool_only(text: &str) -> bool {
    matches!(
        text,
        "本轮处理已结束，没有文本回复。"
            | "This turn has ended with no text reply."
            | "Этот раунд завершён без текстового ответа."
    )
}
fn marker(text: &str) -> bool {
    re!(r#"(?i)^[\s`*_"']*no[_ ]reply[\s`*_"'.!]*$"#).is_match(text)
}

// Inline examples and quoted code are business text. Only a final bare
// control line can be removed from an otherwise meaningful reply.
pub(super) fn answer(raw: &str) -> &str {
    let mut text = trim(raw);
    if tool_only(text)
        || marker(text)
        || re!(r"(?i)^```(?:text|plaintext)\s+no[_ ]reply\s*```$").is_match(text)
        || text
            .split('\n')
            .all(|line| trim(line).is_empty() || marker(line))
    {
        return "";
    }
    while let Some((body, line)) = text.rsplit_once('\n') {
        if !trim(line).is_empty() && !re!(r"(?i)^[\t *_]*no[_ ]reply[\t *_.!]*$").is_match(line) {
            break;
        }
        text = body;
    }
    text = text.trim_end_matches(space);
    if tool_only(text) || marker(text) {
        ""
    } else {
        text
    }
}

pub(super) fn receipt(text: &str, names: &[V]) -> bool {
    if text.contains(['?', '？', ':', '：', '「', '“']) {
        return false;
    }
    let without_greeting = re!(r"^(?:您好|你好|董事长)[，,、\s]*").replace(text, "");
    let mut clauses = without_greeting
        .split(['，', ',', '。', '；', ';', '！', '!', '\n'])
        .map(trim)
        .filter(|x| !x.is_empty());
    let Some(caps) = re!(r"^(?:我)?(?:刚刚|刚才|刚)?(?:已经|已)(?:交给|转交给?|转给|转派给?|派给|分派给?|安排|请|委托)了?\s*(.+)$").captures(clauses.next().unwrap_or_default()) else {return false};
    let target = &caps[1];
    let role = names
        .iter()
        .filter(|n| present(n))
        .find_map(|name| {
            let name = s(name);
            target.strip_prefix(name).or_else(|| {
                name.strip_prefix("董事长办公室")
                    .and_then(|tail| target.strip_prefix(&format!("办公室{tail}")))
            })
        })
        .or_else(|| {
            re!(r"^[\p{Han}A-Za-z0-9· ]{0,28}?(?:主任|经理|负责人|组长|专员|工程师|助理)")
                .find(target)
                .map(|m| &target[m.end()..])
        });
    let Some(rest) = role else { return false };
    if !re!(r"^(?:(?:负责|跟进|接手|接单|处理)(?:了|此事|这件事|这项任务|这条请求)?|安排.{1,32}的专属助理查看最新对话)?$").is_match(trim(rest)) {return false;}
    clauses.all(|part| {
        matches!(part, "请稍等" | "请稍候")
            || re!(r"^(?:(?:如果|若)?(?:适合回(?:复)?(?:的话)?|不用(?:再)?回(?:复)?|不适合回(?:复)?)|助理会给[您你]一句(?:能|可以)直接用的回复|也会说明原因)$").is_match(part)
            || re!(r"^(?:(?:处理完|办好|完成|有结果|结果出来)后?)?(?:我|助理|主任|结果|后续)?(?:会|将|再|会再)(?:直接)?(?:回复到这条微信|回复[您你]|通过微信回复[您你]|在微信(?:里|上)?(?:告诉|回复)[您你]|把结果(?:发给|回复给)[您你]|同步(?:给[您你]|结果)|告诉[您你])$").is_match(part)
    })
}

#[test]
fn distinguish_handoff_from_content() {
    assert!(receipt("已转交给研发经理处理，结果会回复到这条微信。", &[]));
    assert!(!receipt("已请研发经理处理。审批结果是已通过。", &[]));
    assert_eq!(answer("文字\n`NO_REPLY`\nno_reply"), "文字\n`NO_REPLY`");
    assert_eq!(answer("```text\nno_reply\n```"), "");
}
