//! Parse top-level ISO BMFF boxes in the native helper without encoding video
//! data as JSON. The caller only provides bytes of an already verified message.
use std::io::{self, Read};

pub const MAX_VIDEO: usize = 64 * 1024 * 1024;

fn movie(mut data: &[u8]) -> bool {
    let (mut moov, mut mdat) = (false, false);
    for _ in 0..32768 {
        if data.is_empty() {
            return moov && mdat;
        }
        let Some(header) = data.get(..8) else {
            return false;
        };
        let (size, start) = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
            0 => (data.len(), 8),
            1 => {
                let Some(extended) = data.get(8..16) else {
                    return false;
                };
                let Ok(len) = usize::try_from(u64::from_be_bytes(extended.try_into().unwrap()))
                else {
                    return false;
                };
                (len, 16)
            }
            len => (len as usize, 8),
        };
        if size < start || size > data.len() {
            return false;
        }
        moov |= &header[4..] == b"moov";
        mdat |= &header[4..] == b"mdat" && size > start;
        data = &data[size..];
    }
    data.is_empty() && moov && mdat
}

pub fn probe(input: impl Read) -> io::Result<bool> {
    let mut bytes = Vec::new();
    input.take(MAX_VIDEO as u64 + 1).read_to_end(&mut bytes)?;
    Ok(bytes.len() <= MAX_VIDEO && movie(&bytes))
}

#[test]
fn only_self_contained_boxes() {
    let fixture = b"\0\0\0\x08moov\0\0\0\x09mdat!";
    assert!(movie(fixture));
    assert!(movie(b"\0\0\0\x01moov\0\0\0\0\0\0\0\x10\0\0\0\0mdat!"));
    assert!(!movie(&fixture[..16]));
    assert!(!movie(b"\0\0\0\x01moov\xff\xff\xff\xff\xff\xff\xff\xff"));
    assert!(!movie(b"\0\0\0\x08moov\0\0\0\x08mdat"));
    assert!(!movie(b"https://fixture.invalid/movie"));
    assert!(!movie(&[fixture.as_slice(), b"outside"].concat()));
}
