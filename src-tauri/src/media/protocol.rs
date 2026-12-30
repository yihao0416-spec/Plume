use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::UriSchemeResponder;

use crate::fs_engine::path_utils::{extract_extension, normalize_display_path, to_win32_long_path};
use crate::media::cache::ByteSizeLruCache;
use crate::media::icon::get_icon_png_with_path;
use crate::media::thumbnail::ThumbnailWorkerPool;

const MAX_MEDIA_RANGE_CHUNK: u64 = 2 * 1024 * 1024;
/// Upper bound for a single non-Range `200 OK` body.
/// `UriSchemeResponder` materializes `Vec<u8>` in memory (wry wraps it in
/// `SHCreateMemStream`), so unbounded non-Range reads can OOM the process.
/// Larger media/images are loaded by the frontend via bounded `Range` chunks
/// (or via `thumb://`); PDFs beyond this cap return 413 with `X-Media-Total-Size`
/// so the frontend can render an actionable fallback instead of crashing.
const MAX_MEDIA_FULL_BODY: u64 = 32 * 1024 * 1024;


fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query(uri: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(q_idx) = uri.find('?') else {
        return map;
    };
    let query = &uri[q_idx + 1..];
    let query = query.split('#').next().unwrap_or(query);
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut parts = pair.splitn(2, '=');
        let key = percent_decode(parts.next().unwrap_or_default());
        let val = percent_decode(parts.next().unwrap_or_default());
        map.insert(key, val);
    }
    map
}

type HttpBuilder = tauri::http::response::Builder;

fn cors_headers(builder: HttpBuilder, extra: &[(&str, &str)]) -> HttpBuilder {
    let mut b = builder
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Access-Control-Allow-Headers", "Range, Content-Type")
        .header(
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges, Content-Length, Content-Type, X-Media-Total-Size",
        );
    for (k, v) in extra {
        b = b.header(*k, *v);
    }
    b
}

fn finish_response(builder: HttpBuilder, body: Vec<u8>) -> Response<Vec<u8>> {
    match builder.body(body) {
        Ok(r) => r,
        Err(_) => Response::new(Vec::new()),
    }
}

fn error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    let b = cors_headers(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8"),
        &[],
    );
    finish_response(b, msg.as_bytes().to_vec())
}

fn options_response() -> Response<Vec<u8>> {
    finish_response(cors_headers(Response::builder().status(StatusCode::NO_CONTENT), &[]), Vec::new())
}

fn png_response(bytes: Vec<u8>, max_age_secs: u32) -> Response<Vec<u8>> {
    let cc = format!("public, max-age={max_age_secs}");
    let b = cors_headers(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CACHE_CONTROL, &cc),
        &[],
    );
    finish_response(b, bytes)
}

fn guess_mime(path: &str) -> &'static str {
    let ext = extract_extension(path, false);
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "tif" | "tiff" => "image/tiff",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "json" => "application/json; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "txt" | "md" | "log" | "csv" | "toml" | "yaml" | "yml" | "rs" | "ts" | "tsx" => {
            "text/plain; charset=utf-8"
        }
        _ => "application/octet-stream",
    }
}

pub fn handle_icon_protocol(
    cache: Arc<ByteSizeLruCache<String>>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if request.method() == Method::OPTIONS {
        responder.respond(options_response());
        return;
    }
    let uri = request.uri().to_string();
    let params = parse_query(&uri);
    let name = params
        .get("name")
        .or_else(|| params.get("ext"))
        .cloned()
        .unwrap_or_default();
    // Numeric `size` (16..=256) requests exact HD icon dimensions; default 32px for list rows.
    let pixel_size: u32 = params
        .get("size")
        .and_then(|s| s.parse::<u32>().ok())
        .map(|n| n.clamp(16, 256))
        .unwrap_or_else(|| {
            let large = params
                .get("size")
                .map(|s| s.eq_ignore_ascii_case("large") || s == "32")
                .unwrap_or(true);
            if large { 32 } else { 16 }
        });

    let item_path = params.get("path").cloned().filter(|s| !s.trim().is_empty());

    tauri::async_runtime::spawn(async move {
        let res = tokio::task::spawn_blocking(move || {
            get_icon_png_with_path(&cache, &name, item_path.as_deref(), pixel_size)
        })
        .await;
        match res {
            Ok(Ok(bytes)) => responder.respond(png_response((*bytes).clone(), 86400)),
            Ok(Err(e)) => responder.respond(error_response(StatusCode::NOT_FOUND, &e.message)),
            Err(_) => responder.respond(error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Icon worker failed",
            )),
        }
    });
}

