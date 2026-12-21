use super::*;

// Inputs describe a host-owned asset. The plan uses stable indices, so no
// ciphertext, decryption keys, or content buffers enter the WASM boundary.
pub(super) fn sources(items: &[V]) -> V {
    let mut images = Vec::new();
    let mut files = Vec::new();
    let mut has_files = false;
    let direct = items.iter().enumerate().map(|(i, v)| (i, false, v));
    let quoted = items
        .iter()
        .enumerate()
        .find(|(_, v)| v.get("quote").is_some())
        .map(|(i, v)| (i, true, &v["quote"]));
    for (i, quoted, v) in direct.chain(quoted) {
        let prefix = if quoted { "quoted-" } else { "" };
        let image = if v["image"] == true {
            Some(("image_item", "image", false))
        } else if v["imagePreview"] == true {
            Some(("image_item", "image-preview", true))
        } else if v["imagePresent"] == true && !quoted {
            Some(("image_item", "image", false))
        } else if v["videoPreview"] == true {
            Some(("video_item", "video-preview", true))
        } else {
            None
        };
        if let Some((key, label, preview)) = image {
            let suffix = if images.is_empty() {
                String::new()
            } else {
                format!("-{}", images.len() + 1)
            };
            images.push(
                json!({"index":i,"quoted":quoted,"key":key,"preview":preview,
                "name":format!("{prefix}{label}{suffix}")}),
            );
        }
        let (key, name, size) = if v["video"] == true {
            ("video_item", format!("{prefix}video-original"), None)
        } else if v["voice"] == true {
            let ext = match s(&v["encoding"]) {
                "1" => "pcm",
                "2" => "adpcm",
                "4" => "spx",
                "5" => "amr",
                "6" => "silk",
                "7" => "mp3",
                "8" => "ogg",
                _ => "bin",
            };
            ("voice_item", format!("{prefix}voice.{ext}"), None)
        } else if v["filePresent"] == true && (!quoted || v["file"] == true) {
            has_files = true;
            if v["fileObject"] != true {
                continue;
            }
            let name = if present(&v["name"]) {
                trim(s(&v["name"])).to_owned()
            } else if files.is_empty() {
                "file".to_owned()
            } else {
                format!("file-{}", files.len() + 1)
            };
            ("file_item", name, time(&v["size"]))
        } else {
            continue;
        };
        has_files = true;
        files.push(json!({"index":i,"quoted":quoted,"key":key,"name":name,"size":size}));
    }
    json!({"images":images, "files":files,"hasFiles":has_files})
}

pub(super) fn inbound(a: &V) -> V {
    if a["media"] == true {
        if a["awaiting"] == true {
            return json!("question");
        }
        if a["decision"] == true || a["approval"] == true {
            return json!("approval");
        }
    }
    if a["decision"] == true
        && a["owner"] == true
        && a["type"] == 1
        && a["count"] == 1
        && a["native"] == true
        && clear(a, &["group", "reply", "media"])
    {
        return json!("direct");
    }
    V::Null
}

#[test]
fn quote_is_one_level_and_first_only() {
    let items = json!([{"voice":true,"encoding":"6","quote":{"imagePreview":true,"quote":{"image":true}}},
        {"quote":{"image":true},"filePresent":true,"fileObject":true,"name":" 测试 ","size":-1}]);
    let plan = sources(rows(&items));
    assert_eq!(rows(&plan["images"]).len(), 1);
    assert_eq!(plan["images"][0]["name"], "quoted-image-preview");
    assert_eq!(plan["files"][0]["name"], "voice.silk");
    assert_eq!(plan["files"][1]["name"], "测试");
    assert_eq!(plan["files"][1]["size"], V::Null);
}
