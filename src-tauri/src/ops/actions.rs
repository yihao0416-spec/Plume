use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::windows::fs::MetadataExt;
use std::path::Path;

use windows::core::PCWSTR;
use windows::Win32::Foundation::GetLastError;
use windows::Win32::Storage::FileSystem::{
    GetFileAttributesW, MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_READONLY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAGS_AND_ATTRIBUTES, INVALID_FILE_ATTRIBUTES,
    MOVE_FILE_FLAGS,
};

use crate::error::{AppError, AppResult};
use crate::fs_engine::enumerator::stat_file_entry;
use crate::fs_engine::path_utils::{
    join_win_path, normalize_display_path, split_parent_and_name, to_wide_null, to_win32_long_path,
    validate_windows_filename,
};
use crate::models::{FileEntry, TextPreview};

const DEFAULT_PREVIEW_MAX_BYTES: usize = 256 * 1024;
const HARD_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES: usize = 8192;

pub fn create_folder_sync(parent_path: &str, name: &str) -> AppResult<FileEntry> {
    validate_windows_filename(name)?;
    let target = join_win_path(parent_path, name);
    let long_target = to_win32_long_path(&target);
    fs::create_dir(&long_target)?;
    stat_file_entry(&target)
}

pub fn create_file_sync(parent_path: &str, name: &str) -> AppResult<FileEntry> {
    validate_windows_filename(name)?;
    let target = join_win_path(parent_path, name);
    let long_target = to_win32_long_path(&target);
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&long_target)?;
    stat_file_entry(&target)
}

pub fn rename_entry_sync(old_path: &str, new_name: &str) -> AppResult<FileEntry> {
    validate_windows_filename(new_name)?;
    let clean_old = normalize_display_path(old_path);
    let (parent, old_name) = split_parent_and_name(&clean_old);
    if parent.is_empty() {
        return Err(AppError::invalid_argument("无法重命名根目录"));
    }
    if old_name == new_name {
        return stat_file_entry(&clean_old);
    }

    let new_path = join_win_path(&parent, new_name);
    let old_long = to_win32_long_path(&clean_old);
    let new_long = to_win32_long_path(&new_path);

    let case_only = old_name.eq_ignore_ascii_case(new_name);
    if !case_only && Path::new(&new_long).exists() {
        return Err(AppError::new(
            crate::error::ErrorKind::AlreadyExists,
            format!("目标名称 '{new_name}' 已存在"),
        )
        .with_path(&new_path));
    }

    let old_wide = to_wide_null(&old_long);
    let new_wide = to_wide_null(&new_long);

    // MoveFileExW without MOVEFILE_REPLACE_EXISTING handles NTFS case-only renames directly.
    let res = unsafe { MoveFileExW(PCWSTR(old_wide.as_ptr()), PCWSTR(new_wide.as_ptr()), MOVE_FILE_FLAGS(0)) };
    if res.is_err() {
        let code = unsafe { GetLastError().0 };
        return Err(AppError::from_win32_code(code, &clean_old));
    }

    stat_file_entry(&new_path)
}

pub fn trash_entries_sync(paths: &[String]) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let clean: Vec<String> = paths.iter().map(|p| normalize_display_path(p)).collect();
    trash::delete_all(&clean).map_err(|e| AppError::io(format!("移入回收站失败: {e}")))
}

fn clear_readonly_attr(long_path: &str) {
    let wide = to_wide_null(long_path);
    unsafe {
        let attrs = GetFileAttributesW(PCWSTR(wide.as_ptr()));
        if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY.0) != 0 {
            let new_attrs = attrs & !FILE_ATTRIBUTE_READONLY.0;
            let _ = SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(new_attrs));
        }
    }
}

