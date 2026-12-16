//! Pure-Rust, zero-temp-file, O(1) seekable metadata inspector for encrypted vault blobs.
//! Parses:
//! - Images: PNG (IHDR/pHYs/acTL/tEXt), JPEG (SOF0..15 chroma/precision + JFIF DPI + EXIF IFD),
//!   WebP (VP8/VP8L/VP8X/ANMF), GIF (87a/89a + frame count), BMP, SVG, plus `image` fallback.
//! - Video / Containers: ISOBMFF (MP4/MOV/M4V/M4A — H.264 avcC, H.265 hvcC, AV1 av1C, VP9 vpcC,
//!   AAC esds, Opus dOps, FLAC dfLa, ALAC, FPS via stts, track bitrates via stsz, iTunes tags),
//!   Matroska / WebM (EBML Info + Tracks, skipping Cluster data in O(1)), AVI (RIFF avih/strh/strf).
//! - Audio: MP3 (ID3v2 + MPEG frame + Xing/VBRI VBR), FLAC (STREAMINFO + VORBIS_COMMENT),
//!   WAV (RIFF fmt/data/INFO), OGG (OpusHead / Vorbis + tail granule duration).
//! - Text (encoding, line endings, line/char/word count) & PDF (version, page count, encryption).

use crate::blob::{expected_encrypted_size, BlobHeader, BlobSeekReader};
use crate::models::{
    AudioTrackInfo, FileEntry, FileKind, ImageMetadataInfo, MediaMetadataInfo, PdfMetadataInfo,
    SubtitleTrackInfo, TextMetadataInfo, VaultStorageInfo, VideoTrackInfo,
};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_SHA256_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB synchronous in-RAM SHA-256 cap
const MAX_TEXT_INSPECT_BYTES: usize = 4 * 1024 * 1024; // 4 MiB cap for text statistics

pub struct InspectedDetails {
    pub storage: VaultStorageInfo,
    pub image: Option<ImageMetadataInfo>,
    pub media: Option<MediaMetadataInfo>,
    pub text: Option<TextMetadataInfo>,
    pub pdf: Option<PdfMetadataInfo>,
}

pub fn inspect_blob(
    entry: &FileEntry,
    blob_path: &Path,
    header: BlobHeader,
) -> std::io::Result<InspectedDetails> {
    let encrypted_disk_size = expected_encrypted_size(header.plaintext_len, header.chunk_size);
    let chunk_count = if header.plaintext_len == 0 {
        0
    } else {
        header.plaintext_len.div_ceil(header.chunk_size as u64)
    };

    let mut reader = BlobSeekReader::open(blob_path, header.clone())
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    let sha256 = if reader.len() <= MAX_SHA256_BYTES {
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        reader.seek(SeekFrom::Start(0))?;
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Some(hex::encode(hasher.finalize()))
    } else {
        None
    };

    let storage = VaultStorageInfo {
        blob_id: entry.blob_id.clone(),
        encrypted_disk_size,
        chunk_size: header.chunk_size,
        chunk_count,
        cipher: "XChaCha20-Poly1305 AEAD".to_string(),
        has_thumbnail: entry.thumb_blob_id.is_some(),
        sha256,
    };

    if reader.is_empty() {
        let text = if entry.kind == FileKind::Text {
            Some(TextMetadataInfo {
                encoding: "UTF-8 (空文件)".to_string(),
                line_ending: "无".to_string(),
                line_count: 0,
                char_count: 0,
                word_count: 0,
                truncated: false,
            })
        } else {
            None
        };
        return Ok(InspectedDetails {
            storage,
            image: None,
            media: None,
            text,
            pdf: None,
        });
    }

    reader.seek(SeekFrom::Start(0))?;
    let mut image_info = None;
    let mut media_info = None;
    let mut text_info = None;
    let mut pdf_info = None;

    match entry.kind {
        FileKind::Image => {
            image_info = parse_image_metadata(&mut reader, &entry.name);
        }
        FileKind::Video | FileKind::Audio => {
            media_info = parse_media_metadata(&mut reader, &entry.name);
        }
        FileKind::Text => {
            text_info = parse_text_metadata(&mut reader);
        }
        FileKind::Pdf => {
            pdf_info = parse_pdf_metadata(&mut reader);
        }
        FileKind::Other => {
            // Try sniffing container/image/pdf by magic bytes even for unknown extensions
            if let Some(m) = parse_media_metadata(&mut reader, &entry.name) {
                media_info = Some(m);
            } else {
                let _ = reader.seek(SeekFrom::Start(0));
                if let Some(im) = parse_image_metadata(&mut reader, &entry.name) {
                    image_info = Some(im);
                } else {
                    let _ = reader.seek(SeekFrom::Start(0));
                    pdf_info = parse_pdf_metadata(&mut reader);
                }
            }
        }
    }

    Ok(InspectedDetails {
        storage,
        image: image_info,
        media: media_info,
        text: text_info,
        pdf: pdf_info,
    })
}

// ============================================================================
// Common Formatting Helpers
// ============================================================================

fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        let t = b;
        b = a % b;
        a = t;
    }
    a.max(1)
}

fn format_aspect_ratio(w: u32, h: u32) -> String {
    if w == 0 || h == 0 {
        return "—".to_string();
    }
    let g = gcd(w, h);
    let rw = w / g;
    let rh = h / g;
    if rw <= 32 && rh <= 32 {
        format!("{rw}:{rh}")
    } else {
        let ratio = (w as f64) / (h as f64);
        if (ratio - 16.0 / 9.0).abs() < 0.02 {
            "16:9".to_string()
        } else if (ratio - 9.0 / 16.0).abs() < 0.02 {
            "9:16".to_string()
        } else if (ratio - 4.0 / 3.0).abs() < 0.02 {
            "4:3".to_string()
        } else if (ratio - 3.0 / 2.0).abs() < 0.02 {
            "3:2".to_string()
        } else if (ratio - 21.0 / 9.0).abs() < 0.04 {
            "21:9".to_string()
        } else {
            format!("{ratio:.2}:1")
        }
    }
}

fn format_channel_layout(ch: u16) -> String {
    match ch {
        1 => "单声道 (1.0)".to_string(),
        2 => "立体声 (2.0)".to_string(),
        3 => "2.1 声道".to_string(),
        4 => "四声道 (4.0)".to_string(),
        6 => "5.1 环绕声".to_string(),
        8 => "7.1 环绕声".to_string(),
        n => format!("{n} 声道"),
    }
}

fn read_prefix<R: Read + Seek>(r: &mut R, max_len: usize) -> Vec<u8> {
    let _ = r.seek(SeekFrom::Start(0));
    let mut buf = vec![0u8; max_len];
    let mut total = 0;
    while total < max_len {
        match r.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => break,
        }
    }
    buf.truncate(total);
    buf
}

fn read_exact_at<R: Read + Seek>(r: &mut R, offset: u64, len: usize) -> Option<Vec<u8>> {
    r.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn u16_be(b: &[u8], off: usize) -> Option<u16> {
    Some(u16::from_be_bytes(b.get(off..off + 2)?.try_into().ok()?))
}
fn u32_be(b: &[u8], off: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(off..off + 4)?.try_into().ok()?))
}
fn u64_be(b: &[u8], off: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(off..off + 8)?.try_into().ok()?))
}
fn u16_le(b: &[u8], off: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(off..off + 2)?.try_into().ok()?))
}
fn u32_le(b: &[u8], off: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(off..off + 4)?.try_into().ok()?))
}

// ============================================================================
// 1. IMAGE METADATA PARSER (PNG / JPEG+EXIF / WebP / GIF / BMP / SVG)
// ============================================================================

fn parse_image_metadata(reader: &mut BlobSeekReader, filename: &str) -> Option<ImageMetadataInfo> {
    let head = read_prefix(reader, 256 * 1024);
    if head.len() < 4 {
        return None;
    }

    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        return parse_png(&head);
    }
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return parse_jpeg(&head);
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return parse_webp(&head, reader);
    }
    if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        return parse_gif(reader);
    }
    if head.starts_with(b"BM") {
        return parse_bmp(&head);
    }
    if filename.to_ascii_lowercase().ends_with(".svg") || head.windows(4).any(|w| w == b"<svg") {
        return parse_svg(&head);
    }

    // Fallback via `image` crate header decoder
    if let Ok(fmt) = image::guess_format(&head) {
        if let Ok(reader_img) =
            image::ImageReader::with_format(std::io::Cursor::new(&head), fmt).into_decoder()
        {
            use image::ImageDecoder;
            let (w, h) = reader_img.dimensions();
            let ct = reader_img.color_type();
            let bpp = ct.bits_per_pixel() as u8;
            let channels = ct.channel_count().max(1);
            return Some(ImageMetadataInfo {
                format: format!("{fmt:?}").to_uppercase(),
                width: w,
                height: h,
                aspect_ratio: format_aspect_ratio(w, h),
                megapixels: ((w as f64) * (h as f64)) / 1_000_000.0,
                color_type: format!("{ct:?}"),
                bit_depth_per_channel: Some(bpp / channels),
                bits_per_pixel: Some(bpp),
                has_alpha: ct.has_alpha(),
                chroma_subsampling: None,
                compression: None,
                frame_count: None,
                dpi_x: None,
                dpi_y: None,
                camera_make: None,
                camera_model: None,
                taken_at: None,
                orientation: None,
                software: None,
            });
        }
    }

    None
}

fn parse_png(data: &[u8]) -> Option<ImageMetadataInfo> {
    if data.len() < 33 || &data[12..16] != b"IHDR" {
        return None;
    }
    let width = u32_be(data, 16)?;
    let height = u32_be(data, 20)?;
    let bit_depth = data[24];
    let color_code = data[25];
    let interlace = data[28];

    let (color_type, channels, has_alpha) = match color_code {
        0 => ("灰度 (Grayscale)", 1u8, false),
        2 => ("RGB 真彩色", 3, false),
        3 => ("索引调色板 (Indexed)", 1, false),
        4 => ("灰度 + 透明通道 (Gray+Alpha)", 2, true),
        6 => ("RGBA (含透明通道)", 4, true),
        _ => ("未知色彩模式", 3, false),
    };

    let mut dpi_x = None;
    let mut dpi_y = None;
    let mut frame_count = None;
    let mut software = None;
    let mut has_trns = false;

    let mut pos = 8usize;
    while pos + 12 <= data.len() {
        let len = u32_be(data, pos)? as usize;
        let ctype = &data[pos + 4..pos + 8];
        let payload_start = pos + 8;
        let payload_end = payload_start.saturating_add(len).min(data.len());
        let payload = &data[payload_start..payload_end];

        if ctype == b"pHYs" && payload.len() >= 9 && payload[8] == 1 {
            let ppm_x = u32_be(payload, 0).unwrap_or(0);
            let ppm_y = u32_be(payload, 4).unwrap_or(0);
            if ppm_x > 0 && ppm_y > 0 {
                dpi_x = Some((ppm_x as f64 * 0.0254).round() as u32);
                dpi_y = Some((ppm_y as f64 * 0.0254).round() as u32);
            }
        } else if ctype == b"acTL" && payload.len() >= 4 {
            frame_count = u32_be(payload, 0);
        } else if ctype == b"tRNS" {
            has_trns = true;
        } else if ctype == b"tEXt" {
            if let Some(nul) = payload.iter().position(|&b| b == 0) {
                let key = std::str::from_utf8(&payload[..nul]).unwrap_or("");
                if key.eq_ignore_ascii_case("Software") {
                    let val = String::from_utf8_lossy(&payload[nul + 1..])
                        .trim()
                        .to_string();
                    if !val.is_empty() {
                        software = Some(val);
                    }
                }
            }
        } else if ctype == b"IDAT" || ctype == b"IEND" {
            break;
        }
        pos = payload_start.saturating_add(len).saturating_add(4);
    }

    let compression = if interlace == 1 {
        "Deflate 无损 (Adam7 隔行扫描)"
    } else {
        "Deflate 无损"
    };

    Some(ImageMetadataInfo {
        format: if frame_count.unwrap_or(1) > 1 {
            "APNG (动态 PNG)".to_string()
        } else {
            "PNG".to_string()
        },
        width,
        height,
        aspect_ratio: format_aspect_ratio(width, height),
        megapixels: ((width as f64) * (height as f64)) / 1_000_000.0,
        color_type: if has_trns && !has_alpha {
            format!("{color_type} + 透明色")
        } else {
            color_type.to_string()
        },
        bit_depth_per_channel: Some(bit_depth),
        bits_per_pixel: Some(bit_depth.saturating_mul(channels)),
        has_alpha: has_alpha || has_trns,
        chroma_subsampling: None,
        compression: Some(compression.to_string()),
        frame_count,
        dpi_x,
        dpi_y,
        camera_make: None,
        camera_model: None,
        taken_at: None,
        orientation: None,
        software,
    })
}

