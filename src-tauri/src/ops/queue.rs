use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, ERROR_NOT_SAME_DEVICE};
use windows::Win32::Storage::FileSystem::{
    GetFileAttributesW, MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_READONLY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAGS_AND_ATTRIBUTES, INVALID_FILE_ATTRIBUTES,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MOVE_FILE_FLAGS,
};

use crate::error::{AppError, AppResult, ErrorKind};
use crate::fs_engine::path_utils::{
    join_win_path, normalize_display_path, normalize_path_key, split_parent_and_name,
    to_win32_long_path, wide_null,
};
use crate::models::{ConflictInfo, TransferTaskProgress};

const COPY_BUF_SIZE: usize = 256 * 1024;
const PROGRESS_EMIT_INTERVAL_MS: u128 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictResolution {
    Overwrite,
    Skip,
    Rename,
    Cancel,
}

impl ConflictResolution {
    fn from_str(s: &str) -> AppResult<Self> {
        match s.to_ascii_lowercase().as_str() {
            "overwrite" => Ok(Self::Overwrite),
            "skip" => Ok(Self::Skip),
            "rename" => Ok(Self::Rename),
            "cancel" => Ok(Self::Cancel),
            other => Err(AppError::invalid_argument(format!(
                "不支持的冲突解决方式: {other}"
            ))),
        }
    }
}

struct PauseGate {
    paused: StdMutex<bool>,
    cvar: Condvar,
}

impl PauseGate {
    fn new() -> Self {
        Self {
            paused: StdMutex::new(false),
            cvar: Condvar::new(),
        }
    }

    fn set_paused(&self, val: bool) {
        if let Ok(mut guard) = self.paused.lock() {
            *guard = val;
            if !val {
                self.cvar.notify_all();
            }
        }
    }

    fn wait_if_paused(&self, cancel: &CancellationToken) -> bool {
        let Ok(mut guard) = self.paused.lock() else {
            return cancel.is_cancelled();
        };
        while *guard && !cancel.is_cancelled() {
            let (g, _) = match self.cvar.wait_timeout(guard, Duration::from_millis(100)) {
                Ok(v) => v,
                Err(_) => return cancel.is_cancelled(),
            };
            guard = g;
        }
        cancel.is_cancelled()
    }
}

struct TaskControl {
    progress: TransferTaskProgress,
    cancel: CancellationToken,
    pause_gate: Arc<PauseGate>,
    paused_flag: Arc<AtomicBool>,
    conflict_tx: Option<oneshot::Sender<(ConflictResolution, bool)>>,
}

pub struct TransferQueue {
    next_id: AtomicU64,
    tasks: Mutex<HashMap<String, TaskControl>>,
    order: Mutex<Vec<String>>,
}

