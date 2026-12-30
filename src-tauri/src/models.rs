use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub extension: String,
    pub size: u64,
    pub modified_ms: i64,
    pub is_dir: bool,
    pub is_hidden: bool,
    pub is_system: bool,
    pub is_symlink: bool,
    pub is_readonly: bool,
}

/// `parentPath` carries the resolved full path of the listed directory because
/// `usePaneStore` assigns `listing.parentPath` to `tab.path` on success.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub request_id: u64,
    pub parent_path: String,
    pub entries: Vec<FileEntry>,
    pub total_count: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveInfo {
    pub path: String,
    pub letter: String,
    pub label: String,
    pub drive_type: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub offline: bool,
    pub unc_target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAccessItem {
    pub id: String,
    pub name: String,
    pub path: String,
    pub icon: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardState {
    pub paths: Vec<String>,
    pub effect: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    pub task_id: String,
    pub source_path: String,
    pub target_path: String,
    pub file_name: String,
    pub source_size: u64,
    pub target_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferTaskProgress {
    pub task_id: String,
    pub kind: String,
    pub status: String,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub total_files: usize,
    pub completed_files: usize,
    pub speed_bytes_per_sec: u64,
    pub current_file: String,
    pub dest_dir: String,
    pub error: Option<String>,
    pub conflict: Option<ConflictInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    pub name: String,
    pub parent_path: String,
    pub full_path: String,
    pub size: u64,
    pub modified_ms: i64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub request_id: u64,
    pub engine: String,
    pub results: Vec<SearchResultItem>,
    pub elapsed_ms: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreview {
    pub content: String,
    pub truncated: bool,
    pub total_bytes: u64,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BatchRenameRule {
    pub find: String,
    pub replace: String,
    pub use_regex: bool,
    pub case_sensitive: bool,
    pub case_transform: String,
    pub template: String,
    pub start_number: i64,
    pub step: i64,
    pub pad_width: usize,
    pub include_extension: bool,
}

impl Default for BatchRenameRule {
    fn default() -> Self {
        Self {
            find: String::new(),
            replace: String::new(),
            use_regex: false,
            case_sensitive: false,
            case_transform: "none".to_string(),
            template: String::new(),
            start_number: 1,
            step: 1,
            pad_width: 1,
            include_extension: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRenamePreviewItem {
    pub original_path: String,
    pub original_name: String,
    pub new_name: String,
    pub conflict: Option<String>,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRenameResult {
    pub succeeded: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSizeItem {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
    pub is_dir: bool,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSizeResult {
    pub request_id: u64,
    pub root_path: String,
    pub total_bytes: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub elapsed_ms: u64,
    pub items: Vec<FolderSizeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSizeProgressEvent {
    pub request_id: u64,
    pub scanned_bytes: u64,
    pub scanned_files: u64,
    pub current_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiverInfo {
    pub name: String,
    pub kind: String,
    pub exe_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ColumnWidths {
    pub name: f64,
    pub modified: f64,
    #[serde(rename = "type")]
    pub file_type: f64,
    pub size: f64,
}

impl Default for ColumnWidths {
    fn default() -> Self {
        Self {
            name: 340.0,
            modified: 150.0,
            file_type: 110.0,
            size: 96.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedFolder {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTab {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    pub theme: String,
    pub show_hidden: bool,
    pub show_extensions: bool,
    pub dual_pane: bool,
    pub preview_open: bool,
    pub view_mode: String,
    pub thumbnail_size: u32,
    pub column_widths: ColumnWidths,
    pub sort_field: String,
    pub sort_dir: String,
    pub pinned_folders: Vec<PinnedFolder>,
    pub left_tabs: Vec<SavedTab>,
    pub left_active_tab: usize,
    pub right_tabs: Vec<SavedTab>,
    pub right_active_tab: usize,
    #[serde(default = "default_config_version")]
    pub config_version: u32,
    pub sidebar_width: f64,
    pub preview_width: f64,
    pub dual_pane_ratio: f64,
    pub list_density: String,
}

fn default_config_version() -> u32 {
    2
}

impl Default for AppConfig {
    fn default() -> Self {
        let default_path = dirs::home_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "C:\\".to_string());
        Self {
            theme: "light".to_string(),
            show_hidden: true,
            show_extensions: true,
            dual_pane: false,
            preview_open: false,
            view_mode: "list".to_string(),
            thumbnail_size: 136,
            column_widths: ColumnWidths::default(),
            sort_field: "name".to_string(),
            sort_dir: "asc".to_string(),
            pinned_folders: Vec::new(),
            left_tabs: vec![SavedTab {
                path: default_path.clone(),
            }],
            left_active_tab: 0,
            right_tabs: vec![SavedTab { path: default_path }],
            right_active_tab: 0,
            config_version: 2,
            sidebar_width: 228.0,
            preview_width: 340.0,
            dual_pane_ratio: 0.5,
            list_density: "comfortable".to_string(),
        }
    }
}
