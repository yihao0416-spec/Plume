use std::ffi::c_void;
use std::mem::size_of;
use std::sync::Arc;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::HWND;
use windows::core::Interface;
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetDIBits, GetObjectW,
    ReleaseDC, SelectObject, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_FLAGS_AND_ATTRIBUTES,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::System::Registry::{
    RegGetValueW, REG_VALUE_TYPE, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY,
};
use windows::Win32::UI::Controls::IImageList;
use windows::Win32::UI::Shell::{
    AssocQueryStringW, IShellItem, IShellItemImageFactory, SHCreateItemFromParsingName,
    SHGetFileInfoW, SHGetImageList, SHFILEINFOW, ASSOCF_NONE, ASSOCSTR_DEFAULTICON,
    ASSOCSTR_EXECUTABLE, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SMALLICON, SHGFI_SYSICONINDEX,
    SHGFI_USEFILEATTRIBUTES, SHIL_JUMBO, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DestroyIcon, DrawIconEx, GetIconInfo, LoadImageW, PrivateExtractIconsW, DI_NORMAL, HICON,
    ICONINFO, IMAGE_ICON, LR_LOADFROMFILE,
};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::to_wide_null;
use crate::media::cache::ByteSizeLruCache;

pub const ICON_CACHE_MAX_ENTRIES: usize = 512;
pub const ICON_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;

pub struct GdiObjGuard(pub HGDIOBJ);
impl Drop for GdiObjGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
}

struct IconGuard(HICON);
impl Drop for IconGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            unsafe {
                let _ = DestroyIcon(self.0);
            }
        }
    }
}

struct ScreenDcGuard(HDC);
impl Drop for ScreenDcGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            unsafe {
                ReleaseDC(HWND::default(), self.0);
            }
        }
    }
}

struct ComGuard(bool);
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

