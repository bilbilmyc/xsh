// Run with cargo test -p xsh-sftp --example mock_sshd four_way_loopback -- --ignored --nocapture
use super::*;
use anyhow::{Result, ensure};
use russh::keys::HashAlg;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::time::Instant;
use tokio::net::TcpListener;
use uuid::Uuid;
use xsh_domain::{
    AuthChallenge, ConnectionId, HostKeyApproval, HostKeyRole, KnownHost, SftpTransferPolicy,
    TransferEvent, TransferStatus,
};
use xsh_sftp::{SftpConnectOptions, SftpManager, TransferSubscription};
use xsh_ssh::{RuntimeAuthentication, authentication::AuthPrompter, validate_host_key_approval};

const FILES: usize = 4;
const MIB: u64 = 1 << 20;
const FILE_SIZE: u64 = 32 * MIB;

#[derive(Default)]
pub(super) struct ReadProbe {
    fail_once: AtomicBool,
    track_retry: AtomicBool,
    retry_bytes: AtomicU64,
}
impl ReadProbe {
    pub(super) fn should_fail(&self, offset: u64) -> bool {
        offset >= 8 * MIB && self.fail_once.swap(false, Relaxed)
    }
    pub(super) fn record(&self, bytes: usize) {
        if self.track_retry.load(Relaxed) {
            self.retry_bytes.fetch_add(bytes as u64, Relaxed);
        }
    }
}

struct TempTree(PathBuf);
impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Answer {
    cancel: bool,
    prompts: usize,
}
impl AuthPrompter for Answer {
    async fn respond(&mut self, challenge: AuthChallenge) -> Result<Vec<String>> {
        ensure!(
            challenge.endpoint == "fixture@127.0.0.1"
                && challenge.prompts.len() == 1
                && !challenge.prompts[0].echo
        );
        self.prompts += 1;
        ensure!(!self.cancel, "cancelled by test user");
        Ok(vec!["fixture-otp".into()])
    }
}

fn options(host: &KnownHost) -> SftpConnectOptions {
    SftpConnectOptions {
        session_id: None,
        host: host.host.clone(),
        port: host.port,
        username: "fixture".into(),
        proxy_route: vec![],
        authentication: RuntimeAuthentication::KeyboardInteractive,
        known_host: Some(host.clone()),
    }
}

fn sha256(path: &Path) -> Result<String> {
    let hash = HashAlg::Sha256.digest(&std::fs::read(path)?);
    Ok(hash.iter().map(|b| format!("{b:02x}")).collect())
}

async fn finish(mut subscription: TransferSubscription) -> Result<TransferEvent> {
    while let Some(event) = subscription.events.recv().await {
        if matches!(
            event.status,
            TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
        ) {
            return Ok(event);
        }
    }
    anyhow::bail!("transfer ended without a terminal event")
}

async fn batch(
    manager: &SftpManager,
    id: ConnectionId,
    dir: &Path,
    upload: bool,
    background: bool,
) -> Result<(Vec<TransferEvent>, f64, u16)> {
    let start = Instant::now();
    let mut jobs = Vec::new();
    for i in 0..FILES {
        let name = format!("payload-{i}.bin");
        jobs.push(if upload {
            manager
                .upload(id, dir.join(&name), format!("/{name}"), false)
                .await?
        } else {
            manager
                .download(id, format!("/{name}"), dir.join(name), false)
                .await?
        });
    }
    if background {
        manager.release_connection(id).await?;
    }
    let mut peak = 0;
    let completion = futures::future::try_join_all(jobs.into_iter().map(finish));
    tokio::pin!(completion);
    loop {
        peak = peak.max(manager.list_transfers().await.summary.occupied_slots);
        tokio::select! {
            result = &mut completion => return Ok((result?,start.elapsed().as_secs_f64(),peak)),
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
        }
    }
}

fn successful(events: &[TransferEvent]) -> Result<()> {
    for event in events {
        ensure!(
            event.status == TransferStatus::Completed,
            "{:?}: {:?}",
            event.status,
            event.error
        );
        ensure!(event.transferred_bytes == FILE_SIZE);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "writes temporary files and measures a real loopback SSH/SFTP connection"]
async fn four_way_loopback() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(600), run()).await?
}

