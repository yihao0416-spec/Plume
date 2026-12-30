use std::fs::{self, File};
use std::io::Read;
use std::time::Instant;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{normalize_display_path, to_win32_long_path};

const STREAM_BUF_SIZE: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHashResult {
    pub algorithm: String,
    pub hex: String,
    pub file_size: u64,
    pub elapsed_ms: u64,
    pub path: String,
}

fn to_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Streaming RFC 1321 MD5 implementation (no extra crate dependency).
pub struct Md5 {
    state: [u32; 4],
    total_len: u64,
    buffer: [u8; 64],
    buffer_len: usize,
}

impl Default for Md5 {
    fn default() -> Self {
        Self::new()
    }
}

impl Md5 {
    pub fn new() -> Self {
        Self {
            state: [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476],
            total_len: 0,
            buffer: [0u8; 64],
            buffer_len: 0,
        }
    }

    fn compress(state: &mut [u32; 4], block: &[u8]) {
        const S: [u32; 64] = [
            7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
            5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
            4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
            6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
        ];
        const K: [u32; 64] = [
            0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
            0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
            0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
            0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
            0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
            0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
            0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
            0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
            0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
            0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
            0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
            0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
            0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
            0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
            0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
            0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
        ];

        let mut m = [0u32; 16];
        for (i, chunk) in block[..64].chunks_exact(4).enumerate() {
            m[i] = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }

        let (mut a, mut b, mut c, mut d) = (state[0], state[1], state[2], state[3]);
        for i in 0..64 {
            let (f, g) = if i < 16 {
                ((b & c) | (!b & d), i)
            } else if i < 32 {
                ((d & b) | (!d & c), (5 * i + 1) % 16)
            } else if i < 48 {
                (b ^ c ^ d, (3 * i + 5) % 16)
            } else {
                (c ^ (b | !d), (7 * i) % 16)
            };
            let next_b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = d;
            d = c;
            c = b;
            b = next_b;
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buffer_len > 0 {
            let need = 64 - self.buffer_len;
            let take = need.min(data.len());
            self.buffer[self.buffer_len..self.buffer_len + take].copy_from_slice(&data[..take]);
            self.buffer_len += take;
            data = &data[take..];
            if self.buffer_len == 64 {
                Self::compress(&mut self.state, &self.buffer);
                self.buffer_len = 0;
            }
        }
        while data.len() >= 64 {
            Self::compress(&mut self.state, &data[..64]);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    pub fn finalize(mut self) -> [u8; 16] {
        let bit_len = self.total_len.wrapping_mul(8);
        let mut padding = [0u8; 128];
        padding[0] = 0x80;
        let pad_len = if self.buffer_len < 56 {
            56 - self.buffer_len
        } else {
            120 - self.buffer_len
        };
        padding[pad_len..pad_len + 8].copy_from_slice(&bit_len.to_le_bytes());
        self.update(&padding[..pad_len + 8]);

        let mut out = [0u8; 16];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
        }
        out
    }
}

pub fn compute_hash_sync(path: &str, algorithm: &str) -> AppResult<FileHashResult> {
    let algo = algorithm.trim().to_ascii_lowercase();
    if algo != "md5" && algo != "sha256" {
        return Err(AppError::invalid_argument(format!(
            "不支持的哈希算法 “{algorithm}”，仅支持 md5 或 sha256"
        )));
    }

    // Literal path semantics: never expand `%VAR%` from file names.
    let clean = normalize_display_path(path);
    if clean.is_empty() || clean == crate::fs_engine::path_utils::THIS_PC_VIRTUAL_PATH {
        return Err(AppError::invalid_argument("无效的文件路径"));
    }
    let long_path = to_win32_long_path(&clean);
    let meta = fs::metadata(&long_path)
        .map_err(|e| AppError::from_io(e, Some(&clean)))?;
    if meta.is_dir() {
        return Err(AppError::invalid_argument("无法计算文件夹的哈希值，请选择文件"));
    }

    let mut file = File::open(&long_path)
        .map_err(|e| AppError::from_io(e, Some(&clean)))?;
    let started = Instant::now();
    let mut buf = vec![0u8; STREAM_BUF_SIZE];

    let hex = if algo == "md5" {
        let mut hasher = Md5::new();
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| AppError::from_io(e, Some(&clean)))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        to_hex_lower(&hasher.finalize())
    } else {
        let mut hasher = Sha256::new();
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| AppError::from_io(e, Some(&clean)))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        to_hex_lower(&hasher.finalize())
    };

