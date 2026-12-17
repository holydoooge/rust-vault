//! In-process statically linked FFmpeg (`libav*`) real-time video transcoder & memory-only VOD HLS engine.
//!
//! Security & Privacy Guarantees:
//! - ZERO plaintext temp files on disk: FFmpeg reads encrypted `.vblob` files directly through an
//!   in-memory custom `AVIOContext` backed by `BlobSeekReader` (AEAD chunk decryption in RAM).
//! - ZERO transcoded segment files on disk: MPEG-TS (`.ts`) HLS segments are muxed through a custom
//!   in-memory `AVIOContext` directly into `Vec<u8>` stored in a bounded 64 MiB RAM LRU cache.
//! - Instant lock/revocation scrubbing: calling `TranscodeManager::clear_all()` atomically cancels
//!   all active transcode workers via `AVIOInterruptCB` and wipes all cached segments & metadata.

pub(crate) mod samples;

use crate::blob::{BlobHeader, BlobSeekReader};
use crate::error::{VaultError, VaultResult};
pub use crate::media_engine::{looks_like_synced_lrc, sniff_image_mime, ExtractedAudioMedia};
use crate::media_engine::{MediaEngine, MediaFuture};
use crate::models::{VideoQualitiesResponse, VideoQualityOption};
use bytes::Bytes;
use ffmpeg_sys_next as ff;
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Once, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

pub const HLS_SEGMENT_SECS: f64 = 2.0;
const HLS_TARGET_DURATION_INT: u32 = 3;
/// Standard 1.4s MPEG-TS timestamp base offset (126,000 ticks @ 90 kHz, matching FFmpeg's mpegtsenc
/// preload convention) so B-frame decode timestamps (`dts = pts - reorder_delay`) and AAC priming
/// samples are ALWAYS strictly positive even on `seg_0.ts`!
pub const TS_PTS_OFFSET_SECS: f64 = 1.4;
const TS_PTS_OFFSET_90K: i64 = 126_000;
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024; // 64 MiB active RAM cap (evicted immediately on video close / lock)
const MAX_ACTIVE_WORKERS: usize = 2;
const WORKER_READAHEAD_SEGS: u32 = 4; // 4 x 2s = 8s pre-encoded in RAM ahead of playback
const WORKER_IDLE_TIMEOUT: Duration = Duration::from_secs(25);
const SEGMENT_WAIT_TIMEOUT: Duration = Duration::from_secs(45);

static FFMPEG_LOG_INIT: Once = Once::new();
static BEST_ENCODER: OnceLock<EncoderChoice> = OnceLock::new();

