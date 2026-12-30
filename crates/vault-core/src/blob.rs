use crate::crypto::{decrypt_aead, encrypt_aead, random_bytes};
use crate::error::{VaultError, VaultResult};
use bytes::Bytes;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zeroize::Zeroizing;

pub const BLOB_MAGIC: &[u8; 8] = b"RVBLOB01";
pub const DEFAULT_CHUNK_SIZE: u32 = 256 * 1024; // 256 KiB
pub const TAG_SIZE: usize = 16;
pub const HEADER_SIZE: u64 = 108; // 8 magic + 4 chunk_size + 8 plaintext_len + 16 file_id + 24 wrap_nonce + 48 wrapped_dek

#[derive(Clone)]
pub struct BlobHeader {
    pub chunk_size: u32,
    pub plaintext_len: u64,
    pub file_id: [u8; 16],
    pub dek: Zeroizing<[u8; 32]>,
}

pub struct EncryptedBlobInfo {
    pub blob_id: String,
    pub plaintext_len: u64,
    pub plaintext_sha256: [u8; 32],
    /// Up to first 4 KiB of plaintext captured during streaming encryption (for content sniffing, e.g. `.ts` text vs MPEG-TS).
    pub header_sample: Vec<u8>,
}

pub fn staging_blob_path(blobs_dir: &Path, blob_id: &str) -> PathBuf {
    blobs_dir.join(format!("{blob_id}.vblob.staging"))
}

pub fn final_blob_path(blobs_dir: &Path, blob_id: &str) -> PathBuf {
    blobs_dir.join(format!("{blob_id}.vblob"))
}

/// Promotes a staged blob (`<blob_id>.vblob.staging`) into its live path (`<blob_id>.vblob`).
pub fn promote_staged_blob(blobs_dir: &Path, blob_id: &str) -> VaultResult<()> {
    let staged = staging_blob_path(blobs_dir, blob_id);
    let final_p = final_blob_path(blobs_dir, blob_id);
    std::fs::rename(&staged, &final_p)?;
    Ok(())
}

/// Removes an uncommitted staged blob (`<blob_id>.vblob.staging`) best-effort.
pub fn cleanup_staged_blob(blobs_dir: &Path, blob_id: &str) {
    let _ = std::fs::remove_file(staging_blob_path(blobs_dir, blob_id));
}

fn chunk_nonce(file_id: &[u8; 16], chunk_index: u64) -> [u8; 24] {
    let mut nonce = [0u8; 24];
    nonce[..16].copy_from_slice(file_id);
    nonce[16..24].copy_from_slice(&chunk_index.to_le_bytes());
    nonce
}

fn chunk_aad(file_id: &[u8; 16], chunk_index: u64, is_last: bool) -> [u8; 25] {
    let mut aad = [0u8; 25];
    aad[..16].copy_from_slice(file_id);
    aad[16..24].copy_from_slice(&chunk_index.to_le_bytes());
    aad[24] = u8::from(is_last);
    aad
}

fn read_chunk_fill<R: Read>(reader: &mut R, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        match reader.read(&mut buf[total..])? {
            0 => break,
            n => total += n,
        }
    }
    Ok(total)
}

/// Encrypts an arbitrary stream into a chunked AEAD blob file at `blobs_dir/<blob_id>.vblob`.
/// Zero plaintext is ever written to disk. Uses one-chunk lookahead so unknown-length streams
/// can still authenticate the final chunk via AAD.
pub fn encrypt_stream_to_blob<R: Read>(
    reader: R,
    file_wrap_key: &[u8; 32],
    blobs_dir: &Path,
) -> VaultResult<EncryptedBlobInfo> {
    encrypt_stream_to_blob_opts(reader, file_wrap_key, blobs_dir, true)
}

/// Same as `encrypt_stream_to_blob`, with configurable per-file `sync_all` for high-throughput
/// batch imports of thousands of small files (where durability is anchored at batch index commit).
pub fn encrypt_stream_to_blob_opts<R: Read>(
    reader: R,
    file_wrap_key: &[u8; 32],
    blobs_dir: &Path,
    fsync_blob: bool,
) -> VaultResult<EncryptedBlobInfo> {
    encrypt_stream_to_blob_inner(reader, file_wrap_key, blobs_dir, fsync_blob, false)
}

