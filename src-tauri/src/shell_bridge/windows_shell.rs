use std::fs;
use std::mem::{size_of, ManuallyDrop};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::{
    BOOL, DATA_S_SAMEFORMATETC, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_CLIPFORMAT,
    DV_E_DVASPECT, DV_E_LINDEX, DV_E_TYMED, E_NOTIMPL, E_POINTER, GlobalFree, HGLOBAL, HINSTANCE, HWND,
    OLE_E_ADVISENOTSUPPORTED, STG_E_INVALIDFUNCTION, STG_E_MEDIUMFULL,
};
use windows::Win32::System::Com::{
    IDataObject, IDataObject_Impl, IAdviseSink, IEnumFORMATETC,
    IEnumSTATDATA, DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize, DROPEFFECT,
    DROPEFFECT_COPY, CF_HDROP,
};
use windows::Win32::System::SystemServices::{MODIFIERKEYS_FLAGS, MK_LBUTTON};
use windows::Win32::UI::Shell::{
    ShellExecuteExW, ShellExecuteW, SHCreateStdEnumFmtEtc, SHELLEXECUTEINFOW, SEE_MASK_INVOKEIDLIST,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{
    absolute_display_path, join_win_path, normalize_display_path, normalize_path_key,
    parent_path_str, split_parent_and_name, to_win32_long_path, wide_null,
};
use crate::models::ArchiverInfo;
use super::zip_util::write_zip_archive;
use tauri::{AppHandle, Emitter};

struct OleGuard;
impl OleGuard {
    fn init() -> Result<Self, AppError> {
        unsafe { OleInitialize(None) }.map_err(|e| AppError::from_windows(e, None))?;
        Ok(Self)
    }
}
impl Drop for OleGuard {
    fn drop(&mut self) {
        unsafe { OleUninitialize() };
    }
}

pub fn shell_execute_open_sync(path: &str) -> Result<(), AppError> {
    let clean = absolute_display_path(path)?;
    let verb = wide_null("open");
    let file = wide_null(&clean);
    let dir_str = if crate::ops::actions::path_is_directory(&clean) {
        clean.clone()
    } else {
        parent_path_str(&clean).unwrap_or_else(|| clean.clone())
    };
    let dir = wide_null(&dir_str);
    let hinst: HINSTANCE = unsafe {
        ShellExecuteW(
            HWND::default(),
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR(dir.as_ptr()),
            SW_SHOWNORMAL,
        )
    };
    let code = hinst.0 as usize;
    if code > 32 {
        Ok(())
    } else {
        Err(AppError::external(format!("默认程序打开失败（ShellExecute 返回码 {code}）")).with_path(clean))
    }
}

pub fn open_properties_sta_sync(path: &str) -> Result<(), AppError> {
    let clean = absolute_display_path(path)?;
    if !Path::new(&to_win32_long_path(&clean)).exists() {
        return Err(AppError::not_found(clean));
    }
    let handle = std::thread::Builder::new()
        .name("plume-properties-sta".to_string())
        .spawn(move || -> Result<(), AppError> {
            let _ole = OleGuard::init()?;
            run_shell_properties(&clean)
        })
        .map_err(|e| AppError::from_io(e, Some(path)))?;
    handle
        .join()
        .map_err(|_| AppError::external("属性页线程异常退出"))?
}

fn run_shell_properties(clean: &str) -> Result<(), AppError> {
    let verb = wide_null("properties");
    let file = wide_null(clean);
    let mut info = SHELLEXECUTEINFOW::default();
    info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_INVOKEIDLIST;
    info.hwnd = HWND::default();
    info.lpVerb = PCWSTR(verb.as_ptr());
    info.lpFile = PCWSTR(file.as_ptr());
    info.nShow = SW_SHOWNORMAL.0;
    unsafe { ShellExecuteExW(&mut info) }.map_err(|e| AppError::from_windows(e, Some(clean)))
}

pub fn reveal_in_explorer_sync(path: &str) -> Result<(), AppError> {
    let clean = absolute_display_path(path)?;
    let target = if crate::ops::actions::path_is_directory(&clean) {
        clean.clone()
    } else {
        clean.clone()
    };
    Command::new("explorer.exe")
        .arg(format!("/select,{target}"))
        .spawn()
        .map_err(|e| AppError::from_io(e, Some(&clean)))?;
    Ok(())
}

pub fn open_terminal_sync(path: &str) -> Result<(), AppError> {
    let clean = absolute_display_path(path)?;
    let dir = if crate::ops::actions::path_is_directory(&clean) {
        clean.clone()
    } else {
        parent_path_str(&clean).unwrap_or_else(|| clean.clone())
    };
    if Command::new("wt.exe").arg("-d").arg(&dir).spawn().is_ok() {
        return Ok(());
    }
    Command::new("powershell.exe")
        .current_dir(&dir)
        .spawn()
        .map_err(|e| AppError::from_io(e, Some(&dir)))?;
    Ok(())
}

fn find_executable(names: &[&str]) -> Option<PathBuf> {
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn vscode_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(exe) = find_executable(&["code.exe"]) {
        candidates.push(exe);
    }
    for env_key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(env_key) {
            let root = PathBuf::from(base);
            candidates.push(root.join("Programs").join("Microsoft VS Code").join("Code.exe"));
            candidates.push(root.join("Microsoft VS Code").join("Code.exe"));
        }
    }
    candidates
}