/// Convert a Win32 `HBITMAP` (and optional monochrome mask `HBITMAP`) into RGBA PNG bytes.
/// Does NOT take ownership of the handles — caller must release them via RAII guards.
pub fn hbitmap_to_png(hbm_color: HBITMAP, hbm_mask: Option<HBITMAP>) -> AppResult<Vec<u8>> {
    let mut bm = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            HGDIOBJ(hbm_color.0),
            size_of::<BITMAP>() as i32,
            Some((&mut bm as *mut BITMAP) as *mut c_void),
        )
    };
    if got == 0 || bm.bmWidth <= 0 || bm.bmHeight == 0 {
        return Err(AppError::internal("获取位图信息失败"));
    }

    let width = bm.bmWidth as usize;
    let height = bm.bmHeight.unsigned_abs() as usize;

    let hdc = unsafe { GetDC(HWND::default()) };
    if hdc.is_invalid() || hdc.0.is_null() {
        return Err(AppError::internal("获取屏幕 DC 失败"));
    }
    let _dc_guard = ScreenDcGuard(hdc);

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut pixels = vec![0u8; width * height * 4];
    let lines = unsafe {
        GetDIBits(
            hdc,
            hbm_color,
            0,
            height as u32,
            Some(pixels.as_mut_ptr() as *mut c_void),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    if lines == 0 {
        return Err(AppError::internal("GetDIBits 读取像素失败"));
    }

    let has_alpha = pixels.chunks_exact(4).any(|px| px[3] != 0);
    if !has_alpha {
        if let Some(mask_bm) = hbm_mask.filter(|m| !m.is_invalid() && !m.0.is_null()) {
            let mut mask_pixels = vec![0u8; width * height * 4];
            let mut mask_bmi = bmi;
            let mask_lines = unsafe {
                GetDIBits(
                    hdc,
                    mask_bm,
                    0,
                    height as u32,
                    Some(mask_pixels.as_mut_ptr() as *mut c_void),
                    &mut mask_bmi,
                    DIB_RGB_COLORS,
                )
            };
            if mask_lines > 0 {
                for (px, mpx) in pixels.chunks_exact_mut(4).zip(mask_pixels.chunks_exact(4)) {
                    px[3] = if mpx[0] == 0 { 255 } else { 0 };
                }
            } else {
                for px in pixels.chunks_exact_mut(4) {
                    px[3] = 255;
                }
            }
        } else {
            for px in pixels.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }
    }

    let alpha_used = has_alpha || hbm_mask.is_some();
    bgra_to_rgba_straight(&mut pixels, alpha_used);
    encode_rgba_png(width as u32, height as u32, &pixels)
}

/// Unpremultiplies PARGB pixels and converts BGRA -> RGBA.
pub(crate) fn bgra_to_rgba_straight(pixels: &mut [u8], has_alpha_channel: bool) {
    for px in pixels.chunks_exact_mut(4) {
        if has_alpha_channel {
            let a = px[3] as u32;
            if a == 0 {
                px[0] = 0;
                px[1] = 0;
                px[2] = 0;
            } else if a < 255 {
                let b = px[0] as u32;
                let g = px[1] as u32;
                let r = px[2] as u32;
                px[0] = ((b * 255 + a / 2) / a).min(255) as u8;
                px[1] = ((g * 255 + a / 2) / a).min(255) as u8;
                px[2] = ((r * 255 + a / 2) / a).min(255) as u8;
            }
        }
        px.swap(0, 2);
    }
}

fn encode_rgba_png(width: u32, height: u32, rgba: &[u8]) -> AppResult<Vec<u8>> {
    let mut out = Vec::with_capacity((width * height) as usize);
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| AppError::internal(format!("PNG 编码头写入失败: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| AppError::internal(format!("PNG 像素写入失败: {e}")))?;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Pure parsers (unit-testable without Win32)
// ---------------------------------------------------------------------------

/// Parse a shell `DefaultIcon` registry string like `"C:\icons\app.exe,-213"` or
/// `"C:\app\icon.ico"` or `"%SystemRoot%\system32\shell32.dll,3"` into `(expanded_path, resource_index)`.
pub(crate) fn parse_default_icon_location(raw: &str) -> (String, i32) {
    let trimmed = raw.trim().trim_matches('"').to_string();
    if trimmed.is_empty() || trimmed.contains("%1") {
        return (String::new(), 0);
    }
    let expanded = expand_env_vars(&trimmed);
    let t = expanded.trim();
    if let Some(comma) = t.rfind(',') {
        let tail = t[comma + 1..].trim().trim_matches('"').to_string();
        if let Ok(idx) = tail.parse::<i32>() {
            let file = t[..comma].trim().trim_matches('"').to_string();
            let res_idx = if idx < 0 { idx.saturating_neg() } else { idx };
            return (file, res_idx);
        }
    }
    (t.trim_matches('"').to_string(), 0)
}

fn expand_env_vars(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let src = to_wide_null(input);
    let mut buf = vec![0u16; 2048];
    let n = unsafe { ExpandEnvironmentStringsW(PCWSTR(src.as_ptr()), Some(&mut buf)) };
    if n > 0 && (n as usize) <= buf.len() {
        String::from_utf16_lossy(&buf[..(n as usize).saturating_sub(1)])
    } else {
        input.to_string()
    }
}

fn read_reg_sz(root: HKEY, subkey: &str, value: Option<&str>) -> Option<String> {
    let sub_w = to_wide_null(subkey);
    let val_w: Option<Vec<u16>> = value.map(to_wide_null);
    let val_ptr = match &val_w {
        Some(v) => PCWSTR(v.as_ptr()),
        None => PCWSTR::null(),
    };
    let mut ty = REG_VALUE_TYPE::default();
    let mut cb = 0u32;
    let rc1 = unsafe {
        RegGetValueW(
            root,
            PCWSTR(sub_w.as_ptr()),
            val_ptr,
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            Some(&mut ty),
            None,
            Some(&mut cb),
        )
    };
    if rc1.0 != 0 || cb < 2 || cb > 16384 {
        return None;
    }
    let mut buf = vec![0u16; (cb as usize) / 2 + 2];
    let mut cb_actual = (buf.len() * 2) as u32;
    let rc2 = unsafe {
        RegGetValueW(
            root,
            PCWSTR(sub_w.as_ptr()),
            val_ptr,
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            Some(&mut ty),
            Some(buf.as_mut_ptr() as *mut c_void),
            Some(&mut cb_actual),
        )
    };
    if rc2.0 != 0 {
        return None;
    }
    let len = (cb_actual as usize) / 2;
    let slice = &buf[..len.min(buf.len())];
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

fn query_assoc_string(key: &str, assoc: windows::Win32::UI::Shell::ASSOCSTR) -> Option<String> {
    let mut buf = vec![0u16; 1024];
    let mut cch = buf.len() as u32;
    let kw = to_wide_null(key);
    let hr = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            assoc,
            PCWSTR(kw.as_ptr()),
            PCWSTR::null(),
            PWSTR(buf.as_mut_ptr()),
            &mut cch,
        )
    };
    if hr.is_ok() {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(cch as usize).min(buf.len());
        let s = String::from_utf16_lossy(&buf[..len]).trim().to_string();
        if !s.is_empty() && !s.contains("%1") {
            return Some(s);
        }
    }
    None
}

/// Resolve the DefaultIcon registry string for an extension (e.g. `"zip"` or `"Folder"`).
/// Honors UserChoice override first, then ProgId DefaultIcon, `Applications\foo.exe` shell command,
/// and AssocQueryStringW / executable fallback.
pub(crate) fn default_icon_registry_string(norm_key: &str) -> Option<String> {
    if is_folder_key(norm_key) {
        if let Some(s) = read_reg_sz(HKEY_CLASSES_ROOT, r"Folder\DefaultIcon", None) {
            return Some(s);
        }
        return query_assoc_string("Folder", ASSOCSTR_DEFAULTICON);
    }
    let ext = format!(".{}", norm_key.trim_start_matches('.'));
    let uc_sub = format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{}\UserChoice",
        ext.to_ascii_lowercase()
    );
    if let Some(progid) = read_reg_sz(HKEY_CURRENT_USER, &uc_sub, Some("ProgId")) {
        if let Some(loc) = read_reg_sz(HKEY_CLASSES_ROOT, &format!(r"{progid}\DefaultIcon"), None) {
            return Some(loc);
        }
        if let Some(cmd) = read_reg_sz(HKEY_CLASSES_ROOT, &format!(r"{progid}\shell\open\command"), None) {
            if let Some(exe) = extract_exe_from_command(&cmd) {
                return Some(format!("{exe},0"));
            }
        }
    }

    if let Some(s) = query_assoc_string(&ext, ASSOCSTR_DEFAULTICON) {
        return Some(s);
    }

    if let Some(progid) = read_reg_sz(HKEY_CLASSES_ROOT, &ext, None) {
        if let Some(loc) = read_reg_sz(HKEY_CLASSES_ROOT, &format!(r"{progid}\DefaultIcon"), None) {
            return Some(loc);
        }
    }
    if let Some(exe) = query_assoc_string(&ext, ASSOCSTR_EXECUTABLE) {
        let (path, _) = parse_default_icon_location(&exe);
        if !path.is_empty() {
            return Some(format!("{path},0"));
        }
    }
    None
}

fn extract_exe_from_command(cmd: &str) -> Option<String> {
    let t = cmd.trim();
    if t.starts_with('"') {
        let end = t[1..].find('"')?;
        return Some(t[1..1 + end].to_string());
    }
    let lower = t.to_ascii_lowercase();
    if let Some(pos) = lower.find(".exe") {
        return Some(t[..pos + 4].to_string());
    }
    t.split_whitespace().next().map(|s| s.to_string())
}

// ---------------------------------------------------------------------------
// Icon extraction
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub fn get_icon_png_at_size(
    cache: &ByteSizeLruCache<String>,
    ext_or_kind: &str,
    size_px: u32,
) -> AppResult<Arc<Vec<u8>>> {
    get_icon_png_with_path(cache, ext_or_kind, None, size_px)
}

/// Fetch an icon PNG at exact pixel size (`16..=256`).
///
/// Strategy:
/// - Small sizes (<=32px): fast `SHGetFileInfoW` with `SHGFI_USEFILEATTRIBUTES`, validated
///   against tiny-center placeholders, with `DefaultIcon` fallback.
/// - Large sizes (>32px) with a real `path`: Explorer-native `IShellItemImageFactory`
///   `SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK` (yellow zipper for `.zip`, purple RAR, Office, etc.),
///   rejecting broken cache entries that render a tiny 32px icon in a large canvas.
/// - Otherwise: `DefaultIcon` resource via `PrivateExtractIconsW` (multi-size native icon),
///   then `SHIL_JUMBO` `IImageList::GetIcon` + `DrawIconEx` last resort.
/// All scaled icons are resampled in premultiplied alpha space to avoid dark halos.
pub fn get_icon_png_with_path(
    cache: &ByteSizeLruCache<String>,
    ext_or_kind: &str,
    item_path: Option<&str>,
    size_px: u32,
) -> AppResult<Arc<Vec<u8>>> {
    let req = size_px.clamp(16, 256);
    let norm = normalize_icon_key(ext_or_kind);

    // Cache by extension (plus filename for executables / shortcuts whose icons vary by file).
    let include_path_in_key = matches!(norm.as_str(), "exe" | "lnk" | "ico" | "msc" | "cpl");
    let path_suffix = if include_path_in_key {
        item_path
            .map(|p| {
                let low = p.to_ascii_lowercase();
                let mut h: u64 = 0xcbf29ce484222325;
                for b in low.bytes() {
                    h ^= b as u64;
                    h = h.wrapping_mul(0x100000001b3);
                }
                format!("@{h:016x}")
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    let key = format!("{norm}{path_suffix}@px{req}");
    if let Some(hit) = cache.get(&key) {
        return Ok(hit);
    }

    let valid_path = item_path.filter(|p| {
        let t = p.trim();
        !t.is_empty() && std::path::Path::new(t).exists()
    });

    let com_initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
    let _com_guard = ComGuard(com_initialized);

    let raw_png = extract_icon_pipeline(&norm, valid_path, req)
        .or_else(|_| extract_shil_jumbo_fallback(&norm, req))
        .or_else(|_| extract_small_or_large_32(&norm, 32))?;
    // Balance excessive transparent margins on large icons (e.g. zip folder icons have ~22%
    // empty space at the bottom). Only trims one-sided padding > 18% of canvas size.
    let png_bytes = if req >= 64 {
        trim_large_icon_margins(&raw_png, req).unwrap_or(raw_png)
    } else {
        raw_png
    };

    let arc = Arc::new(png_bytes);
    cache.insert(key, Arc::clone(&arc));
    Ok(arc)
}

fn normalize_icon_key(ext_or_kind: &str) -> String {
    let t = ext_or_kind.trim();
    if is_folder_key(&t.to_ascii_lowercase()) {
        return "__dir__".to_string();
    }
    let s = t.trim_start_matches('.').to_ascii_lowercase();
    if s.is_empty() {
        "__file__".to_string()
    } else {
        s
    }
}

fn is_folder_key(norm: &str) -> bool {
    matches!(norm, "__folder__" | "__dir__" | "folder" | "dir")
}

fn icon_name_and_attrs(norm: &str) -> (String, FILE_FLAGS_AND_ATTRIBUTES) {
    if norm == "__dir__" {
        ("folder".to_string(), FILE_ATTRIBUTE_DIRECTORY)
    } else if norm == "__file__" {
        ("file".to_string(), FILE_ATTRIBUTE_NORMAL)
    } else {
        (format!("file.{norm}"), FILE_ATTRIBUTE_NORMAL)
    }
}

fn count_visible_pixels(rgba: &[u8]) -> usize {
    rgba.chunks_exact(4).filter(|px| px[3] > 40).count()
}

/// Returns `(min_x, min_y, max_x, max_y, visible_count)` of pixels with alpha > 32.
pub(crate) fn content_bbox(rgba: &[u8], w: u32, h: u32) -> Option<(u32, u32, u32, u32, usize)> {
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut count = 0usize;
    for y in 0..h {
        for x in 0..w {
            let idx = ((y * w + x) * 4 + 3) as usize;
            if rgba.get(idx).copied().unwrap_or(0) > 32 {
                count += 1;
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }
            }
        }
    }
    if count == 0 { None } else { Some((min_x, min_y, max_x, max_y, count)) }
}

/// Rejects Shell cache glitches that draw a tiny ~16/32px icon in the middle of a 128/256px canvas.
pub(crate) fn is_well_filled_icon(rgba: &[u8], w: u32, h: u32) -> bool {
    let Some((min_x, min_y, max_x, max_y, count)) = content_bbox(rgba, w, h) else {
        return false;
    };
    let bw = max_x.saturating_sub(min_x) + 1;
    let bh = max_y.saturating_sub(min_y) + 1;
    let min_dim = (w.min(h) as f32 * 0.32) as u32;
    bw >= min_dim.max(4)
        && bh >= min_dim.max(4)
        && count >= ((w * h) / 24) as usize
}


fn trim_large_icon_margins(raw_png: &[u8], req: u32) -> Option<Vec<u8>> {
    let (w, h, rgba) = decode_png_to_rgba(raw_png).ok()?;
    let (_, _, _, _, _) = content_bbox(&rgba, w, h)?;
    let (min_x, min_y, max_x, max_y, _) = content_bbox(&rgba, w, h)?;
    let max_margin = (w as f32 * 0.18) as u32;
    let top = min_y;
    let bottom = h.saturating_sub(max_y + 1);
    let left = min_x;
    let right = w.saturating_sub(max_x + 1);
    if top <= max_margin && bottom <= max_margin && left <= max_margin && right <= max_margin {
        return None;
    }
    // Use uniform symmetric padding around the largest content dimension so icons never look lopsided.
    let bw = max_x - min_x + 1;
    let bh = max_y - min_y + 1;
    let content_max = bw.max(bh);
    let pad = ((req as f32) * 0.06).round().max(2.0) as u32;
    let side = (content_max + pad * 2).min(w);
    let cx = (min_x + max_x) / 2;
    let cy = (min_y + max_y) / 2;
    let mut x0 = cx.saturating_sub(side / 2);
    let mut y0 = cy.saturating_sub(side / 2);
    if x0 + side > w { x0 = w - side; }
    if y0 + side > h { y0 = h - side; }
    let scaled = crate::media::icon::crop_rgba_square(&rgba, w, h, x0, y0, side, req);
    encode_rgba_png(req, req, &scaled).ok()
}

pub(crate) fn crop_rgba_square(
    rgba: &[u8],
    w: u32,
    h: u32,
    x0: u32,
    y0: u32,
    side: u32,
    out_size: u32,
) -> Vec<u8> {
    let mut sub = vec![0u8; (side * side * 4) as usize];
    for y in 0..side {
        for x in 0..side {
            let sx = (x0 + x).min(w - 1);
            let sy = (y0 + y).min(h - 1);
            let si = ((sy * w + sx) * 4) as usize;
            let di = ((y * side + x) * 4) as usize;
            sub[di..di + 4].copy_from_slice(&rgba[si..si + 4]);
        }
    }
    resize_rgba_premultiplied(&sub, side, side, out_size, out_size)
}

fn extract_icon_pipeline(norm: &str, valid_path: Option<&str>, req: u32) -> AppResult<Vec<u8>> {
    if req <= 32 {
        if let Ok(png) = extract_small_or_large_32(norm, req) {
            return Ok(png);
        }
        if let Ok(png) = extract_from_default_icon(norm, req) {
            return Ok(png);
        }
        if let Some(p) = valid_path {
            if let Ok(png) = extract_via_shell_item_icon(Some(p), req) {
                return Ok(png);
            }
        }
        return extract_from_default_icon("__file__", req);
    }

    // Large icon (>32px): prefer Explorer's native SIIGBF_ICONONLY on real paths.
    if let Some(p) = valid_path {
        if let Ok(png) = extract_via_shell_item_icon(Some(p), req) {
            return Ok(png);
        }
    }

    // Next, high-res DefaultIcon resource extraction (PrivateExtractIconsW / LoadImageW).
    if let Ok(png) = extract_from_default_icon(norm, req) {
        return Ok(png);
    }

    // Fallback: SIIGBF_ICONONLY (for folder dummy key if default icon failed) then SHIL_JUMBO GetIcon.
    if let Ok(png) = extract_via_shell_item_icon(None, req) {
        return Ok(png);
    }
    extract_shil_jumbo_fallback(norm, req)
}

/// Uses `IShellItemImageFactory::GetImage` with `SIIGBF_ICONONLY` (Explorer's large-icon API).
/// For a real path we first request exact size, then 256px, and downsample in premultiplied alpha
/// space when Shell only provides a larger icon.
fn extract_via_shell_item_icon(item_path: Option<&str>, req: u32) -> AppResult<Vec<u8>> {
    let target_path = match item_path {
        Some(p) => p.to_string(),
        None => {
            // Resolve a dummy parsing name from known folder (Desktop) child or HKCR\Folder shell.
            // Only used for generic folder icons; extensions without `item_path` use DefaultIcon.
            return extract_folder_icon_via_shell(req);
        }
    };
    let wide = to_wide_null(&target_path);
    let item: IShellItem = unsafe { SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None) }
        .map_err(|e| AppError::io(format!("SHCreateItemFromParsingName 失败: {e}")))?;
    let factory: IShellItemImageFactory = item
        .cast()
        .map_err(|e| AppError::internal(format!("IShellItemImageFactory 转换失败: {e}")))?;

    let mut last_err = String::new();
    for (fetch_size, flags) in [
        (req, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK),
        (req, SIIGBF_ICONONLY),
        (256u32, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK),
        (128u32, SIIGBF_ICONONLY),
    ] {
        let sz = SIZE { cx: fetch_size as i32, cy: fetch_size as i32 };
        match unsafe { factory.GetImage(sz, flags) } {
            Ok(hbm) => {
                let _bm_guard = GdiObjGuard(HGDIOBJ(hbm.0));
                let png = hbitmap_to_png(hbm, None)?;
                let (w, h, rgba) = decode_png_to_rgba(&png)?;
                if is_well_filled_icon(&rgba, w, h) {
                    if w == req && h == req {
                        return Ok(png);
                    }
                    let scaled = resize_rgba_premultiplied(&rgba, w, h, req, req);
                    return encode_rgba_png(req, req, &scaled);
                }
            }
            Err(e) => {
                last_err = e.message();
            }
        }
    }
    Err(AppError::internal(format!("Shell 大图标不可用: {last_err}")))
}

fn extract_folder_icon_via_shell(req: u32) -> AppResult<Vec<u8>> {
    let desktop = std::env::var("USERPROFILE")
        .ok()
        .map(|p| format!("{p}\\Desktop"))
        .unwrap_or_else(|| r"C:\Users\Public\Desktop".to_string());
    let wide = to_wide_null(&desktop);
    let item: IShellItem = unsafe { SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None) }
        .map_err(|e| AppError::io(format!("Desktop 解析失败: {e}")))?;
    let factory: IShellItemImageFactory = item
        .cast()
        .map_err(|e| AppError::internal(format!("IShellItemImageFactory 转换失败: {e}")))?;
    let sz = SIZE { cx: req as i32, cy: req as i32 };
    let hbm = unsafe { factory.GetImage(sz, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK) }
        .map_err(|e| AppError::io(format!("文件夹图标提取失败: {e}")))?;
    let _bm_guard = GdiObjGuard(HGDIOBJ(hbm.0));
    hbitmap_to_png(hbm, None)
}

fn decode_png_to_rgba(png: &[u8]) -> AppResult<(u32, u32, Vec<u8>)> {
    let decoder = png::Decoder::new(png);
    let mut reader = decoder
        .read_info()
        .map_err(|e| AppError::internal(format!("PNG 读取失败: {e}")))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| AppError::internal(format!("PNG 解码失败: {e}")))?;
    buf.truncate(info.buffer_size());
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(AppError::internal("PNG 非 RGBA8 格式"));
    }
    Ok((info.width, info.height, buf))
}

