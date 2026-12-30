use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::copy_nonoverlapping;
use std::thread;
use std::time::Duration;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{GlobalFree, BOOL, HANDLE, HGLOBAL, HWND, POINT};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::System::Ole::CF_HDROP;
use windows::Win32::UI::Shell::{DragQueryFileW, DROPFILES, HDROP};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{normalize_display_path, strip_extended_prefix, to_wide_null};
use crate::models::ClipboardState;

const DROPEFFECT_COPY: u32 = 1;
const DROPEFFECT_MOVE: u32 = 2;

struct ClipboardGuard;

impl ClipboardGuard {
    /// Per Win32 docs, `OpenClipboard` must receive a valid window handle owned by
    /// the calling thread; passing NULL causes `EmptyClipboard` to fail (and makes
    /// `SetClipboardData` fail afterwards). `hwnd_raw` is Plume's main window HWND.
    fn open_with_retry(hwnd_raw: usize) -> AppResult<Self> {
        let hwnd = HWND(hwnd_raw as *mut std::ffi::c_void);
        for attempt in 0..10 {
            if hwnd_raw != 0 && unsafe { OpenClipboard(hwnd) }.is_ok() {
                return Ok(Self);
            }
            if attempt < 9 {
                thread::sleep(Duration::from_millis(15));
            }
        }
        Err(AppError::clipboard("无法打开 Windows 剪贴板，可能正被其他程序占用"))
    }
}

fn build_drop_effect_hglobal(drop_effect: u32) -> AppResult<HGLOBAL> {
    let heffect = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size_of::<u32>()) }
        .map_err(|e| AppError::clipboard(format!("分配 Preferred DropEffect 内存失败: {e}")))?;
    let ptr = unsafe { GlobalLock(heffect) };
    if ptr.is_null() {
        unsafe {
            let _ = GlobalFree(heffect);
        }
        return Err(AppError::clipboard("锁定 Preferred DropEffect 内存失败"));
    }
    unsafe {
        *(ptr as *mut u32) = drop_effect;
        let _ = GlobalUnlock(heffect);
    }
    Ok(heffect)
}

impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn preferred_drop_effect_format() -> AppResult<u32> {
    let name = to_wide_null("Preferred DropEffect");
    let fmt = unsafe { RegisterClipboardFormatW(PCWSTR(name.as_ptr())) };
    if fmt == 0 {
        return Err(AppError::clipboard("注册 Preferred DropEffect 剪贴板格式失败"));
    }
    Ok(fmt)
}

/// Build an HGLOBAL containing a Win32 `DROPFILES` struct followed by double-NUL UTF-16 paths.
/// Caller owns the returned HGLOBAL until transferred to Windows (clipboard or IDataObject).
pub fn build_hdrop_hglobal(paths: &[String]) -> AppResult<HGLOBAL> {
    let mut wide_chars: Vec<u16> = Vec::new();
    for p in paths {
        let clean = normalize_display_path(p);
        if clean.is_empty() {
            continue;
        }
        wide_chars.extend(clean.encode_utf16());
        wide_chars.push(0);
    }
    // Double NUL terminator
    wide_chars.push(0);

    let header_size = size_of::<DROPFILES>();
    let data_bytes = wide_chars.len() * size_of::<u16>();
    let total_bytes = header_size + data_bytes;

    let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_bytes) }
        .map_err(|e| AppError::clipboard(format!("分配 CF_HDROP 内存失败: {e}")))?;

    let ptr = unsafe { GlobalLock(hmem) };
    if ptr.is_null() {
        unsafe {
            let _ = GlobalFree(hmem);
        }
        return Err(AppError::clipboard("锁定 CF_HDROP 全局内存失败"));
    }

    unsafe {
        let header = DROPFILES {
            pFiles: header_size as u32,
            pt: POINT { x: 0, y: 0 },
            fNC: BOOL(0),
            fWide: BOOL(1),
        };
        copy_nonoverlapping(
            (&header as *const DROPFILES) as *const u8,
            ptr as *mut u8,
            header_size,
        );
        copy_nonoverlapping(
            wide_chars.as_ptr() as *const u8,
            (ptr as *mut u8).add(header_size),
            data_bytes,
        );
        let _ = GlobalUnlock(hmem);
    }

    Ok(hmem)
}

pub fn clipboard_set_files_sync(hwnd_raw: usize, paths: &[String], effect: &str) -> AppResult<()> {
    if paths.is_empty() {
        return Err(AppError::invalid_argument("剪贴板文件列表不能为空"));
    }
    if hwnd_raw == 0 {
        return Err(AppError::clipboard("无效的窗口句柄，无法打开剪贴板"));
    }

    let drop_effect = if effect.eq_ignore_ascii_case("move") {
        DROPEFFECT_MOVE
    } else {
        DROPEFFECT_COPY
    };

    // Prepare both payloads BEFORE EmptyClipboard so failures cannot wipe the
    // user's clipboard and leave it empty.
    let hdrop = build_hdrop_hglobal(paths)?;
    let fmt = match preferred_drop_effect_format() {
        Ok(f) => f,
        Err(e) => {
            unsafe {
                let _ = GlobalFree(hdrop);
            }
            return Err(e);
        }
    };
    let heffect = match build_drop_effect_hglobal(drop_effect) {
        Ok(h) => h,
        Err(e) => {
            unsafe {
                let _ = GlobalFree(hdrop);
            }
            return Err(e);
        }
    };

    let _guard = ClipboardGuard::open_with_retry(hwnd_raw)?;

    if unsafe { EmptyClipboard() }.is_err() {
        unsafe {
            let _ = GlobalFree(hdrop);
            let _ = GlobalFree(heffect);
        }
        return Err(AppError::clipboard("清空剪贴板失败"));
    }

    if unsafe { SetClipboardData(CF_HDROP.0 as u32, HANDLE(hdrop.0)) }.is_err() {
        unsafe {
            let _ = GlobalFree(hdrop);
            let _ = GlobalFree(heffect);
        }
        return Err(AppError::clipboard("写入 CF_HDROP 到剪贴板失败"));
    }
    // Ownership of hdrop now belongs to the OS clipboard.

    if unsafe { SetClipboardData(fmt, HANDLE(heffect.0)) }.is_err() {
        // CF_HDROP is already set and usable (Explorer defaults to copy/move);
        // do not free heffect only if SetClipboardData succeeded (here it failed, so free it).
        unsafe {
            let _ = GlobalFree(heffect);
        }
    }

    Ok(())
}

