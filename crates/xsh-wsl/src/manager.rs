use crate::conpty::{self, Console, Hosted};
use anyhow::{Context, Result, anyhow, bail, ensure};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::spawn_blocking;
use tokio::time::{Instant, timeout_at};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
use xsh_domain::output_flow::{TERMINAL_OUTPUT_CHUNK_BYTES, TerminalOutputFlow};
use xsh_domain::{ConnectionId, ConnectionState, TerminalEvent, WslProfile};

fn cli_text(bytes: &[u8]) -> Result<String> {
    // Older WSL versions ignore WSL_UTF8. Distribution names may contain
    // non-ASCII characters; the line terminator also distinguishes UTF-16LE.
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let bytes = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        let (pairs, remainder) = bytes.as_chunks::<2>();
        ensure!(remainder.is_empty(), "WSL 返回了不完整的 UTF-16 文本");
        let units: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
        return Ok(String::from_utf16(&units)?);
    }
    Ok(std::str::from_utf8(bytes)?
        .trim_start_matches('\u{feff}')
        .to_owned())
}

pub async fn list_distributions() -> Result<Vec<String>> {
    let executable = conpty::system_executable("wsl.exe")?;
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(executable)
            .args(["--list", "--quiet"])
            .env("WSL_UTF8", "1")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .context("读取 WSL 发行版超时")?
    .context("无法运行 wsl.exe，请确认 Windows 已安装 WSL")?;
    let stdout = cli_text(&output.stdout)?;
    if !output.status.success() {
        let stderr = cli_text(&output.stderr).unwrap_or_default();
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        bail!("读取 WSL 发行版失败（{}）{}", output.status, detail);
    }
    Ok(stdout
        .lines()
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .collect())
}

enum Command {
    Write(Vec<u8>, oneshot::Sender<Result<()>>),
    Resize(u16, u16, oneshot::Sender<Result<()>>),
}

struct Session {
    commands: mpsc::Sender<Command>,
    flow: Arc<TerminalOutputFlow>,
    stop: watch::Sender<bool>,
}

impl Session {
    fn cancel(&self) {
        self.flow.close();
        self.stop.send_replace(true);
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.cancel();
    }
}

type Sessions = Mutex<HashMap<ConnectionId, Arc<Session>>>;
#[derive(Clone, Default)]
pub struct WslManager {
    sessions: Arc<Sessions>,
}

impl WslManager {
    pub fn contains(&self, id: ConnectionId) -> bool {
        self.sessions.lock().unwrap().contains_key(&id)
    }
    fn session(&self, id: ConnectionId) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .context("WSL 会话已关闭")
    }

    pub async fn connect(
        &self,
        distribution: String,
        username: Option<String>,
        directory: Option<String>,
        columns: u16,
        rows: u16,
    ) -> Result<(ConnectionId, mpsc::Receiver<TerminalEvent>)> {
        let profile = WslProfile {
            distribution,
            username,
        };
        profile.validate().map_err(anyhow::Error::msg)?;
        WslProfile::validate_directory(directory.as_deref()).map_err(anyhow::Error::msg)?;
        ensure!(
            list_distributions().await?.contains(&profile.distribution),
            "本机尚未注册 WSL 发行版 {}",
            profile.distribution
        );
        let directory = directory.unwrap_or_else(|| "~".to_owned());
        let mut args = vec![
            "--distribution".to_owned(),
            profile.distribution,
            "--cd".to_owned(),
            directory,
        ];
        if let Some(username) = profile.username {
            args.extend(["--user".to_owned(), username]);
        }
        let hosted = spawn_blocking(move || {
            conpty::start(&conpty::system_executable("wsl.exe")?, &args, columns, rows)
        })
        .await??;
        Ok(self.launch(hosted))
    }

    fn launch(&self, hosted: Hosted) -> (ConnectionId, mpsc::Receiver<TerminalEvent>) {
        let id = ConnectionId::new_v4();
        let (events, rx) = mpsc::channel(128);
        let (commands, cmd_rx) = mpsc::channel(32);
        let (stop, mut stopped) = watch::channel(false);
        let flow = Arc::new(TerminalOutputFlow::default());
        self.sessions.lock().unwrap().insert(
            id,
            Arc::new(Session {
                commands,
                flow: flow.clone(),
                stop,
            }),
        );
        let sessions = Arc::downgrade(&self.sessions);
        // Queue connected before output. New callers cannot observe a race
        // between the first shell prompt and connection state.
        events
            .try_send(TerminalEvent::StateChanged(ConnectionState::Connected))
            .unwrap();
        let Hosted {
            input,
            output,
            console,
            process,
        } = hosted;
        let process = Arc::new(process);
        let console = Arc::new(Mutex::new(Some(console)));
        // Keep native reads independent of the IPC batch size. At most four
        // extra chunks can wait here if the renderer stops acknowledging.
        let (chunks, received) = mpsc::channel(4);
        let reader = spawn_blocking(move || read_output(output, chunks));
        let relay = tokio::spawn({
            let events = events.clone();
            let mut stop = stopped.clone();
            let flow = flow.clone();
            async move {
                tokio::select! {
                    _ = cancelled(&mut stop) => {}
                    _ = events.closed() => {}
                    _ = forward_output(received, &events, &flow) => {}
                }
            }
        });
        let writer = spawn_blocking({
            let console = console.clone();
            let stop = stopped.clone();
            move || process_commands(input, cmd_rx, &console, stop)
        });
        let mut wait = spawn_blocking({
            let process = process.clone();
            move || process.wait()
        });
        tokio::spawn(async move {
            let status = tokio::select! {
                status = &mut wait => Some(status),
                _ = cancelled(&mut stopped) => None,
                _ = events.closed() => None,
            };
            if status.is_none() {
                flow.close();
                process.terminate();
            }
            // Windows can wait for pending console I/O before signaling the
            // terminated process. Close ConPTY with the reader still draining.
            let _ = spawn_blocking(move || {
                let console = console.lock().unwrap().take();
                drop(console);
            })
            .await;
            let status = match status {
                Some(status) => status,
                None => wait.await,
            };
            let output_result = reader.await;
            let _ = relay.await;
            // All output (including bytes still in ConPTY when the child
            // exited) has now been delivered. Drop the command sender before
            // waiting for the writer to finish.
            if let Some(sessions) = sessions.upgrade() {
                sessions.lock().unwrap().remove(&id);
            }
            let _ = writer.await;
            if !events.is_closed() {
                if let Ok(Err(err)) = output_result {
                    let _ = events.send(TerminalEvent::Error(err.to_string())).await;
                }
                match status {
                    Ok(Ok(code)) => {
                        let _ = events.send(TerminalEvent::ExitStatus(code)).await;
                    }
                    other => {
                        let _ = events
                            .send(TerminalEvent::Error(format!(
                                "读取 WSL 退出状态失败：{other:?}"
                            )))
                            .await;
                    }
                }
                let _ = events
                    .send(TerminalEvent::StateChanged(ConnectionState::Disconnected))
                    .await;
            }
        });
        (id, rx)
    }

    pub async fn send_input(&self, id: ConnectionId, input: Vec<u8>) -> Result<()> {
        self.request(id, |reply| Command::Write(input, reply)).await
    }
    pub async fn resize(&self, id: ConnectionId, cols: u16, rows: u16) -> Result<()> {
        self.request(id, |reply| Command::Resize(cols, rows, reply))
            .await
    }
    async fn request(
        &self,
        id: ConnectionId,
        command: impl FnOnce(oneshot::Sender<Result<()>>) -> Command,
    ) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        // Do not retain the registry's Session across a suspended send.
        let sender = self.session(id)?.commands.clone();
        sender
            .send(command(tx))
            .await
            .map_err(|_| anyhow!("WSL 会话已关闭"))?;
        rx.await.context("WSL 会话已关闭")?
    }
    pub fn acknowledge_output(&self, id: ConnectionId, consumed_bytes: u64) -> Result<()> {
        self.session(id)?.flow.acknowledge(consumed_bytes);
        Ok(())
    }
    pub async fn disconnect(&self, id: ConnectionId) -> Result<()> {
        if let Ok(session) = self.session(id) {
            session.cancel();
        }
        Ok(())
    }
}

