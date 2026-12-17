//! Similarity is a review hint. These fingerprints, candidate keys and samples
//! stay in this worker. They are never accepted by the cleanup path.
use super::{Job, Source};
use crate::blob::BlobRangeReader;
use crate::error::VaultResult;
use crate::models::{
    FileEntry, FileKind, SampleFailure, SimilarFile, SimilarPair, SimilarReport, SkippedSample,
};
use crate::text_codec::decode_text_bytes;
use crate::vault::{
    MAX_CLIPBOARD_IMAGE_PIXELS, MAX_IMAGE_THUMB_SOURCE_BYTES, MAX_TEXT_PREVIEW_BYTES,
};
use image::{DynamicImage, ImageDecoder, ImageReader};
use std::cmp::Reverse;
use std::collections::{BTreeSet, BinaryHeap, HashMap};
use std::hash::Hasher;
use std::io::Cursor;
use zeroize::Zeroizing;

const MAX_PAIRS: usize = 1000;
const EXHAUSTIVE: usize = 512;
const SHINGLES: usize = 256;

pub(super) fn supported(kind: FileKind) -> bool {
    matches!(
        kind,
        FileKind::Image | FileKind::Text | FileKind::Audio | FileKind::Video
    )
}

struct Visual {
    rgb: Vec<u8>,
    contrast: f32,
    hash: u64,
}

impl Visual {
    // 16x16 thumbnails retain color, unlike a pure gradient hash. The hash
    // only narrows the search in large libraries, never determines the score.
    fn from_rgb(image: image::RgbImage) -> Self {
        let rgb = image.into_raw();
        let mut gray = [0f32; 256];
        for (y, color) in gray.iter_mut().zip(rgb.as_chunks::<3>().0) {
            *y = 0.299 * color[0] as f32 + 0.587 * color[1] as f32 + 0.114 * color[2] as f32;
        }
        let mean = gray.iter().sum::<f32>() / 256.;
        let contrast = (gray.iter().map(|y| (y - mean).powi(2)).sum::<f32>() / 256.).sqrt();
        let mut hash = 0u64;
        for bit in 0..64 {
            let x = (bit / 8) * 32 + (bit % 8) * 2;
            if gray[x] + gray[x + 1] + gray[x + 16] + gray[x + 17] >= mean * 4. {
                hash |= 1 << bit;
            }
        }
        Self {
            rgb,
            contrast,
            hash,
        }
    }

    fn score(&self, other: &Self) -> f32 {
        let distance = self
            .rgb
            .iter()
            .zip(&other.rgb)
            .map(|(&a, &b)| (a as f32 - b as f32).powi(2))
            .sum::<f32>();
        let error = (distance / self.rgb.len() as f32).sqrt();
        let scale = 12. + (self.contrast + other.contrast) * 0.5;
        (100. - 0.72 * error - 16. * error / scale).max(0.)
    }
}

fn picture(bytes: &[u8]) -> Option<Visual> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w as u64 * h as u64 > MAX_CLIPBOARD_IMAGE_PIXELS {
        return None;
    }
    let orientation = decoder.orientation().ok();
    let mut img = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(o) = orientation {
        img.apply_orientation(o);
    }
    let small = img.thumbnail_exact(16, 16).into_rgba8();
    // Composite transparency so hidden RGB differences do not dominate.
    let rgb = image::RgbImage::from_fn(16, 16, |x, y| {
        let c = small.get_pixel(x, y).0;
        let channel = |v: u8| ((v as u16 * c[3] as u16 + 127 * (255 - c[3]) as u16) / 255) as u8;
        image::Rgb([channel(c[0]), channel(c[1]), channel(c[2])])
    });
    Some(Visual::from_rgb(rgb))
}

struct TextSample {
    len: usize,
    hashes: Vec<u64>,
}

impl TextSample {
    // Bottom-k sketch of four-character shingles. Unicode characters also
    // work for Chinese/Japanese documents with no word separators.
    fn new(bytes: &[u8], job: &Job) -> Result<Self, SampleFailure> {
        let text = decode_text_bytes(bytes);
        let content = Zeroizing::new(text.content);
        if !text.encoding.is_lossless_editable() {
            return Err(SampleFailure::Decode);
        }
        let mut unique = BTreeSet::new();
        let mut chars = [0u32; 4];
        let mut len = 0;
        for (pos, c) in content.chars().enumerate() {
            if pos % 16384 == 0 {
                job.check().map_err(|_| SampleFailure::Unreadable)?;
            }
            if c.is_whitespace() {
                continue;
            }
            for ch in c.to_lowercase() {
                len += 1;
                chars.rotate_left(1);
                chars[3] = ch as u32;
                if len < 4 {
                    continue;
                }
                let mut hash = std::collections::hash_map::DefaultHasher::new();
                for &code in &chars {
                    hash.write_u32(code);
                }
                let value = hash.finish();
                if unique.len() < SHINGLES || unique.last().is_some_and(|&largest| value < largest)
                {
                    unique.insert(value);
                    if unique.len() > SHINGLES {
                        unique.pop_last();
                    }
                }
            }
        }
        if len == 0 {
            return Err(SampleFailure::Empty);
        }
        if unique.is_empty() {
            let mut h = std::collections::hash_map::DefaultHasher::new();
            for code in chars {
                h.write_u32(code);
            }
            unique.insert(h.finish());
        }
        Ok(Self {
            len,
            hashes: unique.into_iter().collect(),
        })
    }

