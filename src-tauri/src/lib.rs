mod config;
mod error;
mod fs_engine;
mod media;
mod models;
mod ops;
mod search;
mod shell_bridge;
mod tools;
mod watcher;

use std::sync::Arc;

use tauri::{Manager, RunEvent, WindowEvent};

use config::store::ConfigStore;
use fs_engine::enumerator::EnumRegistry;
use media::cache::ByteSizeLruCache;
use media::icon::{ICON_CACHE_MAX_BYTES, ICON_CACHE_MAX_ENTRIES};
use media::protocol::{handle_icon_protocol, handle_media_protocol, handle_thumb_protocol};
use media::thumbnail::{ThumbnailWorkerPool, THUMB_CACHE_MAX_BYTES, THUMB_CACHE_MAX_ENTRIES};
use ops::queue::TransferQueue;
use search::SearchRegistry;
use tools::folder_size::FolderSizeRegistry;
use watcher::dir_watch::WatchManager;

pub struct AppState {
    pub enums: EnumRegistry,
    pub watches: WatchManager,
    pub config: ConfigStore,
    pub transfers: Arc<TransferQueue>,
    pub search: SearchRegistry,
    pub folder_sizes: FolderSizeRegistry,
}

impl AppState {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self {
            enums: EnumRegistry::default(),
            watches: WatchManager::new(app),
            config: ConfigStore::at_default_location(),
            transfers: Arc::new(TransferQueue::new()),
            search: SearchRegistry::default(),
            folder_sizes: FolderSizeRegistry::default(),
        }
    }

    pub fn shutdown_background(&self) {
        self.enums.cancel_all();
        self.watches.stop_all();
        self.transfers.cancel_all();
        self.search.cancel_all();
        self.folder_sizes.cancel_all();
    }
}

pub fn run() {
    // Strictly separate caches so icons and thumbnails cannot evict each other.
    let icon_cache: Arc<ByteSizeLruCache<String>> = Arc::new(ByteSizeLruCache::new(
        ICON_CACHE_MAX_ENTRIES,
        ICON_CACHE_MAX_BYTES,
    ));
    let thumb_cache: Arc<ByteSizeLruCache<String>> = Arc::new(ByteSizeLruCache::new(
        THUMB_CACHE_MAX_ENTRIES,
        THUMB_CACHE_MAX_BYTES,
    ));
    let thumb_pool = Arc::new(ThumbnailWorkerPool::new(thumb_cache));
    let thumb_for_state = Arc::clone(&thumb_pool);

    let icon_for_protocol = Arc::clone(&icon_cache);
    let thumb_for_protocol = Arc::clone(&thumb_pool);

    let builder = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("icon", move |_ctx, req, res| {
            handle_icon_protocol(Arc::clone(&icon_for_protocol), req, res);
        })
        .register_asynchronous_uri_scheme_protocol("thumb", move |_ctx, req, res| {
            handle_thumb_protocol(Arc::clone(&thumb_for_protocol), req, res);
        })
        .register_asynchronous_uri_scheme_protocol("media", move |_ctx, req, res| {
            handle_media_protocol(req, res);
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            app.manage(AppState::new(handle));
            app.manage(thumb_for_state);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                if let Some(state) = window.try_state::<AppState>() {
                    state.shutdown_background();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            fs_engine::enumerator::list_directory,
            fs_engine::enumerator::cancel_directory_load,
            fs_engine::enumerator::sort_entries,
            media::thumbnail::invalidate_thumbnails,
            fs_engine::drives::list_drives,
            fs_engine::drives::get_quick_access,
            watcher::dir_watch::watch_directory,
            watcher::dir_watch::unwatch_directory,
            ops::actions::create_folder,
            ops::actions::create_file,
            ops::actions::rename_entry,
            ops::actions::trash_entries,
            ops::actions::delete_entries_permanent,
            ops::actions::read_text_preview,
            ops::clipboard::clipboard_set_files,
            ops::clipboard::clipboard_get_files,
            ops::queue::enqueue_transfer,
            ops::queue::transfer_action,
            ops::queue::transfer_resolve_conflict,
            ops::queue::list_transfers,
            ops::queue::clear_finished_transfers,
            search::search_files,
            search::cancel_search,
            shell_bridge::windows_shell::open_item,
            shell_bridge::windows_shell::show_properties,
            shell_bridge::windows_shell::reveal_in_explorer,
            shell_bridge::windows_shell::open_in_terminal,
            shell_bridge::windows_shell::open_in_vscode,
            shell_bridge::windows_shell::start_external_drag,
            shell_bridge::windows_shell::detect_archivers,
            shell_bridge::windows_shell::compress_with_archiver,
            shell_bridge::windows_shell::extract_with_archiver,
            tools::batch_rename::preview_batch_rename,
            tools::batch_rename::execute_batch_rename,
            tools::folder_size::analyze_folder_size,
            tools::folder_size::cancel_folder_size,
            tools::hash::compute_file_hash,
            config::store::load_config,
            config::store::save_config,
        ]);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(err) => {
            eprintln!("Plume startup failed: {err}");
            return;
        }
    };

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.shutdown_background();
            }
        }
    });
}
