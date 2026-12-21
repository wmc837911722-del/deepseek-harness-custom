//! Pure TraceMemo policy. The Python host owns transport, credentials, media
//! bytes and the clock. Never include raw rows, URLs or identities in errors.
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

type Output = Result<Value, String>;
const DAYS: u64 = 90;
const MAX_MESSAGES: usize = 50;
const MAX_IMAGES: usize = 3;
const MAX_VOICE_BATCH: usize = 20;
const INVALID_REF: &str = "TraceMemo 返回了无法核对归属的消息，本次结果已停止读取。";
const UNVERIFIED: &str = "message_unverified";
const BAD_MEDIA: &str = "sticker_media_unavailable";
const INVALID_QUERY: &str = "TraceMemo 未能返回可确认的专属单聊结果，请检查联系人和数据状态。";

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn hex_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn seconds(ts: u64) -> u64 {
    if ts >= 1_000_000_000_000 {
        ts / 1000
    } else {
        ts
    }
}
fn exact(v: &Value) -> String {
    text(v).nfkc().collect::<String>().trim().to_lowercase()
}
fn identifier(v: &Value) -> Result<String, String> {
    if !hex_id(text(v)) {
        return Err("会话标识无效，请先核实微信联系人。".into());
    }
    Ok(text(v).to_ascii_lowercase())
}

fn name(value: &Value) -> Output {
    let raw = text(value).nfkc().collect::<String>();
    let q = raw.trim();
    if q.is_empty() || q.chars().count() > 160 || q.chars().any(|c| c.is_ascii_control()) {
        return Err("请提供完整的微信备注、昵称或微信号。".into());
    }
    Ok(json!(q))
}

fn resolve(a: &Value) -> Output {
    const ALIASES: [&str; 7] = [
        "remark",
        "m_nsNickName",
        "wechatNickname",
        "alias",
        "wechatId",
        "wxid",
        "m_nsUsrName",
    ];
    let query = name(&a["query"])?;
    let search = exact(&query);
    let entries = a["contacts"]
        .as_array()
        .ok_or("TraceMemo 返回了无法识别的联系人结果。")?;
    let mut found = HashMap::new();
    for contact in entries {
        let id = text(&contact["md5"]);
        let user = exact(&contact["m_nsUsrName"]);
        let official = &contact["isOfficialAccount"];
        if contact["type"] != "user"
            || !(official.is_null() || official == false || official == 0 || official == "")
            || !hex_id(id)
            || user.is_empty()
            || user.starts_with("unknown_")
            || user.starts_with("gh_")
            || user.ends_with("@chatroom")
        {
            continue;
        }
        if ALIASES.iter().any(|k| exact(&contact[k]) == search) {
            let display = ALIASES[..3]
                .iter()
                .find_map(|k| (!exact(&contact[k]).is_empty()).then(|| text(&contact[k])))
                .unwrap_or(text(&query));
            found.insert(
                id.to_ascii_lowercase(),
                display.split_whitespace().collect::<Vec<_>>().join(" "),
            );
        }
    }
    if found.len() > 1 {
        return Err("有多个完全同名的微信联系人，请提供准确微信号或唯一备注。".into());
    }
    let (id, display) = found
        .into_iter()
        .next()
        .ok_or("没有找到完全匹配的微信单聊联系人，请核对备注、昵称或微信号。")?;
    Ok(json!({"id":id,"name":display}))
}

