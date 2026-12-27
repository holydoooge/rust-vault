//! Win11 asks the HWND under the pointer for HTMAXBUTTON. WebView2 owns that
//! hit test, so give just the visible maximize button a paint-free child HWND.
//! The HTML button still provides the icon, keyboard handling and fallback.
use std::cell::Cell;
use tauri::{Emitter, WebviewWindow};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
            Input::KeyboardAndMouse::{
                GetCapture, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TME_NONCLIENT,
                TRACKMOUSEEVENT,
            },
            WindowsAndMessaging::*,
        },
    },
};

const CLASS: PCWSTR = w!("RustVault.MaximizeHitTarget");

#[derive(serde::Deserialize)]
pub(crate) struct Bounds {
    // WebView client coordinates, already converted to physical pixels.
    left: i32,
    right: i32,
    bottom: i32,
}

impl Bounds {
    fn rect(self, client: RECT, resize_border: i32) -> Option<RECT> {
        // Ignore stale / empty layouts. Leave the top resize strip to Tauri.
        (self.left >= 0
            && self.left < self.right
            && self.right <= client.right
            && self.bottom > resize_border
            && self.bottom <= client.bottom)
            .then_some(RECT {
                left: self.left,
                top: resize_border,
                right: self.right,
                bottom: self.bottom,
            })
    }
}

struct Button {
    window: WebviewWindow,
    hovered: Cell<bool>,
}

#[tauri::command]
pub(crate) fn sync_snap_button(window: WebviewWindow, bounds: Option<Bounds>) {
    if window.label() != "main" {
        return;
    }
    // All HWNDs and the state owned by the child stay on the window thread.
    let owner = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(parent) = owner.hwnd() {
            unsafe { position(parent, owner, bounds) };
        }
    });
}

unsafe fn position(parent: HWND, window: WebviewWindow, bounds: Option<Bounds>) {
    let existing = FindWindowExW(Some(parent), None, CLASS, None).ok();
    let mut client = RECT::default();
    let border = if IsZoomed(parent).as_bool() {
        0
    } else {
        GetSystemMetricsForDpi(SM_CYFRAME, GetDpiForWindow(parent))
    };
    let rect = bounds.and_then(|b| {
        GetClientRect(parent, &mut client).ok()?;
        b.rect(client, border)
    });
    let Some(rect) = rect else {
        // Fullscreen media must receive input over the whole client area.
        if let Some(child) = existing {
            let _ = DestroyWindow(child);
        }
        return;
    };

    let child = match existing {
        Some(child) => child,
        None => {
            let Ok(module) = GetModuleHandleW(None) else {
                return;
            };
            let instance = HINSTANCE(module.0);
            let class = WNDCLASSW {
                lpfnWndProc: Some(button_proc),
                lpszClassName: CLASS,
                hInstance: instance,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            };
            // Re-entering from fullscreen reuses the same registered class.
            RegisterClassW(&class);
            let Ok(child) = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                CLASS,
                None,
                WS_CHILD | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                Some(parent),
                None,
                Some(instance),
                None,
            ) else {
                return;
            };
            // Transfer ownership after successful creation, before showing.
            let state = Box::new(Button {
                window,
                hovered: Cell::new(false),
            });
            SetWindowLongPtrW(child, GWLP_USERDATA, Box::into_raw(state) as isize);
            child
        }
    };
    if SetWindowPos(
        child,
        Some(HWND_TOP),
        rect.left,
        rect.top,
        rect.right - rect.left,
        rect.bottom - rect.top,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
    )
    .is_err()
    {
        let _ = DestroyWindow(child);
    }
}

unsafe fn hover(child: HWND, active: bool) {
    // Only button_proc and position access this slot, on the same UI thread.
    let ptr = GetWindowLongPtrW(child, GWLP_USERDATA) as *const Button;
    let Some(button) = ptr.as_ref() else { return };
    if button.hovered.replace(active) == active {
        return;
    }
    let window = button.window.clone();
    if active {
        let _ = TrackMouseEvent(&mut TRACKMOUSEEVENT {
            cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
            dwFlags: TME_LEAVE | TME_NONCLIENT,
            hwndTrack: child,
            dwHoverTime: 0,
        });
    }
    let _ = window.emit("snap-button-hover", active);
}

unsafe extern "system" fn button_proc(child: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => return LRESULT(HTMAXBUTTON as isize),
        WM_NCMOUSEMOVE => hover(child, true),
        WM_NCMOUSELEAVE => hover(child, false),
        WM_NCLBUTTONDOWN => {
            let _ = SetCapture(child);
            return LRESULT(0);
        }
        WM_LBUTTONUP | WM_NCLBUTTONUP => {
            // Dragging out, losing capture, or releasing over the flyout cancels the click.
            if GetCapture() == child {
                let _ = ReleaseCapture();
                let mut cursor = POINT::default();
                let mut rect = RECT::default();
                if GetCursorPos(&mut cursor).is_ok()
                    && GetWindowRect(child, &mut rect).is_ok()
                    && windows::Win32::Graphics::Gdi::PtInRect(&rect, cursor).as_bool()
                {
                    if let Ok(parent) = GetParent(child) {
                        let command = if IsZoomed(parent).as_bool() {
                            SC_RESTORE
                        } else {
                            SC_MAXIMIZE
                        };
                        let _ = PostMessageW(
                            Some(parent),
                            WM_SYSCOMMAND,
                            WPARAM(command as usize),
                            LPARAM(0),
                        );
                    }
                } else {
                    hover(child, false);
                }
            }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let ptr = SetWindowLongPtrW(child, GWLP_USERDATA, 0) as *mut Button;
            if !ptr.is_null() {
                drop(Box::from_raw(ptr));
            }
        }
        _ => {}
    }
    DefWindowProcW(child, msg, wp, lp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hit_target_preserves_resize_strip_and_neighboring_buttons() {
        for scale in [1.0_f64, 1.25, 1.5, 2.0] {
            let px = |n: i32| (n as f64 * scale).round() as i32;
            let client = RECT {
                right: px(960),
                bottom: px(600),
                ..Default::default()
            };
            let button = || Bounds {
                left: px(868),
                right: px(914),
                bottom: px(32),
            };
            for top in [0, px(4)] {
                let rect = button().rect(client, top).unwrap();
                assert_eq!(
                    (rect.left, rect.top, rect.right, rect.bottom),
                    (px(868), top, px(914), px(32))
                );
            }
            assert!(button().rect(RECT::default(), 0).is_none());
            assert!(button().rect(client, px(32)).is_none());
            assert!(Bounds {
                left: px(914),
                ..button()
            }
            .rect(client, 0)
            .is_none());
        }
    }
}
