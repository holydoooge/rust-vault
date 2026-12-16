//! Media capabilities abstraction decoupling `VaultManager` from statically linked FFmpeg (`libav*`).
//!
//! - Production desktop & LAN builds (`ffmpeg-transcode` feature, enabled by default) supply
//!   [`crate::transcoder::TranscodeManager`].
//! - Headless core builds (`--no-default-features`) compile with zero FFmpeg / vcpkg / LLVM
//!   toolchain dependency using [`DisabledMediaEngine`].
//! - Unit tests can inject any custom stub implementing [`MediaEngine`] via
//!   [`crate::vault::VaultManager::with_media_engine`].

use crate::blob::BlobHeader;
use crate::error::{VaultError, VaultResult};
use crate::models::VideoQualitiesResponse;
use bytes::Bytes;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

pub type MediaFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Default)]
pub struct ExtractedAudioMedia {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub lyrics: Option<String>,
    pub duration_secs: Option<f64>,
    pub sample_rate_hz: Option<u32>,
    pub bit_depth: Option<u8>,
    pub bitrate_bps: Option<u64>,
    pub codec: Option<String>,
    pub has_cover: bool,
    pub cover_bytes: Option<Vec<u8>>,
    pub cover_mime: Option<&'static str>,
}

/// Pure-Rust magic-byte image MIME sniffer (used for embedded album covers & clipboard helpers).
pub fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.len() >= 4 && &bytes[0..4] == b"GIF8" {
        "image/gif"
    } else if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        "image/bmp"
    } else {
        "image/jpeg"
    }
}

/// Pure-Rust detector for timestamped LRC lyrics (`[m:ss` or `[mm:ss`).
pub fn looks_like_synced_lrc(text: &str) -> bool {
    let bytes = text.as_bytes();
    for i in 0..bytes.len().saturating_sub(5) {
        if bytes[i] == b'[' {
            if bytes[i + 1].is_ascii_digit()
                && bytes[i + 2] == b':'
                && bytes[i + 3].is_ascii_digit()
                && bytes[i + 4].is_ascii_digit()
            {
                return true;
            }
            if i + 6 <= bytes.len()
                && bytes[i + 1].is_ascii_digit()
                && bytes[i + 2].is_ascii_digit()
                && bytes[i + 3] == b':'
                && bytes[i + 4].is_ascii_digit()
                && bytes[i + 5].is_ascii_digit()
            {
                return true;
            }
        }
    }
    false
}

/// Narrow media-processing port consumed by [`crate::vault::VaultManager`].
pub trait MediaEngine: Send + Sync {
    fn get_qualities<'a>(
        &'a self,
        blob_id: &'a str,
        blob_path: PathBuf,
        header: BlobHeader,
    ) -> MediaFuture<'a, VaultResult<VideoQualitiesResponse>>;

    fn build_hls_playlist<'a>(
        &'a self,
        blob_id: &'a str,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: &'a str,
        ticket: Option<&'a str>,
    ) -> MediaFuture<'a, VaultResult<String>>;

    fn get_hls_segment_with_meta<'a>(
        &'a self,
        blob_id: String,
        blob_path: PathBuf,
        header: BlobHeader,
        profile_id: String,
        seg_idx: u32,
    ) -> MediaFuture<'a, VaultResult<(Bytes, bool, &'static str)>>;

    fn extract_audio_cover_and_tags(
        &self,
        blob_path: &Path,
        header: BlobHeader,
        include_cover_bytes: bool,
    ) -> VaultResult<ExtractedAudioMedia>;

    fn release_blob(&self, blob_id: &str) -> usize;

    fn cached_bytes(&self) -> usize;

    fn clear_all(&self);
}

/// Safe fallback media engine used when `ffmpeg-transcode` is disabled at compile time.
#[derive(Debug, Default)]
pub struct DisabledMediaEngine;