pub fn open_vscode_sync(path: &str) -> Result<(), AppError> {
    let clean = absolute_display_path(path)?;
    for candidate in vscode_candidates() {
        if candidate.is_file() {
            Command::new(&candidate)
                .arg(&clean)
                .spawn()
                .map_err(|e| AppError::from_io(e, Some(&clean)))?;
            return Ok(());
        }
    }
    if let Some(cmd_path) = find_executable(&["code.cmd", "code.bat"]) {
        let code_str = cmd_path.to_string_lossy().replace('"', "");
        let target_str = clean.replace('"', "");
        let inner = format!("\"{code_str}\" \"{target_str}\"");
        let payload = format!("\"{inner}\"");
        Command::new("cmd.exe")
            .arg("/d")
            .arg("/s")
            .arg("/c")
            .arg(payload)
            .spawn()
            .map_err(|e| AppError::from_io(e, Some(&clean)))?;
        return Ok(());
    }
    Err(AppError::unavailable("未检测到 VS Code（Code.exe 或 code CLI）").with_path(clean))
}

// ---------------------------------------------------------------------------
// Archiver detection + compress / extract
// ---------------------------------------------------------------------------

fn archiver_candidates() -> Vec<ArchiverInfo> {
    let mut out: Vec<ArchiverInfo> = Vec::new();
    if let Some(p) = find_executable(&["7z.exe"]) {
        out.push(ArchiverInfo {
            name: "7-Zip".to_string(),
            kind: "7z".to_string(),
            exe_path: p.to_string_lossy().into_owned(),
        });
    }
    if let Some(p) = find_executable(&["bz.exe", "bc.exe"]) {
        out.push(ArchiverInfo {
            name: "Bandizip".to_string(),
            kind: "bandizip".to_string(),
            exe_path: p.to_string_lossy().into_owned(),
        });
    }

    for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        let Some(base) = std::env::var_os(env_key) else {
            continue;
        };
        let root = PathBuf::from(base);
        let seven_candidates = [
            root.join("7-Zip").join("7z.exe"),
            root.join("7z").join("7z.exe"),
            root.join("Programs").join("7-Zip").join("7z.exe"),
        ];
        for cand in seven_candidates {
            if cand.is_file() {
                let s = cand.to_string_lossy().into_owned();
                if !out.iter().any(|a| a.exe_path.eq_ignore_ascii_case(&s)) {
                    out.push(ArchiverInfo {
                        name: "7-Zip".to_string(),
                        kind: "7z".to_string(),
                        exe_path: s,
                    });
                }
            }
        }
        let bz_candidates = [
            root.join("Bandizip").join("bz.exe"),
            root.join("Bandizip").join("bc.exe"),
            root.join("Programs").join("Bandizip").join("bz.exe"),
            root.join("Programs").join("Bandizip").join("bc.exe"),
        ];
        for cand in bz_candidates {
            if cand.is_file() {
                let s = cand.to_string_lossy().into_owned();
                if !out.iter().any(|a| a.exe_path.eq_ignore_ascii_case(&s)) {
                    out.push(ArchiverInfo {
                        name: "Bandizip".to_string(),
                        kind: "bandizip".to_string(),
                        exe_path: s,
                    });
                }
            }
        }
    }
    out
}