// TraceMemo references are unpadded base64url JSON. Decode only the small,
// bounded identity payload. Both scope and message id must match before media I/O.
fn message_id(reference: &str, cid: &str) -> Result<Option<String>, String> {
    if reference.is_empty() || reference.len() > 1024 || reference.len() % 4 == 1 {
        return Err(INVALID_REF.into());
    }
    let mut bytes = Vec::with_capacity(reference.len());
    let (mut bits, mut n) = (0u16, 0u8);
    for b in reference.bytes() {
        let digit = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return Err(INVALID_REF.into()),
        };
        bits = (bits << 6) | u16::from(digit);
        n += 6;
        if n >= 8 {
            n -= 8;
            bytes.push((bits >> n) as u8);
        }
    }
    let identity: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID_REF)?;
    if identity["c"] != cid {
        return Err(INVALID_REF.into());
    }
    Ok(id_string(&identity["m"]))
}
fn id_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) if n.is_u64() || n.is_i64() => Some(n.to_string()),
        _ => None,
    }
}
fn message(row: &Value, cid: &str) -> Output {
    let sender = match text(&row["direction"]) {
        "to_target" => true,
        "from_target" => false,
        _ => return Err("TraceMemo 返回的消息缺少可核对的说话人。".into()),
    };
    let reference = text(&row["messageRef"]);
    let mid = message_id(reference, cid)?;
    let mut item = json!({"isSender":sender});
    for key in [
        "datetime",
        "sender",
        "messageType",
        "text",
        "imageOcrText",
        "imageTextState",
        "voiceTranscript",
        "voiceTranscriptState",
    ] {
        if row[key].is_string() {
            item[key] = row[key].clone();
        }
    }
    if let Some(ts) = row["timestamp"].as_u64().filter(|n| *n > 0) {
        item["timestamp"] = json!(ts);
        let kind = text(&row["messageType"]);
        let file = text(&row["attachment"]["name"]).to_ascii_lowercase();
        let video = kind == "file"
            && [".mp4", ".mov", ".m4v"]
                .iter()
                .any(|ext| file.ends_with(ext));
        if video {
            item["videoFile"] = json!(true);
        }
        if mid.is_some() && (video || matches!(kind, "image" | "sticker" | "video" | "voice")) {
            item["mediaRef"] = json!(format!("{}.{reference}", seconds(ts)));
            if matches!(kind, "image" | "sticker") {
                item["photoRef"] = item["mediaRef"].clone();
            }
        }
    }
    Ok(item)
}

fn valid_limit(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|n| n > 0 && n <= MAX_MESSAGES as u64)
}
fn query(a: &Value) -> Output {
    let cid = identifier(&a["cid"])?;
    if !valid_limit(&a["limit"]) {
        return Err(format!("聊天条数请指定为 1 至 {MAX_MESSAGES}。"));
    }
    let (start, end) = if let Some(at) = a["at"].as_u64() {
        (at, at)
    } else {
        let now = a["now"].as_u64().ok_or(INVALID_QUERY)?;
        (now.saturating_sub(DAYS * 86400), now)
    };
    let mut request = json!({
        "scope":{"kind":"contact","conversationId":cid},
        "timeRange":{"kind":"absolute","startTime":start,"endTime":end},
        "direction":a["direction"],"order":"desc","limit":a["limit"]
    });
    if !text(&a["messageType"]).is_empty() {
        request["messageTypes"] = json!([a["messageType"]]);
    }
    Ok(request)
}

fn chat(a: &Value) -> Output {
    let cid = identifier(&a["cid"])?;
    let data = &a["result"];
    let scope = &data["scope"];
    let rows = data["messages"].as_array().ok_or(INVALID_QUERY)?;
    if data["status"] != "completed"
        || scope["kind"] != "contact"
        || scope["conversationCount"] != 1
        || data["target"]["type"] != "user"
        || !valid_limit(&a["limit"])
        || rows.len() as u64 > a["limit"].as_u64().unwrap_or_default()
    {
        return Err(INVALID_QUERY.into());
    }
    if a["direction"] == "to_target" {
        if rows.len() != 1 || rows[0]["direction"] != "to_target" {
            return Err("video_account_unverified".into());
        }
        let msg = message(&rows[0], &cid)?;
        let ts = msg["timestamp"]
            .as_u64()
            .ok_or("video_account_unverified")?;
        return Ok(json!({"reference":rows[0]["messageRef"],"timestamp":ts,"seconds":seconds(ts)}));
    }
    let reference = a["reference"].as_str();
    let mut messages = vec![];
    for row in rows.iter().rev() {
        let item = message(row, &cid)?;
        if reference.is_some_and(|r| row["messageRef"] != r) {
            continue;
        }
        messages.push(item);
    }
    if let Some(r) = reference {
        if messages.len() != 1 || messages[0]["mediaRef"] != format!("{}.{r}", a["at"]) {
            return Err("该媒体引用在绑定的会话或时间范围内已无法核实。".into());
        }
    }
    Ok(
        json!({"contact":{"id":cid,"name":text(&data["target"]["displayName"])},"count":messages.len(),"rangeDays":DAYS,"messages":messages}),
    )
}

