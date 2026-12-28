//! Exactly the renderer's stableVoiceSongId: normalize before hashing UTF-16,
//! including surrogate pairs rather than UTF-8 bytes or Unicode scalar values.
pub fn stable_song_id(path: &str, project_dir: Option<&str>) -> String {
    let project = project_dir.filter(|p| !p.is_empty());
    let flat = normalized_path(project.unwrap_or(path));
    let key = format!(
        "{}:{flat}",
        if project.is_some() { "project" } else { "file" }
    );
    let (mut h1, mut h2) = (0x811c9dc5u32, 0x01000193u32);
    for c in key.encode_utf16() {
        h1 = (h1 ^ u32::from(c)).wrapping_mul(0x01000193);
        h2 = (h2 ^ u32::from(c)).wrapping_mul(0x85ebca6b);
    }
    format!("song-{h1:08x}{h2:08x}")
}

pub(super) fn normalized_path(source: &str) -> String {
    let bytes = source.as_bytes();
    let slash = |b| b == b'/' || b == b'\\';
    let windows =
        (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && slash(bytes[2]))
            || (bytes.len() >= 3 && slash(bytes[0]) && slash(bytes[1]) && !slash(bytes[2]));
    let mut flat = String::new();
    for c in source.chars() {
        let c = if c == '\\' { '/' } else { c };
        if c != '/' || !flat.ends_with('/') {
            flat.push(c);
        }
    }
    if flat.len() > 1 && flat.ends_with('/') {
        flat.pop();
    }
    if windows { flat.to_lowercase() } else { flat }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agrees_with_typescript_vectors() {
        let cases: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../tests/fixtures/voice-takes/song-ids.json"
        ))
        .unwrap();
        for c in cases.as_array().unwrap() {
            assert_eq!(
                stable_song_id(c["path"].as_str().unwrap(), c["projectDir"].as_str()),
                c["songId"].as_str().unwrap(),
                "{c}"
            );
        }
    }
}