fn remove_recursive_clearing_readonly(path: &Path) -> std::io::Result<()> {
    let path_str = path.to_string_lossy();
    let long = to_win32_long_path(&path_str);
    let long_path = Path::new(&long);

    let meta = fs::symlink_metadata(long_path)?;
    let is_reparse = (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0;
    if is_reparse {
        // Never traverse symlinks or junctions: removing the link must not delete target data.
        clear_readonly_attr(&long);
        if fs::remove_file(long_path).is_err() {
            fs::remove_dir(long_path)?;
        }
        return Ok(());
    }

    if meta.is_dir() {
        for entry in fs::read_dir(long_path)? {
            let entry = entry?;
            remove_recursive_clearing_readonly(&entry.path())?;
        }
        clear_readonly_attr(&long);
        fs::remove_dir(long_path)?;
    } else {
        clear_readonly_attr(&long);
        fs::remove_file(long_path)?;
    }
    Ok(())
}

pub fn delete_entries_permanent_sync(paths: &[String]) -> AppResult<()> {
    for raw in paths {
        let clean = normalize_display_path(raw);
        let (parent, _) = split_parent_and_name(&clean);
        if clean.is_empty() || parent.is_empty() {
            return Err(AppError::invalid_argument(format!(
                "拒绝删除空路径或磁盘/共享根目录: {raw}"
            )));
        }
        let long = to_win32_long_path(&clean);
        remove_recursive_clearing_readonly(Path::new(&long))?;
    }
    Ok(())
}

pub fn read_text_preview_sync(path: &str, max_bytes: Option<usize>) -> AppResult<TextPreview> {
    let clean = normalize_display_path(path);
    let long = to_win32_long_path(&clean);
    let cap = max_bytes
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES)
        .clamp(1024, HARD_PREVIEW_MAX_BYTES);

    let mut file = File::open(&long)?;
    let total_bytes = file.metadata()?.len();
    if file.metadata()?.is_dir() {
        return Err(AppError::invalid_argument("文件夹不支持文本预览"));
    }

    let to_read = (total_bytes as usize).min(cap);
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);

    let (content, is_binary) = if buf.starts_with(&[0xFF, 0xFE]) {
        let u16s: Vec<u16> = buf[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        (String::from_utf16_lossy(&u16s), false)
    } else if buf.starts_with(&[0xFE, 0xFF]) {
        let u16s: Vec<u16> = buf[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        (String::from_utf16_lossy(&u16s), false)
    } else {
        let check_len = read_total.min(BINARY_CHECK_BYTES);
        if buf[..check_len].contains(&0u8) {
            (String::new(), true)
        } else {
            let slice = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&buf);
            (String::from_utf8_lossy(slice).into_owned(), false)
        }
    };

    Ok(TextPreview {
        content,
        truncated: total_bytes > read_total as u64,
        total_bytes,
        is_binary,
    })
}

pub fn path_is_directory(path: &str) -> bool {
    let long = to_win32_long_path(path);
    fs::metadata(long).map(|m| m.is_dir()).unwrap_or(false)
}

