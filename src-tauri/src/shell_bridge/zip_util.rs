use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::windows::fs::MetadataExt;

use flate2::write::DeflateEncoder;
use flate2::Compression;
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{join_win_path, normalize_display_path, split_parent_and_name, to_win32_long_path};

/// ZIP General Purpose Bit Flag: bit 11 = UTF-8 filename/comment (Info-ZIP spec).
const GPBF_UTF8: u16 = 0x0800;
const METHOD_STORE: u16 = 0;
const METHOD_DEFLATE: u16 = 8;
const COPY_BUF_SIZE: usize = 256 * 1024;
#[cfg(test)]
const MAX_EOCD_SCAN: usize = 65_557;

#[derive(Debug, Clone)]
struct ZipEntryMeta {
    name: String,
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    method: u16,
    dos_time: u16,
    dos_date: u16,
    external_attr: u32,
    local_header_offset: u32,
}

fn unix_to_dos_datetime(mtime_secs: i64) -> (u16, u16) {
    let days = mtime_secs.div_euclid(86_400).max(0);
    let secs_of_day = mtime_secs.rem_euclid(86_400);
    let hour = ((secs_of_day / 3600) as u16).min(23);
    let min = (((secs_of_day % 3600) / 60) as u16).min(59);
    let sec = ((secs_of_day % 60) as u16).min(59);
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as u16;
    let year_clamped = year.clamp(1980, 2107);
    let dos_time = (hour << 11) | (min << 5) | (sec / 2);
    let dos_date = ((year_clamped - 1980) << 9) | ((m as u16) << 5) | (d as u16);
    (dos_time, dos_date)
}

fn write_local_header<W: Write>(
    w: &mut W,
    name_bytes: &[u8],
    method: u16,
    dos_time: u16,
    dos_date: u16,
) -> std::io::Result<()> {
    let mut hdr = Vec::with_capacity(30 + name_bytes.len());
    hdr.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
    hdr.extend_from_slice(&20u16.to_le_bytes());
    hdr.extend_from_slice(&GPBF_UTF8.to_le_bytes());
    hdr.extend_from_slice(&method.to_le_bytes());
    hdr.extend_from_slice(&dos_time.to_le_bytes());
    hdr.extend_from_slice(&dos_date.to_le_bytes());
    hdr.extend_from_slice(&0u32.to_le_bytes()); // patched CRC
    hdr.extend_from_slice(&0u32.to_le_bytes()); // patched compressed size
    hdr.extend_from_slice(&0u32.to_le_bytes()); // patched uncompressed size
    hdr.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
    hdr.extend_from_slice(&0u16.to_le_bytes());
    hdr.extend_from_slice(name_bytes);
    w.write_all(&hdr)
}

fn patch_local_sizes(file: &mut File, offset: u32, crc: u32, comp: u32, uncomp: u32) -> std::io::Result<()> {
    file.seek(SeekFrom::Start(offset as u64 + 14))?;
    file.write_all(&crc.to_le_bytes())?;
    file.write_all(&comp.to_le_bytes())?;
    file.write_all(&uncomp.to_le_bytes())?;
    Ok(())
}

