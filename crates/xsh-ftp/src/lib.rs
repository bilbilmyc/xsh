//! XSH-owned plain FTP client. Passive mode, binary transfers, UTF-8
//! filename negotiation, optional anonymous login. No TLS in this version.
//!
//! The crate is intentionally narrow: it exposes one `FtpClient` that
//! implements the file-system surface XSH's transfer manager needs (browse,
//! stat, mkdir, rename, delete, upload stream, download stream). It does
//! not try to be a general-purpose FTP library.

use anyhow::Result;
use std::net::SocketAddr;
use suppaftp::FtpError;
use suppaftp::tokio::AsyncFtpStream;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::lookup_host;
use xsh_domain::{RemoteEntry, RemoteFileType};

#[derive(Debug, Clone)]
pub struct FtpConnectOptions {
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `None` means anonymous login (or empty password).
    pub password: Option<String>,
    pub anonymous: bool,
    /// TCP connect timeout.
    pub timeout: std::time::Duration,
}

#[derive(Debug, thiserror::Error)]
pub enum FtpClientError {
    #[error("FTP connect failed: {0}")]
    Connect(String),
    #[error("FTP login failed: {0}")]
    Login(String),
    #[error("FTP operation failed: {0}")]
    Operation(String),
    #[error("FTP transfer failed: {0}")]
    Transfer(String),
}

pub struct FtpClient {
    inner: AsyncFtpStream,
    /// `host:port` key used by the transfer scheduler for per-host fairness.
    endpoint_key: String,
}

impl FtpClient {
    pub async fn connect(options: FtpConnectOptions) -> Result<Self, FtpClientError> {
        let endpoint_key = format!("{}:{}", options.host.to_ascii_lowercase(), options.port);
        let addrs: Vec<SocketAddr> = lookup_host((options.host.as_str(), options.port))
            .await
            .map_err(|error| FtpClientError::Connect(format!("{error}")))?
            .collect();
        let Some(address) = addrs.first().copied() else {
            return Err(FtpClientError::Connect(format!(
                "could not resolve {}:{}",
                options.host, options.port
            )));
        };
        let mut inner = AsyncFtpStream::connect_timeout(address, options.timeout)
            .await
            .map_err(|error| FtpClientError::Connect(format_ftp_error(&error)))?;
        // NAT workaround: some servers (proftpd behind NAT) report their
        // internal IP in PASV responses; replace it with the control
        // connection's peer IP so the data connection actually reaches
        // the server.
        inner.set_passive_nat_workaround(true);
        // Negotiate UTF-8 filenames (RFC 2640); failure is non-fatal — the
        // server will fall back to its default encoding.
        let _ = inner.opts("UTF8", Some("ON")).await;

        let username: String = if options.anonymous {
            "anonymous".into()
        } else {
            options.username.clone()
        };
        let password: String = options
            .password
            .clone()
            .unwrap_or_else(|| "anonymous@".into());
        inner
            .login(username.as_str(), password.as_str())
            .await
            .map_err(|error| FtpClientError::Login(format_ftp_error(&error)))?;
        // Binary transfers only; XSH does not expose ASCII mode.
        inner
            .transfer_type(suppaftp::types::FileType::Binary)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        Ok(Self {
            inner,
            endpoint_key,
        })
    }

    pub fn endpoint_key(&self) -> &str {
        &self.endpoint_key
    }

