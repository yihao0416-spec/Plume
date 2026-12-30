use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use rayon::prelude::*;
use tokio_util::sync::CancellationToken;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::Storage::FileSystem::{
    FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
    GetDriveTypeW, GetLogicalDriveStringsW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FIND_FIRST_EX_LARGE_FETCH, WIN32_FIND_DATAW,
};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{
    filetime_to_unix_ms, from_wide_slice, join_win_path, normalize_display_path, to_wide_null,
    to_win32_long_path,
};
use crate::models::{SearchResponse, SearchResultItem};
use crate::search::everything::query_everything_sync;

const DEFAULT_MAX_RESULTS: usize = 300;

struct FindGuard(HANDLE);
impl Drop for FindGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                let _ = FindClose(self.0);
            }
        }
    }
}

fn matches_query(name_lower: &str, tokens: &[String]) -> bool {
    tokens.iter().all(|tok| name_lower.contains(tok.as_str()))
}

struct SearchShared {
    tokens: Vec<String>,
    max_results: usize,
    cancel: CancellationToken,
    truncated: AtomicBool,
    count: AtomicUsize,
    results: Mutex<Vec<SearchResultItem>>,
}

fn walk_dir_parallel(dir: &str, shared: &Arc<SearchShared>) {
    if shared.cancel.is_cancelled() || shared.count.load(Ordering::Relaxed) >= shared.max_results {
        return;
    }

    let pattern = join_win_path(dir, "*");
    let long_pattern = to_win32_long_path(&pattern);
    let wide_pattern = to_wide_null(&long_pattern);

    let mut data = WIN32_FIND_DATAW::default();
    let handle = unsafe {
        FindFirstFileExW(
            PCWSTR(wide_pattern.as_ptr()),
            FindExInfoBasic,
            (&mut data as *mut WIN32_FIND_DATAW) as *mut c_void,
            FindExSearchNameMatch,
            None,
            FIND_FIRST_EX_LARGE_FETCH,
        )
    };

    let handle = match handle {
        Ok(h) if !h.is_invalid() && h != INVALID_HANDLE_VALUE => h,
        _ => return, // Gracefully skip access-denied / unreadable directories
    };
    let _guard = FindGuard(handle);

    let mut subdirs = Vec::new();
    let mut local_matches = Vec::new();
    let mut seen = 0usize;

    loop {
        if (seen & 0xFF == 0)
            && (shared.cancel.is_cancelled()
                || shared.count.load(Ordering::Relaxed) >= shared.max_results)
        {
            break;
        }
        seen += 1;

        let name = from_wide_slice(&data.cFileName);
        if !name.is_empty() && name != "." && name != ".." {
            let attrs = data.dwFileAttributes;
            let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
            let is_reparse = (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0;
            let full_path = join_win_path(dir, &name);

            let name_lower = name.to_lowercase();
            if matches_query(&name_lower, &shared.tokens) {
                let prev = shared.count.fetch_add(1, Ordering::Relaxed);
                if prev < shared.max_results {
                    let size = if is_dir {
                        0
                    } else {
                        ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64)
                    };
                    let modified_ms = filetime_to_unix_ms(
                        data.ftLastWriteTime.dwLowDateTime,
                        data.ftLastWriteTime.dwHighDateTime,
                    );
                    local_matches.push(SearchResultItem {
                        name,
                        parent_path: dir.to_string(),
                        full_path: full_path.clone(),
                        size,
                        modified_ms,
                        is_dir,
                    });
                } else {
                    shared.truncated.store(true, Ordering::Relaxed);
                    break;
                }
            }

            // Do not traverse directory symlinks/junctions to prevent infinite cycles.
            if is_dir && !is_reparse {
                subdirs.push(full_path);
            }
        }

        if unsafe { FindNextFileW(handle, &mut data) }.is_err() {
            let err = unsafe { GetLastError() };
            if err == ERROR_NO_MORE_FILES {
                break;
            }
            break;
        }
    }

    if !local_matches.is_empty() {
        let mut guard = shared.results.lock();
        guard.extend(local_matches);
    }

    if subdirs.is_empty()
        || shared.cancel.is_cancelled()
        || shared.count.load(Ordering::Relaxed) >= shared.max_results
    {
        return;
    }

    subdirs.into_par_iter().for_each(|sub| {
        walk_dir_parallel(&sub, shared);
    });
}