/// Pure-Rust streaming ZIP writer:
/// - Sets General Purpose Flag bit 11 (`0x0800`) on every entry so Windows Explorer,
///   .NET `ZipFile` and 7-Zip decode Chinese/UTF-8 names without mojibake.
/// - Streams Deflate compression in 256 KiB chunks; never loads whole files into RAM.
/// - Never follows symlinks / junctions / reparse points (no cycles, no linked data leaks).
/// - Writes to a private `.tmp` sibling first and commits atomically with MoveFileExW;
///   refuses to overwrite an existing file unless `allow_overwrite` is true.
pub fn write_zip_archive(
    sources: &[String],
    archive_path: &str,
    allow_overwrite: bool,
) -> AppResult<()> {
    if sources.is_empty() {
        return Err(AppError::invalid_argument("压缩源不能为空"));
    }
    let clean_archive = normalize_display_path(archive_path);
    let (parent, name) = split_parent_and_name(&clean_archive);
    if parent.is_empty() || name.is_empty() {
        return Err(AppError::invalid_argument("无效的压缩包保存路径"));
    }
    let dst_long = to_win32_long_path(&clean_archive);
    let dst_exists = fs::symlink_metadata(&dst_long).is_ok();
    if dst_exists && !allow_overwrite {
        return Err(AppError::already_exists(clean_archive));
    }

    let mut entries: Vec<(String, String)> = Vec::new();
    let mut seen_zip_names: HashSet<String> = HashSet::new();
    for src in sources {
        let clean_src = normalize_display_path(src);
        let (_src_parent, base_name) = split_parent_and_name(&clean_src);
        if base_name.is_empty() {
            let fallback_name = clean_src.trim_end_matches(['\\', ':']).to_string();
            collect_entry_recursive(&clean_src, &fallback_name, &mut entries, &mut seen_zip_names)?;
        } else {
            collect_entry_recursive(&clean_src, &base_name, &mut entries, &mut seen_zip_names)?;
        }
    }

    let mut tmp_long = String::new();
    for attempt in 0..64u32 {
        let cand = join_win_path(
            &parent,
            &format!(".plume-zip-{}-{attempt}.tmp", std::process::id()),
        );
        let cand_long = to_win32_long_path(&cand);
        if fs::symlink_metadata(&cand_long).is_err() {
            tmp_long = cand_long;
            break;
        }
    }
    if tmp_long.is_empty() {
        return Err(AppError::io("无法分配临时 ZIP 文件路径"));
    }

    if let Err(e) = write_zip_to_temp(&tmp_long, &entries) {
        let _ = fs::remove_file(&tmp_long);
        return Err(e);
    }

    if dst_exists && allow_overwrite {
        let bak = to_win32_long_path(&join_win_path(
            &parent,
            &format!(".plume-zipbak-{}.tmp", std::process::id()),
        ));
        let _ = fs::remove_file(&bak);
        let moved_old = crate::tools::batch_rename::move_no_replace_pub(&dst_long, &bak);
        if let Err(e) = crate::tools::batch_rename::move_no_replace_pub(&tmp_long, &dst_long) {
            if moved_old.is_ok() {
                let _ = crate::tools::batch_rename::move_no_replace_pub(&bak, &dst_long);
            }
            let _ = fs::remove_file(&tmp_long);
            return Err(e);
        }
        if moved_old.is_ok() {
            let _ = fs::remove_file(&bak);
        }
        return Ok(());
    }

    crate::tools::batch_rename::move_no_replace_pub(&tmp_long, &dst_long).map_err(|e| {
        let _ = fs::remove_file(&tmp_long);
        e
    })
}

fn collect_entry_recursive(
    disk_path: &str,
    zip_rel: &str,
    out: &mut Vec<(String, String)>,
    seen: &mut HashSet<String>,
) -> AppResult<()> {
    let long = to_win32_long_path(disk_path);
    let meta = fs::symlink_metadata(&long).map_err(|e| AppError::from_io(e, Some(disk_path)))?;
    let is_reparse = (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0;

    let norm_rel = zip_rel.replace('\\', "/");
    if meta.is_dir() && !is_reparse {
        let dir_entry_name = if norm_rel.ends_with('/') {
            norm_rel.clone()
        } else {
            format!("{norm_rel}/")
        };
        if seen.insert(dir_entry_name.to_lowercase()) {
            out.push((disk_path.to_string(), dir_entry_name));
        }
        for child in fs::read_dir(&long).map_err(|e| AppError::from_io(e, Some(disk_path)))? {
            let child = child.map_err(|e| AppError::from_io(e, Some(disk_path)))?;
            let child_name = child.file_name().to_string_lossy().into_owned();
            let child_disk = join_win_path(disk_path, &child_name);
            let child_zip = format!("{}/{}", norm_rel.trim_end_matches('/'), child_name);
            collect_entry_recursive(&child_disk, &child_zip, out, seen)?;
        }
    } else {
        if is_reparse {
            // Never follow or dereference junctions/symlinks during archiving.
            return Ok(());
        }
        let clean_rel = norm_rel.trim_end_matches('/').to_string();
        if seen.insert(clean_rel.to_lowercase()) {
            out.push((disk_path.to_string(), clean_rel));
        }
    }
    Ok(())
}
struct CompressedByteCounter<'a, W: Write> {
    inner: &'a mut W,
    count: u64,
}

