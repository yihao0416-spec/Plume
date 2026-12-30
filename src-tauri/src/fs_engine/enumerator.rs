use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use tauri::State;
use tokio_util::sync::CancellationToken;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, ERROR_NO_MORE_FILES, HANDLE};
use windows::Win32::Storage::FileSystem::{
    FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
    GetFileAttributesExW, GetFileExInfoStandard, WIN32_FIND_DATAW, WIN32_FILE_ATTRIBUTE_DATA,
    FIND_FIRST_EX_LARGE_FETCH,
};

use super::metadata::{
    entry_from_find_data, entry_from_parts, sort_entries_in_place, SortBy,
};
use super::path_utils::{
    absolute_display_path, filetime_to_unix_ms, normalize_display_path, resolve_user_input_target_path,
    search_pattern, to_win32_long_path, wide_null,
};
use crate::error::{AppError, AppResult};
use crate::models::{DirectoryListing, FileEntry};

#[derive(Clone)]
struct Ticket {
    ticket_id: u64,
    request_id: u64,
    token: CancellationToken,
}

#[derive(Clone)]
pub struct EnumRegistry {
    inner: Arc<Mutex<HashMap<(String, String), Ticket>>>,
    next_ticket_id: Arc<AtomicU64>,
    fallback_request_id: Arc<AtomicU64>,
}

impl Default for EnumRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            next_ticket_id: Arc::new(AtomicU64::new(1)),
            fallback_request_id: Arc::new(AtomicU64::new(1)),
        }
    }
}

impl EnumRegistry {
    /// Starts a new enumeration for `(pane_id, tab_id)` keyed by the frontend `request_id`.
    /// If an older request arrives after a newer one has already started on the same tab,
    /// it must NOT replace or cancel the newer ticket; instead it receives a pre-cancelled token.
    pub fn begin(
        &self,
        pane_id: &str,
        tab_id: &str,
        request_id: u64,
    ) -> (u64, CancellationToken) {
        let key = (pane_id.to_string(), tab_id.to_string());
        let ticket_id = self.next_ticket_id.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        let mut map = self.inner.lock();
        if let Some(existing) = map.get(&key) {
            if existing.request_id > request_id {
                token.cancel();
                return (ticket_id, token);
            }
        }
        if let Some(old) = map.insert(
            key,
            Ticket {
                ticket_id,
                request_id,
                token: token.clone(),
            },
        ) {
            old.token.cancel();
        }
        (ticket_id, token)
    }

    pub fn next_fallback_request_id(&self) -> u64 {
        self.fallback_request_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn is_current(&self, pane_id: &str, tab_id: &str, ticket_id: u64) -> bool {
        self.inner
            .lock()
            .get(&(pane_id.to_string(), tab_id.to_string()))
            .map(|t| t.ticket_id == ticket_id && !t.token.is_cancelled())
            .unwrap_or(false)
    }

    /// Cancel by `request_id` when provided (exact match so a stale cancel never
    /// aborts a newer load); `None` cancels whatever is currently active on the tab.
    pub fn cancel(&self, pane_id: &str, tab_id: &str, request_id: Option<u64>) {
        let key = (pane_id.to_string(), tab_id.to_string());
        let mut map = self.inner.lock();
        let should_remove = match (map.get(&key), request_id) {
            (Some(ticket), Some(rid)) => ticket.request_id == rid,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if should_remove {
            if let Some(old) = map.remove(&key) {
                old.token.cancel();
            }
        }
    }

    pub fn cancel_all(&self) {
        let mut map = self.inner.lock();
        for (_, ticket) in map.drain() {
            ticket.token.cancel();
        }
    }
}

struct FindGuard(HANDLE);

impl Drop for FindGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = FindClose(self.0);
        }
    }
}

pub fn stat_file_entry(path: &str) -> AppResult<FileEntry> {
    let clean = normalize_display_path(path);
    if clean.is_empty() {
        return Err(AppError::invalid_argument("文件路径不能为空"));
    }
    let long = to_win32_long_path(&clean);
    let wide = wide_null(&long);
    let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
    unsafe {
        GetFileAttributesExW(
            PCWSTR(wide.as_ptr()),
            GetFileExInfoStandard,
            &mut data as *mut WIN32_FILE_ATTRIBUTE_DATA as *mut c_void,
        )
    }
    .map_err(|e| AppError::from_windows(e, Some(&clean)))?;

    let trimmed = clean.trim_end_matches('\\');
    let name = trimmed
        .rsplit('\\')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string();
    let size = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
    let modified_ms = filetime_to_unix_ms(
        data.ftLastWriteTime.dwLowDateTime,
        data.ftLastWriteTime.dwHighDateTime,
    );
    Ok(entry_from_parts(name, data.dwFileAttributes, size, modified_ms))
}