/// Encrypts a stream into a staging file (`<blob_id>.vblob.staging`) invisible to orphan salvage
/// until explicitly promoted to `<blob_id>.vblob` upon atomic index commit.
pub fn encrypt_stream_to_staging_blob<R: Read>(
    reader: R,
    file_wrap_key: &[u8; 32],
    blobs_dir: &Path,
    fsync_blob: bool,
) -> VaultResult<EncryptedBlobInfo> {
    encrypt_stream_to_blob_inner(reader, file_wrap_key, blobs_dir, fsync_blob, true)
}

fn encrypt_stream_to_blob_inner<R: Read>(
    mut reader: R,
    file_wrap_key: &[u8; 32],
    blobs_dir: &Path,
    fsync_blob: bool,
    keep_staged: bool,
) -> VaultResult<EncryptedBlobInfo> {
    std::fs::create_dir_all(blobs_dir)?;

    let uuid = Uuid::new_v4();
    let blob_id = uuid.to_string();
    let file_id = *uuid.as_bytes();
    let chunk_size = DEFAULT_CHUNK_SIZE;
    let dek = Zeroizing::new(random_bytes::<32>());

    let target_path = if keep_staged {
        staging_blob_path(blobs_dir, &blob_id)
    } else {
        final_blob_path(blobs_dir, &blob_id)
    };
    let tmp_path = blobs_dir.join(format!("{blob_id}.vblob.tmp"));

    let res = (|| -> VaultResult<(u64, [u8; 32], Vec<u8>)> {
        let mut out = OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&tmp_path)?;

        // Reserve space for header
        out.write_all(&[0u8; HEADER_SIZE as usize])?;

        let mut cur_buf = vec![0u8; chunk_size as usize];
        let mut next_buf = vec![0u8; chunk_size as usize];
        let mut hasher = Sha256::new();
        let mut header_sample = Vec::new();

        let mut cur_len = read_chunk_fill(&mut reader, &mut cur_buf)?;
        let mut total_plaintext: u64 = 0;
        let mut chunk_index: u64 = 0;

        while cur_len > 0 {
            if header_sample.len() < 4096 {
                let take = (4096 - header_sample.len()).min(cur_len);
                header_sample.extend_from_slice(&cur_buf[..take]);
            }
            hasher.update(&cur_buf[..cur_len]);

            let next_len = read_chunk_fill(&mut reader, &mut next_buf)?;
            let is_last = next_len == 0;

            let nonce = chunk_nonce(&file_id, chunk_index);
            let aad = chunk_aad(&file_id, chunk_index, is_last);
            let ciphertext = encrypt_aead(&dek, &nonce, &cur_buf[..cur_len], &aad)?;
            out.write_all(&ciphertext)?;

            total_plaintext += cur_len as u64;
            chunk_index += 1;

            std::mem::swap(&mut cur_buf, &mut next_buf);
            cur_len = next_len;
        }

        // Build authenticated header
        let mut header_prefix = [0u8; 36];
        header_prefix[0..8].copy_from_slice(BLOB_MAGIC);
        header_prefix[8..12].copy_from_slice(&chunk_size.to_le_bytes());
        header_prefix[12..20].copy_from_slice(&total_plaintext.to_le_bytes());
        header_prefix[20..36].copy_from_slice(&file_id);

        let wrap_nonce = random_bytes::<24>();
        let wrapped_dek = encrypt_aead(file_wrap_key, &wrap_nonce, &*dek, &header_prefix)?;
        debug_assert_eq!(wrapped_dek.len(), 48);

        let mut header = [0u8; HEADER_SIZE as usize];
        header[0..36].copy_from_slice(&header_prefix);
        header[36..60].copy_from_slice(&wrap_nonce);
        header[60..108].copy_from_slice(&wrapped_dek);

        out.seek(SeekFrom::Start(0))?;
        out.write_all(&header)?;
        out.flush()?;
        if fsync_blob {
            out.sync_all()?;
        }
        drop(out);

        std::fs::rename(&tmp_path, &target_path)?;
        let digest: [u8; 32] = hasher.finalize().into();
        Ok((total_plaintext, digest, header_sample))
    })();

    match res {
        Ok((plaintext_len, plaintext_sha256, header_sample)) => Ok(EncryptedBlobInfo {
            blob_id,
            plaintext_len,
            plaintext_sha256,
            header_sample,
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp_path);
            let _ = std::fs::remove_file(&target_path);
            Err(e)
        }
    }
}