    Ok(FileHashResult {
        algorithm: algo,
        hex,
        file_size: meta.len(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        path: clean,
    })
}

#[tauri::command]
pub async fn compute_file_hash(
    path: String,
    algorithm: String,
) -> AppResult<FileHashResult> {
    tokio::task::spawn_blocking(move || compute_hash_sync(&path, &algorithm))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn md5_rfc1321_vectors() {
        let vectors = [
            ("", "d41d8cd98f00b204e9800998ecf8427e"),
            ("a", "0cc175b9c0f1b6a831c399e269772661"),
            ("abc", "900150983cd24fb0d6963f7d28e17f72"),
            ("message digest", "f96b697d7cb7938d525a2f31aaf161d0"),
            (
                "abcdefghijklmnopqrstuvwxyz",
                "c3fcd3d76192e4007dfb496cca67e13b",
            ),
            (
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
                "d174ab98d277d9f5a5611c2c9f419d9f",
            ),
        ];
        for (input, expected) in vectors {
            let mut h = Md5::new();
            h.update(input.as_bytes());
            assert_eq!(to_hex_lower(&h.finalize()), expected, "vector: {input:?}");
        }
    }

    #[test]
    fn sha256_standard_vectors_and_invalid_algorithm() {
        let temp = tempfile::tempdir().unwrap();
        let p = temp.path().join("vectors.bin");
        fs::write(&p, b"abc").unwrap();
        let path_str = p.to_string_lossy().to_string();

        let r = compute_hash_sync(&path_str, "sha256").unwrap();
        assert_eq!(
            r.hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(r.algorithm, "sha256");
        assert_eq!(r.file_size, 3);

        fs::write(&p, b"").unwrap();
        let r2 = compute_hash_sync(&path_str, "SHA-256".replace('-', "").as_str()).unwrap();
        assert_eq!(
            r2.hex,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert!(compute_hash_sync(&path_str, "crc32").is_err());
        assert!(compute_hash_sync(&path_str, "").is_err());
    }

    #[test]
    fn streaming_multichunk_matches_oneshot_reference() {
        let temp = tempfile::tempdir().unwrap();
        let p = temp.path().join("large_chunk_test.bin");
        // 600 KiB + 123 bytes (non-multiple of 256 KiB stream buffer and 64-byte MD5 block).
        let data: Vec<u8> = (0..(600 * 1024 + 123)).map(|i| ((i * 31 + 7) % 251) as u8).collect();
        fs::write(&p, &data).unwrap();
        let path_str = p.to_string_lossy().to_string();

        let expected_sha: String = to_hex_lower(&Sha256::digest(&data));
        let sha = compute_hash_sync(&path_str, "sha256").unwrap();
        assert_eq!(sha.hex, expected_sha);
        assert_eq!(sha.file_size, data.len() as u64);

        // Compare streaming MD5 in irregular chunk sizes against reference block chunking.
        let mut reference = Md5::new();
        reference.update(&data);
        let expected_md5 = to_hex_lower(&reference.finalize());
        let md5 = compute_hash_sync(&path_str, "md5").unwrap();
        assert_eq!(md5.hex, expected_md5);
        assert_eq!(md5.hex.len(), 32);

        // Also feed Md5::update in irregular small slices (padding boundary 55, 56, 63, 64).
        for len in [0usize, 1, 55, 56, 57, 63, 64, 65, 127, 128, 1000] {
            let mut h1 = Md5::new();
            h1.update(&data[..len]);
            let mut h2 = Md5::new();
            for chunk in data[..len].chunks(7) {
                h2.update(chunk);
            }
            assert_eq!(
                to_hex_lower(&h1.finalize()),
                to_hex_lower(&h2.finalize()),
                "irregular streaming mismatch at len={len}"
            );
        }
    }

    #[test]
    fn literal_percent_filename_and_directory_rejection() {
        let temp = tempfile::tempdir().unwrap();
        std::env::set_var("PLUME_HASH_DECOY", "wrong_dir");
        let literal_name = "%PLUME_HASH_DECOY%_file.txt";
        let real_path = temp.path().join(literal_name);
        let mut f = File::create(&real_path).unwrap();
        f.write_all(b"literal percent content").unwrap();
        f.sync_all().unwrap();

        let r = compute_hash_sync(&real_path.to_string_lossy(), "md5").unwrap();
        assert_eq!(r.hex, "88d53985efc10cb75b3c6fd8054b1846");
        assert!(r.path.contains(literal_name), "literal % path must not be env-expanded");

        // Directory must be rejected.
        assert!(compute_hash_sync(&temp.path().to_string_lossy(), "sha256").is_err());
        std::env::remove_var("PLUME_HASH_DECOY");
    }
}