pub fn enumerate_sync<F>(
    dir: &str,
    sort_by: SortBy,
    sort_desc: bool,
    show_hidden: bool,
    token: &CancellationToken,
    is_current: F,
) -> AppResult<Vec<FileEntry>>
where
    F: Fn() -> bool,
{
    if token.is_cancelled() || !is_current() {
        return Err(AppError::cancelled());
    }
    let pattern = search_pattern(dir);
    let mut data = WIN32_FIND_DATAW::default();
    let handle = unsafe {
        FindFirstFileExW(
            PCWSTR(pattern.as_ptr()),
            FindExInfoBasic,
            &mut data as *mut WIN32_FIND_DATAW as *mut c_void,
            FindExSearchNameMatch,
            None,
            FIND_FIRST_EX_LARGE_FETCH,
        )
    }
    .map_err(|e| AppError::from_windows(e, Some(dir)))?;

    let guard = FindGuard(handle);
    let mut entries = Vec::with_capacity(1024);
    let mut seen: usize = 0;

    loop {
        if seen % 256 == 0 && (token.is_cancelled() || !is_current()) {
            return Err(AppError::cancelled());
        }
        let name_len = data
            .cFileName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(data.cFileName.len());
        let name = String::from_utf16_lossy(&data.cFileName[..name_len]);
        if name != "." && name != ".." {
            let entry = entry_from_find_data(&data);
            if show_hidden || (!entry.is_hidden && !entry.is_system) {
                entries.push(entry);
            }
        }
        seen += 1;

        if unsafe { FindNextFileW(guard.0, &mut data) }.is_err() {
            let err = unsafe { GetLastError() };
            if err == ERROR_NO_MORE_FILES {
                break;
            }
            if token.is_cancelled() || !is_current() {
                return Err(AppError::cancelled());
            }
            return Err(AppError::from_win32_code(err.0, dir));
        }
    }

    if token.is_cancelled() || !is_current() {
        return Err(AppError::cancelled());
    }
    sort_entries_in_place(&mut entries, sort_by, sort_desc);
    Ok(entries)
}