pub fn expected_encrypted_size(plaintext_len: u64, chunk_size: u32) -> u64 {
    if plaintext_len == 0 {
        return HEADER_SIZE;
    }
    let cs = chunk_size as u64;
    let num_chunks = plaintext_len.div_ceil(cs);
    HEADER_SIZE + plaintext_len + num_chunks * (TAG_SIZE as u64)
}

pub fn open_blob_header(path: &Path, file_wrap_key: &[u8; 32]) -> VaultResult<BlobHeader> {
    let mut file = File::open(path)?;
    let disk_len = file.metadata()?.len();
    if disk_len < HEADER_SIZE {
        return Err(VaultError::Crypto("加密文件头不完整".to_string()));
    }

    let mut header = [0u8; HEADER_SIZE as usize];
    file.read_exact(&mut header)?;

    if &header[0..8] != BLOB_MAGIC {
        return Err(VaultError::Crypto("加密文件魔数无效".to_string()));
    }

    let chunk_size = u32::from_le_bytes(header[8..12].try_into().unwrap());
    if chunk_size == 0 || chunk_size > 16 * 1024 * 1024 {
        return Err(VaultError::Crypto("非法的分块大小".to_string()));
    }

    let plaintext_len = u64::from_le_bytes(header[12..20].try_into().unwrap());
    let mut file_id = [0u8; 16];
    file_id.copy_from_slice(&header[20..36]);

    let mut wrap_nonce = [0u8; 24];
    wrap_nonce.copy_from_slice(&header[36..60]);

    let dek_vec = decrypt_aead(file_wrap_key, &wrap_nonce, &header[60..108], &header[0..36])?;
    if dek_vec.len() != 32 {
        return Err(VaultError::Crypto("解封后的 DEK 长度异常".to_string()));
    }
    let mut dek = Zeroizing::new([0u8; 32]);
    dek.copy_from_slice(&dek_vec);

    // A restore may put another intact blob under a live entry's filename.
    // Vault filenames carry the ID assigned on import. Leave arbitrary paths
    // usable by the standalone reader for recovery and inspection.
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        let name = name.strip_suffix(".staging").unwrap_or(name);
        if let Some(id) = name
            .strip_suffix(".vblob")
            .and_then(|s| Uuid::parse_str(s).ok())
        {
            if id.as_bytes() != &file_id {
                return Err(VaultError::Conflict(
                    "文件与保险箱记录不匹配，请检查备份或运行健康检查".into(),
                ));
            }
        }
    }

    let expected = expected_encrypted_size(plaintext_len, chunk_size);
    if disk_len != expected {
        return Err(VaultError::Crypto(format!(
            "加密文件大小不匹配，可能被截断或篡改（期望 {expected}，实际 {disk_len}）"
        )));
    }

    Ok(BlobHeader {
        chunk_size,
        plaintext_len,
        file_id,
        dek,
    })
}

/// Chunk-by-chunk random-access decrypting reader for HTTP Range streaming and exports.
pub struct BlobRangeReader {
    file: File,
    header: BlobHeader,
    range_start: u64,
    range_end: u64, // inclusive
    next_chunk: u64,
    last_chunk: u64,
    total_chunks: u64,
    done: bool,
}