impl MediaEngine for DisabledMediaEngine {
    fn get_qualities<'a>(
        &'a self,
        _blob_id: &'a str,
        _blob_path: PathBuf,
        _header: BlobHeader,
    ) -> MediaFuture<'a, VaultResult<VideoQualitiesResponse>> {
        Box::pin(async {
            Err(VaultError::Forbidden(
                "当前构建未启用 FFmpeg 实时转码特性（ffmpeg-transcode）".to_string(),
            ))
        })
    }

    fn build_hls_playlist<'a>(
        &'a self,
        _blob_id: &'a str,
        _blob_path: PathBuf,
        _header: BlobHeader,
        _profile_id: &'a str,
        _ticket: Option<&'a str>,
    ) -> MediaFuture<'a, VaultResult<String>> {
        Box::pin(async {
            Err(VaultError::Forbidden(
                "当前构建未启用 FFmpeg 实时转码特性（ffmpeg-transcode）".to_string(),
            ))
        })
    }

    fn get_hls_segment_with_meta<'a>(
        &'a self,
        _blob_id: String,
        _blob_path: PathBuf,
        _header: BlobHeader,
        _profile_id: String,
        _seg_idx: u32,
    ) -> MediaFuture<'a, VaultResult<(Bytes, bool, &'static str)>> {
        Box::pin(async {
            Err(VaultError::Forbidden(
                "当前构建未启用 FFmpeg 实时转码特性（ffmpeg-transcode）".to_string(),
            ))
        })
    }

    fn extract_audio_cover_and_tags(
        &self,
        _blob_path: &Path,
        _header: BlobHeader,
        _include_cover_bytes: bool,
    ) -> VaultResult<ExtractedAudioMedia> {
        Ok(ExtractedAudioMedia::default())
    }

    fn release_blob(&self, _blob_id: &str) -> usize {
        0
    }

    fn cached_bytes(&self) -> usize {
        0
    }

    fn clear_all(&self) {}
}