fn run_command_capture(program: &str, args: &[String]) -> AppResult<(i32, String, String)> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| AppError::from_io(e, Some(program)))?;
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr))
}

fn run_archiver_checked(exe: &str, args: Vec<String>, display_what: &str) -> AppResult<()> {
    let (code, out, err) = run_command_capture(exe, &args)?;
    if code == 0 {
        Ok(())
    } else {
        let detail = if !err.trim().is_empty() {
            err.trim().to_string()
        } else if !out.trim().is_empty() {
            let lines: Vec<&str> = out.lines().filter(|l| !l.trim().is_empty()).collect();
            let start = lines.len().saturating_sub(8);
            lines[start..].join("\n")
        } else {
            format!("退出码 {code}")
        };
        Err(AppError::external(format!("{display_what}失败：{detail}")))
    }
}

fn is_inside_dir(child: &str, parent: &str) -> bool {
    let c = normalize_path_key(child);
    let p = normalize_path_key(parent);
    c == p || c.starts_with(&format!("{p}\\"))
}

fn find_tar_exe() -> Option<PathBuf> {
    // Prefer Windows bsdtar (System32\tar.exe) over GNU tar in PATH (GNU tar cannot read/write ZIP like bsdtar).
    if let Some(root) = std::env::var_os("SystemRoot") {
        let sys_tar = PathBuf::from(root).join("System32").join("tar.exe");
        if sys_tar.is_file() {
            return Some(sys_tar);
        }
    }
    find_executable(&["tar.exe"])
}