impl BlobRangeReader {
    pub fn open(
        path: PathBuf,
        header: BlobHeader,
        range_start: u64,
        range_end: u64,
    ) -> VaultResult<Self> {
        let file = File::open(path)?;
        if header.plaintext_len == 0 {
            return Ok(Self {
                file,
                header,
                range_start: 0,
                range_end: 0,
                next_chunk: 0,
                last_chunk: 0,
                total_chunks: 0,
                done: true,
            });
        }

        if range_start > range_end || range_end >= header.plaintext_len {
            return Err(VaultError::RangeNotSatisfiable);
        }

        let cs = header.chunk_size as u64;
        let total_chunks = header.plaintext_len.div_ceil(cs);
        let first_chunk = range_start / cs;
        let last_chunk = range_end / cs;

        Ok(Self {
            file,
            header,
            range_start,
            range_end,
            next_chunk: first_chunk,
            last_chunk,
            total_chunks,
            done: false,
        })
    }

    /// Reads and decrypts the next chunk in the requested byte range.
    pub fn next_bytes(&mut self) -> VaultResult<Option<Bytes>> {
        if self.done || self.next_chunk > self.last_chunk {
            self.done = true;
            return Ok(None);
        }

        let idx = self.next_chunk;
        let cs = self.header.chunk_size as u64;
        let is_last_file_chunk = idx + 1 == self.total_chunks;

        let chunk_plain_start = idx * cs;
        let chunk_plain_len = if is_last_file_chunk {
            self.header.plaintext_len - chunk_plain_start
        } else {
            cs
        };
        let chunk_cipher_len = (chunk_plain_len as usize) + TAG_SIZE;

        // O(1) seek directly to chunk offset on disk
        let disk_offset = HEADER_SIZE + idx * (cs + TAG_SIZE as u64);
        self.file.seek(SeekFrom::Start(disk_offset))?;

        let mut cipher_buf = vec![0u8; chunk_cipher_len];
        self.file.read_exact(&mut cipher_buf)?;

        let nonce = chunk_nonce(&self.header.file_id, idx);
        let aad = chunk_aad(&self.header.file_id, idx, is_last_file_chunk);
        let plain = decrypt_aead(&self.header.dek, &nonce, &cipher_buf, &aad)?;

        let slice_start = if self.range_start > chunk_plain_start {
            (self.range_start - chunk_plain_start) as usize
        } else {
            0
        };
        let chunk_plain_end = chunk_plain_start + chunk_plain_len - 1;
        let slice_end_inclusive = if self.range_end < chunk_plain_end {
            (self.range_end - chunk_plain_start) as usize
        } else {
            plain.len() - 1
        };

        self.next_chunk += 1;
        if self.next_chunk > self.last_chunk {
            self.done = true;
        }

        Ok(Some(Bytes::copy_from_slice(
            &plain[slice_start..=slice_end_inclusive],
        )))
    }
}

/// Seekable (`Read + Seek`) random-access decrypting reader over an encrypted `.vblob` file.
/// Decrypts only the exact 256 KiB chunks touched by container/media metadata parsers (O(1) seek,
/// zero plaintext temp files on disk, bounded 4-chunk = 1 MiB RAM cache avoiding interleaved A/V
/// re-decryption thrashing even on 10 GB videos).
pub struct BlobSeekReader {
    file: File,
    header: BlobHeader,
    total_chunks: u64,
    pos: u64,
    cached_chunks: Vec<(u64, Vec<u8>)>,
}

impl BlobSeekReader {
    const MAX_CACHED_CHUNKS: usize = 4;

    pub fn open(path: &Path, header: BlobHeader) -> VaultResult<Self> {
        let file = File::open(path)?;
        let total_chunks = if header.plaintext_len == 0 {
            0
        } else {
            header.plaintext_len.div_ceil(header.chunk_size as u64)
        };
        Ok(Self {
            file,
            header,
            total_chunks,
            pos: 0,
            cached_chunks: Vec::with_capacity(Self::MAX_CACHED_CHUNKS),
        })
    }

    pub fn len(&self) -> u64 {
        self.header.plaintext_len
    }

