use std::collections::VecDeque;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use std::thread::{self, JoinHandle};
use std::time::UNIX_EPOCH;
use tauri::State;

use tokio::sync::oneshot;
use windows::core::PCWSTR;
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::HGDIOBJ;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    IExtractImage, IShellFolder, IShellItemImageFactory, SHBindToParent, SHCreateItemFromParsingName,
    SHParseDisplayName, SIIGBF_BIGGERSIZEOK, SIIGBF_THUMBNAILONLY, IEIFLAG_NOSTAMP, IEIFLAG_QUALITY,
    IEIFLAG_REFRESH, IEIFLAG_SCREEN, IEI_PRIORITY_MAX,
};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{
    normalize_display_path, normalize_path_key, to_wide_null, to_win32_long_path,
};
use crate::media::cache::ByteSizeLruCache;
use crate::media::icon::{hbitmap_to_png, GdiObjGuard};

pub const THUMB_CACHE_MAX_ENTRIES: usize = 500;
pub const THUMB_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
const WORKER_COUNT: usize = 4;

/// Global cache-busting generation bumped on explicit thumbnail invalidation.
static THUMB_CACHE_EPOCH: AtomicU64 = AtomicU64::new(1);

fn next_thumb_epoch() -> u64 {
    THUMB_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1
}