pub fn listing_for(
    path_input: &str,
    sort_by: SortBy,
    sort_desc: bool,
    show_hidden: bool,
    request_id: u64,
    ticket_id: u64,
    pane_id: &str,
    tab_id: &str,
    registry: &EnumRegistry,
    token: &CancellationToken,
) -> AppResult<DirectoryListing> {
    let start = Instant::now();
    let clean = absolute_display_path(path_input)?;
    let entries = enumerate_sync(
        &clean,
        sort_by,
        sort_desc,
        show_hidden,
        token,
        || registry.is_current(pane_id, tab_id, ticket_id),
    )?;
    let total_count = entries.len();
    Ok(DirectoryListing {
        request_id,
        parent_path: clean,
        entries,
        total_count,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

/// Pure target-path resolution shared by `list_directory` and unit tests.
/// - `expand_env == true` (manual address input with `%VAR%`/`~`): expand ONLY `path`'s variables
///   FIRST, resolve `..` AFTER expansion, and join literal `base_path` only if still relative.
/// - `expand_env == false` (literal path from list / breadcrumb / Tab completion): NEVER expand
///   `%` anywhere, resolve `..` lexically, and resolve relative input against literal `base_path`.
pub fn resolve_list_target_path(path: &str, expand_env: bool, base_path: Option<&str>) -> String {
    if expand_env {
        return resolve_user_input_target_path(path, base_path);
    }
    if let Some(base) = base_path.map(str::trim).filter(|b| !b.is_empty()) {
        let cleaned = crate::fs_engine::path_utils::clean_display_path(path);
        let is_abs = std::path::Path::new(&cleaned).is_absolute() || cleaned.starts_with(r"\");
        if is_abs {
            cleaned
        } else {
            crate::fs_engine::path_utils::join_win_path(base, &cleaned)
        }
    } else {
        crate::fs_engine::path_utils::clean_display_path(path)
    }
}

#[tauri::command]
pub async fn list_directory(
    state: State<'_, crate::AppState>,
    pane_id: String,
    tab_id: String,
    path: String,
    request_id: Option<u64>,
    sort_field: Option<SortBy>,
    sort_dir: Option<String>,
    show_hidden: Option<bool>,
    expand_env: Option<bool>,
    base_path: Option<String>,
) -> AppResult<DirectoryListing> {
    let effective_request_id = request_id.unwrap_or_else(|| state.enums.next_fallback_request_id());
    let (ticket_id, token) =
        state.enums.begin(&pane_id, &tab_id, effective_request_id);
    let target_path = resolve_list_target_path(&path, expand_env.unwrap_or(false), base_path.as_deref());
    let registry = state.enums.clone();
    let sort = sort_field.unwrap_or_default();
    let desc = sort_dir
        .as_deref()
        .map(|d| d.eq_ignore_ascii_case("desc"))
        .unwrap_or(false);
    let show_hidden = show_hidden.unwrap_or(false);

    tokio::task::spawn_blocking(move || {
        listing_for(
            &target_path,
            sort,
            desc,
            show_hidden,
            effective_request_id,
            ticket_id,
            &pane_id,
            &tab_id,
            &registry,
            &token,
        )
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub fn cancel_directory_load(
    state: State<'_, crate::AppState>,
    pane_id: String,
    tab_id: String,
    request_id: Option<u64>,
) {
    state.enums.cancel(&pane_id, &tab_id, request_id);
}

#[tauri::command]
pub fn sort_entries(
    entries: Vec<FileEntry>,
    sort_field: Option<SortBy>,
    sort_dir: Option<String>,
) -> Vec<FileEntry> {
    let mut out = entries;
    let desc = sort_dir
        .as_deref()
        .map(|d| d.eq_ignore_ascii_case("desc"))
        .unwrap_or(false);
    sort_entries_in_place(&mut out, sort_field.unwrap_or_default(), desc);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn cancellation_token_stops_enumeration() {
        let temp = tempfile::tempdir().unwrap();
        for i in 0..600 {
            fs::write(temp.path().join(format!("file_{i:04}.txt")), b"x").unwrap();
        }
        let token = CancellationToken::new();
        token.cancel();
        let reg = EnumRegistry::default();
        let (id, reg_token) = reg.begin("p1", "t1", 100);
        assert!(reg.is_current("p1", "t1", id));
        let result = enumerate_sync(
            &temp.path().to_string_lossy(),
            SortBy::Name,
            false,
            false,
            &token,
            || true,
        );
        assert!(result.unwrap_err().is_cancelled());

        let (id2, token2) = reg.begin("p1", "t1", 101);
        assert!(id2 > id);
        assert!(reg_token.is_cancelled());
        assert!(reg.is_current("p1", "t1", id2));
        reg.cancel("p1", "t1", Some(101));
        assert!(token2.is_cancelled());
        assert!(!reg.is_current("p1", "t1", id2));
    }

    #[test]
    fn real_directory_enumeration_sort_hidden_and_request_echo() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("folder10")).unwrap();
        fs::create_dir(temp.path().join("folder2")).unwrap();
        fs::write(temp.path().join("a10.txt"), b"1234").unwrap();
        fs::write(temp.path().join("a2.txt"), b"1").unwrap();
        fs::write(temp.path().join(".secret"), b"hidden").unwrap();

        let reg = EnumRegistry::default();
        let (ticket, token) = reg.begin("left", "tab-1", 777);
        let listing = listing_for(
            &temp.path().to_string_lossy(),
            SortBy::Name,
            false,
            false,
            777,
            ticket,
            "left",
            "tab-1",
            &reg,
            &token,
        )
        .unwrap();

        assert_eq!(listing.request_id, 777, "must echo frontend requestId");
        assert_eq!(listing.total_count, 4, "dotfile hidden when showHidden=false");
        assert_eq!(listing.entries[0].name, "folder2");
        assert_eq!(listing.entries[1].name, "folder10");
        assert_eq!(listing.entries[2].name, "a2.txt");
        assert_eq!(listing.entries[3].name, "a10.txt");
        assert_eq!(listing.entries[2].extension, "txt");
        assert_eq!(listing.entries[2].size, 1);
        assert!(!listing.parent_path.starts_with(r"\\?\"));
        assert_eq!(
            std::fs::canonicalize(&listing.parent_path).ok(),
            std::fs::canonicalize(temp.path()).ok()
        );

        let shown = listing_for(
            &temp.path().to_string_lossy(),
            SortBy::Name,
            false,
            true,
            778,
            ticket,
            "left",
            "tab-1",
            &reg,
            &token,
        )
        .unwrap();
        assert_eq!(shown.total_count, 5);
        assert!(shown.entries.iter().any(|e| e.name == ".secret" && e.is_hidden));

        let stat = stat_file_entry(&temp.path().join("a10.txt").to_string_lossy()).unwrap();
        assert_eq!(stat.name, "a10.txt");
        assert_eq!(stat.size, 4);
        assert!(!stat.is_dir);
    }

    #[test]
    fn ten_thousand_files_enumeration_and_sort_benchmark() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_string_lossy().to_string();
        for i in 0..10_200u32 {
            let p = temp.path().join(format!("item_{:05}.dat", i));
            fs::write(p, [1u8]).unwrap();
        }
        for i in 0..5u32 {
            fs::create_dir(temp.path().join(format!("dir_{i}"))).unwrap();
        }

        let reg = EnumRegistry::default();
        let (ticket, token) = reg.begin("left", "big-tab", 9999);
        let start = Instant::now();
        let listing = listing_for(
            &dir,
            SortBy::Name,
            false,
            false,
            9999,
            ticket,
            "left",
            "big-tab",
            &reg,
            &token,
        )
        .unwrap();
        let elapsed_ms = listing.elapsed_ms.max(start.elapsed().as_millis() as u64);
        assert_eq!(listing.request_id, 9999);
        assert_eq!(listing.total_count, 10_205);
        assert!(!listing.parent_path.starts_with(r"\\?\"));
        assert!(listing.entries[0].is_dir, "folders sorted first");
        assert_eq!(listing.entries[5].name, "item_00000.dat");
        assert_eq!(listing.entries[6].name, "item_00001.dat");
        println!("10,205 entries enumerated & sorted in {elapsed_ms} ms");
    }

    #[test]
    fn stale_begin_and_cancel_never_interrupt_newer_request() {
        let reg = EnumRegistry::default();
        let (_id11, tok11) = reg.begin("left", "t1", 11);
        assert!(!tok11.is_cancelled());

        // Late-arriving older begin(10) must not replace or cancel request 11.
        let (_id10_late, tok10_late) = reg.begin("left", "t1", 10);
        assert!(tok10_late.is_cancelled(), "superseded older request must start cancelled");
        assert!(!tok11.is_cancelled(), "newer request 11 must keep running");
        
        // Late cancel for request 10 must not cancel request 11.
        reg.cancel("left", "t1", Some(10));
        assert!(!tok11.is_cancelled(), "stale cancel(10) must not cancel request 11");

        // Cancel matching current requestId does cancel it.
        reg.cancel("left", "t1", Some(11));
        assert!(tok11.is_cancelled());

        // Explicit None (close tab) cancels the active request.
        let (_id12, tok12) = reg.begin("left", "t1", 12);
        assert!(!tok12.is_cancelled());
        reg.cancel("left", "t1", None);
        assert!(tok12.is_cancelled());
    }

    #[test]
    fn list_target_path_distinguishes_manual_env_input_from_tab_literal_path() {
        std::env::set_var("PLUME_REVIEW_LITERAL", r"C:\ReviewEnvDecoy");
        let base = r"C:\Base\%PLUME_REVIEW_LITERAL%";

        // Tab-completed / click path from real disk: expand_env=false NEVER expands `%PLUME_REVIEW_LITERAL%`.
        assert_eq!(
            resolve_list_target_path(base, false, Some(base)),
            r"C:\Base\%PLUME_REVIEW_LITERAL%"
        );
        assert_eq!(
            resolve_list_target_path("child", false, Some(base)),
            r"C:\Base\%PLUME_REVIEW_LITERAL%\child"
        );
        // Manual input containing `%PLUME_REVIEW_LITERAL%`: expand_env=true expands the user's `%VAR%`.
        assert_eq!(
            resolve_list_target_path(r"%PLUME_REVIEW_LITERAL%", true, Some(base)),
            r"C:\ReviewEnvDecoy"
        );
        assert_eq!(
            resolve_list_target_path(r"child\..", false, Some(base)),
            r"C:\Base\%PLUME_REVIEW_LITERAL%"
        );
        std::env::remove_var("PLUME_REVIEW_LITERAL");
    }
}
