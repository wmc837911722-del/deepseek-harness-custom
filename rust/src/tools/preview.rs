//! Secretary media rules. The host is responsible for base64 conversion,
//! decoding, pinned descriptors and the selected account's storage location.
use regex::Regex;
use serde_json::{json, Value as V};
use std::collections::BTreeSet;

const MIB: u64 = 1024 * 1024;
const MAX_IMAGE: u64 = 12 * MIB;
const MAX_VIDEO: u64 = 64 * MIB;
const MAX_ENTRIES: usize = 20_000;
const UNVERIFIED: &str = "video_source_unverified";
const ACCOUNT: &str = "video_account_unverified";

fn s(v: &V) -> &str {
    v.as_str().unwrap_or("")
}

fn limits() -> V {
    json!({
        "image":{"source":MAX_IMAGE, "encoded":4*MAX_IMAGE.div_ceil(3), "timeout":6,"wire":4*(4*MIB).div_ceil(3)+4096},
        "video":{"source":MAX_VIDEO, "timeout":15,"wire":4*(3*MIB).div_ceil(3)+8192, "entries":MAX_ENTRIES, "settings":128*1024},
        "response":4*MIB, "media":8*MIB, "totalMedia":12*MIB
    })
}

fn output(a: &V) -> Result<V, String> {
    let video = a["kind"] == "video";
    let (maximum, overhead, invalid, failed) = match s(&a["kind"]) {
        "video" => (
            3 * MIB,
            8192,
            "本机未能生成有效的视频预览。",
            "视频无法解码、没有可读取的视频轨道，或超出预览范围。",
        ),
        "image" => (
            4 * MIB,
            4096,
            "本机图片预览组件未能生成有效画面。",
            "图片损坏、格式不受支持或超过安全解码范围。",
        ),
        _ => return Err("未知预览类型。".into()),
    };
    if a["exit"] != 0
        || a["wire"]
            .as_u64()
            .is_none_or(|n| n > 4 * maximum.div_ceil(3) + overhead)
    {
        return Err(failed.into());
    }
    let mime = match (s(&a["mime"]), s(&a["head"])) {
        ("image/jpeg", h) if h.starts_with("ffd8ff") => "image/jpeg",
        ("image/png", "89504e470d0a1a0a") if !video => "image/png",
        _ => return Err(invalid.into()),
    };
    if a["size"].as_u64().is_none_or(|n| n == 0 || n > maximum)
        || s(&a["description"]).trim().is_empty()
    {
        return Err(invalid.into());
    }
    Ok(json!({"type":"image","mimeType":mime}))
}

fn size(v: &V) -> Option<u64> {
    v.as_u64()
        .or_else(|| {
            let n = v.as_str()?;
            if n.len() > 16 || n.starts_with('0') || !n.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            n.parse().ok()
        })
        .filter(|n| *n > 0)
}