/// High-quality premultiplied-alpha bilinear resampler (avoids GDI StretchBlt alpha loss/black fringes).
pub(crate) fn resize_rgba_premultiplied(
    src: &[u8],
    sw: u32,
    sh: u32,
    dw: u32,
    dh: u32,
) -> Vec<u8> {
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 {
        return Vec::new();
    }
    if sw == dw && sh == dh {
        return src.to_vec();
    }
    let mut out = vec![0u8; (dw * dh * 4) as usize];
    let scale_x = sw as f32 / dw as f32;
    let scale_y = sh as f32 / dh as f32;

    for dy in 0..dh {
        let fy = (dy as f32 + 0.5) * scale_y - 0.5;
        let y0 = fy.floor().max(0.0) as u32;
        let y1 = (y0 + 1).min(sh - 1);
        let wy = (fy - y0 as f32).clamp(0.0, 1.0);
        for dx in 0..dw {
            let fx = (dx as f32 + 0.5) * scale_x - 0.5;
            let x0 = fx.floor().max(0.0) as u32;
            let x1 = (x0 + 1).min(sw - 1);
            let wx = (fx - x0 as f32).clamp(0.0, 1.0);

            let mut premul = [0f32; 4];
            for (ox, oy, w) in [
                (x0, y0, (1.0 - wx) * (1.0 - wy)),
                (x1, y0, wx * (1.0 - wy)),
                (x0, y1, (1.0 - wx) * wy),
                (x1, y1, wx * wy),
            ] {
                let i = ((oy * sw + ox) * 4) as usize;
                let a = src[i + 3] as f32 / 255.0;
                premul[0] += src[i] as f32 * a * w;
                premul[1] += src[i + 1] as f32 * a * w;
                premul[2] += src[i + 2] as f32 * a * w;
                premul[3] += src[i + 3] as f32 * w;
            }
            let o = ((dy * dw + dx) * 4) as usize;
            let alpha = premul[3] / 255.0;
            if alpha > 0.0001 {
                for c in 0..3 {
                    out[o + c] = (premul[c] / alpha).round().clamp(0.0, 255.0) as u8;
                }
            }
            out[o + 3] = premul[3].round().clamp(0.0, 255.0) as u8;
        }
    }
    out
}