    fn score(&self, other: &Self) -> f32 {
        let length = self.len.min(other.len) as f32 / self.len.max(other.len) as f32;
        if length < 0.7 {
            return 0.;
        }
        let mut a = self.hashes.iter().peekable();
        let mut b = other.hashes.iter().peekable();
        let (mut shared, mut union) = (0, 0);
        while union < SHINGLES {
            match (a.peek(), b.peek()) {
                (None, None) => break,
                (Some(x), Some(y)) if x == y => {
                    a.next();
                    b.next();
                    shared += 1;
                }
                (Some(x), Some(y)) if x < y => {
                    a.next();
                }
                (_, Some(_)) => {
                    b.next();
                }
                _ => {
                    a.next();
                }
            }
            union += 1;
        }
        200. * shared as f32 / (union + shared) as f32 * length.sqrt()
    }
}

enum Fingerprint {
    Image(Visual),
    Text(TextSample),
    #[cfg(feature = "ffmpeg-transcode")]
    Video(u64, Vec<Visual>),
    #[cfg(feature = "ffmpeg-transcode")]
    Audio(u64, Vec<f32>),
}

impl Fingerprint {
    fn read(source: &Source, f: &FileEntry, job: &Job) -> Result<Self, SampleFailure> {
        use SampleFailure::*;
        let (path, header) = source.open(f).map_err(|_| Unreadable)?;
        if f.size == 0 {
            return Err(Empty);
        }
        let max = match f.kind {
            FileKind::Text => MAX_TEXT_PREVIEW_BYTES,
            FileKind::Image => MAX_IMAGE_THUMB_SOURCE_BYTES,
            #[cfg(feature = "ffmpeg-transcode")]
            FileKind::Video => {
                let (ms, frames) =
                    crate::transcoder::samples::video(&path, header, &job.stop).ok_or(Decode)?;
                let frames: Vec<_> = frames.into_iter().map(Visual::from_rgb).collect();
                return frames
                    .iter()
                    .any(|s| s.contrast > 3.)
                    .then_some(Self::Video(ms, frames))
                    .ok_or(Empty);
            }
            #[cfg(feature = "ffmpeg-transcode")]
            FileKind::Audio => {
                let (ms, audio) =
                    crate::transcoder::samples::audio(&path, header, &job.stop).ok_or(Decode)?;
                return Ok(Self::Audio(ms, spectrum(&audio).ok_or(Empty)?));
            }
            _ => return Err(Decode),
        };
        if f.size > max {
            return Err(TooLarge);
        }
        let mut buf = Zeroizing::new(Vec::with_capacity(f.size as usize));
        let mut reader =
            BlobRangeReader::open(path, header, 0, f.size - 1).map_err(|_| Unreadable)?;
        while let Some(chunk) = reader.next_bytes().map_err(|_| Unreadable)? {
            job.check().map_err(|_| Unreadable)?;
            buf.extend_from_slice(&chunk);
        }
        if f.kind == FileKind::Image {
            picture(&buf).map(Self::Image).ok_or(Decode)
        } else {
            TextSample::new(&buf, job).map(Self::Text)
        }
    }
}

// Compare changes in the audio spectrum, independent of tags, covers, codec
// and overall gain. Goertzel bins use overlapping 32ms windows at 8 kHz.
#[cfg(feature = "ffmpeg-transcode")]
fn spectrum(samples: &[Zeroizing<Vec<f32>>]) -> Option<Vec<f32>> {
    use std::f32::consts::TAU;
    const N: usize = 256;
    const BINS: usize = 48;
    let window: [f32; N] = std::array::from_fn(|n| 0.5 - 0.5 * (TAU * n as f32 / N as f32).cos());
    let coefficients: [f32; BINS] = std::array::from_fn(|i| {
        let k = match i {
            0..=23 => i + 2,
            24..=35 => 27 + (i - 24) * 2,
            _ => 52 + (i - 36) * 6,
        };
        2. * (TAU * k as f32 / N as f32).cos()
    });
    let mut result = Vec::new();
    let mut active = 0;
    for data in samples {
        let steps = (data.len() / N).clamp(1, 4);
        for step in 0..steps {
            let block = &data[step * data.len() / steps..(step + 1) * data.len() / steps];
            let mut power = [0f32; BINS];
            for frame in block.windows(N).step_by(N / 2) {
                let values: [f32; N] = std::array::from_fn(|i| frame[i] * window[i]);
                for (bin, &coeff) in coefficients.iter().enumerate() {
                    let (mut a, mut b) = (0., 0.);
                    for &x in &values {
                        let y = coeff * a - b + x;
                        b = a;
                        a = y;
                    }
                    power[bin] += (a * a + b * b - coeff * a * b).max(0.);
                }
            }
            let energy: f32 = power.iter().sum();
            if energy.is_finite() && energy > 0.0001 {
                active += 1;
                result.extend(power.iter().map(|v| (v / energy).sqrt()));
            } else {
                result.extend([0.; BINS]);
            }
        }
    }
    (active >= 2).then_some(result)
}