pub fn compress_sync(paths: &[String], archive_path: &str, format: &str) -> AppResult<()> {
    if paths.is_empty() {
        return Err(AppError::invalid_argument("压缩源列表不能为空"));
    }
    let clean_archive = absolute_display_path(archive_path)?;
    let (archive_parent, archive_name) = split_parent_and_name(&clean_archive);
    if archive_parent.is_empty() || archive_name.is_empty() {
        return Err(AppError::invalid_argument("无效的压缩包保存路径"));
    }
    if !Path::new(&to_win32_long_path(&archive_parent)).is_dir() {
        return Err(AppError::not_found(archive_parent));
    }

    let mut clean_sources = Vec::with_capacity(paths.len());
    for src in paths {
        let clean = absolute_display_path(src)?;
        if !Path::new(&to_win32_long_path(&clean)).exists() {
            return Err(AppError::not_found(clean));
        }
        if normalize_path_key(&clean) == normalize_path_key(&clean_archive) {
            return Err(AppError::invalid_argument("压缩包路径不能与源文件相同"));
        }
        // Avoid recursively compressing an archive into itself inside its source tree.
        if crate::ops::actions::path_is_directory(&clean) && is_inside_dir(&clean_archive, &clean) {
            return Err(AppError::invalid_argument(format!(
                "压缩包不能保存在被压缩的文件夹内部: {clean}"
            )));
        }
        clean_sources.push(clean);
    }

    let fmt = if format.eq_ignore_ascii_case("7z") {
        "7z"
    } else {
        "zip"
    };
    if fmt == "7z" && !clean_archive.to_ascii_lowercase().ends_with(".7z") {
        return Err(AppError::invalid_argument("7z 格式的压缩包扩展名必须为 .7z"));
    }
    if fmt == "zip" && !clean_archive.to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::invalid_argument("zip 格式的压缩包扩展名必须为 .zip"));
    }

    let archivers = archiver_candidates();
    let seven = archivers.iter().find(|a| a.kind == "7z");
    let bz = archivers.iter().find(|a| a.kind == "bandizip");
    let mut attempt_errors: Vec<String> = Vec::new();

    if fmt == "7z" {
        if let Some(seven) = seven {
            let mut args = vec![
                "a".to_string(),
                "-t7z".to_string(),
                "-mx=5".to_string(),
                "-bso0".to_string(),
                "-bsp0".to_string(),
                "-y".to_string(),
                clean_archive.clone(),
            ];
            for src in &clean_sources {
                args.push(src.clone());
            }
            match run_archiver_checked(&seven.exe_path, args, "7-Zip 压缩") {
                Ok(()) => return Ok(()),
                Err(e) => attempt_errors.push(e.message),
            }
        } else {
            attempt_errors.push("未安装 7-Zip".to_string());
        }

        if let Some(bz) = bz {
            let mut args = vec![
                "c".to_string(),
                "-fmt:7z".to_string(),
                "-y".to_string(),
                clean_archive.clone(),
            ];
            for src in &clean_sources {
                args.push(src.clone());
            }
            match run_archiver_checked(&bz.exe_path, args, "Bandizip 压缩") {
                Ok(()) if Path::new(&to_win32_long_path(&clean_archive)).is_file() => return Ok(()),
                Ok(()) => attempt_errors.push("Bandizip 未生成目标文件".to_string()),
                Err(e) => attempt_errors.push(e.message),
            }
        } else {
            attempt_errors.push("未安装 Bandizip CLI".to_string());
        }

        return Err(AppError::unavailable(format!(
            "7z 格式压缩失败（需要 7-Zip 或 Bandizip CLI）：{}",
            attempt_errors.join("；")
        )));
    }

    // ZIP:
    // 1) Prefer 7-Zip when installed.
    if let Some(seven) = seven {
        let mut args = vec![
            "a".to_string(),
            "-tzip".to_string(),
            "-mx=5".to_string(),
            "-bso0".to_string(),
            "-bsp0".to_string(),
            "-y".to_string(),
            clean_archive.clone(),
        ];
        for src in &clean_sources {
            args.push(src.clone());
        }
        match run_archiver_checked(&seven.exe_path, args, "7-Zip 压缩") {
            Ok(()) => return Ok(()),
            Err(e) => attempt_errors.push(e.message),
        }
    }

    // 2) Built-in pure-Rust ZIP writer (UTF-8 flag bit 11, Deflate). Never shells out
    // to tar.exe for creating zip (bsdtar omits UTF-8 flag and rejects --force-local).
    match write_zip_archive(&clean_sources, &clean_archive, false) {
        Ok(()) => return Ok(()),
        Err(e) => {
            if e.code == "AlreadyExists" {
                // Never delete or overwrite an existing user archive without consent.
                return Err(e);
            }
            attempt_errors.push(format!("内置 ZIP 压缩失败：{}", e.message));
        }
    }

    // 3) Last-resort Bandizip CLI fallback.
    if let Some(bz) = bz {
        let mut args = vec![
            "c".to_string(),
            "-fmt:zip".to_string(),
            "-y".to_string(),
            clean_archive.clone(),
        ];
        for src in &clean_sources {
            args.push(src.clone());
        }
        match run_archiver_checked(&bz.exe_path, args, "Bandizip 压缩") {
            Ok(()) if Path::new(&to_win32_long_path(&clean_archive)).is_file() => return Ok(()),
            Ok(()) => attempt_errors.push("Bandizip 未生成 ZIP 文件".to_string()),
            Err(e) => attempt_errors.push(e.message),
        }
    }

    Err(AppError::external(format!(
        "ZIP 压缩失败：{}",
        attempt_errors.join("；")
    )))
}
pub fn archive_stem_for_subfolder(file_name: &str) -> String {
    let lower = file_name.to_ascii_lowercase();
    for suffix in [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"] {
        if lower.ends_with(suffix) {
            return file_name[..file_name.len() - suffix.len()].to_string();
        }
    }
    match file_name.rfind('.') {
        Some(idx) if idx > 0 => file_name[..idx].to_string(),
        _ => file_name.to_string(),
    }
}

fn unique_subfolder_path(dest_dir: &str, base: &str) -> String {
    for i in 0..10_000u32 {
        let name = if i == 0 {
            base.to_string()
        } else {
            format!("{base} ({i})")
        };
        let cand = join_win_path(dest_dir, &name);
        if !Path::new(&to_win32_long_path(&cand)).exists() {
            return cand;
        }
    }
    join_win_path(dest_dir, &format!("{base}_{}", std::process::id()))
}