fn extract_from_default_icon(norm: &str, req: u32) -> AppResult<Vec<u8>> {
    let loc = default_icon_registry_string(norm)
        .ok_or_else(|| AppError::internal("未找到 DefaultIcon 注册表位置"))?;
    let (file_path, idx) = parse_default_icon_location(&loc);
    if file_path.is_empty() || !std::path::Path::new(&file_path).exists() {
        return Err(AppError::internal(format!("DefaultIcon 文件不存在: {file_path}")));
    }

    if req <= 24 {
        if let Ok(png) = extract_via_loadimage(&file_path, req) {
            return Ok(png);
        }
    }

    // PrivateExtractIconsW expects path relative to module dir; "\\?\\" verbatim prefixes
    // are not accepted by it, so use the plain normalized Win32 path here.
    let clean_path = crate::fs_engine::path_utils::normalize_display_path(&file_path);
    if clean_path.encode_utf16().count() >= 259 {
        return extract_via_loadimage(&clean_path, req);
    }
    let mut fw = [0u16; 260];
    for (i, ch) in clean_path.encode_utf16().enumerate() {
        fw[i] = ch;
    }

    // Extract exact requested size first.
    let mut phicon: [HICON; 1] = [HICON::default()];
    let count = unsafe {
        PrivateExtractIconsW(&fw, idx, req as i32, req as i32, Some(&mut phicon), None, 0)
    };
    if count > 0 && !phicon[0].is_invalid() && !phicon[0].0.is_null() {
        let guard = IconGuard(phicon[0]);
        let (rgba, _) = draw_hicon_to_rgba(guard.0, req as i32, req as i32)?;
        if is_well_filled_icon(&rgba, req, req) {
            return encode_rgba_png(req, req, &rgba);
        }
    }

    // Fallback to .ico native loader, then 256px resource resample.
    if let Ok(png) = extract_via_loadimage(&clean_path, req) {
        return Ok(png);
    }

    let mut phicon2: [HICON; 1] = [HICON::default()];
    let n2 = unsafe {
        PrivateExtractIconsW(&fw, idx, 256, 256, Some(&mut phicon2), None, 0)
    };
    if n2 > 0 && !phicon2[0].is_invalid() && !phicon2[0].0.is_null() {
        let guard = IconGuard(phicon2[0]);
        let (rgba, _) = draw_hicon_to_rgba(guard.0, 256, 256)?;
        if count_visible_pixels(&rgba) > 64 {
            let scaled = resize_rgba_premultiplied(&rgba, 256, 256, req, req);
            return encode_rgba_png(req, req, &scaled);
        }
    }

    Err(AppError::internal("PrivateExtractIconsW 未提取到有效满幅图标"))
}

