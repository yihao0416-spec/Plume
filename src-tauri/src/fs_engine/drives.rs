use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::Semaphore;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_MORE_DATA, WIN32_ERROR};
use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDriveStringsW, GetVolumeInformationW,
};
use windows::Win32::System::WindowsProgramming::{
    DRIVE_CDROM, DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOTE, DRIVE_REMOVABLE,
};

use crate::error::{AppError, AppResult};
use crate::models::{DriveInfo, QuickAccessItem};

use super::path_utils::{clean_display_path, to_win32_long_path, wide_null};

struct RawDrive {
    root: String,
    letter: String,
    drive_type: u32,
}

fn logical_drives() -> Vec<RawDrive> {
    unsafe {
        let needed = GetLogicalDriveStringsW(None);
        if needed == 0 {
            return Vec::new();
        }
        let mut buf = vec![0u16; (needed as usize) + 8];
        let written = GetLogicalDriveStringsW(Some(&mut buf));
        if written == 0 {
            return Vec::new();
        }
        let mut out = Vec::new();
        for chunk in buf[..written as usize].split(|&c| c == 0) {
            if chunk.is_empty() {
                continue;
            }
            let root_raw = String::from_utf16_lossy(chunk);
            let mut root = clean_display_path(&root_raw);
            if root.len() == 2 && root.ends_with(':') {
                root.push('\\');
            }
            let letter = root.trim_end_matches('\\').to_string();
            let wide = wide_null(&root);
            let drive_type = GetDriveTypeW(PCWSTR(wide.as_ptr()));
            out.push(RawDrive {
                root,
                letter,
                drive_type,
            });
        }
        out
    }
}

fn kind_name(drive_type: u32) -> &'static str {
    match drive_type {
        DRIVE_REMOVABLE => "removable",
        DRIVE_FIXED => "local",
        DRIVE_REMOTE => "network",
        DRIVE_CDROM => "cdrom",
        DRIVE_RAMDISK => "ramdisk",
        _ => "unknown",
    }
}

fn fallback_label(drive_type: u32) -> &'static str {
    match drive_type {
        DRIVE_REMOTE => "网络驱动器",
        DRIVE_REMOVABLE => "可移动磁盘",
        DRIVE_CDROM => "光盘驱动器",
        DRIVE_RAMDISK => "RAM 磁盘",
        _ => "本地磁盘",
    }
}

fn probe_local_sync(root: &str, letter: &str, drive_type: u32) -> DriveInfo {
    let wide = wide_null(root);
    let mut label_buf = [0u16; 261];
    let mut serial = 0u32;
    let mut max_component = 0u32;
    let mut fs_flags = 0u32;
    let label_res = unsafe {
        GetVolumeInformationW(
            PCWSTR(wide.as_ptr()),
            Some(&mut label_buf),
            Some(&mut serial),
            Some(&mut max_component),
            Some(&mut fs_flags),
            None,
        )
    };
    let mut free = 0u64;
    let mut total = 0u64;
    let free_res = unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free as *mut u64),
            Some(&mut total as *mut u64),
            None,
        )
    };

    let vol_name = if label_res.is_ok() {
        let len = label_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(label_buf.len());
        String::from_utf16_lossy(&label_buf[..len])
    } else {
        String::new()
    };
    let label = if vol_name.trim().is_empty() {
        fallback_label(drive_type).to_string()
    } else {
        vol_name
    };
    let offline = free_res.is_err();
    DriveInfo {
        path: root.to_string(),
        letter: letter.to_string(),
        label,
        drive_type: kind_name(drive_type).to_string(),
        total_bytes: if offline { 0 } else { total },
        free_bytes: if offline { 0 } else { free },
        offline,
        unc_target: None,
    }
}