async fn run() -> Result<()> {
    let path = std::env::temp_dir().join(format!("xsh-sftp-benchmark-{}", Uuid::new_v4()));
    std::fs::create_dir(&path)?;
    let tree = TempTree(path);
    let source = tree.0.join("source");
    let remote = tree.0.join("remote");
    let downloads = tree.0.join("downloads");
    let retry_dir = tree.0.join("retry");
    for d in [&source, &remote, &downloads, &retry_dir] {
        std::fs::create_dir(d)?;
    }
    let mut hashes = Vec::new();
    for i in 0..FILES {
        use std::io::Write;
        let name = source.join(format!("payload-{i}.bin"));
        let mut out = std::fs::File::create(&name)?;
        let mut state = i as u64 + 1;
        let mut block = vec![0; MIB as usize];
        for _ in 0..FILE_SIZE / MIB {
            for bytes in block.chunks_exact_mut(8) {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                bytes.copy_from_slice(&state.to_le_bytes());
            }
            out.write_all(&block)?;
        }
        drop(out);
        hashes.push(sha256(&name)?);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let private_key = decode_secret_key(HOST_KEY_PEM, None)?;
    let mut public_key = private_key.public_key().clone();
    public_key.set_comment("");
    let known = validate_host_key_approval(&HostKeyApproval {
        role: HostKeyRole::Target,
        host: "127.0.0.1".into(),
        port,
        key_type: public_key.algorithm().to_string(),
        public_key: public_key.to_openssh()?,
        fingerprint: public_key.fingerprint(HashAlg::Sha256).to_string(),
    })?;
    let config = Arc::new(russh::server::Config {
        keys: vec![private_key],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let probe = Arc::new(ReadProbe::default());
    let server = Server {
        probe: Some(probe.clone()),
        channels: Default::default(),
        sftp_channels: Default::default(),
        direct_tcp_senders: Default::default(),
        root: remote.clone(),
        pending_line: String::new(),
    };
    let listener_task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let mut handler = server.clone();
            handler.channels = Default::default();
            handler.sftp_channels = Default::default();
            handler.direct_tcp_senders = Default::default();
            let config = config.clone();
            tokio::spawn(async move {
                if let Ok(session) = russh::server::run_stream(config, socket, handler).await {
                    let _ = session.await;
                }
            });
        }
    });
    let manager = SftpManager::new();
    manager.set_transfer_policy(SftpTransferPolicy {
        global_concurrency: 4,
        per_host_concurrency: 4,
        ..Default::default()
    })?;
    let mut cancel = Answer {
        cancel: true,
        prompts: 0,
    };
    let error = manager
        .connect(options(&known), &mut cancel)
        .await
        .unwrap_err();
    ensure!(
        cancel.prompts == 1 && format!("{error:#}").contains("cancelled by test user"),
        "{error:#}"
    );
    println!("independent SFTP keyboard-interactive cancellation OK");
    let mut allow = Answer {
        cancel: false,
        prompts: 0,
    };
    let id = manager
        .connect(options(&known), &mut allow)
        .await?
        .connection_id;
    let (uploaded, elapsed, peak) = batch(&manager, id, &source, true, false).await?;
    successful(&uploaded)?;
    ensure!(peak == 4);
    println!(
        "upload: 4 x 32 MiB, {elapsed:.3}s, {:.2} MiB/s, peak={peak}, errors=0",
        128.0 / elapsed
    );
    for (i, hash) in hashes.iter().enumerate() {
        ensure!(&sha256(&remote.join(format!("payload-{i}.bin")))? == hash);
    }
    let (downloaded, elapsed, peak) = batch(&manager, id, &downloads, false, true).await?;
    successful(&downloaded)?;
    ensure!(peak == 4);
    println!(
        "download (panel released at submission): 4 x 32 MiB, {elapsed:.3}s, {:.2} MiB/s, peak={peak}, errors=0",
        128.0 / elapsed
    );
    for (i, hash) in hashes.iter().enumerate() {
        ensure!(&sha256(&downloads.join(format!("payload-{i}.bin")))? == hash);
        println!("payload-{i}.bin local=remote=download SHA256 {hash}");
    }
    let id = manager
        .connect(options(&known), &mut allow)
        .await?
        .connection_id;
    probe.fail_once.store(true, Relaxed);
    let (faulted, elapsed, peak) = batch(&manager, id, &retry_dir, false, false).await?;
    ensure!(
        peak == 4 && faulted[0].status == TransferStatus::Failed && !probe.fail_once.load(Relaxed),
        "{faulted:?}"
    );
    successful(&faulted[1..])?;
    let prefix = std::fs::metadata(retry_dir.join("payload-0.bin.xsh-part"))?.len();
    ensure!(prefix > MIB && prefix < FILE_SIZE);
    probe.track_retry.store(true, Relaxed);
    let start = Instant::now();
    let event = finish(manager.retry_transfer(faulted[0].transfer_id).await?).await?;
    let retry_secs = start.elapsed().as_secs_f64();
    successful(std::slice::from_ref(&event))?;
    ensure!(event.retry_of == Some(faulted[0].transfer_id) && event.retry_count == 1);
    let read = probe.retry_bytes.load(Relaxed);
    ensure!(
        read < FILE_SIZE && read >= FILE_SIZE - prefix,
        "retry read={read}, retained={prefix}"
    );
    for (i, hash) in hashes.iter().enumerate() {
        ensure!(&sha256(&retry_dir.join(format!("payload-{i}.bin")))? == hash);
    }
    println!(
        "fault phase: {elapsed:.3}s, peak={peak}, injected failures=1, other errors=0, retained={prefix} B, retry payload reads including verification={read} B, retry={retry_secs:.3}s, 4/4 SHA256 matched"
    );
    manager.disconnect(id).await?;
    listener_task.abort();
    Ok(())
}
