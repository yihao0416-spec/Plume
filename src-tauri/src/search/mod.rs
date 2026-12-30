pub mod everything;
pub mod filter;

use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::models::SearchResponse;

struct ActiveSearch {
    token: CancellationToken,
}

#[derive(Default)]
pub struct SearchRegistry {
    current: Mutex<Option<ActiveSearch>>,
    next_ticket: AtomicU64,
}

impl SearchRegistry {
    pub fn begin(&self) -> CancellationToken {
        let _ticket = self.next_ticket.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        let mut guard = self.current.lock();
        if let Some(prev) = guard.take() {
            prev.token.cancel();
        }
        *guard = Some(ActiveSearch {
            token: token.clone(),
        });
        token
    }

    pub fn cancel(&self) {
        let mut guard = self.current.lock();
        if let Some(prev) = guard.take() {
            prev.token.cancel();
        }
    }

    pub fn cancel_all(&self) {
        self.cancel();
    }
}

#[tauri::command]
pub async fn search_files(
    state: State<'_, crate::AppState>,
    query: String,
    scope_path: String,
    request_id: u64,
    max_results: Option<usize>,
) -> AppResult<SearchResponse> {
    let token = state.search.begin();
    tokio::task::spawn_blocking(move || {
        filter::search_files_sync(&query, &scope_path, request_id, max_results, &token)
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn cancel_search(state: State<'_, crate::AppState>) -> AppResult<()> {
    state.search.cancel();
    Ok(())
}