    /// Change to the given directory and ask the server for its absolute
    /// path. Many servers return a quoted path with trailing garbage; the
    /// normalization below strips both.
    pub async fn canonicalize(&mut self, path: &str) -> Result<String, FtpClientError> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(FtpClientError::Operation("empty remote path".into()));
        }
        self.inner
            .cwd(trimmed)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        let pwd = self
            .inner
            .pwd()
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        Ok(normalize_pwd(&pwd))
    }

    /// List entries under `path`. Tries MLSD first; falls back to LIST when
    /// the server does not implement MLSD (common on embedded devices).
    pub async fn list_directory(&mut self, path: &str) -> Result<Vec<RemoteEntry>, FtpClientError> {
        let canonical = self.canonicalize(path).await?;
        let entries = match self.mlsd(&canonical).await {
            Ok(entries) => entries,
            Err(_) => self.list_fallback(&canonical).await?,
        };
        Ok(entries)
    }

    async fn mlsd(&mut self, canonical: &str) -> Result<Vec<RemoteEntry>, FtpClientError> {
        let lines = self
            .inner
            .mlsd(Some(canonical))
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        let mut entries = Vec::with_capacity(lines.len());
        for line in lines {
            let Some(parsed) = parse_mlsd_line(&line, canonical) else {
                continue;
            };
            entries.push(parsed);
        }
        Ok(entries)
    }

    /// Fallback for servers without MLSD: use LIST and parse the classic
    /// Unix `ls -l` shape. Returns an error if every line fails to parse so
    /// the caller can surface a clear "server dialect unsupported" message.
    async fn list_fallback(&mut self, canonical: &str) -> Result<Vec<RemoteEntry>, FtpClientError> {
        let lines = self
            .inner
            .list(Some(canonical))
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        let mut entries = Vec::new();
        let mut failed = 0usize;
        for line in lines {
            if line.trim().is_empty() {
                continue;
            }
            match parse_list_line(&line, canonical) {
                Some(entry) => entries.push(entry),
                None => failed += 1,
            }
        }
        if entries.is_empty() && failed > 0 {
            return Err(FtpClientError::Operation(
                "服务器 LIST 格式不受支持（非 Unix 风格），无法列出目录".into(),
            ));
        }
        Ok(entries)
    }

    pub async fn stat(&mut self, path: &str) -> Result<RemoteEntry, FtpClientError> {
        let trimmed = path.trim().trim_end_matches('/');
        if trimmed.is_empty() || trimmed == "/" {
            return Ok(RemoteEntry {
                name: "/".into(),
                path: "/".into(),
                file_type: RemoteFileType::Directory,
                size: 0,
                modified_at_unix: None,
                permissions: None,
                owner: None,
                group: None,
            });
        }
        let parent = parent_path(trimmed);
        let file_name = trimmed.rsplit('/').next().unwrap_or(trimmed).to_owned();
        let entries = self.list_directory(&parent).await?;
        entries
            .into_iter()
            .find(|entry| entry.name == file_name)
            .ok_or_else(|| FtpClientError::Operation(format!("remote path not found: {trimmed}")))
    }

    pub async fn create_directory(&mut self, path: &str) -> Result<(), FtpClientError> {
        self.inner
            .mkdir(path)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))
    }

    pub async fn remove_file(&mut self, path: &str) -> Result<(), FtpClientError> {
        self.inner
            .rm(path)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))
    }

    /// Remove an empty directory. Use [`remove_directory_recursive`] for
    /// trees that may contain children.
    pub async fn remove_directory(&mut self, path: &str) -> Result<(), FtpClientError> {
        self.inner
            .rmdir(path)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))
    }

    /// Depth-first recursive delete. FTP has no recursive delete, so we
    /// walk the tree ourselves. Symlinks are removed as files without
    /// descending into their targets (cycle-safe).
    pub async fn remove_directory_recursive(&mut self, path: &str) -> Result<(), FtpClientError> {
        let canonical = self.canonicalize(path).await?;
        self.remove_directory_recursive_inner(&canonical, 0).await
    }

    async fn remove_directory_recursive_inner(
        &mut self,
        path: &str,
        depth: usize,
    ) -> Result<(), FtpClientError> {
        if depth > 64 {
            return Err(FtpClientError::Operation(format!(
                "目录嵌套超过 64 层，停止递归删除：{path}"
            )));
        }
        let entries = self.list_directory(path).await?;
        for entry in entries {
            match entry.file_type {
                RemoteFileType::Directory => {
                    Box::pin(self.remove_directory_recursive_inner(&entry.path, depth + 1)).await?;
                }
                _ => {
                    self.remove_file(&entry.path).await?;
                }
            }
        }
        self.remove_directory(path).await
    }

    pub async fn rename(&mut self, from: &str, to: &str) -> Result<(), FtpClientError> {
        self.inner
            .rename(from, to)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))
    }

    /// Open a readable stream for `path`. The caller MUST read the stream
    /// to EOF so the server closes the data connection cleanly. Dropping
    /// early closes the data connection and loses the completion reply.
    pub async fn open_read(
        &mut self,
        path: &str,
    ) -> Result<Box<dyn AsyncRead + Send + Unpin>, FtpClientError> {
        let stream = self
            .inner
            .retr_as_stream(path)
            .await
            .map_err(|error| FtpClientError::Transfer(format_ftp_error(&error)))?;
        Ok(Box::new(stream))
    }

    /// The returned offset is the start of the *opened* RETR stream. Only
    /// discard a local checkpoint after a replacement stream actually opens.
    pub async fn open_read_from(
        &mut self,
        path: &str,
        offset: u64,
    ) -> Result<(Box<dyn AsyncRead + Send + Unpin>, u64), FtpClientError> {
        if let Ok(restart) = usize::try_from(offset)
            && restart > 0
        {
            self.inner
                .resume_transfer(restart)
                .await
                .map_err(|e| FtpClientError::Transfer(format_ftp_error(&e)))?;
            match self.inner.retr_as_stream(path).await {
                Ok(stream) => return Ok((Box::new(stream), offset)),
                // suppaftp sends REST directly before RETR and consumes the
                // offset even on failure. Some servers reject REST or its offset.
                Err(FtpError::UnexpectedResponse(reply))
                    if matches!(reply.status as u32, 500..=504 | 550 | 551 | 554) => {}
                Err(error) => return Err(FtpClientError::Transfer(format_ftp_error(&error))),
            }
        }
        Ok((self.open_read(path).await?, 0))
    }

    /// Open a writable stream for `path`. The stream truncates/creates;
    /// use [`open_append`](Self::open_append) for resume. Call
    /// [`finish_write`](Self::finish_write) after shutdown to learn the
    /// server's completion reply.
    pub async fn open_write(
        &mut self,
        path: &str,
    ) -> Result<Box<dyn FtpWriteStream>, FtpClientError> {
        let stream = self
            .inner
            .put_with_stream(path)
            .await
            .map_err(|error| FtpClientError::Transfer(format_ftp_error(&error)))?;
        Ok(Box::new(FtpWriter::new(stream)))
    }

    /// Open an appending writable stream for `path` (used for upload resume).
    pub async fn open_append(
        &mut self,
        path: &str,
    ) -> Result<Box<dyn FtpWriteStream>, FtpClientError> {
        let stream = self
            .inner
            .append_with_stream(path)
            .await
            .map_err(|error| FtpClientError::Transfer(format_ftp_error(&error)))?;
        Ok(Box::new(FtpWriter::new(stream)))
    }

    /// Total size of the remote file, used to pre-fill transfer totals.
    pub async fn file_size(&mut self, path: &str) -> Result<u64, FtpClientError> {
        let size = self
            .inner
            .size(path)
            .await
            .map_err(|error| FtpClientError::Operation(format_ftp_error(&error)))?;
        u64::try_from(size)
            .map_err(|_| FtpClientError::Operation(format!("file size overflow: {size}")))
    }

    pub async fn quit(mut self) -> Result<(), FtpClientError> {
        let _ = self.inner.quit().await;
        Ok(())
    }
}

