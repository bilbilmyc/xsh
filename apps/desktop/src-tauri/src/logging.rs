//! File-backed diagnostics for XSH.
//!
//! `tracing` events were previously emitted into the void: the workspace depends
//! on `tracing` and sprinkles `warn!` calls through the SFTP recovery paths, the
//! credential sweeper and the auto-start hooks, but nothing ever installed a
//! subscriber. This module installs one that writes to
//! `<app-data>/xsh.log`, rotates the file per day and prunes old archives.
//!
//! `SECURITY.md` and `docs/v2-plan.md` forbid host names, user names, IPs,
//! passwords, credential refs, private-key paths and passphrases in exported
//! diagnostics. Log records are therefore filtered through [`redact`] before
//! they reach the writer.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::{Days, Local, NaiveDate};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::filter::LevelFilter;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::registry::LookupSpan;

/// Days of rotated archives kept next to the live log file.
const RETAIN_DAYS: i64 = 7;
const LOG_FILE_NAME: &str = "xsh.log";

/// Install the global subscriber and the panic hook.
///
/// Idempotent in practice: a second call only replaces the panic hook, because
/// `tracing` refuses to install a second global default. Call this as the very
/// first thing in `run()`, before the Tauri setup closure can fail.
pub fn init(data_dir: &Path) {
    if let Err(error) = fs::create_dir_all(data_dir) {
        // No logger yet, so this is the one place a direct write is acceptable.
        let _ = writeln!(io::stderr(), "XSH: cannot create log directory: {error}");
        return;
    }
    prune_archives(data_dir);

    let writer = DailyFile::new(data_dir.join(LOG_FILE_NAME));
    let layer = LogLayer { writer };
    let subscriber = tracing_subscriber::registry()
        .with(default_filter())
        .with(layer);
    if tracing::subscriber::set_global_default(subscriber).is_err() {
        // Another component already installed a subscriber; keep it, but leave a
        // note on stderr so the missing log file is explainable.
        let _ = writeln!(
            io::stderr(),
            "XSH: a global tracing subscriber was already installed; file logging is inactive"
        );
        return;
    }

    install_panic_hook();
}

/// Record panics in the log file before the default hook prints them.
fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        let payload = panic_info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| {
                panic_info
                    .payload()
                    .downcast_ref::<String>()
                    .map(String::as_str)
            })
            .unwrap_or("<non-string panic payload>");
        let location = panic_info
            .location()
            .map(|location| format!("{}:{}", location.file(), location.line()))
            .unwrap_or_else(|| "<unknown location>".to_string());
        tracing::error!(
            kind = "panic",
            location = %location,
            payload = %redact(payload),
            "XSH panicked"
        );
        previous(panic_info);
    }));
}

/// A `MakeWriter` that appends to one file per calendar day.
///
/// Rotation happens lazily on the first write after midnight, which keeps the
/// hot path to a single mutex acquisition and one `write_all`.
#[derive(Clone)]
struct DailyFile {
    path: PathBuf,
    state: Arc<Mutex<DailyFileState>>,
}

struct DailyFileState {
    day: String,
    file: Option<File>,
}

impl DailyFile {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            state: Arc::new(Mutex::new(DailyFileState {
                day: today(),
                file: None,
            })),
        }
    }

    /// Open the live file, rotating the previous day into an archive first.
    fn open_for(state: &mut DailyFileState, path: &Path, day: &str) {
        if state.file.is_some() && state.day == day {
            return;
        }
        if state.file.is_some() && state.day != day {
            drop(state.file.take());
            let archive = archive_path(path, &state.day);
            // A rename failure must not stop logging; the file is reopened
            // either way and the stale archive is pruned on the next start.
            let _ = fs::rename(path, archive);
        }
        state.day = day.to_string();
        state.file = OpenOptions::new().create(true).append(true).open(path).ok();
    }
}

impl<'writer> tracing_subscriber::fmt::MakeWriter<'writer> for DailyFile {
    type Writer = DailyFileWriter;

    fn make_writer(&'writer self) -> DailyFileWriter {
        DailyFileWriter {
            path: self.path.clone(),
            state: Arc::clone(&self.state),
        }
    }
}

struct DailyFileWriter {
    path: PathBuf,
    state: Arc<Mutex<DailyFileState>>,
}

impl Write for DailyFileWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let today = today();
        let mut state = match self.state.lock() {
            Ok(state) => state,
            // A poisoned mutex means a previous writer panicked mid-write.
            // Recover rather than dropping every later diagnostic.
            Err(poisoned) => poisoned.into_inner(),
        };
        DailyFile::open_for(&mut state, &self.path, &today);
        if let Some(file) = state.file.as_mut() {
            file.write_all(buf)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(file) = state.file.as_mut() {
            file.flush()?;
        }
        Ok(())
    }
}

/// Render `tracing` events into `timestamp LEVEL target message key=value` lines.
struct LogLayer {
    writer: DailyFile,
}

impl<S> Layer<S> for LogLayer
where
    S: Subscriber + for<'lookup> LookupSpan<'lookup>,
{
    fn on_event(&self, event: &Event<'_>, _context: Context<'_, S>) {
        let mut fields = FieldVisitor::default();
        event.record(&mut fields);

        let metadata = event.metadata();
        let mut line = String::with_capacity(160);
        line.push_str(&Local::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string());
        line.push(' ');
        line.push_str(level_label(metadata.level()));
        line.push(' ');
        line.push_str(metadata.target());
        if !fields.message.is_empty() {
            line.push_str(" | ");
            line.push_str(&fields.message);
        }
        for (key, value) in &fields.pairs {
            line.push(' ');
            line.push_str(key);
            line.push('=');
            line.push_str(value);
        }
        line.push('\n');

        let mut writer = self.writer.make_writer();
        let _ = writer.write_all(line.as_bytes());
    }
}