/// Search files: tries Everything Win32 IPC first; if unavailable, seamlessly falls back
/// to a cancellable parallel `FindFirstFileExW` traversal scoped to `scope_path`.
pub fn search_files_sync(
    query: &str,
    scope_path: &str,
    request_id: u64,
    max_results: Option<usize>,
    cancel: &CancellationToken,
) -> AppResult<SearchResponse> {
    if cancel.is_cancelled() {
        return Err(AppError::cancelled());
    }

    let trimmed = query.trim();
    let cap = max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, 5000);
    if trimmed.is_empty() {
        return Ok(SearchResponse {
            request_id,
            engine: "fallback".to_string(),
            results: Vec::new(),
            elapsed_ms: 0,
            truncated: false,
        });
    }

    // 1. Try Everything IPC first (fast path)
    if let Some(resp) = query_everything_sync(trimmed, scope_path, request_id, cap) {
        if cancel.is_cancelled() {
            return Err(AppError::cancelled());
        }
        return Ok(resp);
    }

    if cancel.is_cancelled() {
        return Err(AppError::cancelled());
    }

    // 2. Fallback parallel filesystem walk (scope may span all fixed local drives).
    let start = Instant::now();
    let clean_scope = normalize_display_path(&scope_path.replace('/', r"\"));
    let roots: Vec<String> = if clean_scope.is_empty() {
        local_fixed_drives()
    } else {
        let looks_like_root_list = clean_scope
            .split(';')
            .all(|p| p.trim().len() == 2 && p.trim().ends_with(':'));
        if clean_scope.contains(';') && looks_like_root_list {
            clean_scope
                .split(';')
                .map(|s| format!("{}\\", s.trim()))
                .collect()
        } else {
            vec![clean_scope]
        }
    };
    if roots.is_empty() {
        return Err(AppError::not_ready("未找到可用的本地磁盘"));
    }

    let tokens: Vec<String> = trimmed
        .split_whitespace()
        .map(|s| s.to_lowercase())
        .collect();

    let shared = Arc::new(SearchShared {
        tokens,
        max_results: cap,
        cancel: cancel.clone(),
        truncated: AtomicBool::new(false),
        count: AtomicUsize::new(0),
        results: Mutex::new(Vec::with_capacity(cap.min(256))),
    });

    for root in &roots {
        if shared.cancel.is_cancelled()
            || shared.count.load(Ordering::Relaxed) >= shared.max_results
        {
            break;
        }
        walk_dir_parallel(root, &shared);
    }

    if cancel.is_cancelled() {
        return Err(AppError::cancelled());
    }

    let mut results = std::mem::take(&mut *shared.results.lock());
    // Parallel walks finish in nondeterministic order; sort by name (then path) for determinism.
    results.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.full_path.cmp(&b.full_path))
    });
    results.truncate(cap);
    let truncated = shared.truncated.load(Ordering::Relaxed) || results.len() >= cap;

    Ok(SearchResponse {
        request_id,
        engine: "fallback".to_string(),
        results,
        elapsed_ms: start.elapsed().as_millis() as u64,
        truncated,
    })
}

fn local_fixed_drives() -> Vec<String> {
    let mut roots = Vec::new();
    unsafe {
        let needed = GetLogicalDriveStringsW(None);
        if needed == 0 {
            return roots;
        }
        let mut buf = vec![0u16; (needed as usize) + 8];
        let written = GetLogicalDriveStringsW(Some(&mut buf));
        if written == 0 {
            return roots;
        }
        for chunk in buf[..written as usize].split(|&c| c == 0) {
            if chunk.is_empty() {
                continue;
            }
            let root = String::from_utf16_lossy(chunk);
            let w: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
            // DRIVE_FIXED = 3; skip network/removable/optical drives to avoid hanging on offline media.
            if GetDriveTypeW(PCWSTR(w.as_ptr())) == 3 {
                roots.push(root);
            }
        }
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_search_matches_and_cancels() {
        let temp = tempfile::tempdir().unwrap();
        fs_dir(temp.path().join("sub10"));
        fs_dir(temp.path().join("sub2"));
        fs_write(temp.path().join("Report2024.txt"), b"hello");
        fs_write(temp.path().join("sub2").join("report-final.md"), b"# hi");
        fs_write(temp.path().join("sub10").join("other.log"), b"log");

        let scope = temp.path().to_string_lossy().to_string();
        let cancel = CancellationToken::new();

        // Force fallback by giving a query Everything cannot satisfy or by calling walk directly.
        let shared = Arc::new(SearchShared {
            tokens: vec!["report".to_string()],
            max_results: 50,
            cancel: cancel.clone(),
            truncated: AtomicBool::new(false),
            count: AtomicUsize::new(0),
            results: Mutex::new(Vec::new()),
        });
        walk_dir_parallel(&normalize_display_path(&scope), &shared);
        let mut found = shared.results.lock().clone();
        assert_eq!(found.len(), 2);
        found.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(found[0].name, "Report2024.txt");
        assert_eq!(found[1].name, "report-final.md");

        let cancel2 = CancellationToken::new();
        cancel2.cancel();
        let err = search_files_sync("report", &scope, 99, Some(50), &cancel2).unwrap_err();
        assert!(err.is_cancelled());

        let empty_q = search_files_sync("   ", &scope, 7, None, &CancellationToken::new()).unwrap();
        assert_eq!(empty_q.request_id, 7);
        assert!(empty_q.results.is_empty());
    }

    fn fs_dir(p: std::path::PathBuf) {
        std::fs::create_dir_all(p).unwrap();
    }
    fn fs_write(p: std::path::PathBuf, bytes: &[u8]) {
        std::fs::write(p, bytes).unwrap();
    }
}