fn remote_unc_for_root(letter: &str) -> Option<String> {
    let local = letter.trim_end_matches('\\');
    let local_wide = wide_null(local);
    unsafe {
        let mut size: u32 = 1024;
        for _ in 0..2 {
            let mut buf = vec![0u16; size as usize];
            let mut len = size;
            let err: WIN32_ERROR = WNetGetConnectionW(
                PCWSTR(local_wide.as_ptr()),
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            if err.0 == 0 {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                return Some(String::from_utf16_lossy(&buf[..end]));
            }
            if err == ERROR_MORE_DATA && len as usize > size as usize {
                size = len.saturating_add(4);
                continue;
            }
            return None;
        }
    }
    None
}

fn probe_drive_sync(root: &str, letter: &str, drive_type: u32) -> DriveInfo {
    if drive_type != DRIVE_REMOTE {
        return probe_local_sync(root, letter, drive_type);
    }
    let unc = remote_unc_for_root(letter);
    let mut info = probe_local_sync(root, letter, drive_type);
    if let Some(u) = &unc {
        if !u.is_empty() && info.label == "网络驱动器" {
            info.label = u
                .trim_start_matches('\\')
                .split('\\')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(u)
                .to_string();
        }
    }
    info.unc_target = unc;
    info
}

fn placeholder_drive(root: &str, letter: &str, drive_type: u32) -> DriveInfo {
    DriveInfo {
        path: root.to_string(),
        letter: letter.to_string(),
        label: fallback_label(drive_type).to_string(),
        drive_type: kind_name(drive_type).to_string(),
        total_bytes: 0,
        free_bytes: 0,
        offline: true,
        unc_target: None,
    }
}

fn probe_semaphore() -> Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| Arc::new(Semaphore::new(4))).clone()
}

pub async fn probe_drive_with_timeout(
    root: String,
    letter: String,
    drive_type: u32,
) -> DriveInfo {
    probe_drive_with_timeout_and(root, letter, drive_type, 1500, |r, l, t| {
        probe_drive_sync(&r, &l, t)
    })
    .await
}

async fn probe_drive_with_timeout_and<F>(
    root: String,
    letter: String,
    drive_type: u32,
    timeout_ms: u64,
    probe_fn: F,
) -> DriveInfo
where
    F: Fn(String, String, u32) -> DriveInfo + Send + 'static,
{
    let fallback_root = root.clone();
    let fallback_letter = letter.clone();
    let fut = async move {
        // Non-network drives (local/removable/optical) NEVER acquire the network
        // semaphore, so hung SMB probes holding all 4 permits cannot starve them.
        if drive_type != DRIVE_REMOTE {
            let job = tokio::task::spawn_blocking(move || probe_fn(root, letter, drive_type));
            return job.await.ok();
        }
        let permit = probe_semaphore().acquire_owned().await.ok()?;
        let job = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            probe_fn(root, letter, drive_type)
        });
        job.await.ok()
    };
    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(Some(info)) => info,
        _ => placeholder_drive(&fallback_root, &fallback_letter, drive_type),
    }
}

#[tauri::command]
pub async fn list_drives() -> AppResult<Vec<DriveInfo>> {
    let raw = tokio::task::spawn_blocking(logical_drives)
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?;
    let mut handles = Vec::with_capacity(raw.len());
    for item in raw {
        handles.push(tokio::spawn(probe_drive_with_timeout(
            item.root,
            item.letter,
            item.drive_type,
        )));
    }
    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        out.push(
            handle
                .await
                .map_err(|e| AppError::join_failed(&e.to_string()))?,
        );
    }
    Ok(out)
}

fn quick_access_sync() -> Vec<QuickAccessItem> {
    let candidates: Vec<(&str, &str, &str, Option<std::path::PathBuf>)> = vec![
        ("desktop", "桌面", "desktop", dirs::desktop_dir()),
        ("downloads", "下载", "download", dirs::download_dir()),
        ("documents", "文档", "document", dirs::document_dir()),
        ("pictures", "图片", "picture", dirs::picture_dir()),
        ("music", "音乐", "music", dirs::audio_dir()),
        ("videos", "视频", "video", dirs::video_dir()),
        ("home", "主目录", "home", dirs::home_dir()),
    ];
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (id, name, icon, maybe_path) in candidates {
        if let Some(p) = maybe_path {
            let clean = clean_display_path(&p.to_string_lossy());
            if clean.is_empty() {
                continue;
            }
            let key = clean.to_lowercase();
            if seen.insert(key) && Path::new(&to_win32_long_path(&clean)).is_dir() {
                out.push(QuickAccessItem {
                    id: id.to_string(),
                    name: name.to_string(),
                    path: clean,
                    icon: icon.to_string(),
                });
            }
        }
    }
    out
}