pub fn handle_thumb_protocol(
    pool: Arc<ThumbnailWorkerPool>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if request.method() == Method::OPTIONS {
        responder.respond(options_response());
        return;
    }
    let uri = request.uri().to_string();
    let params = parse_query(&uri);
    let path = params.get("path").cloned().unwrap_or_default();
    let size = params
        .get("size")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(128)
        .clamp(16, 512);

    if path.is_empty() {
        responder.respond(error_response(StatusCode::BAD_REQUEST, "Missing path parameter"));
        return;
    }

    let force_epoch = params
        .get("epoch")
        .and_then(|s| s.parse::<u64>().ok())
        .or_else(|| {
            params
                .get("nocache")
                .and_then(|v| if v == "1" || v.eq_ignore_ascii_case("true") { Some(0) } else { None })
                .map(|_| next_thumb_epoch_for_protocol())
        })
        .unwrap_or(0);
    let no_store = force_epoch > 0 || params.get("nocache").map(|v| v == "1" || v.eq_ignore_ascii_case("true")).unwrap_or(false);

    tauri::async_runtime::spawn(async move {
        let result = if force_epoch > 0 {
            pool.get_thumbnail_inner(path, size, force_epoch).await
        } else {
            pool.get_thumbnail(path, size).await
        };
        match result {
            Ok(bytes) => {
                let mut resp = png_response((*bytes).clone(), 0);
                resp.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static(if no_store {
                        "no-store, max-age=0"
                    } else {
                        "no-cache"
                    }),
                );
                responder.respond(resp);
            }
            Err(e) => responder.respond(error_response(StatusCode::NOT_FOUND, &e.message)),
        }
    });
}

fn next_thumb_epoch_for_protocol() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static LOCAL_FORCE_EPOCH: AtomicU64 = AtomicU64::new(1_000_000);
    LOCAL_FORCE_EPOCH.fetch_add(1, Ordering::Relaxed)
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_s, end_s) = first_range.split_once('-')?;

    if total_len == 0 {
        return None;
    }

    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        let end = (total_len - 1).min(start.saturating_add(MAX_MEDIA_RANGE_CHUNK - 1));
        Some((start, end))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let requested_end = if end_s.is_empty() {
            (total_len - 1).min(start.saturating_add(MAX_MEDIA_RANGE_CHUNK - 1))
        } else {
            let parsed: u64 = end_s.parse().ok()?;
            parsed
                .min(total_len - 1)
                .min(start.saturating_add(MAX_MEDIA_RANGE_CHUNK - 1))
        };
        if requested_end < start {
            return None;
        }
        Some((start, requested_end))
    }
}

pub fn handle_media_protocol(request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    if request.method() == Method::OPTIONS {
        responder.respond(options_response());
        return;
    }
    let uri = request.uri().to_string();
    let params = parse_query(&uri);
    let path = params.get("path").cloned().unwrap_or_default();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let is_head = request.method() == Method::HEAD;

    if path.is_empty() {
        responder.respond(error_response(StatusCode::BAD_REQUEST, "Missing path parameter"));
        return;
    }

    tauri::async_runtime::spawn(async move {
        let response = tokio::task::spawn_blocking(move || {
            serve_media_blocking(&path, range_header.as_deref(), is_head)
        })
        .await
        .unwrap_or_else(|_| {
            error_response(StatusCode::INTERNAL_SERVER_ERROR, "Media worker failed")
        });
        responder.respond(response);
    });
}