fn init_ffmpeg_logging() {
    FFMPEG_LOG_INIT.call_once(|| unsafe {
        ff::av_log_set_level(ff::AV_LOG_ERROR);
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct EncoderChoice {
    name: &'static str,
    pix_fmt: ff::AVPixelFormat,
    is_hw: bool,
    max_b_frames: c_int,
    hq_perceptual: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct QualityTierSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub short_side: u32,
    /// Typical average bitrate shown in selector (kbps)
    pub video_bitrate_kbps: u32,
    /// VBV maxrate ceiling allowing high-motion scenes to preserve detail cleanly (kbps)
    pub max_video_bitrate_kbps: u32,
    /// NVENC content-adaptive CQ quality level (lower = higher visual fidelity)
    pub nvenc_cq: u8,
    /// libx264 content-adaptive CRF quality level (lower = higher visual fidelity)
    pub x264_crf: u8,
    pub audio_bitrate_kbps: u32,
}

const QUALITY_TIERS: &[QualityTierSpec] = &[
    QualityTierSpec {
        id: "1080p",
        label: "1080P",
        short_side: 1080,
        video_bitrate_kbps: 4200,
        max_video_bitrate_kbps: 6500,
        nvenc_cq: 22,
        x264_crf: 21,
        audio_bitrate_kbps: 160,
    },
    QualityTierSpec {
        id: "720p",
        label: "720P",
        short_side: 720,
        video_bitrate_kbps: 2400,
        max_video_bitrate_kbps: 3600,
        nvenc_cq: 23,
        x264_crf: 22,
        audio_bitrate_kbps: 128,
    },
    QualityTierSpec {
        id: "480p",
        label: "480P",
        short_side: 480,
        video_bitrate_kbps: 1150,
        max_video_bitrate_kbps: 1800,
        nvenc_cq: 24,
        x264_crf: 23,
        audio_bitrate_kbps: 128,
    },
    QualityTierSpec {
        id: "360p",
        label: "360P",
        short_side: 360,
        video_bitrate_kbps: 620,
        max_video_bitrate_kbps: 1000,
        nvenc_cq: 25,
        x264_crf: 24,
        audio_bitrate_kbps: 96,
    },
];

pub fn find_tier_spec(profile_id: &str) -> Option<QualityTierSpec> {
    QUALITY_TIERS.iter().copied().find(|t| t.id == profile_id)
}

fn round_even(val: u32) -> u32 {
    let v = val.max(2);
    if v.is_multiple_of(2) {
        v
    } else {
        v + 1
    }
}

/// Computes target `(width, height)` scaled by short-side while preserving landscape/portrait orientation.
pub fn compute_scaled_dimensions(src_w: u32, src_h: u32, target_short_side: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (
            round_even(target_short_side * 16 / 9),
            round_even(target_short_side),
        );
    }
    if src_w >= src_h {
        let th = round_even(target_short_side.min(src_h));
        let tw = round_even(((src_w as f64) * (th as f64) / (src_h as f64)).round() as u32);
        (tw, th)
    } else {
        let tw = round_even(target_short_side.min(src_w));
        let th = round_even(((src_h as f64) * (tw as f64) / (src_w as f64)).round() as u32);
        (tw, th)
    }
}

/// Builds quality options containing `original` + ONLY tiers strictly lower than the source's short side.
pub fn build_quality_options(src_w: u32, src_h: u32) -> Vec<VideoQualityOption> {
    let short_side = src_w.min(src_h);
    let mut options = vec![VideoQualityOption {
        id: "original".to_string(),
        label: if short_side > 0 {
            format!("原画 ({short_side}P)")
        } else {
            "原画".to_string()
        },
        width: src_w,
        height: src_h,
        bitrate_kbps: None,
        is_original: true,
    }];

    if src_w == 0 || src_h == 0 {
        return options;
    }

    for tier in QUALITY_TIERS {
        if short_side > tier.short_side {
            let (tw, th) = compute_scaled_dimensions(src_w, src_h, tier.short_side);
            options.push(VideoQualityOption {
                id: tier.id.to_string(),
                label: tier.label.to_string(),
                width: tw,
                height: th,
                bitrate_kbps: Some(tier.video_bitrate_kbps + tier.audio_bitrate_kbps),
                is_original: false,
            });
        }
    }

    options
}

#[derive(Debug, Clone)]
pub struct ProbedVideoInfo {
    /// Display-oriented width (already accounting for 90°/270° rotation metadata)
    pub width: u32,
    /// Display-oriented height (already accounting for 90°/270° rotation metadata)
    pub height: u32,
    pub duration_secs: f64,
    /// Container/video stream start timestamp offset in seconds (normalized to 0 during transcode)
    pub start_time_secs: f64,
    pub fps: f64,
    pub rotation_cw: u16, // 0, 90, 180, 270
    pub has_audio: bool,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub bitrate_kbps: Option<u32>,
}

impl ProbedVideoInfo {
    pub fn total_segments(&self) -> u32 {
        let dur = self.duration_secs.max(0.1);
        let raw = (dur / HLS_SEGMENT_SECS).ceil().max(1.0) as u32;
        // Avoid generating a microscopic trailing ghost segment (< 0.25s) when container duration
        // slightly exceeds the last video frame PTS (common when audio is a few ms longer).
        if raw >= 2 {
            let tail = dur - ((raw - 1) as f64 * HLS_SEGMENT_SECS);
            if tail < 0.25 {
                return raw - 1;
            }
        }
        raw
    }

    pub fn build_vod_m3u8(&self, ticket: Option<&str>) -> String {
        let total = self.total_segments();
        let dur = self.duration_secs.max(0.1);
        let mut out = String::with_capacity(128 + (total as usize) * 32);
        out.push_str("#EXTM3U\n");
        out.push_str("#EXT-X-VERSION:3\n");
        out.push_str(&format!(
            "#EXT-X-TARGETDURATION:{HLS_TARGET_DURATION_INT}\n"
        ));
        out.push_str("#EXT-X-MEDIA-SEQUENCE:0\n");
        out.push_str("#EXT-X-PLAYLIST-TYPE:VOD\n");
        for idx in 0..total {
            let start = idx as f64 * HLS_SEGMENT_SECS;
            let seg_dur = if idx + 1 == total {
                (dur - start).clamp(0.1, HLS_TARGET_DURATION_INT as f64)
            } else {
                (dur - start).clamp(0.1, HLS_SEGMENT_SECS)
            };
            out.push_str(&format!("#EXTINF:{seg_dur:.3},\n"));
            if let Some(tk) = ticket {
                out.push_str(&format!("seg_{idx}.ts?ticket={tk}\n"));
            } else {
                out.push_str(&format!("seg_{idx}.ts\n"));
            }
        }
        out.push_str("#EXT-X-ENDLIST\n");
        out
    }
}

// ---------------- FFmpeg Error Helper & Safe RAII Wrappers ----------------

fn ff_err_string(code: c_int) -> String {
    let mut buf = [0u8; 256];
    unsafe {
        ff::av_strerror(code, buf.as_mut_ptr() as *mut c_char, buf.len());
        CStr::from_ptr(buf.as_ptr() as *const c_char)
            .to_string_lossy()
            .into_owned()
    }
}

fn cstr_ok(s: &str) -> CString {
    CString::new(s).unwrap_or_else(|_| CString::new("").unwrap())
}

fn is_eagain(code: c_int) -> bool {
    // AVERROR(EAGAIN) = -11 on Windows MSVC/Linux
    code == ff::AVERROR(ff::EAGAIN)
}

fn is_eof(code: c_int) -> bool {
    code == ff::AVERROR_EOF
}

/// Probing available H.264 encoders in hardware-first order:
/// `h264_nvenc` (NVIDIA) -> `h264_mf` (Windows Media Foundation GPU) -> `libx264` (static CPU).
pub fn detect_best_h264_encoder() -> &'static str {
    detect_best_encoder_choice().name
}

fn detect_best_encoder_choice() -> EncoderChoice {
    init_ffmpeg_logging();
    *BEST_ENCODER.get_or_init(|| {
        let candidates = [
            // 1. NVIDIA HQ Perceptual VOD (B-frames + Spatial/Temporal AQ + Lookahead + Multipass CQ)
            EncoderChoice {
                name: "h264_nvenc",
                pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
                is_hw: true,
                max_b_frames: 2,
                hq_perceptual: true,
            },
            // 2. Older NVIDIA GPUs without B-frame/multipass support (e.g. TU117/GTX 1650)
            EncoderChoice {
                name: "h264_nvenc",
                pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
                is_hw: true,
                max_b_frames: 0,
                hq_perceptual: false,
            },
            // 3. Windows Media Foundation hardware encoder (Intel QSV / AMD VCE / generic GPU)
            EncoderChoice {
                name: "h264_mf",
                pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_NV12,
                is_hw: true,
                max_b_frames: 0,
                hq_perceptual: false,
            },
            // 4. Static CPU libx264 HQ Perceptual VOD (B-frames + Dark-aware AQ3 + Psy-RD + CRF)
            EncoderChoice {
                name: "libx264",
                pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
                is_hw: false,
                max_b_frames: 2,
                hq_perceptual: true,
            },
        ];

        for cand in candidates {
            if probe_encoder_opens(cand) {
                tracing::info!(
                    "RustVault static libav selected H.264 encoder: {} (hq_perceptual={}, bf={})",
                    cand.name,
                    cand.hq_perceptual,
                    cand.max_b_frames
                );
                return cand;
            }
        }
        // Final fallback (libx264 is statically compiled in via vcpkg)
        EncoderChoice {
            name: "libx264",
            pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
            is_hw: false,
            max_b_frames: 2,
            hq_perceptual: true,
        }
    })
}

fn probe_encoder_opens(cand: EncoderChoice) -> bool {
    unsafe {
        let cname = cstr_ok(cand.name);
        let codec = ff::avcodec_find_encoder_by_name(cname.as_ptr());
        if codec.is_null() {
            return false;
        }
        let mut ctx = ff::avcodec_alloc_context3(codec);
        if ctx.is_null() {
            return false;
        }
        let sample_tier = QUALITY_TIERS[2]; // 480p spec for probe
        (*ctx).width = 640;
        (*ctx).height = 360;
        (*ctx).pix_fmt = cand.pix_fmt;
        (*ctx).time_base = ff::AVRational {
            num: 1,
            den: 90_000,
        };
        (*ctx).framerate = ff::AVRational { num: 30, den: 1 };
        if cand.name == "h264_nvenc" {
            (*ctx).bit_rate = 0; // Content-adaptive CQ VBR mode
        } else {
            (*ctx).bit_rate = (sample_tier.video_bitrate_kbps as i64) * 1000;
        }
        (*ctx).rc_max_rate = (sample_tier.max_video_bitrate_kbps as i64) * 1000;
        (*ctx).rc_buffer_size = (sample_tier.max_video_bitrate_kbps as c_int) * 2000;
        (*ctx).gop_size = 60;
        (*ctx).max_b_frames = cand.max_b_frames;

        let mut opts: *mut ff::AVDictionary = ptr::null_mut();
        apply_encoder_options(cand, sample_tier, &mut opts);

        let ret = ff::avcodec_open2(ctx, codec, &mut opts);
        ff::av_dict_free(&mut opts);
        ff::avcodec_free_context(&mut ctx);
        ret >= 0
    }
}

unsafe fn apply_encoder_options(
    choice: EncoderChoice,
    tier: QualityTierSpec,
    opts: &mut *mut ff::AVDictionary,
) {
    let set = |opts: &mut *mut ff::AVDictionary, k: &str, v: &str| {
        let ck = cstr_ok(k);
        let cv = cstr_ok(v);
        ff::av_dict_set(opts, ck.as_ptr(), cv.as_ptr(), 0);
    };

    match choice.name {
        "h264_nvenc" => {
            set(opts, "profile", "high");
            set(opts, "rc", "vbr");
            set(opts, "cq", &tier.nvenc_cq.to_string());
            set(opts, "forced-idr", "1");
            if choice.hq_perceptual {
                // Fast Quality-First VOD: single-pass p4 + HQ tune + B-frames + Spatial/Temporal AQ
                // + low-latency 4-frame lookahead for snappy seeking while keeping ~98% visual fidelity
                set(opts, "preset", "p4");
                set(opts, "tune", "hq");
                set(opts, "multipass", "disabled");
                set(opts, "spatial-aq", "1");
                set(opts, "aq-strength", "8");
                set(opts, "temporal-aq", "1");
                set(opts, "rc-lookahead", "4");
            } else {
                // Safe perceptual fallback for older NVENC silicon without B-frames
                set(opts, "preset", "p4");
                set(opts, "tune", "hq");
                set(opts, "spatial-aq", "1");
            }
        }
        "h264_mf" => {
            set(opts, "rate_control", "vbr");
            set(opts, "hw_encoding", "true");
        }
        "libx264" => {
            set(opts, "profile", "high");
            set(opts, "preset", "veryfast");
            set(opts, "crf", &tier.x264_crf.to_string());
            set(
                opts,
                "maxrate",
                &format!("{}k", tier.max_video_bitrate_kbps),
            );
            set(
                opts,
                "bufsize",
                &format!("{}k", tier.max_video_bitrate_kbps * 2),
            );
            set(opts, "forced-idr", "1");
            set(
                opts,
                "x264-params",
                "aq-mode=2:rc-lookahead=6:b-adapt=1:psy-rd=1.0,0.1",
            );
        }
        _ => {}
    }
}

// ---------------- Custom In-Memory AVIO Input (Direct from Encrypted Blob) ----------------

struct BlobIoState {
    reader: BlobSeekReader,
    cancel: Arc<AtomicBool>,
}

unsafe extern "C" fn blob_read_packet(opaque: *mut c_void, buf: *mut u8, buf_size: c_int) -> c_int {
    if opaque.is_null() || buf.is_null() || buf_size <= 0 {
        return ff::AVERROR(ff::EINVAL);
    }
    let state = &mut *(opaque as *mut BlobIoState);
    if state.cancel.load(Ordering::Relaxed) {
        return ff::AVERROR_EXIT;
    }
    let slice = std::slice::from_raw_parts_mut(buf, buf_size as usize);
    match state.reader.read(slice) {
        Ok(0) => ff::AVERROR_EOF,
        Ok(n) => n as c_int,
        Err(_) => ff::AVERROR(ff::EIO),
    }
}

unsafe extern "C" fn blob_seek(opaque: *mut c_void, offset: i64, whence: c_int) -> i64 {
    if opaque.is_null() {
        return -1;
    }
    let state = &mut *(opaque as *mut BlobIoState);
    if (whence & ff::AVSEEK_SIZE as c_int) != 0 {
        return state.reader.len() as i64;
    }
    let base = whence & !(ff::AVSEEK_FORCE as c_int);
    let pos = match base {
        0 => {
            if offset < 0 {
                return -1;
            }
            SeekFrom::Start(offset as u64)
        }
        1 => SeekFrom::Current(offset),
        2 => SeekFrom::End(offset),
        _ => return -1,
    };
    match state.reader.seek(pos) {
        Ok(new_pos) => new_pos as i64,
        Err(_) => -1,
    }
}

unsafe extern "C" fn cancel_interrupt_cb(opaque: *mut c_void) -> c_int {
    if opaque.is_null() {
        return 0;
    }
    let flag = &*(opaque as *const AtomicBool);
    if flag.load(Ordering::Relaxed) {
        1
    } else {
        0
    }
}

unsafe extern "C" fn deny_external_input(
    _: *mut ff::AVFormatContext,
    _: *mut *mut ff::AVIOContext,
    _: *const c_char,
    _: c_int,
    _: *mut *mut ff::AVDictionary,
) -> c_int {
    ff::AVERROR(ff::EACCES)
}

struct AvFormatInput {
    fmt_ctx: *mut ff::AVFormatContext,
    avio_ctx: *mut ff::AVIOContext,
    io_state: *mut BlobIoState,
    _cancel_keepalive: Arc<AtomicBool>,
}

impl AvFormatInput {
    fn open(blob_path: &Path, header: BlobHeader, cancel: Arc<AtomicBool>) -> VaultResult<Self> {
        init_ffmpeg_logging();
        let reader = BlobSeekReader::open(blob_path, header)?;
        let io_state = Box::into_raw(Box::new(BlobIoState {
            reader,
            cancel: Arc::clone(&cancel),
        }));

        unsafe {
            let io_buf_size: usize = 64 * 1024;
            let io_buf = ff::av_malloc(io_buf_size) as *mut u8;
            if io_buf.is_null() {
                drop(Box::from_raw(io_state));
                return Err(VaultError::Internal("FFmpeg av_malloc 失败".to_string()));
            }

            let avio_ctx = ff::avio_alloc_context(
                io_buf,
                io_buf_size as c_int,
                0,
                io_state as *mut c_void,
                Some(blob_read_packet),
                None,
                Some(blob_seek),
            );
            if avio_ctx.is_null() {
                ff::av_free(io_buf as *mut c_void);
                drop(Box::from_raw(io_state));
                return Err(VaultError::Internal(
                    "FFmpeg avio_alloc_context 失败".to_string(),
                ));
            }

            let fmt_ctx = ff::avformat_alloc_context();
            if fmt_ctx.is_null() {
                ff::av_freep(&mut (*avio_ctx).buffer as *mut *mut u8 as *mut c_void);
                let mut avio_tmp = avio_ctx;
                ff::avio_context_free(&mut avio_tmp);
                drop(Box::from_raw(io_state));
                return Err(VaultError::Internal(
                    "FFmpeg avformat_alloc_context 失败".to_string(),
                ));
            }

            (*fmt_ctx).pb = avio_ctx;
            // A vault blob is self-contained. Do not let a demuxer open any
            // paths or network URLs embedded in a playlist or container.
            (*fmt_ctx).io_open = Some(deny_external_input);
            (*fmt_ctx).flags |= ff::AVFMT_FLAG_CUSTOM_IO as c_int;
            (*fmt_ctx).interrupt_callback = ff::AVIOInterruptCB {
                callback: Some(cancel_interrupt_cb),
                opaque: Arc::as_ptr(&cancel) as *mut c_void,
            };

            let mut holder = Self {
                fmt_ctx,
                avio_ctx,
                io_state,
                _cancel_keepalive: cancel,
            };

            let open_ret = ff::avformat_open_input(
                &mut holder.fmt_ctx,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
            );
            if open_ret < 0 {
                // `avformat_open_input` frees `fmt_ctx` and sets it to null on failure.
                return Err(VaultError::Internal(format!(
                    "无法打开视频容器: {}",
                    ff_err_string(open_ret)
                )));
            }

            let info_ret = ff::avformat_find_stream_info(holder.fmt_ctx, ptr::null_mut());
            if info_ret < 0 {
                return Err(VaultError::Internal(format!(
                    "无法解析视频流信息: {}",
                    ff_err_string(info_ret)
                )));
            }

            Ok(holder)
        }
    }
}

impl Drop for AvFormatInput {
    fn drop(&mut self) {
        unsafe {
            if !self.fmt_ctx.is_null() {
                ff::avformat_close_input(&mut self.fmt_ctx);
            }
            if !self.avio_ctx.is_null() {
                ff::av_freep(&mut (*self.avio_ctx).buffer as *mut *mut u8 as *mut c_void);
                ff::avio_context_free(&mut self.avio_ctx);
            }
            if !self.io_state.is_null() {
                drop(Box::from_raw(self.io_state));
                self.io_state = ptr::null_mut();
            }
        }
    }
}

// ---------------- Custom In-Memory AVIO Output (MPEG-TS Segment -> Vec<u8>) ----------------

struct VecIoState {
    buf: Vec<u8>,
}

unsafe extern "C" fn vec_write_packet(
    opaque: *mut c_void,
    buf: *const u8,
    buf_size: c_int,
) -> c_int {
    if opaque.is_null() || buf.is_null() || buf_size < 0 {
        return ff::AVERROR(ff::EINVAL);
    }
    let state = &mut *(opaque as *mut VecIoState);
    let slice = std::slice::from_raw_parts(buf, buf_size as usize);
    state.buf.extend_from_slice(slice);
    buf_size
}

#[derive(Clone, Copy)]
enum AudioMuxSource {
    None,
    Encoder(*const ff::AVCodecContext),
    Passthrough(*const ff::AVCodecParameters),
}

struct MemTsMuxer {
    fmt_ctx: *mut ff::AVFormatContext,
    avio_ctx: *mut ff::AVIOContext,
    io_state: *mut VecIoState,
    video_stream_idx: c_int,
    audio_stream_idx: Option<c_int>,
    header_written: bool,
}

impl MemTsMuxer {
    unsafe fn new(
        v_enc_ctx: *const ff::AVCodecContext,
        audio_src: AudioMuxSource,
    ) -> VaultResult<Self> {
        let mut fmt_ctx: *mut ff::AVFormatContext = ptr::null_mut();
        let fmt_name = cstr_ok("mpegts");
        let ret = ff::avformat_alloc_output_context2(
            &mut fmt_ctx,
            ptr::null(),
            fmt_name.as_ptr(),
            ptr::null(),
        );
        if ret < 0 || fmt_ctx.is_null() {
            return Err(VaultError::Internal(format!(
                "无法创建内存 MPEG-TS 复用器: {}",
                ff_err_string(ret)
            )));
        }

        let io_state = Box::into_raw(Box::new(VecIoState {
            buf: Vec::with_capacity(256 * 1024),
        }));
        let io_buf_size: usize = 32 * 1024;
        let io_buf = ff::av_malloc(io_buf_size) as *mut u8;
        if io_buf.is_null() {
            ff::avformat_free_context(fmt_ctx);
            drop(Box::from_raw(io_state));
            return Err(VaultError::Internal("FFmpeg 输出缓冲分配失败".to_string()));
        }

        let avio_ctx = ff::avio_alloc_context(
            io_buf,
            io_buf_size as c_int,
            1,
            io_state as *mut c_void,
            None,
            Some(vec_write_packet),
            None,
        );
        if avio_ctx.is_null() {
            ff::av_free(io_buf as *mut c_void);
            ff::avformat_free_context(fmt_ctx);
            drop(Box::from_raw(io_state));
            return Err(VaultError::Internal(
                "FFmpeg 输出 AVIO 创建失败".to_string(),
            ));
        }

        (*fmt_ctx).pb = avio_ctx;
        (*fmt_ctx).flags |= ff::AVFMT_FLAG_CUSTOM_IO as c_int;

        let mut muxer = Self {
            fmt_ctx,
            avio_ctx,
            io_state,
            video_stream_idx: 0,
            audio_stream_idx: None,
            header_written: false,
        };

        // Add video stream
        let v_st = ff::avformat_new_stream(fmt_ctx, ptr::null());
        if v_st.is_null() {
            return Err(VaultError::Internal("无法创建输出视频流".to_string()));
        }
        let cp_ret = ff::avcodec_parameters_from_context((*v_st).codecpar, v_enc_ctx);
        if cp_ret < 0 {
            return Err(VaultError::Internal(format!(
                "复制视频编码参数失败: {}",
                ff_err_string(cp_ret)
            )));
        }
        (*(*v_st).codecpar).codec_tag = 0;
        (*v_st).time_base = ff::AVRational {
            num: 1,
            den: 90_000,
        };
        muxer.video_stream_idx = (*v_st).index;

        // Add optional audio stream (either AAC transcoder or zero-cost AAC passthrough)
        match audio_src {
            AudioMuxSource::None => {}
            AudioMuxSource::Encoder(a_ctx) => {
                let a_st = ff::avformat_new_stream(fmt_ctx, ptr::null());
                if a_st.is_null() {
                    return Err(VaultError::Internal("无法创建输出音频流".to_string()));
                }
                let acp_ret = ff::avcodec_parameters_from_context((*a_st).codecpar, a_ctx);
                if acp_ret < 0 {
                    return Err(VaultError::Internal(format!(
                        "复制音频编码参数失败: {}",
                        ff_err_string(acp_ret)
                    )));
                }
                (*(*a_st).codecpar).codec_tag = 0;
                (*a_st).time_base = ff::AVRational {
                    num: 1,
                    den: 90_000,
                };
                muxer.audio_stream_idx = Some((*a_st).index);
            }
            AudioMuxSource::Passthrough(a_par) => {
                let a_st = ff::avformat_new_stream(fmt_ctx, ptr::null());
                if a_st.is_null() {
                    return Err(VaultError::Internal("无法创建直通音频流".to_string()));
                }
                let acp_ret = ff::avcodec_parameters_copy((*a_st).codecpar, a_par);
                if acp_ret < 0 {
                    return Err(VaultError::Internal(format!(
                        "复制直通音频参数失败: {}",
                        ff_err_string(acp_ret)
                    )));
                }
                (*(*a_st).codecpar).codec_tag = 0;
                (*a_st).time_base = ff::AVRational {
                    num: 1,
                    den: 90_000,
                };
                muxer.audio_stream_idx = Some((*a_st).index);
            }
        }

        let mut opts: *mut ff::AVDictionary = ptr::null_mut();
        let k_flags = cstr_ok("mpegts_flags");
        let v_flags = cstr_ok("resend_headers");
        ff::av_dict_set(&mut opts, k_flags.as_ptr(), v_flags.as_ptr(), 0);
        // Preserve original PTS timestamps across independent HLS segments without rebasing to 0
        let k_copyts = cstr_ok("mpegts_copyts");
        let v_one = cstr_ok("1");
        ff::av_dict_set(&mut opts, k_copyts.as_ptr(), v_one.as_ptr(), 0);

        let hdr_ret = ff::avformat_write_header(fmt_ctx, &mut opts);
        ff::av_dict_free(&mut opts);
        if hdr_ret < 0 {
            return Err(VaultError::Internal(format!(
                "写入 MPEG-TS 头失败: {}",
                ff_err_string(hdr_ret)
            )));
        }
        muxer.header_written = true;
        Ok(muxer)
    }

    unsafe fn write_packet(
        &mut self,
        pkt: *mut ff::AVPacket,
        src_tb: ff::AVRational,
        out_stream_idx: c_int,
    ) -> VaultResult<()> {
        let out_st = *(*self.fmt_ctx).streams.add(out_stream_idx as usize);
        let dst_tb = (*out_st).time_base;
        ff::av_packet_rescale_ts(pkt, src_tb, dst_tb);
        (*pkt).stream_index = out_stream_idx;
        (*pkt).pos = -1;
        let ret = ff::av_interleaved_write_frame(self.fmt_ctx, pkt);
        if ret < 0 {
            return Err(VaultError::Internal(format!(
                "写入 MPEG-TS 数据包失败: {}",
                ff_err_string(ret)
            )));
        }
        Ok(())
    }

    unsafe fn finish(mut self) -> VaultResult<Bytes> {
        if self.header_written {
            let _ = ff::av_write_trailer(self.fmt_ctx);
            self.header_written = false;
        }
        ff::avio_flush(self.avio_ctx);
        let mut bytes = std::mem::take(&mut (*self.io_state).buf);
        // Reclaim unused Vec doubling capacity (~25-40% heap savings across cached segments)
        bytes.shrink_to_fit();
        Ok(Bytes::from(bytes))
    }
}

impl Drop for MemTsMuxer {
    fn drop(&mut self) {
        unsafe {
            if !self.fmt_ctx.is_null() {
                ff::avformat_free_context(self.fmt_ctx);
                self.fmt_ctx = ptr::null_mut();
            }
            if !self.avio_ctx.is_null() {
                ff::av_freep(&mut (*self.avio_ctx).buffer as *mut *mut u8 as *mut c_void);
                ff::avio_context_free(&mut self.avio_ctx);
            }
            if !self.io_state.is_null() {
                drop(Box::from_raw(self.io_state));
                self.io_state = ptr::null_mut();
            }
        }
    }
}

// ---------------- Other Safe RAII FFmpeg Wrappers ----------------

struct AvCodecCtx(*mut ff::AVCodecContext);
impl Drop for AvCodecCtx {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::avcodec_free_context(&mut self.0) };
        }
    }
}

struct AvFrameBox(*mut ff::AVFrame);
impl AvFrameBox {
    fn new() -> VaultResult<Self> {
        let p = unsafe { ff::av_frame_alloc() };
        if p.is_null() {
            return Err(VaultError::Internal("av_frame_alloc 失败".to_string()));
        }
        Ok(Self(p))
    }
}
impl Drop for AvFrameBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::av_frame_free(&mut self.0) };
        }
    }
}

struct AvPacketBox(*mut ff::AVPacket);
impl AvPacketBox {
    fn new() -> VaultResult<Self> {
        let p = unsafe { ff::av_packet_alloc() };
        if p.is_null() {
            return Err(VaultError::Internal("av_packet_alloc 失败".to_string()));
        }
        Ok(Self(p))
    }
}
impl Drop for AvPacketBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::av_packet_free(&mut self.0) };
        }
    }
}

struct SwsCtxBox(*mut ff::SwsContext);
impl Drop for SwsCtxBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::sws_freeContext(self.0) };
        }
    }
}

struct SwrCtxBox(*mut ff::SwrContext);
impl Drop for SwrCtxBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::swr_free(&mut self.0) };
        }
    }
}

struct AudioFifoBox(*mut ff::AVAudioFifo);
impl Drop for AudioFifoBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ff::av_audio_fifo_free(self.0) };
        }
    }
}

// ---------------- Display Rotation & Pixel Helpers ----------------

unsafe fn read_stream_rotation_cw(stream: *const ff::AVStream) -> u16 {
    let par = (*stream).codecpar;
    if par.is_null() || (*par).coded_side_data.is_null() || (*par).nb_coded_side_data <= 0 {
        return 0;
    }
    let sd = ff::av_packet_side_data_get(
        (*par).coded_side_data,
        (*par).nb_coded_side_data,
        ff::AVPacketSideDataType::AV_PKT_DATA_DISPLAYMATRIX,
    );
    if sd.is_null() || (*sd).data.is_null() || (*sd).size < 36 {
        return 0;
    }
    // `av_display_rotation_get` returns counter-clockwise degrees needed to display upright.
    let theta_ccw = ff::av_display_rotation_get((*sd).data as *const i32);
    if !theta_ccw.is_finite() {
        return 0;
    }
    // Convert CCW to clockwise degrees normalized to {0, 90, 180, 270}
    let cw = ((-theta_ccw).rem_euclid(360.0) / 90.0).round() as i32 * 90;
    (cw.rem_euclid(360)) as u16
}