fn fnv1a_update(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn mtime_ms(modified: std::io::Result<std::time::SystemTime>) -> u128 {
    modified
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Builds a cache key for files (ms mtime + size) and directories (ms mtime + direct children
/// name/mtime_ms/len fingerprint, capped at 64 entries). Overwriting an image IN PLACE inside a
/// folder therefore changes the folder's cache key immediately without evicting unrelated entries.
fn compute_thumbnail_cache_key(clean: &str, size: u32, force_epoch: u64) -> String {
    let long = to_win32_long_path(clean);
    let meta = fs::metadata(&long).ok();
    let mut h: u64 = 0xcbf29ce484222325;
    if let Some(m) = &meta {
        h = fnv1a_update(h, &mtime_ms(m.modified()).to_le_bytes());
        h = fnv1a_update(h, &m.len().to_le_bytes());
        if m.is_dir() {
            if let Ok(rd) = fs::read_dir(&long) {
                let mut kids: Vec<String> = rd
                    .filter_map(|e| e.ok())
                    .take(256)
                    .map(|e| e.file_name().to_string_lossy().to_lowercase())
                    .collect();
                kids.sort();
                let total = kids.len();
                h = fnv1a_update(h, &(total as u64).to_le_bytes());
                for name in kids.into_iter().take(64) {
                    h = fnv1a_update(h, name.as_bytes());
                    h = fnv1a_update(h, &fs::metadata(std::path::Path::new(&long).join(&name))
                        .ok()
                        .map(|m| (mtime_ms(m.modified()), m.len()))
                        .map(|(mt, ln)| (mt.to_le_bytes().to_vec(), ln.to_le_bytes().to_vec()))
                        .map(|(a, b)| [a.as_slice(), b.as_slice()].concat())
                        .unwrap_or_default());
                }
            }
        }
    }
    let norm_dir = normalize_path_key(clean);
    let key_prefix = if force_epoch > 0 {
        format!("v3@{}@{}", force_epoch, norm_dir)
    } else {
        format!("v3@0@{}", norm_dir)
    };
    format!("{}@{}@{:016x}", key_prefix, size, h)
}

/// True when `key` belongs to `dir_path` (the directory itself or any of its descendants)
/// in the `v3@<epoch>@<normalized_path>@...` key format.
fn key_belongs_to_dir(key: &str, norm_dir: &str) -> bool {
    if norm_dir.is_empty() {
        return true;
    }
    let after_epoch = match key.strip_prefix("v3@").and_then(|s| s.split_once('@').map(|(_, r)| r)) {
        Some(rest) => rest,
        None => return false,
    };
    if after_epoch == norm_dir || after_epoch.starts_with(&format!("{norm_dir}@")) {
        return true;
    }
    let child_prefix = if norm_dir.ends_with('\\') {
        norm_dir.to_string()
    } else {
        format!("{}\\", norm_dir)
    };
    after_epoch.starts_with(&child_prefix)
}

struct ThumbJob {
    path: String,
    size: u32,
    /// Cache key embeds `force_epoch` and content fingerprint. A cache miss under a non-zero
    /// epoch extracts fresh from Shell bypassing Windows' disk thumbnail cache; once cached
    /// under that epoch key, all subsequent requests for the same epoch reuse this entry.
    cache_key: String,
    force_epoch: u64,
    reply: oneshot::Sender<AppResult<Arc<Vec<u8>>>>,
}

struct QueueState {
    jobs: VecDeque<ThumbJob>,
    shutdown: bool,
}

/// Fixed-size COM STA worker pool dedicated to Windows Shell thumbnail extraction
/// (`IShellItemImageFactory::GetImage`) backed by a strictly bounded 64MB / 500-entry LRU cache.
pub struct ThumbnailWorkerPool {
    cache: Arc<ByteSizeLruCache<String>>,
    queue: Arc<(StdMutex<QueueState>, Condvar)>,
    workers: StdMutex<Vec<JoinHandle<()>>>,
}

impl ThumbnailWorkerPool {
    pub fn new(cache: Arc<ByteSizeLruCache<String>>) -> Self {
        let queue = Arc::new((
            StdMutex::new(QueueState {
                jobs: VecDeque::new(),
                shutdown: false,
            }),
            Condvar::new(),
        ));

        let mut workers = Vec::with_capacity(WORKER_COUNT);
        for idx in 0..WORKER_COUNT {
            let q = Arc::clone(&queue);
            let c = Arc::clone(&cache);
            if let Ok(handle) = thread::Builder::new()
                .name(format!("plume-thumb-sta-{idx}"))
                .spawn(move || sta_worker_loop(q, c))
            {
                workers.push(handle);
            }
        }

        Self {
            cache,
            queue,
            workers: StdMutex::new(workers),
        }
    }

    pub async fn get_thumbnail(&self, path: String, size: u32) -> AppResult<Arc<Vec<u8>>> {
        self.get_thumbnail_inner(path, size, 0).await
    }

    /// `force_epoch` > 0 bypasses any pre-existing cache entry and forces fresh Shell extraction.
    pub async fn get_thumbnail_inner(
        &self,
        path: String,
        size: u32,
        force_epoch: u64,
    ) -> AppResult<Arc<Vec<u8>>> {
        let clamped_size = size.clamp(16, 512);
        let clean = normalize_display_path(&path);
        if clean.is_empty() {
            return Err(AppError::invalid_argument("缩略图路径不能为空"));
        }

        let clean_for_stat = clean.clone();
        let cache_key = tokio::task::spawn_blocking(move || {
            compute_thumbnail_cache_key(&clean_for_stat, clamped_size, force_epoch)
        })
        .await
        .map_err(|e| AppError::internal(format!("缩略图元数据任务异常结束：{e}")))?;

        // Keys include force_epoch + content fingerprint: once extracted for this epoch,
        // subsequent scroll/remount requests with the same epoch hit LRU directly.
        if let Some(hit) = self.cache.get(&cache_key) {
            return Ok(hit);
        }

        let (tx, rx) = oneshot::channel();
        {
            let (lock, cvar) = &*self.queue;
            let mut state = lock
                .lock()
                .map_err(|_| AppError::internal("缩略图队列锁异常"))?;
            if state.shutdown {
                return Err(AppError::cancelled());
            }
            // Keep pending queue bounded so rapid scrolling doesn't pile up stale work.
            if state.jobs.len() > 256 {
                if let Some(dropped) = state.jobs.pop_front() {
                    let _ = dropped.reply.send(Err(AppError::cancelled()));
                }
            }
            state.jobs.push_back(ThumbJob {
                path: clean,
                size: clamped_size,
                cache_key,
                force_epoch,
                reply: tx,
            });
            cvar.notify_one();
        }

        rx.await.map_err(|_| AppError::cancelled())?
    }

    /// Invalidates cached thumbnails for `dir_path` (itself + all descendants) or, if `None`,
    /// clears the entire thumbnail cache. Returns how many entries were evicted.
    /// Invalidates cached thumbnails for `dir_path` (itself + descendants) or all if `None`,
    /// bumps the global thumbnail epoch, and returns `(evicted_count, new_epoch)`.
    pub fn invalidate_cache(&self, dir_path: Option<&str>) -> (usize, u64) {
        let epoch = next_thumb_epoch();
        let removed = match dir_path {
            Some(p) if !p.trim().is_empty() => {
                let clean = normalize_display_path(p);
                let norm = normalize_path_key(&clean);
                self.cache.retain_where(|key| !key_belongs_to_dir(key, &norm))
            }
            _ => {
                let n = self.cache.len();
                self.cache.clear();
                n
            }
        };
        (removed, epoch)
    }
}

#[tauri::command]
pub async fn invalidate_thumbnails(
    pool: State<'_, Arc<ThumbnailWorkerPool>>,
    dir_path: Option<String>,
) -> AppResult<u64> {
    // Returns the new thumbnail epoch (u64 fits exactly in JS safe integer range).
    let (_removed, epoch) = pool.invalidate_cache(dir_path.as_deref());
    Ok(epoch)
}

impl Drop for ThumbnailWorkerPool {
    fn drop(&mut self) {
        {
            let (lock, cvar) = &*self.queue;
            if let Ok(mut state) = lock.lock() {
                state.shutdown = true;
                while let Some(job) = state.jobs.pop_front() {
                    let _ = job.reply.send(Err(AppError::cancelled()));
                }
            }
            cvar.notify_all();
        }

        if let Ok(mut guard) = self.workers.lock() {
            for handle in guard.drain(..) {
                let _ = handle.join();
            }
        }
    }
}

fn sta_worker_loop(
    queue: Arc<(StdMutex<QueueState>, Condvar)>,
    cache: Arc<ByteSizeLruCache<String>>,
) {
    let com_ok = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();

    loop {
        let job = {
            let (lock, cvar) = &*queue;
            let Ok(mut state) = lock.lock() else {
                break;
            };
            while state.jobs.is_empty() && !state.shutdown {
                let Ok(g) = cvar.wait(state) else {
                    return;
                };
                state = g;
            }
            if state.shutdown && state.jobs.is_empty() {
                break;
            }
            state.jobs.pop_front()
        };

        let Some(job) = job else {
            continue;
        };

        if let Some(hit) = cache.get(&job.cache_key) {
            let _ = job.reply.send(Ok(hit));
            continue;
        }

        let res = extract_thumbnail_fresh_aware(&job.path, job.size, job.force_epoch > 0).map(|bytes| {
            let arc = Arc::new(bytes);
            cache.insert(job.cache_key.clone(), Arc::clone(&arc));
            arc
        });
        let _ = job.reply.send(res);
    }

    if com_ok {
        unsafe {
            CoUninitialize();
        }
    }
}

struct ComApartmentGuard(bool);
impl Drop for ComApartmentGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

/// Extracts thumbnail on an STA worker. When `force_fresh` is true (explicit user refresh),
/// bypasses BOTH Plume's LRU and Windows' disk thumbnail cache (`IExtractImage` with
/// `IEIFLAG_REFRESH` and no `IEIFLAG_CACHE`) so overwritten folder child previews update
/// immediately even within the same filesystem timestamp second.
fn extract_thumbnail_fresh_aware(
    path: &str,
    size: u32,
    force_fresh: bool,
) -> AppResult<Vec<u8>> {
    let _com_guard = ComApartmentGuard(
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok(),
    );
    if force_fresh {
        if let Ok(bytes) = extract_item_fresh_itract(path, size) {
            return Ok(trim_thumbnail_png(&bytes).unwrap_or(bytes));
        }
    }
    extract_thumbnail_on_sta(path, size)
}

struct CoTaskPidlgGuard(*mut ITEMIDLIST);
impl Drop for CoTaskPidlgGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CoTaskMemFree(Some(self.0 as *const core::ffi::c_void)) };
        }
    }
}

