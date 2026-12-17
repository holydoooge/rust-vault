import React, { useEffect, useRef, useState } from "react";
import {
  X,
  Info,
  Film,
  Music,
  Image as ImageIcon,
  FileText,
  ShieldCheck,
  Loader2,
  AlertCircle,
  Copy,
  Check,
  Subtitles,
  Camera,
  Folder,
  Hash,
} from "lucide-react";
import type { FileDetailsResponse, FileEntry } from "../types";
import { vaultApi } from "../api";
import { formatBytes, formatDate, kindLabel } from "../utils";
import { useI18n } from "../i18n";

function formatDuration(secs: number | null | undefined): string {
  if (secs == null || !Number.isFinite(secs) || secs < 0) return "—";
  const total = Math.round(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBitrate(bps: number | null | undefined): string {
  if (bps == null || bps <= 0) return "—";
  if (bps >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
}

function formatSampleRate(hz: number | null | undefined): string {
  if (hz == null || hz <= 0) return "—";
  if (hz >= 1000) {
    const khz = hz / 1000;
    return Number.isInteger(khz) ? `${khz} kHz (${hz.toLocaleString()} Hz)` : `${khz.toFixed(1)} kHz (${hz.toLocaleString()} Hz)`;
  }
  return `${hz} Hz`;
}

interface RowProps {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  copyValue?: string;
}

const InfoRow: React.FC<RowProps> = ({ label, value, mono, copyValue }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!copyValue) return;
    try {
      await navigator.clipboard.writeText(copyValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex items-start justify-between gap-3 py-1.5 text-xs border-b border-zinc-800/60 last:border-b-0">
      <span className="text-zinc-500 shrink-0">{label}</span>
      <div className="flex items-center gap-1.5 min-w-0 text-right">
        <span
          className={`text-zinc-200 break-all ${mono ? "font-mono text-[11px]" : ""}`}
        >
          {value}
        </span>
        {copyValue && (
          <button
            type="button"
            onClick={handleCopy}
            title={t("common.copy")}
            className="p-0.5 rounded text-zinc-500 hover:text-emerald-400 cursor-pointer shrink-0"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          </button>
        )}
      </div>
    </div>
  );
};

interface SectionProps {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}

const InfoSection: React.FC<SectionProps> = ({ title, icon, children }) => (
  <section className="rounded-xl bg-zinc-900/70 border border-zinc-800/80 p-3.5 space-y-1">
    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-300 uppercase tracking-wider pb-1.5 mb-1 border-b border-zinc-800/80">
      {icon}
      <span>{title}</span>
    </div>
    <div>{children}</div>
  </section>
);

const FileDetailsBody: React.FC<{ file: FileEntry }> = ({ file }) => {
  const { t } = useI18n();
  const [details, setDetails] = useState<FileDetailsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setDetails(null);

    vaultApi
      .getFileDetails(file.id)
      .then((res) => {
        if (!cancelled) setDetails(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [file.id, file.updated_at]);

  if (loading) {
    return (
      <div className="py-16 flex flex-col items-center justify-center gap-2.5 text-zinc-400">
        <Loader2 className="w-6 h-6 animate-spin text-emerald-500" />
        <span className="text-xs">{t("details.loading")}</span>
      </div>
    );
  }

  if (error || !details) {
    return (
      <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-4 text-xs text-rose-300 flex items-start gap-2">
        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
        <span>{error ?? t("details.loadError")}</span>
      </div>
    );
  }

  const { entry, folder_path, storage, image, media, text, pdf } = details;
  const hasExif = Boolean(
    image &&
      (image.camera_make ||
        image.camera_model ||
        image.taken_at ||
        image.orientation ||
        image.software)
  );

  // Quick summary pills
  const badges: string[] = [];
  if (image) {
    badges.push(image.format);
    if (image.width > 0 && image.height > 0) badges.push(`${image.width} × ${image.height}`);
    if (image.bits_per_pixel) badges.push(`${image.bits_per_pixel}-bit`);
  }
  if (media) {
    if (media.container) badges.push(media.container);
    if (media.video_tracks[0]) {
      const vt = media.video_tracks[0];
      badges.push(vt.codec);
      if (vt.width && vt.height) badges.push(`${vt.width} × ${vt.height}`);
      if (vt.fps) badges.push(`${vt.fps} fps`);
      if (vt.bit_depth) badges.push(`${vt.bit_depth}-bit`);
    } else if (media.audio_tracks[0]) {
      const at = media.audio_tracks[0];
      badges.push(at.codec);
      if (at.sample_rate_hz) badges.push(`${(at.sample_rate_hz / 1000).toFixed(1).replace(/\.0$/, "")} kHz`);
      if (at.bit_depth) badges.push(`${at.bit_depth}-bit`);
    }
    if (media.duration_secs) badges.push(formatDuration(media.duration_secs));
  }
  if (text) {
    badges.push(text.encoding);
    badges.push(t("details.linesUnit", { count: text.line_count.toLocaleString() }));
  }
  if (pdf) {
    if (pdf.version) badges.push(pdf.version);
    if (pdf.page_count) badges.push(t("details.pagesUnit", { count: pdf.page_count }));
  }

  return (
    <div className="space-y-3">
      {/* Header file title + summary chips */}
      <div className="rounded-xl bg-zinc-900/90 border border-zinc-800 p-3.5 space-y-2">
        <div className="text-sm font-semibold text-zinc-100 break-all leading-snug">
          {entry.name}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span className="px-2 py-0.5 rounded-md text-[11px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 font-medium">
            {kindLabel(entry.kind)}
          </span>
          <span className="px-2 py-0.5 rounded-md text-[11px] bg-zinc-800 text-zinc-300 font-mono">
            {formatBytes(entry.size)}
          </span>
          {badges.map((b, i) => (
            <span
              key={`${b}-${i}`}
              className="px-2 py-0.5 rounded-md text-[11px] bg-zinc-800/90 text-zinc-300 border border-zinc-700/70 font-mono"
            >
              {b}
            </span>
          ))}
        </div>
      </div>

      {/* 1. Image Technical Details */}
      {image && (
        <InfoSection
          title={t("details.imageSection")}
          icon={<ImageIcon className="w-3.5 h-3.5 text-emerald-400" />}
        >
          <InfoRow label={t("details.imageFormat")} value={image.format} />
          <InfoRow
            label={t("details.resolution")}
            value={
              image.width > 0 && image.height > 0
                ? `${image.width} × ${image.height} px`
                : t("details.vectorAdaptive")
            }
            mono
          />
          {image.width > 0 && image.height > 0 && (
            <>
              <InfoRow label={t("details.aspectRatio")} value={image.aspect_ratio} mono />
              <InfoRow
                label={t("details.totalPixels")}
                value={
                  image.megapixels >= 0.1
                    ? `${image.megapixels.toFixed(2)} MP (${(image.width * image.height).toLocaleString()} px)`
                    : `${(image.width * image.height).toLocaleString()} px`
                }
                mono
              />
            </>
          )}
          <InfoRow label={t("details.colorMode")} value={image.color_type} />
          {(image.bit_depth_per_channel || image.bits_per_pixel) && (
            <InfoRow
              label={t("details.bitDepth")}
              value={
                image.bits_per_pixel && image.bit_depth_per_channel
                  ? t("details.bitDepthBoth", {
                      bpp: image.bits_per_pixel,
                      bpc: image.bit_depth_per_channel,
                    })
                  : image.bits_per_pixel
                    ? `${image.bits_per_pixel}-bit`
                    : t("details.bitDepthChannel", { bpc: image.bit_depth_per_channel })
              }
              mono
            />
          )}
          <InfoRow
            label={t("details.alphaChannel")}
            value={image.has_alpha ? t("common.supported") : t("common.none")}
          />
          {image.chroma_subsampling && (
            <InfoRow label={t("details.chromaSubsampling")} value={image.chroma_subsampling} mono />
          )}
          {image.compression && <InfoRow label={t("details.compression")} value={image.compression} />}
          {image.frame_count && image.frame_count > 1 && (
            <InfoRow
              label={t("details.frameCount")}
              value={t("details.framesUnit", { count: image.frame_count })}
              mono
            />
          )}
          {image.dpi_x && image.dpi_y && (
            <InfoRow label={t("details.dpi")} value={`${image.dpi_x} × ${image.dpi_y} DPI`} mono />
          )}
        </InfoSection>
      )}

      {/* 1b. Camera / EXIF Info */}
      {image && hasExif && (
        <InfoSection
          title={t("details.exifSection")}
          icon={<Camera className="w-3.5 h-3.5 text-sky-400" />}
        >
          {image.camera_make && <InfoRow label={t("details.cameraMake")} value={image.camera_make} />}
          {image.camera_model && <InfoRow label={t("details.cameraModel")} value={image.camera_model} />}
          {image.taken_at && <InfoRow label={t("details.takenAt")} value={image.taken_at} mono />}
          {image.orientation && <InfoRow label={t("details.orientation")} value={image.orientation} />}
          {image.software && <InfoRow label={t("details.software")} value={image.software} />}
        </InfoSection>
      )}

      {/* 2. Video & Audio Container + Tracks */}
      {media && (
        <>
          <InfoSection
            title={t("details.mediaSection")}
            icon={
              media.video_tracks.length > 0 ? (
                <Film className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Music className="w-3.5 h-3.5 text-emerald-400" />
              )
            }
          >
            {media.container && <InfoRow label={t("details.container")} value={media.container} />}
            {media.duration_secs != null && (
              <InfoRow label={t("details.duration")} value={formatDuration(media.duration_secs)} mono />
            )}
            {media.overall_bitrate_bps != null && (
              <InfoRow
                label={t("details.overallBitrate")}
                value={formatBitrate(media.overall_bitrate_bps)}
                mono
              />
            )}
            {media.title && <InfoRow label={t("details.title")} value={media.title} />}
            {media.artist && <InfoRow label={t("details.artist")} value={media.artist} />}
            {media.album && <InfoRow label={t("details.album")} value={media.album} />}
            {media.year && <InfoRow label={t("details.year")} value={media.year} mono />}
            {media.encoder && <InfoRow label={t("details.encoder")} value={media.encoder} />}
          </InfoSection>

          {media.video_tracks.map((vt, idx) => (
            <InfoSection
              key={`v-${idx}`}
              title={
                media.video_tracks.length > 1
                  ? t("details.videoStreamN", { n: idx + 1 })
                  : t("details.videoSection")
              }
              icon={<Film className="w-3.5 h-3.5 text-amber-400" />}
            >
              <InfoRow label={t("details.videoCodec")} value={vt.codec} />
              {vt.profile && <InfoRow label={t("details.profile")} value={vt.profile} mono />}
              {vt.width && vt.height && (
                <InfoRow
                  label={t("details.videoResolution")}
                  value={`${vt.width} × ${vt.height} px`}
                  mono
                />
              )}
              {vt.aspect_ratio && (
                <InfoRow label={t("details.videoAspect")} value={vt.aspect_ratio} mono />
              )}
              {vt.fps != null && <InfoRow label={t("details.fps")} value={`${vt.fps} fps`} mono />}
              {vt.bit_depth != null && (
                <InfoRow label={t("details.videoBitDepth")} value={`${vt.bit_depth}-bit`} mono />
              )}
              {vt.bitrate_bps != null && (
                <InfoRow label={t("details.videoBitrate")} value={formatBitrate(vt.bitrate_bps)} mono />
              )}
            </InfoSection>
          ))}

          {media.audio_tracks.map((at, idx) => (
            <InfoSection
              key={`a-${idx}`}
              title={
                media.audio_tracks.length > 1
                  ? t("details.audioStreamN", { n: idx + 1 })
                  : t("details.audioSection")
              }
              icon={<Music className="w-3.5 h-3.5 text-sky-400" />}
            >
              <InfoRow label={t("details.audioCodec")} value={at.codec} />
              {at.sample_rate_hz != null && (
                <InfoRow
                  label={t("details.sampleRate")}
                  value={formatSampleRate(at.sample_rate_hz)}
                  mono
                />
              )}
              {at.channel_layout && (
                <InfoRow label={t("details.channelLayout")} value={at.channel_layout} />
              )}
              {at.bit_depth != null && (
                <InfoRow label={t("details.sampleBitDepth")} value={`${at.bit_depth}-bit`} mono />
              )}
              {at.bitrate_bps != null && (
                <InfoRow label={t("details.audioBitrate")} value={formatBitrate(at.bitrate_bps)} mono />
              )}
              {at.language && <InfoRow label={t("details.language")} value={at.language} mono />}
            </InfoSection>
          ))}

          {media.subtitle_tracks.length > 0 && (
            <InfoSection
              title={t("details.subtitleSection", { count: media.subtitle_tracks.length })}
              icon={<Subtitles className="w-3.5 h-3.5 text-violet-400" />}
            >
              {media.subtitle_tracks.map((st, idx) => (
                <InfoRow
                  key={`s-${idx}`}
                  label={t("details.subtitleN", { n: idx + 1 })}
                  value={[st.codec, st.language, st.name].filter(Boolean).join(" · ")}
                />
              ))}
            </InfoSection>
          )}
        </>
      )}

      {/* 3. Text Statistics */}
      {text && (
        <InfoSection
          title={t("details.textSection")}
          icon={<FileText className="w-3.5 h-3.5 text-emerald-400" />}
        >
          <InfoRow label={t("details.encoding")} value={text.encoding} />
          <InfoRow label={t("details.lineEnding")} value={text.line_ending} />
          <InfoRow
            label={t("details.totalLines")}
            value={`${t("details.linesUnit", { count: text.line_count.toLocaleString() })}${
              text.truncated ? t("details.truncatedNote") : ""
            }`}
            mono
          />
          <InfoRow label={t("details.totalChars")} value={text.char_count.toLocaleString()} mono />
          <InfoRow label={t("details.wordCount")} value={text.word_count.toLocaleString()} mono />
        </InfoSection>
      )}

      {/* 4. PDF Details */}
      {pdf && (
        <InfoSection
          title={t("details.pdfSection")}
          icon={<FileText className="w-3.5 h-3.5 text-rose-400" />}
        >
          {pdf.version && <InfoRow label={t("details.pdfVersion")} value={pdf.version} mono />}
          {pdf.page_count != null && (
            <InfoRow
              label={t("details.pdfPages")}
              value={t("details.pagesUnit", { count: pdf.page_count })}
              mono
            />
          )}
          <InfoRow
            label={t("details.pdfEncrypted")}
            value={pdf.encrypted ? t("common.encrypted") : t("common.none")}
          />
        </InfoSection>
      )}

      {/* 5. General Attributes */}
      <InfoSection
        title={t("details.basicSection")}
        icon={<Folder className="w-3.5 h-3.5 text-amber-400" />}
      >
        <InfoRow label={t("details.folderPath")} value={folder_path} mono />
        <InfoRow label={t("details.mimeType")} value={entry.mime_type} mono />
        <InfoRow
          label={t("details.originalSize")}
          value={t("details.bytesUnit", {
            formatted: formatBytes(entry.size),
            exact: entry.size.toLocaleString(),
          })}
          mono
        />
        <InfoRow label={t("details.createdAt")} value={formatDate(entry.created_at)} mono />
        <InfoRow label={t("details.updatedAt")} value={formatDate(entry.updated_at)} mono />
        {entry.deleted_at && (
          <InfoRow label={t("details.deletedAt")} value={formatDate(entry.deleted_at)} mono />
        )}
      </InfoSection>

      {/* 6. Vault Encryption & Storage */}
      <InfoSection
        title={t("details.storageSection")}
        icon={<ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />}
      >
        <InfoRow label={t("details.cipher")} value={storage.cipher} mono />
        <InfoRow
          label={t("details.encryptedSize")}
          value={`${formatBytes(storage.encrypted_disk_size)}`}
          mono
        />
        <InfoRow
          label={t("details.chunkLayout")}
          value={t("details.chunkLayoutValue", {
            count: storage.chunk_count,
            kib: Math.round(storage.chunk_size / 1024),
          })}
          mono
        />
        <InfoRow
          label={t("details.encryptedThumb")}
          value={storage.has_thumbnail ? t("common.generated") : t("common.none")}
        />
        <InfoRow
          label={t("details.blobId")}
          value={`${storage.blob_id.slice(0, 12)}...`}
          mono
          copyValue={storage.blob_id}
        />
        {storage.sha256 ? (
          <InfoRow
            label={t("details.sha256")}
            value={
              <span className="inline-flex items-center gap-1">
                <Hash className="w-3 h-3 text-zinc-500 shrink-0" />
                {storage.sha256.slice(0, 16)}...
              </span>
            }
            mono
            copyValue={storage.sha256}
          />
        ) : (
          <InfoRow label={t("details.integrity")} value={t("details.integrityValue")} />
        )}
      </InfoSection>
    </div>
  );
};

export const FileDetailsModal: React.FC<{
  file: FileEntry;
  onClose: () => void;
}> = ({ file, onClose }) => {
  const { t } = useI18n();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("details.modalTitle")}
      className="fixed inset-0 z-[90] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg max-h-[86vh] rounded-2xl bg-zinc-950 border border-zinc-800 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-zinc-800 bg-zinc-900/70 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Info className="w-4 h-4 text-emerald-400" />
            <span>{t("details.modalTitle")}</span>
          </div>
          <button
            type="button"
            aria-label={t("details.closeModalAria")}
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          <FileDetailsBody file={file} />
        </div>
      </div>
    </div>
  );
};

export const FileDetailsDrawer: React.FC<{
  file: FileEntry;
  open?: boolean;
  onClose: () => void;
}> = ({ file, open = true, onClose }) => {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(open);
  const mountedRef = useRef(open);
  mountedRef.current = mounted;
  const [visible, setVisible] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  // Keep the drawer mounted until the slide-out finishes. Wide video previews
  // reserve its width so the right-hand episode button stays reachable.
  useEffect(() => {
    if (open) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setMounted(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    } else if (mountedRef.current) {
      setVisible(false);
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
      closeTimerRef.current = window.setTimeout(() => {
        setMounted(false);
        closeTimerRef.current = null;
      }, 290);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  if (!mounted) return null;

  const stopBubble = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <aside
      data-testid="file-details-drawer"
      data-drawer-state={visible ? "open" : "closing"}
      aria-label={visible ? t("details.drawerAria") : undefined}
      aria-hidden={!visible}
      onTouchStart={stopBubble}
      onTouchMove={stopBubble}
      onTouchEnd={stopBubble}
      onPointerDown={stopBubble}
      onMouseDown={stopBubble}
      className={`absolute inset-0 md:inset-y-0 md:left-auto md:right-0 ${
        file.kind === "video" ? "md:relative md:shrink-0" : ""
      } z-[150] isolate w-full md:w-80 lg:w-96 border-l border-zinc-800/90 bg-zinc-950/96 shadow-2xl flex flex-col min-h-0 will-change-[translate,opacity] transition-[transform,translate,scale,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        visible
          ? "translate-y-0 md:translate-x-0 opacity-100 pointer-events-auto"
          : "translate-y-6 md:translate-y-0 md:translate-x-full opacity-0 pointer-events-none"
      }`}
    >
      <div className="h-11 px-4 border-b border-zinc-800/90 bg-zinc-900/50 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
          <Info className="w-3.5 h-3.5 text-emerald-400" />
          <span>{t("details.modalTitle")}</span>
        </div>
        <button
          type="button"
          aria-label={t("details.collapseDrawerAria")}
          onClick={onClose}
          className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 active:scale-90 transition cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto overscroll-contain touch-pan-y p-3.5">
        <FileDetailsBody file={file} />
      </div>
    </aside>
  );
};
