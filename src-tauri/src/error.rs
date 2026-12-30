use serde::Serialize;
use std::io;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    AccessDenied,
    NotFound,
    NotReady,
    Cancelled,
    InvalidName,
    InvalidArgument,
    AlreadyExists,
    Timeout,
    Io,
    Internal,
    External,
    Unavailable,
    Clipboard,
}

impl ErrorKind {
    pub fn code_str(self) -> &'static str {
        match self {
            Self::AccessDenied => "AccessDenied",
            Self::NotFound => "NotFound",
            Self::NotReady => "NotReady",
            Self::Cancelled => "Cancelled",
            Self::InvalidName => "InvalidName",
            Self::InvalidArgument => "InvalidArgument",
            Self::AlreadyExists => "AlreadyExists",
            Self::Timeout => "Timeout",
            Self::Io => "Io",
            Self::Internal => "Internal",
            Self::External => "External",
            Self::Unavailable => "Unavailable",
            Self::Clipboard => "Clipboard",
        }
    }
}

/// Unified IPC error. Serialized shape matches `src/types/fs.ts`:
/// `{ code: string, message: string, path?: string }`.
#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{code}: {message}")]
pub struct AppError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            code: kind.code_str().to_string(),
            message: message.into(),
            path: None,
        }
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn is_cancelled(&self) -> bool {
        self.code == ErrorKind::Cancelled.code_str()
    }

    pub fn access_denied(path: impl Into<String>) -> Self {
        Self::new(ErrorKind::AccessDenied, "访问被拒绝，请检查权限或以管理员身份运行")
            .with_path(path)
    }

    pub fn not_found(path: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, "文件或目录不存在").with_path(path)
    }

    pub fn not_ready(path: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotReady, "驱动器未就绪或网络位置暂时不可用").with_path(path)
    }

    pub fn cancelled() -> Self {
        Self::new(ErrorKind::Cancelled, "操作已取消")
    }

    pub fn invalid_name(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::InvalidName, message)
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::InvalidArgument, message)
    }

    pub fn already_exists(path: impl Into<String>) -> Self {
        Self::new(ErrorKind::AlreadyExists, "同名文件或文件夹已存在").with_path(path)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Timeout, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Io, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Internal, message)
    }

    pub fn external(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::External, message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Unavailable, message)
    }

    pub fn clipboard(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Clipboard, message)
    }

    pub fn from_io(err: io::Error, path: Option<&str>) -> Self {
        let code = err.raw_os_error().unwrap_or_default() as u32;
        let kind = match code {
            5 | 19 | 31 | 50 | 1307 => ErrorKind::AccessDenied,
            2 | 3 | 267 => ErrorKind::NotFound,
            21 | 22 | 1167 => ErrorKind::NotReady,
            80 | 183 => ErrorKind::AlreadyExists,
            123 | 206 => ErrorKind::InvalidName,
            995 | 1223 => ErrorKind::Cancelled,
            _ => match err.kind() {
                io::ErrorKind::PermissionDenied => ErrorKind::AccessDenied,
                io::ErrorKind::NotFound => ErrorKind::NotFound,
                io::ErrorKind::AlreadyExists => ErrorKind::AlreadyExists,
                _ => ErrorKind::Io,
            },
        };
        let mut out = Self::new(kind, friendly_io_message(kind, code, &err.to_string()));
        if let Some(p) = path {
            out.path = Some(p.to_string());
        }
        out
    }

    pub fn from_win32_code(code: u32, path: impl AsRef<str>) -> Self {
        Self::from_io(io::Error::from_raw_os_error(code as i32), Some(path.as_ref()))
    }

    pub fn from_windows(err: windows::core::Error, path: Option<&str>) -> Self {
        let hresult = err.code().0 as u32;
        if (hresult & 0xFFFF_0000) == 0x8007_0000 {
            return Self::from_io(
                io::Error::from_raw_os_error((hresult & 0xFFFF) as i32),
                path,
            );
        }
        if hresult == 0x8007_007B || hresult == 0x8000_0057 {
            return Self::new(ErrorKind::InvalidName, "文件名或参数无效")
                .with_path(path.unwrap_or(""));
        }
        let mut out = Self::new(
            ErrorKind::External,
            format!("Shell/COM 调用失败 (0x{hresult:08X})：{err}"),
        );
        if let Some(p) = path {
            out.path = Some(p.to_string());
        }
        out
    }

    pub fn join_failed(context: &str) -> Self {
        Self::new(ErrorKind::Internal, format!("后台任务异常结束：{context}"))
    }
}

fn friendly_io_message(kind: ErrorKind, code: u32, fallback: &str) -> String {
    match code {
        5 => "访问被拒绝（权限不足）".to_string(),
        32 | 33 => "文件正被其他程序占用，请稍后重试".to_string(),
        2 => "指定文件不存在".to_string(),
        3 => "指定路径不存在".to_string(),
        21 | 22 => "驱动器未就绪".to_string(),
        80 | 183 => "目标位置已存在同名项目".to_string(),
        995 | 1223 => "操作已取消".to_string(),
        123 => "文件名、目录名或卷标语法不正确".to_string(),
        206 => "文件名或扩展名太长".to_string(),
        _ => match kind {
            ErrorKind::AccessDenied => format!("访问被拒绝：{fallback}"),
            ErrorKind::NotFound => format!("路径不存在：{fallback}"),
            ErrorKind::NotReady => format!("设备未就绪：{fallback}"),
            _ => format!("{fallback}（系统错误码 {code}）"),
        },
    }
}

impl From<io::Error> for AppError {
    fn from(err: io::Error) -> Self {
        Self::from_io(err, None)
    }
}

impl From<windows::core::Error> for AppError {
    fn from(err: windows::core::Error) -> Self {
        Self::from_windows(err, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_ipc_code_and_message() {
        let err = AppError::access_denied(r"C:\secret");
        let val = serde_json::to_value(&err).unwrap();
        assert_eq!(val["code"], "AccessDenied");
        assert!(val["message"].as_str().unwrap().contains("访问被拒绝"));
        assert_eq!(val["path"], r"C:\secret");
        assert_eq!(AppError::cancelled().code, "Cancelled");
        assert!(AppError::cancelled().is_cancelled());
    }
}
