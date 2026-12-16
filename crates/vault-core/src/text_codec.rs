//! Shared lossless text encoding detector & encoder used by text preview,
//! text editing (`read_text_file` / `update_text_file`), and `media_info` inspection.

use crate::error::{VaultError, VaultResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16LeBom,
    Utf16BeBom,
    Utf16LeNoBom,
    Utf16BeNoBom,
    UnsupportedLossy,
}

impl TextEncoding {
    pub fn label(self) -> &'static str {
        match self {
            TextEncoding::Utf8 => "UTF-8",
            TextEncoding::Utf8Bom => "UTF-8 (BOM)",
            TextEncoding::Utf16LeBom => "UTF-16 LE",
            TextEncoding::Utf16BeBom => "UTF-16 BE",
            TextEncoding::Utf16LeNoBom => "UTF-16 LE (无 BOM)",
            TextEncoding::Utf16BeNoBom => "UTF-16 BE (无 BOM)",
            TextEncoding::UnsupportedLossy => "非 UTF-8 编码 (如 GBK / ANSI)",
        }
    }

    pub fn has_bom(self) -> bool {
        matches!(
            self,
            TextEncoding::Utf8Bom | TextEncoding::Utf16LeBom | TextEncoding::Utf16BeBom
        )
    }

    pub fn is_lossless_editable(self) -> bool {
        !matches!(self, TextEncoding::UnsupportedLossy)
    }
}

#[derive(Debug, Clone)]
pub struct DecodedText {
    pub content: String,
    pub encoding: TextEncoding,
}

fn try_decode_utf16_strict(bytes: &[u8], little_endian: bool) -> Option<String> {
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| {
            if little_endian {
                u16::from_le_bytes(c)
            } else {
                u16::from_be_bytes(c)
            }
        })
        .collect();
    String::from_utf16(&units).ok()
}

/// Detects encoding and decodes bytes cleanly.
/// Never silently treats UTF-16 or non-UTF-8 binary data as editable UTF-8.
pub fn decode_text_bytes(raw: &[u8]) -> DecodedText {
    if raw.is_empty() {
        return DecodedText {
            content: String::new(),
            encoding: TextEncoding::Utf8,
        };
    }

    // 1. UTF-8 with BOM
    if let Some(rest) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(rest) {
            return DecodedText {
                content: s.to_string(),
                encoding: TextEncoding::Utf8Bom,
            };
        }
        return DecodedText {
            content: String::from_utf8_lossy(rest).into_owned(),
            encoding: TextEncoding::UnsupportedLossy,
        };
    }

    // 2. UTF-16 LE with BOM
    if let Some(rest) = raw.strip_prefix(&[0xFF, 0xFE]) {
        if let Some(s) = try_decode_utf16_strict(rest, true) {
            return DecodedText {
                content: s,
                encoding: TextEncoding::Utf16LeBom,
            };
        }
        let lossy_units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_le_bytes(c))
            .collect();
        return DecodedText {
            content: String::from_utf16_lossy(&lossy_units),
            encoding: TextEncoding::UnsupportedLossy,
        };
    }

    // 3. UTF-16 BE with BOM
    if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        if let Some(s) = try_decode_utf16_strict(rest, false) {
            return DecodedText {
                content: s,
                encoding: TextEncoding::Utf16BeBom,
            };
        }
        let lossy_units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_be_bytes(c))
            .collect();
        return DecodedText {
            content: String::from_utf16_lossy(&lossy_units),
            encoding: TextEncoding::UnsupportedLossy,
        };
    }

    // 4. Heuristic BOM-less UTF-16 detection when NUL bytes are present
    if raw.contains(&0) {
        if raw.len() >= 4 && raw.len().is_multiple_of(2) {
            let sample = &raw[..raw.len().min(4096)];
            let pairs = sample.len() / 2;
            let odd_zeros = sample
                .as_chunks::<2>()
                .0
                .iter()
                .filter(|c| c[1] == 0 && c[0] != 0)
                .count();
            let even_zeros = sample
                .as_chunks::<2>()
                .0
                .iter()
                .filter(|c| c[0] == 0 && c[1] != 0)
                .count();
            if odd_zeros * 4 >= pairs && odd_zeros > even_zeros * 2 {
                if let Some(s) = try_decode_utf16_strict(raw, true) {
                    return DecodedText {
                        content: s,
                        encoding: TextEncoding::Utf16LeNoBom,
                    };
                }
            } else if even_zeros * 4 >= pairs && even_zeros > odd_zeros * 2 {
                if let Some(s) = try_decode_utf16_strict(raw, false) {
                    return DecodedText {
                        content: s,
                        encoding: TextEncoding::Utf16BeNoBom,
                    };
                }
            }
        }
        return DecodedText {
            content: String::from_utf8_lossy(raw).into_owned(),
            encoding: TextEncoding::UnsupportedLossy,
        };
    }

    // 5. Strict UTF-8
    if let Ok(s) = std::str::from_utf8(raw) {
        return DecodedText {
            content: s.to_string(),
            encoding: TextEncoding::Utf8,
        };
    }

    // 6. Non-UTF-8 legacy encoding (GBK / Shift-JIS / Latin-1 etc.) -> read-only lossy preview
    DecodedText {
        content: String::from_utf8_lossy(raw).into_owned(),
        encoding: TextEncoding::UnsupportedLossy,
    }
}

/// Encodes text back using the exact preserved encoding/BOM. Refuses lossy encodings to prevent data corruption.
pub fn encode_text_bytes(content: &str, encoding: TextEncoding) -> VaultResult<Vec<u8>> {
    match encoding {
        TextEncoding::Utf8 => Ok(content.as_bytes().to_vec()),
        TextEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(3 + content.len());
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(content.as_bytes());
            Ok(out)
        }
        TextEncoding::Utf16LeBom => {
            let mut out = Vec::with_capacity(2 + content.len() * 2);
            out.extend_from_slice(&[0xFF, 0xFE]);
            for u in content.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            Ok(out)
        }
        TextEncoding::Utf16BeBom => {
            let mut out = Vec::with_capacity(2 + content.len() * 2);
            out.extend_from_slice(&[0xFE, 0xFF]);
            for u in content.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            Ok(out)
        }
        TextEncoding::Utf16LeNoBom => {
            let mut out = Vec::with_capacity(content.len() * 2);
            for u in content.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            Ok(out)
        }
        TextEncoding::Utf16BeNoBom => {
            let mut out = Vec::with_capacity(content.len() * 2);
            for u in content.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            Ok(out)
        }
        TextEncoding::UnsupportedLossy => Err(VaultError::InvalidInput(
            "当前文本文件为非 UTF-8/UTF-16 编码，为避免有损覆写损坏原文，已拒绝直接保存（请先解密导出后再编辑）"
                .to_string(),
        )),
    }
}
