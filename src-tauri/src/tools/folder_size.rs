use std::collections::HashMap;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, State};
use tokio_util::sync::CancellationToken;
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{absolute_display_path, join_win_path, to_win32_long_path};
use crate::models::{FolderSizeItem, FolderSizeProgressEvent, FolderSizeResult};

const PROGRESS_THROTTLE_MS: u128 = 120;

#[derive(Clone, Default)]
pub struct FolderSizeRegistry {
    active: Arc<Mutex<HashMap<u64, CancellationToken>>>,
    next_ticket: Arc<AtomicU64>,
}

impl FolderSizeRegistry {
    pub fn begin(&self) -> (u64, CancellationToken) {
        let ticket = self.next_ticket.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        self.active.lock().insert(ticket, token.clone());
        (ticket, token)
    }

    pub fn finish(&self, ticket: u64) {
        self.active.lock().remove(&ticket);
    }

    pub fn cancel_all(&self) {
        let mut guard = self.active.lock();
        for (_, token) in guard.drain() {
            token.cancel();
        }
    }
}

struct SizeAgg {
    bytes: u64,
    files: u64,
    dirs: u64,
    last_emit: Instant,
}

impl SizeAgg {
    fn emit_progress(&mut self, force: bool, current: &str, request_id: u64, cancel: &CancellationToken, cb: &mut dyn FnMut(FolderSizeProgressEvent)) {
        if !force && self.last_emit.elapsed().as_millis() < PROGRESS_THROTTLE_MS {
            return;
        }
        if cancel.is_cancelled() {
            return;
        }
        self.last_emit = Instant::now();
        cb(FolderSizeProgressEvent {
            request_id,
            scanned_bytes: self.bytes,
            scanned_files: self.files,
            current_path: current.to_string(),
        });
    }
}

fn scan_dir_recursive(
    dir: &str,
    agg: &mut SizeAgg,
    request_id: u64,
    cancel: &CancellationToken,
    cb: &mut dyn FnMut(FolderSizeProgressEvent),
) -> AppResult<()> {
    let long = to_win32_long_path(dir);
    let read_dir = fs::read_dir(&long).map_err(|e| AppError::from_io(e, Some(dir)))?;
    let mut count = 0usize;
    for entry in read_dir {
        if cancel.is_cancelled() {
            return Err(AppError::cancelled());
        }
        count += 1;
        if count % 64 == 0 {
            agg.emit_progress(false, dir, request_id, cancel, cb);
        }
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let child_name = entry.file_name().to_string_lossy().into_owned();
        let child_path = join_win_path(dir, &child_name);
        let attrs = meta.file_attributes();

        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            // Never follow junctions/symlinks into external trees (cycles + double counting).
            agg.dirs += 1;
            continue;
        }

        if meta.is_dir() {
            agg.dirs = agg.dirs.saturating_add(1);
            // Unreadable subdirectories do not fail the entire analysis.
            let _ = scan_dir_recursive(&child_path, agg, request_id, cancel, cb);
        } else {
            agg.bytes = agg.bytes.saturating_add(meta.len());
            agg.files = agg.files.saturating_add(1);
        }
    }
    Ok(())
}

