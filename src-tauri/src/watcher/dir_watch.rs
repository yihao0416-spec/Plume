use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, HANDLE, ERROR_IO_INCOMPLETE, ERROR_OPERATION_ABORTED, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED,
    FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_CREATION,
    FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
    FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::{
    CreateEventW, INFINITE, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
};

use crate::error::AppError;
use crate::fs_engine::path_utils::{clean_display_path, to_win32_path, wide_null};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirChangedPayload {
    path: String,
    watch_id: u64,
}

#[derive(Default)]
struct HandleSlots {
    dir: usize,
    cancel_event: usize,
}

struct WatchControl {
    slots: Mutex<HandleSlots>,
    cancelled: AtomicBool,
}

impl WatchControl {
    fn new() -> Self {
        Self {
            slots: Mutex::new(HandleSlots::default()),
            cancelled: AtomicBool::new(false),
        }
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let slots = self.slots.lock();
        unsafe {
            if slots.cancel_event != 0 {
                let _ = SetEvent(HANDLE(slots.cancel_event as *mut std::ffi::c_void));
            }
            if slots.dir != 0 {
                let _ = CancelIoEx(HANDLE(slots.dir as *mut std::ffi::c_void), None);
            }
        }
    }
}

struct ActiveWatch {
    refs: usize,
    control: Arc<WatchControl>,
    join: Option<JoinHandle<()>>,
}