fn plan(a: &Value) -> Output {
    let cid = identifier(&a["cid"])?;
    let voice = &a["transcribeVoice"];
    let photos = &a["includeImages"];
    let media = &a["mediaKind"];
    let target = &a["photoRef"];
    if !valid_limit(&a["limit"])
        || !photos.is_boolean()
        || !(voice.is_null() || voice.is_boolean())
        || !(media.is_null() || matches!(text(media), "video" | "voice"))
        || (!target.is_null() && !media.is_null())
    {
        return Err("聊天读取参数无效。".into());
    }
    let mut result = json!({"cid":cid,"transcribe":voice.as_bool().unwrap_or(*photos==true || media=="voice"),"videos":media=="video"});
    if !target.is_null() {
        static REFERENCE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^([0-9]{1,11})\.([a-zA-Z0-9_-]{1,1024})$").unwrap());
        let captures = REFERENCE
            .captures(text(target))
            .ok_or("媒体引用无效，请使用本会话返回的 mediaRef。")?;
        let ts = captures[1].parse::<u64>().map_err(|_| INVALID_REF)?;
        message_id(&captures[2], &cid)?;
        let now = a["now"].as_u64().ok_or(INVALID_QUERY)?;
        if !(now.saturating_sub(DAYS * 86400)..=now).contains(&ts) {
            return Err("该媒体超出可读取的时间范围。".into());
        }
        result["reference"] = json!(&captures[2]);
        result["at"] = json!(ts);
    }
    Ok(result)
}
fn videos(a: &Value) -> Value {
    let mut result = a["videos"].clone();
    let files = list(&a["files"]["messages"]);
    let mut rows: Vec<_> = list(&result["messages"])
        .iter()
        .filter(|m| m["messageType"] == "video")
        .chain(files.iter().filter(|m| m["videoFile"] == true))
        .collect();
    rows.sort_by_key(|m| m["timestamp"].as_u64().unwrap_or_default());
    let start = rows
        .len()
        .saturating_sub(a["limit"].as_u64().unwrap_or_default() as usize);
    result["messages"] = json!(&rows[start..]);
    result["count"] = json!(list(&result["messages"]).len());
    if files.len() == MAX_MESSAGES {
        result["fileScanLimit"] = json!(MAX_MESSAGES);
    }
    result
}

fn voice_plan(rows: &[Value]) -> Value {
    let mut refs = Vec::new();
    let mut pending = json!({});
    let mut patches = Vec::new();
    for (i, row) in rows.iter().enumerate().rev() {
        if row["messageType"] != "voice" {
            continue;
        }
        let fields = if !text(&row["voiceTranscript"]).trim().is_empty() {
            json!({"voiceTranscriptState":"transcribed"})
        } else if row["voiceTranscriptState"] == "failed" {
            json!({"voiceTranscriptCode":"previously_failed"})
        } else if let Some((_, reference)) = text(&row["mediaRef"]).split_once('.') {
            if pending.get(reference).is_none() {
                refs.push(reference);
                pending[reference] = json!([]);
            }
            if let Some(indices) = pending[reference].as_array_mut() {
                indices.push(json!(i));
            }
            continue;
        } else {
            json!({"voiceTranscriptState":"unavailable","voiceTranscriptCode":UNVERIFIED})
        };
        patches.push(json!([i, fields]));
    }
    json!({"batches":refs.chunks(MAX_VOICE_BATCH).collect::<Vec<_>>(),"pending":pending,"patches":patches,"waitSeconds":7})
}