/// Draw `hicon` at `(w, h)` into a transparent 32bpp DIB and return straight RGBA bytes.
fn draw_hicon_to_rgba(hicon: HICON, w: i32, h: i32) -> AppResult<(Vec<u8>, usize)> {
    unsafe {
        let hdc_screen = GetDC(HWND::default());
        if hdc_screen.is_invalid() || hdc_screen.0.is_null() {
            return Err(AppError::internal("获取屏幕 DC 失败"));
        }
        let _screen_guard = ScreenDcGuard(hdc_screen);
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        if hdc_mem.is_invalid() || hdc_mem.0.is_null() {
            return Err(AppError::internal("创建内存 DC 失败"));
        }
        struct MemDcGuard(HDC);
        impl Drop for MemDcGuard {
            fn drop(&mut self) {
                unsafe { let _ = DeleteDC(self.0); }
            }
        }
        let _mem_guard = MemDcGuard(hdc_mem);

        let bmi = topdown_bmi(w, h);
        let mut bits = std::ptr::null_mut();
        let hbm = match CreateDIBSection(hdc_mem, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(hb) => hb,
            Err(e) => {
                return Err(AppError::internal(format!("创建 DIB 失败: {e}")));
            }
        };
        let old = SelectObject(hdc_mem, HGDIOBJ(hbm.0));
        if !bits.is_null() {
            std::ptr::write_bytes(bits as *mut u8, 0, (w * h * 4) as usize);
        }
        let draw_res = DrawIconEx(hdc_mem, 0, 0, hicon, w, h, 0, None, DI_NORMAL);
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        let mut read_bmi = topdown_bmi(w, h);
        GetDIBits(
            hdc_mem,
            hbm,
            0,
            h as u32,
            Some(bgra.as_mut_ptr() as *mut c_void),
            &mut read_bmi,
            DIB_RGB_COLORS,
        );
        SelectObject(hdc_mem, old);
        let _ = DeleteObject(HGDIOBJ(hbm.0));
        draw_res.map_err(|e| AppError::internal(format!("DrawIconEx 失败: {e}")))?;

        let has_alpha = bgra.chunks_exact(4).any(|p| p[3] != 0);
        bgra_to_rgba_straight(&mut bgra, has_alpha);
        let visible = count_visible_pixels(&bgra);
        Ok((bgra, visible))
    }
}