async fn cancelled(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|stop| *stop).await;
}

fn process_commands(
    mut input: impl Write,
    mut commands: mpsc::Receiver<Command>,
    console: &Mutex<Option<Console>>,
    stop: watch::Receiver<bool>,
) {
    while let Some(command) = commands.blocking_recv() {
        if *stop.borrow() {
            break;
        }
        match command {
            Command::Write(bytes, reply) => {
                let _ = reply.send(input.write_all(&bytes).context("写入 WSL 终端失败"));
            }
            Command::Resize(cols, rows, reply) => {
                let result = console
                    .lock()
                    .unwrap()
                    .as_ref()
                    .context("WSL 会话已退出")
                    .and_then(|pty| pty.resize(cols, rows));
                let _ = reply.send(result);
            }
        }
    }
}

fn read_output(mut output: impl Read, chunks: mpsc::Sender<Vec<u8>>) -> Result<()> {
    let mut buf = vec![0u8; TERMINAL_OUTPUT_CHUNK_BYTES];
    loop {
        let count = match output.read(&mut buf) {
            Ok(0) => break,
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => break,
            other => other.context("读取 WSL 终端失败")?,
        };
        // Older Windows versions can block in ClosePseudoConsole while
        // ConPTY still has output to write. Drain it even after the relay stops.
        if !chunks.is_closed() {
            let _ = chunks.blocking_send(buf[..count].to_vec());
        }
    }
    Ok(())
}

async fn forward_output(
    mut reads: mpsc::Receiver<Vec<u8>>,
    events: &mpsc::Sender<TerminalEvent>,
    flow: &TerminalOutputFlow,
) {
    let mut previous = None::<Instant>;
    let mut carry = None;
    loop {
        let mut batch = match carry.take() {
            Some(bytes) => bytes,
            None => match reads.recv().await {
                Some(bytes) => bytes,
                None => return,
            },
        };
        // Individual echoes and the first update after an idle interval
        // never wait for more bytes. Only a sustained stream of larger
        // updates gets a short opportunity to fill a single IPC message.
        let burst =
            batch.len() >= 1024 && previous.is_some_and(|t| t.elapsed() < Duration::from_millis(8));
        let deadline = Instant::now() + Duration::from_millis(1);
        while batch.len() < TERMINAL_OUTPUT_CHUNK_BYTES {
            let next = match reads.try_recv() {
                Ok(bytes) => bytes,
                Err(mpsc::error::TryRecvError::Empty) if burst => {
                    match timeout_at(deadline, reads.recv()).await {
                        Ok(Some(bytes)) => bytes,
                        _ => break,
                    }
                }
                Err(_) => break,
            };
            if batch.len() + next.len() > TERMINAL_OUTPUT_CHUNK_BYTES {
                carry = Some(next);
                break;
            }
            batch.extend_from_slice(&next);
        }
        if !flow.reserve(batch.len()).await
            || events.send(TerminalEvent::Output(batch)).await.is_err()
        {
            return;
        }
        previous = Some(Instant::now());
    }
}

#[cfg(test)]
mod tests;