#[cfg(feature = "ffmpeg-transcode")]
fn close_duration(a: u64, b: u64) -> bool {
    a.abs_diff(b) <= (a.min(b) / 50).clamp(350, 2000)
}

impl Fingerprint {
    fn score(&self, other: &Self) -> Option<u8> {
        let (score, threshold) = match (self, other) {
            (Self::Image(a), Self::Image(b)) => (a.score(b), 85.),
            (Self::Text(a), Self::Text(b)) => (a.score(b), 78.),
            #[cfg(feature = "ffmpeg-transcode")]
            (Self::Video(t, a), Self::Video(u, b)) if close_duration(*t, *u) => {
                let scores: Vec<_> = a.iter().zip(b).map(|(x, y)| x.score(y)).collect();
                if scores.iter().filter(|&&s| s >= 80.).count() < 3 {
                    return None;
                }
                (scores.iter().sum::<f32>() / scores.len() as f32, 82.)
            }
            #[cfg(feature = "ffmpeg-transcode")]
            (Self::Audio(t, a), Self::Audio(u, b))
                if close_duration(*t, *u) && a.len() == b.len() =>
            {
                let distance = a.iter().zip(b).map(|(x, y)| (x - y).powi(2)).sum::<f32>();
                let energy = a.iter().chain(b).map(|x| x * x).sum::<f32>();
                (100. * (1. - (distance / energy).sqrt()), 78.)
            }
            _ => return None,
        };
        // These are similarity scores, not probabilities or proof of equality.
        (score >= threshold).then(|| score.round().min(100.) as u8)
    }

    fn keys(&self) -> Vec<u64> {
        let visual = |h: u64| (0..6).map(move |i| (h >> (i * 10)) & 1023 | (i << 10));
        match self {
            Self::Image(image) => visual(image.hash).collect(),
            Self::Text(text) => text.hashes.iter().take(8).copied().collect(),
            #[cfg(feature = "ffmpeg-transcode")]
            Self::Video(ms, _) | Self::Audio(ms, _) => {
                // Two overlapping 4s buckets cover the entire duration tolerance.
                vec![ms / 4000, (ms.saturating_add(2000) / 4000) | (1 << 63)]
            }
        }
    }
}

#[derive(Default)]
struct Candidates {
    items: Vec<(SimilarFile, Fingerprint)>,
    by_key: HashMap<u64, Vec<usize>>,
}

/// Bounded candidate fan-out and result count keep a large photo library or
/// a folder of identical title cards from creating a quadratic response.
#[derive(Default)]
pub(super) struct Matcher {
    kinds: HashMap<u8, Candidates>,
    best: BinaryHeap<Reverse<(u8, u8, usize, usize)>>,
    report: SimilarReport,
}

impl Matcher {
    pub(super) fn add(&mut self, source: &Source, file: &FileEntry, job: &Job) -> VaultResult<()> {
        job.check()?;
        let sample = Fingerprint::read(source, file, job);
        // Never translate a cancellation into a partial report.
        job.check()?;
        let member = SimilarFile {
            file: file.into(),
            size: file.size,
        };
        let fp = match sample {
            Ok(fp) => fp,
            Err(reason) => {
                self.report.skipped.push(SkippedSample {
                    file: member,
                    reason,
                });
                return Ok(());
            }
        };
        let kind = file.kind as u8;
        let pool = self.kinds.entry(kind).or_default();
        let n = pool.items.len();
        let keys = fp.keys();
        let mut ids: Vec<_> = if n < EXHAUSTIVE {
            (0..n).collect()
        } else {
            keys.iter()
                .filter_map(|key| pool.by_key.get(key))
                .flat_map(|v| v.iter().rev().take(EXHAUSTIVE + 1))
                .copied()
                .collect()
        };
        ids.sort_unstable();
        ids.dedup();
        self.report.limited |= ids.len() > EXHAUSTIVE;
        for id in ids.into_iter().rev().take(EXHAUSTIVE) {
            if let Some(score) = fp.score(&pool.items[id].1) {
                self.best.push(Reverse((score, kind, id, n)));
                if self.best.len() > MAX_PAIRS {
                    self.best.pop();
                    self.report.limited = true;
                }
            }
        }
        for key in keys {
            pool.by_key.entry(key).or_default().push(n);
        }
        pool.items.push((member, fp));
        self.report.analyzed += 1;
        Ok(())
    }

    pub(super) fn finish(mut self) -> SimilarReport {
        for Reverse((score, kind, left, right)) in self.best.into_sorted_vec() {
            let items = &self.kinds[&kind].items;
            self.report.pairs.push(SimilarPair {
                left: items[left].0.clone(),
                right: items[right].0.clone(),
                score,
            });
        }
        self.report
    }
}