pub fn extract_sync(archive_path: &str, dest_dir: &str, create_subfolder: bool) -> AppResult<()> {
    let clean_archive = absolute_display_path(archive_path)?;
    if !Path::new(&to_win32_long_path(&clean_archive)).is_file() {
        return Err(AppError::not_found(clean_archive));
    }
    let clean_dest = absolute_display_path(dest_dir)?;
    let dest_pre_existed = Path::new(&to_win32_long_path(&clean_dest)).is_dir();
    if Path::new(&to_win32_long_path(&clean_dest)).exists() && !dest_pre_existed {
        // Target path exists but is a regular file, not a directory.
        return Err(AppError::not_found(clean_dest));
    }
    if !dest_pre_existed {
        // Like Windows Explorer / 7-Zip "Extract to...", create a non-existent target directory automatically.
        fs::create_dir_all(to_win32_long_path(&clean_dest))
            .map_err(|e| AppError::from_io(e, Some(&clean_dest)))?;
    }

    let target_dest = if create_subfolder {
        let (_, file_name) = split_parent_and_name(&clean_archive);
        let stem = archive_stem_for_subfolder(&file_name);
        let sub = unique_subfolder_path(&clean_dest, &stem);
        fs::create_dir_all(to_win32_long_path(&sub)).map_err(|e| AppError::from_io(e, Some(&sub)))?;
        sub
    } else {
        clean_dest.clone()
    };

    let archivers = archiver_candidates();
    let mut attempt_errors: Vec<String> = Vec::new();

    if let Some(seven) = archivers.iter().find(|a| a.kind == "7z") {
        let args = vec![
            "x".to_string(),
            "-y".to_string(),
            "-bso0".to_string(),
            "-bsp0".to_string(),
            format!("-o{target_dest}"),
            clean_archive.clone(),
        ];
        match run_archiver_checked(&seven.exe_path, args, "7-Zip 解压") {
            Ok(()) => return Ok(()),
            Err(e) => attempt_errors.push(e.message),
        }
    }

    if let Some(bz) = archivers.iter().find(|a| a.kind == "bandizip") {
        let args = vec![
            "x".to_string(),
            "-y".to_string(),
            format!("-o:{target_dest}"),
            clean_archive.clone(),
        ];
        match run_archiver_checked(&bz.exe_path, args, "Bandizip 解压") {
            Ok(()) => return Ok(()),
            Err(e) => attempt_errors.push(e.message),
        }
    }

    // bsdtar 3.8.9 rejects `--force-local`, so pass ONLY `-xf <archive> -C <dir>`.
    if let Some(tar) = find_tar_exe() {
        let tar_str = tar.to_string_lossy().into_owned();
        let args = vec![
            "-xf".to_string(),
            clean_archive.clone(),
            "-C".to_string(),
            target_dest.clone(),
        ];
        match run_archiver_checked(&tar_str, args, "Windows 内置解压") {
            Ok(()) => return Ok(()),
            Err(e) => attempt_errors.push(e.message),
        }
    } else {
        attempt_errors.push("未找到系统 tar.exe".to_string());
    }

    if create_subfolder || !dest_pre_existed {
        // remove_dir only removes empty directories; never deletes partial content.
        let _ = fs::remove_dir(to_win32_long_path(&target_dest));
        if !dest_pre_existed {
            let _ = fs::remove_dir(to_win32_long_path(&clean_dest));
        }
    }

    Err(AppError::unavailable(format!(
        "解压失败：所有可用解压工具均未成功（RAR 等格式需安装 7-Zip）：{}",
        attempt_errors.join("；")
    )))
}
// ---------------------------------------------------------------------------
// External OLE drag & drop: IDataObject (CF_HDROP) + IDropSource
// ---------------------------------------------------------------------------

fn preferred_drop_effect_fmt() -> u32 {
    static FMT: OnceLock<u32> = OnceLock::new();
    *FMT.get_or_init(|| {
        let w = wide_null("Preferred DropEffect");
        unsafe { RegisterClipboardFormatW(PCWSTR(w.as_ptr())) }
    })
}

fn build_dword_hglobal(val: u32) -> windows::core::Result<HGLOBAL> {
    unsafe {
        let h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size_of::<u32>())?;
        let ptr = GlobalLock(h) as *mut u32;
        if ptr.is_null() {
            let _ = GlobalFree(h);
            return Err(windows::core::Error::from_hresult(STG_E_MEDIUMFULL));
        }
        *ptr = val;
        let _ = GlobalUnlock(h);
        Ok(h)
    }
}