fn parse_jpeg(data: &[u8]) -> Option<ImageMetadataInfo> {
    let mut pos = 2usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut precision = None;
    let mut components = 0u8;
    let mut compression = None;
    let mut chroma_subsampling = None;
    let mut dpi_x = None;
    let mut dpi_y = None;
    let mut camera_make = None;
    let mut camera_model = None;
    let mut taken_at = None;
    let mut orientation = None;
    let mut software = None;

    while pos + 4 <= data.len() {
        if data[pos] != 0xFF {
            pos += 1;
            continue;
        }
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            break;
        }
        let marker = data[pos];
        pos += 1;

        if marker == 0xD9 || marker == 0xDA {
            // EOI or SOS (scan data starts)
            break;
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        let seg_len = u16_be(data, pos)? as usize;
        if seg_len < 2 || pos + seg_len > data.len() {
            break;
        }
        let payload = &data[pos + 2..pos + seg_len];

        match marker {
            // SOF markers (skipping DHT 0xC4, JPG 0xC8, DAC 0xCC)
            0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE
            | 0xCF => {
                if payload.len() >= 6 {
                    precision = Some(payload[0]);
                    height = u16_be(payload, 1).unwrap_or(0) as u32;
                    width = u16_be(payload, 3).unwrap_or(0) as u32;
                    components = payload[5];
                    compression = Some(
                        match marker {
                            0xC0 => "Baseline DCT (标准)",
                            0xC1 => "Extended Sequential DCT",
                            0xC2 => "Progressive DCT (渐进式)",
                            0xC3 => "Lossless (无损 JPEG)",
                            _ => "JPEG DCT",
                        }
                        .to_string(),
                    );

                    // Chroma subsampling from Y/Cb/Cr sampling factors
                    if components == 3 && payload.len() >= 6 + 9 {
                        let y_h = (payload[7] >> 4) & 0x0F;
                        let y_v = payload[7] & 0x0F;
                        let cb_h = (payload[10] >> 4) & 0x0F;
                        let cb_v = payload[10] & 0x0F;
                        let sub = match (y_h, y_v, cb_h, cb_v) {
                            (1, 1, 1, 1) => Some("4:4:4 (无色度压缩)"),
                            (2, 1, 1, 1) => Some("4:2:2"),
                            (2, 2, 1, 1) => Some("4:2:0"),
                            (1, 2, 1, 1) => Some("4:4:0"),
                            (4, 1, 1, 1) => Some("4:1:1"),
                            _ => None,
                        };
                        chroma_subsampling = sub.map(|s| s.to_string());
                    }
                }
            }
            0xE0 => {
                // JFIF APP0 DPI
                if payload.len() >= 12 && &payload[0..5] == b"JFIF\0" {
                    let units = payload[7];
                    let x = u16_be(payload, 8).unwrap_or(0) as u32;
                    let y = u16_be(payload, 10).unwrap_or(0) as u32;
                    if units == 1 && x > 0 && y > 0 {
                        dpi_x = Some(x);
                        dpi_y = Some(y);
                    } else if units == 2 && x > 0 && y > 0 {
                        dpi_x = Some((x as f64 * 2.54).round() as u32);
                        dpi_y = Some((y as f64 * 2.54).round() as u32);
                    }
                }
            }
            0xE1 if payload.len() > 14 && &payload[0..6] == b"Exif\0\0" => {
                // EXIF APP1
                let exif = parse_exif_tiff(&payload[6..]);
                if camera_make.is_none() {
                    camera_make = exif.make;
                }
                if camera_model.is_none() {
                    camera_model = exif.model;
                }
                if taken_at.is_none() {
                    taken_at = exif.taken_at;
                }
                if orientation.is_none() {
                    orientation = exif.orientation;
                }
                if software.is_none() {
                    software = exif.software;
                }
            }
            _ => {}
        }

        pos += seg_len;
    }

    if width == 0 || height == 0 {
        return None;
    }

    let color_type = match components {
        1 => "灰度 (Grayscale)",
        3 => "YCbCr (RGB)",
        4 => "CMYK / YCCK",
        _ => "RGB",
    };

    Some(ImageMetadataInfo {
        format: "JPEG".to_string(),
        width,
        height,
        aspect_ratio: format_aspect_ratio(width, height),
        megapixels: ((width as f64) * (height as f64)) / 1_000_000.0,
        color_type: color_type.to_string(),
        bit_depth_per_channel: precision,
        bits_per_pixel: precision.map(|p| p.saturating_mul(components.max(1))),
        has_alpha: false,
        chroma_subsampling,
        compression,
        frame_count: None,
        dpi_x,
        dpi_y,
        camera_make,
        camera_model,
        taken_at,
        orientation,
        software,
    })
}

#[derive(Default)]
struct ExifBasic {
    make: Option<String>,
    model: Option<String>,
    taken_at: Option<String>,
    orientation: Option<String>,
    software: Option<String>,
}

