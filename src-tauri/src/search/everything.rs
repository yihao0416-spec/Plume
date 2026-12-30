use std::ffi::c_void;
use std::mem::size_of;
use std::sync::OnceLock;
use std::time::Instant;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
    FindWindowW, KillTimer, MsgWaitForMultipleObjectsEx, PeekMessageW, QUEUE_STATUS_FLAGS,
    RegisterClassW, SendMessageTimeoutW, SetTimer, TranslateMessage, CREATESTRUCTW, GWLP_USERDATA,
    GetWindowLongPtrW, SetWindowLongPtrW, MSG, MSGFLT_ALLOW, PM_REMOVE, SMTO_ABORTIFHUNG,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA, WM_CREATE, WM_TIMER, WNDCLASSW,
};

use crate::fs_engine::path_utils::{
    filetime_to_unix_ms, join_win_path, normalize_display_path, to_wide_null,
};
use crate::models::{SearchResponse, SearchResultItem};

const EVERYTHING_IPC_COPYDATA_QUERY2W: usize = 18;
const REPLY_COPYDATA_ID: u32 = 0x504C_554D; // "PLUM"

const EVERYTHING_IPC_QUERY2_REQUEST_NAME: u32 = 0x0000_0001;
const EVERYTHING_IPC_QUERY2_REQUEST_PATH: u32 = 0x0000_0002;
const EVERYTHING_IPC_QUERY2_REQUEST_SIZE: u32 = 0x0000_0010;
const EVERYTHING_IPC_QUERY2_REQUEST_DATE_MODIFIED: u32 = 0x0000_0040;

const EVERYTHING_IPC_MATCHPATH: u32 = 0x0000_0004;

const EVERYTHING_IPC_SORT_NAME_ASCENDING: u32 = 1;
const EVERYTHING_IPC_FOLDER: u32 = 0x0000_0001;

const TIMEOUT_TIMER_ID: usize = 1;
const IPC_TIMEOUT_MS: u32 = 2000;

// Custom private window message posted to the dedicated worker thread to wake the pump.
const WM_PLUME_WAKE: u32 = 0x8000 + 0x42; // WM_APP + 0x42

#[repr(C, packed)]
struct EverythingIpcQuery2Header {
    reply_hwnd: u32,
    reply_copydata_message: u32,
    search_flags: u32,
    offset: u32,
    max_results: u32,
    request_flags: u32,
    sort_type: u32,
}

struct ReplyContext {
    results: Vec<SearchResultItem>,
    total_items: u32,
    received: bool,
    done: bool,
}

struct ReplyWindowGuard(HWND);
impl Drop for ReplyWindowGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = KillTimer(self.0, TIMEOUT_TIMER_ID);
            let _ = DestroyWindow(self.0);
        }
    }
}

static CLASS_REGISTERED: OnceLock<bool> = OnceLock::new();
const REPLY_CLASS_NAME: &str = "PlumeEverythingIpcReplyWnd";