#[windows::core::implement(IDataObject, IDropSource)]
struct FileDragObject {
    paths: Vec<String>,
    effect_format: u32,
}

impl IDataObject_Impl for FileDragObject_Impl {
    fn GetData(&self, pformatetcin: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        if pformatetcin.is_null() {
            return Err(windows::core::Error::from_hresult(E_POINTER));
        }
        let fe = unsafe { &*pformatetcin };
        if fe.dwAspect != DVASPECT_CONTENT.0 {
            return Err(windows::core::Error::from_hresult(DV_E_DVASPECT));
        }
        if fe.lindex != -1 {
            return Err(windows::core::Error::from_hresult(DV_E_LINDEX));
        }
        if (fe.tymed & TYMED_HGLOBAL.0 as u32) == 0 {
            return Err(windows::core::Error::from_hresult(DV_E_TYMED));
        }

        if fe.cfFormat == CF_HDROP.0 {
            let h = crate::ops::clipboard::build_hdrop_hglobal(&self.paths)
                .map_err(|e| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), e.message))?;
            return Ok(STGMEDIUM {
                tymed: TYMED_HGLOBAL.0 as u32,
                u: STGMEDIUM_0 { hGlobal: h },
                pUnkForRelease: ManuallyDrop::new(None),
            });
        }
        if self.effect_format != 0 && fe.cfFormat == self.effect_format as u16 {
            // Allow copy (1) or move (2) drop effects.
            let h = build_dword_hglobal(3)?;
            return Ok(STGMEDIUM {
                tymed: TYMED_HGLOBAL.0 as u32,
                u: STGMEDIUM_0 { hGlobal: h },
                pUnkForRelease: ManuallyDrop::new(None),
            });
        }
        Err(windows::core::Error::from_hresult(DV_E_CLIPFORMAT))
    }

    fn GetDataHere(&self, _pformatetc: *const FORMATETC, _pmedium: *mut STGMEDIUM) -> windows::core::Result<()> {
        Err(windows::core::Error::from_hresult(STG_E_INVALIDFUNCTION))
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> windows::core::HRESULT {
        if pformatetc.is_null() {
            return E_POINTER;
        }
        let fe = unsafe { &*pformatetc };
        let is_effect = self.effect_format != 0 && fe.cfFormat == self.effect_format as u16;
        if fe.cfFormat != CF_HDROP.0 && !is_effect {
            return DV_E_CLIPFORMAT;
        }
        if fe.dwAspect != DVASPECT_CONTENT.0 {
            return DV_E_DVASPECT;
        }
        if (fe.tymed & TYMED_HGLOBAL.0 as u32) == 0 {
            return DV_E_TYMED;
        }
        s_ok_hresult()
    }

    fn GetCanonicalFormatEtc(&self, pformatectin: *const FORMATETC, pformatetcout: *mut FORMATETC) -> windows::core::HRESULT {
        if pformatectin.is_null() || pformatetcout.is_null() {
            return E_POINTER;
        }
        unsafe {
            *pformatetcout = *pformatectin;
            (*pformatetcout).ptd = std::ptr::null_mut();
        }
        DATA_S_SAMEFORMATETC
    }

    fn SetData(&self, _pformatetc: *const FORMATETC, _pmedium: *const STGMEDIUM, _frelease: BOOL) -> windows::core::Result<()> {
        Err(windows::core::Error::from_hresult(STG_E_INVALIDFUNCTION))
    }

    fn EnumFormatEtc(&self, dwdirection: u32) -> windows::core::Result<IEnumFORMATETC> {
        if dwdirection != DATADIR_GET.0 as u32 {
            return Err(windows::core::Error::from_hresult(E_NOTIMPL));
        }
        let mut fmts = vec![FORMATETC {
            cfFormat: CF_HDROP.0,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        }];
        if self.effect_format != 0 {
            fmts.push(FORMATETC {
                cfFormat: self.effect_format as u16,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            });
        }
        unsafe { SHCreateStdEnumFmtEtc(&fmts) }
    }

    fn DAdvise(&self, _pformatetc: *const FORMATETC, _advf: u32, _padvsink: Option<&IAdviseSink>) -> windows::core::Result<u32> {
        Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }

    fn DUnadvise(&self, _dwconnection: u32) -> windows::core::Result<()> {
        Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }
}