#[tauri::command]
pub async fn get_quick_access() -> AppResult<Vec<QuickAccessItem>> {
    tokio::task::spawn_blocking(quick_access_sync)
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_kind_mapping_uses_win32_constants() {
        // Guard the Win32 ABI values themselves so a numeric mix-up cannot recur.
        assert_eq!(DRIVE_REMOVABLE, 2);
        assert_eq!(DRIVE_FIXED, 3);
        assert_eq!(DRIVE_REMOTE, 4);
        assert_eq!(DRIVE_CDROM, 5);
        assert_eq!(DRIVE_RAMDISK, 6);

        assert_eq!(kind_name(DRIVE_FIXED), "local");
        assert_eq!(kind_name(DRIVE_REMOTE), "network");
        assert_eq!(kind_name(DRIVE_REMOVABLE), "removable");
        assert_eq!(kind_name(DRIVE_CDROM), "cdrom");
        assert_eq!(kind_name(DRIVE_RAMDISK), "ramdisk");
        assert_eq!(kind_name(0), "unknown");

        assert_eq!(fallback_label(DRIVE_REMOTE), "网络驱动器");
        assert_eq!(fallback_label(DRIVE_FIXED), "本地磁盘");
        assert_eq!(fallback_label(DRIVE_REMOVABLE), "可移动磁盘");
    }

    #[test]
    fn remote_unc_query_only_for_remote_drives() {
        // A local fixed drive letter is not a network connection.
        assert_eq!(remote_unc_for_root("C:"), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn hung_network_probes_never_starve_local_or_removable_drives() {
        // Saturate all 4 network semaphore permits with DRIVE_REMOTE probes that
        // block far longer than the probe timeout (simulating offline SMB shares).
        let mut net_handles = Vec::new();
        for i in 0..8u32 {
            net_handles.push(tokio::spawn(probe_drive_with_timeout_and(
                format!("N:\\drive{i}"),
                format!("N{i}:"),
                DRIVE_REMOTE,
                250,
                |_r, _l, _t| {
                    std::thread::sleep(Duration::from_millis(3000));
                    DriveInfo {
                        path: "slow".into(),
                        letter: "N:".into(),
                        label: "slow".into(),
                        drive_type: "network".into(),
                        total_bytes: 1,
                        free_bytes: 1,
                        offline: false,
                        unc_target: None,
                    }
                },
            )));
        }

        tokio::time::sleep(Duration::from_millis(60)).await;

        // Verify DRIVE_FIXED (3) bypasses the network semaphore and finishes fast.
        let start_fixed = std::time::Instant::now();
        let fixed = probe_drive_with_timeout_and(
            "C:\\".to_string(),
            "C:".to_string(),
            DRIVE_FIXED,
            1000,
            |r, l, _t| DriveInfo {
                path: r,
                letter: l,
                label: "本地磁盘".into(),
                drive_type: kind_name(DRIVE_FIXED).to_string(),
                total_bytes: 100,
                free_bytes: 50,
                offline: false,
                unc_target: None,
            },
        )
        .await;
        let elapsed_fixed = start_fixed.elapsed();
        assert!(!fixed.offline, "DRIVE_FIXED must not be marked offline by SMB saturation");
        assert_eq!(fixed.drive_type, "local");
        assert!(elapsed_fixed < Duration::from_millis(800), "fixed drive starved: {elapsed_fixed:?}");

        // Verify DRIVE_REMOVABLE (2, USB stick) also bypasses the network semaphore.
        let start_rem = std::time::Instant::now();
        let rem = probe_drive_with_timeout_and(
            "U:\\".to_string(),
            "U:".to_string(),
            DRIVE_REMOVABLE,
            1000,
            |r, l, _t| DriveInfo {
                path: r,
                letter: l,
                label: "U盘".into(),
                drive_type: kind_name(DRIVE_REMOVABLE).to_string(),
                total_bytes: 100,
                free_bytes: 50,
                offline: false,
                unc_target: None,
            },
        )
        .await;
        let elapsed_rem = start_rem.elapsed();
        assert!(!rem.offline, "DRIVE_REMOVABLE must not be marked offline by SMB saturation");
        assert_eq!(rem.drive_type, "removable");
        assert!(elapsed_rem < Duration::from_millis(800), "removable drive starved: {elapsed_rem:?}");

        // Real C:\ probe via Win32 GetDriveTypeW must be DRIVE_FIXED and online.
        let c_wide = wide_null("C:\\");
        let real_c_type = unsafe { GetDriveTypeW(PCWSTR(c_wide.as_ptr())) };
        assert_eq!(real_c_type, DRIVE_FIXED);
        let real_c = probe_drive_with_timeout("C:\\".to_string(), "C:".to_string(), real_c_type).await;
        assert!(!real_c.offline, "real system drive C:\\ should be online");
        assert_eq!(real_c.drive_type, "local");

        for h in net_handles {
            let _ = h.await;
        }
    }
}