impl TransferQueue {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            tasks: Mutex::new(HashMap::new()),
            order: Mutex::new(Vec::new()),
        }
    }

    pub fn list(&self) -> Vec<TransferTaskProgress> {
        let order = self.order.lock().clone();
        let tasks = self.tasks.lock();
        let mut out: Vec<TransferTaskProgress> = order
            .into_iter()
            .filter_map(|id| tasks.get(&id).map(|t| t.progress.clone()))
            .collect();
        out.reverse();
        out
    }

    pub fn cancel_all(&self) {
        let mut tasks = self.tasks.lock();
        for task in tasks.values_mut() {
            task.cancel.cancel();
            task.paused_flag.store(false, Ordering::SeqCst);
            task.pause_gate.set_paused(false);
            if let Some(tx) = task.conflict_tx.take() {
                let _ = tx.send((ConflictResolution::Cancel, false));
            }
            if !matches!(
                task.progress.status.as_str(),
                "completed" | "failed" | "cancelled"
            ) {
                task.progress.status = "cancelled".to_string();
                task.progress.conflict = None;
                task.progress.speed_bytes_per_sec = 0;
            }
        }
    }

    pub fn clear_finished(&self) {
        let mut tasks = self.tasks.lock();
        let mut order = self.order.lock();
        order.retain(|id| {
            let keep = tasks
                .get(id)
                .map(|t| {
                    !matches!(
                        t.progress.status.as_str(),
                        "completed" | "cancelled" | "failed"
                    )
                })
                .unwrap_or(false);
            if !keep {
                tasks.remove(id);
            }
            keep
        });
    }

    pub fn action(&self, app_handle: &AppHandle, task_id: &str, action: &str) -> AppResult<()> {
        let snapshot = {
            let mut tasks = self.tasks.lock();
            let task = tasks
                .get_mut(task_id)
                .ok_or_else(|| AppError::new(ErrorKind::NotFound, format!("未找到传输任务: {task_id}")))?;

            match action.to_ascii_lowercase().as_str() {
                "pause" => {
                    if task.progress.status == "running" {
                        task.paused_flag.store(true, Ordering::SeqCst);
                        task.pause_gate.set_paused(true);
                        task.progress.status = "paused".to_string();
                        task.progress.speed_bytes_per_sec = 0;
                    }
                }
                "resume" => {
                    if task.progress.status == "paused" {
                        task.paused_flag.store(false, Ordering::SeqCst);
                        task.pause_gate.set_paused(false);
                        task.progress.status = "running".to_string();
                    }
                }
                "cancel" => {
                    task.cancel.cancel();
                    task.paused_flag.store(false, Ordering::SeqCst);
                    task.pause_gate.set_paused(false);
                    if let Some(tx) = task.conflict_tx.take() {
                        let _ = tx.send((ConflictResolution::Cancel, false));
                    }
                    if !matches!(
                        task.progress.status.as_str(),
                        "completed" | "failed" | "cancelled"
                    ) {
                        task.progress.status = "cancelled".to_string();
                        task.progress.conflict = None;
                        task.progress.speed_bytes_per_sec = 0;
                    }
                }
                other => {
                    return Err(AppError::invalid_argument(format!(
                        "未知传输操作: {other}"
                    )));
                }
            }

            task.progress.clone()
        };

        let _ = app_handle.emit("transfer:progress", &snapshot);
        Ok(())
    }

    pub fn resolve_conflict(
        &self,
        app_handle: &AppHandle,
        task_id: &str,
        resolution: &str,
        apply_all: bool,
    ) -> AppResult<()> {
        let res = ConflictResolution::from_str(resolution)?;
        let snapshot = {
            let mut tasks = self.tasks.lock();
            let task = tasks
                .get_mut(task_id)
                .ok_or_else(|| AppError::new(ErrorKind::NotFound, format!("未找到传输任务: {task_id}")))?;
            let tx = task
                .conflict_tx
                .take()
                .ok_or_else(|| AppError::invalid_argument("当前任务没有待处理的冲突"))?;
            task.progress.conflict = None;
            if res == ConflictResolution::Cancel {
                task.cancel.cancel();
                task.progress.status = "cancelled".to_string();
            } else {
                task.progress.status = "running".to_string();
            }
            let _ = tx.send((res, apply_all));
            task.progress.clone()
        };

        let _ = app_handle.emit("transfer:progress", &snapshot);
        Ok(())
    }

    pub fn enqueue(
        self: &Arc<Self>,
        app_handle: AppHandle,
        sources: Vec<String>,
        dest_dir: String,
        kind: String,
    ) -> AppResult<String> {
        if sources.is_empty() {
            return Err(AppError::invalid_argument("源路径列表不能为空"));
        }
        let kind_norm = match kind.to_ascii_lowercase().as_str() {
            "copy" => "copy".to_string(),
            "move" => "move".to_string(),
            other => {
                return Err(AppError::invalid_argument(format!(
                    "不支持的传输类型: {other}"
                )));
            }
        };

        let dest_clean = normalize_display_path(&dest_dir);
        if dest_clean.is_empty() {
            return Err(AppError::invalid_argument("目标目录不能为空"));
        }

        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        let task_id = format!("transfer-{seq}");
        let cancel = CancellationToken::new();
        let pause_gate = Arc::new(PauseGate::new());
        let paused_flag = Arc::new(AtomicBool::new(false));

        let initial = TransferTaskProgress {
            task_id: task_id.clone(),
            kind: kind_norm.clone(),
            status: "queued".to_string(),
            total_bytes: 0,
            transferred_bytes: 0,
            total_files: 0,
            completed_files: 0,
            speed_bytes_per_sec: 0,
            current_file: String::new(),
            dest_dir: dest_clean.clone(),
            error: None,
            conflict: None,
        };

        {
            let mut tasks = self.tasks.lock();
            tasks.insert(
                task_id.clone(),
                TaskControl {
                    progress: initial.clone(),
                    cancel: cancel.clone(),
                    pause_gate: Arc::clone(&pause_gate),
                    paused_flag: Arc::clone(&paused_flag),
                    conflict_tx: None,
                },
            );
            self.order.lock().push(task_id.clone());
        }

        let _ = app_handle.emit("transfer:progress", &initial);

        let queue = Arc::clone(self);
        let tid = task_id.clone();
        tokio::task::spawn_blocking(move || {
            queue.run_task_blocking(
                app_handle,
                tid,
                sources,
                dest_clean,
                kind_norm,
                cancel,
                pause_gate,
            );
        });

        Ok(task_id)
    }

    fn update_and_emit(
        &self,
        app_handle: &AppHandle,
        task_id: &str,
        mutate: impl FnOnce(&mut TransferTaskProgress),
    ) {
        let snap = {
            let mut tasks = self.tasks.lock();
            if let Some(t) = tasks.get_mut(task_id) {
                mutate(&mut t.progress);
                Some(t.progress.clone())
            } else {
                None
            }
        };
        if let Some(s) = snap {
            let _ = app_handle.emit("transfer:progress", &s);
        }
    }

    fn request_conflict_decision(
        &self,
        app_handle: &AppHandle,
        task_id: &str,
        conflict: ConflictInfo,
    ) -> (ConflictResolution, bool) {
        let (tx, rx) = oneshot::channel();
        let snap = {
            let mut tasks = self.tasks.lock();
            if let Some(t) = tasks.get_mut(task_id) {
                t.progress.status = "conflict".to_string();
                t.progress.conflict = Some(conflict);
                t.progress.speed_bytes_per_sec = 0;
                t.conflict_tx = Some(tx);
                Some(t.progress.clone())
            } else {
                None
            }
        };
        if let Some(s) = snap {
            let _ = app_handle.emit("transfer:progress", &s);
        }

        rx.blocking_recv()
            .unwrap_or((ConflictResolution::Cancel, false))
    }

    fn run_task_blocking(
        &self,
        app_handle: AppHandle,
        task_id: String,
        sources: Vec<String>,
        dest_dir: String,
        kind: String,
        cancel: CancellationToken,
        pause_gate: Arc<PauseGate>,
    ) {
        let is_move = kind == "move";
        self.update_and_emit(&app_handle, &task_id, |p| {
            p.status = "running".to_string();
        });

        let dest_long = to_win32_long_path(&dest_dir);
        if !Path::new(&dest_long).is_dir() {
            self.update_and_emit(&app_handle, &task_id, |p| {
                p.status = "failed".to_string();
                p.error = Some(format!("目标目录不存在: {dest_dir}"));
            });
            return;
        }

        // Phase 1: Scan sources to compute total_files & total_bytes.
        let mut total_bytes = 0u64;
        let mut total_files = 0usize;
        let clean_sources: Vec<String> = sources.iter().map(|s| normalize_display_path(s)).collect();

        for src in &clean_sources {
            if cancel.is_cancelled() {
                self.mark_cancelled(&app_handle, &task_id);
                return;
            }
            if let Err(e) = scan_source_stats(src, &cancel, &mut total_bytes, &mut total_files) {
                if e.is_cancelled() {
                    self.mark_cancelled(&app_handle, &task_id);
                } else {
                    self.mark_failed(&app_handle, &task_id, e.message);
                }
                return;
            }
        }

        self.update_and_emit(&app_handle, &task_id, |p| {
            p.total_bytes = total_bytes;
            p.total_files = total_files;
        });

        // Phase 2: Execute copy/move with throttling, pause, cancel & conflict resolution.
        let mut ctx = TransferRuntimeCtx {
            app_handle: &app_handle,
            queue: self,
            task_id: &task_id,
            cancel: &cancel,
            pause_gate: &pause_gate,
            transferred_bytes: 0,
            completed_files: 0,
            last_emit: Instant::now(),
            speed_window_start: Instant::now(),
            speed_window_bytes: 0,
            current_speed: 0,
            apply_all_resolution: None,
        };

        let mut dest_changed = false;

        for src in &clean_sources {
            if ctx.check_pause_or_cancel() {
                self.mark_cancelled(&app_handle, &task_id);
                return;
            }

            let (src_parent, src_name) = split_parent_and_name(src);
            if src_name.is_empty() {
                self.mark_failed(&app_handle, &task_id, format!("无效的源路径: {src}"));
                return;
            }

            let same_dir = normalize_path_key(&src_parent) == normalize_path_key(&dest_dir);

            // Moving into the exact same directory is a no-op.
            if is_move && same_dir {
                continue;
            }

            // Prevent copying/moving a directory into itself or its descendant.
            let src_key = normalize_path_key(src);
            let dest_key = normalize_path_key(&dest_dir);
            if dest_key == src_key || dest_key.starts_with(&format!("{src_key}\\")) {
                self.mark_failed(
                    &app_handle,
                    &task_id,
                    format!("无法将目录 '{src_name}' 传输到其自身子目录中"),
                );
                return;
            }

            let target_path = if !is_move && same_dir {
                generate_same_dir_copy_name(&dest_dir, &src_name)
            } else {
                join_win_path(&dest_dir, &src_name)
            };

            let res = transfer_entry(src, &target_path, is_move, &mut ctx);
            match res {
                Ok(did_work) => {
                    if did_work {
                        dest_changed = true;
                    }
                }
                Err(e) if e.is_cancelled() => {
                    self.mark_cancelled(&app_handle, &task_id);
                    return;
                }
                Err(e) => {
                    self.mark_failed(&app_handle, &task_id, e.message);
                    return;
                }
            }
        }

        self.update_and_emit(&app_handle, &task_id, |p| {
            p.status = "completed".to_string();
            p.transferred_bytes = p.transferred_bytes.min(p.total_bytes);
            p.speed_bytes_per_sec = 0;
            p.conflict = None;
        });

        if dest_changed {
            let _ = app_handle.emit("fs:dir-changed", serde_json::json!({ "path": dest_dir }));
        }
    }

    fn mark_cancelled(&self, app_handle: &AppHandle, task_id: &str) {
        self.update_and_emit(app_handle, task_id, |p| {
            p.status = "cancelled".to_string();
            p.speed_bytes_per_sec = 0;
            p.conflict = None;
        });
    }

    fn mark_failed(&self, app_handle: &AppHandle, task_id: &str, message: String) {
        self.update_and_emit(app_handle, task_id, |p| {
            p.status = "failed".to_string();
            p.error = Some(message);
            p.speed_bytes_per_sec = 0;
            p.conflict = None;
        });
    }
}