impl IDropSource_Impl for FileDragObject_Impl {
    fn QueryContinueDrag(&self, fescapepressed: BOOL, grfkeystate: MODIFIERKEYS_FLAGS) -> windows::core::HRESULT {
        if fescapepressed.0 != 0 {
            return DRAGDROP_S_CANCEL;
        }
        if (grfkeystate.0 & MK_LBUTTON.0) == 0 {
            return DRAGDROP_S_DROP;
        }
        s_ok_hresult()
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> windows::core::HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

fn s_ok_hresult() -> windows::core::HRESULT {
    windows::core::HRESULT(0)
}

pub fn start_external_drag_sync(paths: Vec<String>) -> AppResult<()> {
    let mut clean_paths: Vec<String> = Vec::new();
    for p in &paths {
        let c = normalize_display_path(p);
        if !c.is_empty() && Path::new(&to_win32_long_path(&c)).exists() {
            clean_paths.push(c);
        }
    }
    if clean_paths.is_empty() {
        return Err(AppError::invalid_argument("拖出的文件或文件夹列表为空或不存在"));
    }

    // Dedicated STA thread with a message pump, OleInitialize (required for DoDragDrop), and
    // deterministic RAII COM cleanup on exit.
    let handle = std::thread::Builder::new()
        .name("plume-ole-drag-sta".to_string())
        .spawn(move || -> AppResult<()> {
            let _ole = OleGuard::init()?;
            let effect_fmt = preferred_drop_effect_fmt();
            let drag_impl: IDataObject = FileDragObject {
                paths: clean_paths,
                effect_format: effect_fmt,
            }
            .into();
            let drop_source: IDropSource = drag_impl
                .cast()
                .map_err(|e| AppError::from_windows(e, None))?;

            let mut final_effect = DROPEFFECT_COPY;
            let hr = unsafe {
                DoDragDrop(
                    &drag_impl,
                    &drop_source,
                    DROPEFFECT(DROPEFFECT_COPY.0 | windows::Win32::System::Ole::DROPEFFECT_MOVE.0),
                    &mut final_effect,
                )
            };
            // Drag cancelled (DRAGDROP_S_CANCEL = 0x00040101) or dropped cleanly => success.
            if hr.0 == DRAGDROP_S_DROP.0 || hr.0 == 0x0004_0101 || hr.is_ok() {
                Ok(())
            } else {
                Err(AppError::external(format!(
                    "外部拖拽失败 (HRESULT 0x{:08X})",
                    hr.0 as u32
                )))
            }
        })
        .map_err(|e| AppError::from_io(e, None))?;

    handle
        .join()
        .map_err(|_| AppError::external("拖拽线程异常退出"))?
}

#[tauri::command]
pub async fn open_item(path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || shell_execute_open_sync(&path))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn show_properties(path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || open_properties_sta_sync(&path))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || reveal_in_explorer_sync(&path))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn open_in_terminal(dir_path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || open_terminal_sync(&dir_path))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn open_in_vscode(path: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || open_vscode_sync(&path))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn start_external_drag(paths: Vec<String>) -> AppResult<()> {
    tokio::task::spawn_blocking(move || start_external_drag_sync(paths))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn detect_archivers() -> AppResult<Vec<ArchiverInfo>> {
    tokio::task::spawn_blocking(archiver_candidates)
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))
}