fn format_ftp_error(error: &FtpError) -> String {
    match error {
        FtpError::ConnectionError(inner) => format!("connection: {inner}"),
        FtpError::UnexpectedResponse(response) => {
            let body = String::from_utf8_lossy(&response.body);
            format!("unexpected {} {}", response.status, body.trim())
        }
        other => format!("{other}"),
    }
}

/// Trait that combines `AsyncWrite` with the ability to finalize the FTP
/// transfer (read the server's completion reply). Object-safe so the upload
/// loop can hold a `Box<dyn FtpWriteStream>`.
pub trait FtpWriteStream: AsyncWrite + Send + Unpin {
    /// Consume the writer and read the server's 226 completion reply. Must
    /// be called after `shutdown()`; otherwise the next FTP command reads
    /// a stale reply from the control connection.
    fn finish(
        self: Box<Self>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), FtpClientError>> + Send>>;
}

/// Type-erased writer that owns a `TransferStream`. Dropping without
/// `shutdown` leaves the partial file; the caller MUST call
/// `AsyncWrite::shutdown` and then `finish` to learn the server's
/// completion reply.
struct FtpWriter<T: suppaftp::tokio::TokioTlsStream + Send> {
    inner: Option<suppaftp::tokio::TransferStream<T>>,
}

impl<T: suppaftp::tokio::TokioTlsStream + Send> FtpWriter<T> {
    fn new(stream: suppaftp::tokio::TransferStream<T>) -> Self {
        Self {
            inner: Some(stream),
        }
    }
}