struct TransferRuntimeCtx<'a> {
    app_handle: &'a AppHandle,
    queue: &'a TransferQueue,
    task_id: &'a str,
    cancel: &'a CancellationToken,
    pause_gate: &'a PauseGate,
    transferred_bytes: u64,
    completed_files: usize,
    last_emit: Instant,
    speed_window_start: Instant,
    speed_window_bytes: u64,
    current_speed: u64,
    apply_all_resolution: Option<ConflictResolution>,
}

impl<'a> TransferRuntimeCtx<'a> {
    fn check_pause_or_cancel(&self) -> bool {
        self.pause_gate.wait_if_paused(self.cancel)
    }

    fn record_progress(&mut self, bytes_delta: u64, current_file: &str, force_emit: bool) {
        self.transferred_bytes = self.transferred_bytes.saturating_add(bytes_delta);
        self.speed_window_bytes = self.speed_window_bytes.saturating_add(bytes_delta);

        let speed_elapsed = self.speed_window_start.elapsed();
        if speed_elapsed >= Duration::from_millis(250) {
            let secs = speed_elapsed.as_secs_f64();
            if secs > 0.0 {
                self.current_speed = (self.speed_window_bytes as f64 / secs) as u64;
            }
            self.speed_window_start = Instant::now();
            self.speed_window_bytes = 0;
        }

        if force_emit || self.last_emit.elapsed().as_millis() >= PROGRESS_EMIT_INTERVAL_MS {
            self.last_emit = Instant::now();
            let transferred = self.transferred_bytes;
            let completed = self.completed_files;
            let speed = self.current_speed;
            let file_str = current_file.to_string();
            self.queue
                .update_and_emit(self.app_handle, self.task_id, |p| {
                    p.transferred_bytes = transferred;
                    p.completed_files = completed;
                    p.speed_bytes_per_sec = speed;
                    p.current_file = file_str;
                });
        }
    }

    fn resolve_file_conflict(
        &mut self,
        source_path: &str,
        target_path: &str,
        source_size: u64,
        target_size: u64,
    ) -> AppResult<ConflictResolution> {
        if let Some(res) = self.apply_all_resolution {
            return Ok(res);
        }

        let (_, file_name) = split_parent_and_name(target_path);
        let info = ConflictInfo {
            task_id: self.task_id.to_string(),
            source_path: source_path.to_string(),
            target_path: target_path.to_string(),
            file_name,
            source_size,
            target_size,
        };

        let (res, apply_all) =
            self.queue
                .request_conflict_decision(self.app_handle, self.task_id, info);

        if res == ConflictResolution::Cancel {
            return Err(AppError::cancelled());
        }
        if apply_all {
            self.apply_all_resolution = Some(res);
        }
        Ok(res)
    }
}

fn path_lexists(long_path: &str) -> bool {
    fs::symlink_metadata(long_path).is_ok()
}