fn voice_batch(a: &Value) -> Value {
    let batch = list(&a["batch"]);
    let data = &a["result"];
    let mut items = HashMap::new();
    let status = text(&data["status"]);
    let mut failure = a["failure"].as_str();
    if failure.is_none() {
        if status == "completed" && data["items"].is_array() {
            for item in list(&data["items"]) {
                if let Some(id) = item["messageRef"]
                    .as_str()
                    .filter(|_| batch.contains(&item["messageRef"]))
                {
                    // Multiple responses for one ref are ambiguous even if the texts agree.
                    items
                        .entry(id)
                        .and_modify(|old| *old = &Value::Null)
                        .or_insert(item);
                }
            }
        } else {
            failure = Some(match status {
                "busy"
                | "voice_model_not_ready"
                | "voice_transcription_unavailable"
                | "knowledge_unavailable" => status,
                _ => "service_unavailable",
            });
        }
    }
    let mut fields = json!({});
    for reference in batch.iter().filter_map(Value::as_str) {
        let item = items.get(reference).copied().unwrap_or(&Value::Null);
        let transcript = text(&item["transcript"]).trim();
        fields[reference] = match text(&item["state"]) {
            "transcribed" if !transcript.is_empty() => {
                json!({"voiceTranscriptState":"transcribed","voiceTranscript":transcript})
            }
            "pending" => {
                json!({"voiceTranscriptState":"pending","voiceTranscriptCode":"still_processing"})
            }
            "failed" => {
                let code = match text(&item["code"]) {
                    c @ ("previously_failed"
                    | "recognition_timeout"
                    | "recognition_failed"
                    | "cancelled"
                    | "voice_model_not_ready"
                    | "not_connected"
                    | "invalid_message_ref"
                    | "message_not_found"
                    | "not_voice_message") => c,
                    _ => "recognition_failed",
                };
                json!({"voiceTranscriptState":"failed","voiceTranscriptCode":code})
            }
            _ => {
                json!({"voiceTranscriptState":"unavailable","voiceTranscriptCode":failure.unwrap_or("unverified_result")})
            }
        };
    }
    json!({"failure":failure,"fields":fields})
}

fn scoped_log(a: &Value) -> Output {
    let contact = &a["result"]["contact"];
    let user = text(&contact["m_nsUsrName"]);
    if contact["md5"] != a["cid"] || contact["type"] != "user" || user.is_empty() {
        return Err("contact_unverified".into());
    }
    let rows = a["result"]["messages"].as_array().ok_or(UNVERIFIED)?;
    Ok(json!([user, rows]))
}

fn verified_row(a: &Value) -> Output {
    let mid = message_id(text(&a["reference"]), text(&a["cid"]))?.ok_or(UNVERIFIED)?;
    let mut matched = list(&a["log"][1])
        .iter()
        .filter(|row| id_string(&row["id"]).as_deref() == Some(mid.as_str()));
    let row = matched.next().ok_or(UNVERIFIED)?;
    let ts = a["timestamp"].as_u64().ok_or(UNVERIFIED)?;
    if matched.next().is_some()
        || row["sessionId"] != a["log"][0]
        || row["createTime"] != seconds(ts)
        || !row["isSender"].is_boolean()
        || row["isSender"] != a["isSender"]
    {
        return Err(UNVERIFIED.into());
    }
    Ok(row.clone())
}