impl ActiveWatch {
    fn finish(mut self) {
        self.control.stop();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

#[derive(Default)]
struct WatchState {
    consumers: HashMap<(String, String), String>,
    /// Last applied sequence number per consumer, including unwatch tombstones.
    last_seq: HashMap<(String, String), u64>,
    watches: HashMap<String, ActiveWatch>,
}

impl WatchState {
    /// Returns `false` (and leaves state untouched) when `seq` is older than the
    /// last applied operation for `(pane_id, tab_id)`. This makes IPC `watch` /
    /// `unwatch` order-independent even when `spawn_blocking` reorders execution.
    fn record_sequence(&mut self, pane_id: &str, tab_id: &str, seq: u64) -> bool {
        let key = (pane_id.to_string(), tab_id.to_string());
        if let Some(&prev) = self.last_seq.get(&key) {
            if seq < prev {
                return false;
            }
        }
        self.last_seq.insert(key, seq);
        true
    }
}

struct WatchManagerInner {
    app: AppHandle,
    state: Mutex<WatchState>,
    next_seq: AtomicU64,
}

impl Drop for WatchManagerInner {
    fn drop(&mut self) {
        let mut state = self.state.lock();
        state.consumers.clear();
        let watches: Vec<ActiveWatch> = state.watches.drain().map(|(_, w)| w).collect();
        drop(state);
        for watch in watches {
            watch.finish();
        }
    }
}

#[derive(Clone)]
pub struct WatchManager {
    inner: Arc<WatchManagerInner>,
}

impl WatchManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            inner: Arc::new(WatchManagerInner {
                app,
                state: Mutex::new(WatchState::default()),
                next_seq: AtomicU64::new(1),
            }),
        }
    }

    pub fn next_sequence(&self) -> u64 {
        self.inner.next_seq.fetch_add(1, Ordering::SeqCst)
    }

    pub fn set_consumer(&self, pane_id: &str, tab_id: &str, path: Option<String>) -> Result<(), AppError> {
        let seq = self.next_sequence();
        self.set_consumer_seq(pane_id, tab_id, path, seq)
    }

    pub fn set_consumer_seq(
        &self,
        pane_id: &str,
        tab_id: &str,
        path: Option<String>,
        seq: u64,
    ) -> Result<(), AppError> {
        let consumer_key = (pane_id.to_string(), tab_id.to_string());
        let mut to_stop: Vec<ActiveWatch> = Vec::new();
        let mut spawn_error: Option<AppError> = None;

        {
            let mut state = self.inner.state.lock();
            if !state.record_sequence(pane_id, tab_id, seq) {
                // A newer watch/unwatch for this tab has already been applied.
                return Ok(());
            }
            match path {
                Some(p) if !p.trim().is_empty() => {
                    let clean = clean_display_path(&p);
                    state.consumers.insert(consumer_key, clean);
                }
                _ => {
                    state.consumers.remove(&consumer_key);
                }
            }

            let mut desired: HashMap<String, (String, usize)> = HashMap::new();
            for clean in state.consumers.values() {
                let key = clean.to_lowercase();
                let entry = desired.entry(key).or_insert_with(|| (clean.clone(), 0));
                entry.1 += 1;
            }

            let existing_keys: Vec<String> = state.watches.keys().cloned().collect();
            for key in existing_keys {
                if let Some((_, count)) = desired.get(&key) {
                    if let Some(watch) = state.watches.get_mut(&key) {
                        watch.refs = *count;
                    }
                } else if let Some(watch) = state.watches.remove(&key) {
                    to_stop.push(watch);
                }
            }

            for (key, (clean_path, count)) in desired {
                if state.watches.contains_key(&key) || spawn_error.is_some() {
                    continue;
                }
                let control = Arc::new(WatchControl::new());
                let app = self.inner.app.clone();
                let thread_path = clean_path.clone();
                let thread_control = control.clone();

                let spawn_result = std::thread::Builder::new()
                    .name("plume-dir-watch".to_string())
                    .spawn(move || watch_thread_main(thread_path, thread_control, app));

                match spawn_result {
                    Ok(join) => {
                        state.watches.insert(
                            key,
                            ActiveWatch {
                                refs: count,
                                control,
                                join: Some(join),
                            },
                        );
                    }
                    Err(err) => {
                        spawn_error = Some(AppError::from_io(err, Some(&clean_path)));
                    }
                }
            }
        }

        for watch in to_stop {
            watch.finish();
        }
        match spawn_error {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub fn stop_all(&self) {
        let watches = {
            let mut state = self.inner.state.lock();
            state.consumers.clear();
            state.watches.drain().map(|(_, w)| w).collect::<Vec<_>>()
        };
        for watch in watches {
            watch.finish();
        }
    }
}

/// Owns the OVERLAPPED I/O resources and guarantees the OS has finished with them
/// before `buffer`/`overlapped` are freed and `io_event`/`dir` handles are closed.
/// Per MSDN `CancelIoEx` remarks: CancelIoEx only *requests* cancellation; the
/// caller must wait for I/O completion (GetOverlappedResult) before releasing
/// OVERLAPPED or the buffer.
struct PendingRead {
    dir: HANDLE,
    io_event: HANDLE,
    overlapped: OVERLAPPED,
    buffer: Vec<u8>,
    pending: bool,
}

impl PendingRead {
    fn new(dir: HANDLE, io_event: HANDLE, capacity: usize) -> Self {
        let mut overlapped = OVERLAPPED::default();
        overlapped.hEvent = io_event;
        Self {
            dir,
            io_event,
            overlapped,
            buffer: vec![0u8; capacity],
            pending: false,
        }
    }

    fn start(&mut self, notify_filter: u32) -> bool {
        unsafe {
            let _ = windows::Win32::System::Threading::ResetEvent(self.io_event);
        }
        self.overlapped.Internal = 0;
        self.overlapped.InternalHigh = 0;
        let started = unsafe {
            ReadDirectoryChangesW(
                self.dir,
                self.buffer.as_mut_ptr() as *mut std::ffi::c_void,
                self.buffer.len() as u32,
                false,
                FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_DIR_NAME
                    | FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_SIZE
                    | FILE_NOTIFY_CHANGE_ATTRIBUTES
                    | FILE_NOTIFY_CHANGE_CREATION,
                None,
                Some(&mut self.overlapped),
                None,
            )
        };
        let _ = notify_filter;
        if started.is_err() {
            self.pending = false;
            return false;
        }
        self.pending = true;
        true
    }

    /// Drain any pending overlapped I/O and close the event handle. `dir` is kept
    /// open by the caller until after this returns.
    fn drain_and_close_event(&mut self) {
        self.wait_for_completion();
        if !self.io_event.is_invalid() && !self.io_event.0.is_null() {
            unsafe {
                let _ = CloseHandle(self.io_event);
            }
            self.io_event = HANDLE::default();
        }
    }

    fn wait_for_completion(&mut self) {
        if !self.pending {
            return;
        }
        unsafe {
            // Request cancellation, then BLOCK until the kernel signals I/O completion.
            let _ = CancelIoEx(self.dir, Some(&self.overlapped));
            let mut transferred = 0u32;
            loop {
                match GetOverlappedResult(self.dir, &self.overlapped, &mut transferred, true) {
                    Ok(()) => break,
                    Err(e) => {
                        let code = windows::core::HRESULT(e.code().0).0 as u32;
                        let win32 = code & 0xFFFF;
                        if win32 == ERROR_IO_INCOMPLETE.0 {
                            continue;
                        }
                        // ERROR_OPERATION_ABORTED (995), ERROR_HANDLE_EOF, etc. all
                        // indicate the I/O has completed and the OS released our buffers.
                        break;
                    }
                }
            }
            let _ = windows::Win32::System::Threading::WaitForSingleObject(self.io_event, 1000);
        }
        self.pending = false;
    }
}

impl Drop for PendingRead {
    fn drop(&mut self) {
        self.drain_and_close_event();
    }
}

fn watch_thread_main(clean_path: String, control: Arc<WatchControl>, app: AppHandle) {
    let win_path = to_win32_path(std::path::Path::new(&clean_path));
    let wide = wide_null(&win_path.to_string_lossy());
    let dir_handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            FILE_LIST_DIRECTORY.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
            HANDLE::default(),
        )
    };
    let Ok(dir) = dir_handle else {
        return;
    };

    let cancel_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) };
    let Ok(cancel_event) = cancel_event else {
        unsafe {
            let _ = CloseHandle(dir);
        }
        return;
    };
    let io_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) };
    let Ok(io_event) = io_event else {
        unsafe {
            let _ = CloseHandle(cancel_event);
            let _ = CloseHandle(dir);
        }
        return;
    };

    {
        let mut slots = control.slots.lock();
        slots.dir = dir.0 as usize;
        slots.cancel_event = cancel_event.0 as usize;
        if control.cancelled.load(Ordering::SeqCst) {
            let _ = unsafe { SetEvent(cancel_event) };
        }
    }

    let notify_filter = (FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_LAST_WRITE
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_ATTRIBUTES
        | FILE_NOTIFY_CHANGE_CREATION)
        .0;

    {
        // Inner scope: PendingRead's Drop runs before `dir` is closed below, so
        // OVERLAPPED + buffer remain valid until pending I/O fully completes.
        let mut io = PendingRead::new(dir, io_event, 64 * 1024);
        let mut watch_id_counter = 0u64;

        while !control.cancelled.load(Ordering::SeqCst) {
            if !io.start(notify_filter) {
                break;
            }

            let wait_handles = [io_event, cancel_event];
            let waited = unsafe { WaitForMultipleObjects(&wait_handles, false, INFINITE) };
            // WAIT_OBJECT_0 + 1 corresponds to handles[1] (cancel_event).
            if waited.0 == 1 {
                // Explicitly drain before breaking so overlapped/buffer are no longer in use.
                io.wait_for_completion();
                break;
            }
            if waited.0 != WAIT_OBJECT_0.0 {
                // Wait failed or abandoned: do not touch overlapped/buffer while pending.
                io.wait_for_completion();
                break;
            }

            let mut bytes_returned = 0u32;
            let completed =
                unsafe { GetOverlappedResult(dir, &io.overlapped, &mut bytes_returned, false) };
            match completed {
                Ok(()) => {
                    io.pending = false;
                }
                Err(e) => {
                    let raw = e.code().0 as u32 & 0xFFFF;
                    if raw == ERROR_IO_INCOMPLETE.0 {
                        // Not actually finished yet; keep waiting or cancel+drain.
                        io.wait_for_completion();
                    } else {
                        io.pending = false;
                    }
                    if control.cancelled.load(Ordering::SeqCst)
                        || raw == ERROR_OPERATION_ABORTED.0
                    {
                        break;
                    }
                    continue;
                }
            }

            if bytes_returned == 0 {
                continue;
            }

            // 150ms debounce, interruptible by cancellation.
            let debounce_wait = unsafe { WaitForSingleObject(cancel_event, 150) };
            if debounce_wait.0 == WAIT_OBJECT_0.0 || control.cancelled.load(Ordering::SeqCst) {
                break;
            }
            watch_id_counter = watch_id_counter.wrapping_add(1);
            let payload = DirChangedPayload {
                path: clean_path.clone(),
                watch_id: watch_id_counter,
            };
            if app.emit("fs:dir-changed", payload).is_err() {
                break;
            }
        }

        io.drain_and_close_event();
    }

    {
        let mut slots = control.slots.lock();
        slots.dir = 0;
        slots.cancel_event = 0;
    }
    unsafe {
        let _ = CancelIoEx(dir, None);
        let _ = CloseHandle(cancel_event);
        let _ = CloseHandle(dir);
    }
}

