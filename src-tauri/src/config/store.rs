use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use tauri::State;
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{clean_display_path, to_win32_path, wide_null};
use crate::models::{AppConfig, ColumnWidths, PinnedFolder, SavedTab};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn default_home() -> String {
    dirs::home_dir()
        .map(|p| clean_display_path(&p.to_string_lossy()))
        .unwrap_or_else(|| r"C:\".to_string())
}

pub fn default_config_path() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(dirs::config_dir)
        .unwrap_or_else(|| PathBuf::from(default_home()));
    base.join("Plume").join("config.json")
}

struct ConfigStoreInner {
    path: PathBuf,
    state: Mutex<AppConfig>,
    save_lock: Mutex<()>,
}

#[derive(Clone)]
pub struct ConfigStore {
    inner: Arc<ConfigStoreInner>,
}

fn clean_width(value: f64, fallback: f64) -> f64 {
    if value.is_finite() && (64.0..=900.0).contains(&value) {
        value
    } else {
        fallback
    }
}

fn clamp_dimension(value: f64, min: f64, max: f64, fallback: f64) -> f64 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        fallback
    }
}

fn normalize_tabs(tabs: &mut Vec<SavedTab>, active_idx: &mut usize) {
    let home = default_home();
    let mut cleaned = Vec::new();
    for t in tabs.drain(..) {
        let c = clean_display_path(&t.path);
        if !c.is_empty() {
            cleaned.push(SavedTab { path: c });
        }
        if cleaned.len() >= 64 {
            break;
        }
    }
    if cleaned.is_empty() {
        cleaned.push(SavedTab { path: home });
    }
    *active_idx = (*active_idx).min(cleaned.len() - 1);
    *tabs = cleaned;
}

pub fn normalize_config(mut cfg: AppConfig) -> AppConfig {
    let def = AppConfig::default();
    cfg.theme = if cfg.theme == "dark" { "dark" } else { "light" }.to_string();
    cfg.view_mode = if cfg.view_mode == "grid" { "grid" } else { "list" }.to_string();
    if !matches!(
        cfg.sort_field.as_str(),
        "name" | "size" | "modified" | "extension"
    ) {
        cfg.sort_field = "name".to_string();
    }
    cfg.sort_dir = if cfg.sort_dir == "desc" { "desc" } else { "asc" }.to_string();
    cfg.thumbnail_size = cfg.thumbnail_size.clamp(72, 280);
    cfg.sidebar_width = clamp_dimension(cfg.sidebar_width, 180.0, 360.0, def.sidebar_width);
    cfg.preview_width = clamp_dimension(cfg.preview_width, 260.0, 560.0, def.preview_width);
    cfg.dual_pane_ratio = clamp_dimension(cfg.dual_pane_ratio, 0.25, 0.75, def.dual_pane_ratio);
    if !matches!(cfg.list_density.as_str(), "compact" | "comfortable" | "spacious") {
        cfg.list_density = "comfortable".to_string();
    }
    cfg.config_version = 2;
    cfg.column_widths = ColumnWidths {
        name: clean_width(cfg.column_widths.name, def.column_widths.name),
        modified: clean_width(cfg.column_widths.modified, def.column_widths.modified),
        file_type: clean_width(cfg.column_widths.file_type, def.column_widths.file_type),
        size: clean_width(cfg.column_widths.size, def.column_widths.size),
    };

    let mut seen = HashSet::new();
    let mut pins: Vec<PinnedFolder> = Vec::new();
    for p in cfg.pinned_folders {
        let path = clean_display_path(&p.path);
        let name = p.name.trim().to_string();
        if !path.is_empty() && seen.insert(path.to_lowercase()) {
            pins.push(PinnedFolder {
                name: if name.is_empty() { path.clone() } else { name },
                path,
            });
        }
        if pins.len() >= 512 {
            break;
        }
    }
    cfg.pinned_folders = pins;

    normalize_tabs(&mut cfg.left_tabs, &mut cfg.left_active_tab);
    normalize_tabs(&mut cfg.right_tabs, &mut cfg.right_active_tab);
    cfg
}

impl ConfigStore {
    pub fn new(path: PathBuf) -> Self {
        let (loaded, needs_persist) = match load_config_from_disk(&path) {
            Ok((cfg, migrated)) => (cfg, migrated || !path.exists()),
            Err(_) => (AppConfig::default(), true),
        };
        let normalized = normalize_config(loaded);
        let store = Self {
            inner: Arc::new(ConfigStoreInner {
                path,
                state: Mutex::new(normalized.clone()),
                save_lock: Mutex::new(()),
            }),
        };
        if needs_persist {
            // Persist migrated defaults (configVersion = 2) immediately so subsequent
            // launches never re-run the one-time v1 -> v2 migration over user changes.
            let _ = store.save(normalized);
        }
        store
    }