fn extract_via_loadimage(file_path: &str, req: u32) -> AppResult<Vec<u8>> {
    let wide = to_wide_null(file_path);
    for target in [req as i32, 256, 128, 64] {
        if let Ok(handle) = unsafe {
            LoadImageW(None, PCWSTR(wide.as_ptr()), IMAGE_ICON, target, target, LR_LOADFROMFILE)
        } {
            let hicon = HICON(handle.0);
            if !hicon.is_invalid() && !hicon.0.is_null() {
                let _guard = IconGuard(hicon);
                let (rgba, _) = draw_hicon_to_rgba(hicon, target, target)?;
                if count_visible_pixels(&rgba) > 16 {
                    let scaled = resize_rgba_premultiplied(&rgba, target as u32, target as u32, req, req);
                    return encode_rgba_png(req, req, &scaled);
                }
            }
        }
    }
    Err(AppError::internal("LoadImageW 加载图标失败"))
}

fn topdown_bmi(w: i32, h: i32) -> BITMAPINFO {
    BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    }
}

fn extract_small_or_large_32(norm: &str, req: u32) -> AppResult<Vec<u8>> {
    let (dummy_name, attrs) = icon_name_and_attrs(norm);
    let wide = to_wide_null(&dummy_name);
    let mut shfi = SHFILEINFOW::default();
    let size_flag = if req <= 16 { SHGFI_SMALLICON } else { SHGFI_LARGEICON };
    let flags = SHGFI_USEFILEATTRIBUTES | SHGFI_ICON | size_flag;

    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attrs,
            Some(&mut shfi),
            size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    if res == 0 || shfi.hIcon.is_invalid() || shfi.hIcon.0.is_null() {
        return Err(AppError::internal(format!("获取图标失败: {norm}")));
    }
    let _icon_guard = IconGuard(shfi.hIcon);

    let mut icon_info = ICONINFO::default();
    unsafe { GetIconInfo(shfi.hIcon, &mut icon_info) }
        .map_err(|e| AppError::internal(format!("GetIconInfo 失败: {e}")))?;
    let _color_guard = GdiObjGuard(HGDIOBJ(icon_info.hbmColor.0));
    let _mask_guard = GdiObjGuard(HGDIOBJ(icon_info.hbmMask.0));

    if !icon_info.hbmColor.is_invalid() && !icon_info.hbmColor.0.is_null() {
        let mut png_bytes = hbitmap_to_png(icon_info.hbmColor, Some(icon_info.hbmMask))?;
        if let Ok((w, h, rgba)) = decode_png_to_rgba(&png_bytes) {
            // If a 32px icon bitmap contains a tiny centered sub-icon (cache glitch), reject.
            if w == 32 && h == 32 && !is_well_filled_icon(&rgba, w, h) {
                return Err(AppError::internal("图标缓存返回小图标占位"));
            }
            if w != req || h != req {
                let scaled = resize_rgba_premultiplied(&rgba, w, h, req, req);
                png_bytes = encode_rgba_png(req, req, &scaled)?;
            }
        }
        return Ok(png_bytes);
    }
    Err(AppError::internal("图标缺少彩色位图"))
}

