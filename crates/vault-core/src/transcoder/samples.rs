//! Bounded, cancellable media samples for the optional similarity scan.
//! The demuxer sees the same seekable, authenticated in-memory reader as playback.
use super::{
    ff, read_stream_rotation_cw, AvCodecCtx, AvFormatInput, AvFrameBox, AvPacketBox, BlobHeader,
    SwrCtxBox, SwsCtxBox,
};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use zeroize::Zeroizing;

pub(crate) const RATE: i32 = 8_000;
const SIDE: i32 = 16;

struct Sampler {
    decoder: AvCodecCtx,
    input: AvFormatInput,
    stream: i32,
    time_base: ff::AVRational,
    start: i64,
    duration_ms: u64,
    rotation: u16,
}

impl Sampler {
    fn open(path: &Path, header: BlobHeader, stop: &Arc<AtomicBool>, video: bool) -> Option<Self> {
        let input = AvFormatInput::open(path, header, stop.clone()).ok()?;
        // SAFETY: the owned format context outlives its streams. AVCodecCtx,
        // packets, frames and conversion contexts all have RAII owners.
        unsafe {
            let kind = if video {
                ff::AVMediaType::AVMEDIA_TYPE_VIDEO
            } else {
                ff::AVMediaType::AVMEDIA_TYPE_AUDIO
            };
            let mut codec = ptr::null();
            let stream = ff::av_find_best_stream(input.fmt_ctx, kind, -1, -1, &mut codec, 0);
            if stream < 0 || codec.is_null() {
                return None;
            }
            let s = *(*input.fmt_ctx).streams.add(stream as usize);
            let time_base = (*s).time_base;
            if time_base.num <= 0 || time_base.den <= 0 {
                return None;
            }
            let ms = if (*s).duration > 0 {
                ff::av_rescale_q(
                    (*s).duration,
                    time_base,
                    ff::AVRational { num: 1, den: 1000 },
                )
            } else {
                (*input.fmt_ctx).duration / 1000
            };
            if ms <= 0 {
                return None;
            }
            let start = if (*s).start_time == ff::AV_NOPTS_VALUE {
                0
            } else {
                (*s).start_time
            };
            let rotation = if video { read_stream_rotation_cw(s) } else { 0 };
            let decoder = AvCodecCtx(ff::avcodec_alloc_context3(codec));
            if decoder.0.is_null()
                || ff::avcodec_parameters_to_context(decoder.0, (*s).codecpar) < 0
            {
                return None;
            }
            (*decoder.0).thread_count = 2;
            (*decoder.0).max_pixels = 8192 * 8192;
            (*decoder.0).max_samples = 4 * 1024 * 1024;
            if ff::avcodec_open2(decoder.0, codec, ptr::null_mut()) < 0 {
                return None;
            }
            Some(Self {
                decoder,
                input,
                stream,
                time_base,
                start,
                duration_ms: ms as u64,
                rotation,
            })
        }
    }

    /// Seek to a sync point, then decode to the requested timestamp. The
    /// callback consumes the frame before it is reused and returns true to stop.
    fn sample(
        &mut self,
        ms: u64,
        mut consume: impl FnMut(&mut ff::AVFrame, &ff::AVCodecContext, f64) -> Option<bool>,
    ) -> Option<()> {
        let packet = AvPacketBox::new().ok()?;
        let frame = AvFrameBox::new().ok()?;
        unsafe {
            let target = self.start.checked_add(ff::av_rescale_q(
                ms as i64,
                ff::AVRational { num: 1, den: 1000 },
                self.time_base,
            ))?;
            if ff::av_seek_frame(
                self.input.fmt_ctx,
                self.stream,
                target,
                ff::AVSEEK_FLAG_BACKWARD,
            ) < 0
            {
                return None;
            }
            ff::avcodec_flush_buffers(self.decoder.0);
            // Long GOPs can require many packets. Skip a broken or unseekable
            // stream instead of decoding an entire movie for a comparison.
            for _ in 0..4096 {
                if self.input._cancel_keepalive.load(Ordering::Relaxed) {
                    return None;
                }
                ff::av_packet_unref(packet.0);
                let status = ff::av_read_frame(self.input.fmt_ctx, packet.0);
                if status < 0 && status != ff::AVERROR_EOF {
                    return None;
                }
                if status >= 0 && (*packet.0).stream_index != self.stream {
                    continue;
                }
                let payload = if status < 0 { ptr::null() } else { packet.0 };
                if ff::avcodec_send_packet(self.decoder.0, payload) < 0 {
                    return None;
                }
                while ff::avcodec_receive_frame(self.decoder.0, frame.0) == 0 {
                    if self.input._cancel_keepalive.load(Ordering::Relaxed) {
                        return None;
                    }
                    let pts = (*frame.0).best_effort_timestamp;
                    if pts == ff::AV_NOPTS_VALUE {
                        continue;
                    }
                    let skip = target.saturating_sub(pts) as f64 * self.time_base.num as f64
                        / self.time_base.den as f64;
                    if consume(&mut *frame.0, &*self.decoder.0, skip)? {
                        return Some(());
                    }
                }
                if status < 0 {
                    break;
                }
            }
        }
        Some(())
    }
}