    pub fn at_default_location() -> Self {
        Self::new(default_config_path())
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    pub fn get(&self) -> AppConfig {
        self.inner.state.lock().clone()
    }

    /// Serializes disk write + in-memory update so concurrent saves cannot
    /// leave stale disk contents behind newer in-memory state.
    pub fn save(&self, cfg: AppConfig) -> AppResult<AppConfig> {
        let _write_guard = self.inner.save_lock.lock();
        let normalized = normalize_config(cfg);
        let data = serde_json::to_vec_pretty(&normalized)
            .map_err(|e| AppError::external(format!("配置序列化失败：{e}")))?;
        atomic_write(self.path(), &data)?;
        *self.inner.state.lock() = normalized.clone();
        Ok(normalized)
    }
}

fn load_config_from_disk(path: &Path) -> AppResult<(AppConfig, bool)> {
    match fs::read(to_win32_path(path)) {
        Ok(bytes) => {
            let raw: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|e| AppError::external(format!("配置文件格式损坏：{e}")))?;
            let version = raw
                .get("configVersion")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let mut cfg: AppConfig = serde_json::from_value(raw)
                .map_err(|e| AppError::external(format!("配置文件字段解析失败：{e}")))?;
            let migrated = version < 2;
            if migrated {
                // One-time v1 -> v2 migration: switch to new light theme + show hidden defaults.
                cfg.theme = "light".to_string();
                cfg.show_hidden = true;
            }
            cfg.config_version = 2;
            Ok((cfg, migrated))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok((AppConfig::default(), true))
        }
        Err(e) => Err(AppError::from_io(e, Some(&path.to_string_lossy()))),
    }
}

pub fn atomic_write(target: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::invalid_name("配置文件路径无父目录"))?;
    fs::create_dir_all(to_win32_path(parent))
        .map_err(|e| AppError::from_io(e, Some(&parent.to_string_lossy())))?;
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "config.json".to_string());
    let temp_path = parent.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        nanos ^ (seq as u128)
    ));

    let write_result = (|| -> AppResult<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(to_win32_path(&temp_path))
            .map_err(|e| AppError::from_io(e, Some(&temp_path.to_string_lossy())))?;
        file.write_all(bytes)
            .map_err(|e| AppError::from_io(e, Some(&temp_path.to_string_lossy())))?;
        file.sync_all()
            .map_err(|e| AppError::from_io(e, Some(&temp_path.to_string_lossy())))?;
        drop(file);

        let from_wide = wide_null(&to_win32_path(&temp_path).to_string_lossy());
        let to_wide = wide_null(&to_win32_path(target).to_string_lossy());
        unsafe {
            MoveFileExW(
                PCWSTR(from_wide.as_ptr()),
                PCWSTR(to_wide.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|e| AppError::from_windows(e, Some(&target.to_string_lossy())))
        }
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(to_win32_path(&temp_path));
    }
    write_result
}

#[tauri::command]
pub async fn load_config(state: State<'_, crate::AppState>) -> AppResult<AppConfig> {
    Ok(state.config.get())
}