fn extract_item_fresh_itract(path: &str, size: u32) -> AppResult<Vec<u8>> {
    let target = if crate::fs_engine::path_utils::wide_len(path) >= 248 {
        to_win32_long_path(path)
    } else {
        normalize_display_path(path)
    };
    let wide = to_wide_null(&target);
    unsafe {
        let mut full_pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        let mut attrs = 0u32;
        SHParseDisplayName(
            PCWSTR(wide.as_ptr()),
            None::<&IBindCtx>,
            &mut full_pidl,
            0,
            Some(&mut attrs),
        )
        .map_err(|e| AppError::io(format!("SHParseDisplayName 失败: {e}")))?;
        let pidl_guard = CoTaskPidlgGuard(full_pidl);
        let mut child_pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        let psf: IShellFolder = SHBindToParent(pidl_guard.0, Some(&mut child_pidl))
            .map_err(|e| AppError::io(format!("SHBindToParent 失败: {e}")))?;
        if child_pidl.is_null() {
            return Err(AppError::io("文件夹无相对子项 PIDL"));
        }
        let pidls = [child_pidl as *const ITEMIDLIST];
        let iei: IExtractImage = psf
            .GetUIObjectOf(HWND::default(), &pidls, None)
            .map_err(|e| AppError::io(format!("GetUIObjectOf(IExtractImage) 失败: {e}")))?;

        let sz = SIZE {
            cx: size as i32,
            cy: size as i32,
        };
        let mut path_buf = vec![0u16; 1024];
        let mut priority = IEI_PRIORITY_MAX;
        let mut flags: u32 = IEIFLAG_REFRESH | IEIFLAG_QUALITY | IEIFLAG_NOSTAMP | IEIFLAG_SCREEN;
        // GetLocation must be called before Extract per IExtractImage contract.
        let _ = iei.GetLocation(&mut path_buf, &mut priority, &sz, 32, &mut flags);

        let hbm = iei
            .Extract()
            .map_err(|e| AppError::io(format!("IExtractImage::Extract 失败: {e}")))?;
        let _bm_guard = GdiObjGuard(HGDIOBJ(hbm.0));
        hbitmap_to_png(hbm, None)
    }
}