fn read_exact_range(file: &mut File, start: u64, len: usize) -> Result<Vec<u8>, std::io::Error> {
    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; len];
    let mut filled = 0;
    while filled < len {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(e),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

fn serve_media_blocking(
    raw_path: &str,
    range_header: Option<&str>,
    is_head: bool,
) -> Response<Vec<u8>> {
    let clean = normalize_display_path(raw_path);
    if clean.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid path");
    }
    let long = to_win32_long_path(&clean);
    let mime = guess_mime(&clean);

    let mut file = match File::open(&long) {
        Ok(f) => f,
        Err(e) => return error_response(StatusCode::NOT_FOUND, &format!("无法打开文件: {e}")),
    };

    let meta = match file.metadata() {
        Ok(m) => m,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("读取元数据失败: {e}"),
            )
        }
    };
    if meta.is_dir() || !Path::new(&long).is_file() {
        return error_response(StatusCode::BAD_REQUEST, "目标不是文件");
    }
    let total_len = meta.len();

    if let Some(range_str) = range_header {
        let Some((start, end)) = parse_byte_range(range_str, total_len) else {
            let b = cors_headers(
                Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .header(header::ACCEPT_RANGES, "bytes"),
                &[],
            );
            return finish_response(b, Vec::new());
        };

        let expected_len = (end - start + 1) as usize;
        let body = if is_head {
            Vec::new()
        } else {
            match read_exact_range(&mut file, start, expected_len) {
                Ok(b) => b,
                Err(e) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &format!("读取数据失败: {e}"),
                    )
                }
            }
        };

        if !is_head && body.is_empty() && expected_len > 0 {
            let b = cors_headers(
                Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .header(header::ACCEPT_RANGES, "bytes"),
                &[],
            );
            return finish_response(b, Vec::new());
        }

        let actual_end = if is_head {
            end
        } else {
            start + body.len() as u64 - 1
        };
        let content_len = if is_head {
            expected_len
        } else {
            body.len()
        };
        let b = cors_headers(
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {start}-{actual_end}/{total_len}"))
                .header(header::CONTENT_LENGTH, content_len.to_string()),
            &[],
        );
        return finish_response(b, body);
    }

    // Non-Range requests for files within MAX_MEDIA_FULL_BODY return the complete
    // representation (200 OK, Content-Length == full file size). Anything larger
    // MUST NOT allocate `total_len` bytes in one buffer: return 413 with
    // Accept-Ranges: bytes and X-Media-Total-Size so the caller can either issue
    // bounded Range requests (video/audio/large image) or show an open-externally
    // fallback (large PDF).
    if total_len > MAX_MEDIA_FULL_BODY {
        let b = cors_headers(
            Response::builder()
                .status(StatusCode::PAYLOAD_TOO_LARGE)
                .header(header::ACCEPT_RANGES, "bytes")
                .header("X-Media-Total-Size", total_len.to_string())
                .header(header::CONTENT_LENGTH, "0"),
            &[],
        );
        let body = if is_head {
            Vec::new()
        } else {
            b"Media exceeds single-response limit; use bounded Range requests".to_vec()
        };
        return finish_response(b, body);
    }

    let body = if is_head {
        Vec::new()
    } else {
        match read_exact_range(&mut file, 0, total_len as usize) {
            Ok(b) => b,
            Err(e) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("读取文件失败: {e}"),
                )
            }
        }
    };
    if !is_head && (body.len() as u64) != total_len {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "读取文件不完整",
        );
    }
    let content_len = if is_head { total_len } else { body.len() as u64 };
    let b = cors_headers(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, content_len.to_string()),
        &[],
    );
    finish_response(b, body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn byte_range_parsing_bounds_and_suffix() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(
            parse_byte_range("bytes=0-", 10_000_000),
            Some((0, MAX_MEDIA_RANGE_CHUNK - 1))
        );
        assert_eq!(parse_byte_range("bytes=2000-100", 1000), None);
        assert_eq!(parse_byte_range("bytes=1000-", 1000), None);
        assert_eq!(parse_byte_range("bytes=0-10", 0), None);
        assert_eq!(parse_byte_range("invalid", 1000), None);
    }

    #[test]
    fn non_range_and_range_responses_match_content_length() {
        let temp = tempfile::tempdir().unwrap();
        let p = temp.path().join("video.mp4");
        let data: Vec<u8> = (0..4096).map(|i| (i % 251) as u8).collect();
        fs::write(&p, &data).unwrap();
        let path_str = p.to_string_lossy().to_string();

        // Full 200
        let res = serve_media_blocking(&path_str, None, false);
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("Access-Control-Allow-Origin").unwrap(), "*");
        assert_eq!(
            res.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
            data.len().to_string()
        );
        assert_eq!(res.body().len(), data.len());
        assert_eq!(res.body(), &data);

        // Partial 206
        let res2 = serve_media_blocking(&path_str, Some("bytes=10-99"), false);
        assert_eq!(res2.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res2.body().len(), 90);
        assert_eq!(
            res2.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
            "90"
        );
        assert_eq!(
            res2.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            format!("bytes 10-99/{}", data.len())
        );
        assert_eq!(res2.body(), &data[10..100]);

        // HEAD keeps Content-Length accurate while returning empty body
        let head = serve_media_blocking(&path_str, Some("bytes=0-49"), true);
        assert_eq!(head.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(head.body().len(), 0);
        assert_eq!(head.headers().get(header::CONTENT_LENGTH).unwrap(), "50");

        // Unsatisfiable range
        let bad = serve_media_blocking(&path_str, Some("bytes=999999-"), false);
        assert_eq!(bad.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            bad.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            format!("bytes */{}", data.len())
        );
    }

    #[test]
    fn non_range_get_bounded_by_cap_and_range_chunks_stream_large_files() {
        let temp = tempfile::tempdir().unwrap();

        // 1) Within cap (e.g. 17 MiB < 32 MiB): full 200 body + accurate length.
        let p17 = temp.path().join("medium.mp4");
        let total17: usize = 17 * 1024 * 1024 + 123;
        write_pattern_file(&p17, total17);
        let s17 = p17.to_string_lossy().to_string();
        let res = serve_media_blocking(&s17, None, false);
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
            total17.to_string()
        );
        assert_eq!(res.headers().get("Access-Control-Allow-Origin").unwrap(), "*");
        assert_eq!(res.body().len(), total17);

        let head = serve_media_blocking(&s17, None, true);
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.body().len(), 0);
        assert_eq!(
            head.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
            total17.to_string()
        );

        // 2) Above cap (64 MiB + 1024): non-Range must NOT allocate full file;
        // returns 413 with Accept-Ranges: bytes and X-Media-Total-Size, tiny body.
        let pbig = temp.path().join("huge.mp4");
        let total_big: u64 = 64 * 1024 * 1024 + 1024;
        write_pattern_file(&pbig, total_big as usize);
        let sbig = pbig.to_string_lossy().to_string();

        let over = serve_media_blocking(&sbig, None, false);
        assert_eq!(over.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            over.headers().get(header::ACCEPT_RANGES).unwrap().to_str().unwrap(),
            "bytes"
        );
        assert_eq!(
            over.headers().get("X-Media-Total-Size").unwrap().to_str().unwrap(),
            total_big.to_string()
        );
        assert!(over.body().len() < 256, "413 body must be tiny, got {} bytes", over.body().len());
        assert_eq!(over.headers().get("Access-Control-Allow-Origin").unwrap(), "*");

        let over_head = serve_media_blocking(&sbig, None, true);
        assert_eq!(over_head.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(over_head.body().len(), 0);
        assert_eq!(
            over_head.headers().get("X-Media-Total-Size").unwrap().to_str().unwrap(),
            total_big.to_string()
        );

        // 3) Bounded Range chunks on the 64 MiB file work throughout the file,
        // each allocating at most MAX_MEDIA_RANGE_CHUNK bytes.
        for &(offset, expected) in &[
            (0u64, MAX_MEDIA_RANGE_CHUNK),
            (16 * 1024 * 1024, MAX_MEDIA_RANGE_CHUNK),
            (total_big - 500, 500u64), // clamped at EOF
        ] {
            let r = serve_media_blocking(&sbig, Some(&format!("bytes={offset}-")), false);
            assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(r.body().len() as u64, expected);
            assert_eq!(
                r.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
                expected.to_string()
            );
            let end = offset + expected - 1;
            assert_eq!(
                r.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
                format!("bytes {offset}-{end}/{total_big}")
            );
        }

        // 4) Exact boundary (== MAX_MEDIA_FULL_BODY) is served as 200 OK.
        let pcap = temp.path().join("cap_exact.bin");
        write_pattern_file(&pcap, MAX_MEDIA_FULL_BODY as usize);
        let rcap = serve_media_blocking(&pcap.to_string_lossy(), None, false);
        assert_eq!(rcap.status(), StatusCode::OK);
        assert_eq!(rcap.body().len() as u64, MAX_MEDIA_FULL_BODY);
    }

    fn write_pattern_file(p: &std::path::Path, total: usize) {
        let chunk: Vec<u8> = (0..65536).map(|i| (i % 251) as u8).collect();
        let mut f = File::create(p).unwrap();
        let mut written = 0usize;
        while written < total {
            let n = (total - written).min(chunk.len());
            std::io::Write::write_all(&mut f, &chunk[..n]).unwrap();
            written += n;
        }
    }
}