fn small_image(frame: &ff::AVFrame, decoder: &ff::AVCodecContext) -> Option<image::RgbImage> {
    if frame.width <= 0
        || frame.height <= 0
        || frame.format != decoder.pix_fmt as i32
        || frame.data[0].is_null()
    {
        return None;
    }
    // Output uses an FFmpeg-allocated frame so the scaler has the alignment
    // and row padding its SIMD paths expect.
    unsafe {
        let format = ff::AVPixelFormat::AV_PIX_FMT_RGB24;
        let ctx = SwsCtxBox(ff::sws_getContext(
            frame.width,
            frame.height,
            decoder.pix_fmt,
            SIDE,
            SIDE,
            format,
            ff::SwsFlags::SWS_AREA as i32,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null(),
        ));
        let out = AvFrameBox::new().ok()?;
        (*out.0).format = format as i32;
        (*out.0).width = SIDE;
        (*out.0).height = SIDE;
        if ctx.0.is_null() || ff::av_frame_get_buffer(out.0, 32) < 0 {
            return None;
        }
        if ff::sws_scale(
            ctx.0,
            frame.data.as_ptr().cast(),
            frame.linesize.as_ptr(),
            0,
            frame.height,
            (*out.0).data.as_mut_ptr(),
            (*out.0).linesize.as_mut_ptr(),
        ) != SIDE
        {
            return None;
        }
        let mut rgb = Vec::with_capacity((SIDE * SIDE * 3) as usize);
        for row in 0..SIDE {
            let start = (*out.0).data[0].add((row * (*out.0).linesize[0]) as usize);
            rgb.extend_from_slice(std::slice::from_raw_parts(start, (SIDE * 3) as usize));
        }
        image::RgbImage::from_raw(SIDE as u32, SIDE as u32, rgb)
    }
}

pub(crate) fn video(
    path: &Path,
    header: BlobHeader,
    stop: &Arc<AtomicBool>,
) -> Option<(u64, Vec<image::RgbImage>)> {
    let mut input = Sampler::open(path, header, stop, true)?;
    let mut frames = Vec::new();
    for part in [1, 3, 5, 7] {
        let time = input.duration_ms.saturating_mul(part) / 8;
        let mut found = None;
        input.sample(time, |frame, decoder, skip| {
            if skip > 0.025 {
                return Some(false);
            }
            found = small_image(frame, decoder);
            Some(true)
        })?;
        let image = found?;
        frames.push(match input.rotation {
            90 => image::imageops::rotate90(&image),
            180 => image::imageops::rotate180(&image),
            270 => image::imageops::rotate270(&image),
            _ => image,
        });
    }
    Some((input.duration_ms, frames))
}

pub(crate) type AudioWindows = Vec<Zeroizing<Vec<f32>>>;

pub(crate) fn audio(
    path: &Path,
    header: BlobHeader,
    stop: &Arc<AtomicBool>,
) -> Option<(u64, AudioWindows)> {
    let mut input = Sampler::open(path, header, stop, false)?;
    let mut windows = Vec::new();
    let window_ms = (input.duration_ms / 4).min(2400);
    let count = (window_ms * RATE as u64 / 1000) as usize;
    if count < 512 {
        return None;
    }
    for part in [1, 3, 5] {
        let time = input.duration_ms.saturating_mul(part) / 6 - window_ms / 2;
        let mut samples = Zeroizing::new(Vec::with_capacity(count));
        let resampler = SwrCtxBox(unsafe { ff::swr_alloc() });
        if resampler.0.is_null() {
            return None;
        }
        input.sample(time, |frame, _, skip| {
            if !(1000..=768000).contains(&frame.sample_rate)
                || !(1..=64).contains(&frame.ch_layout.nb_channels)
            {
                return None;
            }
            if skip * frame.sample_rate as f64 >= frame.nb_samples as f64 {
                return Some(false);
            }
            let out = AvFrameBox::new().ok()?;
            // One mono float plane. libswresample validates the input layout and
            // allocates the output buffers using the frame's actual sample count.
            unsafe {
                // PCM containers such as WAV often provide only a channel count.
                // swr_init picks a default layout and otherwise rejects those frames
                // on the next layout check as AVERROR_INPUT_CHANGED.
                if frame.ch_layout.order == ff::AVChannelOrder::AV_CHANNEL_ORDER_UNSPEC {
                    let channels = frame.ch_layout.nb_channels;
                    ff::av_channel_layout_uninit(&mut frame.ch_layout);
                    ff::av_channel_layout_default(&mut frame.ch_layout, channels);
                }
                (*out.0).format = ff::AVSampleFormat::AV_SAMPLE_FMT_FLT as i32;
                (*out.0).sample_rate = RATE;
                ff::av_channel_layout_default(&mut (*out.0).ch_layout, 1);
                if ff::swr_convert_frame(resampler.0, out.0, frame) < 0 {
                    return None;
                }
                let n = (*out.0).nb_samples;
                if n > 0 && !(*out.0).data[0].is_null() {
                    let data =
                        std::slice::from_raw_parts((*out.0).data[0].cast::<f32>(), n as usize);
                    let begin = if samples.is_empty() {
                        ((skip.max(0.0) * RATE as f64) as usize).min(data.len())
                    } else {
                        0
                    };
                    let end = (begin + count - samples.len()).min(data.len());
                    samples.extend_from_slice(&data[begin..end]);
                }
            }
            Some(samples.len() == count)
        })?;
        if samples.len() < count / 2 {
            return None;
        }
        windows.push(samples);
    }
    Some((input.duration_ms, windows))
}