impl<T: suppaftp::tokio::TokioTlsStream + Send + Unpin + 'static> FtpWriteStream for FtpWriter<T> {
    fn finish(
        mut self: Box<Self>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), FtpClientError>> + Send>>
    {
        Box::pin(async move {
            let stream = self
                .inner
                .take()
                .ok_or_else(|| FtpClientError::Transfer("writer already finished".into()))?;
            stream
                .finish()
                .await
                .map_err(|error| FtpClientError::Transfer(format_ftp_error(&error)))
        })
    }
}

impl<T: suppaftp::tokio::TokioTlsStream + Send + Unpin> AsyncWrite for FtpWriter<T> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let inner = self.inner.as_mut().expect("writer already taken");
        std::pin::Pin::new(inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let inner = self.inner.as_mut().expect("writer already taken");
        std::pin::Pin::new(inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let inner = self.inner.as_mut().expect("writer already taken");
        std::pin::Pin::new(inner).poll_shutdown(cx)
    }
}

/// PWD replies often come back quoted (`"/pub"`); strip quotes and any
/// trailing slash so the UI sees a normalized absolute path.
fn normalize_pwd(pwd: &str) -> String {
    let trimmed = pwd.trim();
    let unquoted = trimmed.trim_matches('"');
    if unquoted == "/" {
        "/".into()
    } else {
        unquoted.trim_end_matches('/').to_owned()
    }
}

fn parent_path(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => "/".into(),
        Some(index) => trimmed[..index].to_owned(),
        None => "/".into(),
    }
}

/// Build a child path. FTP servers usually accept `/` separators regardless
/// of platform; we always use `/`.
fn join_remote(parent: &str, child: &str) -> String {
    if parent == "/" {
        format!("/{child}")
    } else {
        format!("{parent}/{child}")
    }
}

fn parse_mlsd_line(line: &str, parent: &str) -> Option<RemoteEntry> {
    // MLSD facts are `key=value;... name` separated by `; `. The entry name
    // is everything after the last `; `.
    let (facts, name) = line.split_once("; ")?;
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut file_type = RemoteFileType::Other;
    let mut size = 0u64;
    let mut modified_at_unix: Option<u64> = None;
    for fact in facts.split(';') {
        let Some((key, value)) = fact.split_once('=') else {
            continue;
        };
        match key.trim().to_ascii_lowercase().as_str() {
            "type" => {
                file_type = match value.to_ascii_lowercase().as_str() {
                    "file" => RemoteFileType::File,
                    "dir" | "cdir" | "pdir" => RemoteFileType::Directory,
                    "os.unix=slink" | "slink" => RemoteFileType::Symlink,
                    _ => RemoteFileType::Other,
                };
            }
            "size" => {
                size = value.parse().unwrap_or(0);
            }
            "modify" => {
                // MLSD modify fact is YYYYMMDDHHMMSS[.sss] in UTC.
                modified_at_unix = parse_mlsd_timestamp(value);
            }
            _ => {}
        }
    }
    let path = join_remote(parent, name);
    Some(RemoteEntry {
        name: name.to_owned(),
        path,
        file_type,
        size,
        modified_at_unix,
        permissions: None,
        owner: None,
        group: None,
    })
}

fn parse_mlsd_timestamp(value: &str) -> Option<u64> {
    // Parse `YYYYMMDDHHMMSS` as UTC. We implement the arithmetic manually
    // to avoid pulling chrono into this crate.
    let digits: String = value
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(14)
        .collect();
    if digits.len() < 14 {
        return None;
    }
    let year: i64 = digits[0..4].parse().ok()?;
    let month: i64 = digits[4..6].parse().ok()?;
    let day: i64 = digits[6..8].parse().ok()?;
    let hour: i64 = digits[8..10].parse().ok()?;
    let minute: i64 = digits[10..12].parse().ok()?;
    let second: i64 = digits[12..14].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(ymd_hms_to_unix(year, month, day, hour, minute, second))
}

/// Days-from-civil algorithm (Howard Hinnant); returns Unix seconds for the
/// given UTC date. No chrono dependency.
fn ymd_hms_to_unix(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> u64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second;
    seconds.max(0) as u64
}