unsafe extern "system" fn reply_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CREATE => {
            let cs = lparam.0 as *const CREATESTRUCTW;
            if !cs.is_null() {
                let ctx_ptr = (*cs).lpCreateParams as isize;
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, ctx_ptr);
            }
            LRESULT(0)
        }
        WM_COPYDATA => {
            let ctx_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut ReplyContext;
            let cds = lparam.0 as *const COPYDATASTRUCT;
            if !ctx_ptr.is_null() && !cds.is_null() {
                let cds_ref = &*cds;
                if cds_ref.dwData == REPLY_COPYDATA_ID as usize
                    && !cds_ref.lpData.is_null()
                    && cds_ref.cbData >= 20
                {
                    let bytes = std::slice::from_raw_parts(
                        cds_ref.lpData as *const u8,
                        cds_ref.cbData as usize,
                    );
                    let (items, tot) = parse_everything_list2(bytes);
                    let ctx = &mut *ctx_ptr;
                    ctx.results = items;
                    ctx.total_items = tot;
                    ctx.received = true;
                    ctx.done = true;
                    return LRESULT(1);
                }
            }
            LRESULT(0)
        }
        WM_TIMER => {
            if wparam.0 == TIMEOUT_TIMER_ID {
                let ctx_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut ReplyContext;
                if !ctx_ptr.is_null() {
                    (*ctx_ptr).done = true;
                }
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_i64_le(bytes: &[u8], offset: usize) -> Option<i64> {
    let slice = bytes.get(offset..offset + 8)?;
    Some(i64::from_le_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_utf16_prefixed(bytes: &[u8], offset: &mut usize) -> Option<String> {
    let char_len = read_u32_le(bytes, *offset)? as usize;
    *offset += 4;
    let byte_len = char_len.checked_mul(2)?;
    let raw = bytes.get(*offset..*offset + byte_len)?;
    let mut u16s = Vec::with_capacity(char_len);
    for chunk in raw.chunks_exact(2) {
        u16s.push(u16::from_le_bytes([chunk[0], chunk[1]]));
    }
    // Advance past string + NUL terminator (2 bytes)
    *offset = (*offset).checked_add(byte_len)?.checked_add(2)?;
    Some(String::from_utf16_lossy(&u16s))
}

fn parse_everything_list2(bytes: &[u8]) -> (Vec<SearchResultItem>, u32) {
    let Some(totitems) = read_u32_le(bytes, 0) else {
        return (Vec::new(), 0);
    };
    let Some(numitems) = read_u32_le(bytes, 4) else {
        return (Vec::new(), 0);
    };
    let Some(request_flags) = read_u32_le(bytes, 12) else {
        return (Vec::new(), 0);
    };

    let mut out = Vec::with_capacity(numitems.min(4096) as usize);
    let items_base = 20usize; // 5 DWORDs header

    for i in 0..numitems as usize {
        let Some(item_off) = i.checked_mul(8).and_then(|v| items_base.checked_add(v)) else {
            break;
        };
        let Some(flags) = read_u32_le(bytes, item_off) else {
            break;
        };
        let Some(data_offset) = read_u32_le(bytes, item_off + 4) else {
            break;
        };

        let is_dir = (flags & EVERYTHING_IPC_FOLDER) != 0;
        let mut cursor = data_offset as usize;
        if cursor >= bytes.len() {
            continue;
        }
        let mut name = String::new();
        let mut parent_path = String::new();
        let mut size = 0u64;
        let mut modified_ms = 0i64;

        if (request_flags & EVERYTHING_IPC_QUERY2_REQUEST_NAME) != 0 {
            if let Some(n) = read_utf16_prefixed(bytes, &mut cursor) {
                name = n;
            } else {
                continue;
            }
        }
        if (request_flags & EVERYTHING_IPC_QUERY2_REQUEST_PATH) != 0 {
            if let Some(p) = read_utf16_prefixed(bytes, &mut cursor) {
                parent_path = normalize_display_path(&p);
            } else {
                continue;
            }
        }
        if (request_flags & EVERYTHING_IPC_QUERY2_REQUEST_SIZE) != 0 {
            if let Some(sz) = read_i64_le(bytes, cursor) {
                cursor += 8;
                size = if sz > 0 && !is_dir { sz as u64 } else { 0 };
            } else {
                continue;
            }
        }
        if (request_flags & EVERYTHING_IPC_QUERY2_REQUEST_DATE_MODIFIED) != 0 {
            if let (Some(lo), Some(hi)) = (read_u32_le(bytes, cursor), read_u32_le(bytes, cursor + 4))
            {
                if !(lo == u32::MAX && hi == u32::MAX) {
                    modified_ms = filetime_to_unix_ms(lo, hi);
                }
            } else {
                continue;
            }
        }

        if name.is_empty() {
            continue;
        }
        let full_path = if parent_path.is_empty() {
            name.clone()
        } else {
            join_win_path(&parent_path, &name)
        };

        out.push(SearchResultItem {
            name,
            parent_path,
            full_path,
            size,
            modified_ms,
            is_dir,
        });
    }

    (out, totitems)
}

fn ensure_reply_class_registered() -> bool {
    *CLASS_REGISTERED.get_or_init(|| {
        let class_w = to_wide_null(REPLY_CLASS_NAME);
        let hinstance = unsafe { GetModuleHandleW(PCWSTR::null()) }.unwrap_or_default();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(reply_wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_w.as_ptr()),
            ..Default::default()
        };
        let atom = unsafe { RegisterClassW(&wc) };
        atom != 0
    })
}

fn allow_wm_copydata(hwnd: HWND) {
    // Allow Everything (which may run elevated) to deliver WM_COPYDATA to our reply window under UIPI.
    unsafe {
        let _ = ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, None);
    }
}

/// Build the Everything search expression.
/// Scope is expressed via Everything's native `parent:` / `path:` operators or a quoted
/// backslash-terminated path with EVERYTHING_IPC_MATCHPATH so root paths (`C:\`) work too.
fn build_search_expr(query: &str, scope_path: &str) -> String {
    let clean_scope = normalize_display_path(scope_path);
    if clean_scope.is_empty() {
        return query.to_string();
    }
    let escaped = clean_scope.replace('"', "");
    let scope_term = format!("\"{}\\\"", escaped.trim_end_matches('\\'));
    format!("{scope_term} {query}")
}

fn run_everything_query_on_dedicated_thread(
    query: &str,
    scope_path: &str,
    request_id: u64,
    max_results: usize,
) -> Option<SearchResponse> {
    let start = Instant::now();
    let target_class = to_wide_null("EVERYTHING_TASKBAR_NOTIFICATION");
    let everything_hwnd = unsafe { FindWindowW(PCWSTR(target_class.as_ptr()), PCWSTR::null()) }.ok()?;
    if everything_hwnd.is_invalid() || everything_hwnd.0.is_null() {
        return None;
    }

    if !ensure_reply_class_registered() {
        return None;
    }

    let mut ctx = ReplyContext {
        results: Vec::new(),
        total_items: 0,
        received: false,
        done: false,
    };

    // Use a regular top-level window (owned by this dedicated thread, no message-only HWND limitations).
    let class_w = to_wide_null(REPLY_CLASS_NAME);
    let hinstance = unsafe { GetModuleHandleW(PCWSTR::null()) }.ok()?;
    let reply_hwnd = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_w.as_ptr()),
            PCWSTR::null(),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND::default(),
            None,
            hinstance,
            Some((&mut ctx as *mut ReplyContext) as *const c_void),
        )
    }
    .ok()?;

    if reply_hwnd.is_invalid() || reply_hwnd.0.is_null() {
        return None;
    }
    let _hwnd_guard = ReplyWindowGuard(reply_hwnd);
    allow_wm_copydata(reply_hwnd);

    let search_expr = build_search_expr(query, scope_path);
    let search_wide = to_wide_null(&search_expr);
    let header = EverythingIpcQuery2Header {
        reply_hwnd: reply_hwnd.0 as usize as u32,
        reply_copydata_message: REPLY_COPYDATA_ID,
        // MATCHPATH ensures folder-prefix expressions match descendants' paths.
        search_flags: if scope_path.trim().is_empty() {
            0
        } else {
            EVERYTHING_IPC_MATCHPATH
        },
        offset: 0,
        max_results: max_results as u32,
        request_flags: EVERYTHING_IPC_QUERY2_REQUEST_NAME
            | EVERYTHING_IPC_QUERY2_REQUEST_PATH
            | EVERYTHING_IPC_QUERY2_REQUEST_SIZE
            | EVERYTHING_IPC_QUERY2_REQUEST_DATE_MODIFIED,
        sort_type: EVERYTHING_IPC_SORT_NAME_ASCENDING,
    };

    let header_bytes = size_of::<EverythingIpcQuery2Header>();
    let str_bytes = search_wide.len() * 2;
    let mut payload = vec![0u8; header_bytes + str_bytes];
    unsafe {
        std::ptr::copy_nonoverlapping(
            (&header as *const EverythingIpcQuery2Header) as *const u8,
            payload.as_mut_ptr(),
            header_bytes,
        );
        std::ptr::copy_nonoverlapping(
            search_wide.as_ptr() as *const u8,
            payload.as_mut_ptr().add(header_bytes),
            str_bytes,
        );
    }

    let cds = COPYDATASTRUCT {
        dwData: EVERYTHING_IPC_COPYDATA_QUERY2W,
        cbData: payload.len() as u32,
        lpData: payload.as_mut_ptr() as *mut c_void,
    };

    unsafe {
        SetTimer(reply_hwnd, TIMEOUT_TIMER_ID, IPC_TIMEOUT_MS, None);
    }

    let mut send_result: usize = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            everything_hwnd,
            WM_COPYDATA,
            WPARAM(reply_hwnd.0 as usize),
            LPARAM((&cds as *const COPYDATASTRUCT) as isize),
            SMTO_ABORTIFHUNG,
            IPC_TIMEOUT_MS,
            Some(&mut send_result),
        )
    };

    if sent.0 != 0 && send_result != 0 {
        // Bounded non-blocking pump on a dedicated worker thread.
        // Never blocks indefinitely and never touches tokio blocking-pool thread queues.
        let deadline = Instant::now() + std::time::Duration::from_millis(IPC_TIMEOUT_MS as u64 + 100);
        let mut msg = MSG::default();
        while !ctx.done && Instant::now() < deadline {
            let mut got_any = false;
            unsafe {
                while PeekMessageW(&mut msg, HWND::default(), 0, 0, PM_REMOVE).as_bool() {
                    got_any = true;
                    if msg.message == WM_PLUME_WAKE {
                        continue;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            if !ctx.done {
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(50) as u32;
                if remaining == 0 {
                    break;
                }
                unsafe {
                    // Waits for thread messages (QS_ALLINPUT = 0x04FF) or timeout.
                    let _ = MsgWaitForMultipleObjectsEx(
                        None,
                        remaining,
                        QUEUE_STATUS_FLAGS(0x04FF),
                        Default::default(),
                    );
                }
            } else if !got_any {
                break;
            }
        }
    }

    if !ctx.received {
        return None;
    }

    let truncated = ctx.total_items as usize > ctx.results.len();
    Some(SearchResponse {
        request_id,
        engine: "everything".to_string(),
        results: ctx.results,
        elapsed_ms: start.elapsed().as_millis() as u64,
        truncated,
    })
}

/// Attempt to query a running Voidtools Everything instance via Win32 `WM_COPYDATA` IPC.
/// Runs on its own short-lived OS thread (not tokio's blocking pool) so message pumping is isolated.
pub fn query_everything_sync(
    query: &str,
    scope_path: &str,
    request_id: u64,
    max_results: usize,
) -> Option<SearchResponse> {
    let query_owned = query.to_string();
    let scope_owned = scope_path.to_string();
    let handle = std::thread::Builder::new()
        .name("plume-everything-ipc".to_string())
        .spawn(move || {
            run_everything_query_on_dedicated_thread(
                &query_owned,
                &scope_owned,
                request_id,
                max_results,
            )
        })
        .ok()?;
    handle.join().ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_u64(buf: &mut Vec<u8>, v: u64) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_str16(buf: &mut Vec<u8>, s: &str) {
        let u: Vec<u16> = s.encode_utf16().collect();
        push_u32(buf, u.len() as u32);
        for c in &u {
            buf.extend_from_slice(&c.to_le_bytes());
        }
        buf.extend_from_slice(&[0, 0]);
    }

    #[test]
    fn parses_synthetic_everything_list2_payload() {
        let req_flags = EVERYTHING_IPC_QUERY2_REQUEST_NAME
            | EVERYTHING_IPC_QUERY2_REQUEST_PATH
            | EVERYTHING_IPC_QUERY2_REQUEST_SIZE
            | EVERYTHING_IPC_QUERY2_REQUEST_DATE_MODIFIED;

        let mut entry_a = Vec::new();
        push_str16(&mut entry_a, "report.txt");
        push_str16(&mut entry_a, r"C:\docs");
        push_u64(&mut entry_a, 1234);
        push_u32(&mut entry_a, 0xFFFFFFFF);
        push_u32(&mut entry_a, 0xFFFFFFFF);

        let mut entry_b = Vec::new();
        push_str16(&mut entry_b, "docs");
        push_str16(&mut entry_b, "C:");
        push_u64(&mut entry_b, 0);
        push_u32(&mut entry_b, 0);
        push_u32(&mut entry_b, 0);

        let mut packet = Vec::new();
        push_u32(&mut packet, 5); // total items on disk
        push_u32(&mut packet, 2); // returned items
        push_u32(&mut packet, 0); // offset
        push_u32(&mut packet, req_flags);
        push_u32(&mut packet, 0); // reserved/sort
        // Item table: 2 * 8 bytes
        push_u32(&mut packet, 0); // flags
        push_u32(&mut packet, 36); // offset to entry_a
        push_u32(&mut packet, EVERYTHING_IPC_FOLDER);
        push_u32(&mut packet, 36 + entry_a.len() as u32);

        assert_eq!(packet.len(), 36);
        packet.extend_from_slice(&entry_a);
        packet.extend_from_slice(&entry_b);

        let (items, tot) = parse_everything_list2(&packet);
        assert_eq!(tot, 5);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "report.txt");
        assert_eq!(items[0].parent_path, r"C:\docs");
        assert_eq!(items[0].full_path, r"C:\docs\report.txt");
        assert_eq!(items[0].size, 1234);
        assert!(!items[0].is_dir);
        assert_eq!(items[1].name, "docs");
        assert_eq!(items[1].full_path, r"C:\docs");
        assert!(items[1].is_dir);
    }

    #[test]
    fn handles_truncated_packet_without_panic() {
        let (items, _) = parse_everything_list2(&[1, 0, 0]);
        assert!(items.is_empty());
        // Huge data_offset must not panic.
        let mut bad = Vec::new();
        push_u32(&mut bad, 1);
        push_u32(&mut bad, 1);
        push_u32(&mut bad, 0);
        push_u32(&mut bad, EVERYTHING_IPC_QUERY2_REQUEST_NAME);
        push_u32(&mut bad, 0);
        push_u32(&mut bad, 0);
        push_u32(&mut bad, u32::MAX);
        let (items2, _) = parse_everything_list2(&bad);
        assert!(items2.is_empty());
    }

    #[test]
    fn scoped_query_expression_formats() {
        assert_eq!(build_search_expr("foo", ""), "foo");
        assert_eq!(build_search_expr("foo", r"C:\"), r#""C:\" foo"#);
        assert_eq!(
            build_search_expr("foo", r"D:\my docs"),
            r#""D:\my docs\" foo"#
        );
    }
}