#[tauri::command]
pub async fn create_folder(parent_path: String, name: String) -> AppResult<FileEntry> {
    tokio::task::spawn_blocking(move || create_folder_sync(&parent_path, &name))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn create_file(parent_path: String, name: String) -> AppResult<FileEntry> {
    tokio::task::spawn_blocking(move || create_file_sync(&parent_path, &name))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn rename_entry(old_path: String, new_name: String) -> AppResult<FileEntry> {
    tokio::task::spawn_blocking(move || rename_entry_sync(&old_path, &new_name))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn trash_entries(paths: Vec<String>) -> AppResult<()> {
    tokio::task::spawn_blocking(move || trash_entries_sync(&paths))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn delete_entries_permanent(paths: Vec<String>) -> AppResult<()> {
    tokio::task::spawn_blocking(move || delete_entries_permanent_sync(&paths))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn read_text_preview(
    path: String,
    max_bytes: Option<usize>,
) -> AppResult<TextPreview> {
    tokio::task::spawn_blocking(move || read_text_preview_sync(&path, max_bytes))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_rename_duplicate_and_preview_encodings() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().to_string_lossy().to_string();
        let folder = create_folder_sync(&parent, "资料").unwrap();
        assert!(folder.is_dir);
        assert_eq!(folder.name, "资料");

        assert!(create_folder_sync(&parent, "资料").is_err());
        assert!(create_file_sync(&parent, "CON.txt").is_err());
        assert!(create_file_sync(&parent, "bad:name").is_err());

        let file = create_file_sync(&parent, "note.txt").unwrap();
        assert!(!file.is_dir);
        let note_path = Path::new(&parent).join("note.txt").to_string_lossy().to_string();
        let renamed = rename_entry_sync(&note_path, "note2.txt").unwrap();
        assert_eq!(renamed.name, "note2.txt");
        let note2_path = Path::new(&parent).join("note2.txt").to_string_lossy().to_string();
        assert!(rename_entry_sync(&note2_path, "资料").is_err());

        let utf16_path = temp.path().join("utf16.txt");
        let text = "你好 Plume";
        let mut bytes = vec![0xFF, 0xFE];
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        fs::write(&utf16_path, bytes).unwrap();
        let preview = read_text_preview_sync(&utf16_path.to_string_lossy(), None).unwrap();
        assert!(!preview.is_binary);
        assert_eq!(preview.content, text);

        let bin_path = temp.path().join("bin.dat");
        fs::write(&bin_path, [0u8, 1, 2, 3, 0, 255]).unwrap();
        let bin_preview = read_text_preview_sync(&bin_path.to_string_lossy(), None).unwrap();
        assert!(bin_preview.is_binary);

        assert!(delete_entries_permanent_sync(&["C:\\".to_string()]).is_err());
        delete_entries_permanent_sync(&[utf16_path.to_string_lossy().to_string()]).unwrap();
        assert!(!utf16_path.exists());
    }

    #[test]
    fn percent_literal_filenames_never_expand_in_file_operations() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_string_lossy().to_string();
        let var_name = format!("PLUME_LIT_TEST_{}", std::process::id());
        let decoy_stem = format!("decoy_expanded_{}", std::process::id());
        std::env::set_var(&var_name, &decoy_stem);

        let literal_name = format!("%{var_name}%.txt");
        let decoy_name = format!("{decoy_stem}.txt");
        let literal_path = Path::new(&dir).join(&literal_name);
        let decoy_path = Path::new(&dir).join(&decoy_name);
        fs::write(&literal_path, b"literal-content").unwrap();
        fs::write(&decoy_path, b"decoy-content").unwrap();

        // Preview must read the literal file, not the %VAR%-expanded path.
        let preview = read_text_preview_sync(&literal_path.to_string_lossy(), None).unwrap();
        assert_eq!(preview.content, "literal-content");

        // Rename must operate on the literal path only.
        let renamed = rename_entry_sync(&literal_path.to_string_lossy(), "renamed_literal.txt").unwrap();
        assert_eq!(renamed.name, "renamed_literal.txt");
        let renamed_path = Path::new(&dir).join("renamed_literal.txt");
        assert!(renamed_path.exists());
        assert_eq!(fs::read(&renamed_path).unwrap(), b"literal-content");
        assert!(!literal_path.exists());
        assert!(decoy_path.exists(), "decoy expanded file must not be renamed");
        assert_eq!(fs::read(&decoy_path).unwrap(), b"decoy-content");

        // Permanent delete must only delete the literal path.
        let literal_del = Path::new(&dir).join(format!("%{var_name}%.log"));
        let decoy_del = Path::new(&dir).join(format!("{decoy_stem}.log"));
        fs::write(&literal_del, b"del-literal").unwrap();
        fs::write(&decoy_del, b"del-decoy").unwrap();
        delete_entries_permanent_sync(&[literal_del.to_string_lossy().to_string()]).unwrap();
        assert!(!literal_del.exists());
        assert!(decoy_del.exists(), "decoy expanded file must not be deleted");
        assert_eq!(fs::read(&decoy_del).unwrap(), b"del-decoy");

        std::env::remove_var(&var_name);
    }
}