#[tauri::command]
pub async fn compress_with_archiver(
    app: AppHandle,
    paths: Vec<String>,
    archive_path: String,
    format: String,
) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        let archive_clean = normalize_display_path(&archive_path);
        compress_sync(&paths, &archive_clean, &format)?;
        if let Some(parent) = parent_path_str(&archive_clean) {
            let _ = app.emit("fs:dir-changed", serde_json::json!({ "path": parent, "watchId": 0 }));
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn extract_with_archiver(
    app: AppHandle,
    archive_path: String,
    dest_dir: String,
    create_subfolder: bool,
) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        let dest_clean = normalize_display_path(&dest_dir);
        extract_sync(&archive_path, &dest_clean, create_subfolder)?;
        let _ = app.emit("fs:dir-changed", serde_json::json!({ "path": dest_clean, "watchId": 0 }));
        Ok(())
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_quotes_are_balanced() {
        let code_str = r"C:\Tools\code.cmd";
        let target_str = r"C:\A B\file.txt";
        let inner = format!("\"{code_str}\" \"{target_str}\"");
        let payload = format!("\"{inner}\"");
        assert!(payload.starts_with("\"\"C:\\"));
        assert!(payload.ends_with("\""));
        assert_eq!(payload.matches('"').count(), 6);
    }

    #[test]
    fn archive_stem_handles_double_extensions() {
        assert_eq!(archive_stem_for_subfolder("foo.tar.gz"), "foo");
        assert_eq!(archive_stem_for_subfolder("foo.7z"), "foo");
        assert_eq!(archive_stem_for_subfolder("archive"), "archive");
        assert_eq!(archive_stem_for_subfolder(".gitignore"), ".gitignore");
    }

    #[test]
    fn compress_rejects_archive_inside_source_dir() {
        let temp = tempfile::tempdir().unwrap();
        let src_dir = temp.path().join("src");
        fs::create_dir(&src_dir).unwrap();
        fs::write(src_dir.join("a.txt"), b"hello").unwrap();
        let arc = src_dir.join("out.zip").to_string_lossy().to_string();
        let err = compress_sync(&[src_dir.to_string_lossy().to_string()], &arc, "zip").unwrap_err();
        assert_eq!(err.code, "InvalidArgument");
        assert!(!Path::new(&arc).exists());
    }

    #[test]
    fn system_tar_extracts_zip_without_force_local_and_compress_sync_zip_works() {
        let temp = tempfile::tempdir().unwrap();
        let src = temp.path().join("测试文件 alpha.txt");
        fs::write(&src, b"hello tar fallback").unwrap();
        let zip_path = temp.path().join("archive_test.zip");
        write_zip_archive(&[src.to_string_lossy().to_string()], &zip_path.to_string_lossy(), false)
            .unwrap();

        let dest = temp.path().join("dest");
        fs::create_dir(&dest).unwrap();
        let tar = find_tar_exe().expect("system tar.exe should exist");
        let args = vec![
            "-xf".to_string(),
            zip_path.to_string_lossy().to_string(),
            "-C".to_string(),
            dest.to_string_lossy().to_string(),
        ];
        run_archiver_checked(&tar.to_string_lossy(), args, "内置解压")
            .expect("System32 bsdtar must extract zip without --force-local");
        assert_eq!(
            fs::read_to_string(dest.join("测试文件 alpha.txt")).unwrap(),
            "hello tar fallback"
        );

        let out_zip = temp.path().join("compress_sync_out.zip");
        compress_sync(&[src.to_string_lossy().to_string()], &out_zip.to_string_lossy(), "zip")
            .expect("compress_sync zip must succeed");
        assert!(out_zip.exists());
        let parent = temp.path().to_string_lossy().to_string();
        extract_sync(&out_zip.to_string_lossy(), &parent, true)
            .expect("extract_sync zip must succeed");
    }

    #[test]
    fn extract_auto_creates_missing_dest_dir_for_zip_and_tar_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("src_cn");
        fs::create_dir(&src_dir).unwrap();
        fs::write(src_dir.join("中文测试.txt"), "中文解压内容").unwrap();
        let archive = tmp.path().join("roundtrip_cn.zip");
        compress_sync(&[src_dir.join("中文测试.txt").to_string_lossy().into_owned()], archive.to_str().unwrap(), "zip").unwrap();
        assert!(archive.is_file(), "zip archive created");

        // Target directory does NOT exist yet -> extract_sync must create it automatically and extract into it.
        let dest_missing = tmp.path().join("new_extract_dest").join("nested_cn");
        assert!(!dest_missing.exists());
        extract_sync(archive.to_str().unwrap(), dest_missing.to_str().unwrap(), false).unwrap();
        assert!(dest_missing.is_dir(), "extract_sync auto-created missing dest_dir");
        assert_eq!(
            fs::read_to_string(dest_missing.join("中文测试.txt")).unwrap(),
            "中文解压内容",
            "extracted content matches source"
        );

        // A regular FILE at dest_dir is still rejected cleanly.
        let file_dest = tmp.path().join("not_a_dir.txt");
        fs::write(&file_dest, "x").unwrap();
        assert!(extract_sync(archive.to_str().unwrap(), file_dest.to_str().unwrap(), false).is_err());
    }
}