fn sticker_url(url: &str) -> Output {
    static CDN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?i:https?)://((?:vweixinf|wxapp)\.tc\.qq\.com/[0-9]{1,5}/[0-9]{1,8}/stodownload\?[^#]+)#?$").unwrap()
    });
    if url.len() > 8192 || !url.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(BAD_MEDIA.into());
    }
    let m = CDN.captures(url).ok_or(BAD_MEDIA)?;
    Ok(json!(format!("https://{}", &m[1])))
}
fn photo(a: &Value) -> Output {
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^/api/v1/media/[A-Za-z0-9_-]{1,64}(?:(?:%3[Aa]|:)[A-Za-z0-9_-]{1,128})?$")
            .unwrap()
    });
    let row = &a["row"];
    let sticker = a["kind"] == "sticker";
    let kind = text(&row["type"]);
    if !(if sticker {
        matches!(kind, "表情包" | "sticker")
    } else {
        matches!(kind, "图片" | "image")
    }) {
        return Err(UNVERIFIED.into());
    }
    let media = &row["media"];
    if media["available"] == true && media["type"] == "image" {
        let url = text(&media["url"]);
        if !LOCAL.is_match(url) {
            return Err("local_media_unverified".into());
        }
        return Ok(json!({"url":url,"local":true}));
    }
    if !sticker {
        return Err("local_media_missing".into());
    }
    let data = &row["contentData"];
    let hash = text(&data["md5"]);
    if data["type"] != "sticker" || !hex_id(hash) {
        return Err(BAD_MEDIA.into());
    }
    Ok(
        json!({"url":sticker_url(text(&data["url"]))?,"local":false,"md5":hash.to_ascii_lowercase()}),
    )
}
fn mime(a: &Value) -> Output {
    if a.get("expected") != a.get("actual") {
        return Err("sticker_content_unverified".into());
    }
    let head = text(&a["head"]);
    let result = if head.starts_with("89504e470d0a1a0a") {
        "image/png"
    } else if head.starts_with("ffd8ff") {
        "image/jpeg"
    } else if head.starts_with("474946383761") || head.starts_with("474946383961") {
        "image/gif"
    } else if head.starts_with("52494646") && head.get(16..24) == Some("57454250") {
        "image/webp"
    } else {
        return Err("unsupported_image_data".into());
    };
    Ok(json!(result))
}

fn select_visual(a: &Value) -> Value {
    let requested = a["includeImages"] == true;
    let mut states = Vec::new();
    let mut descriptions = Vec::new();
    let mut selected = Vec::new();
    let mut groups = json!({});
    let mut has_video = false;
    for (i, row) in list(&a["messages"]).iter().enumerate().rev() {
        let kind = text(&row["messageType"]);
        if !matches!(kind, "image" | "sticker" | "video") && row["videoFile"] != true {
            continue;
        }
        let verified = row["mediaRef"].is_string();
        let video = matches!(kind, "video" | "file");
        // Do not fetch any extra rows, probe the active account, consume an
        // image slot, or interpret a poster image as first-frame evidence.
        if video && requested && verified && a["videoSupported"] == false {
            states.push(json!([i, "video_source_platform_unsupported"]));
            descriptions.push(json!([
                i,
                "本机没有获授权的历史视频来源，未读取视频画面和声音。"
            ]));
            continue;
        }
        let state = if !verified {
            UNVERIFIED
        } else if requested {
            "not_selected"
        } else {
            "not_requested"
        };
        states.push(json!([i, state]));
        if !requested || !verified || (video && has_video) || selected.len() >= MAX_IMAGES {
            continue;
        }
        has_video |= video;
        selected.push(i);
        let ts = seconds(row["timestamp"].as_u64().unwrap_or_default()).to_string();
        if groups.get(&ts).is_none() {
            groups[&ts] = json!([]);
        }
        if let Some(indices) = groups[&ts].as_array_mut() {
            indices.push(json!(i));
        }
    }
    json!({"states":states,"selected":selected,"groups":groups,"descriptions":descriptions})
}