/// Parse a classic Unix `ls -l` line produced by LIST. We only handle the
/// most common shape (permissions, links, owner, group, size, month, day,
/// time/year, name). Returns `None` for anything else so the caller can
/// count how many lines were unrecognized.
fn parse_list_line(line: &str, parent: &str) -> Option<RemoteEntry> {
    let mut parts = line.split_whitespace();
    let permissions = parts.next()?;
    if permissions.len() < 10 {
        return None;
    }
    let file_type = match permissions.as_bytes().first()? {
        b'd' => RemoteFileType::Directory,
        b'-' => RemoteFileType::File,
        b'l' => RemoteFileType::Symlink,
        _ => RemoteFileType::Other,
    };
    // links
    parts.next()?;
    let owner = parts.next()?.to_owned();
    let group = parts.next()?.to_owned();
    let size: u64 = parts.next()?.parse().ok()?;
    // month
    parts.next()?;
    // day
    parts.next()?;
    // time or year — we don't convert it to epoch here (would need tz);
    // leave mtime unknown rather than guessing.
    parts.next()?;
    let name = parts.next()?.to_owned();
    if name == "." || name == ".." {
        return None;
    }
    let path = join_remote(parent.trim_end_matches('/'), &name);
    Some(RemoteEntry {
        name,
        path,
        file_type,
        size,
        modified_at_unix: None,
        permissions: None,
        owner: Some(owner),
        group: Some(group),
    })
}

#[allow(dead_code)]
fn _assert_send<T: Send>() {}
#[allow(dead_code)]
fn _assert_streams_send() {
    _assert_send::<Box<dyn AsyncRead + Send + Unpin>>();
    _assert_send::<Box<dyn AsyncWrite + Send + Unpin>>();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_pwd_strips_quotes_and_trailing_slashes() {
        assert_eq!(normalize_pwd("\"/pub/\""), "/pub");
        assert_eq!(normalize_pwd("\"/\""), "/");
        assert_eq!(normalize_pwd("/home/user"), "/home/user");
    }

    #[test]
    fn parent_path_handles_root_and_nested() {
        assert_eq!(parent_path("/a"), "/");
        assert_eq!(parent_path("/a/b"), "/a");
        assert_eq!(parent_path("/"), "/");
    }

    #[test]
    fn join_remote_builds_absolute_paths() {
        assert_eq!(join_remote("/", "etc"), "/etc");
        assert_eq!(join_remote("/pub", "file.txt"), "/pub/file.txt");
    }

    #[test]
    fn parse_mlsd_line_handles_type_size_modify() {
        let line = "type=file;size=1024;modify=20240102030405; file.txt";
        let entry = parse_mlsd_line(line, "/pub").expect("parse");
        assert_eq!(entry.name, "file.txt");
        assert_eq!(entry.path, "/pub/file.txt");
        assert_eq!(entry.file_type, RemoteFileType::File);
        assert_eq!(entry.size, 1024);
        assert!(entry.modified_at_unix.is_some());
    }

    #[test]
    fn parse_mlsd_line_skips_dot_entries() {
        assert!(parse_mlsd_line("type=dir; .", "/").is_none());
        assert!(parse_mlsd_line("type=dir; ..", "/").is_none());
    }

    #[test]
    fn parse_list_line_handles_unix_ls_shape() {
        let line = "-rw-r--r--    1 user  group  2048 Jan  3 14:25 notes.txt";
        let entry = parse_list_line(line, "/pub").expect("parse");
        assert_eq!(entry.name, "notes.txt");
        assert_eq!(entry.path, "/pub/notes.txt");
        assert_eq!(entry.file_type, RemoteFileType::File);
        assert_eq!(entry.size, 2048);
    }

    #[test]
    fn parse_list_line_handles_directory() {
        let line = "drwxr-xr-x    2 user  group  4096 Feb 10  2023 archive";
        let entry = parse_list_line(line, "/").expect("parse");
        assert_eq!(entry.file_type, RemoteFileType::Directory);
        assert_eq!(entry.path, "/archive");
    }

    #[test]
    fn ymd_hms_matches_known_epoch() {
        // 1970-01-01 00:00:00 UTC -> 0
        assert_eq!(ymd_hms_to_unix(1970, 1, 1, 0, 0, 0), 0);
        // 2024-01-01 00:00:00 UTC -> 1704067200
        assert_eq!(ymd_hms_to_unix(2024, 1, 1, 0, 0, 0), 1_704_067_200);
    }
}
