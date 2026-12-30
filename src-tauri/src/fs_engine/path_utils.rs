use crate::error::AppError;
use std::path::{Component, Path, PathBuf};

const VERBATIM_PREFIX: &str = r"\\?\";
const VERBATIM_UNC_PREFIX: &str = r"\\?\UNC\";
const LONG_PATH_THRESHOLD_UTF16: usize = 248;

pub fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn to_wide_null(value: &str) -> Vec<u16> {
    wide_null(value)
}

pub fn wide_len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub fn from_wide_slice(value: &[u16]) -> String {
    let end = value.iter().position(|&c| c == 0).unwrap_or(value.len());
    String::from_utf16_lossy(&value[..end])
}

fn is_drive_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Strip `\\?\` / `\\?\UNC\` namespace prefixes for display and Shell APIs.
/// Special device namespaces such as `\\?\Volume{...}` are preserved verbatim.
pub fn strip_win32_prefix(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(VERBATIM_UNC_PREFIX) {
        format!(r"\\{rest}")
    } else if let Some(rest) = value.strip_prefix(VERBATIM_PREFIX) {
        if rest.starts_with(r"UNC\") {
            format!(r"\\{}", &rest[4..])
        } else if is_drive_absolute(rest) {
            rest.to_string()
        } else {
            value.to_string()
        }
    } else {
        value.to_string()
    }
}

pub fn strip_extended_prefix(value: &str) -> String {
    strip_win32_prefix(value)
}

/// Convert a path string for kernel32 APIs, adding `\\?\` or `\\?\UNC\` when
/// UTF-16 length >= 248. Idempotent for already-verbatim paths.
pub fn to_win32_long_path(path: &str) -> String {
    let replaced = path.replace('/', r"\");
    if replaced.starts_with(VERBATIM_PREFIX) {
        return replaced;
    }
    let raw = strip_win32_prefix(&replaced);
    if wide_len(&raw) < LONG_PATH_THRESHOLD_UTF16 {
        return raw;
    }
    if let Some(unc_rest) = raw.strip_prefix(r"\\") {
        format!(r"\\?\UNC\{unc_rest}")
    } else {
        let abs_buf = if is_drive_absolute(&raw) {
            PathBuf::from(&raw)
        } else {
            std::path::absolute(&raw).unwrap_or_else(|_| PathBuf::from(&raw))
        };
        let abs_str = strip_win32_prefix(&abs_buf.to_string_lossy().replace('/', r"\"));
        if let Some(unc_rest) = abs_str.strip_prefix(r"\\") {
            format!(r"\\?\UNC\{unc_rest}")
        } else {
            format!(r"\\?\{abs_str}")
        }
    }
}

pub fn to_win32_path(path: &Path) -> PathBuf {
    PathBuf::from(to_win32_long_path(&path.to_string_lossy()))
}

/// Expand `~` and `%VAR%` ONLY for explicit user-typed input (e.g. address bar).
/// Never call this for enumerated file names or file-operation paths.
fn is_env_var_name(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    // Windows standard variable names also include parentheses/hyphens such as
    // `ProgramFiles(x86)` and `CommonProgramFiles(x86)`, while never whitespace or separators
    // (so literal folder names like `100% off%` are never swallowed).
    chars.all(|c| {
        c.is_ascii_alphanumeric() || c == '_' || c == '(' || c == ')' || c == '-'
    })
}

pub fn expand_user_input_path(input: &str) -> String {
    let mut trimmed = input.trim().to_string();
    if trimmed == "~" || trimmed.starts_with(r"~\") || trimmed.starts_with("~/") {
        if let Some(home) = dirs::home_dir() {
            trimmed = format!("{}{}", home.display(), &trimmed[1..]);
        }
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut rest = trimmed.as_str();
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let key = &after[..end];
            // Only `%NAME%` with a valid Windows environment variable identifier name is expanded.
            // Folder names containing literal percentages like "50% A%", "50% Photos", "100% done%2"
            // never accidentally swallow literal text as a variable name.
            if is_env_var_name(key) {
                if let Ok(val) = std::env::var(key) {
                    out.push_str(&val);
                    rest = &after[end + 1..];
                    continue;
                }
            }
            out.push('%');
            rest = after;
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    if !rest.is_empty() {
        out.push_str(rest);
    }
    strip_win32_prefix(&out.replace('/', r"\"))
}

/// Expands user-typed `%VAR%` and `~` FIRST, and only AFTER expansion resolves `.` and `..`.
/// Never collapses `..` across an unexpanded `%VAR%` placeholder (e.g. `%USERPROFILE%\..`
/// expands `%USERPROFILE%` to its real directory first, then goes up one level).
/// Only when expansion still yields a relative path is `base_path` used as its base
/// (never the process working directory when `base_path` is supplied).
pub fn resolve_user_input_target_path(input: &str, base_path: Option<&str>) -> String {
    let expanded = expand_user_input_path(input);
    let cleaned = clean_display_path(&expanded);
    let is_abs = Path::new(&cleaned).is_absolute() || cleaned.starts_with(r"\");
    if is_abs {
        return cleaned;
    }
    if let Some(base) = base_path.map(str::trim).filter(|b| !b.is_empty()) {
        return join_win_path(base, &cleaned);
    }
    absolute_display_path(&cleaned).unwrap_or(cleaned)
}

/// Lexically normalize separators, `.` and `..` without touching the filesystem.
pub const THIS_PC_VIRTUAL_PATH: &str = "plume://this-pc";

pub fn is_this_pc_virtual_path(input: &str) -> bool {
    input.trim().eq_ignore_ascii_case(THIS_PC_VIRTUAL_PATH)
}

pub fn clean_display_path(input: &str) -> String {
    if is_this_pc_virtual_path(input) {
        return THIS_PC_VIRTUAL_PATH.to_string();
    }
    // Purely lexical normalization: never expand `%VAR%` or `~`, otherwise a real
    // file named `%USERNAME%.txt` would resolve to a completely different file.
    let stripped = strip_win32_prefix(&input.trim().replace('/', r"\"));
    if stripped.is_empty() {
        return String::new();
    }
    let p = Path::new(&stripped);
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(seg)) if seg != ".." => {
                    out.pop();
                }
                Some(Component::Prefix(_) | Component::RootDir) => {}
                _ => out.push(".."),
            },
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                out.push(comp.as_os_str());
            }
        }
    }
    let mut s = strip_win32_prefix(&out.to_string_lossy().replace('/', r"\"));
    while s.len() > 3 && s.ends_with(r"\") {
        s.pop();
    }
    s
}

pub fn normalize_display_path(input: &str) -> String {
    clean_display_path(input)
}

pub fn normalize_path_key(input: &str) -> String {
    let clean = clean_display_path(input);
    if clean.is_empty() {
        return String::new();
    }
    let mut key = clean.to_lowercase();
    while key.len() > 3 && key.ends_with('\\') {
        key.pop();
    }
    key
}

pub fn absolute_display_path(input: &str) -> Result<String, AppError> {
    if is_this_pc_virtual_path(input) {
        return Ok(THIS_PC_VIRTUAL_PATH.to_string());
    }
    let cleaned = clean_display_path(input);
    if cleaned.trim().is_empty() {
        return Err(AppError::invalid_name("路径不能为空"));
    }
    let p = Path::new(&cleaned);
    let abs = if p.is_absolute() || cleaned.starts_with(r"\\") {
        p.to_path_buf()
    } else {
        std::path::absolute(p).map_err(|e| AppError::from_io(e, Some(input)))?
    };
    Ok(clean_display_path(&abs.to_string_lossy()))
}

/// Splits a full path into `(parent_dir, file_name)`. Roots (`C:\`, `\\srv\share`)
/// return an empty parent so callers reject renaming/moving filesystem roots.
pub fn split_parent_and_name(path: &str) -> (String, String) {
    let clean = clean_display_path(path);
    if clean.is_empty() {
        return (String::new(), String::new());
    }
    if clean.len() == 3 && clean.as_bytes().get(1) == Some(&b':') {
        return (String::new(), String::new());
    }
    if let Some(rest) = clean.strip_prefix(r"\\") {
        let segs: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
        if segs.len() <= 2 {
            return (String::new(), String::new());
        }
    }
    match clean.rfind('\\') {
        Some(idx) if idx == 2 && clean.as_bytes().get(1) == Some(&b':') => {
            (clean[..3].to_string(), clean[3..].to_string())
        }
        Some(idx) => (clean[..idx].to_string(), clean[idx + 1..].to_string()),
        None => (String::new(), clean),
    }
}

pub fn parent_path_str(path: &str) -> Option<String> {
    let (parent, _) = split_parent_and_name(path);
    if parent.is_empty() {
        None
    } else {
        Some(parent)
    }
}

pub fn join_win_path(parent: &str, child: &str) -> String {
    let p = clean_display_path(parent);
    let c = child.replace('/', r"\");
    let c = c.trim_start_matches('\\');
    if p.is_empty() {
        return clean_display_path(c);
    }
    let joined = if p.ends_with('\\') {
        format!("{p}{c}")
    } else {
        format!(r"{p}\{c}")
    };
    clean_display_path(&joined)
}

pub fn extract_extension(name: &str, is_dir: bool) -> String {
    if is_dir {
        return String::new();
    }
    Path::new(name)
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// `FILETIME` (low, high DWORDs) -> Unix epoch milliseconds.
pub fn filetime_to_unix_ms(low: u32, high: u32) -> i64 {
    let ticks = ((high as u64) << 32) | (low as u64);
    let ms = (ticks as i128 / 10_000) - 11_644_473_600_000;
    ms.clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

pub fn validate_file_name(name: &str) -> Result<(), AppError> {
    if name.is_empty() {
        return Err(AppError::invalid_name("名称不能为空"));
    }
    if name == "." || name == ".." {
        return Err(AppError::invalid_name("名称不能为 “.” 或 “..”"));
    }
    if name
        .chars()
        .any(|c| c <= '\u{1f}' || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
    {
        return Err(AppError::invalid_name(
            "名称包含非法字符：< > : \" / \\ | ? * 或控制字符",
        ));
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err(AppError::invalid_name("名称末尾不能是点号或空格"));
    }
    if wide_len(name) > 255 {
        return Err(AppError::invalid_name("名称过长（单个路径段最多 255 个字符）"));
    }

    let base = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let reserved = matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && matches!(base.as_bytes()[3], b'1'..=b'9'))
        || matches!(
            base.as_str(),
            "COM¹" | "COM²" | "COM³" | "LPT¹" | "LPT²" | "LPT³"
        );
    if reserved {
        return Err(AppError::invalid_name(format!(
            "“{base}” 是 Windows 保留设备名，不能作为文件名"
        )));
    }
    Ok(())
}

pub fn validate_windows_filename(name: &str) -> Result<(), AppError> {
    validate_file_name(name)
}

pub fn search_pattern(dir: &str) -> Vec<u16> {
    let clean = to_win32_long_path(dir);
    let trimmed = clean.trim_end_matches('\\');
    wide_null(&format!(r"{trimmed}\*"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn long_drive_path_and_strip_roundtrip() {
        let segment = "a".repeat(260);
        let long = format!(r"E:\workspace\{segment}\file.txt");
        let w = to_win32_long_path(&long);
        assert!(w.starts_with(r"\\?\"));
        assert_eq!(strip_win32_prefix(&w), long);
        assert_eq!(to_win32_long_path(&w), w);
        let short = r"E:\short\file.txt";
        assert_eq!(to_win32_path(Path::new(short)), PathBuf::from(short));
    }

    #[test]
    fn unc_conversion_and_strip() {
        let seg = "b".repeat(250);
        let unc = format!(r"\\server\share\{seg}\x.txt");
        let w = to_win32_long_path(&unc);
        assert!(w.starts_with(r"\\?\UNC\server\share\"));
        assert_eq!(strip_win32_prefix(&w), unc);
        let verbatim = r"\\?\C:\very\long";
        assert_eq!(to_win32_long_path(verbatim), verbatim);
    }

    #[test]
    fn clean_join_parent_and_split_paths() {
        assert_eq!(clean_display_path(r"C:\Users\foo\..\bar\"), r"C:\Users\bar");
        assert_eq!(
            clean_display_path(r"\\server\share\dir\file.txt"),
            r"\\server\share\dir\file.txt"
        );
        assert_eq!(parent_path_str(r"C:\a\b.txt").as_deref(), Some(r"C:\a"));
        assert_eq!(parent_path_str(r"C:\"), None);
        assert_eq!(parent_path_str(r"\\server\share"), None);
        assert_eq!(join_win_path(r"C:\", r"foo\bar.txt"), r"C:\foo\bar.txt");
        assert_eq!(
            split_parent_and_name(r"C:\dir\a.txt"),
            (r"C:\dir".to_string(), "a.txt".to_string())
        );
        assert_eq!(
            split_parent_and_name(r"C:\a.txt"),
            (r"C:\".to_string(), "a.txt".to_string())
        );
        assert_eq!(normalize_path_key(r"c:\dir\"), r"c:\dir");
        assert_eq!(clean_display_path("plume://this-pc"), "plume://this-pc");
        assert_eq!(clean_display_path("PLUME://THIS-PC"), "plume://this-pc");
        assert_eq!(normalize_path_key(r"C:\"), r"c:\");
    }

    #[test]
    fn invalid_and_reserved_names() {
        for bad in [
            "", ".", "..", "CON", "con.txt", "LPT1.log", "COM9", "a/b", "a:b", "bad.", "bad ",
            "x*y", "COM¹.txt",
        ] {
            assert!(validate_file_name(bad).is_err(), "should reject {bad}");
        }
        for good in ["报告 2026.txt", "normal.file.name", "COM10.txt", "LPT0.log", "文件 (1).md"] {
            assert!(validate_file_name(good).is_ok(), "should accept {good}");
        }
    }

    #[test]
    fn filetime_and_extension_helpers() {
        let ticks = 116_444_736_000_000_000u64; // 1970-01-01 UTC in 100ns FILETIME units
        assert_eq!(filetime_to_unix_ms(ticks as u32, (ticks >> 32) as u32), 0);
        assert_eq!(filetime_to_unix_ms(0, 0), -11_644_473_600_000);
        assert_eq!(extract_extension("Photo.JPG", false), "jpg");
        assert_eq!(extract_extension("dir.name", true), "");
        assert_eq!(extract_extension(".gitignore", false), "");
        assert_eq!(from_wide_slice(&[b'a' as u16, 0, b'b' as u16]), "a");
    }

    #[test]
    fn percent_and_tilde_literals_are_not_expanded_by_clean_or_absolute() {
        std::env::set_var("PLUME_PATH_TEST_LITERAL", "SHOULD_NOT_APPEAR");
        let literal = r"C:\dir\%PLUME_PATH_TEST_LITERAL%\%USERNAME%.txt";
        assert_eq!(clean_display_path(literal), literal);
        assert_eq!(normalize_display_path(literal), literal);
        assert_eq!(absolute_display_path(literal).unwrap(), literal);
        assert_eq!(clean_display_path("%USERNAME%.txt"), "%USERNAME%.txt");
        assert_eq!(join_win_path(r"C:\dir", "%TEMP%.txt"), r"C:\dir\%TEMP%.txt");
        assert_eq!(
            expand_user_input_path("%PLUME_PATH_TEST_LITERAL%"),
            "SHOULD_NOT_APPEAR"
        );
        std::env::remove_var("PLUME_PATH_TEST_LITERAL");
    }

    #[test]
    fn literal_percent_folder_names_never_expand_as_env_vars() {
        std::env::set_var("USERNAME", "Admin");
        assert_eq!(
            expand_user_input_path(r"C:\base\50% Photos"),
            r"C:\base\50% Photos"
        );
        assert_eq!(
            expand_user_input_path(r"C:\base\50% off% discount"),
            r"C:\base\50% off% discount"
        );
        // Real %USERNAME% env segment still expands when explicitly requested.
        let expanded = expand_user_input_path(r"%USERNAME%\50% Photos");
        assert!(expanded.ends_with(r"\50% Photos"), "literal suffix kept: {expanded}");
        assert!(!expanded.contains("%USERNAME%"), "real env segment expanded: {expanded}");
        std::env::remove_var("USERNAME");
    }

    #[test]
    fn env_with_parentheses_and_parent_dir_resolve_after_expansion() {
        if let Ok(pf) = std::env::var("ProgramFiles(x86)") {
            assert_eq!(
                expand_user_input_path(r"%ProgramFiles(x86)%"),
                pf.replace('/', r"\")
            );
            let resolved = resolve_user_input_target_path(r"%ProgramFiles(x86)%\..", Some(r"C:\fallback\base"));
            let expected = clean_display_path(&format!(r"{}\..", pf));
            assert_eq!(resolved, expected, "expanded ProgramFiles(x86) then ..");
            assert!(!resolved.starts_with(r"C:\fallback\base"), "must not resolve inside fallback base: {resolved}");
        }
        if let Ok(up) = std::env::var("USERPROFILE") {
            let resolved = resolve_user_input_target_path(r"%USERPROFILE%\..", Some(r"C:\some\current\tab"));
            let expected = clean_display_path(&format!(r"{}\..", up));
            assert_eq!(resolved, expected, "%USERPROFILE%\\.. expands then resolves ..");
            assert_ne!(resolved, r"C:\some\current\tab", "never collapses to current tab dir");
        }
        // Literal % folder names still work alongside env vars and `..`.
        assert_eq!(
            resolve_user_input_target_path(r"..\50% Photos", Some(r"C:\base\sub")),
            r"C:\base\50% Photos"
        );
        assert_eq!(
            resolve_user_input_target_path(r"C:\base\100% off%\..", Some(r"C:\other")),
            r"C:\base"
        );
        assert_eq!(
            resolve_user_input_target_path(r"%PLUME_NONEXISTENT_VAR_999%\..", Some(r"C:\base\tab")),
            r"C:\base\tab"
        );
    }

    #[test]
    fn literal_base_dir_percent_never_expands_for_relative_child() {
        std::env::set_var("PLUME_LITERAL_BASE_VAR", r"C:\wrong\env\target");
        // base_path contains a literal folder named `%PLUME_LITERAL_BASE_VAR%` (or `%TEMP%`):
        // resolving `child` under it must NEVER expand the base directory's percent segment.
        let base = r"C:\real\base\%PLUME_LITERAL_BASE_VAR%";
        assert_eq!(
            resolve_user_input_target_path("child", Some(base)),
            r"C:\real\base\%PLUME_LITERAL_BASE_VAR%\child"
        );
        assert_eq!(
            resolve_user_input_target_path(r"sub\..\child2", Some(base)),
            r"C:\real\base\%PLUME_LITERAL_BASE_VAR%\child2"
        );
        // Literal folder named `%TEMP%` inside a real parent: child resolves literally under it.
        let literal_temp_base = r"C:\real\base\%TEMP%";
        assert_eq!(
            resolve_user_input_target_path("child", Some(literal_temp_base)),
            r"C:\real\base\%TEMP%\child"
        );
        // Only THIS input's `%VAR%` is expanded when explicitly requested on the input string.
        assert_eq!(
            resolve_user_input_target_path(r"%PLUME_LITERAL_BASE_VAR%\child", Some(r"C:\other")),
            r"C:\wrong\env\target\child"
        );
        std::env::remove_var("PLUME_LITERAL_BASE_VAR");
    }
}