fn rotate_plane(
    src: &[u8],
    src_stride: usize,
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_stride: usize,
    rot_cw: u16,
) {
    match rot_cw {
        90 => {
            // dst is (src_h wide x src_w tall): dst[x, src_h - 1 - y] = src[y, x]
            for y in 0..src_h {
                let srow = &src[y * src_stride..y * src_stride + src_w];
                let dx = src_h - 1 - y;
                for x in 0..src_w {
                    dst[x * dst_stride + dx] = srow[x];
                }
            }
        }
        180 => {
            for y in 0..src_h {
                let srow = &src[y * src_stride..y * src_stride + src_w];
                let drow =
                    &mut dst[(src_h - 1 - y) * dst_stride..(src_h - 1 - y) * dst_stride + src_w];
                for x in 0..src_w {
                    drow[src_w - 1 - x] = srow[x];
                }
            }
        }
        270 => {
            // dst is (src_h wide x src_w tall): dst[src_w - 1 - x, y] = src[y, x]
            for y in 0..src_h {
                let srow = &src[y * src_stride..y * src_stride + src_w];
                for x in 0..src_w {
                    dst[(src_w - 1 - x) * dst_stride + y] = srow[x];
                }
            }
        }
        _ => {
            for y in 0..src_h {
                dst[y * dst_stride..y * dst_stride + src_w]
                    .copy_from_slice(&src[y * src_stride..y * src_stride + src_w]);
            }
        }
    }
}

/// Rotates a YUV420P frame into `dst_frame` (supporting both YUV420P and NV12 output pixel formats).
unsafe fn copy_and_rotate_yuv420p(
    src: *const ff::AVFrame,
    dst: *mut ff::AVFrame,
    rot_cw: u16,
    dst_pix_fmt: ff::AVPixelFormat,
) {
    let sw = (*src).width as usize;
    let sh = (*src).height as usize;
    let dw = (*dst).width as usize;
    let dh = (*dst).height as usize;

    let sy_stride = (*src).linesize[0] as usize;
    let su_stride = (*src).linesize[1] as usize;
    let sv_stride = (*src).linesize[2] as usize;
    let dy_stride = (*dst).linesize[0] as usize;

    let sy = std::slice::from_raw_parts((*src).data[0], sy_stride * sh);
    let su = std::slice::from_raw_parts((*src).data[1], su_stride * (sh / 2));
    let sv = std::slice::from_raw_parts((*src).data[2], sv_stride * (sh / 2));
    let dy = std::slice::from_raw_parts_mut((*dst).data[0], dy_stride * dh);

    rotate_plane(sy, sy_stride, sw, sh, dy, dy_stride, rot_cw);

    if dst_pix_fmt == ff::AVPixelFormat::AV_PIX_FMT_NV12 {
        let duv_stride = (*dst).linesize[1] as usize;
        let duv = std::slice::from_raw_parts_mut((*dst).data[1], duv_stride * (dh / 2));
        let mut tmp_u = vec![0u8; (dw / 2) * (dh / 2)];
        let mut tmp_v = vec![0u8; (dw / 2) * (dh / 2)];
        rotate_plane(su, su_stride, sw / 2, sh / 2, &mut tmp_u, dw / 2, rot_cw);
        rotate_plane(sv, sv_stride, sw / 2, sh / 2, &mut tmp_v, dw / 2, rot_cw);
        for y in 0..(dh / 2) {
            let row_uv = &mut duv[y * duv_stride..y * duv_stride + dw];
            let row_u = &tmp_u[y * (dw / 2)..(y + 1) * (dw / 2)];
            let row_v = &tmp_v[y * (dw / 2)..(y + 1) * (dw / 2)];
            for x in 0..(dw / 2) {
                row_uv[x * 2] = row_u[x];
                row_uv[x * 2 + 1] = row_v[x];
            }
        }
    } else {
        let du_stride = (*dst).linesize[1] as usize;
        let dv_stride = (*dst).linesize[2] as usize;
        let du = std::slice::from_raw_parts_mut((*dst).data[1], du_stride * (dh / 2));
        let dv = std::slice::from_raw_parts_mut((*dst).data[2], dv_stride * (dh / 2));
        rotate_plane(su, su_stride, sw / 2, sh / 2, du, du_stride, rot_cw);
        rotate_plane(sv, sv_stride, sw / 2, sh / 2, dv, dv_stride, rot_cw);
    }
}

// ---------------- Video Probing (In-Memory Direct from Blob) ----------------

pub fn probe_blob_video(blob_path: &Path, header: BlobHeader) -> VaultResult<ProbedVideoInfo> {
    let plaintext_len = header.plaintext_len;
    let cancel = Arc::new(AtomicBool::new(false));
    let input = AvFormatInput::open(blob_path, header, cancel)?;

    unsafe {
        let v_idx = ff::av_find_best_stream(
            input.fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_VIDEO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );
        if v_idx < 0 {
            return Err(VaultError::InvalidInput(
                "未在文件中检测到视频流".to_string(),
            ));
        }

        let a_idx = ff::av_find_best_stream(
            input.fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_AUDIO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );

        let v_st = *(*input.fmt_ctx).streams.add(v_idx as usize);
        let v_par = (*v_st).codecpar;
        let raw_w = (*v_par).width.max(0) as u32;
        let raw_h = (*v_par).height.max(0) as u32;
        let rotation_cw = read_stream_rotation_cw(v_st);

        let (width, height) = if rotation_cw == 90 || rotation_cw == 270 {
            (raw_h, raw_w)
        } else {
            (raw_w, raw_h)
        };

        let mut duration_secs = if (*input.fmt_ctx).duration > 0 {
            (*input.fmt_ctx).duration as f64 / ff::AV_TIME_BASE as f64
        } else {
            0.0
        };
        if duration_secs <= 0.0 && (*v_st).duration > 0 && (*v_st).time_base.den > 0 {
            duration_secs = (*v_st).duration as f64
                * ((*v_st).time_base.num as f64 / (*v_st).time_base.den as f64);
        }
        if !duration_secs.is_finite() || duration_secs <= 0.0 {
            duration_secs = HLS_SEGMENT_SECS;
        }

        let avg_fr = (*v_st).avg_frame_rate;
        let r_fr = (*v_st).r_frame_rate;
        let raw_fps = if avg_fr.num > 0 && avg_fr.den > 0 {
            avg_fr.num as f64 / avg_fr.den as f64
        } else if r_fr.num > 0 && r_fr.den > 0 {
            r_fr.num as f64 / r_fr.den as f64
        } else {
            30.0
        };
        let fps = if raw_fps.is_finite() && (10.0..=120.0).contains(&raw_fps) {
            raw_fps.clamp(15.0, 60.0)
        } else {
            30.0
        };

        let start_time_secs =
            if (*v_st).start_time != ff::AV_NOPTS_VALUE && (*v_st).time_base.den > 0 {
                (*v_st).start_time as f64
                    * ((*v_st).time_base.num as f64 / (*v_st).time_base.den as f64)
            } else if (*input.fmt_ctx).start_time != ff::AV_NOPTS_VALUE {
                (*input.fmt_ctx).start_time as f64 / ff::AV_TIME_BASE as f64
            } else {
                0.0
            };
        let start_time_secs = if start_time_secs.is_finite() {
            start_time_secs
        } else {
            0.0
        };

        let codec_name_upper = |codec_id: ff::AVCodecID| -> Option<String> {
            let p = ff::avcodec_get_name(codec_id);
            if p.is_null() {
                return None;
            }
            let s = CStr::from_ptr(p)
                .to_string_lossy()
                .trim()
                .to_ascii_uppercase();
            if s.is_empty() || s == "NONE" {
                None
            } else {
                Some(s)
            }
        };
        let video_codec = codec_name_upper((*v_par).codec_id);
        let audio_codec = if a_idx >= 0 {
            let a_st = *(*input.fmt_ctx).streams.add(a_idx as usize);
            codec_name_upper((*(*a_st).codecpar).codec_id)
        } else {
            None
        };
        let bitrate_kbps = if (*input.fmt_ctx).bit_rate > 0 {
            Some(((*input.fmt_ctx).bit_rate / 1000) as u32)
        } else if duration_secs > 0.1 && plaintext_len > 0 {
            Some(((plaintext_len as f64 * 8.0 / duration_secs) / 1000.0).round() as u32)
        } else {
            None
        };

        Ok(ProbedVideoInfo {
            width,
            height,
            duration_secs,
            start_time_secs,
            fps,
            rotation_cw,
            has_audio: a_idx >= 0,
            video_codec,
            audio_codec,
            bitrate_kbps,
        })
    }
}

// ---------------- Bounded RAM LRU Segment Cache & Worker Manager ----------------

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SegmentKey {
    blob_id: String,
    profile_id: String,
    seg_idx: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    blob_id: String,
    profile_id: String,
}

struct SegmentLruCache {
    map: HashMap<SegmentKey, Bytes>,
    order: VecDeque<SegmentKey>,
    total_bytes: usize,
}

impl SegmentLruCache {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
        }
    }

    fn get(&mut self, key: &SegmentKey) -> Option<Bytes> {
        if let Some(data) = self.map.get(key).cloned() {
            // Bump recency
            if let Some(pos) = self.order.iter().position(|k| k == key) {
                self.order.remove(pos);
            }
            self.order.push_back(key.clone());
            Some(data)
        } else {
            None
        }
    }

    fn insert(&mut self, key: SegmentKey, data: Bytes) {
        let len = data.len();
        if let Some(old) = self.map.insert(key.clone(), data) {
            self.total_bytes = self.total_bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        self.total_bytes += len;
        self.order.push_back(key);

        while self.total_bytes > MAX_CACHE_BYTES && self.order.len() > 2 {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(removed) = self.map.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.len());
                }
            } else {
                break;
            }
        }
    }

    fn remove_blob(&mut self, blob_id: &str) -> usize {
        let mut freed = 0usize;
        self.order.retain(|k| {
            if k.blob_id == blob_id {
                if let Some(removed) = self.map.remove(k) {
                    freed += removed.len();
                    self.total_bytes = self.total_bytes.saturating_sub(removed.len());
                }
                false
            } else {
                true
            }
        });
        if self.map.is_empty() {
            self.map.shrink_to_fit();
            self.order.shrink_to_fit();
            self.total_bytes = 0;
        }
        freed
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.map.shrink_to_fit();
        self.order.shrink_to_fit();
        self.total_bytes = 0;
    }
}

struct ActiveWorker {
    id: u64,
    cancel: Arc<AtomicBool>,
    start_seg: Arc<AtomicU32>,
    current_seg: Arc<AtomicU32>,
    highest_requested: Arc<AtomicU32>,
    active_seek_seq: Arc<AtomicU64>,
    seek_cmd: Arc<Mutex<Option<u32>>>,
    finished: Arc<AtomicBool>,
    last_error: Arc<Mutex<Option<String>>>,
    wake_gate: Arc<(Mutex<u64>, Condvar)>,
    last_touched: Instant,
}

impl ActiveWorker {
    fn wake(&self) {
        let (lock, cvar) = &*self.wake_gate;
        if let Ok(mut g) = lock.lock() {
            *g = g.wrapping_add(1);
            cvar.notify_all();
        }
    }

    fn cancel_and_wake(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        self.wake();
    }

    fn nudge(&self, requested_seg: u32) {
        let mut prev = self.highest_requested.load(Ordering::Relaxed);
        while requested_seg > prev {
            match self.highest_requested.compare_exchange_weak(
                prev,
                requested_seg,
                Ordering::SeqCst,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(cur) => prev = cur,
            }
        }
        self.wake();
    }

    /// Requests an in-place hot seek on this running worker, reusing its open container,
    /// decoders, and HOT hardware NVENC GPU session with zero cold-start penalty!
    fn request_hot_seek(&self, target_seg: u32) -> u64 {
        let new_seq = self.active_seek_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.start_seg.store(target_seg, Ordering::SeqCst);
        self.current_seg.store(target_seg, Ordering::SeqCst);
        self.highest_requested.store(target_seg, Ordering::SeqCst);
        if let Ok(mut cmd) = self.seek_cmd.lock() {
            *cmd = Some(target_seg);
        }
        self.wake();
        new_seq
    }
}

struct TranscodeShared {
    generation: AtomicU64,
    next_worker_id: AtomicU64,
    probe_cache: RwLock<HashMap<String, ProbedVideoInfo>>,
    cache: Mutex<SegmentLruCache>,
    workers: Mutex<HashMap<SessionKey, ActiveWorker>>,
    segment_notify: Notify,
}

pub struct TranscodeManager {
    shared: Arc<TranscodeShared>,
}

impl Default for TranscodeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl TranscodeManager {
    pub fn new() -> Self {
        init_ffmpeg_logging();
        Self {
            shared: Arc::new(TranscodeShared {
                generation: AtomicU64::new(1),
                next_worker_id: AtomicU64::new(1),
                probe_cache: RwLock::new(HashMap::new()),
                cache: Mutex::new(SegmentLruCache::new()),
                workers: Mutex::new(HashMap::new()),
                segment_notify: Notify::new(),
            }),
        }
    }