fn allocate(a: &Value) -> Value {
    let mut budget = a["budget"]
        .as_u64()
        .unwrap_or_default()
        .min(12 * 1024 * 1024);
    let mut index = 0;
    let mut updates = Vec::new();
    for outcome in list(&a["outcomes"]) {
        let mut fields = json!({"visualState":outcome["state"]});
        if let Some(bytes) = outcome["size"].as_u64() {
            if bytes > budget {
                updates.push(json!({"visualState":"image_budget_reached"}));
                continue;
            }
            budget -= bytes;
            index += 1;
            fields["imageIndex"] = json!(index);
        }
        if !text(&outcome["description"]).is_empty() {
            fields["visualDescription"] = outcome["description"].clone();
        }
        updates.push(fields);
    }
    Value::Array(updates)
}

pub fn dispatch(op: &str, args: Value) -> Output {
    let a = &args;
    match op {
        "name" => name(&a["name"]),
        "resolve" => resolve(a),
        "plan" => plan(a),
        "query" => query(a),
        "chat" => chat(a),
        "videos" => Ok(videos(a)),
        "voicePlan" => Ok(voice_plan(list(&a["messages"]))),
        "voiceBatch" => Ok(voice_batch(a)),
        "log" => scoped_log(a),
        "row" => verified_row(a),
        "photo" => photo(a),
        "mime" => mime(a),
        "visual" => Ok(select_visual(a)),
        "retry" => Ok(match (text(&a["state"]), a["attempt"].as_u64()) {
            ("local_media_not_found", Some(0)) => Value::Null,
            ("local_media_not_found", _) => json!("local_media_missing"),
            _ => a["state"].clone(),
        }),
        "allocate" => Ok(allocate(a)),
        _ => Err("无法识别的联系人读取操作。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_identity_is_scoped_and_typed() {
        // Unpadded base64url of {"c":"a","m":123}
        let reference = "eyJjIjoiYSIsIm0iOjEyM30";
        assert_eq!(message_id(reference, "a").unwrap().as_deref(), Some("123"));
        assert_eq!(message_id(reference, "b").unwrap_err(), INVALID_REF);
        for malformed in ["", "x", "eyJjIjoiYSJ9=", "not-a-message"] {
            assert_eq!(message_id(malformed, "a").unwrap_err(), INVALID_REF);
        }
    }

    #[test]
    fn ambiguous_voice_does_not_supply_words() {
        let item = json!({"messageRef":"test","state":"transcribed","transcript":"ignored"});
        let result = voice_batch(
            &json!({"batch":["test"],"result":{"status":"completed","items":[item,item]}}),
        );
        assert_eq!(
            result["fields"]["test"]["voiceTranscriptCode"],
            "unverified_result"
        );
        assert!(!result.to_string().contains("ignored"));
    }

    #[test]
    fn validate_sticker_transport_before_download() {
        assert_eq!(
            sticker_url("http://wxapp.tc.qq.com/1/2/stodownload?key=mock").unwrap(),
            "https://wxapp.tc.qq.com/1/2/stodownload?key=mock"
        );
        for url in [
            "https://wxapp.tc.qq.com.invalid/1/2/stodownload?key=mock",
            "http://wxapp.tc.qq.com@other.invalid/1/2/stodownload?key=mock",
            "https://wxapp.tc.qq.com/1/2/stodownload?key=mock#fragment",
        ] {
            assert_eq!(sticker_url(url).unwrap_err(), BAD_MEDIA);
        }
    }

    #[test]
    fn image_budget_is_shared_and_indexing_skips_missing_media() {
        let updates = allocate(&json!({"budget":5,"outcomes":[
            {"state":"attached","size":3},{"state":"attached","size":4},
            {"state":"unavailable","size":null},{"state":"attached","size":2}
        ]}));
        assert_eq!(updates[0]["imageIndex"], 1);
        assert_eq!(updates[1]["visualState"], "image_budget_reached");
        assert!(updates[2].get("imageIndex").is_none());
        assert_eq!(updates[3]["imageIndex"], 2);
    }
}
