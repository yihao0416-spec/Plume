use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{
    WIN32_FIND_DATAW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_READONLY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SYSTEM,
};
use windows::Win32::UI::Shell::StrCmpLogicalW;

use super::path_utils::{extract_extension, filetime_to_unix_ms, wide_null};
use crate::models::FileEntry;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortBy {
    Name,
    Size,
    Modified,
    Extension,
}

impl Default for SortBy {
    fn default() -> Self {
        Self::Name
    }
}

pub fn extension_of(name: &str, is_dir: bool) -> String {
    extract_extension(name, is_dir)
}

pub fn entry_from_parts(name: String, attrs: u32, raw_size: u64, modified_ms: i64) -> FileEntry {
    let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
    let is_hidden = (attrs & FILE_ATTRIBUTE_HIDDEN.0) != 0 || name.starts_with('.');
    FileEntry {
        extension: extension_of(&name, is_dir),
        name,
        is_dir,
        is_symlink: (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0,
        is_hidden,
        is_system: (attrs & FILE_ATTRIBUTE_SYSTEM.0) != 0,
        is_readonly: (attrs & FILE_ATTRIBUTE_READONLY.0) != 0,
        size: if is_dir { 0 } else { raw_size },
        modified_ms,
    }
}

pub fn entry_from_find_data(data: &WIN32_FIND_DATAW) -> FileEntry {
    let name_len = data
        .cFileName
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(data.cFileName.len());
    let name = String::from_utf16_lossy(&data.cFileName[..name_len]);
    let size = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
    let modified_ms = filetime_to_unix_ms(
        data.ftLastWriteTime.dwLowDateTime,
        data.ftLastWriteTime.dwHighDateTime,
    );
    entry_from_parts(name, data.dwFileAttributes, size, modified_ms)
}

pub fn natural_compare(a: &str, b: &str) -> Ordering {
    let wa = wide_null(a);
    let wb = wide_null(b);
    let result = unsafe { StrCmpLogicalW(PCWSTR(wa.as_ptr()), PCWSTR(wb.as_ptr())) };
    result.cmp(&0)
}

pub fn compare_entries(a: &FileEntry, b: &FileEntry, sort_by: SortBy, desc: bool) -> Ordering {
    let dir_cmp = b.is_dir.cmp(&a.is_dir);
    if dir_cmp != Ordering::Equal {
        return dir_cmp;
    }
    let field_cmp = match sort_by {
        SortBy::Name => natural_compare(&a.name, &b.name),
        SortBy::Size => a.size.cmp(&b.size),
        SortBy::Modified => a.modified_ms.cmp(&b.modified_ms),
        SortBy::Extension => a
            .extension
            .cmp(&b.extension)
            .then_with(|| a.size.cmp(&b.size)),
    };
    let directed = if desc { field_cmp.reverse() } else { field_cmp };
    directed
        .then_with(|| natural_compare(&a.name, &b.name))
        .then_with(|| a.name.cmp(&b.name))
}

pub fn sort_entries_in_place(entries: &mut [FileEntry], sort_by: SortBy, desc: bool) {
    entries.sort_unstable_by(|a, b| compare_entries(a, b, sort_by, desc));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(name: &str, is_dir: bool, size: u64, modified: i64) -> FileEntry {
        let attrs = if is_dir { FILE_ATTRIBUTE_DIRECTORY.0 } else { 0 };
        entry_from_parts(name.to_string(), attrs, size, modified)
    }

    #[test]
    fn natural_order_numbers() {
        assert_eq!(natural_compare("file2.txt", "file10.txt"), Ordering::Less);
        assert_eq!(natural_compare("第2章.md", "第10章.md"), Ordering::Less);
    }

    #[test]
    fn directories_first_and_multi_field_sort() {
        let mut v = vec![
            item("b.txt", false, 10, 2),
            item("z_dir", true, 0, 1),
            item("a_dir", true, 0, 9),
            item("a2.txt", false, 5, 3),
            item("a10.txt", false, 5, 4),
        ];
        sort_entries_in_place(&mut v, SortBy::Name, false);
        assert_eq!(v[0].name, "a_dir");
        assert_eq!(v[1].name, "z_dir");
        assert_eq!(v[2].name, "a2.txt");
        assert_eq!(v[3].name, "a10.txt");

        sort_entries_in_place(&mut v, SortBy::Size, true);
        assert!(v[0].is_dir && v[1].is_dir);
        assert_eq!(v[2].size, 10);

        sort_entries_in_place(&mut v, SortBy::Extension, false);
        assert!(v[0].is_dir && v[1].is_dir);
        assert_eq!(v[2].extension, "txt");
    }
}