#[tauri::command]
pub async fn save_config(
    state: State<'_, crate::AppState>,
    config: AppConfig,
) -> AppResult<()> {
    let store = state.config.clone();
    tokio::task::spawn_blocking(move || store.save(config).map(|_| ()))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_roundtrip_and_concurrent_writes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("nested").join("config.json");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut handles = Vec::new();
        for i in 0..4 {
            let s = store.clone();
            handles.push(std::thread::spawn(move || {
                let mut cfg = s.get();
                cfg.pinned_folders = vec![PinnedFolder {
                    name: format!("pin-{i}"),
                    path: format!(r"C:\fav\{i}"),
                }];
                cfg.theme = if i % 2 == 0 { "light".into() } else { "dark".into() };
                s.save(cfg).unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let disk = fs::read(&path).unwrap();
        let parsed: AppConfig = serde_json::from_slice(&disk).unwrap();
        let in_memory = store.get();
        assert_eq!(parsed.pinned_folders.len(), 1);
        assert_eq!(parsed.theme, in_memory.theme);
        assert_eq!(
            parsed.pinned_folders[0].path,
            in_memory.pinned_folders[0].path
        );

        let remaining_tmp = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(remaining_tmp, 0);

        let store2 = ConfigStore::new(path);
        assert_eq!(store2.get().pinned_folders, store.get().pinned_folders);
    }

    #[test]
    fn corrupted_config_falls_back_and_normalizes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.json");
        fs::write(&path, b"{ not json").unwrap();
        let store = ConfigStore::new(path);
        let mut cfg = store.get();
        assert!(!cfg.left_tabs.is_empty());
        cfg.theme = "neon-invalid".into();
        cfg.view_mode = "details".into();
        cfg.sort_field = "bogus".into();
        cfg.thumbnail_size = 999;
        cfg.column_widths.name = -5.0;
        cfg.left_tabs.clear();
        cfg.left_active_tab = 99;
        let saved = store.save(cfg).unwrap();
        assert_eq!(saved.theme, "light");
        assert_eq!(saved.view_mode, "list");
        assert_eq!(saved.sort_field, "name");
        assert_eq!(saved.thumbnail_size, 280);
        assert_eq!(
            saved.column_widths.name,
            AppConfig::default().column_widths.name
        );
        assert_eq!(saved.left_tabs.len(), 1);
        assert_eq!(saved.left_active_tab, 0);
    }

    #[test]
    fn v1_config_migrates_once_and_persists_user_changes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.json");
        // Legacy v1 config (no configVersion), explicitly dark + hidden=false, with tabs & pins.
        let legacy = serde_json::json!({
            "theme": "dark",
            "showHidden": false,
            "thumbnailSize": 150,
            "leftTabs": [{ "path": "E:\\workspace\\materials" }],
            "leftActiveTab": 0,
            "rightTabs": [{ "path": "C:\\Users" }],
            "rightActiveTab": 0
        });
        fs::write(&path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();

        let store = ConfigStore::new(path.clone());
        let cfg = store.get();
        assert_eq!(cfg.config_version, 2);
        assert_eq!(cfg.theme, "light", "v1 -> v2 must migrate theme to light");
        assert!(cfg.show_hidden, "v1 -> v2 must migrate show_hidden to true");
        assert_eq!(cfg.thumbnail_size, 150, "valid user thumbnail size must be preserved");
        assert_eq!(cfg.left_tabs[0].path, r"E:\workspace\materials", "tabs must survive migration");

        // Disk must already contain configVersion: 2.
        let disk_val: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(disk_val.get("configVersion").and_then(|v| v.as_u64()), Some(2));

        // User manually switches back to dark + hide hidden and saves.
        let mut user_cfg = cfg;
        user_cfg.theme = "dark".into();
        user_cfg.show_hidden = false;
        store.save(user_cfg).unwrap();

        // Reopening must NOT re-apply migration.
        let reopened = ConfigStore::new(path.clone());
        assert_eq!(reopened.get().theme, "dark");
        assert!(!reopened.get().show_hidden);
        assert_eq!(reopened.get().config_version, 2);
    }

    #[test]
    fn fresh_default_config_is_light_and_shows_hidden() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.json");
        let store = ConfigStore::new(path);
        let cfg = store.get();
        assert_eq!(cfg.theme, "light");
        assert!(cfg.show_hidden);
        assert_eq!(cfg.thumbnail_size, 136);
        assert_eq!(cfg.sidebar_width, 228.0);
        assert_eq!(cfg.preview_width, 340.0);
        assert_eq!(cfg.dual_pane_ratio, 0.5);
        assert_eq!(cfg.list_density, "comfortable");
        assert_eq!(cfg.config_version, 2);
    }

    #[test]
    fn config_normalizes_new_fields_and_bounds() {
        let mut cfg = AppConfig::default();
        cfg.theme = "neon".into();
        cfg.thumbnail_size = 999;
        cfg.sidebar_width = 9999.0;
        cfg.preview_width = 10.0;
        cfg.dual_pane_ratio = 0.05;
        cfg.list_density = "ultra".into();
        cfg.config_version = 1;
        let n = normalize_config(cfg);
        assert_eq!(n.theme, "light");
        assert_eq!(n.thumbnail_size, 280);
        assert_eq!(n.sidebar_width, 360.0);
        assert_eq!(n.preview_width, 260.0);
        assert_eq!(n.dual_pane_ratio, 0.25);
        assert_eq!(n.list_density, "comfortable");
        assert_eq!(n.config_version, 2);
        assert_eq!(normalize_config(AppConfig { thumbnail_size: 10, ..AppConfig::default() }).thumbnail_size, 72);
    }
}