fn pane_key_for_tab(tab_id: &str) -> &'static str {
    if tab_id.starts_with("right") {
        "right"
    } else {
        "left"
    }
}

#[tauri::command]
pub async fn watch_directory(
    state: tauri::State<'_, crate::AppState>,
    tab_id: String,
    path: String,
) -> Result<(), AppError> {
    // Allocate sequence synchronously in IPC arrival order BEFORE spawn_blocking,
    // so an older delayed watch can never resurrect a closed/switched-away tab watch.
    let seq = state.watches.next_sequence();
    let manager = state.watches.clone();
    let pane_id = pane_key_for_tab(&tab_id).to_string();
    tokio::task::spawn_blocking(move || {
        manager.set_consumer_seq(&pane_id, &tab_id, Some(path), seq)
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn unwatch_directory(
    state: tauri::State<'_, crate::AppState>,
    tab_id: String,
) -> Result<(), AppError> {
    let seq = state.watches.next_sequence();
    let manager = state.watches.clone();
    let pane_id = pane_key_for_tab(&tab_id).to_string();
    tokio::task::spawn_blocking(move || {
        manager.set_consumer_seq(&pane_id, &tab_id, None, seq)
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;
    use windows::Win32::System::Threading::WaitForSingleObject;

    #[test]
    fn stop_signals_cancel_event_and_wakes_waiter() {
        let control = Arc::new(WatchControl::new());
        let event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.unwrap();
        {
            let mut slots = control.slots.lock();
            slots.cancel_event = event.0 as usize;
        }
        let raw = event.0 as usize;
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            let h = HANDLE(raw as *mut std::ffi::c_void);
            let rc = unsafe { WaitForSingleObject(h, INFINITE) };
            let _ = tx.send(rc.0);
        });
        control.stop();
        let waited = rx.recv_timeout(Duration::from_secs(2)).expect("waiter woken");
        assert_eq!(waited, WAIT_OBJECT_0.0);
        handle.join().unwrap();
        {
            let mut slots = control.slots.lock();
            slots.cancel_event = 0;
        }
        unsafe {
            let _ = CloseHandle(event);
        }
    }

    #[test]
    fn stale_watch_after_unwatch_is_ignored_by_sequence_order() {
        let mut state = WatchState::default();
        assert!(state.record_sequence("left", "left-tab-1", 10));
        // Unwatch arrives second (seq 11) and leaves a tombstone.
        assert!(state.record_sequence("left", "left-tab-1", 11));
        assert!(!state.last_seq.get(&("left".to_string(), "left-tab-1".to_string())).map(|s| *s < 11).unwrap_or(false));
        // Late execution of old watch (seq 10) must be rejected.
        assert!(!state.record_sequence("left", "left-tab-1", 10));
        assert_eq!(state.last_seq[&("left".to_string(), "left-tab-1".to_string())], 11);
        // Newer navigation watch (seq 12) is accepted; late unwatch (seq 11) rejected.
        assert!(state.record_sequence("left", "left-tab-1", 12));
        assert!(!state.record_sequence("left", "left-tab-1", 11));
        assert_eq!(state.last_seq[&("left".to_string(), "left-tab-1".to_string())], 12);
    }

    #[test]
    fn pending_read_cancel_drains_overlapped_before_buffer_release() {
        let temp = tempfile::tempdir().unwrap();
        let dir_str = temp.path().to_string_lossy().to_string();
        let wide = crate::fs_engine::path_utils::wide_null(
            &crate::fs_engine::path_utils::to_win32_long_path(&dir_str),
        );
        let dir = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                FILE_LIST_DIRECTORY.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                HANDLE::default(),
            )
        }
        .unwrap();
        let io_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.unwrap();
        {
            let mut io = PendingRead::new(dir, io_event, 64 * 1024);
            assert!(io.start(0x1 | 0x2 | 0x4));
            assert!(io.pending);
            // Issue cancellation without waiting (simulates stop()), then Drop must drain it.
            unsafe {
                let _ = CancelIoEx(dir, Some(&io.overlapped));
            }
        } // Drop blocks until overlapped I/O is fully finished, then closes io_event.
        unsafe {
            let _ = CloseHandle(dir);
        }
    }
}