impl<'a, W: Write> Write for CompressedByteCounter<'a, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.count += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn write_zip_to_temp(tmp_long: &str, entries: &[(String, String)]) -> AppResult<()> {
    let file = File::create(tmp_long).map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    let mut out_file = BufWriter::with_capacity(COPY_BUF_SIZE, file);
    let mut metas: Vec<ZipEntryMeta> = Vec::with_capacity(entries.len());
    let mut buf = vec![0u8; COPY_BUF_SIZE];

    for (disk_path, zip_name) in entries {
        let long = to_win32_long_path(disk_path);
        let meta = fs::symlink_metadata(&long).ok();
        let is_dir = zip_name.ends_with('/');
        let (dos_time, dos_date) = if let Some(m) = &meta {
            let secs = (m.last_write_time() as i64 / 10_000_000) - 11_644_473_600;
            unix_to_dos_datetime(secs)
        } else {
            unix_to_dos_datetime(1_700_000_000)
        };
        let external_attr = if is_dir {
            0x10u32 | (0o40755u32 << 16)
        } else {
            let mode = if meta.as_ref().map(|m| (m.file_attributes() & 1) != 0).unwrap_or(false) {
                0o100444u32
            } else {
                0o100666u32
            };
            mode << 16
        };

        let name_bytes = zip_name.as_bytes();
        if name_bytes.len() > u16::MAX as usize {
            return Err(AppError::invalid_name(format!("压缩包内路径过长: {zip_name}")));
        }

        let local_offset_u64 = out_file
            .seek(SeekFrom::Current(0))
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
        if local_offset_u64 > u32::MAX as u64 {
            return Err(AppError::io("ZIP 超出 4GB 标准偏移上限（请安装 7-Zip 后重试）"));
        }
        let local_offset = local_offset_u64 as u32;
        write_local_header(
            &mut out_file,
            name_bytes,
            if is_dir { METHOD_STORE } else { METHOD_DEFLATE },
            dos_time,
            dos_date,
        )
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;

        let (crc, comp_size, uncomp_size, method) = if is_dir {
            (0u32, 0u32, 0u32, METHOD_STORE)
        } else {
            let in_file = File::open(&long).map_err(|e| AppError::from_io(e, Some(disk_path)))?;
            let mut reader = BufReader::with_capacity(COPY_BUF_SIZE, in_file);
            let counter = CompressedByteCounter {
                inner: &mut out_file,
                count: 0,
            };
            let mut compressor = DeflateEncoder::new(counter, Compression::new(5));
            let mut crc_hasher = crc32fast::Hasher::new();
            let mut uncomp: u64 = 0;
            loop {
                let n = reader
                    .read(&mut buf)
                    .map_err(|e| AppError::from_io(e, Some(disk_path)))?;
                if n == 0 {
                    break;
                }
                crc_hasher.update(&buf[..n]);
                uncomp += n as u64;
                compressor
                    .write_all(&buf[..n])
                    .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
            }
            let finished_counter = compressor
                .finish()
                .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
            let comp = finished_counter.count;
            if comp > u32::MAX as u64 || uncomp > u32::MAX as u64 {
                return Err(AppError::io(format!(
                    "文件超过标准 ZIP 4GB 限制（请安装 7-Zip 后重试）: {disk_path}"
                )));
            }
            (crc_hasher.finalize(), comp as u32, uncomp as u32, METHOD_DEFLATE)
        };

        // Flush BufWriter before seeking underlying File to patch CRC/sizes, then
        // restore position to end of stream for the next entry.
        out_file
            .flush()
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
        let end_pos = out_file
            .seek(SeekFrom::End(0))
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
        patch_local_sizes(out_file.get_mut(), local_offset, crc, comp_size, uncomp_size)
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
        out_file
            .seek(SeekFrom::Start(end_pos))
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;

        metas.push(ZipEntryMeta {
            name: zip_name.clone(),
            crc32: crc,
            compressed_size: comp_size,
            uncompressed_size: uncomp_size,
            method,
            dos_time,
            dos_date,
            external_attr,
            local_header_offset: local_offset,
        });
    }

