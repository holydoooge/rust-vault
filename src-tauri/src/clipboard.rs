//! Pure in-memory Windows clipboard guard for RustVault.
//!
//! - Writes raster images directly from RAM (`CF_DIB` + `PNG`) with zero temporary disk files.
//! - Marks clipboard entries with Windows 10/11 privacy exclusion formats so they are NOT recorded
//!   in `Win+V` Clipboard History and NOT synced to Microsoft Cloud Clipboard.
//! - Tracks `GetClipboardSequenceNumber()` so `clear_if_owned()` on vault lock / idle-timeout / exit
//!   empties the clipboard if and only if it still holds RustVault's sensitive image.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use vault_core::models::ClipboardImagePayload;

pub struct ClipboardGuard {
    lock: Mutex<()>,
    has_owned: AtomicBool,
    owned_seq: AtomicU32,
}

impl Default for ClipboardGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl ClipboardGuard {
    pub fn new() -> Self {
        Self {
            lock: Mutex::new(()),
            has_owned: AtomicBool::new(false),
            owned_seq: AtomicU32::new(0),
        }
    }

    pub fn set_image(
        &self,
        payload: &ClipboardImagePayload,
        authorized: impl FnOnce() -> bool,
    ) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap();
        // Serialize with lock-time clearing so a slow decode can't repopulate
        // the clipboard once its originating desktop session has ended.
        if !authorized() {
            return Err(vault_core::error::VaultError::Locked.to_string());
        }
        let seq = platform::write_image_to_clipboard(&payload.dib_bytes, &payload.png_bytes)?;
        self.owned_seq.store(seq, Ordering::SeqCst);
        self.has_owned.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Clears the OS clipboard ONLY if RustVault owns the current clipboard sequence number.
    /// Returns `true` if clipboard contents were actually cleared.
    pub fn clear_if_owned(&self) -> bool {
        let _guard = self.lock.lock().unwrap();
        if !self.has_owned.load(Ordering::SeqCst) {
            return false;
        }
        let expected_seq = self.owned_seq.load(Ordering::SeqCst);
        let cleared = platform::clear_clipboard_if_sequence_matches(expected_seq);
        self.has_owned.store(false, Ordering::SeqCst);
        cleared
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::thread;
    use std::time::Duration;

    const CF_DIB: u32 = 8;
    const GMEM_MOVEABLE: u32 = 0x0002;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hWndNewOwner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(uFormat: u32, hMem: *mut c_void) -> *mut c_void;
        fn RegisterClipboardFormatW(lpszFormat: *const u16) -> u32;
        fn GetClipboardSequenceNumber() -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> *mut c_void;
        fn GlobalLock(hMem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(hMem: *mut c_void) -> i32;
        fn GlobalFree(hMem: *mut c_void) -> *mut c_void;
    }

    struct ClipboardSession;

    impl ClipboardSession {
        fn open() -> Result<Self, String> {
            for attempt in 0..12 {
                // SAFETY: Passing NULL associates the open clipboard with the current task.
                let ok = unsafe { OpenClipboard(null_mut()) };
                if ok != 0 {
                    return Ok(Self);
                }
                if attempt < 11 {
                    thread::sleep(Duration::from_millis(15));
                }
            }
            Err("系统剪贴板正被其他程序占用，请稍后重试".to_string())
        }
    }

    impl Drop for ClipboardSession {
        fn drop(&mut self) {
            // SAFETY: Paired with a successful OpenClipboard call.
            unsafe {
                CloseClipboard();
            }
        }
    }

    fn register_format(name: &str) -> Option<u32> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: `wide` is a valid null-terminated UTF-16 string.
        let fmt = unsafe { RegisterClipboardFormatW(wide.as_ptr()) };
        if fmt == 0 {
            None
        } else {
            Some(fmt)
        }
    }

    fn set_clipboard_bytes(format: u32, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Err("剪贴板数据为空".to_string());
        }
        // SAFETY: Standard Win32 GMEM_MOVEABLE allocation + copy + transfer to SetClipboardData.
        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE, data.len());
            if hmem.is_null() {
                return Err("系统内存不足，无法分配剪贴板缓冲区".to_string());
            }
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                GlobalFree(hmem);
                return Err("无法锁定剪贴板内存缓冲区".to_string());
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
            GlobalUnlock(hmem);

            let res = SetClipboardData(format, hmem);
            if res.is_null() {
                // Ownership was NOT transferred on failure, so we must free `hmem`.
                GlobalFree(hmem);
                return Err(format!("写入系统剪贴板失败（格式 {format}）"));
            }
        }
        Ok(())
    }

    pub fn write_image_to_clipboard(dib_bytes: &[u8], png_bytes: &[u8]) -> Result<u32, String> {
        {
            let _session = ClipboardSession::open()?;
            // SAFETY: Clipboard is open and owned by this session.
            if unsafe { EmptyClipboard() } == 0 {
                return Err("清空旧剪贴板内容失败".to_string());
            }

            // Primary universal Windows bitmap format (24-bit BGR, alpha composited on white)
            set_clipboard_bytes(CF_DIB, dib_bytes)?;

            // Lossless PNG format for modern apps (Chrome, Word, Figma, modern WeChat/Telegram)
            if let Some(png_fmt) = register_format("PNG") {
                let _ = set_clipboard_bytes(png_fmt, png_bytes);
            }

            // Windows 10/11 privacy exclusion flags: keep vault images out of Win+V History & Cloud Sync
            if let Some(fmt) = register_format("ExcludeClipboardContentFromMonitorProcessing") {
                let _ = set_clipboard_bytes(fmt, &1u32.to_le_bytes());
            }
            if let Some(fmt) = register_format("CanIncludeInClipboardHistory") {
                let _ = set_clipboard_bytes(fmt, &0u32.to_le_bytes());
            }
            if let Some(fmt) = register_format("CanUploadToCloudClipboard") {
                let _ = set_clipboard_bytes(fmt, &0u32.to_le_bytes());
            }
        } // ClipboardSession closes here before reading final sequence number.

        // SAFETY: Read-only Win32 sequence counter.
        Ok(unsafe { GetClipboardSequenceNumber() })
    }

    pub fn clear_clipboard_if_sequence_matches(expected_seq: u32) -> bool {
        // SAFETY: Read-only Win32 sequence counter.
        if unsafe { GetClipboardSequenceNumber() } != expected_seq {
            return false;
        }
        let Ok(_session) = ClipboardSession::open() else {
            return false;
        };
        // Re-check after acquiring clipboard lock to avoid racing with another app's copy.
        if unsafe { GetClipboardSequenceNumber() } != expected_seq {
            return false;
        }
        unsafe { EmptyClipboard() != 0 }
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn write_image_to_clipboard(_dib_bytes: &[u8], _png_bytes: &[u8]) -> Result<u32, String> {
        Err("当前操作系统暂不支持原生内存图片剪贴板".to_string())
    }

    pub fn clear_clipboard_if_sequence_matches(_expected_seq: u32) -> bool {
        false
    }
}