/// Returns the default media engine for the active Cargo feature set.
pub fn default_media_engine() -> Arc<dyn MediaEngine> {
    #[cfg(feature = "ffmpeg-transcode")]
    {
        Arc::new(crate::transcoder::TranscodeManager::new())
    }
    #[cfg(not(feature = "ffmpeg-transcode"))]
    {
        Arc::new(DisabledMediaEngine)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{KdfParams, VideoQualityOption};
    use crate::vault::VaultManager;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct StubMediaEngine {
        clear_calls: AtomicUsize,
        release_calls: AtomicUsize,
        cached: AtomicUsize,
    }

    impl StubMediaEngine {
        fn new() -> Self {
            Self {
                clear_calls: AtomicUsize::new(0),
                release_calls: AtomicUsize::new(0),
                cached: AtomicUsize::new(4096),
            }
        }
    }

    impl MediaEngine for StubMediaEngine {
        fn get_qualities<'a>(
            &'a self,
            _blob_id: &'a str,
            _blob_path: PathBuf,
            _header: BlobHeader,
        ) -> MediaFuture<'a, VaultResult<VideoQualitiesResponse>> {
            Box::pin(async {
                Ok(VideoQualitiesResponse {
                    width: 1280,
                    height: 720,
                    duration_secs: 10.0,
                    encoder: "stub".to_string(),
                    source_fps: Some(30.0),
                    source_video_codec: Some("h264".to_string()),
                    source_audio_codec: Some("aac".to_string()),
                    source_bitrate_kbps: Some(2500),
                    options: vec![VideoQualityOption {
                        id: "original".to_string(),
                        label: "原画".to_string(),
                        width: 1280,
                        height: 720,
                        bitrate_kbps: None,
                        is_original: true,
                    }],
                })
            })
        }

        fn build_hls_playlist<'a>(
            &'a self,
            _blob_id: &'a str,
            _blob_path: PathBuf,
            _header: BlobHeader,
            profile_id: &'a str,
            _ticket: Option<&'a str>,
        ) -> MediaFuture<'a, VaultResult<String>> {
            let p = profile_id.to_string();
            Box::pin(async move { Ok(format!("#EXTM3U\n# stub-{p}\n")) })
        }

        fn get_hls_segment_with_meta<'a>(
            &'a self,
            _blob_id: String,
            _blob_path: PathBuf,
            _header: BlobHeader,
            _profile_id: String,
            _seg_idx: u32,
        ) -> MediaFuture<'a, VaultResult<(Bytes, bool, &'static str)>> {
            self.cached.store(4096, Ordering::SeqCst);
            Box::pin(async { Ok((Bytes::from_static(b"TS-STUB"), true, "stub")) })
        }

        fn extract_audio_cover_and_tags(
            &self,
            _blob_path: &Path,
            _header: BlobHeader,
            include_cover_bytes: bool,
        ) -> VaultResult<ExtractedAudioMedia> {
            Ok(ExtractedAudioMedia {
                title: Some("Stub Song".to_string()),
                artist: Some("Stub Artist".to_string()),
                album: Some("Stub Album".to_string()),
                lyrics: Some("[00:01.00]Hello Stub".to_string()),
                duration_secs: Some(123.0),
                sample_rate_hz: Some(44100),
                bit_depth: Some(16),
                bitrate_bps: Some(320_000),
                codec: Some("MP3".to_string()),
                has_cover: true,
                cover_bytes: include_cover_bytes
                    .then(|| vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
                cover_mime: Some("image/png"),
            })
        }

        fn release_blob(&self, _blob_id: &str) -> usize {
            self.release_calls.fetch_add(1, Ordering::SeqCst);
            self.cached.swap(0, Ordering::SeqCst)
        }

        fn cached_bytes(&self) -> usize {
            self.cached.load(Ordering::SeqCst)
        }

        fn clear_all(&self) {
            self.clear_calls.fetch_add(1, Ordering::SeqCst);
            self.cached.store(0, Ordering::SeqCst);
        }
    }

    fn fast_kdf() -> KdfParams {
        KdfParams {
            algorithm: "argon2id".to_string(),
            m_cost_kib: 8 * 1024,
            t_cost: 1,
            p_cost: 1,
        }
    }

    #[tokio::test]
    async fn stub_media_engine_works_end_to_end_without_ffmpeg() {
        let dir = TempDir::new().unwrap();
        let stub = Arc::new(StubMediaEngine::new());
        let vault =
            VaultManager::with_media_engine(dir.path().to_path_buf(), stub.clone()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("MediaStub#2026").await.unwrap();

        let video = vault
            .import_from_reader(
                Cursor::new(b"fake-mp4-bytes".to_vec()),
                "demo.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();
        let note = vault
            .create_text_file("note.txt", None, "plain")
            .await
            .unwrap();
        let audio = vault
            .import_from_reader(
                Cursor::new(b"fake-mp3-bytes".to_vec()),
                "song.mp3",
                None,
                Some("audio/mpeg".to_string()),
            )
            .await
            .unwrap();

        // Video transcode methods delegate cleanly to the stub & enforce kind check
        let q = vault.get_video_qualities(&video.id).await.unwrap();
        assert_eq!(q.encoder, "stub");
        assert!(vault.get_video_qualities(&note.id).await.is_err());

        let m3u8 = vault
            .get_hls_playlist(&video.id, "480p", None)
            .await
            .unwrap();
        assert!(m3u8.contains("stub-480p"));
        let (seg, hit, enc) = vault
            .get_hls_segment_with_meta(&video.id, "480p", 0)
            .await
            .unwrap();
        assert_eq!(&seg[..], b"TS-STUB");
        assert!(hit);
        assert_eq!(enc, "stub");

        // Audio meta delegates tag & cover inspection to stub without FFmpeg
        let meta = vault.get_audio_playback_meta(&audio.id).await.unwrap();
        assert_eq!(meta.title.as_deref(), Some("Stub Song"));
        assert_eq!(meta.artist.as_deref(), Some("Stub Artist"));
        assert_eq!(meta.lyrics_source.as_deref(), Some("embedded"));
        assert!(meta.has_cover);

        // Release & lock lifecycle hooks fire against the injected engine
        assert_eq!(vault.transcoder_cached_bytes(), 4096);
        assert_eq!(vault.release_video_transcode(&video.id).unwrap(), 4096);
        assert_eq!(stub.release_calls.load(Ordering::SeqCst), 1);
        assert_eq!(vault.transcoder_cached_bytes(), 0);

        let clear_before_lock = stub.clear_calls.load(Ordering::SeqCst);
        vault.lock();
        assert_eq!(
            stub.clear_calls.load(Ordering::SeqCst),
            clear_before_lock + 1
        );
    }

    #[tokio::test]
    async fn disabled_media_engine_fails_explicitly_for_transcode_and_defaults_for_audio() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::with_media_engine(
            dir.path().to_path_buf(),
            Arc::new(DisabledMediaEngine),
        )
        .unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("DisabledMedia#2026").await.unwrap();

        let video = vault
            .import_from_reader(
                Cursor::new(b"fake-mp4".to_vec()),
                "clip.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();
        let err = vault.get_video_qualities(&video.id).await.unwrap_err();
        assert!(matches!(err, VaultError::Forbidden(_)));
        assert_eq!(vault.transcoder_cached_bytes(), 0);
        assert_eq!(vault.release_video_transcode(&video.id).unwrap(), 0);
    }
}