    out_file
        .flush()
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    let cd_offset = out_file
        .seek(SeekFrom::Current(0))
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    if cd_offset > u32::MAX as u64 || metas.len() > u16::MAX as usize {
        return Err(AppError::io("ZIP 中央目录超出标准 ZIP 限制（请安装 7-Zip 处理超大归档）"));
    }

    for m in &metas {
        let name_bytes = m.name.as_bytes();
        let mut hdr = Vec::with_capacity(46 + name_bytes.len());
        hdr.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        hdr.extend_from_slice(&20u16.to_le_bytes());
        hdr.extend_from_slice(&20u16.to_le_bytes());
        hdr.extend_from_slice(&GPBF_UTF8.to_le_bytes());
        hdr.extend_from_slice(&m.method.to_le_bytes());
        hdr.extend_from_slice(&m.dos_time.to_le_bytes());
        hdr.extend_from_slice(&m.dos_date.to_le_bytes());
        hdr.extend_from_slice(&m.crc32.to_le_bytes());
        hdr.extend_from_slice(&m.compressed_size.to_le_bytes());
        hdr.extend_from_slice(&m.uncompressed_size.to_le_bytes());
        hdr.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        hdr.extend_from_slice(&0u16.to_le_bytes());
        hdr.extend_from_slice(&0u16.to_le_bytes());
        hdr.extend_from_slice(&0u16.to_le_bytes());
        hdr.extend_from_slice(&0u16.to_le_bytes());
        hdr.extend_from_slice(&m.external_attr.to_le_bytes());
        hdr.extend_from_slice(&m.local_header_offset.to_le_bytes());
        hdr.extend_from_slice(name_bytes);
        out_file
            .write_all(&hdr)
            .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    }
    let cd_end = out_file
        .seek(SeekFrom::Current(0))
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    let cd_size = (cd_end - cd_offset) as u32;

    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&(metas.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&(metas.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&cd_size.to_le_bytes());
    eocd.extend_from_slice(&(cd_offset as u32).to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    out_file
        .write_all(&eocd)
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    out_file.flush().map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    out_file
        .get_ref()
        .sync_all()
        .map_err(|e| AppError::from_io(e, Some(tmp_long)))?;
    Ok(())
}

#[cfg(test)]
fn read_zip_entries_for_test(path: &str) -> AppResult<Vec<(String, u16, Vec<u8>)>> {
    let bytes = fs::read(to_win32_long_path(path)).map_err(|e| AppError::from_io(e, Some(path)))?;
    let min_eocd = bytes.len().saturating_sub(MAX_EOCD_SCAN);
    let mut eocd_pos = None;
    for i in (min_eocd..bytes.len().saturating_sub(21)).rev() {
        if &bytes[i..i + 4] == b"PK\x05\x06" {
            eocd_pos = Some(i);
            break;
        }
    }
    let eocd = eocd_pos.ok_or_else(|| AppError::io("无效 ZIP：找不到 EOCD"))?;
    let count = u16::from_le_bytes([bytes[eocd + 10], bytes[eocd + 11]]) as usize;
    let cd_off = u32::from_le_bytes([
        bytes[eocd + 16], bytes[eocd + 17], bytes[eocd + 18], bytes[eocd + 19],
    ]) as usize;

    let mut pos = cd_off;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if &bytes[pos..pos + 4] != b"PK\x01\x02" {
            return Err(AppError::io("无效 ZIP 中央目录签名"));
        }
        let flags = u16::from_le_bytes([bytes[pos + 8], bytes[pos + 9]]);
        assert_ne!(flags & GPBF_UTF8, 0, "UTF-8 filename flag must be set");
        let method = u16::from_le_bytes([bytes[pos + 10], bytes[pos + 11]]);
        let comp_size = u32::from_le_bytes([
            bytes[pos + 20], bytes[pos + 21], bytes[pos + 22], bytes[pos + 23],
        ]) as usize;
        let name_len = u16::from_le_bytes([bytes[pos + 28], bytes[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[pos + 30], bytes[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([bytes[pos + 32], bytes[pos + 33]]) as usize;
        let lho = u32::from_le_bytes([
            bytes[pos + 42], bytes[pos + 43], bytes[pos + 44], bytes[pos + 45],
        ]) as usize;
        let name = String::from_utf8(bytes[pos + 46..pos + 46 + name_len].to_vec())
            .map_err(|e| AppError::io(format!("ZIP 文件名非 UTF-8: {e}")))?;

        let l_name_len = u16::from_le_bytes([bytes[lho + 26], bytes[lho + 27]]) as usize;
        let l_extra_len = u16::from_le_bytes([bytes[lho + 28], bytes[lho + 29]]) as usize;
        let data_start = lho + 30 + l_name_len + l_extra_len;
        let comp_data = &bytes[data_start..data_start + comp_size];
        let content = if method == METHOD_STORE {
            comp_data.to_vec()
        } else {
            let mut dec = flate2::read::DeflateDecoder::new(comp_data);
            let mut out_buf = Vec::new();
            dec.read_to_end(&mut out_buf)
                .map_err(|e| AppError::io(format!("解压失败: {e}")))?;
            out_buf
        };
        out.push((name, flags, content));
        pos += 46 + name_len + extra_len + comment_len;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn zip_utf8_names_directories_and_dotnet_extract_roundtrip() {
        let temp = tempfile::tempdir().unwrap();
        let src_dir = temp.path().join("中文目录 source");
        fs::create_dir_all(src_dir.join("子文件夹")).unwrap();
        fs::write(src_dir.join("你好 世界.txt"), "你好，Plume！Hello UTF-8".as_bytes()).unwrap();
        fs::write(src_dir.join("子文件夹").join("报告 (2026).md"), "# 标题\n内容".as_bytes()).unwrap();
        fs::write(temp.path().join("根文件%.txt"), b"percent literal").unwrap();

        let zip_path = temp.path().join("压缩包 测试.zip");
        write_zip_archive(
            &[
                src_dir.to_string_lossy().to_string(),
                temp.path().join("根文件%.txt").to_string_lossy().to_string(),
            ],
            &zip_path.to_string_lossy(),
            false,
        )
        .unwrap();

        // Refuse overwrite by default.
        assert!(write_zip_archive(
            &[src_dir.to_string_lossy().to_string()],
            &zip_path.to_string_lossy(),
            false,
        )
        .is_err());

        let entries = read_zip_entries_for_test(&zip_path.to_string_lossy()).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.0.as_str()).collect();
        assert!(names.contains(&"中文目录 source/"));
        assert!(names.contains(&"中文目录 source/你好 世界.txt"));
        assert!(names.contains(&"中文目录 source/子文件夹/报告 (2026).md"));
        assert!(names.contains(&"根文件%.txt"));

        for (name, _, data) in &entries {
            if name.ends_with("你好 世界.txt") {
                assert_eq!(data, "你好，Plume！Hello UTF-8".as_bytes());
            }
            if name.ends_with("报告 (2026).md") {
                assert_eq!(data, "# 标题\n内容".as_bytes());
            }
        }

        let extract_dir = temp.path().join("extracted");
        fs::create_dir(&extract_dir).unwrap();
        let zip_lit = zip_path.to_string_lossy().replace('\'', "''");
        let dest_lit = extract_dir.to_string_lossy().replace('\'', "''");
        let ps = format!(
            "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('{zip_lit}', '{dest_lit}')"
        );
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &ps])
            .output()
            .expect("run powershell ZipFile");
        assert!(
            out.status.success(),
            ".NET ZipFile extraction failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            fs::read_to_string(extract_dir.join("中文目录 source").join("你好 世界.txt")).unwrap(),
            "你好，Plume！Hello UTF-8"
        );
        assert_eq!(
            fs::read_to_string(
                extract_dir.join("中文目录 source").join("子文件夹").join("报告 (2026).md")
            )
            .unwrap(),
            "# 标题\n内容"
        );
        assert_eq!(fs::read(extract_dir.join("根文件%.txt")).unwrap(), b"percent literal");
    }
}