fn extract_shil_jumbo_fallback(norm: &str, req: u32) -> AppResult<Vec<u8>> {
    let (dummy_name, attrs) = icon_name_and_attrs(norm);
    let wide = to_wide_null(&dummy_name);
    let mut shfi = SHFILEINFOW::default();
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attrs,
            Some(&mut shfi),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_USEFILEATTRIBUTES | SHGFI_ICON | SHGFI_SYSICONINDEX,
        )
    };
    if res == 0 || shfi.iIcon < 0 {
        return Err(AppError::internal("SHGetFileInfoW 未返回有效图标索引"));
    }
    if !shfi.hIcon.0.is_null() {
        let _ = unsafe { DestroyIcon(shfi.hIcon) };
    }
    let il: IImageList = unsafe { SHGetImageList(SHIL_JUMBO as i32) }
        .map_err(|e| AppError::internal(format!("SHGetImageList 失败: {e}")))?;
    let hicon: HICON = unsafe { il.GetIcon(shfi.iIcon, 1 /* ILD_TRANSPARENT */) }
        .map_err(|e| AppError::internal(format!("IImageList::GetIcon 失败: {e}")))?;
    let _guard = IconGuard(hicon);
    let (rgba, _) = draw_hicon_to_rgba(hicon, 256, 256)?;
    if !is_well_filled_icon(&rgba, 256, 256) {
        return Err(AppError::internal("JUMBO 图标内容过小"));
    }
    let scaled = resize_rgba_premultiplied(&rgba, 256, 256, req, req);
    encode_rgba_png(req, req, &scaled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpremultiply_restores_partial_alpha_colors_and_clears_transparent_rgb() {
        let mut px = vec![
            50, 100, 200, 255,
            25, 50, 100, 128,
            80, 90, 100, 0,
            0, 0, 0, 0,
        ];
        bgra_to_rgba_straight(&mut px, true);
        assert_eq!(&px[0..4], &[200, 100, 50, 255]);
        assert!((px[4] as i32 - 199).abs() <= 1);
        assert!((px[5] as i32 - 100).abs() <= 1);
        assert_eq!(px[6], 50);
        assert_eq!(px[7], 128);
        assert_eq!(&px[8..12], &[0, 0, 0, 0]);
        assert_eq!(&px[12..16], &[0, 0, 0, 0]);
    }

    #[test]
    fn opaque_or_non_alpha_bitmap_converts_without_unpremultiplying() {
        let mut px = vec![10, 20, 30, 255, 40, 50, 60, 255];
        bgra_to_rgba_straight(&mut px, false);
        assert_eq!(px, vec![30, 20, 10, 255, 60, 50, 40, 255]);
    }

    #[test]
    fn premultiplied_resize_preserves_transparent_edges_without_dark_fringe() {
        // 2x2 red semi-transparent icon on transparent background.
        let src = vec![
            255, 0, 0, 128,  255, 0, 0, 128,
            255, 0, 0, 128,  255, 0, 0, 128,
        ];
        let out = resize_rgba_premultiplied(&src, 2, 2, 1, 1);
        assert_eq!(out.len(), 4);
        assert_eq!(out[0], 255);
        assert_eq!(out[1], 0);
        assert_eq!(out[2], 0);
        assert!((out[3] as i32 - 128).abs() <= 1);

        // Resize a 64x64 icon with alpha=128 red into 16x16: center must remain pure red, never black.
        let mut big = vec![0u8; 64 * 64 * 4];
        for px in big.chunks_exact_mut(4) {
            px[0] = 220; px[1] = 40; px[2] = 30; px[3] = 128;
        }
        let scaled = resize_rgba_premultiplied(&big, 64, 64, 16, 16);
        assert_eq!(&scaled[(8 * 16 + 8) * 4..(8 * 16 + 8) * 4 + 4], &[220, 40, 30, 128]);
    }

    #[test]
    fn well_filled_icon_rejects_tiny_centered_placeholder() {
        // 256x256 canvas with only a 24x24 center patch: must be rejected.
        let mut canvas = vec![0u8; 256 * 256 * 4];
        for y in 116..140 {
            for x in 116..140 {
                canvas[(y * 256 + x) * 4 + 3] = 255;
            }
        }
        assert!(!is_well_filled_icon(&canvas, 256, 256));
        for px in canvas.chunks_exact_mut(4) { px[3] = 255; }
        assert!(is_well_filled_icon(&canvas, 256, 256));
    }

    #[test]
    fn default_icon_location_parser_handles_paths_indices_and_env() {
        assert_eq!(
            parse_default_icon_location(r"C:\icons\app.ico"),
            ("C:\\icons\\app.ico".to_string(), 0)
        );
        assert_eq!(
            parse_default_icon_location(r#""C:\my icons\app.exe", -12"#),
            ("C:\\my icons\\app.exe".to_string(), 12)
        );
        assert_eq!(
            parse_default_icon_location(r"C:\tools\app,7"),
            ("C:\\tools\\app".to_string(), 7)
        );
        assert_eq!(parse_default_icon_location("%1").0, "");
        assert_eq!(parse_default_icon_location("").0, "");
        let expanded = parse_default_icon_location(r"%SystemRoot%\System32\shell32.dll,3");
        assert_eq!(expanded.1, 3);
        assert!(expanded.0.ends_with(r"\System32\shell32.dll"));
        assert!(!expanded.0.contains("%SystemRoot%"));
    }

    #[test]
    fn high_res_icons_fill_canvas_for_zip_rar_pdf_office_and_fallback_png() {
        let cache: ByteSizeLruCache<String> = ByteSizeLruCache::new(64, 8 * 1024 * 1024);
        // Test real temp files (uses native SIIGBF_ICONONLY path) and extension-only fallback.
        let tmp = tempfile::tempdir().unwrap();
        for kind in ["zip", "rar", "pdf", "docx", "xlsx", "pptx", "txt", "png"] {
            let real_file = tmp.path().join(format!("probe.{kind}"));
            std::fs::write(&real_file, b"icon probe content").unwrap();
            for (label, path_opt) in [
                ("real", Some(real_file.to_string_lossy().to_string())),
                ("ext", None),
            ] {
                for req in [48u32, 160u32, 256u32] {
                    let png = get_icon_png_with_path(
                        &cache,
                        kind,
                        path_opt.as_deref(),
                        req,
                    )
                    .expect("icon extraction must succeed");
                    assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
                    let (w, h, rgba) = decode_png_to_rgba(&png).unwrap();
                    assert_eq!((w, h), (req, req));
                    let filled = is_well_filled_icon(&rgba, w, h);
                    assert!(
                        filled,
                        "icon {kind} ({label}) @{req} not well filled (bbox {:?})",
                        content_bbox(&rgba, w, h)
                    );
                }
            }
        }
        // Folder icon large via real path and via DefaultIcon.
        let dir_path = tmp.path().to_string_lossy().to_string();
        for path_opt in [Some(dir_path.as_str()), None] {
            let png = get_icon_png_with_path(&cache, "__dir__", path_opt, 160).unwrap();
            let (w, h, rgba) = decode_png_to_rgba(&png).unwrap();
            assert!(is_well_filled_icon(&rgba, w, h));
        }
        // Native Explorer zip icon on a real .zip path is the yellow zipper folder (p2 parity).
        let zip_real = tmp.path().join("p2_style_test.zip");
        std::fs::write(&zip_real, b"PK\x05\x06").unwrap();
        let zip_png = get_icon_png_with_path(
            &cache,
            "zip",
            Some(&zip_real.to_string_lossy()),
            160,
        )
        .unwrap();
        let (_, _, zrgba) = decode_png_to_rgba(&zip_png).unwrap();
        let mut warm_px = 0usize;
        for px in zrgba.chunks_exact(4) {
            if px[3] > 200 && px[0] > 190 && px[1] > 140 && px[2] < 160 {
                warm_px += 1;
            }
        }
        assert!(
            warm_px > (160 * 160 / 10) as usize,
            "expected warm yellow zipper folder pixels for .zip icon, got {warm_px}"
        );

        // PNG fallback (which Shell cache often renders as a tiny centered icon) is full-size HD icon.
        let png_probe = tmp.path().join("pic_full_check.png");
        std::fs::write(&png_probe, b"not-a-png-so-thumb-not-needed-for-icon").unwrap();
        let png_icon = get_icon_png_with_path(&cache, "png", Some(&png_probe.to_string_lossy()), 192).unwrap();
        let (w, h, prgba) = decode_png_to_rgba(&png_icon).unwrap();
        assert_eq!((w, h), (192, 192));
        assert!(is_well_filled_icon(&prgba, w, h));

        let a = get_icon_png_with_path(&cache, "pdf", None, 160).unwrap();
        let b = get_icon_png_with_path(&cache, "pdf", None, 160).unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert!(cache.len() <= 64);
        assert!(cache.total_bytes() <= 8 * 1024 * 1024);
    }
}