    pub fn is_empty(&self) -> bool {
        self.header.plaintext_len == 0
    }

    fn load_chunk(&mut self, idx: u64) -> std::io::Result<&[u8]> {
        if let Some(pos) = self.cached_chunks.iter().position(|(c, _)| *c == idx) {
            // Move hit to back (MRU)
            if pos + 1 < self.cached_chunks.len() {
                let entry = self.cached_chunks.remove(pos);
                self.cached_chunks.push(entry);
            }
            return Ok(self.cached_chunks.last().unwrap().1.as_slice());
        }
        let cs = self.header.chunk_size as u64;
        let is_last = idx + 1 == self.total_chunks;
        let plain_start = idx * cs;
        let plain_len = if is_last {
            self.header.plaintext_len - plain_start
        } else {
            cs
        };
        let cipher_len = (plain_len as usize) + TAG_SIZE;
        let disk_offset = HEADER_SIZE + idx * (cs + TAG_SIZE as u64);
        self.file.seek(SeekFrom::Start(disk_offset))?;
        let mut cipher_buf = vec![0u8; cipher_len];
        self.file.read_exact(&mut cipher_buf)?;

        let nonce = chunk_nonce(&self.header.file_id, idx);
        let aad = chunk_aad(&self.header.file_id, idx, is_last);
        let plain = decrypt_aead(&self.header.dek, &nonce, &cipher_buf, &aad)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))?;
        if self.cached_chunks.len() >= Self::MAX_CACHED_CHUNKS {
            self.cached_chunks.remove(0);
        }
        self.cached_chunks.push((idx, plain));
        Ok(self.cached_chunks.last().unwrap().1.as_slice())
    }
}

impl Read for BlobSeekReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() || self.pos >= self.header.plaintext_len {
            return Ok(0);
        }
        let cs = self.header.chunk_size as u64;
        let chunk_idx = self.pos / cs;
        let offset_in_chunk = (self.pos % cs) as usize;
        let chunk = self.load_chunk(chunk_idx)?;
        if offset_in_chunk >= chunk.len() {
            return Ok(0);
        }
        let avail = chunk.len() - offset_in_chunk;
        let to_copy = avail.min(buf.len());
        buf[..to_copy].copy_from_slice(&chunk[offset_in_chunk..offset_in_chunk + to_copy]);
        self.pos += to_copy as u64;
        Ok(to_copy)
    }
}

impl Seek for BlobSeekReader {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let len = self.header.plaintext_len as i128;
        let next: i128 = match style {
            SeekFrom::Start(n) => n as i128,
            SeekFrom::Current(d) => (self.pos as i128) + (d as i128),
            SeekFrom::End(d) => len + (d as i128),
        };
        if next < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "cannot seek before start of blob",
            ));
        }
        self.pos = next as u64;
        Ok(self.pos)
    }
}