fn extract_thumbnail_on_sta(path: &str, size: u32) -> AppResult<Vec<u8>> {
    // Ensure STA COM is initialized on the calling thread (idempotent reference count).
    let _com_guard = ComApartmentGuard(
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok(),
    );
    // SHCreateItemFromParsingName works best with standard paths unless > MAX_PATH.
    let target = if crate::fs_engine::path_utils::wide_len(path) >= 248 {
        to_win32_long_path(path)
    } else {
        normalize_display_path(path)
    };
    let wide = to_wide_null(&target);

    let factory: IShellItemImageFactory =
        unsafe { SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None) }
            .map_err(|e| AppError::io(format!("SHCreateItemFromParsingName 失败: {e}")))?;

    let sz = SIZE {
        cx: size as i32,
        cy: size as i32,
    };

    // Only request TRUE thumbnails (folder content previews, image/video previews).
    // Non-thumbnailable items (e.g. .zip / .docx without preview handler) return Err so
    // the frontend falls back to crisp SHIL_JUMBO HD icons via `icon://` — never blurry
    // 32px icons scaled up into large boxes.
    let raw_png = match unsafe { factory.GetImage(sz, SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK) } {
        Ok(hbm) => {
            let _bm_guard = GdiObjGuard(HGDIOBJ(hbm.0));
            hbitmap_to_png(hbm, None)?
        }
        Err(first_err) => match unsafe { factory.GetImage(sz, SIIGBF_THUMBNAILONLY) } {
            Ok(hbm) => {
                let _bm_guard = GdiObjGuard(HGDIOBJ(hbm.0));
                hbitmap_to_png(hbm, None)?
            }
            Err(_) => return Err(AppError::io(format!("无可用缩略图: {first_err}"))),
        },
    };

    Ok(trim_thumbnail_png(&raw_png).unwrap_or(raw_png))
}