fn claim(a: &V) -> Result<V, String> {
    let row = &a["row"];
    let t = a["timestamp"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or(UNVERIFIED)?;
    let seconds = if t >= 1_000_000_000_000 { t / 1000 } else { t };
    if row["createTime"] != seconds {
        return Err(UNVERIFIED.into());
    }
    let meta = &row["contentData"];
    let (filename, keys, bucket) = match (s(&a["kind"]), s(&meta["type"])) {
        ("video", "video") => (None, ["md5", "newMd5", "rawMd5"], "video"),
        ("file", "share")
            if [json!(6), json!(74), json!("6"), json!("74")].contains(&meta["typeVal"]) =>
        {
            let name = s(&meta["title"]);
            if name.chars().count() > 255
                || name.chars().any(|ch| ch < ' ' || matches!(ch, '/' | '\\'))
                || !name.rsplit_once('.').is_some_and(|(stem, ext)| {
                    !stem.is_empty()
                        && matches!(ext.to_ascii_lowercase().as_str(), "mp4" | "m4v" | "mov")
                })
            {
                return Err(UNVERIFIED.into());
            }
            (Some(name), ["md5", "fileMd5", "filemd5"], "file")
        }
        _ => return Err(UNVERIFIED.into()),
    };
    let digests: BTreeSet<String> = keys
        .iter()
        .map(|k| s(&meta[*k]))
        .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
        .collect();
    let size = [
        "byteLength",
        "sizeBytes",
        "fileSize",
        "totalLen",
        "totallen",
    ]
    .iter()
    .find_map(|k| size(&meta[*k]))
    .ok_or(UNVERIFIED)?;
    if digests.is_empty() {
        return Err(UNVERIFIED.into());
    }
    if size > MAX_VIDEO {
        return Err("video_too_large".into());
    }
    let id = s(&a["accountId"]);
    if !Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
        .unwrap()
        .is_match(id)
    {
        return Err(ACCOUNT.into());
    }
    Ok(
        json!({"seconds":seconds,"filename":filename,"bucket":bucket,"size":size,"digests":digests,"budget":2*MAX_VIDEO}),
    )
}

fn account(a: &V) -> Result<V, String> {
    let id = s(&a["accountId"]);
    let suffix = Regex::new(r"^_[0-9a-fA-F]{1,12}$").unwrap();
    let matches = |name: &str| {
        name == id
            || name
                .strip_prefix(id)
                .is_some_and(|rest| suffix.is_match(rest))
    };
    if s(&a["root"]) != "xwechat_files" {
        return matches(s(&a["root"]))
            .then_some(V::Null)
            .ok_or_else(|| ACCOUNT.into());
    }
    let mut names = a["names"]
        .as_array()
        .ok_or(ACCOUNT)?
        .iter()
        .filter(|n| matches(s(n)));
    let name = names.next().ok_or(ACCOUNT)?;
    if names.next().is_some() {
        return Err(ACCOUNT.into());
    }
    Ok(name.clone())
}

fn candidates(a: &V) -> Result<V, String> {
    let names = a["names"].as_array().ok_or(UNVERIFIED)?;
    if names.len() > MAX_ENTRIES {
        return Err("video_lookup_limit".into());
    }
    let claim = &a["claim"];
    let (pattern, preferred) = if let Some(name) = claim["filename"].as_str() {
        let (stem, ext) = name.rsplit_once('.').ok_or(UNVERIFIED)?;
        (
            format!(
                r"(?i)^{}(?:\([0-9]+\))?\.{}$",
                regex::escape(stem),
                regex::escape(ext)
            ),
            BTreeSet::from([name.to_lowercase()]),
        )
    } else {
        let hashes = claim["digests"].as_array().ok_or(UNVERIFIED)?;
        let preferred = hashes
            .iter()
            .flat_map(|h| [format!("{}.mp4", s(h)), format!("{}_raw.mp4", s(h))])
            .collect();
        (r"(?i)^[0-9a-f]{32}(?:_raw)?\.mp4$".into(), preferred)
    };
    let names_re = Regex::new(&pattern).map_err(|_| UNVERIFIED)?;
    let mut matched: Vec<_> = names
        .iter()
        .filter_map(V::as_str)
        .filter(|name| names_re.is_match(name))
        .collect();
    matched.sort_unstable_by_key(|name| (!preferred.contains(&name.to_lowercase()), *name));
    Ok(json!(matched))
}

fn verify(a: &V) -> Result<V, String> {
    let c = &a["claim"];
    if c["size"] != a["size"]
        || !c["digests"]
            .as_array()
            .is_some_and(|ds| ds.contains(&a["digest"]))
    {
        return Ok(json!(false));
    }
    if a["size"].as_u64().is_none_or(|n| n < 12)
        || !matches!(
            s(&a["box"]),
            "ftyp" | "moov" | "wide" | "mdat" | "free" | "skip"
        )
    {
        return Err("video_format_unsupported".into());
    }
    Ok(json!(true))
}

pub(super) fn dispatch(op: &str, a: V) -> Result<V, String> {
    match op {
        "limits" => Ok(limits()),
        "output" => output(&a),
        "claim" => claim(&a),
        "account" => account(&a),
        "candidates" => candidates(&a),
        "verify" => verify(&a),
        _ => Err("Unknown preview operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_requires_a_valid_header_and_a_bounded_output() {
        let mut a = json!({"kind":"image","size":15,"wire":100,"head":"89504e470d0a1a0a","mime":"image/png","description":"sample","exit":0});
        assert!(output(&a).is_ok());
        a["size"] = json!(4 * MIB + 1);
        assert!(output(&a).is_err());
        a["size"] = json!(8);
        a["kind"] = json!("video");
        assert!(output(&a).is_err());
        a["mime"] = json!("image/jpeg");
        a["head"] = json!("ffd8ff");
        assert!(output(&a).is_ok());
        a["description"] = json!(" ");
        assert!(output(&a).is_err());
    }
    #[test]
    fn candidate_order_matches_exact_media_then_numbered_duplicates() {
        let a = json!({"claim":{"filename":"a+b.mov"},"names":["a+b(1).mov","ab.mov","a+b.mov","../a+b.mov"]});
        assert_eq!(candidates(&a).unwrap(), json!(["a+b.mov", "a+b(1).mov"]));
    }
}