pub fn decrypt_all_to_vec(
    path: &Path,
    file_wrap_key: &[u8; 32],
    max_bytes: u64,
) -> VaultResult<Vec<u8>> {
    let header = open_blob_header(path, file_wrap_key)?;
    if header.plaintext_len > max_bytes {
        return Err(VaultError::InvalidInput(format!(
            "文件过大（{} 字节），超出直接文本读取限制（{} 字节）",
            header.plaintext_len, max_bytes
        )));
    }
    if header.plaintext_len == 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(header.plaintext_len as usize);
    let mut reader = BlobRangeReader::open(
        path.to_path_buf(),
        header.clone(),
        0,
        header.plaintext_len - 1,
    )?;
    while let Some(chunk) = reader.next_bytes()? {
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub fn decrypt_to_writer<W: Write>(
    path: &Path,
    file_wrap_key: &[u8; 32],
    writer: W,
) -> VaultResult<u64> {
    decrypt_to_writer_with_progress(path, file_wrap_key, writer, |_| Ok(()))
}

fn decrypt_to_writer_with_progress(
    path: &Path,
    file_wrap_key: &[u8; 32],
    mut writer: impl Write,
    mut on_written: impl FnMut(u64) -> VaultResult<()>,
) -> VaultResult<u64> {
    let header = open_blob_header(path, file_wrap_key)?;
    if header.plaintext_len == 0 {
        return Ok(0);
    }
    let mut reader = BlobRangeReader::open(
        path.to_path_buf(),
        header.clone(),
        0,
        header.plaintext_len - 1,
    )?;
    let mut written = 0u64;
    while let Some(chunk) = reader.next_bytes()? {
        writer.write_all(&chunk)?;
        written += chunk.len() as u64;
        on_written(written)?;
    }
    Ok(written)
}

/// Atomically decrypts a blob to `dest_path` using a staging temporary file in `dest_path`'s
/// parent directory. If decryption or disk write fails on any chunk, the staging file is deleted
/// and any pre-existing file at `dest_path` remains completely untouched.
pub fn decrypt_to_path_atomic(
    blob_path: &Path,
    file_wrap_key: &[u8; 32],
    dest_path: &Path,
    fsync: bool,
) -> VaultResult<u64> {
    let (staged, n) =
        decrypt_to_staging_file(blob_path, file_wrap_key, dest_path, fsync, |_| Ok(()))?;
    staged.persist(dest_path).map_err(|e| e.error)?;
    Ok(n)
}

/// Keep the temporary file in the target directory for atomic publication.
/// Dropping the returned path discards uncommitted plaintext on any failure.
pub(crate) fn decrypt_to_staging_file(
    blob_path: &Path,
    file_wrap_key: &[u8; 32],
    dest_path: &Path,
    fsync: bool,
    on_written: impl FnMut(u64) -> VaultResult<()>,
) -> VaultResult<(tempfile::TempPath, u64)> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut out = tempfile::Builder::new()
        .prefix(".rv_export_")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    let n = decrypt_to_writer_with_progress(blob_path, file_wrap_key, &mut out, on_written)?;
    out.flush()?;
    if fsync {
        out.as_file().sync_all()?;
    }
    Ok((out.into_temp_path(), n))
}

/// Verifies BOTH the authenticated blob header AND every encrypted 256 KiB AEAD chunk payload
/// without writing any plaintext to disk. Detects equal-length bit flips in any chunk.
pub fn verify_blob_full_aead(path: &Path, file_wrap_key: &[u8; 32]) -> VaultResult<u64> {
    let never_cancel = std::sync::atomic::AtomicBool::new(false);
    verify_blob_full_aead_with_progress(path, file_wrap_key, &never_cancel, |_| {})
}

/// Chunk-by-chunk AEAD verification with millisecond-responsive cancellation and live byte progress.
pub fn verify_blob_full_aead_with_progress<F>(
    path: &Path,
    file_wrap_key: &[u8; 32],
    cancel: &std::sync::atomic::AtomicBool,
    mut on_chunk_bytes: F,
) -> VaultResult<u64>
where
    F: FnMut(u64),
{
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(VaultError::Cancelled("已取消完整性校验".to_string()));
    }
    let header = open_blob_header(path, file_wrap_key)?;
    if header.plaintext_len == 0 {
        return Ok(0);
    }
    let mut reader = BlobRangeReader::open(
        path.to_path_buf(),
        header.clone(),
        0,
        header.plaintext_len - 1,
    )?;
    let mut chunk_idx = 0u64;
    let mut total = 0u64;
    loop {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(VaultError::Cancelled("已取消完整性校验".to_string()));
        }
        match reader.next_bytes() {
            Ok(Some(bytes)) => {
                let n = bytes.len() as u64;
                total += n;
                chunk_idx += 1;
                on_chunk_bytes(n);
            }
            Ok(None) => break,
            Err(e) => {
                return Err(VaultError::Crypto(format!(
                    "第 {chunk_idx} 分块 AEAD 校验失败: {e}"
                )));
            }
        }
    }
    if total != header.plaintext_len {
        return Err(VaultError::Crypto(format!(
            "解密字节总数不一致（期望 {}，实际 {}）",
            header.plaintext_len, total
        )));
    }
    Ok(total)
}