    /// Cancels ALL active transcode workers immediately and wipes all cached HLS segments & probes from RAM.
    pub fn clear_all(&self) {
        self.shared.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut workers) = self.shared.workers.lock() {
            for (_, w) in workers.drain() {
                w.cancel_and_wake();
            }
        }
        if let Ok(mut cache) = self.shared.cache.lock() {
            cache.clear();
        }
        if let Ok(mut probes) = self.shared.probe_cache.write() {
            probes.clear();
        }
        self.shared.segment_notify.notify_waiters();
    }

    /// Immediately stops active transcode worker(s) and frees all cached HLS segments for a video
    /// when the user closes the video preview or switches to another file (zero lingering RAM!).
    pub fn release_blob(&self, blob_id: &str) -> usize {
        if let Ok(mut workers) = self.shared.workers.lock() {
            let matching: Vec<SessionKey> = workers
                .iter()
                .filter(|(k, w)| k.blob_id == blob_id || w.finished.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
                .collect();
            for k in matching {
                if let Some(w) = workers.remove(&k) {
                    w.cancel_and_wake();
                }
            }
        }
        let freed = self
            .shared
            .cache
            .lock()
            .map(|mut c| c.remove_blob(blob_id))
            .unwrap_or(0);
        self.shared.segment_notify.notify_waiters();
        freed
    }

    /// Returns total currently cached transcoded HLS segment bytes in RAM.
    pub fn cached_bytes(&self) -> usize {
        self.shared.cache.lock().map(|c| c.total_bytes).unwrap_or(0)
    }

    pub async fn probe_video(
        &self,
        blob_id: &str,
        blob_path: PathBuf,
        header: BlobHeader,
    ) -> VaultResult<ProbedVideoInfo> {
        if let Some(cached) = self
            .shared
            .probe_cache
            .read()
            .unwrap()
            .get(blob_id)
            .cloned()
        {
            return Ok(cached);
        }
        let probed = tokio::task::spawn_blocking(move || probe_blob_video(&blob_path, header))
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;
        self.shared
            .probe_cache
            .write()
            .unwrap()
            .insert(blob_id.to_string(), probed.clone());
        Ok(probed)
    }

    pub async fn get_qualities(
        &self,
        blob_id: &str,
        blob_path: PathBuf,
        header: BlobHeader,
    ) -> VaultResult<VideoQualitiesResponse> {
        let info = self.probe_video(blob_id, blob_path, header).await?;
        let encoder = tokio::task::spawn_blocking(detect_best_h264_encoder)
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))?;
        let options = build_quality_options(info.width, info.height);
        Ok(VideoQualitiesResponse {
            width: info.width,
            height: info.height,
            duration_secs: info.duration_secs,
            encoder: encoder.to_string(),
            source_fps: Some((info.fps * 100.0).round() / 100.0),
            source_video_codec: info.video_codec,
            source_audio_codec: info.audio_codec,
            source_bitrate_kbps: info.bitrate_kbps,
            options,
        })
    }

    pub async fn build_hls_playlist(
        &self,
        blob_id: &str,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: &str,
        ticket: Option<&str>,
    ) -> VaultResult<String> {
        let tier = find_tier_spec(profile_id)
            .ok_or_else(|| VaultError::InvalidInput(format!("不支持的清晰度档位: {profile_id}")))?;
        let info = self.probe_video(blob_id, blob_path, header).await?;
        let short_side = info.width.min(info.height);
        if short_side <= tier.short_side {
            return Err(VaultError::InvalidInput(format!(
                "目标清晰度 {} 不低于视频原始分辨率 ({}P)，请直接选择原画",
                tier.label, short_side
            )));
        }
        Ok(info.build_vod_m3u8(ticket))
    }

    pub async fn get_hls_segment(
        &self,
        blob_id: String,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: String,
        seg_idx: u32,
    ) -> VaultResult<Bytes> {
        let (bytes, _, _) = self
            .get_hls_segment_with_meta(blob_id, blob_path, header, profile_id, seg_idx)
            .await?;
        Ok(bytes)
    }

    pub async fn get_hls_segment_with_meta(
        &self,
        blob_id: String,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: String,
        seg_idx: u32,
    ) -> VaultResult<(Bytes, bool, &'static str)> {
        let tier = find_tier_spec(&profile_id)
            .ok_or_else(|| VaultError::InvalidInput(format!("不支持的清晰度档位: {profile_id}")))?;
        let info = self
            .probe_video(&blob_id, blob_path.clone(), header.clone())
            .await?;
        let short_side = info.width.min(info.height);
        if short_side <= tier.short_side {
            return Err(VaultError::InvalidInput(format!(
                "目标清晰度 {} 不低于原始分辨率 ({}P)",
                tier.label, short_side
            )));
        }
        let total_segs = info.total_segments();
        if seg_idx >= total_segs {
            return Err(VaultError::NotFound(format!(
                "分片 seg_{seg_idx}.ts 超出范围"
            )));
        }

        let seg_key = SegmentKey {
            blob_id: blob_id.clone(),
            profile_id: profile_id.clone(),
            seg_idx,
        };
        let active_enc = BEST_ENCODER
            .get()
            .map(|c| c.name)
            .unwrap_or_else(detect_best_h264_encoder);

        // Fast path: already in RAM LRU cache!
        if let Some(hit) = self.shared.cache.lock().unwrap().get(&seg_key) {
            // Also nudge any matching active worker so read-ahead keeps rolling smoothly!
            let sess_key = SessionKey {
                blob_id: blob_id.clone(),
                profile_id: profile_id.clone(),
            };
            if let Ok(mut workers) = self.shared.workers.lock() {
                if let Some(w) = workers.get_mut(&sess_key) {
                    w.last_touched = Instant::now();
                    w.nudge(seg_idx);
                }
            }
            return Ok((hit, true, active_enc));
        }

        let gen = self.shared.generation.load(Ordering::SeqCst);
        let (worker_id, my_seek_seq) = self.ensure_worker_for_segment(
            blob_id.clone(),
            blob_path,
            header,
            info,
            tier,
            seg_idx,
            gen,
        );

        let deadline = Instant::now() + SEGMENT_WAIT_TIMEOUT;
        loop {
            // Register notify BEFORE checking cache to avoid missed wakeups
            let notified = self.shared.segment_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            if self.shared.generation.load(Ordering::SeqCst) != gen {
                return Err(VaultError::Locked);
            }

            if let Some(hit) = self.shared.cache.lock().unwrap().get(&seg_key) {
                return Ok((hit, false, active_enc));
            }

            // Check if our worker finished, was hot-seeked elsewhere, or errored out
            {
                let workers = self.shared.workers.lock().unwrap();
                let sess_key = SessionKey {
                    blob_id: blob_id.clone(),
                    profile_id: profile_id.clone(),
                };
                match workers.get(&sess_key) {
                    Some(w) if w.id == worker_id => {
                        if w.active_seek_seq.load(Ordering::SeqCst) != my_seek_seq {
                            if let Some(hit) = self.shared.cache.lock().unwrap().get(&seg_key) {
                                return Ok((hit, false, active_enc));
                            }
                            return Err(VaultError::Internal("转码任务已被新跳转中断".to_string()));
                        }
                        if w.finished.load(Ordering::SeqCst) {
                            if let Some(err) = w.last_error.lock().unwrap().clone() {
                                return Err(VaultError::Internal(err));
                            }
                            // Re-check cache one last time in case segment was published right before finished=true
                            if let Some(hit) = self.shared.cache.lock().unwrap().get(&seg_key) {
                                return Ok((hit, false, active_enc));
                            }
                            return Err(VaultError::NotFound(format!(
                                "分片 seg_{seg_idx}.ts 未产出有效帧"
                            )));
                        }
                    }
                    _ => {
                        // Worker was superseded or evicted; re-check cache once
                        if let Some(hit) = self.shared.cache.lock().unwrap().get(&seg_key) {
                            return Ok((hit, false, active_enc));
                        }
                        return Err(VaultError::Internal("转码任务已被新跳转中断".to_string()));
                    }
                }
            }

            let now = Instant::now();
            if now >= deadline {
                return Err(VaultError::Internal("实时转码分片超时".to_string()));
            }
            let remaining = (deadline - now).min(Duration::from_millis(500));
            let _ = tokio::time::timeout(remaining, notified).await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure_worker_for_segment(
        &self,
        blob_id: String,
        blob_path: PathBuf,
        header: BlobHeader,
        info: ProbedVideoInfo,
        tier: QualityTierSpec,
        seg_idx: u32,
        gen: u64,
    ) -> (u64, u64) {
        let sess_key = SessionKey {
            blob_id: blob_id.clone(),
            profile_id: tier.id.to_string(),
        };
        let mut workers = self.shared.workers.lock().unwrap();

        // Prune already-finished workers first so stale entries never linger
        workers.retain(|_, w| !w.finished.load(Ordering::Relaxed));

        // Reuse active worker: sequential nudge OR instant IN-PLACE HOT SEEK (reusing hot NVENC GPU session!)
        if let Some(w) = workers.get_mut(&sess_key) {
            let alive = !w.finished.load(Ordering::SeqCst) && !w.cancel.load(Ordering::SeqCst);
            if alive {
                let cur = w.current_seg.load(Ordering::SeqCst);
                let s_seg = w.start_seg.load(Ordering::SeqCst);
                if seg_idx >= s_seg && seg_idx >= cur && seg_idx <= cur + 6 {
                    w.last_touched = Instant::now();
                    w.nudge(seg_idx);
                    return (w.id, w.active_seek_seq.load(Ordering::SeqCst));
                }
                // User scrubbed to a different position -> hot seek in-place without recreating NVENC!
                w.last_touched = Instant::now();
                let wid = w.id;
                let new_seq = w.request_hot_seek(seg_idx);
                drop(workers);
                self.shared.segment_notify.notify_waiters();
                return (wid, new_seq);
            }
            w.cancel_and_wake();
        }
        workers.remove(&sess_key);

        // Cancel any stale workers encoding OTHER profiles of the same blob immediately so GPU/CPU
        // sessions are freed right away when the user switches quality tiers!
        let stale_same_blob: Vec<SessionKey> = workers
            .keys()
            .filter(|k| k.blob_id == blob_id && k.profile_id != tier.id)
            .cloned()
            .collect();
        for k in stale_same_blob {
            if let Some(old) = workers.remove(&k) {
                old.cancel_and_wake();
            }
        }

        // Enforce MAX_ACTIVE_WORKERS cap by cancelling the oldest idle/other worker
        while workers.len() >= MAX_ACTIVE_WORKERS {
            if let Some(oldest_key) = workers
                .iter()
                .min_by_key(|(_, w)| w.last_touched)
                .map(|(k, _)| k.clone())
            {
                if let Some(old) = workers.remove(&oldest_key) {
                    old.cancel_and_wake();
                }
            } else {
                break;
            }
        }

        let worker_id = self.shared.next_worker_id.fetch_add(1, Ordering::SeqCst);
        let cancel = Arc::new(AtomicBool::new(false));
        let start_seg_atomic = Arc::new(AtomicU32::new(seg_idx));
        let current_seg = Arc::new(AtomicU32::new(seg_idx));
        let highest_requested = Arc::new(AtomicU32::new(seg_idx));
        let active_seek_seq = Arc::new(AtomicU64::new(1));
        let seek_cmd = Arc::new(Mutex::new(None));
        let finished = Arc::new(AtomicBool::new(false));
        let last_error = Arc::new(Mutex::new(None));
        let wake_gate = Arc::new((Mutex::new(0u64), Condvar::new()));

        workers.insert(
            sess_key.clone(),
            ActiveWorker {
                id: worker_id,
                cancel: Arc::clone(&cancel),
                start_seg: Arc::clone(&start_seg_atomic),
                current_seg: Arc::clone(&current_seg),
                highest_requested: Arc::clone(&highest_requested),
                active_seek_seq: Arc::clone(&active_seek_seq),
                seek_cmd: Arc::clone(&seek_cmd),
                finished: Arc::clone(&finished),
                last_error: Arc::clone(&last_error),
                wake_gate: Arc::clone(&wake_gate),
                last_touched: Instant::now(),
            },
        );
        drop(workers);

        let shared = Arc::clone(&self.shared);
        tokio::task::spawn_blocking(move || {
            let res = run_transcode_worker(
                Arc::clone(&shared),
                blob_id,
                blob_path,
                header,
                info,
                tier,
                seg_idx,
                gen,
                Arc::clone(&cancel),
                Arc::clone(&current_seg),
                Arc::clone(&highest_requested),
                Arc::clone(&seek_cmd),
                Arc::clone(&wake_gate),
            );
            if let Err(e) = res {
                if !cancel.load(Ordering::SeqCst) {
                    tracing::warn!("Transcode worker error: {e}");
                    if let Ok(mut guard) = last_error.lock() {
                        *guard = Some(e.to_string());
                    }
                }
            }
            finished.store(true, Ordering::SeqCst);
            shared.segment_notify.notify_waiters();
        });

        (worker_id, 1)
    }
}

// ---------------- Core Continuous FFmpeg Transcode Pipeline ----------------

struct PendingAudioPkt {
    pkt: AvPacketBox,
    pts_90k: i64,
}

unsafe fn open_h264_encoder_with_fallback(
    width: u32,
    height: u32,
    fps: f64,
    tier: QualityTierSpec,
    src_dec_ctx: *const ff::AVCodecContext,
) -> VaultResult<(AvCodecCtx, EncoderChoice)> {
    let best = detect_best_encoder_choice();
    let mut try_order = vec![best];
    // If HQ NVENC fails on an unusual resolution/session cap, also allow NVENC compat + CPU HQ fallback
    if best.name == "h264_nvenc" && best.hq_perceptual {
        try_order.push(EncoderChoice {
            name: "h264_nvenc",
            pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
            is_hw: true,
            max_b_frames: 0,
            hq_perceptual: false,
        });
    }
    let cpu_fallback = EncoderChoice {
        name: "libx264",
        pix_fmt: ff::AVPixelFormat::AV_PIX_FMT_YUV420P,
        is_hw: false,
        max_b_frames: 2,
        hq_perceptual: true,
    };
    if best.name != "libx264" {
        try_order.push(cpu_fallback);
    }

    // Preserve accurate source color space metadata when valid; otherwise default to standard BT.709
    let src_pri = (*src_dec_ctx).color_primaries;
    let src_trc = (*src_dec_ctx).color_trc;
    let src_spc = (*src_dec_ctx).colorspace;
    let out_pri = if src_pri != ff::AVColorPrimaries::AVCOL_PRI_UNSPECIFIED
        && src_pri != ff::AVColorPrimaries::AVCOL_PRI_RESERVED
    {
        src_pri
    } else {
        ff::AVColorPrimaries::AVCOL_PRI_BT709
    };
    let out_trc = if src_trc != ff::AVColorTransferCharacteristic::AVCOL_TRC_UNSPECIFIED
        && src_trc != ff::AVColorTransferCharacteristic::AVCOL_TRC_RESERVED
    {
        src_trc
    } else {
        ff::AVColorTransferCharacteristic::AVCOL_TRC_BT709
    };
    let out_spc = if src_spc != ff::AVColorSpace::AVCOL_SPC_UNSPECIFIED
        && src_spc != ff::AVColorSpace::AVCOL_SPC_RESERVED
    {
        src_spc
    } else {
        ff::AVColorSpace::AVCOL_SPC_BT709
    };

    let mut last_err = String::new();
    for choice in try_order {
        let cname = cstr_ok(choice.name);
        let codec = ff::avcodec_find_encoder_by_name(cname.as_ptr());
        if codec.is_null() {
            last_err = format!("找不到编码器 {}", choice.name);
            continue;
        }
        let ctx_raw = ff::avcodec_alloc_context3(codec);
        if ctx_raw.is_null() {
            last_err = "avcodec_alloc_context3 失败".to_string();
            continue;
        }
        let ctx = AvCodecCtx(ctx_raw);
        let fps_int = fps.round().clamp(15.0, 60.0) as c_int;
        (*ctx.0).width = width as c_int;
        (*ctx.0).height = height as c_int;
        (*ctx.0).pix_fmt = choice.pix_fmt;
        // 90 kHz native MPEG-TS clock -> handles VFR mobile recordings cleanly with zero desync
        (*ctx.0).time_base = ff::AVRational {
            num: 1,
            den: 90_000,
        };
        (*ctx.0).framerate = ff::AVRational {
            num: fps_int,
            den: 1,
        };
        // Content-adaptive quality-first VBR: NVENC uses bit_rate=0 + cq + rc_max_rate VBV ceiling
        if choice.name == "h264_nvenc" {
            (*ctx.0).bit_rate = 0;
        } else {
            (*ctx.0).bit_rate = (tier.video_bitrate_kbps as i64) * 1000;
        }
        (*ctx.0).rc_max_rate = (tier.max_video_bitrate_kbps as i64) * 1000;
        (*ctx.0).rc_buffer_size = (tier.max_video_bitrate_kbps as c_int) * 2000;
        (*ctx.0).gop_size = (fps_int as f64 * HLS_SEGMENT_SECS).round().max(30.0) as c_int;
        (*ctx.0).max_b_frames = choice.max_b_frames;
        (*ctx.0).color_primaries = out_pri;
        (*ctx.0).color_trc = out_trc;
        (*ctx.0).colorspace = out_spc;
        (*ctx.0).color_range = ff::AVColorRange::AVCOL_RANGE_MPEG;
        (*ctx.0).thread_count = 0; // auto threads
                                   // Do NOT set AV_CODEC_FLAG_GLOBAL_HEADER so Annex-B SPS/PPS is emitted on every IDR keyframe for MPEG-TS!

        let mut opts: *mut ff::AVDictionary = ptr::null_mut();
        apply_encoder_options(choice, tier, &mut opts);

        let ret = ff::avcodec_open2(ctx.0, codec, &mut opts);
        ff::av_dict_free(&mut opts);
        if ret >= 0 {
            return Ok((ctx, choice));
        }
        last_err = format!("打开编码器 {} 失败: {}", choice.name, ff_err_string(ret));
    }

    Err(VaultError::Internal(last_err))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerFlow {
    Continue,
    HotSeek,
    Stop,
}

struct PipelineState {
    origin_sec: f64,
    start_seg: u32,
    start_sec: f64,
    start_pts_90k: i64,
    preroll_tol: f64,
    in_preroll: bool,
    cur_seg: u32,
    next_boundary_90k: i64,
    next_keyframe_req_90k: i64,
    last_v_pts_90k: Option<i64>,
    last_v_out_dts_90k: Option<i64>,
    cur_seg_has_video: bool,
    // Monotonic encoder PTS shifting so hot NVENC / libx264 NEVER sees backwards PTS on backward seeks!
    enc_pts_shift_90k: i64,
    min_valid_enc_pts_90k: i64,
    last_enc_pts_fed_90k: i64,
    // Audio transcoder / passthrough state
    audio_next_sample_pts: i64,
    audio_pts_anchored: bool,
    last_audio_pts_90k: Option<i64>,
    a_enc_sample_shift: i64,
    a_min_valid_enc_pts_90k: i64,
    last_a_sample_fed: i64,
    cur_muxer: Option<MemTsMuxer>,
    pending_audio: VecDeque<PendingAudioPkt>,
}

#[allow(clippy::too_many_arguments)]
fn run_transcode_worker(
    shared: Arc<TranscodeShared>,
    blob_id: String,
    blob_path: PathBuf,
    header: BlobHeader,
    info: ProbedVideoInfo,
    tier: QualityTierSpec,
    initial_start_seg: u32,
    gen: u64,
    cancel: Arc<AtomicBool>,
    current_seg_atomic: Arc<AtomicU32>,
    highest_requested: Arc<AtomicU32>,
    seek_cmd: Arc<Mutex<Option<u32>>>,
    wake_gate: Arc<(Mutex<u64>, Condvar)>,
) -> VaultResult<()> {
    let is_cancelled =
        || cancel.load(Ordering::Relaxed) || shared.generation.load(Ordering::Relaxed) != gen;
    let has_pending_seek = || seek_cmd.lock().map(|g| g.is_some()).unwrap_or(false);

    let input = AvFormatInput::open(&blob_path, header, Arc::clone(&cancel))?;
    let total_segs = info.total_segments();
    let (target_w, target_h) = compute_scaled_dimensions(info.width, info.height, tier.short_side);

    unsafe {
        // 1. Locate best video & optional audio streams
        let v_stream_idx = ff::av_find_best_stream(
            input.fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_VIDEO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );
        if v_stream_idx < 0 {
            return Err(VaultError::Internal("未找到视频流".to_string()));
        }
        let a_stream_idx = ff::av_find_best_stream(
            input.fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_AUDIO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );

        let v_in_st = *(*input.fmt_ctx).streams.add(v_stream_idx as usize);
        let v_in_tb = (*v_in_st).time_base;
        let v_dec_codec = ff::avcodec_find_decoder((*(*v_in_st).codecpar).codec_id);
        if v_dec_codec.is_null() {
            return Err(VaultError::Internal("找不到对应的视频解码器".to_string()));
        }
        let v_dec = AvCodecCtx(ff::avcodec_alloc_context3(v_dec_codec));
        if v_dec.0.is_null() {
            return Err(VaultError::Internal("视频解码器上下文分配失败".to_string()));
        }
        let ret = ff::avcodec_parameters_to_context(v_dec.0, (*v_in_st).codecpar);
        if ret < 0 {
            return Err(VaultError::Internal(ff_err_string(ret)));
        }
        // Cap software decoder frame-level thread pool to <= 4 threads: still far faster than
        // realtime on 1080p/4K while cutting multi-core YUV reference-frame pool RAM by 60-75%!
        let dec_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 4) as c_int;
        (*v_dec.0).thread_count = dec_threads;
        let ret = ff::avcodec_open2(v_dec.0, v_dec_codec, ptr::null_mut());
        if ret < 0 {
            return Err(VaultError::Internal(format!(
                "打开视频解码器失败: {}",
                ff_err_string(ret)
            )));
        }

        // Audio setup: prefer ZERO-COST AAC passthrough for standard mono/stereo AAC <= 256 kbps;
        // otherwise decode -> resample -> re-encode stereo AAC.
        let mut a_in_tb = ff::AVRational {
            num: 1,
            den: 48_000,
        };
        let mut audio_passthrough = false;
        let mut audio_mux_src = AudioMuxSource::None;
        let mut a_dec_opt: Option<AvCodecCtx> = None;
        let mut a_enc_opt: Option<AvCodecCtx> = None;
        let mut swr_opt: Option<SwrCtxBox> = None;
        let mut fifo_opt: Option<AudioFifoBox> = None;

        if a_stream_idx >= 0 {
            let a_in_st = *(*input.fmt_ctx).streams.add(a_stream_idx as usize);
            let a_in_par = (*a_in_st).codecpar;
            a_in_tb = (*a_in_st).time_base;

            let can_passthrough_aac = !a_in_par.is_null()
                && (*a_in_par).codec_id == ff::AVCodecID::AV_CODEC_ID_AAC
                && (*a_in_par).ch_layout.nb_channels >= 1
                && (*a_in_par).ch_layout.nb_channels <= 2
                && (*a_in_par).sample_rate >= 22_050
                && (*a_in_par).sample_rate <= 48_000
                && (*a_in_par).bit_rate <= 256_000;

            if can_passthrough_aac {
                audio_passthrough = true;
                audio_mux_src = AudioMuxSource::Passthrough(a_in_par as *const _);
            } else {
                let a_dec_codec = ff::avcodec_find_decoder((*a_in_par).codec_id);
                let a_enc_codec = ff::avcodec_find_encoder(ff::AVCodecID::AV_CODEC_ID_AAC);
                if !a_dec_codec.is_null() && !a_enc_codec.is_null() {
                    let a_dec = AvCodecCtx(ff::avcodec_alloc_context3(a_dec_codec));
                    if !a_dec.0.is_null()
                        && ff::avcodec_parameters_to_context(a_dec.0, a_in_par) >= 0
                        && ff::avcodec_open2(a_dec.0, a_dec_codec, ptr::null_mut()) >= 0
                    {
                        let a_enc = AvCodecCtx(ff::avcodec_alloc_context3(a_enc_codec));
                        if !a_enc.0.is_null() {
                            ff::av_channel_layout_default(&mut (*a_enc.0).ch_layout, 2);
                            (*a_enc.0).sample_rate = 48_000;
                            (*a_enc.0).sample_fmt = ff::AVSampleFormat::AV_SAMPLE_FMT_FLTP;
                            (*a_enc.0).bit_rate = (tier.audio_bitrate_kbps as i64) * 1000;
                            (*a_enc.0).time_base = ff::AVRational {
                                num: 1,
                                den: 48_000,
                            };
                            if ff::avcodec_open2(a_enc.0, a_enc_codec, ptr::null_mut()) >= 0 {
                                let mut swr_raw: *mut ff::SwrContext = ptr::null_mut();
                                let swr_ret = ff::swr_alloc_set_opts2(
                                    &mut swr_raw,
                                    &(*a_enc.0).ch_layout,
                                    (*a_enc.0).sample_fmt,
                                    (*a_enc.0).sample_rate,
                                    &(*a_dec.0).ch_layout,
                                    (*a_dec.0).sample_fmt,
                                    (*a_dec.0).sample_rate,
                                    0,
                                    ptr::null_mut(),
                                );
                                if swr_ret >= 0 && !swr_raw.is_null() && ff::swr_init(swr_raw) >= 0
                                {
                                    let fifo_raw =
                                        ff::av_audio_fifo_alloc((*a_enc.0).sample_fmt, 2, 2048);
                                    if !fifo_raw.is_null() {
                                        audio_mux_src =
                                            AudioMuxSource::Encoder(a_enc.0 as *const _);
                                        a_dec_opt = Some(a_dec);
                                        a_enc_opt = Some(a_enc);
                                        swr_opt = Some(SwrCtxBox(swr_raw));
                                        fifo_opt = Some(AudioFifoBox(fifo_raw));
                                    } else {
                                        ff::swr_free(&mut swr_raw);
                                    }
                                } else if !swr_raw.is_null() {
                                    ff::swr_free(&mut swr_raw);
                                }
                            }
                        }
                    }
                }
            }
        }

        // 2. Open H.264 video encoder ONCE (kept HOT across all in-place seeks!)
        let (v_enc, enc_choice) =
            open_h264_encoder_with_fallback(target_w, target_h, info.fps, tier, v_dec.0)?;

        // 3. Prepare SwsContext + reusable working frames ONCE
        let (pre_rot_w, pre_rot_h) = if info.rotation_cw == 90 || info.rotation_cw == 270 {
            (target_h, target_w)
        } else {
            (target_w, target_h)
        };
        let sws_dst_fmt = if info.rotation_cw == 0 {
            enc_choice.pix_fmt
        } else {
            ff::AVPixelFormat::AV_PIX_FMT_YUV420P
        };

        let mut sws_ctx: Option<SwsCtxBox> = None;
        let mut sws_src_sig: (c_int, c_int, ff::AVPixelFormat) =
            (0, 0, ff::AVPixelFormat::AV_PIX_FMT_NONE);

        let dec_frame = AvFrameBox::new()?;
        let scaled_frame = AvFrameBox::new()?;
        (*scaled_frame.0).format = sws_dst_fmt as c_int;
        (*scaled_frame.0).width = pre_rot_w as c_int;
        (*scaled_frame.0).height = pre_rot_h as c_int;
        if ff::av_frame_get_buffer(scaled_frame.0, 32) < 0 {
            return Err(VaultError::Internal("缩放帧缓冲分配失败".to_string()));
        }

        let rotated_frame_opt = if info.rotation_cw != 0 {
            let rf = AvFrameBox::new()?;
            (*rf.0).format = enc_choice.pix_fmt as c_int;
            (*rf.0).width = target_w as c_int;
            (*rf.0).height = target_h as c_int;
            if ff::av_frame_get_buffer(rf.0, 32) < 0 {
                return Err(VaultError::Internal("旋转帧缓冲分配失败".to_string()));
            }
            Some(rf)
        } else {
            None
        };

        let in_pkt = AvPacketBox::new()?;
        let out_pkt = AvPacketBox::new()?;

        let a_initial_padding: i64 = a_enc_opt
            .as_ref()
            .map(|c| (*c.0).initial_padding.max(0) as i64)
            .unwrap_or(0);
        let audio_offset_samples = (TS_PTS_OFFSET_SECS * 48_000.0).round() as i64;

        // 4. Initialize mutable pipeline state + seek helper
        let init_start_sec = initial_start_seg as f64 * HLS_SEGMENT_SECS;
        let init_start_pts_90k = (init_start_sec * 90_000.0).round() as i64 + TS_PTS_OFFSET_90K;
        let init_next_boundary = ((initial_start_seg + 1) as f64 * HLS_SEGMENT_SECS * 90_000.0)
            .round() as i64
            + TS_PTS_OFFSET_90K;
        let mut st = PipelineState {
            origin_sec: info.start_time_secs,
            start_seg: initial_start_seg,
            start_sec: init_start_sec,
            start_pts_90k: init_start_pts_90k,
            preroll_tol: if initial_start_seg + 1 == total_segs {
                0.25
            } else {
                0.02
            },
            in_preroll: initial_start_seg > 0,
            cur_seg: initial_start_seg,
            next_boundary_90k: init_next_boundary,
            next_keyframe_req_90k: init_next_boundary,
            last_v_pts_90k: None,
            last_v_out_dts_90k: None,
            cur_seg_has_video: false,
            enc_pts_shift_90k: 0,
            min_valid_enc_pts_90k: 0,
            last_enc_pts_fed_90k: 0,
            audio_next_sample_pts: (init_start_sec * 48_000.0).round() as i64
                + audio_offset_samples
                + a_initial_padding,
            audio_pts_anchored: false,
            last_audio_pts_90k: None,
            a_enc_sample_shift: 0,
            a_min_valid_enc_pts_90k: 0,
            last_a_sample_fed: 0,
            cur_muxer: Some(MemTsMuxer::new(v_enc.0 as *const _, audio_mux_src)?),
            pending_audio: VecDeque::new(),
        };
        current_seg_atomic.store(st.cur_seg, Ordering::SeqCst);

        let v_dec_ptr = v_dec.0;
        let set_vdec_skip = |mode: ff::AVDiscard| {
            let p = v_dec_ptr;
            (*p).skip_frame = mode;
        };
        let seek_container = |target_seg: u32, origin_sec: f64| {
            let target_sec = target_seg as f64 * HLS_SEGMENT_SECS;
            let seek_sec = (target_sec + origin_sec).max(0.0);
            let seek_ts = (seek_sec * ff::AV_TIME_BASE as f64) as i64;
            let sret = ff::av_seek_frame(
                input.fmt_ctx,
                -1,
                seek_ts,
                ff::AVSEEK_FLAG_BACKWARD as c_int,
            );
            if sret < 0 && v_in_tb.num > 0 && v_in_tb.den > 0 {
                let v_seek_ts = (seek_sec * (v_in_tb.den as f64 / v_in_tb.num as f64)) as i64;
                let _ = ff::av_seek_frame(
                    input.fmt_ctx,
                    v_stream_idx,
                    v_seek_ts,
                    ff::AVSEEK_FLAG_BACKWARD as c_int,
                );
            }
            ff::avcodec_flush_buffers(v_dec_ptr);
            // Skip non-reference B-frames during seek pre-roll (2-3x faster chase on long-GOP movies!)
            set_vdec_skip(if target_seg > 0 {
                ff::AVDiscard::AVDISCARD_NONREF
            } else {
                ff::AVDiscard::AVDISCARD_DEFAULT
            });
            if let Some(ref ad) = a_dec_opt {
                ff::avcodec_flush_buffers(ad.0);
            }
            if let Some(ref fifo) = fifo_opt {
                ff::av_audio_fifo_reset(fifo.0);
            }
        };

        if initial_start_seg > 0 {
            seek_container(initial_start_seg, st.origin_sec);
        }

        let perform_hot_seek = |st: &mut PipelineState, target_seg: u32| -> VaultResult<()> {
            st.cur_muxer = None;
            st.pending_audio.clear();

            let target_sec = target_seg as f64 * HLS_SEGMENT_SECS;
            let target_pts_90k = (target_sec * 90_000.0).round() as i64 + TS_PTS_OFFSET_90K;
            let target_next_boundary = ((target_seg + 1) as f64 * HLS_SEGMENT_SECS * 90_000.0)
                .round() as i64
                + TS_PTS_OFFSET_90K;

            // Keep encoder input PTS strictly monotonic across arbitrary forward/backward seeks
            // so the HOT h264_nvenc / libx264 session NEVER needs to be destroyed or recreated!
            let next_safe_enc_pts = st.last_enc_pts_fed_90k + 90_000;
            st.enc_pts_shift_90k = next_safe_enc_pts - target_pts_90k;
            st.min_valid_enc_pts_90k = next_safe_enc_pts;

            let target_a_sample =
                (target_sec * 48_000.0).round() as i64 + audio_offset_samples + a_initial_padding;
            let next_safe_a_sample = st.last_a_sample_fed + 48_000;
            st.a_enc_sample_shift = next_safe_a_sample - target_a_sample;
            st.a_min_valid_enc_pts_90k =
                ((next_safe_a_sample.saturating_sub(a_initial_padding)) as i128 * 90_000 / 48_000)
                    as i64;

            st.start_seg = target_seg;
            st.start_sec = target_sec;
            st.start_pts_90k = target_pts_90k;
            st.preroll_tol = if target_seg + 1 == total_segs {
                0.25
            } else {
                0.02
            };
            st.in_preroll = target_seg > 0;
            st.cur_seg = target_seg;
            current_seg_atomic.store(target_seg, Ordering::SeqCst);
            st.next_boundary_90k = target_next_boundary;
            // Force the very first frame of the hot-seeked segment to be a clean closed-GOP IDR!
            st.next_keyframe_req_90k = target_pts_90k;
            st.last_v_pts_90k = None;
            st.last_v_out_dts_90k = None;
            st.cur_seg_has_video = false;
            st.audio_next_sample_pts = target_a_sample;
            st.audio_pts_anchored = false;
            st.last_audio_pts_90k = None;

            seek_container(target_seg, st.origin_sec);
            st.cur_muxer = Some(MemTsMuxer::new(v_enc.0 as *const _, audio_mux_src)?);
            Ok(())
        };

        let publish_segment = |seg_idx: u32, bytes: Bytes| {
            if shared.generation.load(Ordering::Relaxed) != gen {
                return;
            }
            let key = SegmentKey {
                blob_id: blob_id.clone(),
                profile_id: tier.id.to_string(),
                seg_idx,
            };
            shared.cache.lock().unwrap().insert(key, bytes);
            shared.segment_notify.notify_waiters();
        };

        let wait_backpressure = |next_seg: u32| -> WorkerFlow {
            let mut waited = Duration::ZERO;
            while !is_cancelled() {
                if has_pending_seek() {
                    return WorkerFlow::HotSeek;
                }
                if next_seg <= highest_requested.load(Ordering::Relaxed) + WORKER_READAHEAD_SEGS {
                    return WorkerFlow::Continue;
                }
                let (lock, cvar) = &*wake_gate;
                let guard = lock.lock().unwrap();
                let (_g, timeout_res) = cvar
                    .wait_timeout(guard, Duration::from_millis(200))
                    .unwrap();
                if timeout_res.timed_out() {
                    waited += Duration::from_millis(200);
                    if waited >= WORKER_IDLE_TIMEOUT {
                        return WorkerFlow::Stop; // Idle timeout: gracefully stop worker
                    }
                } else {
                    waited = Duration::ZERO;
                }
            }
            WorkerFlow::Stop
        };

        let flush_pending_audio_for_current = |muxer: &mut MemTsMuxer,
                                               pending_audio: &mut VecDeque<PendingAudioPkt>,
                                               cutoff_90k: Option<i64>|
         -> VaultResult<()> {
            let Some(a_out_idx) = muxer.audio_stream_idx else {
                pending_audio.clear();
                return Ok(());
            };
            let tb_90k = ff::AVRational {
                num: 1,
                den: 90_000,
            };
            while let Some(front) = pending_audio.front() {
                if let Some(cut) = cutoff_90k {
                    if front.pts_90k >= cut {
                        break;
                    }
                }
                let item = pending_audio.pop_front().unwrap();
                muxer.write_packet(item.pkt.0, tb_90k, a_out_idx)?;
                ff::av_packet_unref(item.pkt.0);
            }
            Ok(())
        };

        let drain_video_encoder = |v_enc_ctx: *mut ff::AVCodecContext,
                                   st: &mut PipelineState|
         -> VaultResult<WorkerFlow> {
            let tb_90k = ff::AVRational {
                num: 1,
                den: 90_000,
            };
            loop {
                let ret = ff::avcodec_receive_packet(v_enc_ctx, out_pkt.0);
                if is_eagain(ret) || is_eof(ret) {
                    return Ok(WorkerFlow::Continue);
                }
                if ret < 0 {
                    return Err(VaultError::Internal(format!(
                        "视频编码输出失败: {}",
                        ff_err_string(ret)
                    )));
                }

                let raw_enc_pts = if (*out_pkt.0).pts != ff::AV_NOPTS_VALUE {
                    (*out_pkt.0).pts
                } else if (*out_pkt.0).dts != ff::AV_NOPTS_VALUE {
                    (*out_pkt.0).dts
                } else {
                    st.min_valid_enc_pts_90k
                };
                let raw_enc_dts = if (*out_pkt.0).dts != ff::AV_NOPTS_VALUE {
                    (*out_pkt.0).dts
                } else {
                    raw_enc_pts
                };

                // Discard leftover lookahead/B-frame packets from before a hot seek!
                if raw_enc_pts < st.min_valid_enc_pts_90k {
                    ff::av_packet_unref(out_pkt.0);
                    continue;
                }

                let is_key = ((*out_pkt.0).flags & ff::AV_PKT_FLAG_KEY as c_int) != 0;
                // First packet of a freshly-seeked segment MUST be the forced IDR keyframe
                if !st.cur_seg_has_video && st.cur_seg == st.start_seg && !is_key {
                    ff::av_packet_unref(out_pkt.0);
                    continue;
                }

                // Unshift back to true stream 90 kHz timeline while preserving real B-frame DTS <= PTS
                let mut pkt_dts = raw_enc_dts - st.enc_pts_shift_90k;
                let mut pkt_pts = raw_enc_pts - st.enc_pts_shift_90k;
                if pkt_dts < 0 {
                    pkt_dts = 0;
                }
                if let Some(prev_dts) = st.last_v_out_dts_90k {
                    if pkt_dts <= prev_dts {
                        pkt_dts = prev_dts + 1;
                    }
                }
                if pkt_pts < pkt_dts {
                    pkt_pts = pkt_dts;
                }
                st.last_v_out_dts_90k = Some(pkt_dts);
                (*out_pkt.0).pts = pkt_pts;
                (*out_pkt.0).dts = pkt_dts;

                // Roll over into the next HLS segment right on the closed-GOP boundary IDR keyframe
                let should_rollover = st.cur_seg_has_video
                    && st.cur_seg + 1 < total_segs
                    && pkt_pts >= st.next_boundary_90k
                    && (is_key || pkt_pts >= st.next_boundary_90k + 90_000);

                if should_rollover {
                    if let Some(mut finished_muxer) = st.cur_muxer.take() {
                        flush_pending_audio_for_current(
                            &mut finished_muxer,
                            &mut st.pending_audio,
                            Some(pkt_pts),
                        )?;
                        let seg_bytes = finished_muxer.finish()?;
                        publish_segment(st.cur_seg, seg_bytes);
                    }
                    st.cur_seg += 1;
                    current_seg_atomic.store(st.cur_seg, Ordering::SeqCst);
                    st.next_boundary_90k = ((st.cur_seg + 1) as f64 * HLS_SEGMENT_SECS * 90_000.0)
                        .round() as i64
                        + TS_PTS_OFFSET_90K;
                    st.cur_seg_has_video = false;

                    match wait_backpressure(st.cur_seg) {
                        WorkerFlow::Continue => {}
                        other => {
                            ff::av_packet_unref(out_pkt.0);
                            return Ok(other);
                        }
                    }

                    st.cur_muxer = Some(MemTsMuxer::new(v_enc_ctx as *const _, audio_mux_src)?);
                }

                if let Some(ref mut muxer) = st.cur_muxer {
                    flush_pending_audio_for_current(muxer, &mut st.pending_audio, Some(pkt_dts))?;
                    let v_out_idx = muxer.video_stream_idx;
                    muxer.write_packet(out_pkt.0, tb_90k, v_out_idx)?;
                    st.cur_seg_has_video = true;
                }
                ff::av_packet_unref(out_pkt.0);
            }
        };

        let drain_audio_encoder =
            |a_enc_ctx: *mut ff::AVCodecContext, st: &mut PipelineState| -> VaultResult<()> {
                let a_tb = (*a_enc_ctx).time_base;
                let tb_90k = ff::AVRational {
                    num: 1,
                    den: 90_000,
                };
                let shift_90k = (st.a_enc_sample_shift as i128 * 90_000 / 48_000) as i64;
                loop {
                    let apkt = AvPacketBox::new()?;
                    let ret = ff::avcodec_receive_packet(a_enc_ctx, apkt.0);
                    if is_eagain(ret) || is_eof(ret) {
                        return Ok(());
                    }
                    if ret < 0 {
                        return Err(VaultError::Internal(format!(
                            "音频编码输出失败: {}",
                            ff_err_string(ret)
                        )));
                    }
                    ff::av_packet_rescale_ts(apkt.0, a_tb, tb_90k);
                    let raw_pts_90k = if (*apkt.0).pts != ff::AV_NOPTS_VALUE {
                        (*apkt.0).pts
                    } else {
                        (*apkt.0).dts
                    };
                    if raw_pts_90k < st.a_min_valid_enc_pts_90k {
                        ff::av_packet_unref(apkt.0);
                        continue;
                    }
                    let mut pts_90k = raw_pts_90k - shift_90k;
                    if pts_90k < 0 {
                        ff::av_packet_unref(apkt.0);
                        continue;
                    }
                    if let Some(prev) = st.last_audio_pts_90k {
                        if pts_90k <= prev {
                            pts_90k = prev + 1_920; // 1024 samples @ 48kHz = 1920 ticks @ 90kHz
                        }
                    }
                    st.last_audio_pts_90k = Some(pts_90k);
                    (*apkt.0).pts = pts_90k;
                    (*apkt.0).dts = pts_90k;
                    st.pending_audio
                        .push_back(PendingAudioPkt { pkt: apkt, pts_90k });
                }
            };

        let encode_fifo_frames = |a_enc_ctx: *mut ff::AVCodecContext,
                                  fifo: *mut ff::AVAudioFifo,
                                  st: &mut PipelineState,
                                  flush_partial: bool|
         -> VaultResult<()> {
            let frame_size = (*a_enc_ctx).frame_size.max(1024);
            loop {
                let avail = ff::av_audio_fifo_size(fifo);
                if avail <= 0 || (!flush_partial && avail < frame_size) {
                    break;
                }
                let take = avail.min(frame_size);
                let aframe = AvFrameBox::new()?;
                (*aframe.0).nb_samples = take;
                ff::av_channel_layout_copy(&mut (*aframe.0).ch_layout, &(*a_enc_ctx).ch_layout);
                (*aframe.0).format = (*a_enc_ctx).sample_fmt as c_int;
                (*aframe.0).sample_rate = (*a_enc_ctx).sample_rate;
                if ff::av_frame_get_buffer(aframe.0, 0) < 0 {
                    return Err(VaultError::Internal("音频编码帧缓冲分配失败".to_string()));
                }
                if ff::av_audio_fifo_read(
                    fifo,
                    (*aframe.0).data.as_mut_ptr() as *mut *mut c_void,
                    take,
                ) < take
                {
                    break;
                }
                let enc_sample_pts = st.audio_next_sample_pts + st.a_enc_sample_shift;
                (*aframe.0).pts = enc_sample_pts;
                st.audio_next_sample_pts += take as i64;
                st.last_a_sample_fed = st.last_a_sample_fed.max(enc_sample_pts + take as i64);

                let sret = ff::avcodec_send_frame(a_enc_ctx, aframe.0);
                if sret < 0 && !is_eagain(sret) {
                    return Err(VaultError::Internal(ff_err_string(sret)));
                }
                drain_audio_encoder(a_enc_ctx, st)?;
            }
            Ok(())
        };

        let mut process_decoded_video_frame = |frame_ptr: *mut ff::AVFrame,
                                               st: &mut PipelineState|
         -> VaultResult<WorkerFlow> {
            let raw_pts = if (*frame_ptr).best_effort_timestamp != ff::AV_NOPTS_VALUE {
                (*frame_ptr).best_effort_timestamp
            } else if (*frame_ptr).pts != ff::AV_NOPTS_VALUE {
                (*frame_ptr).pts
            } else {
                ff::AV_NOPTS_VALUE
            };

            let mut pts_sec = if raw_pts != ff::AV_NOPTS_VALUE && v_in_tb.den > 0 {
                (raw_pts as f64 * (v_in_tb.num as f64 / v_in_tb.den as f64)) - st.origin_sec
            } else if let Some(prev) = st.last_v_pts_90k {
                ((prev - TS_PTS_OFFSET_90K) as f64 / 90_000.0) + (1.0 / info.fps)
            } else {
                st.start_sec
            };

            // Anchor timeline cleanly to 0.0s when container omitted start_time on seg_0
            if st.start_seg == 0 && st.last_v_pts_90k.is_none() && pts_sec.abs() > 0.5 {
                st.origin_sec += pts_sec;
                pts_sec = 0.0;
            }
            if st.start_seg == 0 && pts_sec < 0.0 {
                pts_sec = 0.0;
            }

            // Discard pre-roll frames before requested seek start segment
            if st.start_seg > 0
                && st.last_v_pts_90k.is_none()
                && pts_sec < st.start_sec - st.preroll_tol
            {
                ff::av_frame_unref(frame_ptr);
                return Ok(WorkerFlow::Continue);
            }

            // Make sure normal full decoding is restored once we hit the active segment
            if st.in_preroll {
                set_vdec_skip(ff::AVDiscard::AVDISCARD_DEFAULT);
                st.in_preroll = false;
            }

            let src_w = (*frame_ptr).width;
            let src_h = (*frame_ptr).height;
            let src_fmt: ff::AVPixelFormat = std::mem::transmute((*frame_ptr).format);
            if src_w <= 0 || src_h <= 0 {
                ff::av_frame_unref(frame_ptr);
                return Ok(WorkerFlow::Continue);
            }

            if sws_ctx.is_none() || sws_src_sig != (src_w, src_h, src_fmt) {
                let sws_flags = ff::SwsFlags::SWS_BICUBIC as c_int;
                let ctx = ff::sws_getContext(
                    src_w,
                    src_h,
                    src_fmt,
                    pre_rot_w as c_int,
                    pre_rot_h as c_int,
                    sws_dst_fmt,
                    sws_flags,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null(),
                );
                if ctx.is_null() {
                    ff::av_frame_unref(frame_ptr);
                    return Err(VaultError::Internal("SwsContext 初始化失败".to_string()));
                }
                sws_ctx = Some(SwsCtxBox(ctx));
                sws_src_sig = (src_w, src_h, src_fmt);
            }

            ff::av_frame_make_writable(scaled_frame.0);
            ff::sws_scale(
                sws_ctx.as_ref().unwrap().0,
                (*frame_ptr).data.as_ptr() as *const *const u8,
                (*frame_ptr).linesize.as_ptr(),
                0,
                src_h,
                (*scaled_frame.0).data.as_mut_ptr(),
                (*scaled_frame.0).linesize.as_mut_ptr(),
            );

            let enc_input_frame = if let Some(ref rf) = rotated_frame_opt {
                ff::av_frame_make_writable(rf.0);
                copy_and_rotate_yuv420p(scaled_frame.0, rf.0, info.rotation_cw, enc_choice.pix_fmt);
                rf.0
            } else {
                scaled_frame.0
            };

            let mut pts_90k = (pts_sec * 90_000.0).round() as i64 + TS_PTS_OFFSET_90K;
            if pts_90k < st.start_pts_90k && st.last_v_pts_90k.is_none() {
                pts_90k = st.start_pts_90k;
            }
            if pts_90k < TS_PTS_OFFSET_90K {
                pts_90k = TS_PTS_OFFSET_90K;
            }
            if let Some(prev) = st.last_v_pts_90k {
                if pts_90k <= prev {
                    pts_90k = prev + ((90_000.0 / info.fps).round() as i64).max(1);
                }
            }
            st.last_v_pts_90k = Some(pts_90k);

            let enc_pts = pts_90k + st.enc_pts_shift_90k;
            st.last_enc_pts_fed_90k = st.last_enc_pts_fed_90k.max(enc_pts);
            (*enc_input_frame).pts = enc_pts;

            if pts_90k >= st.next_keyframe_req_90k {
                (*enc_input_frame).pict_type = ff::AVPictureType::AV_PICTURE_TYPE_I;
                (*enc_input_frame).flags |= ff::AV_FRAME_FLAG_KEY as c_int;
                let rel_pts = (pts_90k - TS_PTS_OFFSET_90K).max(0);
                st.next_keyframe_req_90k =
                    ((rel_pts as f64 / (HLS_SEGMENT_SECS * 90_000.0)).floor() as i64 + 1)
                        * ((HLS_SEGMENT_SECS * 90_000.0).round() as i64)
                        + TS_PTS_OFFSET_90K;
            } else {
                (*enc_input_frame).pict_type = ff::AVPictureType::AV_PICTURE_TYPE_NONE;
                (*enc_input_frame).flags &= !(ff::AV_FRAME_FLAG_KEY as c_int);
            }

            let esret = ff::avcodec_send_frame(v_enc.0, enc_input_frame);
            ff::av_frame_unref(frame_ptr);
            if esret < 0 && !is_eagain(esret) {
                return Err(VaultError::Internal(format!(
                    "视频编码送帧失败: {}",
                    ff_err_string(esret)
                )));
            }

            drain_video_encoder(v_enc.0, st)
        };

        // 5. Main hot-seekable demux -> decode -> scale -> encode -> segment loop
        let mut flow = WorkerFlow::Continue;
        let mut reached_eof = false;
        while flow != WorkerFlow::Stop && !is_cancelled() {
            // Check for pending in-place hot seek before reading next packet!
            if let Some(target_seg) = seek_cmd.lock().unwrap().take() {
                perform_hot_seek(&mut st, target_seg)?;
                flow = WorkerFlow::Continue;
                continue;
            }

            let read_ret = ff::av_read_frame(input.fmt_ctx, in_pkt.0);
            if read_ret < 0 {
                if is_eof(read_ret) {
                    reached_eof = true;
                    break;
                }
                ff::av_packet_unref(in_pkt.0);
                if is_cancelled() {
                    break;
                }
                reached_eof = true;
                break;
            }

            let stream_idx = (*in_pkt.0).stream_index;
            if stream_idx == v_stream_idx {
                // Switch decoder from AVDISCARD_NONREF back to full decoding 0.35s before target segment
                if st.in_preroll {
                    let raw_pkt_pts = if (*in_pkt.0).pts != ff::AV_NOPTS_VALUE {
                        (*in_pkt.0).pts
                    } else {
                        (*in_pkt.0).dts
                    };
                    if raw_pkt_pts == ff::AV_NOPTS_VALUE || v_in_tb.den <= 0 {
                        set_vdec_skip(ff::AVDiscard::AVDISCARD_DEFAULT);
                        st.in_preroll = false;
                    } else {
                        let pkt_sec = raw_pkt_pts as f64
                            * (v_in_tb.num as f64 / v_in_tb.den as f64)
                            - st.origin_sec;
                        if pkt_sec >= st.start_sec - 0.35 {
                            set_vdec_skip(ff::AVDiscard::AVDISCARD_DEFAULT);
                            st.in_preroll = false;
                        }
                    }
                }

                let sret = ff::avcodec_send_packet(v_dec.0, in_pkt.0);
                ff::av_packet_unref(in_pkt.0);
                if sret < 0 && !is_eagain(sret) {
                    continue;
                }

                loop {
                    if has_pending_seek() {
                        flow = WorkerFlow::HotSeek;
                        break;
                    }
                    let rret = ff::avcodec_receive_frame(v_dec.0, dec_frame.0);
                    if is_eagain(rret) || is_eof(rret) || rret < 0 {
                        break;
                    }
                    flow = process_decoded_video_frame(dec_frame.0, &mut st)?;
                    if flow != WorkerFlow::Continue {
                        break;
                    }
                }
            } else if stream_idx == a_stream_idx {
                // Fast pre-roll audio packet skip BEFORE decoding or muxing!
                let raw_a_pts = if (*in_pkt.0).pts != ff::AV_NOPTS_VALUE {
                    (*in_pkt.0).pts
                } else {
                    (*in_pkt.0).dts
                };
                if st.start_seg > 0
                    && !st.audio_pts_anchored
                    && raw_a_pts != ff::AV_NOPTS_VALUE
                    && a_in_tb.den > 0
                {
                    let pkt_sec = raw_a_pts as f64 * (a_in_tb.num as f64 / a_in_tb.den as f64)
                        - st.origin_sec;
                    if pkt_sec < st.start_sec - 0.06 {
                        ff::av_packet_unref(in_pkt.0);
                        continue;
                    }
                }

                if audio_passthrough {
                    // ZERO-TRANSCODE stereo AAC passthrough directly into MPEG-TS!
                    let apkt = AvPacketBox::new()?;
                    ff::av_packet_move_ref(apkt.0, in_pkt.0);
                    let tb_90k = ff::AVRational {
                        num: 1,
                        den: 90_000,
                    };
                    ff::av_packet_rescale_ts(apkt.0, a_in_tb, tb_90k);
                    let raw_90k = if (*apkt.0).pts != ff::AV_NOPTS_VALUE {
                        (*apkt.0).pts
                    } else {
                        (*apkt.0).dts
                    };
                    if raw_90k == ff::AV_NOPTS_VALUE {
                        ff::av_packet_unref(apkt.0);
                        continue;
                    }
                    let origin_90k = (st.origin_sec * 90_000.0).round() as i64;
                    let mut pts_90k = raw_90k - origin_90k + TS_PTS_OFFSET_90K;
                    if st.start_seg > 0 && pts_90k < st.start_pts_90k - 3_600 {
                        ff::av_packet_unref(apkt.0);
                        continue;
                    }
                    if pts_90k < 0 {
                        ff::av_packet_unref(apkt.0);
                        continue;
                    }
                    if let Some(prev) = st.last_audio_pts_90k {
                        if pts_90k <= prev {
                            pts_90k = prev + 1_920;
                        }
                    }
                    st.audio_pts_anchored = true;
                    st.last_audio_pts_90k = Some(pts_90k);
                    (*apkt.0).pts = pts_90k;
                    (*apkt.0).dts = pts_90k;
                    (*apkt.0).pos = -1;
                    st.pending_audio
                        .push_back(PendingAudioPkt { pkt: apkt, pts_90k });
                } else if let (Some(ref a_dec), Some(ref a_enc), Some(ref swr), Some(ref fifo)) =
                    (&a_dec_opt, &a_enc_opt, &swr_opt, &fifo_opt)
                {
                    let sret = ff::avcodec_send_packet(a_dec.0, in_pkt.0);
                    ff::av_packet_unref(in_pkt.0);
                    if sret < 0 && !is_eagain(sret) {
                        continue;
                    }
                    loop {
                        let rret = ff::avcodec_receive_frame(a_dec.0, dec_frame.0);
                        if is_eagain(rret) || is_eof(rret) || rret < 0 {
                            break;
                        }
                        let raw_pts = if (*dec_frame.0).best_effort_timestamp != ff::AV_NOPTS_VALUE
                        {
                            (*dec_frame.0).best_effort_timestamp
                        } else {
                            (*dec_frame.0).pts
                        };
                        let pts_sec = if raw_pts != ff::AV_NOPTS_VALUE && a_in_tb.den > 0 {
                            (raw_pts as f64 * (a_in_tb.num as f64 / a_in_tb.den as f64))
                                - st.origin_sec
                        } else {
                            st.start_sec
                        };
                        if st.start_seg > 0 && pts_sec < st.start_sec - 0.04 {
                            ff::av_frame_unref(dec_frame.0);
                            continue;
                        }
                        if !st.audio_pts_anchored {
                            let base_sample = (pts_sec.max(st.start_sec).max(0.0) * 48_000.0)
                                .round() as i64
                                + audio_offset_samples
                                + a_initial_padding;
                            // Keep a_enc input strictly monotonic across hot seeks too
                            if st.last_a_sample_fed > 0
                                && base_sample + st.a_enc_sample_shift <= st.last_a_sample_fed
                            {
                                let next_safe = st.last_a_sample_fed + 48_000;
                                st.a_enc_sample_shift = next_safe - base_sample;
                                st.a_min_valid_enc_pts_90k =
                                    ((next_safe.saturating_sub(a_initial_padding)) as i128 * 90_000
                                        / 48_000) as i64;
                            }
                            st.audio_next_sample_pts = base_sample;
                            st.audio_pts_anchored = true;
                        }

                        let out_samples = ff::swr_get_out_samples(swr.0, (*dec_frame.0).nb_samples)
                            .max((*dec_frame.0).nb_samples + 64);
                        let resampled = AvFrameBox::new()?;
                        (*resampled.0).nb_samples = out_samples;
                        ff::av_channel_layout_copy(
                            &mut (*resampled.0).ch_layout,
                            &(*a_enc.0).ch_layout,
                        );
                        (*resampled.0).format = (*a_enc.0).sample_fmt as c_int;
                        (*resampled.0).sample_rate = (*a_enc.0).sample_rate;
                        if ff::av_frame_get_buffer(resampled.0, 0) >= 0 {
                            let converted = ff::swr_convert(
                                swr.0,
                                (*resampled.0).data.as_mut_ptr(),
                                out_samples,
                                (*dec_frame.0).data.as_ptr() as *const *const u8,
                                (*dec_frame.0).nb_samples,
                            );
                            if converted > 0 {
                                let cur_size = ff::av_audio_fifo_size(fifo.0);
                                if ff::av_audio_fifo_realloc(fifo.0, cur_size + converted) >= 0 {
                                    ff::av_audio_fifo_write(
                                        fifo.0,
                                        (*resampled.0).data.as_mut_ptr() as *mut *mut c_void,
                                        converted,
                                    );
                                    encode_fifo_frames(a_enc.0, fifo.0, &mut st, false)?;
                                }
                            }
                        }
                        ff::av_frame_unref(dec_frame.0);
                    }
                } else {
                    ff::av_packet_unref(in_pkt.0);
                }
            } else {
                ff::av_packet_unref(in_pkt.0);
            }
        }

        // 6. On natural EOF (not cancelled or stopped by idle), flush decoder -> encoder -> final segment
        if reached_eof && flow == WorkerFlow::Continue && !is_cancelled() && !has_pending_seek() {
            set_vdec_skip(ff::AVDiscard::AVDISCARD_DEFAULT);
            let _ = ff::avcodec_send_packet(v_dec.0, ptr::null());
            while !is_cancelled() && !has_pending_seek() {
                let rret = ff::avcodec_receive_frame(v_dec.0, dec_frame.0);
                if rret < 0 {
                    break;
                }
                match process_decoded_video_frame(dec_frame.0, &mut st) {
                    Ok(WorkerFlow::Continue) => {}
                    _ => break,
                }
            }
            drop(process_decoded_video_frame);

            if !is_cancelled() && !has_pending_seek() {
                let _ = ff::avcodec_send_frame(v_enc.0, ptr::null());
                let _ = drain_video_encoder(v_enc.0, &mut st);

                if !audio_passthrough {
                    if let (Some(ref a_enc), Some(ref fifo)) = (&a_enc_opt, &fifo_opt) {
                        let _ = encode_fifo_frames(a_enc.0, fifo.0, &mut st, true);
                        let _ = ff::avcodec_send_frame(a_enc.0, ptr::null());
                        let _ = drain_audio_encoder(a_enc.0, &mut st);
                    }
                }

                if let Some(mut final_muxer) = st.cur_muxer.take() {
                    if st.cur_seg_has_video || !st.pending_audio.is_empty() {
                        let _ = flush_pending_audio_for_current(
                            &mut final_muxer,
                            &mut st.pending_audio,
                            None,
                        );
                        let seg_bytes = final_muxer.finish()?;
                        publish_segment(st.cur_seg, seg_bytes);
                    }
                }
            }
        }
    }

    Ok(())
}

/// Generates a tiny valid synthetic H.264 + AAC MP4 byte buffer completely in memory (used by tests!).
#[doc(hidden)]
pub fn generate_test_mp4_bytes(
    width: u32,
    height: u32,
    duration_secs: u32,
) -> VaultResult<Vec<u8>> {
    init_ffmpeg_logging();
    unsafe {
        let mut fmt_ctx: *mut ff::AVFormatContext = ptr::null_mut();
        let fmt_name = cstr_ok("mp4");
        let ret = ff::avformat_alloc_output_context2(
            &mut fmt_ctx,
            ptr::null(),
            fmt_name.as_ptr(),
            ptr::null(),
        );
        if ret < 0 || fmt_ctx.is_null() {
            return Err(VaultError::Internal(ff_err_string(ret)));
        }

        let io_state = Box::into_raw(Box::new(VecIoState {
            buf: Vec::with_capacity(128 * 1024),
        }));
        let io_buf = ff::av_malloc(32 * 1024) as *mut u8;
        let avio_ctx = ff::avio_alloc_context(
            io_buf,
            32 * 1024,
            1,
            io_state as *mut c_void,
            None,
            Some(vec_write_packet),
            None,
        );
        (*fmt_ctx).pb = avio_ctx;
        (*fmt_ctx).flags |= ff::AVFMT_FLAG_CUSTOM_IO as c_int;

        let cname = cstr_ok("libx264");
        let codec = ff::avcodec_find_encoder_by_name(cname.as_ptr());
        if codec.is_null() {
            ff::avformat_free_context(fmt_ctx);
            ff::av_freep(&mut (*avio_ctx).buffer as *mut *mut u8 as *mut c_void);
            let mut tmp = avio_ctx;
            ff::avio_context_free(&mut tmp);
            drop(Box::from_raw(io_state));
            return Err(VaultError::Internal("libx264 不可用".to_string()));
        }

        let enc = AvCodecCtx(ff::avcodec_alloc_context3(codec));
        let fps = 24;
        (*enc.0).width = width as c_int;
        (*enc.0).height = height as c_int;
        (*enc.0).pix_fmt = ff::AVPixelFormat::AV_PIX_FMT_YUV420P;
        (*enc.0).time_base = ff::AVRational { num: 1, den: fps };
        (*enc.0).framerate = ff::AVRational { num: fps, den: 1 };
        (*enc.0).bit_rate = 1_200_000;
        (*enc.0).gop_size = fps;
        (*enc.0).max_b_frames = 0;
        (*enc.0).flags |= ff::AV_CODEC_FLAG_GLOBAL_HEADER as c_int;

        let mut enc_opts: *mut ff::AVDictionary = ptr::null_mut();
        ff::av_dict_set(
            &mut enc_opts,
            cstr_ok("preset").as_ptr(),
            cstr_ok("ultrafast").as_ptr(),
            0,
        );
        let oret = ff::avcodec_open2(enc.0, codec, &mut enc_opts);
        ff::av_dict_free(&mut enc_opts);
        if oret < 0 {
            ff::avformat_free_context(fmt_ctx);
            ff::av_freep(&mut (*avio_ctx).buffer as *mut *mut u8 as *mut c_void);
            let mut tmp = avio_ctx;
            ff::avio_context_free(&mut tmp);
            drop(Box::from_raw(io_state));
            return Err(VaultError::Internal(ff_err_string(oret)));
        }

        let st = ff::avformat_new_stream(fmt_ctx, ptr::null());
        ff::avcodec_parameters_from_context((*st).codecpar, enc.0);
        (*st).time_base = (*enc.0).time_base;

        // Also add a real AAC stereo sine-wave audio stream so tests exercise full A/V muxing & resampling!
        let a_codec = ff::avcodec_find_encoder(ff::AVCodecID::AV_CODEC_ID_AAC);
        let a_enc = if !a_codec.is_null() {
            let ctx = AvCodecCtx(ff::avcodec_alloc_context3(a_codec));
            ff::av_channel_layout_default(&mut (*ctx.0).ch_layout, 2);
            (*ctx.0).sample_rate = 48_000;
            (*ctx.0).sample_fmt = ff::AVSampleFormat::AV_SAMPLE_FMT_FLTP;
            (*ctx.0).bit_rate = 96_000;
            (*ctx.0).time_base = ff::AVRational {
                num: 1,
                den: 48_000,
            };
            (*ctx.0).flags |= ff::AV_CODEC_FLAG_GLOBAL_HEADER as c_int;
            if ff::avcodec_open2(ctx.0, a_codec, ptr::null_mut()) >= 0 {
                Some(ctx)
            } else {
                None
            }
        } else {
            None
        };
        let a_st = if let Some(ref ae) = a_enc {
            let s = ff::avformat_new_stream(fmt_ctx, ptr::null());
            ff::avcodec_parameters_from_context((*s).codecpar, ae.0);
            (*s).time_base = (*ae.0).time_base;
            Some(s)
        } else {
            None
        };

        let mut mux_opts: *mut ff::AVDictionary = ptr::null_mut();
        ff::av_dict_set(
            &mut mux_opts,
            cstr_ok("movflags").as_ptr(),
            cstr_ok("frag_keyframe+empty_moov+default_base_moof").as_ptr(),
            0,
        );
        let hret = ff::avformat_write_header(fmt_ctx, &mut mux_opts);
        ff::av_dict_free(&mut mux_opts);
        if hret < 0 {
            ff::avformat_free_context(fmt_ctx);
            ff::av_freep(&mut (*avio_ctx).buffer as *mut *mut u8 as *mut c_void);
            let mut tmp = avio_ctx;
            ff::avio_context_free(&mut tmp);
            drop(Box::from_raw(io_state));
            return Err(VaultError::Internal(ff_err_string(hret)));
        }

        let frame = AvFrameBox::new()?;
        (*frame.0).format = ff::AVPixelFormat::AV_PIX_FMT_YUV420P as c_int;
        (*frame.0).width = width as c_int;
        (*frame.0).height = height as c_int;
        ff::av_frame_get_buffer(frame.0, 32);

        let pkt = AvPacketBox::new()?;
        let total_frames = (duration_secs as c_int) * fps;
        for i in 0..total_frames {
            ff::av_frame_make_writable(frame.0);
            let y_stride = (*frame.0).linesize[0] as usize;
            let u_stride = (*frame.0).linesize[1] as usize;
            let v_stride = (*frame.0).linesize[2] as usize;
            let y_plane =
                std::slice::from_raw_parts_mut((*frame.0).data[0], y_stride * height as usize);
            let u_plane = std::slice::from_raw_parts_mut(
                (*frame.0).data[1],
                u_stride * (height as usize / 2),
            );
            let v_plane = std::slice::from_raw_parts_mut(
                (*frame.0).data[2],
                v_stride * (height as usize / 2),
            );
            for y in 0..height as usize {
                for x in 0..width as usize {
                    y_plane[y * y_stride + x] = ((x + y + (i as usize) * 3) % 256) as u8;
                }
            }
            u_plane.fill((128 + (i % 40)) as u8);
            v_plane.fill((128 - (i % 40)) as u8);
            (*frame.0).pts = i as i64;
            ff::avcodec_send_frame(enc.0, frame.0);
            while ff::avcodec_receive_packet(enc.0, pkt.0) >= 0 {
                ff::av_packet_rescale_ts(pkt.0, (*enc.0).time_base, (*st).time_base);
                (*pkt.0).stream_index = (*st).index;
                ff::av_interleaved_write_frame(fmt_ctx, pkt.0);
                ff::av_packet_unref(pkt.0);
            }
        }
        ff::avcodec_send_frame(enc.0, ptr::null());
        while ff::avcodec_receive_packet(enc.0, pkt.0) >= 0 {
            ff::av_packet_rescale_ts(pkt.0, (*enc.0).time_base, (*st).time_base);
            (*pkt.0).stream_index = (*st).index;
            ff::av_interleaved_write_frame(fmt_ctx, pkt.0);
            ff::av_packet_unref(pkt.0);
        }

        // Write matching duration of 440 Hz stereo audio frames
        if let (Some(ref ae), Some(ast)) = (&a_enc, a_st) {
            let fs = (*ae.0).frame_size.max(1024);
            let total_audio_frames = ((duration_secs as i64) * 48_000 / fs as i64) as i32;
            let aframe = AvFrameBox::new()?;
            (*aframe.0).nb_samples = fs;
            ff::av_channel_layout_copy(&mut (*aframe.0).ch_layout, &(*ae.0).ch_layout);
            (*aframe.0).format = (*ae.0).sample_fmt as c_int;
            (*aframe.0).sample_rate = 48_000;
            ff::av_frame_get_buffer(aframe.0, 0);
            for k in 0..total_audio_frames {
                ff::av_frame_make_writable(aframe.0);
                let ch0 =
                    std::slice::from_raw_parts_mut((*aframe.0).data[0] as *mut f32, fs as usize);
                let ch1 =
                    std::slice::from_raw_parts_mut((*aframe.0).data[1] as *mut f32, fs as usize);
                for s in 0..fs as usize {
                    let t = ((k as i64 * fs as i64 + s as i64) as f32) / 48_000.0;
                    let v = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.15;
                    ch0[s] = v;
                    ch1[s] = v;
                }
                (*aframe.0).pts = k as i64 * fs as i64;
                ff::avcodec_send_frame(ae.0, aframe.0);
                while ff::avcodec_receive_packet(ae.0, pkt.0) >= 0 {
                    ff::av_packet_rescale_ts(pkt.0, (*ae.0).time_base, (*ast).time_base);
                    (*pkt.0).stream_index = (*ast).index;
                    ff::av_interleaved_write_frame(fmt_ctx, pkt.0);
                    ff::av_packet_unref(pkt.0);
                }
            }
            ff::avcodec_send_frame(ae.0, ptr::null());
            while ff::avcodec_receive_packet(ae.0, pkt.0) >= 0 {
                ff::av_packet_rescale_ts(pkt.0, (*ae.0).time_base, (*ast).time_base);
                (*pkt.0).stream_index = (*ast).index;
                ff::av_interleaved_write_frame(fmt_ctx, pkt.0);
                ff::av_packet_unref(pkt.0);
            }
        }

        ff::av_write_trailer(fmt_ctx);
        ff::avio_flush(avio_ctx);
        let bytes = std::mem::take(&mut (*io_state).buf);

        ff::avformat_free_context(fmt_ctx);
        ff::av_freep(&mut (*avio_ctx).buffer as *mut *mut u8 as *mut c_void);
        let mut tmp = avio_ctx;
        ff::avio_context_free(&mut tmp);
        drop(Box::from_raw(io_state));

        Ok(bytes)
    }
}

/// Inspects an in-memory MPEG-TS HLS segment via FFmpeg demuxer (used by tests to verify
/// non-negative A/V timestamps, IDR keyframe alignment, and decodable packet counts).
#[doc(hidden)]
pub fn inspect_ts_segment_pts(
    ts_bytes: &[u8],
) -> VaultResult<(Option<f64>, Option<f64>, bool, usize)> {
    init_ffmpeg_logging();
    struct SliceReader {
        data: Vec<u8>,
        pos: usize,
    }
    unsafe extern "C" fn read_cb(opaque: *mut c_void, buf: *mut u8, buf_size: c_int) -> c_int {
        let st = &mut *(opaque as *mut SliceReader);
        if st.pos >= st.data.len() {
            return ff::AVERROR_EOF;
        }
        let n = (buf_size as usize).min(st.data.len() - st.pos);
        ptr::copy_nonoverlapping(st.data.as_ptr().add(st.pos), buf, n);
        st.pos += n;
        n as c_int
    }
    unsafe {
        let state = Box::into_raw(Box::new(SliceReader {
            data: ts_bytes.to_vec(),
            pos: 0,
        }));
        let io_buf = ff::av_malloc(16 * 1024) as *mut u8;
        let avio = ff::avio_alloc_context(
            io_buf,
            16 * 1024,
            0,
            state as *mut c_void,
            Some(read_cb),
            None,
            None,
        );
        let mut fmt_ctx = ff::avformat_alloc_context();
        (*fmt_ctx).pb = avio;
        (*fmt_ctx).flags |= ff::AVFMT_FLAG_CUSTOM_IO as c_int;
        let in_fmt = ff::av_find_input_format(cstr_ok("mpegts").as_ptr());
        let open_ret = ff::avformat_open_input(&mut fmt_ctx, ptr::null(), in_fmt, ptr::null_mut());
        if open_ret < 0 {
            ff::av_freep(&mut (*avio).buffer as *mut *mut u8 as *mut c_void);
            let mut tmp = avio;
            ff::avio_context_free(&mut tmp);
            drop(Box::from_raw(state));
            return Err(VaultError::Internal(ff_err_string(open_ret)));
        }
        let _ = ff::avformat_find_stream_info(fmt_ctx, ptr::null_mut());
        let v_idx = ff::av_find_best_stream(
            fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_VIDEO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );
        let a_idx = ff::av_find_best_stream(
            fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_AUDIO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );
        let pkt = AvPacketBox::new()?;
        let mut first_v: Option<f64> = None;
        let mut first_a: Option<f64> = None;
        let mut first_v_key = false;
        let mut v_count = 0usize;
        while ff::av_read_frame(fmt_ctx, pkt.0) >= 0 {
            let sidx = (*pkt.0).stream_index;
            let st = *(*fmt_ctx).streams.add(sidx as usize);
            let tb = (*st).time_base;
            let raw = if (*pkt.0).pts != ff::AV_NOPTS_VALUE {
                (*pkt.0).pts
            } else {
                (*pkt.0).dts
            };
            let sec = if raw != ff::AV_NOPTS_VALUE && tb.den > 0 {
                Some(raw as f64 * (tb.num as f64 / tb.den as f64))
            } else {
                None
            };
            if sidx == v_idx {
                if first_v.is_none() {
                    first_v = sec;
                    first_v_key = ((*pkt.0).flags & ff::AV_PKT_FLAG_KEY as c_int) != 0;
                }
                v_count += 1;
            } else if sidx == a_idx && first_a.is_none() {
                first_a = sec;
            }
            ff::av_packet_unref(pkt.0);
        }
        ff::avformat_close_input(&mut fmt_ctx);
        ff::av_freep(&mut (*avio).buffer as *mut *mut u8 as *mut c_void);
        let mut tmp = avio;
        ff::avio_context_free(&mut tmp);
        drop(Box::from_raw(state));
        Ok((first_v, first_a, first_v_key, v_count))
    }
}

// ---------------- Zero-Temp-File In-Memory Audio Cover & Lyrics Extractor ----------------

const MAX_ATTACHED_COVER_BYTES: usize = 16 * 1024 * 1024;
const MAX_EMBEDDED_LYRICS_BYTES: usize = 2 * 1024 * 1024;

impl MediaEngine for TranscodeManager {
    fn get_qualities<'a>(
        &'a self,
        blob_id: &'a str,
        blob_path: PathBuf,
        header: BlobHeader,
    ) -> MediaFuture<'a, VaultResult<VideoQualitiesResponse>> {
        Box::pin(TranscodeManager::get_qualities(
            self, blob_id, blob_path, header,
        ))
    }

    fn build_hls_playlist<'a>(
        &'a self,
        blob_id: &'a str,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: &'a str,
        ticket: Option<&'a str>,
    ) -> MediaFuture<'a, VaultResult<String>> {
        Box::pin(TranscodeManager::build_hls_playlist(
            self, blob_id, blob_path, header, profile_id, ticket,
        ))
    }

    fn get_hls_segment_with_meta<'a>(
        &'a self,
        blob_id: String,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: String,
        seg_idx: u32,
    ) -> MediaFuture<'a, VaultResult<(Bytes, bool, &'static str)>> {
        Box::pin(TranscodeManager::get_hls_segment_with_meta(
            self, blob_id, blob_path, header, profile_id, seg_idx,
        ))
    }

    fn extract_audio_cover_and_tags(
        &self,
        blob_path: &Path,
        header: BlobHeader,
        include_cover_bytes: bool,
    ) -> VaultResult<ExtractedAudioMedia> {
        extract_audio_cover_and_tags(blob_path, header, include_cover_bytes)
    }

    fn release_blob(&self, blob_id: &str) -> usize {
        TranscodeManager::release_blob(self, blob_id)
    }

    fn cached_bytes(&self) -> usize {
        TranscodeManager::cached_bytes(self)
    }

    fn clear_all(&self) {
        TranscodeManager::clear_all(self)
    }
}