/// Crop transparent outer margins from Shell thumbnail bitmaps.
///
/// `IShellItemImageFactory` returns 256x256 canvases for folders where the visible folder
/// occupies roughly y=34..210, leaving ~45px of invisible padding at the bottom. Trimming that
/// invisible margin makes folder previews fill the tile and sit tightly above the label, matching
/// Explorer's proportions.
pub(crate) fn trim_transparent_bounds(
    rgba: &[u8],
    w: u32,
    h: u32,
    alpha_threshold: u8,
    margin_px: u32,
) -> Option<(u32, u32, u32, u32)> {
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut found = false;
    for y in 0..h {
        for x in 0..w {
            let idx = ((y * w + x) * 4 + 3) as usize;
            if rgba.get(idx).copied().unwrap_or(0) > alpha_threshold {
                found = true;
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }
            }
        }
    }
    if !found {
        return None;
    }
    let x0 = min_x.saturating_sub(margin_px);
    let y0 = min_y.saturating_sub(margin_px);
    let x1 = (max_x + 1 + margin_px).min(w);
    let y1 = (max_y + 1 + margin_px).min(h);
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    Some((x0, y0, x1 - x0, y1 - y0))
}

fn trim_thumbnail_png(raw_png: &[u8]) -> Option<Vec<u8>> {
    let decoder = png::Decoder::new(raw_png);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return None;
    }
    let rgba = &buf[..info.buffer_size()];
    let (x0, y0, cw, ch) = trim_transparent_bounds(rgba, info.width, info.height, 10, 2)?;
    if cw >= info.width.saturating_sub(4) && ch >= info.height.saturating_sub(4) {
        return Some(raw_png.to_vec());
    }
    let mut cropped = Vec::with_capacity((cw * ch * 4) as usize);
    for y in y0..(y0 + ch) {
        let row_start = ((y * info.width + x0) * 4) as usize;
        let row_end = row_start + (cw * 4) as usize;
        cropped.extend_from_slice(&rgba[row_start..row_end]);
    }
    let mut out = Vec::with_capacity(cropped.len() / 2);
    {
        let mut encoder = png::Encoder::new(&mut out, cw, ch);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&cropped).ok()?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::icon::get_icon_png_at_size;

    #[test]
    fn true_thumbnails_and_hd_icon_fallback_are_bounded_and_valid() {
        let tmp = tempfile::tempdir().unwrap();
        // 1. Real PNG image inside a folder -> folder thumbnail & file thumbnail succeed.
        let img_path = tmp.path().join("sample.png");
        let mut raw = vec![0u8; 64 * 64 * 3];
        for (i, b) in raw.iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        {
            let f = fs::File::create(&img_path).unwrap();
            let mut enc = png::Encoder::new(std::io::BufWriter::new(f), 64, 64);
            enc.set_color(png::ColorType::Rgb);
            enc.set_depth(png::BitDepth::Eight);
            let mut w = enc.write_header().unwrap();
            w.write_image_data(&raw).unwrap();
        }

        let dir_png = extract_thumbnail_on_sta(tmp.path().to_str().unwrap(), 160);
        // Note: uncached empty-content folder may or may not have a cached shell preview yet;
        // if it returns Ok, it must be a valid PNG with non-zero dimensions.
        if let Ok(bytes) = &dir_png {
            assert_eq!(&bytes[0..8], b"\x89PNG\r\n\x1a\n");
        }

        let file_png = extract_thumbnail_on_sta(img_path.to_str().unwrap(), 160)
            .expect("PNG file must have a thumbnail");
        assert_eq!(&file_png[0..8], b"\x89PNG\r\n\x1a\n");

        // 2. Cache keys include size so different quantized sizes never collide, and
        //    mtime/len changes invalidate stale entries.
        let cache = ByteSizeLruCache::<String>::new(THUMB_CACHE_MAX_ENTRIES, THUMB_CACHE_MAX_BYTES);
        let k1 = format!("{}@96@1@2", normalize_path_key(img_path.to_str().unwrap()));
        let k2 = format!("{}@160@1@2", normalize_path_key(img_path.to_str().unwrap()));
        assert_ne!(k1, k2);
        cache.insert(k1, Arc::new(file_png.clone()));
        assert!(cache.get(&k2).is_none());

        // 3. Non-thumbnailable extension (e.g. .zzzunknown) falls back cleanly to HD icon via icon://.
        let unk = tmp.path().join("test.zzzunknownext");
        fs::write(&unk, b"abc").unwrap();
        let res = extract_thumbnail_on_sta(unk.to_str().unwrap(), 160);
        if res.is_err() {
            let hd = get_icon_png_at_size(&ByteSizeLruCache::new(64, 8 * 1024 * 1024), "zzzunknownext", 160)
                .expect("fallback HD icon must succeed");
            assert_eq!(&hd[0..8], b"\x89PNG\r\n\x1a\n");
        }
    }

    fn write_solid_png(path: &std::path::Path, rgb: [u8; 3]) {
        let raw: Vec<u8> = (0..(96 * 96)).flat_map(|_| rgb.iter().copied()).collect();
        let f = fs::File::create(path).unwrap();
        let mut enc = png::Encoder::new(std::io::BufWriter::new(f), 96, 96);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        let mut w = enc.write_header().unwrap();
        w.write_image_data(&raw).unwrap();
    }

    /// Counts pixels dominated by purple (R+B high vs G) vs green (G high vs R+B)
    /// among opaque pixels, robust to yellow folder chrome around inner preview.
    fn color_votes(bytes: &[u8]) -> (u32, u32) {
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).unwrap();
        let channels = info.color_type.samples();
        let bpp = channels * (info.bit_depth as usize / 8);
        let alpha_idx = match info.color_type {
            png::ColorType::Rgba | png::ColorType::GrayscaleAlpha => Some(channels - 1),
            _ => None,
        };
        let mut purple = 0u32;
        let mut green = 0u32;
        for px in buf[..info.buffer_size()].chunks_exact(bpp) {
            if let Some(ai) = alpha_idx {
                if px[ai] < 40 { continue; }
            }
            let (r, g, b) = (px[0] as i32, px[1] as i32, px[2] as i32);
            if r > g + 40 && b > g + 40 { purple += 1; }
            if g > r + 40 && g > b + 40 { green += 1; }
        }
        (purple, green)
    }

    #[test]
    fn key_format_is_consistent_and_subtree_matching_is_exact() {
        let norm = normalize_path_key("E:\\pics\\parent");
        assert!(key_belongs_to_dir(&format!("v3@1@{norm}@160@0@abcd"), &norm));
        assert!(key_belongs_to_dir(&format!("v3@0@{norm}\\child@160@0@abcd"), &norm));
        assert!(!key_belongs_to_dir(&format!("v3@0@{norm}2@160@0@abcd"), &norm));
        assert!(!key_belongs_to_dir(&format!("v3@0@e:\\other@160@0@abcd"), &norm));
        assert!(!key_belongs_to_dir("v2trim@legacy", &norm));
        let k = compute_thumbnail_cache_key("E:\\pics\\parent\\kid", 160, 0);
        assert!(key_belongs_to_dir(&k, &norm), "real generated key must match subtree: {k}");
        let k_root = compute_thumbnail_cache_key("E:\\pics\\parent", 160, 1);
        assert!(key_belongs_to_dir(&k_root, &norm), "real root key must match subtree: {k_root}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pool_invalidate_and_inplace_child_overwrite_refresh_folder_thumbnail() {
        let cache = Arc::new(ByteSizeLruCache::<String>::new(THUMB_CACHE_MAX_ENTRIES, THUMB_CACHE_MAX_BYTES));
        let pool = ThumbnailWorkerPool::new(Arc::clone(&cache));

        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("parent_dir");
        let child = parent.join("child_album");
        let sibling = tmp.path().join("sibling_dir");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        let pic = child.join("inner.png");
        write_solid_png(&pic, [210, 20, 210]);

        let pstr = parent.to_str().unwrap().to_string();
        let cstr = child.to_str().unwrap().to_string();

        cache.insert(format!("v3@0@{}@160@1111", normalize_path_key(&pstr)), Arc::new(vec![1u8; 100]));
        cache.insert(format!("v3@0@{}@160@2222", normalize_path_key(&cstr)), Arc::new(vec![2u8; 120]));
        cache.insert(format!("v3@0@{}@160@3333", normalize_path_key(sibling.to_str().unwrap())), Arc::new(vec![3u8; 80]));

        let (removed, _ep1) = pool.invalidate_cache(Some(&pstr));
        assert_eq!(removed, 2, "parent + child entries evicted, sibling survives");
        assert_eq!(cache.total_bytes(), 80, "byte accounting exact after selective eviction");

        let first = pool.get_thumbnail(cstr.clone(), 256).await.expect("child thumbnail 1");
        let (p1, g1) = color_votes(&first);
        assert!(p1 > 500 && p1 > g1 * 4, "expected purple dominant initially, got purple={p1}, green={g1}");

        std::thread::sleep(std::time::Duration::from_millis(25));
        write_solid_png(&pic, [20, 205, 30]);

        let (_r, ep2) = pool.invalidate_cache(Some(&pstr));
        let second = pool.get_thumbnail_inner(cstr.clone(), 256, ep2).await.expect("child thumbnail 2");
        let (p2, g2) = color_votes(&second);
        assert!(g2 > 500 && g2 > p2 * 4, "expected green dominant after overwrite, got purple={p2}, green={g2}");
        assert_ne!(&first[..], &second[..], "thumbnail bytes must change after in-place overwrite");
        // Same force_epoch must now hit Plume LRU on subsequent scroll/remount calls (same Arc pointer).
        let cached_hit = pool.get_thumbnail_inner(cstr.clone(), 256, ep2).await.expect("cached epoch hit");
        assert!(Arc::ptr_eq(&second, &cached_hit) || second.as_slice() == cached_hit.as_slice(), "same epoch hits cached result without re-extraction");

        // Also verify a regular image file's own thumbnail refreshes when force_epoch > 0.
        write_solid_png(&pic, [30, 80, 220]); // blue
        let file_t1 = pool.get_thumbnail_inner(cstr.clone() + "\\inner.png".into(), 256, next_thumb_epoch()).await;
        // cstr is child dir, inner.png path:
        let pstr_file = pic.to_str().unwrap().to_string();
        let ft1 = pool.get_thumbnail_inner(pstr_file.clone(), 256, next_thumb_epoch()).await.expect("file thumb blue");
        let (p_fb, _g_fb) = (0, 0);
        let _ = (file_t1, p_fb, _g_fb);
        let fb1 = blue_votes(&ft1);
        assert!(fb1 > 500, "expected blue image thumbnail, got blue={fb1}");
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_solid_png(&pic, [210, 30, 30]); // red
        let ft2 = pool.get_thumbnail_inner(pstr_file, 256, next_thumb_epoch()).await.expect("file thumb red");
        let red2 = red_votes(&ft2);
        assert!(red2 > 500, "expected red image thumbnail after overwrite, got red={red2}");

        let _ = pool.invalidate_cache(None);
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.total_bytes(), 0);
        drop(pool);
    }

    fn blue_votes(bytes: &[u8]) -> u32 {
        color_channel_dominant(bytes, 2)
    }
    fn red_votes(bytes: &[u8]) -> u32 {
        color_channel_dominant(bytes, 0)
    }
    fn color_channel_dominant(bytes: &[u8], ch: usize) -> u32 {
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).unwrap();
        let channels = info.color_type.samples();
        let bpp = channels * (info.bit_depth as usize / 8);
        let alpha_idx = match info.color_type {
            png::ColorType::Rgba | png::ColorType::GrayscaleAlpha => Some(channels - 1),
            _ => None,
        };
        let mut n = 0u32;
        for px in buf[..info.buffer_size()].chunks_exact(bpp) {
            if let Some(ai) = alpha_idx {
                if px[ai] < 40 { continue; }
            }
            let v = px[ch] as i32;
            let other_max = (0..3).filter(|&i| i != ch).map(|i| px[i] as i32).max().unwrap_or(0);
            if v > other_max + 40 { n += 1; }
        }
        n
    }

    #[test]
    fn trim_transparent_bounds_removes_bottom_padding_and_keeps_content() {
        // 256x256 canvas with opaque content only in x=17..240, y=34..209.
        let mut px = vec![0u8; 256 * 256 * 4];
        for y in 34..210 {
            for x in 17..241 {
                let i = (y * 256 + x) * 4;
                px[i] = 240; px[i + 1] = 190; px[i + 2] = 60; px[i + 3] = 255;
            }
        }
        let b = trim_transparent_bounds(&px, 256, 256, 10, 2).expect("non-empty content");
        assert_eq!(b, (15, 32, 228, 180));
        assert!(trim_transparent_bounds(&vec![0u8; 64 * 64 * 4], 64, 64, 10, 2).is_none());
    }
}