fn parse_exif_tiff(tiff: &[u8]) -> ExifBasic {
    let mut out = ExifBasic::default();
    if tiff.len() < 8 {
        return out;
    }
    let le = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return out,
    };
    let read_u16 = |off: usize| -> Option<u16> {
        let bytes: [u8; 2] = tiff.get(off..off + 2)?.try_into().ok()?;
        Some(if le {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let read_u32 = |off: usize| -> Option<u32> {
        let bytes: [u8; 4] = tiff.get(off..off + 4)?.try_into().ok()?;
        Some(if le {
            u32::from_le_bytes(bytes)
        } else {
            u32::from_be_bytes(bytes)
        })
    };
    let read_ascii = |entry_off: usize, count: usize| -> Option<String> {
        if count == 0 || count > 256 {
            return None;
        }
        let slice = if count <= 4 {
            tiff.get(entry_off + 8..entry_off + 8 + count)?
        } else {
            let val_off = read_u32(entry_off + 8)? as usize;
            tiff.get(val_off..val_off + count)?
        };
        let trimmed = slice
            .split(|&b| b == 0)
            .next()
            .map(|s| String::from_utf8_lossy(s).trim().to_string())?;
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    };

    let ifd0_off = match read_u32(4) {
        Some(v) => v as usize,
        None => return out,
    };
    let mut exif_ifd_off: Option<usize> = None;

    if let Some(entries) = read_u16(ifd0_off) {
        for i in 0..(entries.min(64) as usize) {
            let off = ifd0_off + 2 + i * 12;
            if off + 12 > tiff.len() {
                break;
            }
            let tag = match read_u16(off) {
                Some(t) => t,
                None => continue,
            };
            let typ = read_u16(off + 2).unwrap_or(0);
            let count = read_u32(off + 4).unwrap_or(0) as usize;
            match tag {
                0x010F if typ == 2 => out.make = read_ascii(off, count),
                0x0110 if typ == 2 => out.model = read_ascii(off, count),
                0x0131 if typ == 2 => out.software = read_ascii(off, count),
                0x0132 if typ == 2 && out.taken_at.is_none() => {
                    out.taken_at = read_ascii(off, count)
                }
                0x0112 if typ == 3 => {
                    if let Some(o) = read_u16(off + 8) {
                        out.orientation = Some(
                            match o {
                                1 => "正常 (0°)",
                                3 => "旋转 180°",
                                6 => "顺时针旋转 90°",
                                8 => "逆时针旋转 90°",
                                _ => "自定义方向",
                            }
                            .to_string(),
                        );
                    }
                }
                0x8769 => {
                    exif_ifd_off = read_u32(off + 8).map(|v| v as usize);
                }
                _ => {}
            }
        }
    }

    if let Some(eoff) = exif_ifd_off {
        if let Some(entries) = read_u16(eoff) {
            for i in 0..(entries.min(64) as usize) {
                let off = eoff + 2 + i * 12;
                if off + 12 > tiff.len() {
                    break;
                }
                let tag = read_u16(off).unwrap_or(0);
                let typ = read_u16(off + 2).unwrap_or(0);
                let count = read_u32(off + 4).unwrap_or(0) as usize;
                if tag == 0x9003 && typ == 2 {
                    if let Some(dt) = read_ascii(off, count) {
                        out.taken_at = Some(dt);
                    }
                }
            }
        }
    }

    out
}

fn parse_webp(head: &[u8], reader: &mut BlobSeekReader) -> Option<ImageMetadataInfo> {
    if head.len() < 30 {
        return None;
    }
    let chunk = &head[12..16];
    let width: u32;
    let height: u32;
    let mut has_alpha = false;
    let compression: &str;
    let mut frame_count = None;

    if chunk == b"VP8 " && head.len() >= 30 {
        width = (u16_le(head, 26)? & 0x3FFF) as u32;
        height = (u16_le(head, 28)? & 0x3FFF) as u32;
        compression = "VP8 有损压缩";
    } else if chunk == b"VP8L" && head.len() >= 25 && head[20] == 0x2F {
        let bits = u32_le(head, 21)?;
        width = (bits & 0x3FFF) + 1;
        height = ((bits >> 14) & 0x3FFF) + 1;
        has_alpha = ((bits >> 28) & 1) == 1;
        compression = "VP8L 无损压缩";
    } else if chunk == b"VP8X" && head.len() >= 30 {
        let flags = head[20];
        has_alpha = (flags & 0x10) != 0;
        let is_anim = (flags & 0x02) != 0;
        width = 1 + (head[24] as u32 | ((head[25] as u32) << 8) | ((head[26] as u32) << 16));
        height = 1 + (head[27] as u32 | ((head[28] as u32) << 8) | ((head[29] as u32) << 16));
        compression = if is_anim {
            "WebP 动图 (VP8X)"
        } else {
            "WebP 扩展 (VP8X)"
        };

        if is_anim {
            // Walk RIFF subchunks via seekable reader to count ANMF frames cleanly
            let mut frames = 0u32;
            let mut pos = 12u64;
            let total = reader.len();
            while pos + 8 <= total && frames < 10_000 {
                let hdr = match read_exact_at(reader, pos, 8) {
                    Some(h) => h,
                    None => break,
                };
                let sz = u32_le(&hdr, 4).unwrap_or(0) as u64;
                if &hdr[0..4] == b"ANMF" {
                    frames += 1;
                }
                let step = 8 + sz + (sz & 1);
                if step == 0 {
                    break;
                }
                pos = pos.saturating_add(step);
            }
            if frames > 0 {
                frame_count = Some(frames);
            }
        }
    } else {
        return None;
    }

    Some(ImageMetadataInfo {
        format: "WebP".to_string(),
        width,
        height,
        aspect_ratio: format_aspect_ratio(width, height),
        megapixels: ((width as f64) * (height as f64)) / 1_000_000.0,
        color_type: if has_alpha {
            "RGBA (含透明通道)".to_string()
        } else {
            "RGB (YUV 4:2:0)".to_string()
        },
        bit_depth_per_channel: Some(8),
        bits_per_pixel: Some(if has_alpha { 32 } else { 24 }),
        has_alpha,
        chroma_subsampling: if compression.contains("无损") {
            None
        } else {
            Some("4:2:0".to_string())
        },
        compression: Some(compression.to_string()),
        frame_count,
        dpi_x: None,
        dpi_y: None,
        camera_make: None,
        camera_model: None,
        taken_at: None,
        orientation: None,
        software: None,
    })
}

fn parse_gif(reader: &mut BlobSeekReader) -> Option<ImageMetadataInfo> {
    let data = read_prefix(reader, 2 * 1024 * 1024);
    if data.len() < 13 {
        return None;
    }
    let version = std::str::from_utf8(&data[0..6]).unwrap_or("GIF");
    let width = u16_le(&data, 6)? as u32;
    let height = u16_le(&data, 8)? as u32;
    let packed = data[10];
    let color_res = ((packed >> 4) & 0x07) + 1;
    let has_gct = (packed & 0x80) != 0;
    let gct_size = if has_gct {
        3 * (1usize << ((packed & 0x07) + 1))
    } else {
        0
    };

    // Walk GIF blocks to count frames & detect transparency
    let mut pos = 13 + gct_size;
    let mut frames = 0u32;
    let mut has_alpha = false;
    while pos < data.len() {
        match data[pos] {
            0x2C => {
                // Image Descriptor
                frames += 1;
                if pos + 10 >= data.len() {
                    break;
                }
                let l_packed = data[pos + 9];
                let lct_size = if (l_packed & 0x80) != 0 {
                    3 * (1usize << ((l_packed & 0x07) + 1))
                } else {
                    0
                };
                pos += 10 + lct_size + 1; // +1 for LZW min code size
                while pos < data.len() {
                    let sub_len = data[pos] as usize;
                    pos += 1;
                    if sub_len == 0 {
                        break;
                    }
                    pos = pos.saturating_add(sub_len);
                }
            }
            0x21 => {
                // Extension
                if pos + 2 >= data.len() {
                    break;
                }
                let label = data[pos + 1];
                if label == 0xF9 && pos + 4 < data.len() && (data[pos + 3] & 0x01) != 0 {
                    has_alpha = true;
                }
                pos += 2;
                while pos < data.len() {
                    let sub_len = data[pos] as usize;
                    pos += 1;
                    if sub_len == 0 {
                        break;
                    }
                    pos = pos.saturating_add(sub_len);
                }
            }
            0x3B => break,
            _ => break,
        }
    }

    Some(ImageMetadataInfo {
        format: version.to_string(),
        width,
        height,
        aspect_ratio: format_aspect_ratio(width, height),
        megapixels: ((width as f64) * (height as f64)) / 1_000_000.0,
        color_type: if has_alpha {
            "索引色 (256 色 + 透明)".to_string()
        } else {
            "索引色 (最多 256 色)".to_string()
        },
        bit_depth_per_channel: Some(color_res),
        bits_per_pixel: Some(8),
        has_alpha,
        chroma_subsampling: None,
        compression: Some("LZW 无损压缩".to_string()),
        frame_count: if frames > 0 { Some(frames) } else { None },
        dpi_x: None,
        dpi_y: None,
        camera_make: None,
        camera_model: None,
        taken_at: None,
        orientation: None,
        software: None,
    })
}

fn parse_bmp(data: &[u8]) -> Option<ImageMetadataInfo> {
    if data.len() < 54 {
        return None;
    }
    let width = i32::from_le_bytes(data[18..22].try_into().ok()?).unsigned_abs();
    let height = i32::from_le_bytes(data[22..26].try_into().ok()?).unsigned_abs();
    let bpp = u16_le(data, 28)? as u8;
    let comp = u32_le(data, 30).unwrap_or(0);
    let ppm_x = i32::from_le_bytes(data[38..42].try_into().ok()?).max(0) as u32;
    let ppm_y = i32::from_le_bytes(data[42..46].try_into().ok()?).max(0) as u32;

    Some(ImageMetadataInfo {
        format: "BMP".to_string(),
        width,
        height,
        aspect_ratio: format_aspect_ratio(width, height),
        megapixels: ((width as f64) * (height as f64)) / 1_000_000.0,
        color_type: if bpp == 32 {
            "BGRA (含透明通道)".to_string()
        } else if bpp == 24 {
            "BGR 真彩色".to_string()
        } else {
            format!("{bpp}-bit 索引/位图")
        },
        bit_depth_per_channel: if bpp >= 24 { Some(8) } else { Some(bpp) },
        bits_per_pixel: Some(bpp),
        has_alpha: bpp == 32,
        chroma_subsampling: None,
        compression: Some(
            match comp {
                0 => "未压缩 (BI_RGB)",
                1 | 2 => "RLE 压缩",
                3 => "位域 (BI_BITFIELDS)",
                _ => "BMP",
            }
            .to_string(),
        ),
        frame_count: None,
        dpi_x: if ppm_x > 0 {
            Some((ppm_x as f64 * 0.0254).round() as u32)
        } else {
            None
        },
        dpi_y: if ppm_y > 0 {
            Some((ppm_y as f64 * 0.0254).round() as u32)
        } else {
            None
        },
        camera_make: None,
        camera_model: None,
        taken_at: None,
        orientation: None,
        software: None,
    })
}

fn parse_svg(data: &[u8]) -> Option<ImageMetadataInfo> {
    let text = std::str::from_utf8(data).ok()?;
    let tag_start = text.find("<svg")?;
    let tag_end = text[tag_start..].find('>')? + tag_start;
    let tag = &text[tag_start..=tag_end];

    let extract_attr = |attr: &str| -> Option<String> {
        let pat = format!("{attr}=\"");
        let i = tag.find(&pat)? + pat.len();
        let j = tag[i..].find('"')? + i;
        Some(tag[i..j].to_string())
    };
    let parse_px = |s: &str| -> Option<u32> {
        let num: String = s
            .trim()
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        num.parse::<f64>().ok().map(|v| v.round() as u32)
    };

    let mut w = extract_attr("width")
        .and_then(|s| parse_px(&s))
        .unwrap_or(0);
    let mut h = extract_attr("height")
        .and_then(|s| parse_px(&s))
        .unwrap_or(0);
    if (w == 0 || h == 0) && tag.contains("viewBox") {
        if let Some(vb) = extract_attr("viewBox") {
            let nums: Vec<f64> = vb
                .split(|c: char| c.is_whitespace() || c == ',')
                .filter(|s| !s.is_empty())
                .filter_map(|s| s.parse::<f64>().ok())
                .collect();
            if nums.len() == 4 {
                w = nums[2].round() as u32;
                h = nums[3].round() as u32;
            }
        }
    }

    Some(ImageMetadataInfo {
        format: "SVG (矢量图形)".to_string(),
        width: w,
        height: h,
        aspect_ratio: format_aspect_ratio(w, h),
        megapixels: ((w as f64) * (h as f64)) / 1_000_000.0,
        color_type: "矢量 sRGB / RGBA".to_string(),
        bit_depth_per_channel: None,
        bits_per_pixel: None,
        has_alpha: true,
        chroma_subsampling: None,
        compression: Some("XML 矢量无损缩放".to_string()),
        frame_count: None,
        dpi_x: None,
        dpi_y: None,
        camera_make: None,
        camera_model: None,
        taken_at: None,
        orientation: None,
        software: None,
    })
}

// ============================================================================
// 2. VIDEO & AUDIO CONTAINER PARSER (MP4 / MKV / WebM / AVI / MP3 / FLAC / WAV / OGG)
// ============================================================================

fn parse_media_metadata(reader: &mut BlobSeekReader, filename: &str) -> Option<MediaMetadataInfo> {
    let head = read_prefix(reader, 64);
    if head.len() < 4 {
        return None;
    }

    // ISOBMFF: MP4 / MOV / M4V / M4A / 3GP
    if head.len() >= 8 && matches!(&head[4..8], b"ftyp" | b"moov" | b"wide" | b"free" | b"mdat") {
        if let Some(info) = parse_mp4(reader) {
            return Some(info);
        }
    }

    // Matroska / WebM (EBML magic 0x1A 0x45 0xDF 0xA3)
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        if let Some(info) = parse_matroska(reader) {
            return Some(info);
        }
    }

    // RIFF AVI / WAV
    if head.len() >= 12 && &head[0..4] == b"RIFF" {
        if &head[8..12] == b"AVI " {
            return parse_avi(reader);
        }
        if &head[8..12] == b"WAVE" {
            return parse_wav(reader);
        }
    }

    // FLAC
    if head.starts_with(b"fLaC") {
        return parse_flac(reader);
    }

    // OGG (Opus / Vorbis)
    if head.starts_with(b"OggS") {
        return parse_ogg(reader);
    }

    // MP3 (ID3v2 or raw MPEG sync)
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if head.starts_with(b"ID3") || (head[0] == 0xFF && (head[1] & 0xE0) == 0xE0) || ext == "mp3" {
        return parse_mp3(reader);
    }

    None
}

// ---------------- 2A. ISOBMFF (MP4 / MOV / M4V / M4A) ----------------

fn read_box_header(reader: &mut BlobSeekReader, pos: u64, end: u64) -> Option<([u8; 4], u64, u64)> {
    if pos + 8 > end {
        return None;
    }
    let hdr = read_exact_at(reader, pos, 8)?;
    let size32 = u32_be(&hdr, 0)? as u64;
    let btype: [u8; 4] = hdr[4..8].try_into().ok()?;
    let (total_size, header_len) = if size32 == 1 {
        let ext = read_exact_at(reader, pos + 8, 8)?;
        (u64_be(&ext, 0)?, 16u64)
    } else if size32 == 0 {
        (end - pos, 8u64)
    } else {
        (size32, 8u64)
    };
    if total_size < header_len || pos.saturating_add(total_size) > end {
        return None;
    }
    Some((btype, pos + header_len, pos + total_size))
}

fn parse_mp4(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let total_len = reader.len();
    let mut pos = 0u64;
    let mut major_brand: Option<String> = None;
    let mut moov_bytes: Option<Vec<u8>> = None;

    while pos + 8 <= total_len {
        let (btype, payload_start, box_end) = match read_box_header(reader, pos, total_len) {
            Some(b) => b,
            None => break,
        };
        let payload_len = box_end.saturating_sub(payload_start);

        if &btype == b"ftyp" && payload_len >= 4 {
            if let Some(d) = read_exact_at(reader, payload_start, payload_len.min(64) as usize) {
                let brand = String::from_utf8_lossy(&d[0..4]).trim().to_string();
                if !brand.is_empty() {
                    major_brand = Some(brand);
                }
            }
        } else if &btype == b"moov" {
            // Read moov box cleanly into RAM (typically 20 KiB ~ 4 MiB even for 10 GB movies!)
            if payload_len <= 32 * 1024 * 1024 {
                moov_bytes = read_exact_at(reader, payload_start, payload_len as usize);
            }
            break;
        }
        pos = box_end;
    }

    let moov = moov_bytes?;
    let mut info = MediaMetadataInfo {
        container: Some(match major_brand.as_deref() {
            Some("qt") => "QuickTime (MOV)".to_string(),
            Some("M4A") => "MP4 Audio (M4A)".to_string(),
            Some("M4V") => "MP4 Video (M4V)".to_string(),
            Some(b) => format!("MP4 / ISOBMFF ({b})"),
            None => "MP4 / ISOBMFF".to_string(),
        }),
        duration_secs: None,
        overall_bitrate_bps: None,
        video_tracks: Vec::new(),
        audio_tracks: Vec::new(),
        subtitle_tracks: Vec::new(),
        title: None,
        artist: None,
        album: None,
        year: None,
        encoder: None,
    };

    for (btype, payload) in iter_mem_boxes(&moov) {
        match &btype {
            b"mvhd" => {
                if payload.len() >= 20 {
                    let version = payload[0];
                    let (ts, dur) = if version == 1 && payload.len() >= 32 {
                        (
                            u32_be(payload, 20).unwrap_or(0),
                            u64_be(payload, 24).unwrap_or(0),
                        )
                    } else if version == 0 {
                        (
                            u32_be(payload, 12).unwrap_or(0),
                            u32_be(payload, 16).unwrap_or(0) as u64,
                        )
                    } else {
                        (0, 0)
                    };
                    if ts > 0 && dur > 0 {
                        info.duration_secs = Some((dur as f64) / (ts as f64));
                    }
                }
            }
            b"trak" => {
                parse_mp4_trak(payload, &mut info);
            }
            b"udta" => {
                parse_mp4_udta(payload, &mut info);
            }
            _ => {}
        }
    }

    if let Some(dur) = info.duration_secs {
        if dur > 0.05 {
            info.overall_bitrate_bps = Some(((total_len as f64 * 8.0) / dur).round() as u64);
        }
    }

    Some(info)
}

fn iter_mem_boxes(buf: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + 8 <= buf.len() {
        let size32 = match u32_be(buf, pos) {
            Some(s) => s as usize,
            None => break,
        };
        let btype: [u8; 4] = buf[pos + 4..pos + 8].try_into().unwrap();
        let (total, hdr) = if size32 == 1 {
            match u64_be(buf, pos + 8) {
                Some(s) if s <= buf.len() as u64 => (s as usize, 16usize),
                _ => break,
            }
        } else if size32 == 0 {
            (buf.len() - pos, 8usize)
        } else {
            (size32, 8usize)
        };
        if total < hdr || pos.saturating_add(total) > buf.len() {
            break;
        }
        out.push((btype, &buf[pos + hdr..pos + total]));
        pos += total;
    }
    out
}

fn decode_iso639_lang(code: u16) -> Option<String> {
    if code == 0 || code == 0x55C4 {
        return None; // und
    }
    let c1 = (((code >> 10) & 0x1F) as u8).wrapping_add(0x60) as char;
    let c2 = (((code >> 5) & 0x1F) as u8).wrapping_add(0x60) as char;
    let c3 = ((code & 0x1F) as u8).wrapping_add(0x60) as char;
    if c1.is_ascii_lowercase() && c2.is_ascii_lowercase() && c3.is_ascii_lowercase() {
        let s = format!("{c1}{c2}{c3}");
        if s == "und" {
            None
        } else {
            Some(s)
        }
    } else {
        None
    }
}

fn parse_mp4_trak(trak: &[u8], out: &mut MediaMetadataInfo) {
    let mut tkhd_w = 0u32;
    let mut tkhd_h = 0u32;
    let mut mdia_slice: Option<&[u8]> = None;

    for (bt, pl) in iter_mem_boxes(trak) {
        if &bt == b"tkhd" && pl.len() >= 84 {
            let ver = pl[0];
            let dim_off = if ver == 1 { 88 } else { 76 };
            if pl.len() >= dim_off + 8 {
                tkhd_w = u32_be(pl, dim_off).unwrap_or(0) >> 16;
                tkhd_h = u32_be(pl, dim_off + 4).unwrap_or(0) >> 16;
            }
        } else if &bt == b"mdia" {
            mdia_slice = Some(pl);
        }
    }

    let mdia = match mdia_slice {
        Some(m) => m,
        None => return,
    };

    let mut timescale = 0u32;
    let mut md_dur = 0u64;
    let mut lang = None;
    let mut hdlr_type = [0u8; 4];
    let mut minf_slice: Option<&[u8]> = None;

    for (bt, pl) in iter_mem_boxes(mdia) {
        match &bt {
            b"mdhd" if pl.len() >= 24 => {
                let ver = pl[0];
                if ver == 1 && pl.len() >= 34 {
                    timescale = u32_be(pl, 20).unwrap_or(0);
                    md_dur = u64_be(pl, 24).unwrap_or(0);
                    lang = u16_be(pl, 32).and_then(decode_iso639_lang);
                } else if ver == 0 {
                    timescale = u32_be(pl, 12).unwrap_or(0);
                    md_dur = u32_be(pl, 16).unwrap_or(0) as u64;
                    lang = u16_be(pl, 20).and_then(decode_iso639_lang);
                }
            }
            b"hdlr" if pl.len() >= 12 => {
                hdlr_type.copy_from_slice(&pl[8..12]);
            }
            b"minf" => minf_slice = Some(pl),
            _ => {}
        }
    }

    let stbl = match minf_slice.and_then(|m| {
        iter_mem_boxes(m)
            .into_iter()
            .find(|(bt, _)| bt == b"stbl")
            .map(|(_, pl)| pl)
    }) {
        Some(s) => s,
        None => return,
    };

    let mut stsd_slice: Option<&[u8]> = None;
    let mut total_samples = 0u64;
    let mut total_delta = 0u64;
    let mut total_bytes = 0u64;

    for (bt, pl) in iter_mem_boxes(stbl) {
        match &bt {
            b"stsd" => stsd_slice = Some(pl),
            b"stts" if pl.len() >= 8 => {
                let entry_count = u32_be(pl, 4).unwrap_or(0) as usize;
                for i in 0..entry_count.min(200_000) {
                    let off = 8 + i * 8;
                    if off + 8 > pl.len() {
                        break;
                    }
                    let cnt = u32_be(pl, off).unwrap_or(0) as u64;
                    let dlt = u32_be(pl, off + 4).unwrap_or(0) as u64;
                    total_samples = total_samples.saturating_add(cnt);
                    total_delta = total_delta.saturating_add(cnt.saturating_mul(dlt));
                }
            }
            b"stsz" if pl.len() >= 12 => {
                let sample_size = u32_be(pl, 4).unwrap_or(0) as u64;
                let sample_count = u32_be(pl, 8).unwrap_or(0) as u64;
                if sample_size > 0 {
                    total_bytes = sample_size.saturating_mul(sample_count);
                } else {
                    for i in 0..(sample_count.min(500_000) as usize) {
                        let off = 12 + i * 4;
                        if off + 4 > pl.len() {
                            break;
                        }
                        total_bytes =
                            total_bytes.saturating_add(u32_be(pl, off).unwrap_or(0) as u64);
                    }
                }
            }
            _ => {}
        }
    }

    let track_dur_secs = if timescale > 0 && md_dur > 0 {
        Some((md_dur as f64) / (timescale as f64))
    } else {
        out.duration_secs
    };
    let track_bitrate = match (total_bytes, track_dur_secs) {
        (b, Some(d)) if b > 0 && d > 0.05 => Some(((b as f64 * 8.0) / d).round() as u64),
        _ => None,
    };

    let stsd = match stsd_slice {
        Some(s) if s.len() >= 16 => s,
        _ => return,
    };
    let entries = iter_mem_boxes(&stsd[8..]);
    let (fourcc, entry_pl) = match entries.into_iter().next() {
        Some(e) => e,
        None => return,
    };

    match &hdlr_type {
        b"vide" => {
            let mut width = u16_be(entry_pl, 24).map(|v| v as u32).filter(|&v| v > 0);
            let mut height = u16_be(entry_pl, 26).map(|v| v as u32).filter(|&v| v > 0);
            if width.is_none() && tkhd_w > 0 {
                width = Some(tkhd_w);
            }
            if height.is_none() && tkhd_h > 0 {
                height = Some(tkhd_h);
            }
            let mut bit_depth: Option<u8> =
                u16_be(entry_pl, 74).and_then(|d| if d == 24 || d == 32 { Some(8) } else { None });
            let mut profile: Option<String> = None;
            let mut codec = match &fourcc {
                b"avc1" | b"avc3" => "H.264 / AVC".to_string(),
                b"hvc1" | b"hev1" => "H.265 / HEVC".to_string(),
                b"av01" => "AV1".to_string(),
                b"vp09" => "VP9".to_string(),
                b"vp08" => "VP8".to_string(),
                b"mp4v" => "MPEG-4 Visual".to_string(),
                b"apch" | b"apcn" | b"apcs" | b"apco" | b"ap4h" => "Apple ProRes".to_string(),
                b"jpeg" | b"mjpa" | b"mjpb" => "Motion JPEG".to_string(),
                other => String::from_utf8_lossy(other).trim().to_string(),
            };

            // Parse codec configuration child boxes inside VisualSampleEntry (offset 78)
            if entry_pl.len() > 78 {
                for (cbt, cpl) in iter_mem_boxes(&entry_pl[78..]) {
                    match &cbt {
                        b"avcC" if cpl.len() >= 4 => {
                            let prof_idc = cpl[1];
                            let level_idc = cpl[3];
                            let prof_name = match prof_idc {
                                66 => "Baseline",
                                77 => "Main",
                                88 => "Extended",
                                100 => "High",
                                110 => "High 10",
                                122 => "High 4:2:2",
                                244 => "High 4:4:4",
                                _ => "AVC",
                            };
                            profile = Some(format!(
                                "{prof_name}@L{}.{}",
                                level_idc / 10,
                                level_idc % 10
                            ));
                            if prof_idc == 110 {
                                bit_depth = Some(10);
                            } else if matches!(prof_idc, 66 | 77 | 88 | 100) {
                                bit_depth = Some(8);
                            }
                            // Check extended avcC bit_depth_luma_minus8 if present
                            if matches!(prof_idc, 100 | 110 | 122 | 244) && cpl.len() >= 7 {
                                let num_sps = (cpl[5] & 0x1F) as usize;
                                let mut off = 6usize;
                                for _ in 0..num_sps {
                                    if let Some(sl) = u16_be(cpl, off) {
                                        off = off.saturating_add(2 + sl as usize);
                                    }
                                }
                                if off < cpl.len() {
                                    let num_pps = cpl[off] as usize;
                                    off += 1;
                                    for _ in 0..num_pps {
                                        if let Some(pl_len) = u16_be(cpl, off) {
                                            off = off.saturating_add(2 + pl_len as usize);
                                        }
                                    }
                                    if off + 2 < cpl.len() {
                                        let bd = (cpl[off + 1] & 0x07) + 8;
                                        if (8..=14).contains(&bd) {
                                            bit_depth = Some(bd);
                                        }
                                    }
                                }
                            }
                        }
                        b"hvcC" if cpl.len() >= 18 => {
                            let prof_idc = cpl[1] & 0x1F;
                            let level_idc = cpl[12];
                            let prof_name = match prof_idc {
                                1 => "Main",
                                2 => "Main 10",
                                3 => "Main Still Picture",
                                4 => "RExt",
                                _ => "HEVC",
                            };
                            profile =
                                Some(format!("{prof_name}@L{:.1}", (level_idc as f64) / 30.0));
                            let bd = (cpl[17] & 0x07) + 8;
                            if (8..=16).contains(&bd) {
                                bit_depth = Some(bd);
                            }
                        }
                        b"av1C" if cpl.len() >= 4 => {
                            let seq_prof = (cpl[1] >> 5) & 0x07;
                            let high_bd = (cpl[2] & 0x40) != 0;
                            let twelve_bit = (cpl[2] & 0x20) != 0;
                            let bd = if high_bd {
                                if twelve_bit && seq_prof == 2 {
                                    12
                                } else {
                                    10
                                }
                            } else {
                                8
                            };
                            bit_depth = Some(bd);
                            let pname = match seq_prof {
                                0 => "Main",
                                1 => "High",
                                2 => "Professional",
                                _ => "AV1",
                            };
                            profile = Some(format!("{pname} ({bd}-bit)"));
                        }
                        b"vpcC" if cpl.len() >= 7 => {
                            let p = cpl[4];
                            let bd = (cpl[6] >> 4) & 0x0F;
                            if (8..=12).contains(&bd) {
                                bit_depth = Some(bd);
                            }
                            profile = Some(format!("Profile {p}"));
                        }
                        _ => {}
                    }
                }
            }

            if &fourcc == b"avc1" || &fourcc == b"avc3" {
                codec = "H.264 / AVC".to_string();
            }

            let fps = if timescale > 0 && total_samples > 0 && total_delta > 0 {
                let raw = (timescale as f64) * (total_samples as f64) / (total_delta as f64);
                if raw > 0.5 && raw <= 240.0 {
                    Some((raw * 100.0).round() / 100.0)
                } else {
                    None
                }
            } else {
                None
            };

            let aspect_ratio = match (width, height) {
                (Some(w), Some(h)) => Some(format_aspect_ratio(w, h)),
                _ => None,
            };

            out.video_tracks.push(VideoTrackInfo {
                codec,
                profile,
                width,
                height,
                aspect_ratio,
                fps,
                bit_depth,
                bitrate_bps: track_bitrate,
            });
        }
        b"soun" => {
            let mut channels = u16_be(entry_pl, 16).filter(|&c| c > 0 && c <= 16);
            let mut bit_depth = u16_be(entry_pl, 18)
                .filter(|b| (8..=32).contains(b))
                .map(|b| b as u8);
            let mut sample_rate = u32_be(entry_pl, 24).map(|r| r >> 16).filter(|&r| r > 0);
            let mut codec = match &fourcc {
                b"mp4a" => "AAC".to_string(),
                b"Opus" => "Opus".to_string(),
                b"fLaC" => "FLAC (无损)".to_string(),
                b"alac" => "Apple Lossless (ALAC)".to_string(),
                b"ac-3" => "Dolby AC-3".to_string(),
                b"ec-3" => "Dolby E-AC-3 (DD+)".to_string(),
                b".mp3" => "MP3".to_string(),
                b"lpcm" | b"sowt" | b"twos" | b"in24" | b"fl32" => "PCM (无损)".to_string(),
                other => String::from_utf8_lossy(other).trim().to_string(),
            };

            // Inspect child boxes inside AudioSampleEntry (starts at offset 28 for v0)
            let child_off = if u16_be(entry_pl, 8) == Some(1) {
                44
            } else if u16_be(entry_pl, 8) == Some(2) {
                64
            } else {
                28
            };
            if entry_pl.len() > child_off {
                for (cbt, cpl) in iter_mem_boxes(&entry_pl[child_off..]) {
                    match &cbt {
                        b"esds" if cpl.len() >= 8 => {
                            if let Some((aot, sr, ch)) = parse_esds_audio_config(&cpl[4..]) {
                                codec = match aot {
                                    2 => "AAC-LC".to_string(),
                                    5 => "HE-AAC (SBR)".to_string(),
                                    29 => "HE-AAC v2".to_string(),
                                    34 => "MP3".to_string(),
                                    _ => codec,
                                };
                                if let Some(s) = sr {
                                    sample_rate = Some(s);
                                }
                                if let Some(c) = ch {
                                    channels = Some(c);
                                }
                            }
                        }
                        b"dOps" if cpl.len() >= 10 => {
                            channels = Some(cpl[1] as u16);
                            sample_rate = Some(48_000);
                            bit_depth = None;
                        }
                        b"dfLa" if cpl.len() >= 26 => {
                            if let Some((sr, ch, bps)) = parse_flac_streaminfo_slice(&cpl[8..]) {
                                sample_rate = Some(sr);
                                channels = Some(ch);
                                bit_depth = Some(bps);
                            }
                        }
                        b"alac" if cpl.len() >= 28 => {
                            let bd = cpl[9];
                            let ch = cpl[13] as u16;
                            let sr = u32_be(cpl, 24).unwrap_or(0);
                            if bd >= 8 {
                                bit_depth = Some(bd);
                            }
                            if ch > 0 {
                                channels = Some(ch);
                            }
                            if sr > 0 {
                                sample_rate = Some(sr);
                            }
                        }
                        _ => {}
                    }
                }
            }
            // Lossy codecs (AAC/Opus/MP3/AC-3) don't have fixed PCM bit depth; don't mislead with stsd default 16
            if matches!(&fourcc, b"mp4a" | b"Opus" | b".mp3" | b"ac-3" | b"ec-3") {
                bit_depth = None;
            }

            out.audio_tracks.push(AudioTrackInfo {
                codec,
                sample_rate_hz: sample_rate,
                channels,
                channel_layout: channels.map(format_channel_layout),
                bit_depth,
                bitrate_bps: track_bitrate,
                language: lang,
            });
        }
        b"sbtl" | b"text" | b"subt" => {
            let codec = match &fourcc {
                b"tx3g" => "Timed Text (tx3g)".to_string(),
                b"wvtt" => "WebVTT".to_string(),
                b"stpp" => "TTML".to_string(),
                other => String::from_utf8_lossy(other).trim().to_string(),
            };
            out.subtitle_tracks.push(SubtitleTrackInfo {
                codec,
                language: lang,
                name: None,
            });
        }
        _ => {}
    }
}

fn parse_esds_audio_config(buf: &[u8]) -> Option<(u8, Option<u32>, Option<u16>)> {
    // Locate DecoderSpecificInfo tag (0x05) inside esds payload
    const AAC_RATES: [u32; 13] = [
        96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
    ];
    if buf.len() < 4 {
        return None;
    }
    for i in 0..=buf.len() - 4 {
        if buf[i] == 0x05 {
            // Skip expandable size bytes (0x80..0xFF)
            let mut j = i + 1;
            let mut size = 0usize;
            while j < buf.len() && j < i + 5 {
                let b = buf[j];
                j += 1;
                size = (size << 7) | ((b & 0x7F) as usize);
                if (b & 0x80) == 0 {
                    break;
                }
            }
            if size >= 2 && j + 2 <= buf.len() {
                let b0 = buf[j];
                let b1 = buf[j + 1];
                let aot = b0 >> 3;
                let sr_idx = (((b0 & 0x07) << 1) | (b1 >> 7)) as usize;
                let ch_cfg = ((b1 >> 3) & 0x0F) as u16;
                let sr = AAC_RATES.get(sr_idx).copied();
                let ch = if (1..=7).contains(&ch_cfg) {
                    Some(if ch_cfg == 7 { 8 } else { ch_cfg })
                } else {
                    None
                };
                return Some((aot, sr, ch));
            }
        }
    }
    None
}

fn parse_mp4_udta(udta: &[u8], out: &mut MediaMetadataInfo) {
    for (bt, pl) in iter_mem_boxes(udta) {
        if &bt == b"meta" && pl.len() > 4 {
            for (mbt, mpl) in iter_mem_boxes(&pl[4..]) {
                if &mbt == b"ilst" {
                    for (ibt, ipl) in iter_mem_boxes(mpl) {
                        let text = iter_mem_boxes(ipl)
                            .into_iter()
                            .find(|(dbt, _)| dbt == b"data")
                            .and_then(|(_, dpl)| {
                                if dpl.len() > 8 {
                                    let s = String::from_utf8_lossy(&dpl[8..]).trim().to_string();
                                    if s.is_empty() {
                                        None
                                    } else {
                                        Some(s)
                                    }
                                } else {
                                    None
                                }
                            });
                        if let Some(val) = text {
                            match &ibt {
                                b"\xA9nam" => out.title = Some(val),
                                b"\xA9ART" => out.artist = Some(val),
                                b"\xA9alb" => out.album = Some(val),
                                b"\xA9day" => out.year = Some(val),
                                b"\xA9too" => out.encoder = Some(val),
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---------------- 2B. Matroska / WebM (EBML) ----------------

fn read_ebml_vint(buf: &[u8], pos: usize, strip_marker: bool) -> Option<(u64, usize)> {
    let first = *buf.get(pos)?;
    if first == 0 {
        return None;
    }
    let width = first.leading_zeros() as usize + 1;
    if width > 8 || pos + width > buf.len() {
        return None;
    }
    let mut val = if strip_marker {
        (first & ((1u8 << (8 - width)) - 1)) as u64
    } else {
        first as u64
    };
    for i in 1..width {
        val = (val << 8) | (buf[pos + i] as u64);
    }
    Some((val, width))
}

fn read_ebml_vint_reader(
    reader: &mut BlobSeekReader,
    pos: u64,
    strip_marker: bool,
) -> Option<(u64, u64)> {
    let head = read_exact_at(reader, pos, 1)?;
    let first = head[0];
    if first == 0 {
        return None;
    }
    let width = first.leading_zeros() as usize + 1;
    if width > 8 {
        return None;
    }
    let bytes = read_exact_at(reader, pos, width)?;
    let (v, w) = read_ebml_vint(&bytes, 0, strip_marker)?;
    Some((v, w as u64))
}

fn ebml_uint(buf: &[u8]) -> u64 {
    let mut v = 0u64;
    for &b in buf.iter().take(8) {
        v = (v << 8) | (b as u64);
    }
    v
}

fn ebml_float(buf: &[u8]) -> Option<f64> {
    match buf.len() {
        4 => Some(f32::from_be_bytes(buf.try_into().ok()?) as f64),
        8 => Some(f64::from_be_bytes(buf.try_into().ok()?)),
        _ => None,
    }
}

fn parse_matroska(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let total_len = reader.len();
    let mut pos = 0u64;
    let mut doc_type = "matroska".to_string();

    // 1. Read EBML header
    let (id, id_len) = read_ebml_vint_reader(reader, pos, false)?;
    if id != 0x1A45DFA3 {
        return None;
    }
    let (sz, sz_len) = read_ebml_vint_reader(reader, pos + id_len, true)?;
    let ebml_hdr_start = pos + id_len + sz_len;
    if sz <= 4096 {
        if let Some(hdr_bytes) = read_exact_at(reader, ebml_hdr_start, sz as usize) {
            for (cid, cpl) in iter_ebml_mem(&hdr_bytes) {
                if cid == 0x4282 {
                    doc_type = String::from_utf8_lossy(cpl)
                        .trim_end_matches('\0')
                        .to_string();
                }
            }
        }
    }
    pos = ebml_hdr_start.saturating_add(sz);

    // 2. Enter Segment (0x18538067)
    let (seg_id, seg_id_len) = read_ebml_vint_reader(reader, pos, false)?;
    if seg_id != 0x18538067 {
        return None;
    }
    let (_, seg_sz_len) = read_ebml_vint_reader(reader, pos + seg_id_len, true)?;
    pos = pos + seg_id_len + seg_sz_len;

    let mut info = MediaMetadataInfo {
        container: Some(if doc_type.eq_ignore_ascii_case("webm") {
            "WebM".to_string()
        } else {
            "Matroska (MKV)".to_string()
        }),
        duration_secs: None,
        overall_bitrate_bps: None,
        video_tracks: Vec::new(),
        audio_tracks: Vec::new(),
        subtitle_tracks: Vec::new(),
        title: None,
        artist: None,
        album: None,
        year: None,
        encoder: None,
    };

    let mut found_info = false;
    let mut found_tracks = false;
    let mut steps = 0usize;

    while pos + 4 < total_len && steps < 64 && !(found_info && found_tracks) {
        steps += 1;
        let (eid, eid_len) = match read_ebml_vint_reader(reader, pos, false) {
            Some(v) => v,
            None => break,
        };
        let (esz, esz_len) = match read_ebml_vint_reader(reader, pos + eid_len, true) {
            Some(v) => v,
            None => break,
        };
        let payload_start = pos + eid_len + esz_len;

        // Unknown-size Cluster (0x1F43B675) -> stop scanning media frames
        if eid == 0x1F43B675 {
            break;
        }
        if eid == 0x1549A966 && esz <= 2 * 1024 * 1024 {
            // Segment Info
            if let Some(buf) = read_exact_at(reader, payload_start, esz as usize) {
                let mut ts_scale = 1_000_000u64;
                let mut raw_dur: Option<f64> = None;
                for (cid, cpl) in iter_ebml_mem(&buf) {
                    match cid {
                        0x2AD7B1 => ts_scale = ebml_uint(cpl).max(1),
                        0x4489 => raw_dur = ebml_float(cpl),
                        0x7BA9 => {
                            let t = String::from_utf8_lossy(cpl).trim().to_string();
                            if !t.is_empty() {
                                info.title = Some(t);
                            }
                        }
                        0x5741 | 0x4D80 if info.encoder.is_none() => {
                            let s = String::from_utf8_lossy(cpl).trim().to_string();
                            if !s.is_empty() {
                                info.encoder = Some(s);
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(d) = raw_dur {
                    info.duration_secs = Some(d * (ts_scale as f64) / 1_000_000_000.0);
                }
                found_info = true;
            }
        } else if eid == 0x1654AE6B && esz <= 4 * 1024 * 1024 {
            // Tracks
            if let Some(buf) = read_exact_at(reader, payload_start, esz as usize) {
                for (cid, cpl) in iter_ebml_mem(&buf) {
                    if cid == 0xAE {
                        parse_mkv_track_entry(cpl, &mut info);
                    }
                }
                found_tracks = true;
            }
        }

        if esz == 0 || payload_start.saturating_add(esz) <= pos {
            break;
        }
        pos = payload_start.saturating_add(esz);
    }

    if let Some(dur) = info.duration_secs {
        if dur > 0.05 {
            info.overall_bitrate_bps = Some(((total_len as f64 * 8.0) / dur).round() as u64);
        }
    }

    Some(info)
}

fn iter_ebml_mem(buf: &[u8]) -> Vec<(u64, &[u8])> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let (id, id_len) = match read_ebml_vint(buf, pos, false) {
            Some(v) => v,
            None => break,
        };
        let (sz, sz_len) = match read_ebml_vint(buf, pos + id_len, true) {
            Some(v) => v,
            None => break,
        };
        let start = pos + id_len + sz_len;
        let end = start.saturating_add(sz as usize);
        if end > buf.len() {
            break;
        }
        out.push((id, &buf[start..end]));
        pos = end;
    }
    out
}

fn parse_mkv_track_entry(entry: &[u8], out: &mut MediaMetadataInfo) {
    let mut track_type = 0u64;
    let mut codec_id = String::new();
    let mut default_dur_ns = 0u64;
    let mut lang: Option<String> = None;
    let mut name: Option<String> = None;
    let mut video_pl: Option<&[u8]> = None;
    let mut audio_pl: Option<&[u8]> = None;

    for (cid, cpl) in iter_ebml_mem(entry) {
        match cid {
            0x83 => track_type = ebml_uint(cpl),
            0x86 => {
                codec_id = String::from_utf8_lossy(cpl)
                    .trim_end_matches('\0')
                    .to_string()
            }
            0x23E383 => default_dur_ns = ebml_uint(cpl),
            0x22B59C | 0x22B59D => {
                let l = String::from_utf8_lossy(cpl)
                    .trim_end_matches('\0')
                    .to_string();
                if !l.is_empty() && l != "und" {
                    lang = Some(l);
                }
            }
            0x536E => {
                let n = String::from_utf8_lossy(cpl)
                    .trim_end_matches('\0')
                    .to_string();
                if !n.is_empty() {
                    name = Some(n);
                }
            }
            0xE0 => video_pl = Some(cpl),
            0xE1 => audio_pl = Some(cpl),
            _ => {}
        }
    }

    match track_type {
        1 => {
            // Video
            let mut w = None;
            let mut h = None;
            let mut bit_depth = None;
            if let Some(vp) = video_pl {
                for (vcid, vcpl) in iter_ebml_mem(vp) {
                    match vcid {
                        0xB0 => w = Some(ebml_uint(vcpl) as u32),
                        0xBA => h = Some(ebml_uint(vcpl) as u32),
                        0x55B0 => {
                            // Colour element
                            for (ccid, ccpl) in iter_ebml_mem(vcpl) {
                                if ccid == 0x55B2 {
                                    let bd = ebml_uint(ccpl) as u8;
                                    if (8..=16).contains(&bd) {
                                        bit_depth = Some(bd);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            let codec = match codec_id.as_str() {
                "V_MPEG4/ISO/AVC" => "H.264 / AVC",
                "V_MPEGH/ISO/HEVC" => "H.265 / HEVC",
                "V_VP9" => "VP9",
                "V_VP8" => "VP8",
                "V_AV1" => "AV1",
                "V_MPEG2" => "MPEG-2 Video",
                other => other,
            }
            .to_string();
            let fps = if default_dur_ns > 0 {
                let r = 1_000_000_000.0 / (default_dur_ns as f64);
                if r > 0.5 && r <= 240.0 {
                    Some((r * 100.0).round() / 100.0)
                } else {
                    None
                }
            } else {
                None
            };
            let aspect_ratio = match (w, h) {
                (Some(ww), Some(hh)) => Some(format_aspect_ratio(ww, hh)),
                _ => None,
            };
            out.video_tracks.push(VideoTrackInfo {
                codec,
                profile: None,
                width: w,
                height: h,
                aspect_ratio,
                fps,
                bit_depth,
                bitrate_bps: None,
            });
        }
        2 => {
            // Audio
            let mut sr = None;
            let mut ch = None;
            let mut bd = None;
            if let Some(ap) = audio_pl {
                for (acid, acpl) in iter_ebml_mem(ap) {
                    match acid {
                        0xB5 => sr = ebml_float(acpl).map(|f| f.round() as u32),
                        0x9F => ch = Some(ebml_uint(acpl) as u16),
                        0x6264 => {
                            let b = ebml_uint(acpl) as u8;
                            if (8..=32).contains(&b) {
                                bd = Some(b);
                            }
                        }
                        _ => {}
                    }
                }
            }
            let codec = match codec_id.as_str() {
                "A_OPUS" => "Opus",
                "A_AAC" => "AAC",
                "A_VORBIS" => "Vorbis",
                "A_FLAC" => "FLAC (无损)",
                "A_MPEG/L3" => "MP3",
                "A_AC3" => "Dolby AC-3",
                "A_EAC3" => "Dolby E-AC-3",
                "A_DTS" => "DTS",
                "A_PCM/INT/LIT" | "A_PCM/INT/BIG" | "A_PCM/FLOAT/IEEE" => "PCM (无损)",
                other => other,
            }
            .to_string();
            out.audio_tracks.push(AudioTrackInfo {
                codec,
                sample_rate_hz: sr,
                channels: ch,
                channel_layout: ch.map(format_channel_layout),
                bit_depth: bd,
                bitrate_bps: None,
                language: lang,
            });
        }
        17 => {
            // Subtitle
            let codec = match codec_id.as_str() {
                "S_TEXT/UTF8" => "SRT (UTF-8)",
                "S_TEXT/ASS" => "ASS / SSA",
                "S_HDMV/PGS" => "PGS 蓝光图形字幕",
                "S_VOBSUB" => "VobSub",
                other => other,
            }
            .to_string();
            out.subtitle_tracks.push(SubtitleTrackInfo {
                codec,
                language: lang,
                name,
            });
        }
        _ => {}
    }
}

// ---------------- 2C. AVI (RIFF AVI) ----------------

fn parse_avi(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let head = read_prefix(reader, 128 * 1024);
    if head.len() < 64 {
        return None;
    }
    let mut info = MediaMetadataInfo {
        container: Some("AVI (RIFF)".to_string()),
        duration_secs: None,
        overall_bitrate_bps: None,
        video_tracks: Vec::new(),
        audio_tracks: Vec::new(),
        subtitle_tracks: Vec::new(),
        title: None,
        artist: None,
        album: None,
        year: None,
        encoder: None,
    };

    // Scan for avih and strl pairs inside hdrl
    if let Some(avih_pos) = head.windows(4).position(|w| w == b"avih") {
        let base = avih_pos + 8;
        if base + 40 <= head.len() {
            let us_per_frame = u32_le(&head, base).unwrap_or(0);
            let total_frames = u32_le(&head, base + 16).unwrap_or(0);
            let w = u32_le(&head, base + 32).unwrap_or(0);
            let h = u32_le(&head, base + 36).unwrap_or(0);
            if us_per_frame > 0 && total_frames > 0 {
                let dur = (us_per_frame as f64) * (total_frames as f64) / 1_000_000.0;
                info.duration_secs = Some(dur);
                if dur > 0.05 {
                    info.overall_bitrate_bps =
                        Some(((reader.len() as f64 * 8.0) / dur).round() as u64);
                }
            }
            let fps = if us_per_frame > 0 {
                Some(((1_000_000.0 / us_per_frame as f64) * 100.0).round() / 100.0)
            } else {
                None
            };
            if w > 0 && h > 0 {
                let mut codec = "AVI Video".to_string();
                if let Some(vids_pos) = head.windows(4).position(|w| w == b"vids") {
                    if vids_pos + 8 <= head.len() {
                        let fcc = String::from_utf8_lossy(&head[vids_pos + 4..vids_pos + 8])
                            .trim()
                            .to_ascii_uppercase();
                        if !fcc.is_empty() {
                            codec = match fcc.as_str() {
                                "H264" | "X264" | "AVC1" => "H.264 / AVC".to_string(),
                                "XVID" | "DIVX" | "DX50" => format!("MPEG-4 ({fcc})"),
                                "MJPG" => "Motion JPEG".to_string(),
                                _ => fcc,
                            };
                        }
                    }
                }
                info.video_tracks.push(VideoTrackInfo {
                    codec,
                    profile: None,
                    width: Some(w),
                    height: Some(h),
                    aspect_ratio: Some(format_aspect_ratio(w, h)),
                    fps,
                    bit_depth: Some(8),
                    bitrate_bps: None,
                });
            }
        }
    }

    if let Some(auds_pos) = head.windows(4).position(|w| w == b"auds") {
        if let Some(rel_strf) = head[auds_pos..].windows(4).position(|w| w == b"strf") {
            let base = auds_pos + rel_strf + 8;
            if base + 16 <= head.len() {
                let fmt_tag = u16_le(&head, base).unwrap_or(0);
                let ch = u16_le(&head, base + 2).filter(|&c| c > 0);
                let sr = u32_le(&head, base + 4).filter(|&r| r > 0);
                let avg_bps = u32_le(&head, base + 8)
                    .map(|b| (b as u64) * 8)
                    .filter(|&b| b > 0);
                let bps = u16_le(&head, base + 14)
                    .filter(|b| (8..=32).contains(b))
                    .map(|b| b as u8);
                let codec = match fmt_tag {
                    0x0001 => "PCM (无损)",
                    0x0055 => "MP3",
                    0x00FF => "AAC",
                    0x2000 => "Dolby AC-3",
                    _ => "Audio",
                }
                .to_string();
                info.audio_tracks.push(AudioTrackInfo {
                    codec,
                    sample_rate_hz: sr,
                    channels: ch,
                    channel_layout: ch.map(format_channel_layout),
                    bit_depth: bps,
                    bitrate_bps: avg_bps,
                    language: None,
                });
            }
        }
    }

    Some(info)
}

// ---------------- 2D. FLAC ----------------

fn parse_flac_streaminfo_slice(si: &[u8]) -> Option<(u32, u16, u8)> {
    if si.len() < 18 {
        return None;
    }
    let b10 = si[10] as u32;
    let b11 = si[11] as u32;
    let b12 = si[12] as u32;
    let b13 = si[13] as u32;
    let sr = (b10 << 12) | (b11 << 4) | (b12 >> 4);
    let ch = (((b12 >> 1) & 0x07) + 1) as u16;
    let bps = ((((b12 & 0x01) << 4) | (b13 >> 4)) + 1) as u8;
    if sr == 0 {
        return None;
    }
    Some((sr, ch, bps))
}

fn parse_flac(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let head = read_prefix(reader, 256 * 1024);
    if head.len() < 42 || !head.starts_with(b"fLaC") {
        return None;
    }

    let mut pos = 4usize;
    let mut sr = None;
    let mut ch = None;
    let mut bps = None;
    let mut total_samples = 0u64;
    let mut title = None;
    let mut artist = None;
    let mut album = None;
    let mut year = None;
    let mut encoder = None;

    while pos + 4 <= head.len() {
        let hdr = head[pos];
        let is_last = (hdr & 0x80) != 0;
        let btype = hdr & 0x7F;
        let len = ((head[pos + 1] as usize) << 16)
            | ((head[pos + 2] as usize) << 8)
            | (head[pos + 3] as usize);
        pos += 4;
        if pos + len > head.len() {
            break;
        }
        let pl = &head[pos..pos + len];

        if btype == 0 && pl.len() >= 18 {
            if let Some((s, c, b)) = parse_flac_streaminfo_slice(pl) {
                sr = Some(s);
                ch = Some(c);
                bps = Some(b);
                total_samples = (((pl[13] & 0x0F) as u64) << 32)
                    | ((pl[14] as u64) << 24)
                    | ((pl[15] as u64) << 16)
                    | ((pl[16] as u64) << 8)
                    | (pl[17] as u64);
            }
        } else if btype == 4 {
            parse_vorbis_comment_block(
                pl,
                &mut title,
                &mut artist,
                &mut album,
                &mut year,
                &mut encoder,
            );
        }

        pos += len;
        if is_last {
            break;
        }
    }

    let duration_secs = match (sr, total_samples) {
        (Some(s), n) if s > 0 && n > 0 => Some((n as f64) / (s as f64)),
        _ => None,
    };
    let bitrate = duration_secs
        .filter(|&d| d > 0.05)
        .map(|d| ((reader.len() as f64 * 8.0) / d).round() as u64);

    Some(MediaMetadataInfo {
        container: Some("FLAC (无损音频)".to_string()),
        duration_secs,
        overall_bitrate_bps: bitrate,
        video_tracks: Vec::new(),
        audio_tracks: vec![AudioTrackInfo {
            codec: "FLAC (无损)".to_string(),
            sample_rate_hz: sr,
            channels: ch,
            channel_layout: ch.map(format_channel_layout),
            bit_depth: bps,
            bitrate_bps: bitrate,
            language: None,
        }],
        subtitle_tracks: Vec::new(),
        title,
        artist,
        album,
        year,
        encoder,
    })
}

fn parse_vorbis_comment_block(
    pl: &[u8],
    title: &mut Option<String>,
    artist: &mut Option<String>,
    album: &mut Option<String>,
    year: &mut Option<String>,
    encoder: &mut Option<String>,
) {
    let vendor_len = match u32_le(pl, 0) {
        Some(v) => v as usize,
        None => return,
    };
    let mut off = 4usize.saturating_add(vendor_len);
    if off <= pl.len() && vendor_len > 0 && vendor_len < 256 && encoder.is_none() {
        let v = String::from_utf8_lossy(&pl[4..off]).trim().to_string();
        if !v.is_empty() {
            *encoder = Some(v);
        }
    }
    let count = match u32_le(pl, off) {
        Some(c) => c as usize,
        None => return,
    };
    off += 4;
    for _ in 0..count.min(128) {
        let clen = match u32_le(pl, off) {
            Some(l) => l as usize,
            None => break,
        };
        off += 4;
        if off + clen > pl.len() {
            break;
        }
        let s = String::from_utf8_lossy(&pl[off..off + clen]);
        off += clen;
        if let Some((k, v)) = s.split_once('=') {
            let val = v.trim().to_string();
            if val.is_empty() {
                continue;
            }
            match k.trim().to_ascii_uppercase().as_str() {
                "TITLE" => *title = Some(val),
                "ARTIST" => *artist = Some(val),
                "ALBUM" => *album = Some(val),
                "DATE" | "YEAR" => *year = Some(val),
                "ENCODER" => *encoder = Some(val),
                _ => {}
            }
        }
    }
}

// ---------------- 2E. WAV (RIFF WAVE) ----------------

fn parse_wav(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let total_len = reader.len();
    let mut pos = 12u64;
    let mut codec = "PCM (无损)".to_string();
    let mut channels = None;
    let mut sample_rate = None;
    let mut byte_rate = 0u32;
    let mut bit_depth = None;
    let mut data_bytes = 0u64;
    let mut title = None;
    let mut artist = None;
    let mut album = None;
    let mut year = None;

    let mut chunks_seen = 0usize;
    while pos + 8 <= total_len && chunks_seen < 64 {
        chunks_seen += 1;
        let hdr = match read_exact_at(reader, pos, 8) {
            Some(h) => h,
            None => break,
        };
        let cid = &hdr[0..4];
        let csz = u32_le(&hdr, 4).unwrap_or(0) as u64;
        let payload_start = pos + 8;

        if cid == b"fmt " && csz >= 16 {
            if let Some(pl) = read_exact_at(reader, payload_start, csz.min(64) as usize) {
                let tag = u16_le(&pl, 0).unwrap_or(1);
                codec = match tag {
                    1 => "PCM (无损)",
                    3 => "IEEE Float PCM (无损)",
                    6 => "A-law PCM",
                    7 => "μ-law PCM",
                    0xFFFE => "PCM Extensible (无损)",
                    _ => "WAV Audio",
                }
                .to_string();
                channels = u16_le(&pl, 2).filter(|&c| c > 0);
                sample_rate = u32_le(&pl, 4).filter(|&r| r > 0);
                byte_rate = u32_le(&pl, 8).unwrap_or(0);
                bit_depth = u16_le(&pl, 14)
                    .filter(|b| (8..=64).contains(b))
                    .map(|b| b as u8);
            }
        } else if cid == b"data" {
            data_bytes = csz;
        } else if cid == b"LIST" && (4..=65_536).contains(&csz) {
            if let Some(pl) = read_exact_at(reader, payload_start, csz as usize) {
                if pl.starts_with(b"INFO") {
                    let mut p = 4usize;
                    while p + 8 <= pl.len() {
                        let tag = &pl[p..p + 4];
                        let l = u32_le(&pl, p + 4).unwrap_or(0) as usize;
                        p += 8;
                        if p + l > pl.len() {
                            break;
                        }
                        let val = String::from_utf8_lossy(&pl[p..p + l])
                            .trim_end_matches('\0')
                            .trim()
                            .to_string();
                        if !val.is_empty() {
                            match tag {
                                b"INAM" => title = Some(val),
                                b"IART" => artist = Some(val),
                                b"IPRD" => album = Some(val),
                                b"ICRD" => year = Some(val),
                                _ => {}
                            }
                        }
                        p = p.saturating_add(l + (l & 1));
                    }
                }
            }
        }

        let step = 8u64.saturating_add(csz).saturating_add(csz & 1);
        if step == 0 {
            break;
        }
        pos = pos.saturating_add(step);
    }

    let duration_secs = if byte_rate > 0 && data_bytes > 0 {
        Some((data_bytes as f64) / (byte_rate as f64))
    } else {
        None
    };
    let bitrate_bps = if byte_rate > 0 {
        Some((byte_rate as u64) * 8)
    } else {
        None
    };

    Some(MediaMetadataInfo {
        container: Some("WAV (RIFF)".to_string()),
        duration_secs,
        overall_bitrate_bps: bitrate_bps,
        video_tracks: Vec::new(),
        audio_tracks: vec![AudioTrackInfo {
            codec,
            sample_rate_hz: sample_rate,
            channels,
            channel_layout: channels.map(format_channel_layout),
            bit_depth,
            bitrate_bps,
            language: None,
        }],
        subtitle_tracks: Vec::new(),
        title,
        artist,
        album,
        year,
        encoder: None,
    })
}

// ---------------- 2F. OGG (Opus / Vorbis) ----------------

fn parse_ogg(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let head = read_prefix(reader, 64 * 1024);
    if !head.starts_with(b"OggS") {
        return None;
    }

    let mut codec = "OGG Audio".to_string();
    let mut sr: Option<u32> = None;
    let mut ch: Option<u16> = None;
    let mut nominal_bitrate: Option<u64> = None;
    let mut granule_rate: u32 = 48_000;
    let mut title = None;
    let mut artist = None;
    let mut album = None;
    let mut year = None;
    let mut encoder = None;

    if let Some(p) = head.windows(8).position(|w| w == b"OpusHead") {
        if p + 19 <= head.len() {
            codec = "Opus".to_string();
            ch = Some(head[p + 9] as u16);
            let orig_sr = u32_le(&head, p + 12).unwrap_or(48_000);
            sr = Some(if orig_sr > 0 { orig_sr } else { 48_000 });
            granule_rate = 48_000;
        }
        if let Some(tp) = head.windows(8).position(|w| w == b"OpusTags") {
            parse_vorbis_comment_block(
                &head[tp + 8..],
                &mut title,
                &mut artist,
                &mut album,
                &mut year,
                &mut encoder,
            );
        }
    } else if let Some(p) = head.windows(7).position(|w| w == b"\x01vorbis") {
        if p + 28 <= head.len() {
            codec = "Vorbis".to_string();
            ch = Some(head[p + 11] as u16);
            let r = u32_le(&head, p + 12).unwrap_or(44_100);
            sr = Some(r);
            granule_rate = r.max(1);
            let nom = i32::from_le_bytes(head[p + 20..p + 24].try_into().unwrap_or([0; 4]));
            if nom > 0 {
                nominal_bitrate = Some(nom as u64);
            }
        }
        if let Some(tp) = head.windows(7).position(|w| w == b"\x03vorbis") {
            parse_vorbis_comment_block(
                &head[tp + 7..],
                &mut title,
                &mut artist,
                &mut album,
                &mut year,
                &mut encoder,
            );
        }
    }

    // Seek near EOF (last 64 KiB) to locate final OggS page's granule_position -> exact duration!
    let total = reader.len();
    let tail_start = total.saturating_sub(65_536);
    let mut max_granule = 0u64;
    if let Some(tail) = read_exact_at(reader, tail_start, (total - tail_start) as usize) {
        let mut i = 0usize;
        while i + 14 <= tail.len() {
            if &tail[i..i + 4] == b"OggS" {
                let g = u64::from_le_bytes(tail[i + 6..i + 14].try_into().unwrap_or([0; 8]));
                if g != u64::MAX && g > max_granule {
                    max_granule = g;
                }
                i += 27;
            } else {
                i += 1;
            }
        }
    }

    let duration_secs = if max_granule > 0 && granule_rate > 0 {
        Some((max_granule as f64) / (granule_rate as f64))
    } else {
        None
    };
    let bitrate = duration_secs
        .filter(|&d| d > 0.05)
        .map(|d| ((total as f64 * 8.0) / d).round() as u64)
        .or(nominal_bitrate);

    Some(MediaMetadataInfo {
        container: Some(format!("OGG ({codec})")),
        duration_secs,
        overall_bitrate_bps: bitrate,
        video_tracks: Vec::new(),
        audio_tracks: vec![AudioTrackInfo {
            codec,
            sample_rate_hz: sr,
            channels: ch,
            channel_layout: ch.map(format_channel_layout),
            bit_depth: None,
            bitrate_bps: bitrate,
            language: None,
        }],
        subtitle_tracks: Vec::new(),
        title,
        artist,
        album,
        year,
        encoder,
    })
}

// ---------------- 2G. MP3 (ID3v2 + MPEG Frame + Xing/VBRI) ----------------

fn parse_mp3(reader: &mut BlobSeekReader) -> Option<MediaMetadataInfo> {
    let total_len = reader.len();
    let head = read_prefix(reader, 128 * 1024);
    if head.len() < 4 {
        return None;
    }

    let mut title = None;
    let mut artist = None;
    let mut album = None;
    let mut year = None;
    let mut encoder = None;
    let mut audio_start = 0u64;

    if head.len() >= 10 && head.starts_with(b"ID3") {
        let ver = head[3];
        let tag_size = (((head[6] & 0x7F) as u64) << 21)
            | (((head[7] & 0x7F) as u64) << 14)
            | (((head[8] & 0x7F) as u64) << 7)
            | ((head[9] & 0x7F) as u64);
        audio_start = 10 + tag_size;

        if ver == 3 || ver == 4 {
            let mut p = 10usize;
            let limit = (10 + tag_size as usize).min(head.len());
            while p + 10 <= limit {
                if head[p] == 0 {
                    break;
                }
                let fid = &head[p..p + 4];
                let fsz = if ver == 4 {
                    (((head[p + 4] & 0x7F) as usize) << 21)
                        | (((head[p + 5] & 0x7F) as usize) << 14)
                        | (((head[p + 6] & 0x7F) as usize) << 7)
                        | ((head[p + 7] & 0x7F) as usize)
                } else {
                    u32_be(&head, p + 4).unwrap_or(0) as usize
                };
                p += 10;
                if fsz == 0 || p + fsz > limit {
                    break;
                }
                if let Some(txt) = decode_id3_text(&head[p..p + fsz]) {
                    match fid {
                        b"TIT2" => title = Some(txt),
                        b"TPE1" => artist = Some(txt),
                        b"TALB" => album = Some(txt),
                        b"TDRC" | b"TYER" if year.is_none() => year = Some(txt),
                        b"TSSE" => encoder = Some(txt),
                        _ => {}
                    }
                }
                p += fsz;
            }
        }
    }

    // Read window starting at audio_start to find first valid MPEG frame
    let scan_len = total_len.saturating_sub(audio_start).min(65_536) as usize;
    let scan = read_exact_at(reader, audio_start, scan_len)?;

    const SR_V1: [u32; 3] = [44100, 48000, 32000];
    const SR_V2: [u32; 3] = [22050, 24000, 16000];
    const SR_V25: [u32; 3] = [11025, 12000, 8000];
    const BR_V1_L3: [u32; 15] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
    ];
    const BR_V2_L3: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

    for i in 0..scan.len().saturating_sub(4) {
        if scan[i] != 0xFF || (scan[i + 1] & 0xE0) != 0xE0 {
            continue;
        }
        let ver_bits = (scan[i + 1] >> 3) & 0x03;
        let layer_bits = (scan[i + 1] >> 1) & 0x03;
        let br_idx = ((scan[i + 2] >> 4) & 0x0F) as usize;
        let sr_idx = ((scan[i + 2] >> 2) & 0x03) as usize;
        let ch_mode = (scan[i + 3] >> 6) & 0x03;

        if ver_bits == 1 || layer_bits == 0 || br_idx == 0 || br_idx == 15 || sr_idx == 3 {
            continue;
        }

        let sr = match ver_bits {
            3 => SR_V1[sr_idx],
            2 => SR_V2[sr_idx],
            0 => SR_V25[sr_idx],
            _ => continue,
        };
        let frame_br_kbps = if ver_bits == 3 {
            BR_V1_L3[br_idx]
        } else {
            BR_V2_L3[br_idx]
        };
        if frame_br_kbps == 0 {
            continue;
        }

        let channels: u16 = if ch_mode == 3 { 1 } else { 2 };
        let ch_layout = match ch_mode {
            0 => "立体声 (Stereo)",
            1 => "联合立体声 (Joint Stereo)",
            2 => "双声道 (Dual Channel)",
            3 => "单声道 (Mono)",
            _ => "立体声",
        }
        .to_string();
        let samples_per_frame = if ver_bits == 3 { 1152u64 } else { 576u64 };

        // Check Xing / Info VBR header inside this first frame
        let xing_off = i
            + 4
            + if ver_bits == 3 {
                if channels == 1 {
                    17
                } else {
                    32
                }
            } else if channels == 1 {
                9
            } else {
                17
            };
        let mut vbr_frames: Option<u64> = None;
        let mut is_vbr = false;
        if xing_off + 12 <= scan.len()
            && (&scan[xing_off..xing_off + 4] == b"Xing"
                || &scan[xing_off..xing_off + 4] == b"Info")
        {
            is_vbr = &scan[xing_off..xing_off + 4] == b"Xing";
            let flags = u32_be(&scan, xing_off + 4).unwrap_or(0);
            if (flags & 0x01) != 0 {
                vbr_frames = u32_be(&scan, xing_off + 8).map(|v| v as u64);
            }
        }

        let audio_bytes = total_len.saturating_sub(audio_start + i as u64);
        let (duration_secs, avg_bps) = if let Some(frames) = vbr_frames.filter(|&f| f > 0) {
            let dur = (frames as f64 * samples_per_frame as f64) / (sr as f64);
            let br = if dur > 0.05 {
                ((audio_bytes as f64 * 8.0) / dur).round() as u64
            } else {
                (frame_br_kbps as u64) * 1000
            };
            (Some(dur), br)
        } else {
            let bps = (frame_br_kbps as u64) * 1000;
            let dur = if bps > 0 {
                Some((audio_bytes as f64 * 8.0) / (bps as f64))
            } else {
                None
            };
            (dur, bps)
        };

        let ver_str = match ver_bits {
            3 => "MPEG-1",
            2 => "MPEG-2",
            _ => "MPEG-2.5",
        };
        let layer_str = match layer_bits {
            1 => "Layer III (MP3)",
            2 => "Layer II (MP2)",
            3 => "Layer I",
            _ => "MP3",
        };

        return Some(MediaMetadataInfo {
            container: Some(if is_vbr { "MP3 (VBR)" } else { "MP3 (CBR)" }.to_string()),
            duration_secs,
            overall_bitrate_bps: Some(avg_bps),
            video_tracks: Vec::new(),
            audio_tracks: vec![AudioTrackInfo {
                codec: format!("{ver_str} {layer_str}"),
                sample_rate_hz: Some(sr),
                channels: Some(channels),
                channel_layout: Some(ch_layout),
                bit_depth: None,
                bitrate_bps: Some(avg_bps),
                language: None,
            }],
            subtitle_tracks: Vec::new(),
            title,
            artist,
            album,
            year,
            encoder,
        });
    }

    None
}

fn decode_id3_text(pl: &[u8]) -> Option<String> {
    if pl.len() < 2 {
        return None;
    }
    let enc = pl[0];
    let body = &pl[1..];
    let s = match enc {
        0 => body.iter().map(|&b| b as char).collect::<String>(),
        3 => String::from_utf8_lossy(body).into_owned(),
        1 | 2 => {
            let (le, bytes) = if enc == 1 && body.len() >= 2 && body[0..2] == [0xFF, 0xFE] {
                (true, &body[2..])
            } else if enc == 1 && body.len() >= 2 && body[0..2] == [0xFE, 0xFF] {
                (false, &body[2..])
            } else {
                (false, body)
            };
            let u16s: Vec<u16> = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&c| {
                    if le {
                        u16::from_le_bytes(c)
                    } else {
                        u16::from_be_bytes(c)
                    }
                })
                .collect();
            String::from_utf16_lossy(&u16s)
        }
        _ => String::from_utf8_lossy(body).into_owned(),
    };
    let clean = s.trim_matches('\0').trim().to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

// ============================================================================
// 3. TEXT & PDF METADATA PARSERS
// ============================================================================

fn parse_text_metadata(reader: &mut BlobSeekReader) -> Option<TextMetadataInfo> {
    let total = reader.len();
    let truncated = total > MAX_TEXT_INSPECT_BYTES as u64;
    let data = read_prefix(reader, MAX_TEXT_INSPECT_BYTES);

    let decoded = crate::text_codec::decode_text_bytes(&data);
    let encoding = decoded.encoding.label().to_string();
    let s = decoded.content.as_str();
    let crlf_count = s.matches("\r\n").count();
    let total_lf = s.matches('\n').count();
    let lf_only = total_lf.saturating_sub(crlf_count);
    let line_ending = match (crlf_count, lf_only) {
        (0, 0) => "单行（无换行）",
        (c, 0) if c > 0 => "CRLF (Windows)",
        (0, l) if l > 0 => "LF (Unix / macOS)",
        _ => "混合 (CRLF + LF)",
    }
    .to_string();

    let line_count = if s.is_empty() {
        0
    } else {
        total_lf + usize::from(!s.ends_with('\n'))
    };
    let char_count = s.chars().count();
    let word_count = s.split_whitespace().count();

    Some(TextMetadataInfo {
        encoding,
        line_ending,
        line_count,
        char_count,
        word_count,
        truncated,
    })
}

fn parse_pdf_metadata(reader: &mut BlobSeekReader) -> Option<PdfMetadataInfo> {
    let head = read_prefix(reader, 1024 * 1024);
    if !head.starts_with(b"%PDF-") {
        return None;
    }
    let ver_line = head
        .split(|&b| b == b'\n' || b == b'\r')
        .next()
        .map(|s| String::from_utf8_lossy(s).trim().to_string());
    let version = ver_line
        .as_deref()
        .and_then(|s| s.strip_prefix("%PDF-"))
        .map(|v| format!("PDF {v}"));
    let encrypted = head.windows(8).any(|w| w == b"/Encrypt");

    // Fast scan for "/Type /Page" (excluding "/Type /Pages") in PDF structure
    let mut pages = 0usize;
    let pat = b"/Type";
    let mut i = 0usize;
    while i + 12 < head.len() {
        if &head[i..i + 5] == pat {
            let mut j = i + 5;
            while j < head.len() && head[j].is_ascii_whitespace() {
                j += 1;
            }
            if j + 5 <= head.len() && &head[j..j + 5] == b"/Page" {
                let next_b = head.get(j + 5).copied().unwrap_or(b' ');
                if !next_b.is_ascii_alphabetic() {
                    pages += 1;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }

    Some(PdfMetadataInfo {
        version,
        page_count: if pages > 0 { Some(pages) } else { None },
        encrypted,
    })
}