fn is_reparse_meta(meta: &fs::Metadata) -> bool {
    (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
}

fn remove_link_or_empty_dir(long_path: &str) -> AppResult<()> {
    if fs::remove_file(long_path).is_err() {
        fs::remove_dir(long_path)?;
    }
    Ok(())
}

fn scan_source_stats(
    path: &str,
    cancel: &CancellationToken,
    total_bytes: &mut u64,
    total_files: &mut usize,
) -> AppResult<()> {
    if cancel.is_cancelled() {
        return Err(AppError::cancelled());
    }
    let long = to_win32_long_path(path);
    let meta = fs::symlink_metadata(&long).map_err(|e| AppError::from_io(e, Some(path)))?;
    if is_reparse_meta(&meta) {
        // Never recurse into junctions/reparse directories (prevents cycles & double counting).
        if meta.file_type().is_symlink() {
            *total_bytes = total_bytes.saturating_add(meta.len());
        }
        *total_files = total_files.saturating_add(1);
        return Ok(());
    }
    if meta.is_dir() {
        for entry in fs::read_dir(&long)? {
            if cancel.is_cancelled() {
                return Err(AppError::cancelled());
            }
            let entry = entry?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            let child = join_win_path(path, &child_name);
            scan_source_stats(&child, cancel, total_bytes, total_files)?;
        }
    } else {
        *total_bytes = total_bytes.saturating_add(meta.len());
        *total_files = total_files.saturating_add(1);
    }
    Ok(())
}

fn split_stem_ext(name: &str, is_dir: bool) -> (&str, &str) {
    if is_dir {
        return (name, "");
    }
    match name.rfind('.') {
        Some(idx) if idx > 0 => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    }
}

/// Same-directory copy auto-renaming: `name - 副本.ext`, `name - 副本 (2).ext`, ...
fn generate_same_dir_copy_name(dest_dir: &str, original_name: &str) -> String {
    let orig_long = to_win32_long_path(&join_win_path(dest_dir, original_name));
    let is_dir = fs::symlink_metadata(&orig_long).map(|m| m.is_dir()).unwrap_or(false);
    let (stem, ext) = split_stem_ext(original_name, is_dir);

    let first = join_win_path(dest_dir, &format!("{stem} - 副本{ext}"));
    if !path_lexists(&to_win32_long_path(&first)) {
        return first;
    }
    for n in 2..=9999 {
        let cand = join_win_path(dest_dir, &format!("{stem} - 副本 ({n}){ext}"));
        if !path_lexists(&to_win32_long_path(&cand)) {
            return cand;
        }
    }
    join_win_path(dest_dir, &format!("{stem} - 副本 (copy){ext}"))
}

/// Conflict auto-renaming: `name (1).ext`, `name (2).ext`, ...
fn generate_conflict_rename_path(target_path: &str, is_dir: bool) -> String {
    let (parent, name) = split_parent_and_name(target_path);
    let (stem, ext) = split_stem_ext(&name, is_dir);
    for n in 1..=9999 {
        let cand = join_win_path(&parent, &format!("{stem} ({n}){ext}"));
        if !path_lexists(&to_win32_long_path(&cand)) {
            return cand;
        }
    }
    join_win_path(&parent, &format!("{stem} (renamed){ext}"))
}

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard {
    path: String,
    committed: bool,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn move_with_replace(from_long: &str, to_long: &str, replace: bool) -> windows::core::Result<()> {
    let from_w = wide_null(from_long);
    let to_w = wide_null(to_long);
    let flags = if replace {
        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
    } else {
        MOVE_FILE_FLAGS(0)
    };
    unsafe { MoveFileExW(PCWSTR(from_w.as_ptr()), PCWSTR(to_w.as_ptr()), flags) }
}

fn clear_readonly_file(long_path: &str) {
    let wide = wide_null(long_path);
    unsafe {
        let attrs = GetFileAttributesW(PCWSTR(wide.as_ptr()));
        if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY.0) != 0 {
            let _ = SetFileAttributesW(
                PCWSTR(wide.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(attrs & !FILE_ATTRIBUTE_READONLY.0),
            );
        }
    }
}

fn is_already_exists_code(code: u32) -> bool {
    code == 80 || code == 183 // ERROR_ALREADY_EXISTS / ERROR_FILE_EXISTS
}

fn try_fast_move(src: &str, dst: &str, replace: bool) -> Result<bool, AppError> {
    let src_long = to_win32_long_path(src);
    let dst_long = to_win32_long_path(dst);

    let res = move_with_replace(&src_long, &dst_long, replace);
    if res.is_ok() {
        return Ok(true);
    }
    let code = unsafe { GetLastError().0 };
    if code == ERROR_NOT_SAME_DEVICE.0 {
        return Ok(false);
    }
    // Without explicit user consent to overwrite, an existing target (including a
    // concurrent task that just created it) must never be replaced.
    if !replace && is_already_exists_code(code) {
        return Ok(false);
    }
    if replace && (code == 5 || code == 32) {
        clear_readonly_file(&dst_long);
        if move_with_replace(&src_long, &dst_long, true).is_ok() {
            return Ok(true);
        }
        let code2 = unsafe { GetLastError().0 };
        return Err(AppError::from_win32_code(code2, src));
    }
    Err(AppError::from_win32_code(code, src))
}

fn transfer_entry(
    src: &str,
    dst: &str,
    is_move: bool,
    ctx: &mut TransferRuntimeCtx<'_>,
) -> AppResult<bool> {
    if ctx.check_pause_or_cancel() {
        return Err(AppError::cancelled());
    }

    let src_long = to_win32_long_path(src);
    let dst_long = to_win32_long_path(dst);
    let src_meta = fs::symlink_metadata(&src_long)?;

    // 1. Symbolic links: copy/move the link itself, never traverse its target.
    if src_meta.file_type().is_symlink() {
        let display_name = split_parent_and_name(src).1;
        let src_size = src_meta.len();
        let mut final_dst = dst.to_string();
        let mut final_dst_long = dst_long.clone();

        let mut overwrite = false;
        if path_lexists(&final_dst_long) {
            match ctx.resolve_file_conflict(src, &final_dst, src_size, src_size)? {
                ConflictResolution::Skip => {
                    ctx.completed_files += 1;
                    ctx.record_progress(src_size, &display_name, false);
                    return Ok(false);
                }
                ConflictResolution::Overwrite => {
                    overwrite = true;
                }
                ConflictResolution::Rename => {
                    let is_dir_link = fs::metadata(&src_long).map(|m| m.is_dir()).unwrap_or(false);
                    final_dst = generate_conflict_rename_path(&final_dst, is_dir_link);
                    final_dst_long = to_win32_long_path(&final_dst);
                }
                ConflictResolution::Cancel => return Err(AppError::cancelled()),
            }
        }

        if is_move && !overwrite {
            if matches!(try_fast_move(src, &final_dst, false), Ok(true)) {
                ctx.completed_files += 1;
                ctx.record_progress(src_size, &display_name, true);
                return Ok(true);
            }
        }

        // Create the new symlink at a temporary sibling path FIRST; only after it
        // exists do we swap it into place (with backup + rollback on failure).
        // Overwriting never deletes the old target before the replacement is ready.
        let is_dir_link = fs::metadata(&src_long).map(|m| m.is_dir()).unwrap_or(false);
        let link_target = fs::read_link(&src_long)?;
        commit_symlink_transaction(
            &link_target,
            is_dir_link,
            &final_dst_long,
            overwrite,
        )?;

        ctx.completed_files += 1;
        ctx.record_progress(src_size, &display_name, false);
        if is_move {
            remove_link_or_empty_dir(&src_long)?;
        }
        return Ok(true);
    }

    // 2. Non-symlink reparse points (e.g. junctions): never recurse into target.
    if is_reparse_meta(&src_meta) {
        if is_move && !path_lexists(&dst_long) {
            if matches!(try_fast_move(src, dst, false), Ok(true)) {
                ctx.completed_files += 1;
                ctx.record_progress(0, &display_name_fallback(dst), true);
                return Ok(true);
            }
        }
        ctx.queue.update_and_emit(ctx.app_handle, ctx.task_id, |p| {
            p.error = Some(format!(
                "警告：已跳过重解析目录联接以避免循环或重复复制: {src}"
            ));
        });
        ctx.completed_files += 1;
        ctx.record_progress(0, &display_name_fallback(dst), false);
        return Ok(false);
    }

    // 3. Normal directories: merge/copy children recursively.
    if src_meta.is_dir() {
        // Fast move for whole directory when destination doesn't exist yet on same volume.
        if is_move && !path_lexists(&dst_long) {
            if let Ok(true) = try_fast_move(src, dst, false) {
                let mut moved_bytes = 0u64;
                let mut moved_files = 0usize;
                let _ = scan_source_stats(dst, ctx.cancel, &mut moved_bytes, &mut moved_files);
                ctx.completed_files += moved_files;
                ctx.record_progress(moved_bytes, dst, true);
                return Ok(true);
            }
        }

        if path_lexists(&dst_long)
            && fs::metadata(&dst_long).map(|m| !m.is_dir()).unwrap_or(false)
        {
            return Err(AppError::invalid_argument(format!(
                "目标是文件，无法将文件夹合并到文件: {dst}"
            )));
        }

        // Create destination directory if missing, then recursively merge/copy children.
        if !path_lexists(&dst_long) {
            fs::create_dir_all(&dst_long)?;
        }

        let mut all_children_moved = true;
        for entry in fs::read_dir(&src_long)? {
            if ctx.check_pause_or_cancel() {
                return Err(AppError::cancelled());
            }
            let entry = entry?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            let child_src = join_win_path(src, &child_name);
            let child_dst = join_win_path(dst, &child_name);
            let did = transfer_entry(&child_src, &child_dst, is_move, ctx)?;
            if !did {
                all_children_moved = false;
            }
        }

        let _ = all_children_moved;
        if is_move {
            // Only removes the directory when no skipped or locked children remain.
            let _ = fs::remove_dir(&src_long);
        }
        return Ok(true);
    }

    // Single file transfer
    let (_, display_name) = split_parent_and_name(src);
    let src_size = src_meta.len();
    let mut final_dst = dst.to_string();
    let mut final_dst_long = dst_long;
    let mut overwrite = false;

    if path_lexists(&final_dst_long) {
        // Never delete or overwrite a directory when copying/moving a single file.
        if fs::metadata(&final_dst_long).map(|m| m.is_dir()).unwrap_or(false) {
            return Err(AppError::invalid_argument(format!(
                "目标是文件夹，无法以同名文件覆盖（已保护目录数据）: {final_dst}"
            )));
        }
        let target_size = fs::metadata(&final_dst_long).map(|m| m.len()).unwrap_or(0);
        match ctx.resolve_file_conflict(src, &final_dst, src_size, target_size)? {
            ConflictResolution::Skip => {
                ctx.completed_files += 1;
                ctx.record_progress(src_size, &display_name, false);
                return Ok(false);
            }
            ConflictResolution::Overwrite => {
                // Keep existing target untouched until temp copy commits atomically.
                overwrite = true;
            }
            ConflictResolution::Rename => {
                final_dst = generate_conflict_rename_path(&final_dst, false);
                final_dst_long = to_win32_long_path(&final_dst);
            }
            ConflictResolution::Cancel => return Err(AppError::cancelled()),
        }
    }

    // Fast same-volume move for single file (never overwrites unless overwrite=true).
    if is_move {
        if let Ok(true) = try_fast_move(src, &final_dst, overwrite) {
            ctx.completed_files += 1;
            ctx.record_progress(src_size, &display_name, false);
            return Ok(true);
        }
    }

    // Chunked streaming copy (commits atomically without overwriting unless allowed).
    copy_file_chunked(
        &src_long,
        &final_dst_long,
        &display_name,
        overwrite,
        ctx,
    )?;
    ctx.completed_files += 1;
    ctx.record_progress(0, &display_name, false);

    if is_move {
        // Only delete source after destination copy has committed successfully.
        clear_readonly_file(&src_long);
        fs::remove_file(&src_long).map_err(|e| {
            AppError::from_io(
                e,
                Some(&format!("{src}（目标已复制成功，但源文件清理失败）")),
            )
        })?;
    }

    Ok(true)
}

fn display_name_fallback(path: &str) -> String {
    let name = split_parent_and_name(path).1;
    if name.is_empty() { path.to_string() } else { name }
}

fn copy_file_chunked(
    src_long: &str,
    dst_long: &str,
    display_name: &str,
    overwrite: bool,
    ctx: &mut TransferRuntimeCtx<'_>,
) -> AppResult<()> {
    let (parent_clean, _) = split_parent_and_name(dst_long);
    if parent_clean.is_empty() {
        return Err(AppError::invalid_argument("目标路径无有效父目录"));
    }

    let mut reader = File::open(src_long)?;
    let mut created: Option<(File, TempFileGuard)> = None;
    for _ in 0..32 {
        let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_display = join_win_path(
            &parent_clean,
            &format!(".plume-part-{}-{seq}.tmp", std::process::id()),
        );
        let temp_long = to_win32_long_path(&temp_display);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_long)
        {
            Ok(file) => {
                created = Some((
                    file,
                    TempFileGuard {
                        path: temp_long,
                        committed: false,
                    },
                ));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::from_io(e, Some(&temp_display))),
        }
    }
    let (mut writer, mut guard) =
        created.ok_or_else(|| AppError::io("无法创建临时传输文件"))?;
    let mut buf = vec![0u8; COPY_BUF_SIZE];

    loop {
        if ctx.check_pause_or_cancel() {
            // TempFileGuard removes the partial temp file; original target stays intact.
            return Err(AppError::cancelled());
        }

        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
        ctx.record_progress(n as u64, display_name, false);
    }

    if let Ok(meta) = fs::metadata(src_long) {
        if let Ok(modified) = meta.modified() {
            let _ = writer.set_times(std::fs::FileTimes::new().set_modified(modified));
        }
    }
    writer.flush()?;
    let _ = writer.sync_all();
    drop(writer);

    commit_temp_file(&guard.path, dst_long, overwrite)?;
    guard.committed = true;
    Ok(())
}

/// Atomically commit a completed temporary file to `dst_long`.
/// `allow_overwrite` is true ONLY when the user explicitly chose Overwrite.
/// If another task creates `dst_long` after our existence check (TOCTOU race),
/// non-overwrite commits retry at a conflict-renamed sibling path without touching
/// the other task's file, so neither file is ever lost or overwritten.
fn commit_temp_file(temp_long: &str, dst_long: &str, allow_overwrite: bool) -> AppResult<String> {
    commit_temp_file_with(temp_long, dst_long, allow_overwrite, |from, to, replace| {
        move_with_replace(from, to, replace)
    })
}

fn commit_temp_file_with<F>(
    temp_long: &str,
    dst_long: &str,
    allow_overwrite: bool,
    move_fn: F,
) -> AppResult<String>
where
    F: Fn(&str, &str, bool) -> windows::core::Result<()>,
{
    let mut target_long = dst_long.to_string();
    for _attempt in 0..32 {
        if move_fn(temp_long, &target_long, allow_overwrite).is_ok() {
            return Ok(target_long);
        }
        let code = unsafe { GetLastError().0 };

        if is_already_exists_code(code) {
            if allow_overwrite {
                clear_readonly_file(&target_long);
                if move_fn(temp_long, &target_long, true).is_ok() {
                    return Ok(target_long);
                }
                continue;
            }
            // Another writer claimed dst_long after our check. Never overwrite it:
            // choose a fresh non-existing sibling name and retry the atomic commit.
            let target_clean = strip_win32_prefix_for_commit(&target_long);
            let renamed = generate_conflict_rename_path(&target_clean, false);
            target_long = to_win32_long_path(&renamed);
            continue;
        }

        if allow_overwrite && (code == 5 || code == 32) {
            clear_readonly_file(&target_long);
            if move_fn(temp_long, &target_long, true).is_ok() {
                return Ok(target_long);
            }
        }

        return Err(AppError::from_win32_code(code, &target_long));
    }

    Err(AppError::io(format!(
        "提交临时文件失败（目标持续被并发占用）：{}",
        strip_win32_prefix_for_commit(&target_long)
    )))
}

fn strip_win32_prefix_for_commit(p: &str) -> String {
    crate::fs_engine::path_utils::strip_win32_prefix(p)
}

fn unique_sibling_path(target_long: &str, tag: &str) -> String {
    let (parent, _) = split_parent_and_name(&strip_win32_prefix_for_commit(target_long));
    for _ in 0..256 {
        let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let cand = join_win_path(
            &parent,
            &format!(".plume-{tag}-{}-{seq}.tmp", std::process::id()),
        );
        let cand_long = to_win32_long_path(&cand);
        if !path_lexists(&cand_long) {
            return cand_long;
        }
    }
    let fallback = join_win_path(&parent, &format!(".plume-{tag}-fallback-{}.tmp", std::process::id()));
    to_win32_long_path(&fallback)
}

struct TempLinkGuard {
    path: String,
    armed: bool,
}

impl Drop for TempLinkGuard {
    fn drop(&mut self) {
        if self.armed && path_lexists(&self.path) {
            let _ = remove_link_or_empty_dir(&self.path);
        }
    }
}

fn remove_link_or_dir_entry(long_path: &str) -> AppResult<()> {
    let meta = fs::symlink_metadata(long_path).map_err(|e| AppError::from_io(e, Some(long_path)))?;
    if meta.is_dir() && !is_reparse_meta(&meta) {
        fs::remove_dir_all(long_path).map_err(|e| AppError::from_io(e, Some(long_path)))?;
    } else {
        remove_link_or_empty_dir(long_path)?;
    }
    Ok(())
}

fn create_fs_symlink(
    link_target: &Path,
    is_dir_link: bool,
    out_long: &str,
) -> AppResult<()> {
    if is_dir_link {
        std::os::windows::fs::symlink_dir(link_target, out_long)
    } else {
        std::os::windows::fs::symlink_file(link_target, out_long)
    }
    .map_err(|e| AppError::from_io(e, Some(out_long)))
}

fn commit_symlink_transaction(
    link_target: &Path,
    is_dir_link: bool,
    dst_long: &str,
    allow_overwrite: bool,
) -> AppResult<String> {
    commit_symlink_transaction_with(
        link_target,
        is_dir_link,
        dst_long,
        allow_overwrite,
        &create_fs_symlink,
        |from, to, replace| move_with_replace(from, to, replace),
    )
}

/// Transactional symlink placement (never deletes the old target before the new
/// symlink exists; rolls back the backup on any commit failure):
fn commit_symlink_transaction_with<F, M>(
    link_target: &Path,
    is_dir_link: bool,
    dst_long: &str,
    allow_overwrite: bool,
    create_link: &F,
    move_fn: M,
) -> AppResult<String>
where
    F: Fn(&Path, bool, &str) -> AppResult<()>,
    M: Fn(&str, &str, bool) -> windows::core::Result<()>,
{
    let tmp_link = unique_sibling_path(dst_long, "link");
    let mut tmp_guard = TempLinkGuard {
        path: tmp_link.clone(),
        armed: true,
    };
    create_link(link_target, is_dir_link, &tmp_link)?;

    if !path_lexists(dst_long) {
        if move_fn(&tmp_link, dst_long, false).is_ok() {
            tmp_guard.armed = false;
            return Ok(strip_win32_prefix_for_commit(dst_long));
        }
        let code = unsafe { GetLastError().0 };
        if is_already_exists_code(code) && !allow_overwrite {
            return Err(AppError::from_win32_code(code, dst_long));
        }
    }

    if !allow_overwrite {
        return Err(AppError::already_exists(strip_win32_prefix_for_commit(dst_long)));
    }

    // Refuse to overwrite a non-empty real directory via a symlink.
    if path_lexists(dst_long) {
        if let Ok(m) = fs::symlink_metadata(dst_long) {
            if m.is_dir()
                && !is_reparse_meta(&m)
                && fs::read_dir(dst_long).map(|mut it| it.next().is_some()).unwrap_or(true)
            {
                return Err(AppError::invalid_argument(format!(
                    "目标是非空文件夹，无法以软链接覆盖（已保留原目录）：{}",
                    strip_win32_prefix_for_commit(dst_long)
                )));
            }
        }
    }

    let backup_path = unique_sibling_path(dst_long, "bak");
    let mut had_backup = false;
    if path_lexists(dst_long) {
        clear_readonly_file(dst_long);
        move_fn(dst_long, &backup_path, false).map_err(|e| {
            AppError::from_windows(e, Some(&strip_win32_prefix_for_commit(dst_long)))
        })?;
        had_backup = path_lexists(&backup_path);
    }

    match move_fn(&tmp_link, dst_long, false) {
        Ok(()) => {
            tmp_guard.armed = false;
            if had_backup {
                let _ = remove_link_or_dir_entry(&backup_path);
            }
            Ok(strip_win32_prefix_for_commit(dst_long))
        }
        Err(err) => {
            let dst_display = strip_win32_prefix_for_commit(dst_long);
            if had_backup && path_lexists(&backup_path) {
                // NEVER fall back to `replace = true` here: another task may have
                // claimed `dst_long` concurrently. Attempt at most ONE no-replace
                // restore; if the destination is occupied, preserve BOTH the
                // concurrent file at `dst_long` and our backup, and report the
                // exact backup path so the caller can recover manually.
                let _ = move_fn(&backup_path, dst_long, false);
                if path_lexists(&backup_path) {
                    let backup_display = strip_win32_prefix_for_commit(&backup_path);
                    let mut e = AppError::from_windows(err, Some(&dst_display));
                    e.message = format!(
                        "{}；回滚时目标位置已被其他程序占用，已保留该位置的新文件（未覆盖），原始目标完整备份保存在：{}。请关闭占用程序后，将该备份移回 {} 以恢复",
                        e.message, backup_display, dst_display
                    );
                    return Err(e);
                }
            }
            Err(AppError::from_windows(err, Some(&dst_display)))
        }
    }
}

#[tauri::command]
pub async fn enqueue_transfer(
    state: tauri::State<'_, crate::AppState>,
    app: AppHandle,
    sources: Vec<String>,
    dest_dir: String,
    kind: String,
) -> AppResult<String> {
    let queue = std::sync::Arc::clone(&state.transfers);
    queue.enqueue(app, sources, dest_dir, kind)
}

#[tauri::command]
pub async fn transfer_action(
    state: tauri::State<'_, crate::AppState>,
    app: AppHandle,
    task_id: String,
    action: String,
) -> AppResult<()> {
    state.transfers.action(&app, &task_id, &action)
}

#[tauri::command]
pub async fn transfer_resolve_conflict(
    state: tauri::State<'_, crate::AppState>,
    app: AppHandle,
    task_id: String,
    resolution: String,
    apply_all: bool,
) -> AppResult<()> {
    state
        .transfers
        .resolve_conflict(&app, &task_id, &resolution, apply_all)
}

#[tauri::command]
pub async fn list_transfers(
    state: tauri::State<'_, crate::AppState>,
) -> AppResult<Vec<TransferTaskProgress>> {
    Ok(state.transfers.list())
}

#[tauri::command]
pub async fn clear_finished_transfers(state: tauri::State<'_, crate::AppState>) -> AppResult<()> {
    state.transfers.clear_finished();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transfer_queue_lifecycle_conflict_resolution() {
        let q = TransferQueue::new();
        // Direct state injection checks action & conflict paths without a Tauri AppHandle.
        let tid = "t-1".to_string();
        q.tasks.lock().insert(
            tid.clone(),
            TaskControl {
                progress: TransferTaskProgress {
                    task_id: tid.clone(),
                    kind: "copy".to_string(),
                    status: "running".to_string(),
                    total_bytes: 100,
                    transferred_bytes: 0,
                    total_files: 1,
                    completed_files: 0,
                    speed_bytes_per_sec: 10,
                    current_file: String::new(),
                    dest_dir: "C:\\".to_string(),
                    error: None,
                    conflict: None,
                },
                cancel: CancellationToken::new(),
                pause_gate: Arc::new(PauseGate::new()),
                paused_flag: Arc::new(AtomicBool::new(false)),
                conflict_tx: None,
            },
        );
        q.order.lock().push(tid.clone());
        q.clear_finished();
        assert_eq!(q.list().len(), 1, "running task must not be cleared");

        q.cancel_all();
        assert_eq!(q.list()[0].status, "cancelled");
        q.clear_finished();
        assert_eq!(q.list().len(), 0);
    }

    #[test]
    fn temp_file_guard_cleans_partial_files() {
        let temp = tempfile::tempdir().unwrap();
        let p = temp.path().join("partial.tmp");
        fs::write(&p, b"partial").unwrap();
        {
            let _guard = TempFileGuard {
                path: p.to_string_lossy().to_string(),
                committed: false,
            };
            assert!(p.exists());
        }
        assert!(!p.exists(), "uncommitted temp file must be deleted on drop");
    }

    #[test]
    fn non_overwrite_commit_race_never_overwrites_existing_or_concurrent_targets() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("shared.txt");
        fs::write(&target, b"ORIGINAL-TARGET").unwrap();

        let src1 = temp.path().join("src1.dat");
        fs::write(&src1, b"DATA-FROM-TASK-1").unwrap();
        let renamed_existing = commit_temp_file(
            &src1.to_string_lossy(),
            &to_win32_long_path(&target.to_string_lossy()),
            false,
        )
        .unwrap();
        // Existing target was NEVER overwritten; incoming data went to a conflict-renamed sibling.
        assert_eq!(fs::read(&target).unwrap(), b"ORIGINAL-TARGET");
        assert_eq!(
            fs::read(strip_win32_prefix_for_commit(&renamed_existing)).unwrap(),
            b"DATA-FROM-TASK-1"
        );
        assert_ne!(
            strip_win32_prefix_for_commit(&renamed_existing).to_lowercase(),
            target.to_string_lossy().to_lowercase()
        );

        // Two concurrent tasks racing to commit to the same new destination:
        // both must succeed (one at dst.txt, one at auto-renamed) with neither overwritten.
        for round in 0..8u32 {
            let race_dir = temp.path().join(format!("race_{round}"));
            fs::create_dir(&race_dir).unwrap();
            let t_path = race_dir.join("dst.txt");
            let t_long = to_win32_long_path(&t_path.to_string_lossy());
            let f1 = race_dir.join("s1.tmp");
            let f2 = race_dir.join("s2.tmp");
            fs::write(&f1, b"PAYLOAD-ONE").unwrap();
            fs::write(&f2, b"PAYLOAD-TWO").unwrap();

            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let b1 = std::sync::Arc::clone(&barrier);
            let b2 = std::sync::Arc::clone(&barrier);
            let f1s = f1.to_string_lossy().to_string();
            let f2s = f2.to_string_lossy().to_string();
            let tl1 = t_long.clone();
            let tl2 = t_long.clone();

            let h1 = std::thread::spawn(move || {
                b1.wait();
                commit_temp_file(&f1s, &tl1, false)
            });
            let h2 = std::thread::spawn(move || {
                b2.wait();
                commit_temp_file(&f2s, &tl2, false)
            });
            let r1 = h1.join().unwrap().expect("task1 must commit without failing");
            let r2 = h2.join().unwrap().expect("task2 must auto-rename without overwriting");

            assert_ne!(r1.to_lowercase(), r2.to_lowercase());
            let mut contents = Vec::new();
            for p in [r1, r2] {
                let clean = strip_win32_prefix_for_commit(&p);
                contents.push(fs::read(clean).unwrap());
            }
            assert!(contents.contains(&b"PAYLOAD-ONE".to_vec()));
            assert!(contents.contains(&b"PAYLOAD-TWO".to_vec()));
        }

        // Test TOCTOU: inject a concurrent creator between check and first move_fn call.
        let toctou_target = temp.path().join("toctou.txt");
        let tmp_c = temp.path().join("tmp_commit.tmp");
        fs::write(&tmp_c, b"OURS").unwrap();
        let tt_long = to_win32_long_path(&toctou_target.to_string_lossy());
        let committed = commit_temp_file_with(
            &tmp_c.to_string_lossy(),
            &tt_long,
            false,
            |from, to, replace| {
                if !toctou_target.exists() {
                    fs::write(&toctou_target, b"INTERFERING-WRITER").unwrap();
                }
                move_with_replace(from, to, replace)
            },
        )
        .unwrap();
        let committed_clean = strip_win32_prefix_for_commit(&committed);
        assert_eq!(fs::read(&toctou_target).unwrap(), b"INTERFERING-WRITER");
        assert_eq!(fs::read(committed_clean).unwrap(), b"OURS");
    }

    #[test]
    fn symlink_overwrite_preserves_old_target_on_failure_and_restores_backup() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_string_lossy().to_string();
        let real_target = temp.path().join("real_target_dir");
        fs::create_dir(&real_target).unwrap();
        fs::write(real_target.join("inside.txt"), b"inside").unwrap();

        let dst = temp.path().join("my_link");
        std::os::windows::fs::symlink_dir(&real_target, &dst).unwrap();
        let dst_long = to_win32_long_path(&dst.to_string_lossy());

        // Case A: symlink creation fails -> old target untouched.
        let err = commit_symlink_transaction_with(
            Path::new("C:\\nonexistent"),
            true,
            &dst_long,
            true,
            &|_t, _isd, _out| Err(AppError::io("simulated symlink creation failure")),
            |from, to, replace| move_with_replace(from, to, replace),
        )
        .unwrap_err();
        assert!(err.message.contains("simulated"));
        assert_eq!(fs::read_link(&dst).unwrap(), real_target);

        // Case B: temp link created & old moved to backup, then moving temp->dst fails -> rollback.
        let new_link_target = temp.path().join("other_dir");
        fs::create_dir(&new_link_target).unwrap();
        let dst_str = dst_long.clone();
        let err2 = commit_symlink_transaction_with(
            &new_link_target,
            true,
            &dst_long,
            true,
            &create_fs_symlink,
            move |from, to, replace| {
                if from.contains(".plume-link-") && to == dst_str.as_str() {
                    // Simulate access denied / I/O error during final link placement
                    return Err(windows::core::Error::from_hresult(
                        windows::core::HRESULT(0x8007_0005u32 as i32),
                    ));
                }
                move_with_replace(from, to, replace)
            },
        )
        .unwrap_err();
        assert!(err2.code == "AccessDenied" || !err2.message.is_empty());
        assert_eq!(
            fs::read_link(&dst).unwrap(),
            real_target,
            "rollback must restore original symlink at original path"
        );
        assert_eq!(fs::read(real_target.join("inside.txt")).unwrap(), b"inside");

        // Case C: successful overwrite swaps to new link and cleans backup.
        commit_symlink_transaction(&new_link_target, true, &dst_long, true).unwrap();
        assert_eq!(fs::read_link(&dst).unwrap(), new_link_target);

        // Non-overwrite onto an existing link must not overwrite.
        assert!(commit_symlink_transaction(&real_target, true, &dst_long, false).is_err());
        assert_eq!(fs::read_link(&dst).unwrap(), new_link_target);

        let leftovers = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".plume-")).count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn explicit_overwrite_only_happens_when_allowed() {
        let temp = tempfile::tempdir().unwrap();
        let dst = temp.path().join("target.txt");
        fs::write(&dst, b"KEEP-ME").unwrap();
        let tmp = temp.path().join("incoming.tmp");
        fs::write(&tmp, b"NEW-DATA").unwrap();

        // allow_overwrite = false -> original MUST remain untouched
        let r = commit_temp_file(&tmp.to_string_lossy(), &to_win32_long_path(&dst.to_string_lossy()), false).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"KEEP-ME");
        assert_eq!(fs::read(strip_win32_prefix_for_commit(&r)).unwrap(), b"NEW-DATA");

        // allow_overwrite = true -> user explicitly chose Overwrite, so dst gets replaced atomically
        let tmp2 = temp.path().join("incoming2.tmp");
        fs::write(&tmp2, b"EXPLICIT-OVERWRITE").unwrap();
        let r2 = commit_temp_file(&tmp2.to_string_lossy(), &to_win32_long_path(&dst.to_string_lossy()), true).unwrap();
        assert_eq!(strip_win32_prefix_for_commit(&r2).to_lowercase(), dst.to_string_lossy().to_lowercase());
        assert_eq!(fs::read(&dst).unwrap(), b"EXPLICIT-OVERWRITE");
    }

    #[test]
    fn symlink_rollback_never_overwrites_concurrent_placeholder_and_keeps_backup() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let real_target = dir.join("real_target_dir");
        fs::create_dir(&real_target).unwrap();
        fs::write(real_target.join("inside.txt"), b"original-inside").unwrap();
        let dst = dir.join("link_dst");
        std::os::windows::fs::symlink_dir(&real_target, &dst).unwrap();
        let dst_long = to_win32_long_path(&dst.to_string_lossy());
        let dst_display = strip_win32_prefix_for_commit(&dst_long);

        let new_link_target = dir.join("new_target_dir");
        fs::create_dir(&new_link_target).unwrap();

        let replace_on_backup_calls = Rc::new(RefCell::new(0usize));
        let replace_counter = Rc::clone(&replace_on_backup_calls);
        let dst_long_for_closure = dst_long.clone();

        // Simulate: dst moved to .plume-bak-*, then another writer creates a file at
        // dst right before our new link commit fails.
        let err = commit_symlink_transaction_with(
            &new_link_target,
            true,
            &dst_long,
            true,
            &create_fs_symlink,
            move |from, to, replace| {
                if from.contains(".plume-link-") && to == dst_long_for_closure {
                    // Concurrent writer claimed dst while we were committing.
                    fs::write(to, b"CONCURRENT-PLACEHOLDER-DATA").unwrap();
                    return Err(windows::core::Error::from_hresult(
                        windows::core::HRESULT(0x8007_00B7u32 as i32), // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)
                    ));
                }
                if from.contains(".plume-bak-") && to == dst_long_for_closure && replace {
                    *replace_counter.borrow_mut() += 1;
                }
                move_with_replace(from, to, replace)
            },
        )
        .unwrap_err();

        assert_eq!(
            *replace_on_backup_calls.borrow(),
            0,
            "rollback must NEVER attempt a replace=true move onto dst"
        );
        // Concurrent placeholder at dst must be untouched.
        assert_eq!(
            fs::read(&dst).unwrap(),
            b"CONCURRENT-PLACEHOLDER-DATA",
            "concurrently written file at destination must be preserved byte-for-byte"
        );
        // Backup must still exist and point to the original symlink target.
        let bak_path = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().contains(".plume-bak-"))
                    .unwrap_or(false)
            })
            .expect("original backup must be preserved on disk");
        assert_eq!(fs::read_link(&bak_path).unwrap(), real_target);
        assert_eq!(
            fs::read(real_target.join("inside.txt")).unwrap(),
            b"original-inside"
        );
        // Error message must surface both the backup recovery path and destination path.
        let bak_display = strip_win32_prefix_for_commit(&to_win32_long_path(&bak_path.to_string_lossy()));
        assert!(
            err.message.contains(&bak_display),
            "error message must contain backup recovery path: {}",
            err.message
        );
        assert!(
            err.message.contains(&dst_display),
            "error message must contain destination path: {}",
            err.message
        );
        // Temp link cleaned up (no leaked temp symlinks).
        let tmp_left = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".plume-link-"))
            .count();
        assert_eq!(tmp_left, 0, "temporary symlink should be cleaned up");
    }

    #[test]
    fn symlink_rollback_restore_error_also_keeps_backup_and_destination() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let old_file = dir.join("old_payload.bin");
        fs::write(&old_file, b"OLD-PAYLOAD").unwrap();
        let dst = dir.join("dst_item");
        fs::copy(&old_file, &dst).unwrap();
        let dst_long = to_win32_long_path(&dst.to_string_lossy());
        let dst_display = strip_win32_prefix_for_commit(&dst_long);
        let dst_long_for_closure = dst_long.clone();

        let err = commit_symlink_transaction_with(
            &old_file,
            false,
            &dst_long,
            true,
            &create_fs_symlink,
            move |from, to, replace| {
                if from.contains(".plume-bak-") && to == dst_long_for_closure {
                    // Simulate rollback failure (e.g. sharing violation / lock on backup).
                    let _ = replace; // must be false anyway
                    assert!(!replace, "rollback restore must never pass replace=true");
                    return Err(windows::core::Error::from_hresult(
                        windows::core::HRESULT(0x8007_0020u32 as i32),
                    ));
                }
                if from.contains(".plume-link-") && to == dst_long_for_closure {
                    fs::write(to, b"OTHER-WRITER").unwrap();
                    return Err(windows::core::Error::from_hresult(
                        windows::core::HRESULT(0x8007_0020u32 as i32),
                    ));
                }
                move_with_replace(from, to, replace)
            },
        )
        .unwrap_err();

        assert_eq!(fs::read(&dst).unwrap(), b"OTHER-WRITER");
        let baks: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().contains(".plume-bak-"))
            .collect();
        assert_eq!(baks.len(), 1, "exactly one backup must be retained");
        assert_eq!(fs::read(&baks[0]).unwrap(), b"OLD-PAYLOAD");
        let bak_display = strip_win32_prefix_for_commit(&to_win32_long_path(&baks[0].to_string_lossy()));
        assert!(err.message.contains(&bak_display));
        assert!(err.message.contains(&dst_display));
    }
}