pub fn clipboard_get_files_sync(hwnd_raw: usize) -> AppResult<ClipboardState> {
    let _guard = ClipboardGuard::open_with_retry(hwnd_raw)?;

    let handle = match unsafe { GetClipboardData(CF_HDROP.0 as u32) } {
        Ok(h) if !h.is_invalid() => h,
        _ => {
            return Ok(ClipboardState {
                paths: Vec::new(),
                effect: "none".to_string(),
            });
        }
    };

    let hdrop = HDROP(handle.0 as *mut c_void);
    let count = unsafe { DragQueryFileW(hdrop, 0xFFFF_FFFF, None) };
    let mut paths = Vec::with_capacity(count as usize);

    for i in 0..count {
        let len = unsafe { DragQueryFileW(hdrop, i, None) };
        if len == 0 {
            continue;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let written = unsafe { DragQueryFileW(hdrop, i, Some(&mut buf)) };
        if written > 0 {
            let raw = String::from_utf16_lossy(&buf[..written as usize]);
            paths.push(strip_extended_prefix(&raw));
        }
    }

    if paths.is_empty() {
        return Ok(ClipboardState {
            paths,
            effect: "none".to_string(),
        });
    }

    let mut effect = "copy".to_string();
    if let Ok(fmt) = preferred_drop_effect_format() {
        if let Ok(eh) = unsafe { GetClipboardData(fmt) } {
            if !eh.is_invalid() {
                let hmem = HGLOBAL(eh.0);
                if unsafe { GlobalSize(hmem) } >= size_of::<u32>() {
                    let ptr = unsafe { GlobalLock(hmem) };
                    if !ptr.is_null() {
                        let val = unsafe { *(ptr as *const u32) };
                        unsafe {
                            let _ = GlobalUnlock(hmem);
                        }
                        if (val & DROPEFFECT_MOVE) != 0 {
                            effect = "move".to_string();
                        }
                    }
                }
            }
        }
    }

    Ok(ClipboardState { paths, effect })
}

#[tauri::command]
pub async fn clipboard_set_files(
    window: tauri::WebviewWindow,
    paths: Vec<String>,
    effect: String,
) -> AppResult<()> {
    let hwnd_raw = window
        .hwnd()
        .map(|h| h.0 as usize)
        .unwrap_or(0);
    tokio::task::spawn_blocking(move || clipboard_set_files_sync(hwnd_raw, &paths, &effect))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn clipboard_get_files(window: tauri::WebviewWindow) -> AppResult<ClipboardState> {
    let hwnd_raw = window
        .hwnd()
        .map(|h| h.0 as usize)
        .unwrap_or(0);
    tokio::task::spawn_blocking(move || clipboard_get_files_sync(hwnd_raw))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hdrop_hglobal_builds_dropfiles_header() {
        let paths = vec![r"C:\a b\文件.txt".to_string(), r"D:\dir\item".to_string()];
        let hglobal = build_hdrop_hglobal(&paths).expect("build hdrop");
        assert!(!hglobal.0.is_null());
        unsafe {
            let ptr = GlobalLock(hglobal);
            assert!(!ptr.is_null());
            let header = &*(ptr as *const DROPFILES);
            assert_eq!(header.pFiles as usize, size_of::<DROPFILES>());
            let is_wide = header.fWide.0;
            assert_eq!(is_wide, 1);
            let chars_ptr = (ptr as *const u8).add(size_of::<DROPFILES>()) as *const u16;
            let mut len = 0usize;
            while *chars_ptr.add(len) != 0 || *chars_ptr.add(len + 1) != 0 {
                len += 1;
            }
            assert!(len > paths[0].len());
            let _ = GlobalUnlock(hglobal);
            let _ = GlobalFree(hglobal);
        }
    }

    #[test]
    fn clipboard_payload_build_and_in_memory_roundtrip() {
        // Pure in-memory verification ONLY: never calls OpenClipboard/EmptyClipboard/SetClipboardData,
        // so running `cargo test` never touches the user's system clipboard.
        let paths = vec![
            r"C:\测试 目录\文件 甲.txt".to_string(),
            r"D:\Data\%USERNAME% literal\beta.log".to_string(),
            r"\\server\share\子目录\gamma (1).md".to_string(),
        ];
        let hdrop = build_hdrop_hglobal(&paths).expect("build hdrop hglobal");
        unsafe {
            let ptr = GlobalLock(hdrop);
            assert!(!ptr.is_null());
            let header = &*(ptr as *const DROPFILES);
            assert_eq!(header.pFiles as usize, size_of::<DROPFILES>());
            let f_wide = header.fWide.0;
            let f_nc = header.fNC.0;
            assert_eq!(f_wide, 1, "DROPFILES must be Unicode (fWide=1)");
            assert_eq!(f_nc, 0);

            let base = (ptr as *const u8).add(header.pFiles as usize) as *const u16;
            let mut cursor = 0usize;
            let mut parsed: Vec<String> = Vec::new();
            loop {
                let mut s = Vec::new();
                while *base.add(cursor) != 0 {
                    s.push(*base.add(cursor));
                    cursor += 1;
                }
                cursor += 1; // consume NUL
                if s.is_empty() {
                    break;
                }
                parsed.push(String::from_utf16(&s).expect("valid utf16 path"));
            }
            assert_eq!(parsed, paths, "UTF-16 double-NUL path list roundtrips verbatim in memory");
            assert_eq!(*base.add(cursor - 1), 0, "final double-NUL terminator present");

            let _ = GlobalUnlock(hdrop);
            let _ = GlobalFree(hdrop);
        }

        for (fx, expected) in [(DROPEFFECT_COPY, "copy"), (DROPEFFECT_MOVE, "move")] {
            let heff = build_drop_effect_hglobal(fx).expect("build drop effect hglobal");
            unsafe {
                let ptr = GlobalLock(heff) as *const u32;
                assert!(!ptr.is_null());
                assert_eq!(*ptr, fx, "Preferred DropEffect u32 value matches {expected}");
                let _ = GlobalUnlock(heff);
                let _ = GlobalFree(heff);
            }
        }
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetProcessWindowStation() -> isize;
        fn GetUserObjectInformationW(
            hobj: isize,
            nindex: i32,
            pvinfo: *mut std::ffi::c_void,
            nsize: u32,
            lpnlengthneeded: *mut u32,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcessId() -> u32;
        fn ProcessIdToSessionId(dwprocessid: u32, pSessionId: *mut u32) -> i32;
    }
    #[link(name = "advapi32")]
    extern "system" {
        fn GetTokenInformation(
            tokenhandle: isize,
            tokeninformationclass: u32,
            tokeninformation: *mut std::ffi::c_void,
            tokeninformationlength: u32,
            returnlength: *mut u32,
        ) -> i32;
        fn OpenProcessToken(
            processhandle: isize,
            desiredaccess: u32,
            tokenhandle: *mut isize,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut std::ffi::c_void, stringsid: *mut *mut u16) -> i32;
        fn LookupAccountNameW(
            systemname: *mut u16,
            accountname: *mut u16,
            sid: *mut std::ffi::c_void,
            cbsid: *mut u32,
            referenceddomainname: *mut u16,
            cbreferenceddomainname: *mut u32,
            peuse: *mut i32,
        ) -> i32;
    }
    #[repr(C)]
    struct WtsSessionInfoW {
        session_id: u32,
        p_win_station_name: *mut u16,
        state: i32,
    }
    #[link(name = "wtsapi32")]
    extern "system" {
        fn WTSEnumerateSessionsW(
            hserver: isize,
            reserved: u32,
            version: u32,
            pp_session_info: *mut *mut WtsSessionInfoW,
            p_count: *mut u32,
        ) -> i32;
        fn WTSQuerySessionInformationW(
            hserver: isize,
            sessionid: u32,
            wtsinfoclass: i32,
            pp_buffer: *mut *mut u16,
            p_bytes_returned: *mut u32,
        ) -> i32;
        fn WTSFreeMemory(p_memory: *mut std::ffi::c_void);
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn LocalFree(hmem: isize) -> isize;
        fn CloseHandle(hobject: isize) -> i32;
        fn GetComputerNameExW(nametype: u32, buffer: *mut u16, size: *mut u32) -> i32;
    }

    fn current_session_id() -> u32 {
        unsafe {
            let mut session_id: u32 = 0;
            assert_ne!(
                ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id),
                0,
                "ProcessIdToSessionId must succeed"
            );
            session_id
        }
    }

    fn current_window_station_name() -> String {
        unsafe {
            let ws = GetProcessWindowStation();
            assert_ne!(ws, 0, "GetProcessWindowStation returned NULL");
            let mut needed: u32 = 0;
            GetUserObjectInformationW(ws, 2, std::ptr::null_mut(), 0, &mut needed);
            assert!(needed > 0 && needed < 1024, "invalid window station name size");
            let mut buf = vec![0u16; (needed as usize / 2) + 4];
            assert_ne!(
                GetUserObjectInformationW(
                    ws,
                    2,
                    buf.as_mut_ptr() as *mut std::ffi::c_void,
                    (buf.len() * 2) as u32,
                    &mut needed,
                ),
                0,
                "GetUserObjectInformationW(Winsta) failed"
            );
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16_lossy(&buf[..end])
        }
    }

    fn current_user_sid_string() -> String {
        unsafe {
            let mut token: isize = 0;
            assert_ne!(
                OpenProcessToken(GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, &mut token),
                0,
                "OpenProcessToken failed"
            );
            let mut needed: u32 = 0;
            GetTokenInformation(token, 1 /* TokenUser */, std::ptr::null_mut(), 0, &mut needed);
            assert!(needed > 0, "GetTokenInformation size query failed");
            let mut buf = vec![0u8; needed as usize];
            assert_ne!(
                GetTokenInformation(token, 1, buf.as_mut_ptr() as *mut std::ffi::c_void, needed, &mut needed),
                0,
                "GetTokenInformation(TokenUser) failed"
            );
            let sid_ptr = *(buf.as_ptr() as *const *mut std::ffi::c_void);
            let mut str_sid: *mut u16 = std::ptr::null_mut();
            assert_ne!(ConvertSidToStringSidW(sid_ptr, &mut str_sid), 0, "ConvertSidToStringSidW failed");
            let mut len = 0usize;
            while *str_sid.add(len) != 0 {
                len += 1;
            }
            let out = String::from_utf16_lossy(std::slice::from_raw_parts(str_sid, len));
            LocalFree(str_sid as isize);
            CloseHandle(token);
            out
        }
    }

    fn computer_name_string() -> String {
        unsafe {
            let mut buf = vec![0u16; 256];
            let mut size = buf.len() as u32;
            assert_ne!(GetComputerNameExW(0, buf.as_mut_ptr(), &mut size), 0, "GetComputerNameExW failed");
            String::from_utf16_lossy(&buf[..size as usize])
        }
    }

    /// Counts how many WTS session-table rows exist for `target_session_id` (a real session has exactly 1).
    fn wts_session_entry_count(target_session_id: u32) -> usize {
        unsafe {
            let mut pp: *mut WtsSessionInfoW = std::ptr::null_mut();
            let mut count: u32 = 0;
            if WTSEnumerateSessionsW(0, 0, 1, &mut pp, &mut count) == 0 || pp.is_null() {
                return 0;
            }
            let mut matched = 0usize;
            for i in 0..count as usize {
                let info = &*pp.add(i);
                if info.session_id == target_session_id {
                    matched += 1;
                }
            }
            WTSFreeMemory(pp as *mut std::ffi::c_void);
            matched
        }
    }

    fn wts_query_session_string(session_id: u32, info_class: i32) -> Option<String> {
        unsafe {
            let mut buf: *mut u16 = std::ptr::null_mut();
            let mut bytes: u32 = 0;
            if WTSQuerySessionInformationW(0, session_id, info_class, &mut buf, &mut bytes) == 0 || buf.is_null() {
                return None;
            }
            let chars = (bytes as usize) / 2;
            let mut out = String::new();
            for i in 0..chars {
                let c = *buf.add(i);
                if c == 0 {
                    break;
                }
                out.push(char::from_u32(c as u32).unwrap_or('\u{FFFD}'));
            }
            WTSFreeMemory(buf as *mut std::ffi::c_void);
            Some(out.trim().to_string())
        }
    }

    /// Resolves a WTS login account name (`DOMAIN\user` or `user`) to its SID string via LookupAccountNameW.
    fn lookup_account_sid_string(account: &str) -> Option<String> {
        if account.trim().is_empty() {
            return None;
        }
        let wide: Vec<u16> = account.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let mut cb_sid: u32 = 0;
            let mut cb_dom: u32 = 0;
            let mut use_kind: i32 = 0;
            LookupAccountNameW(
                std::ptr::null_mut(),
                wide.as_ptr() as *mut u16,
                std::ptr::null_mut(),
                &mut cb_sid,
                std::ptr::null_mut(),
                &mut cb_dom,
                &mut use_kind,
            );
            if cb_sid == 0 {
                return None;
            }
            let mut sid_buf = vec![0u8; cb_sid as usize];
            let mut dom_buf = vec![0u16; (cb_dom as usize).max(1) + 1];
            let mut cb_dom2 = dom_buf.len() as u32;
            let ok = LookupAccountNameW(
                std::ptr::null_mut(),
                wide.as_ptr() as *mut u16,
                sid_buf.as_mut_ptr() as *mut std::ffi::c_void,
                &mut cb_sid,
                dom_buf.as_mut_ptr(),
                &mut cb_dom2,
                &mut use_kind,
            );
            if ok == 0 {
                return None;
            }
            let mut str_sid: *mut u16 = std::ptr::null_mut();
            if ConvertSidToStringSidW(sid_buf.as_mut_ptr() as *mut std::ffi::c_void, &mut str_sid) == 0 {
                return None;
            }
            let mut len = 0usize;
            while *str_sid.add(len) != 0 {
                len += 1;
            }
            let out = String::from_utf16_lossy(std::slice::from_raw_parts(str_sid, len));
            LocalFree(str_sid as isize);
            Some(out)
        }
    }

    /// Resolves WTS login user/domain to a SID. When WTS reports a non-empty domain (`WTSDomainName`), ONLY the
    /// exact domain-qualified `DOMAIN\user` is queried. Per LookupAccountNameW docs, a failed domain-qualified
    /// lookup MUST NOT fall back to the bare user name — Windows resolves bare names against local accounts first,
    /// so a local account with the same user name would be returned and misattributed to the domain. Fail closed
    /// with ("", "none") on any domain-qualified lookup failure; bare lookup is only used when WTS reported no domain.
    fn resolve_wts_login_account(user: &str, dom: &str) -> (String, String, String) {
        if user.trim().is_empty() {
            return (String::new(), String::new(), "none".to_string());
        }
        let (full, query, kind) = if !dom.trim().is_empty() {
            (format!("{dom}\\{user}"), format!("{dom}\\{user}"), "wts-domain-account-lookup")
        } else {
            (user.to_string(), user.to_string(), "wts-local-account-lookup")
        };
        let sid = lookup_account_sid_string(&query).unwrap_or_default();
        let source = if sid.is_empty() { "none" } else { kind };
        (full, sid, source.to_string())
    }

    /// WTS logged-on account identity for the current session: (login_user_name, resolved_sid, sid_source).
    /// The login identity comes ONLY from the WTS login account (`WTSUserName`/`WTSDomainName` -> LookupAccountNameW).
    /// Process SIDs and the current process token are NEVER used here.
    /// Combines WTS query API success flags with resolved strings. Bare-name lookup is permitted ONLY
    /// when BOTH API calls succeeded AND the domain string came back empty (`domain_query_ok == true && dom.is_empty()`).
    fn resolve_wts_login_account_with_status(
        user: &str,
        user_query_ok: bool,
        dom: &str,
        domain_query_ok: bool,
    ) -> (String, String, String) {
        if !user_query_ok || !domain_query_ok {
            let full = if !user.is_empty() && !dom.is_empty() {
                format!("{dom}\\{user}")
            } else if !user.is_empty() {
                user.to_string()
            } else {
                String::new()
            };
            return (full, String::new(), "none".to_string());
        }
        resolve_wts_login_account(user, dom)
    }

    fn wts_login_identity(session_id: u32) -> (String, String, String) {
        let user_opt = wts_query_session_string(session_id, 5); // WTSUserName: None = API failure, Some("") = empty
        let dom_opt = wts_query_session_string(session_id, 7); // WTSDomainName: None = API failure, Some("") = empty
        let (user, user_ok) = match &user_opt {
            Some(u) => (u.as_str(), true),
            None => ("", false),
        };
        let (dom, dom_ok) = match &dom_opt {
            Some(d) => (d.as_str(), true),
            None => ("", false),
        };
        resolve_wts_login_account_with_status(user, user_ok, dom, dom_ok)
    }

    fn json_get_string(json: &str, key: &str) -> Option<String> {
        let pat = format!("\"{key}\"");
        let pos = json.find(&pat)?;
        let rest = json[pos + pat.len()..].trim_start();
        let rest = rest.strip_prefix(':')?.trim_start();
        let rest = rest.strip_prefix('"')?;
        let end = rest.find('"')?;
        Some(rest[..end].to_string())
    }

    fn json_get_u32(json: &str, key: &str) -> Option<u32> {
        let pat = format!("\"{key}\"");
        let pos = json.find(&pat)?;
        let rest = json[pos + pat.len()..].trim_start();
        let rest = rest.strip_prefix(':')?.trim_start();
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse::<u32>().ok()
    }

    fn json_has_bool_true(json: &str, key: &str) -> bool {
        let pat = format!("\"{key}\"");
        json.find(&pat)
            .and_then(|pos| json[pos + pat.len()..].split_once(':'))
            .map(|(_, v)| v.trim_start().starts_with("true"))
            .unwrap_or(false)
    }

    fn is_valid_sid_text(s: &str) -> bool {
        let t = s.trim();
        if t.len() < 10 || !t.to_ascii_uppercase().starts_with("S-1-") {
            return false;
        }
        let subs: Vec<&str> = t[4..].split('-').collect();
        !subs.is_empty() && subs.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
    }

    /// Pure, testable isolation predicate (ZERO clipboard / Win32 calls).
    /// Returns `Ok(())` ONLY when the caller is provably isolated from the host desktop;
    /// returns `Err(reason)` for ANY isolation doubt — caller must PANIC on `Err`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn evaluate_isolation_gate(
        manifest: &str,
        expected_token: &str,
        session_id: u32,
        computer_name: &str,
        current_user_sid: &str,
        winsta_name: &str,
        expected_user_sid_env: Option<&str>,
        allowed_session_user_sids: Option<&str>,
        wts_session_count: usize,
        wts_login_user_name: Option<&str>,
        wts_login_sid_source: Option<&str>,
        wts_login_sid: Option<&str>,
    ) -> Result<(), String> {
        if expected_token.len() < 16 {
            return Err("token missing or too short".into());
        }
        let m_token = json_get_string(manifest, "token").unwrap_or_default();
        if m_token != expected_token {
            return Err("manifest token mismatch".into());
        }
        if !json_has_bool_true(manifest, "isolatedNativeTests") {
            return Err("manifest missing isolatedNativeTests:true".into());
        }
        if session_id == 0 {
            return Err("Session 0 is never an interactive user session".into());
        }
        if !winsta_name.eq_ignore_ascii_case("WinSta0") {
            return Err(format!("thread window station is {winsta_name}, expected WinSta0"));
        }

        let mode = json_get_string(manifest, "mode").unwrap_or_default();
        match mode.as_str() {
            "windows-sandbox" => {
                if !json_has_bool_true(manifest, "isolatedVm") || !json_has_bool_true(manifest, "clipboardRedirectionDisabled") {
                    return Err("sandbox manifest must assert isolatedVm:true and clipboardRedirectionDisabled:true".into());
                }
                let host_name = json_get_string(manifest, "hostComputerName").unwrap_or_default();
                let expected_vm = json_get_string(manifest, "expectedVmComputerName").unwrap_or_default();
                if host_name.is_empty() || expected_vm.is_empty() {
                    return Err("sandbox manifest missing hostComputerName / expectedVmComputerName".into());
                }
                if computer_name.eq_ignore_ascii_case(&host_name) {
                    return Err(format!("running computer name {computer_name} equals HOST computer name {host_name}"));
                }
                if !computer_name.eq_ignore_ascii_case(&expected_vm) {
                    return Err(format!("running computer name {computer_name} != expected VM computer name {expected_vm}"));
                }
                Ok(())
            }
            "separate-user" => {
                if !is_valid_sid_text(current_user_sid) {
                    return Err(format!("current user SID '{current_user_sid}' is empty or malformed"));
                }
                let forbidden_sid = json_get_string(manifest, "forbiddenUserSid").unwrap_or_default();
                if !is_valid_sid_text(&forbidden_sid) {
                    return Err("separate-user manifest missing or malformed forbiddenUserSid".into());
                }
                if current_user_sid.eq_ignore_ascii_case(&forbidden_sid) {
                    return Err(format!("current user SID {current_user_sid} equals forbidden host user SID (same user shares HKCU)"));
                }
                if let Some(all_forbidden) = allowed_session_user_sids {
                    for s in all_forbidden.split(',').map(|x| x.trim()).filter(|x| !x.is_empty()) {
                        if current_user_sid.eq_ignore_ascii_case(s) {
                            return Err(format!("current user SID {current_user_sid} is in forbidden user SIDs list"));
                        }
                    }
                }
                if let Some(expected_sid) = expected_user_sid_env {
                    if !is_valid_sid_text(expected_sid) || !current_user_sid.eq_ignore_ascii_case(expected_sid) {
                        return Err(format!("current user SID {current_user_sid} != expected child SID '{expected_sid}' (or expected SID is empty)"));
                    }
                }
                if let Some(ecs) = json_get_string(manifest, "expectedChildUserSid") {
                    if !ecs.is_empty() && (!is_valid_sid_text(&ecs) || !current_user_sid.eq_ignore_ascii_case(&ecs)) {
                        return Err(format!("current user SID {current_user_sid} != manifest expectedChildUserSid {ecs}"));
                    }
                }
                if let Some(forb_sess) = json_get_u32(manifest, "forbiddenSessionId") {
                    if forb_sess != 0 && session_id == forb_sess {
                        return Err(format!("current SessionId {session_id} equals forbidden interactive SessionId"));
                    }
                }
                // WTS login-account proof (fail closed): the kernel WTS session table must contain exactly ONE
                // row for our SessionId, its logged-on user name must be non-empty, its SID must come ONLY from
                // that WTS login account (userSidSource == "wts-account-lookup"), and that SID must equal our
                // process token SID. Process-enumeration/token-inferred SIDs never prove session login identity.
                if wts_session_count != 1 {
                    return Err(format!(
                        "WTS session table has {wts_session_count} entries for SessionId {session_id} (need exactly 1 to prove the logged-on account)"
                    ));
                }
                let wts_user = wts_login_user_name.unwrap_or_default().trim();
                if wts_user.is_empty() {
                    return Err("WTS session login userName is empty — cannot verify the session's logged-on account".into());
                }
                let wts_source = wts_login_sid_source.unwrap_or_default();
                if wts_source != "wts-account-lookup" && wts_source != "wts-domain-account-lookup" && wts_source != "wts-local-account-lookup" {
                    return Err(format!(
                        "WTS session userSidSource '{wts_source}' is not an exact WTS login account lookup — process-inferred or bare-name fallback SIDs never prove login identity"
                    ));
                }
                if wts_user.contains('\\') && wts_source == "wts-local-account-lookup" {
                    return Err(format!(
                        "WTS login userName '{wts_user}' is domain-qualified but userSidSource is 'wts-local-account-lookup' (bare-name fallback forbidden)"
                    ));
                }
                let wts_sid = wts_login_sid.unwrap_or_default().trim();
                if !is_valid_sid_text(wts_sid) {
                    return Err(format!("WTS session userSid '{wts_sid}' is empty or malformed"));
                }
                if !wts_sid.eq_ignore_ascii_case(current_user_sid) {
                    return Err(format!(
                        "WTS logged-on account SID {wts_sid} for SessionId {session_id} != current process user SID {current_user_sid}"
                    ));
                }
                Ok(())
            }
            other => Err(format!("unsupported isolation mode '{other}'")),
        }
    }

    fn assert_verified_isolated_session() -> (u32, String) {
        assert_eq!(
            std::env::var("PLUME_ISOLATED_CLIPBOARD_SESSION").as_deref(),
            Ok("1"),
            "isolation gate failed: PLUME_ISOLATED_CLIPBOARD_SESSION must be 1"
        );
        let token = std::env::var("PLUME_ISOLATED_TOKEN").expect("isolation gate: PLUME_ISOLATED_TOKEN missing");
        let manifest_path = std::env::var("PLUME_ISOLATED_MANIFEST").expect("isolation gate: PLUME_ISOLATED_MANIFEST missing");
        let manifest_raw = std::fs::read(&manifest_path).expect("isolation gate: manifest unreadable");
        let manifest_body = manifest_raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&manifest_raw);
        let manifest = String::from_utf8(manifest_body.to_vec()).expect("isolation gate: manifest not valid UTF-8");

        let cur_session = current_session_id();
        let winsta = current_window_station_name();
        let cur_sid = current_user_sid_string();
        let comp = computer_name_string();
        let expected_sid_env = std::env::var("PLUME_ISOLATED_USER_SID").ok();
        let forbidden_sids_csv = json_array_strings_joined(&manifest, "forbiddenUserSids");
        let wts_count = wts_session_entry_count(cur_session);
        let (wts_user, wts_sid, wts_source) = wts_login_identity(cur_session);

        if let Err(reason) = evaluate_isolation_gate(
            &manifest,
            &token,
            cur_session,
            &comp,
            &cur_sid,
            &winsta,
            expected_sid_env.as_deref(),
            forbidden_sids_csv.as_deref(),
            wts_count,
            Some(&wts_user),
            Some(&wts_source),
            Some(&wts_sid),
        ) {
            panic!("ISOLATION GATE REJECTED (refusing to touch real system clipboard): {reason}");
        }
        (cur_session, winsta)
    }

    fn json_array_strings_joined(json: &str, key: &str) -> Option<String> {
        let pat = format!("\"{key}\"");
        let pos = json.find(&pat)?;
        let rest = json[pos + pat.len()..].trim_start();
        let rest = rest.strip_prefix(':')?.trim_start();
        let inner = rest.strip_prefix('[')?;
        let end = inner.find(']')?;
        let items: Vec<&str> = inner[..end].split(',').filter_map(|s| s.trim().strip_prefix('"')?.strip_suffix('"')).collect();
        Some(items.join(","))
    }

    /// Real system clipboard roundtrip test. Runs ONLY inside a verified isolated Windows session
    /// (Windows Sandbox VM or a separate Windows user session). Every isolation failure PANICS
    /// (cargo reports FAILED, exit code != 0). Never silently returns/passes when gates fail.
    #[test]
    #[ignore = "writes to real system clipboard; run only via scripts/run-isolated-native-tests.ps1"]
    fn isolated_session_clipboard_roundtrip_uses_real_window_owner_and_sets_drop_effect() {
        let (session_id, winsta_name) = assert_verified_isolated_session();
        eprintln!(
            "ISOLATED_CLIPBOARD_SESSION_VERIFIED sessionId={session_id} winsta={winsta_name} userSid={}",
            current_user_sid_string()
        );

        use windows::Win32::System::DataExchange::GetClipboardOwner;
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_POPUP};

        let hwnd = unsafe {
            CreateWindowExW(
                Default::default(),
                PCWSTR(to_wide_null("STATIC").as_ptr()),
                PCWSTR(to_wide_null("PlumeClipboardTest").as_ptr()),
                WS_POPUP,
                0,
                0,
                0,
                0,
                HWND::default(),
                None,
                None,
                None,
            )
        }
        .expect("create static test window");
        assert!(!hwnd.0.is_null());
        let hwnd_raw = hwnd.0 as usize;

        let paths = vec![
            r"C:\Temp\测试 文件 1.txt".to_string(),
            r"D:\Data\folder (2)\alpha.log".to_string(),
        ];

        static CLIP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _lock = CLIP_LOCK.lock().unwrap();

        clipboard_set_files_sync(hwnd_raw, &paths, "move").expect("set files move");
        unsafe {
            let owner = GetClipboardOwner().unwrap_or_default();
            assert_eq!(owner.0, hwnd.0, "clipboard owner must be our window HWND");
        }
        let got_move = clipboard_get_files_sync(hwnd_raw).expect("get files move");
        assert_eq!(got_move.paths, paths);
        assert_eq!(got_move.effect, "move");

        clipboard_set_files_sync(hwnd_raw, &paths, "copy").expect("set files copy");
        let got_copy = clipboard_get_files_sync(hwnd_raw).expect("get files copy");
        assert_eq!(got_copy.paths, paths);
        assert_eq!(got_copy.effect, "copy");

        // Zero HWND is rejected with a clean error (never OpenClipboard(NULL)).
        assert!(clipboard_set_files_sync(0, &paths, "copy").is_err());

        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        eprintln!("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK paths_roundtrip_and_drop_effect_verified");
    }

    /// Read-only WTS probe test (never touches clipboard): exercises the real WTS FFI used by the
    /// separate-user isolation gate and proves the session login account resolves to our own token SID.
    /// Pure + real FFI verification that a failed DOMAIN\user lookup NEVER falls back to a local account
    /// that happens to share the same bare user name (read-only LookupAccountNameW; never touches clipboard).
    #[test]
    fn wts_domain_api_failure_never_triggers_bare_username_lookup() {
        let bare_user = std::env::var("USERNAME").unwrap_or_else(|_| "Admin".to_string());
        // Confirm bare username would resolve locally (decoy exists).
        let bare_sid = lookup_account_sid_string(&bare_user).unwrap_or_default();
        assert!(!bare_sid.is_empty(), "bare user decoy must exist on machine");

        // 1) WTSDomainName API FAILED (domain_query_ok=false), dom string empty, user query ok:
        //    MUST NOT run bare lookup -> sid="" source="none".
        let (full1, sid1, src1) = resolve_wts_login_account_with_status(&bare_user, true, "", false);
        assert_eq!(full1, bare_user);
        assert_eq!(sid1, "", "WTS domain API failure must return empty SID, never bare-name SID {bare_sid}");
        assert_eq!(src1, "none");

        // 2) Even if partial dom text present, domain_query_ok=false still refuses:
        let (_, sid2, src2) = resolve_wts_login_account_with_status(&bare_user, true, "BROKEN", false);
        assert!(sid2.is_empty() && src2 == "none");

        // 3) WTSUserName API FAILED: refuse too.
        let (_, sid3, src3) = resolve_wts_login_account_with_status(&bare_user, false, "", true);
        assert!(sid3.is_empty() && src3 == "none");

        // 4) Positive control: domain API SUCCEEDED with genuinely empty domain string -> bare lookup allowed & tagged local-only.
        let (_, ok_local_sid, ok_local_src) = resolve_wts_login_account_with_status(&bare_user, true, "", true);
        assert_eq!(ok_local_src, "wts-local-account-lookup", "only API-success + empty domain may use bare lookup");
        assert_eq!(ok_local_sid, bare_sid);

        // 5) domain_query_ok=false in gate inputs -> rejected:
        let manifest = "{\"isolatedNativeTests\":true,\"mode\":\"separate-user\",\"token\":\"tok_1234567890abcdef\"}";
        let gate_err = evaluate_isolation_gate(
            manifest, "tok_1234567890abcdef", 2, "HOST", "S-1-5-21-111-222-333-1002", "WinSta0",
            None, None, 1, Some("ADMIN\\Admin"), Some("none"), Some(""),
        );
        assert!(gate_err.is_err(), "gate rejects source='none' from failed WTS API");
    }

    #[test]
    fn domain_qualified_wts_lookup_failure_never_falls_back_to_same_named_local_account() {
        let bare_user = std::env::var("USERNAME").unwrap_or_else(|_| "Admin".to_string());
        // Bare user name resolves to SOME non-empty local account/group SID (the decoy for fallback!).
        let bare_lookup_sid = lookup_account_sid_string(&bare_user).unwrap_or_default();
        assert!(!bare_lookup_sid.is_empty(), "bare user name '{bare_user}' resolves to a local SID (decoy exists for fallback to grab)");

        // Non-existent domain + real bare user name: bare lookup would succeed, domain lookup MUST fail closed.
        let (full, sid, source) = resolve_wts_login_account(&bare_user, "NONEXISTENT_DOMAIN_XYZ_999");
        assert_eq!(full, format!("NONEXISTENT_DOMAIN_XYZ_999\\{bare_user}"));
        assert!(sid.is_empty(), "domain-qualified failure must return empty SID, got fallback SID {sid}");
        assert_ne!(sid, bare_lookup_sid, "domain lookup failure must never return bare-name decoy SID");
        assert_eq!(source, "none", "domain-qualified failure must report source='none', not fall back to bare user name");

        // Positive control: querying with the CURRENT PROCESS TOKEN's own domain\\user resolves to our real token SID.
        // (Use token SID's account from WTS login identity of current session to avoid bare-name alias ambiguity.)
        let session_id = current_session_id();
        let (tok_user, tok_sid, _) = wts_login_identity(session_id);
        assert!(!tok_sid.is_empty() && !tok_user.is_empty(), "current session must have resolvable WTS login identity");
        let pos_part = tok_user.split_once('\\').map(|(d, u)| (d.to_string(), u.to_string())).unwrap_or_else(|| (computer_name_string(), tok_user.clone()));
        let (_, good_sid, good_source) = resolve_wts_login_account(&pos_part.1, &pos_part.0);
        assert_eq!(good_source, "wts-domain-account-lookup");
        assert_eq!(good_sid.to_ascii_uppercase(), tok_sid.to_ascii_uppercase());
        // WTS reports empty domain -> bare user lookup is used and explicitly tagged local-only:
        let (_, no_dom_sid, no_dom_source) = resolve_wts_login_account(&bare_user, "");
        assert_eq!(no_dom_source, "wts-local-account-lookup");
        assert_eq!(no_dom_sid.to_ascii_uppercase(), bare_lookup_sid.to_ascii_uppercase());
        // Empty user -> fail closed:
        let (_, empty_sid, empty_src) = resolve_wts_login_account("", "ANY");
        assert!(empty_sid.is_empty() && empty_src == "none");
    }

    #[test]
    fn wts_login_identity_probe_matches_current_token_without_touching_clipboard() {
        let session_id = current_session_id();
        assert_ne!(session_id, 0, "current SessionId must be a real interactive session for this desktop test");
        let count = wts_session_entry_count(session_id);
        assert_eq!(count, 1, "WTS session table must contain exactly one row for the current SessionId");
        let (user, sid, source) = wts_login_identity(session_id);
        assert!(!user.trim().is_empty(), "WTS login user name must be non-empty on an interactive desktop session");
        assert!(source == "wts-account-lookup" || source == "wts-domain-account-lookup" || source == "wts-local-account-lookup", "WTS SID must come from WTS login account lookup, got {source}");
        assert!(is_valid_sid_text(&sid), "resolved WTS login SID must be well-formed: {sid}");
        assert!(
            sid.eq_ignore_ascii_case(&current_user_sid_string()),
            "WTS login account SID {sid} must equal the current process token SID"
        );
    }

    #[test]
    fn isolation_gate_pure_rules_accept_real_vm_or_distinct_user_and_reject_shared_desktop() {
        let token = "0123456789abcdef0123456789abcdef";
        // 1. Sandbox VM: explorer.exe may be running in the same SessionId — VM proof is hostname != host.
        let vm_manifest = format!(
            r#"{{"isolatedNativeTests":true,"mode":"windows-sandbox","isolatedVm":true,"clipboardRedirectionDisabled":true,"token":"{token}","hostComputerName":"HOST-PC","expectedVmComputerName":"SANDBOX-VM-42","forbiddenSessionId":0}}"#
        );
        // Helper closure: the 4 trailing WTS-login args are ignored in windows-sandbox mode.
        let gate_vm = |m: &str, comp: &str| evaluate_isolation_gate(m, token, 1, comp, "S-1-5-21-111", "WinSta0", None, None, 0, None, None, None);
        assert!(gate_vm(&vm_manifest, "SANDBOX-VM-42").is_ok());
        // Same computer name as host -> reject (not in a VM).
        assert!(gate_vm(&vm_manifest, "HOST-PC").is_err());
        // Wrong VM name for this launch -> reject.
        assert!(gate_vm(&vm_manifest, "OTHER-VM").is_err());
        // Clipboard redirection not disabled in .wsb -> reject!
        let no_redir = vm_manifest.replace("\"clipboardRedirectionDisabled\":true", "\"clipboardRedirectionDisabled\":false");
        assert!(gate_vm(&no_redir, "SANDBOX-VM-42").is_err());

        // 2. Separate Windows user session: explorer.exe runs in that session (normal!), SessionId differs AND user SID differs.
        let user_manifest = format!(
            r#"{{"isolatedNativeTests":true,"mode":"separate-user","isolatedVm":false,"token":"{token}","forbiddenUserSid":"S-1-5-21-999","forbiddenSessionId":1,"forbiddenUserSids":["S-1-5-21-999"]}}"#
        );
        // Valid WTS login identity: exactly 1 table entry, non-empty login account, source wts-account-lookup, SID == token SID.
        let gate_user = |sid: &str, env_sid: Option<&str>, forb_csv: Option<&str>, wts_count: usize, user: &str, src: &str, wts_sid: &str| {
            evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", sid, "WinSta0", env_sid, forb_csv, wts_count, Some(user), Some(src), Some(wts_sid))
        };
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "ISO\\testuser", "wts-account-lookup", "S-1-5-21-222").is_ok());
        assert!(gate_user("s-1-5-21-222", Some("S-1-5-21-222"), Some("s-1-5-21-999"), 1, "ISO\\testuser", "wts-account-lookup", "S-1-5-21-222").is_ok());
        // WTS login account cannot be proven -> ALL of these MUST reject:
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "", "wts-account-lookup", "S-1-5-21-222").is_err(), "empty WTS login name must reject even when SID matches");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "   ", "wts-account-lookup", "S-1-5-21-222").is_err(), "blank WTS login name must reject");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "ISO\\testuser", "wts-other-process-sid", "S-1-5-21-222").is_err(), "process-inferred SID source must reject");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "ISO\\testuser", "none", "").is_err(), "missing WTS SID must reject");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 0, "", "none", "").is_err(), "missing WTS session row must reject");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 2, "ISO\\testuser", "wts-account-lookup", "S-1-5-21-222").is_err(), "multiple WTS session rows must reject");
        assert!(gate_user("S-1-5-21-222", Some("S-1-5-21-222"), Some("S-1-5-21-999"), 1, "ISO\\testuser", "wts-account-lookup", "S-1-5-21-999").is_err(), "WTS login SID mismatch must reject");
        // Same user account (SID) in a different SessionId -> MUST reject (shares HKCU)!
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "S-1-5-21-999", "WinSta0", None, None, 1, Some("HOST\\hostuser"), Some("wts-account-lookup"), Some("S-1-5-21-999")).is_err());
        // Forbidden user SID in forbiddenUserSids list -> reject.
        let multi_manifest = user_manifest.replace(r#""forbiddenUserSids":["S-1-5-21-999"]"#, r#""forbiddenUserSids":["S-1-5-21-999","S-1-5-21-222"]"#);
        assert!(evaluate_isolation_gate(&multi_manifest, token, 5, "HOST-PC", "S-1-5-21-222", "WinSta0", None, Some("S-1-5-21-999,S-1-5-21-222"), 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());
        // Same SessionId as forbidden -> reject (would share WinSta0 clipboard even with another token).
        assert!(evaluate_isolation_gate(&user_manifest, token, 1, "HOST-PC", "S-1-5-21-222", "WinSta0", None, None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());

        // 3. Universal failures: Session 0, non-WinSta0 window station, wrong token, missing flag.
        assert!(evaluate_isolation_gate(&vm_manifest, token, 0, "SANDBOX-VM-42", "S-1-5-21-111", "WinSta0", None, None, 0, None, None, None).is_err());
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "S-1-5-21-222", "Service-0x0", None, None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());
        assert!(evaluate_isolation_gate(&user_manifest, "wrong-token-1234567890", 5, "HOST-PC", "S-1-5-21-222", "WinSta0", None, None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());

        // 4. Fail closed on empty / malformed SIDs (never silently skip identity checks):
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "S-1-5-21-222", "WinSta0", Some(""), None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "S-1-5-21-222", "WinSta0", Some("   "), None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("S-1-5-21-222")).is_err());
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "", "WinSta0", None, None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("")).is_err());
        assert!(evaluate_isolation_gate(&user_manifest, token, 5, "HOST-PC", "not-a-sid", "WinSta0", None, None, 1, Some("ISO\\testuser"), Some("wts-account-lookup"), Some("not-a-sid")).is_err());
        // Canonical SIDs compare case-insensitively:
        assert!(gate_user("s-1-5-21-222", Some("S-1-5-21-222"), Some("s-1-5-21-999"), 1, "ISO\\testuser", "wts-account-lookup", "S-1-5-21-222").is_ok());
    }
}