fn friendly_audio_codec_name(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("pcm_") {
        return "PCM".to_string();
    }
    match lower.as_str() {
        "mp3" | "mp3float" => "MP3".to_string(),
        "flac" => "FLAC".to_string(),
        "aac" => "AAC".to_string(),
        "opus" => "Opus".to_string(),
        "vorbis" => "Vorbis".to_string(),
        "alac" => "ALAC".to_string(),
        "wavpack" => "WavPack".to_string(),
        "ape" => "APE".to_string(),
        "wmav1" | "wmav2" | "wmapro" | "wmalossless" => "WMA".to_string(),
        "ac3" => "AC-3".to_string(),
        "eac3" => "E-AC-3".to_string(),
        "dts" => "DTS".to_string(),
        "dsd_lsbf" | "dsd_msbf" | "dsd_lsbf_planar" | "dsd_msbf_planar" => "DSD".to_string(),
        "" => "Audio".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

unsafe fn scan_av_dict_for_audio_tags(dict: *mut ff::AVDictionary, out: &mut ExtractedAudioMedia) {
    if dict.is_null() {
        return;
    }
    let empty = b"\0";
    let mut prev: *const ff::AVDictionaryEntry = ptr::null();
    loop {
        let entry = ff::av_dict_get(
            dict,
            empty.as_ptr() as *const c_char,
            prev,
            ff::AV_DICT_IGNORE_SUFFIX as c_int,
        );
        if entry.is_null() {
            break;
        }
        prev = entry;
        if (*entry).key.is_null() || (*entry).value.is_null() {
            continue;
        }
        let key = CStr::from_ptr((*entry).key).to_string_lossy();
        let val = CStr::from_ptr((*entry).value).to_string_lossy();
        let trimmed = val.trim();
        if trimmed.is_empty() {
            continue;
        }
        let kl = key.trim().to_ascii_lowercase();
        match kl.as_str() {
            "title" => {
                if out.title.is_none() {
                    out.title = Some(trimmed.to_string());
                }
            }
            "artist" => {
                out.artist = Some(trimmed.to_string());
            }
            "album_artist" | "albumartist" => {
                if out.artist.is_none() {
                    out.artist = Some(trimmed.to_string());
                }
            }
            "album" => {
                if out.album.is_none() {
                    out.album = Some(trimmed.to_string());
                }
            }
            k if (k == "lyrics"
                || k.starts_with("lyrics-")
                || k.starts_with("lyrics_")
                || k == "unsyncedlyrics"
                || k == "unsynced lyrics"
                || k == "lyric"
                || k == "uslt"
                || k == "©lyr")
                && trimmed.len() <= MAX_EMBEDDED_LYRICS_BYTES =>
            {
                let candidate = trimmed.to_string();
                let replace = match out.lyrics.as_deref() {
                    None => true,
                    Some(existing) => {
                        let cand_synced = looks_like_synced_lrc(&candidate);
                        let exist_synced = looks_like_synced_lrc(existing);
                        (cand_synced && !exist_synced)
                            || (cand_synced == exist_synced && candidate.len() > existing.len())
                    }
                };
                if replace {
                    out.lyrics = Some(candidate);
                }
            }
            _ => {}
        }
    }
}

/// Extracts album cover art (`AV_DISPOSITION_ATTACHED_PIC`), embedded lyrics, and audio stream tags
/// directly from an encrypted `.vblob` in RAM using our statically linked FFmpeg `AVIOContext`.
/// Leaves ZERO temporary files on disk.
pub fn extract_audio_cover_and_tags(
    blob_path: &Path,
    header: BlobHeader,
    include_cover_bytes: bool,
) -> VaultResult<ExtractedAudioMedia> {
    let cancel = Arc::new(AtomicBool::new(false));
    let input = AvFormatInput::open(blob_path, header, cancel)?;
    let mut out = ExtractedAudioMedia::default();

    unsafe {
        let fmt_ctx = input.fmt_ctx;
        if (*fmt_ctx).duration != ff::AV_NOPTS_VALUE && (*fmt_ctx).duration > 0 {
            out.duration_secs = Some((*fmt_ctx).duration as f64 / ff::AV_TIME_BASE as f64);
        }
        if (*fmt_ctx).bit_rate > 0 {
            out.bitrate_bps = Some((*fmt_ctx).bit_rate as u64);
        }

        // Scan container-level metadata (ID3v2, MP4 ilst, FLAC VorbisComment, etc.)
        scan_av_dict_for_audio_tags((*fmt_ctx).metadata, &mut out);

        // Scan streams for best audio technical specs, stream-level metadata (e.g. OGG/Opus), and cover art
        let nb_streams = (*fmt_ctx).nb_streams as usize;
        let audio_idx = ff::av_find_best_stream(
            fmt_ctx,
            ff::AVMediaType::AVMEDIA_TYPE_AUDIO,
            -1,
            -1,
            ptr::null_mut(),
            0,
        );

        for i in 0..nb_streams {
            let st = *(*fmt_ctx).streams.add(i);
            if st.is_null() {
                continue;
            }
            scan_av_dict_for_audio_tags((*st).metadata, &mut out);

            let par = (*st).codecpar;
            if i as c_int == audio_idx && !par.is_null() {
                if (*par).sample_rate > 0 {
                    out.sample_rate_hz = Some((*par).sample_rate as u32);
                }
                let raw_bits = if (*par).bits_per_raw_sample > 0 {
                    (*par).bits_per_raw_sample
                } else {
                    (*par).bits_per_coded_sample
                };
                if (8..=32).contains(&raw_bits) {
                    out.bit_depth = Some(raw_bits as u8);
                }
                if (*par).bit_rate > 0 {
                    out.bitrate_bps = Some((*par).bit_rate as u64);
                }
                let cname_ptr = ff::avcodec_get_name((*par).codec_id);
                if !cname_ptr.is_null() {
                    let raw_name = CStr::from_ptr(cname_ptr).to_string_lossy();
                    out.codec = Some(friendly_audio_codec_name(&raw_name));
                }
            }

            if !out.has_cover && ((*st).disposition & ff::AV_DISPOSITION_ATTACHED_PIC as c_int) != 0
            {
                let pkt = &(*st).attached_pic;
                if !pkt.data.is_null()
                    && pkt.size > 0
                    && (pkt.size as usize) <= MAX_ATTACHED_COVER_BYTES
                {
                    let slice = std::slice::from_raw_parts(pkt.data, pkt.size as usize);
                    out.has_cover = true;
                    out.cover_mime = Some(sniff_image_mime(slice));
                    if include_cover_bytes {
                        out.cover_bytes = Some(slice.to_vec());
                    }
                }
            }
        }
    }

    Ok(out)
}