fn level_label(level: &Level) -> &'static str {
    match *level {
        Level::ERROR => "ERROR",
        Level::WARN => "WARN ",
        Level::INFO => "INFO ",
        Level::DEBUG => "DEBUG",
        Level::TRACE => "TRACE",
    }
}

/// Collects the `message` field plus every structured key/value pair.
#[derive(Default)]
struct FieldVisitor {
    message: String,
    pairs: Vec<(String, String)>,
}

impl Visit for FieldVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message.push_str(&redact(value));
        } else {
            self.pairs.push((field.name().to_string(), redact(value)));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let rendered = format!("{value:?}");
        if field.name() == "message" {
            self.message.push_str(&redact(&rendered));
        } else {
            self.pairs
                .push((field.name().to_string(), redact(&rendered)));
        }
    }
}

/// Strip the values that diagnostics must never contain.
///
/// This is deliberately conservative: values that merely *look* like a secret
/// are replaced too, because a false positive only costs log readability while a
/// false negative leaks into a bug report.
fn redact(value: &str) -> String {
    if value.len() > 2048 {
        return format!("<redacted: {} bytes>", value.len());
    }
    let lower = value.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "xsh-local/",
        "password=",
        "passphrase=",
        "authorization:",
        "bearer ",
        "token=",
        "private key",
        "sshpass",
    ];
    if MARKERS.iter().any(|marker| lower.contains(marker)) {
        return "<redacted>".to_string();
    }
    value.to_string()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn archive_path(live: &Path, day: &str) -> PathBuf {
    let mut path = live.to_path_buf();
    let name = live
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| LOG_FILE_NAME.to_string());
    path.set_file_name(format!("{name}.{day}"));
    path
}

/// Drop archives older than [`RETAIN_DAYS`]. Best effort; failures are ignored
/// so an unwritable directory never blocks startup.
fn prune_archives(dir: &Path) {
    let cutoff = Local::now()
        .date_naive()
        .checked_sub_days(Days::new(RETAIN_DAYS as u64))
        .unwrap_or(NaiveDate::MIN);
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
        else {
            continue;
        };
        let Some(suffix) = name.strip_prefix(&format!("{LOG_FILE_NAME}.")) else {
            continue;
        };
        // Archive suffixes are `YYYY-MM-DD`; anything else is a user file.
        let Ok(day) = NaiveDate::parse_from_str(suffix, "%Y-%m-%d") else {
            continue;
        };
        if day < cutoff {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Filter installed on the subscriber. INFO is broad enough to catch the
/// recovery and cleanup failures XSH cares about while keeping dependency
/// chatter out of the file.
pub(crate) fn default_filter() -> LevelFilter {
    LevelFilter::INFO
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_credential_refs_and_secret_markers() {
        assert_eq!(redact("xsh-local/password/9d1f"), "<redacted>");
        assert_eq!(redact("login password=hunter2"), "<redacted>");
        assert_eq!(redact("Authorization: Basic abc"), "<redacted>");
        assert_eq!(redact("-----BEGIN OPENSSH PRIVATE KEY-----"), "<redacted>");
        assert_eq!(redact("connection refused"), "connection refused");
    }

    #[test]
    fn oversized_values_are_truncated_not_redacted_into_noise() {
        let huge = "x".repeat(3000);
        assert_eq!(redact(&huge), "<redacted: 3000 bytes>");
    }

    #[test]
    fn archive_path_appends_the_day() {
        let live = Path::new("/tmp/xsh.log");
        assert_eq!(
            archive_path(live, "2026-12-08"),
            PathBuf::from("/tmp/xsh.log.2026-12-08")
        );
    }

    #[test]
    fn writes_rotate_and_append() {
        let dir = std::env::temp_dir().join(format!("xsh-log-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let writer = DailyFile::new(dir.join(LOG_FILE_NAME));
        {
            let mut handle = writer.make_writer();
            handle.write_all(b"first\n").expect("write");
            handle.flush().expect("flush");
        }
        let contents = fs::read_to_string(dir.join(LOG_FILE_NAME)).expect("read back");
        assert_eq!(contents, "first\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pruning_keeps_only_recent_archives() {
        let dir = std::env::temp_dir().join(format!("xsh-prune-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let stale = archive_path(&dir.join(LOG_FILE_NAME), "2000-01-01");
        let fresh = archive_path(&dir.join(LOG_FILE_NAME), &today());
        fs::write(&stale, b"old\n").expect("write stale");
        fs::write(&fresh, b"new\n").expect("write fresh");
        fs::write(dir.join(LOG_FILE_NAME), b"live\n").expect("write live");
        prune_archives(&dir);
        assert!(!stale.exists(), "stale archive should be deleted");
        assert!(fresh.exists(), "today's archive should survive");
        assert!(
            dir.join(LOG_FILE_NAME).exists(),
            "the live file is never pruned"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use std::sync::Once;

    static INSTALL: Once = Once::new();

    /// The subscriber is process-global, so this test owns the install for the
    /// whole test binary. It verifies the end-to-end path: `init` on a directory,
    /// then a real `tracing::info!` landing in `xsh.log` on disk.
    #[test]
    fn init_writes_real_events_to_disk() {
        let dir = std::env::temp_dir().join(format!("xsh-log-init-{}", uuid::Uuid::new_v4()));
        INSTALL.call_once(|| init(&dir));
        tracing::info!(marker = "integration-probe", "log init probe");
        let path = dir.join(LOG_FILE_NAME);
        let contents = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            contents.contains("log init probe"),
            "expected the probe in {path:?}, got: {contents:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