pub fn analyze_folder_size_sync<F>(
    path: &str,
    request_id: u64,
    cancel: &CancellationToken,
    mut on_progress: F,
) -> AppResult<FolderSizeResult>
where
    F: FnMut(FolderSizeProgressEvent),
{
    let root = absolute_display_path(path)?;
    let root_long = to_win32_long_path(&root);
    let root_meta = fs::metadata(&root_long).map_err(|e| AppError::from_io(e, Some(&root)))?;
    if !root_meta.is_dir() {
        return Err(AppError::invalid_argument("所选路径不是文件夹").with_path(root));
    }

    let start = Instant::now();
    on_progress(FolderSizeProgressEvent {
        request_id,
        scanned_bytes: 0,
        scanned_files: 0,
        current_path: root.clone(),
    });

    let read_dir = fs::read_dir(&root_long).map_err(|e| AppError::from_io(e, Some(&root)))?;
    let mut agg = SizeAgg {
        bytes: 0,
        files: 0,
        dirs: 0,
        last_emit: Instant::now(),
    };
    let mut items: Vec<FolderSizeItem> = Vec::new();

    for entry in read_dir {
        if cancel.is_cancelled() {
            return Err(AppError::cancelled());
        }
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let full_path = join_win_path(&root, &name);
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let attrs = meta.file_attributes();

        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            // Count reparse link itself without traversing its target.
            agg.dirs += 1;
            items.push(FolderSizeItem {
                name,
                path: full_path,
                size_bytes: 0,
                file_count: 0,
                dir_count: 1,
                is_dir: true,
                percent: 0.0,
            });
            continue;
        }

        if meta.is_dir() {
            agg.dirs = agg.dirs.saturating_add(1);
            let before_b = agg.bytes;
            let before_f = agg.files;
            let before_d = agg.dirs;
            let _ = scan_dir_recursive(&full_path, &mut agg, request_id, cancel, &mut on_progress);
            items.push(FolderSizeItem {
                name,
                path: full_path,
                size_bytes: agg.bytes.saturating_sub(before_b),
                file_count: agg.files.saturating_sub(before_f),
                dir_count: agg.dirs.saturating_sub(before_d),
                is_dir: true,
                percent: 0.0,
            });
        } else {
            let size = meta.len();
            agg.bytes = agg.bytes.saturating_add(size);
            agg.files = agg.files.saturating_add(1);
            agg.emit_progress(false, &full_path, request_id, cancel, &mut on_progress);
            items.push(FolderSizeItem {
                name,
                path: full_path,
                size_bytes: size,
                file_count: 1,
                dir_count: 0,
                is_dir: false,
                percent: 0.0,
            });
        }
    }

    if cancel.is_cancelled() {
        return Err(AppError::cancelled());
    }

    let total_bytes = agg.bytes;
    for item in &mut items {
        item.percent = if total_bytes > 0 {
            (item.size_bytes as f64) * 100.0 / (total_bytes as f64)
        } else {
            0.0
        };
    }
    items.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    on_progress(FolderSizeProgressEvent {
        request_id,
        scanned_bytes: total_bytes,
        scanned_files: agg.files,
        current_path: root.clone(),
    });

    Ok(FolderSizeResult {
        request_id,
        root_path: root,
        total_bytes,
        total_files: agg.files,
        total_dirs: agg.dirs,
        elapsed_ms: start.elapsed().as_millis() as u64,
        items,
    })
}

#[tauri::command]
pub async fn analyze_folder_size(
    app: AppHandle,
    state: State<'_, crate::AppState>,
    path: String,
    request_id: u64,
) -> AppResult<FolderSizeResult> {
    let (ticket, token) = state.folder_sizes.begin();
    let registry = state.folder_sizes.clone();
    let join_res = tokio::task::spawn_blocking(move || {
        let res = analyze_folder_size_sync(&path, request_id, &token, |ev| {
            let _ = app.emit("folder-size:progress", &ev);
        });
        registry.finish(ticket);
        res
    })
    .await;

    match join_res {
        Ok(r) => r,
        Err(e) => Err(AppError::join_failed(&e.to_string())),
    }
}

#[tauri::command]
pub async fn cancel_folder_size(state: State<'_, crate::AppState>) -> AppResult<()> {
    state.folder_sizes.cancel_all();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn computes_sizes_percentages_sort_order_and_progress() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("big_dir").join("nested")).unwrap();
        fs::create_dir_all(root.join("small_dir")).unwrap();
        fs::write(root.join("big_dir").join("a.bin"), vec![0u8; 4096]).unwrap();
        fs::write(root.join("big_dir").join("nested").join("b.bin"), vec![0u8; 2048]).unwrap();
        fs::write(root.join("small_dir").join("c.txt"), vec![0u8; 1024]).unwrap();
        fs::write(root.join("root.txt"), vec![0u8; 512]).unwrap();

        let progress_count = Arc::new(AtomicUsize::new(0));
        let pc = Arc::clone(&progress_count);
        let res = analyze_folder_size_sync(
            &root.to_string_lossy(),
            4242,
            &CancellationToken::new(),
            move |ev| {
                assert_eq!(ev.request_id, 4242);
                pc.fetch_add(1, Ordering::Relaxed);
            },
        )
        .unwrap();

        assert_eq!(res.request_id, 4242);
        assert_eq!(res.total_bytes, 4096 + 2048 + 1024 + 512);
        assert_eq!(res.total_files, 4);
        assert!(res.total_dirs >= 3);
        assert_eq!(res.items[0].name, "big_dir");
        assert_eq!(res.items[0].size_bytes, 6144);
        assert_eq!(res.items[0].file_count, 2);
        assert_eq!(res.items[1].name, "small_dir");
        assert!(res.items[0].percent > res.items[1].percent);
        let pct_sum: f64 = res.items.iter().map(|i| i.percent).sum();
        assert!((pct_sum - 100.0).abs() < 0.001);
        assert!(progress_count.load(Ordering::Relaxed) >= 2);
    }

    #[test]
    fn cancellation_and_registry_stop_work() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("x.bin"), b"1234").unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let err = analyze_folder_size_sync(
            &temp.path().to_string_lossy(),
            1,
            &cancel,
            |_| {},
        )
        .unwrap_err();
        assert!(err.is_cancelled());

        let reg = FolderSizeRegistry::default();
        let (t1, tok1) = reg.begin();
        reg.cancel_all();
        assert!(tok1.is_cancelled());
        reg.finish(t1);
        assert!(reg.active.lock().is_empty());
    }
}
