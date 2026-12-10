mod remote_replace;

#[cfg(test)]
mod protocol_test;

use anyhow::{Context, bail};
use futures::future::join_all;
use russh::client;
use russh::keys::{HashAlg, PublicKey};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::fs::File as RemoteFile;
use russh_sftp::client::{Config as SftpSessionConfig, SftpSession};
use russh_sftp::protocol::{FileType, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::SeekFrom;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify, OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tokio::task::JoinSet;
use uuid::Uuid;
use xsh_domain::{
    ConnectionId, HostKeyApproval, HostKeyRole, KnownHost, RemoteEntry, RemoteFileType,
    SftpTransferPolicy, TransferDirection, TransferEvent, TransferId, TransferListSnapshot,
    TransferRuntimeSummary, TransferStatus, TransferWaitingReason,
};
use xsh_ssh::RuntimeAuthentication;
use xsh_ssh::RuntimeJump;

#[derive(Debug)]
pub struct SftpConnectOptions {
    pub session_id: Option<Uuid>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub proxy_route: Vec<RuntimeJump>,
    pub authentication: RuntimeAuthentication,
    pub known_host: Option<KnownHost>,
}

#[derive(Debug)]
pub struct SftpConnectResult {
    pub connection_id: ConnectionId,
}

#[derive(Debug)]
pub struct TransferSubscription {
    pub transfer_id: TransferId,
    pub events: mpsc::Receiver<TransferEvent>,
}

#[derive(Debug, thiserror::Error)]
pub enum SftpManagerError {
    #[error("SFTP connection not found: {0}")]
    ConnectionNotFound(ConnectionId),
    #[error("transfer not found: {0}")]
    TransferNotFound(TransferId),
    #[error("SFTP operation failed: {0}")]
    Operation(#[from] anyhow::Error),
    #[error("SFTP Host Key 尚未确认：{}:{}", .0.host, .0.port)]
    HostKeyUnknown(HostKeyApproval),
    #[error(
        "SFTP Host Key 已变化（{role:?}）：{host}:{port} 期望 {expected_fingerprint}，实际 {presented_fingerprint}"
    )]
    HostKeyChanged {
        role: HostKeyRole,
        host: String,
        port: u16,
        expected_fingerprint: String,
        presented_fingerprint: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SftpHostKeyFailure {
    Unknown(HostKeyApproval),
    Changed {
        role: HostKeyRole,
        host: String,
        port: u16,
        expected_fingerprint: String,
        presented_fingerprint: String,
    },
}

const DOWNLOAD_RESUME_METADATA_VERSION: u8 = 2;
const UPLOAD_RESUME_METADATA_VERSION: u8 = 1;
const TRANSFER_EVENT_CAPACITY: usize = 16;
const TRANSFER_PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
/// Finished transfers stay listed (and retryable) for this long before the
/// manager prunes them; the cap bounds the map if transfers finish faster
/// than the UI ever cleans them up.
const FINISHED_TRANSFER_RETENTION: Duration = Duration::from_secs(30 * 60);
const MAX_FINISHED_TRANSFERS: usize = 200;
const RESUME_VERIFICATION_BLOCK_BYTES: u64 = 64 * 1024;
const RESUME_METADATA_MAX_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct UploadResumeMetadata {
    version: u8,
    local_path: String,
    remote_path: String,
    total_bytes: u64,
    modified_at_unix_nanos: Option<u128>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DownloadResumeMetadata {
    version: u8,
    remote_path: String,
    total_bytes: u64,
    modified_at_unix: Option<u64>,
    #[serde(default)]
    source_identity: String,
}

struct DownloadFileRequest<'a> {
    remote_path: &'a str,
    local_path: &'a Path,
    overwrite: bool,
    total_bytes: u64,
    modified_at_unix: Option<u64>,
    source_identity: &'a str,
}

#[derive(Clone)]
struct TerminalTransferContext {
    transfer_id: TransferId,
    connection_id: ConnectionId,
    session_id: Option<Uuid>,
    batch_id: Option<Uuid>,
    endpoint: String,
    submission_sequence: u64,
    direction: TransferDirection,
    local_path: PathBuf,
    remote_path: String,
    total_bytes: u64,
    retry_of: Option<TransferId>,
    retry_count: u32,
}

impl TerminalTransferContext {
    fn event(
        &self,
        status: TransferStatus,
        transferred_bytes: u64,
        speed_bytes_per_second: Option<u64>,
        error: Option<String>,
    ) -> TransferEvent {
        TransferEvent {
            transfer_id: self.transfer_id,
            connection_id: self.connection_id,
            session_id: self.session_id,
            batch_id: self.batch_id,
            endpoint: self.endpoint.clone(),
            direction: self.direction.clone(),
            local_path: self.local_path.clone(),
            remote_path: self.remote_path.clone(),
            status,
            transferred_bytes,
            total_bytes: Some(self.total_bytes),
            speed_bytes_per_second,
            error,
            submission_sequence: self.submission_sequence,
            queue_position: None,
            waiting_reason: None,
            retry_of: self.retry_of,
            retry_count: self.retry_count,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransferControl {
    Running,
    Paused,
    Cancelled,
}

#[derive(Debug, Clone)]
struct TransferScheduler {
    inner: Arc<TransferSchedulerInner>,
}

#[derive(Debug)]
struct TransferSchedulerInner {
    state: StdMutex<TransferSchedulerState>,
    admission_notify: Notify,
    upload_bandwidth_notify: Notify,
    download_bandwidth_notify: Notify,
}

#[derive(Debug)]
struct TransferSchedulerState {
    policy: SftpTransferPolicy,
    active_global: usize,
    active_by_host: HashMap<String, usize>,
    admission_queue: VecDeque<AdmissionWaiter>,
    next_bandwidth_ticket: u64,
    upload_bandwidth: DirectionBandwidthState,
    download_bandwidth: DirectionBandwidthState,
}

#[derive(Debug, Clone)]
struct AdmissionWaiter {
    transfer_id: TransferId,
    host_key: String,
    submission_sequence: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TransferQueueObservation {
    queue_position: u32,
    waiting_reason: TransferWaitingReason,
}

#[derive(Debug, Clone)]
struct TransferSchedulerRuntimeSnapshot {
    occupied_slots: u16,
    global_limit: u16,
    queue: HashMap<TransferId, TransferQueueObservation>,
}

#[derive(Debug)]
struct DirectionBandwidthState {
    queue: VecDeque<u64>,
    rate: u64,
    tokens: f64,
    last_refill: tokio::time::Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BandwidthDirection {
    Upload,
    Download,
}

#[derive(Debug)]
enum BandwidthWaitOutcome {
    Ready(BandwidthPermit),
    Paused,
    Cancelled,
}

enum BandwidthDecision {
    WaitForTurn,
    WaitForTokens(Duration),
    Ready { bytes: usize, rate_limited: bool },
}

enum TransferBandwidthWaitOutcome {
    Ready(BandwidthPermit),
    Finished(TransferStatus),
}

enum LimitedRemoteReadOutcome {
    Complete,
    Eof,
    Finished(TransferStatus),
}

enum ResumeVerificationOutcome {
    Matches(bool),
    Finished(TransferStatus),
}

struct AdmissionWaitRegistration {
    inner: Arc<TransferSchedulerInner>,
    transfer_id: TransferId,
    submission_sequence: u64,
    armed: bool,
    requeue_at_tail: bool,
}

struct BandwidthWaitRegistration {
    inner: Arc<TransferSchedulerInner>,
    direction: BandwidthDirection,
    ticket: u64,
    armed: bool,
}

#[derive(Debug)]
struct BandwidthPermit {
    scheduler: TransferScheduler,
    direction: BandwidthDirection,
    reserved_bytes: usize,
    rate_limited: bool,
    committed: bool,
}

struct AdmissionPermit {
    inner: Arc<TransferSchedulerInner>,
    host_key: String,
}

struct TransferRunGate {
    scheduler: TransferScheduler,
    transfer_id: TransferId,
    host_key: String,
    submission_sequence: u64,
    permit: Option<AdmissionPermit>,
    status_snapshot: Option<Arc<StdMutex<TransferEvent>>>,
    status_events: Option<mpsc::Sender<TransferEvent>>,
}

const MAX_BANDWIDTH_BURST_BYTES: u64 = 16 * 1024 * 1024;

impl DirectionBandwidthState {
    fn new() -> Self {
        Self {
            queue: VecDeque::new(),
            rate: 0,
            tokens: 0.0,
            last_refill: tokio::time::Instant::now(),
        }
    }

    fn sync_rate(&mut self, rate: u64, now: tokio::time::Instant) {
        if self.rate == rate {
            self.refill(now);
            return;
        }
        if self.rate == 0 {
            self.tokens = bandwidth_burst_bytes(rate) as f64;
        } else {
            self.refill(now);
            self.tokens = self.tokens.min(bandwidth_burst_bytes(rate) as f64);
        }
        self.rate = rate;
        self.last_refill = now;
    }

    fn refill(&mut self, now: tokio::time::Instant) {
        if self.rate > 0 {
            let added = now.duration_since(self.last_refill).as_secs_f64() * self.rate as f64;
            self.tokens = (self.tokens + added).min(bandwidth_burst_bytes(self.rate) as f64);
        }
        self.last_refill = now;
    }
}

fn bandwidth_burst_bytes(rate: u64) -> u64 {
    if rate == 0 {
        return 0;
    }
    (rate / 10).clamp(
        SftpTransferPolicy::MIN_LIMIT_BYTES_PER_SECOND,
        MAX_BANDWIDTH_BURST_BYTES,
    )
}

impl Default for TransferScheduler {
    fn default() -> Self {
        Self {
            inner: Arc::new(TransferSchedulerInner {
                state: StdMutex::new(TransferSchedulerState {
                    policy: SftpTransferPolicy::default(),
                    active_global: 0,
                    active_by_host: HashMap::new(),
                    admission_queue: VecDeque::new(),
                    next_bandwidth_ticket: 0,
                    upload_bandwidth: DirectionBandwidthState::new(),
                    download_bandwidth: DirectionBandwidthState::new(),
                }),
                admission_notify: Notify::new(),
                upload_bandwidth_notify: Notify::new(),
                download_bandwidth_notify: Notify::new(),
            }),
        }
    }
}

impl TransferScheduler {
    fn policy(&self) -> anyhow::Result<SftpTransferPolicy> {
        self.inner
            .state
            .lock()
            .map(|state| state.policy)
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))
    }

    fn runtime_snapshot(&self) -> anyhow::Result<TransferSchedulerRuntimeSnapshot> {
        let state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        let global_limit = state.policy.global_concurrency;
        let global_full = state.active_global >= usize::from(global_limit);
        let queue = state
            .admission_queue
            .iter()
            .enumerate()
            .map(|(index, waiter)| {
                let host_full = state
                    .active_by_host
                    .get(&waiter.host_key)
                    .copied()
                    .unwrap_or(0)
                    >= usize::from(state.policy.per_host_concurrency);
                let waiting_reason = if global_full {
                    TransferWaitingReason::GlobalConcurrency
                } else if host_full {
                    TransferWaitingReason::PerHostConcurrency
                } else {
                    TransferWaitingReason::QueueOrder
                };
                (
                    waiter.transfer_id,
                    TransferQueueObservation {
                        queue_position: u32::try_from(index.saturating_add(1)).unwrap_or(u32::MAX),
                        waiting_reason,
                    },
                )
            })
            .collect();
        Ok(TransferSchedulerRuntimeSnapshot {
            occupied_slots: u16::try_from(state.active_global).unwrap_or(u16::MAX),
            global_limit,
            queue,
        })
    }

    fn enqueue_admission(
        &self,
        transfer_id: TransferId,
        submission_sequence: u64,
        host_key: &str,
    ) -> anyhow::Result<()> {
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        if state
            .admission_queue
            .iter()
            .any(|waiter| waiter.transfer_id == transfer_id)
        {
            bail!("SFTP transfer is already queued for admission");
        }
        let waiter = AdmissionWaiter {
            transfer_id,
            host_key: host_key.to_owned(),
            submission_sequence,
        };
        if submission_sequence == 0 {
            state.admission_queue.push_back(waiter);
        } else {
            let position = state
                .admission_queue
                .iter()
                .position(|candidate| {
                    candidate.submission_sequence != 0
                        && candidate.submission_sequence > submission_sequence
                })
                .unwrap_or(state.admission_queue.len());
            state.admission_queue.insert(position, waiter);
        }
        drop(state);
        self.inner.admission_notify.notify_waiters();
        Ok(())
    }

    fn set_policy(&self, policy: SftpTransferPolicy) -> anyhow::Result<()> {
        policy.validate().map_err(anyhow::Error::msg)?;
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        let now = tokio::time::Instant::now();
        state
            .upload_bandwidth
            .sync_rate(policy.upload_limit_bytes_per_second, now);
        state
            .download_bandwidth
            .sync_rate(policy.download_limit_bytes_per_second, now);
        state.policy = policy;
        drop(state);
        self.inner.admission_notify.notify_waiters();
        self.inner.upload_bandwidth_notify.notify_waiters();
        self.inner.download_bandwidth_notify.notify_waiters();
        Ok(())
    }

    fn bandwidth_notify(&self, direction: BandwidthDirection) -> &Notify {
        match direction {
            BandwidthDirection::Upload => &self.inner.upload_bandwidth_notify,
            BandwidthDirection::Download => &self.inner.download_bandwidth_notify,
        }
    }

    #[cfg(test)]
    async fn acquire_admission(
        &self,
        transfer_id: TransferId,
        host_key: &str,
        control: &mut watch::Receiver<TransferControl>,
    ) -> anyhow::Result<Option<AdmissionPermit>> {
        self.acquire_admission_with_sequence(transfer_id, host_key, control, 0)
            .await
    }

    async fn acquire_admission_with_sequence(
        &self,
        transfer_id: TransferId,
        host_key: &str,
        control: &mut watch::Receiver<TransferControl>,
        submission_sequence: u64,
    ) -> anyhow::Result<Option<AdmissionPermit>> {
        let mut registration = AdmissionWaitRegistration::new(
            Arc::clone(&self.inner),
            transfer_id,
            submission_sequence,
        );
        registration.claim_existing()?;
        loop {
            let current_control = *control.borrow_and_update();
            match current_control {
                TransferControl::Cancelled => return Ok(None),
                TransferControl::Paused => {
                    registration.remove()?;
                    registration.requeue_at_tail = true;
                    control
                        .changed()
                        .await
                        .map_err(|_| anyhow::anyhow!("transfer control channel closed"))?;
                    continue;
                }
                TransferControl::Running => {}
            }

            let notified = self.inner.admission_notify.notified();
            let acquired = {
                let mut state =
                    self.inner.state.lock().map_err(|_| {
                        anyhow::anyhow!("SFTP transfer scheduler state is unavailable")
                    })?;
                if !registration.armed {
                    let waiter = AdmissionWaiter {
                        transfer_id,
                        host_key: host_key.to_owned(),
                        submission_sequence: registration.submission_sequence,
                    };
                    if registration.requeue_at_tail || registration.submission_sequence == 0 {
                        state.admission_queue.push_back(waiter);
                    } else {
                        let position = state
                            .admission_queue
                            .iter()
                            .position(|candidate| {
                                candidate.submission_sequence != 0
                                    && candidate.submission_sequence
                                        > registration.submission_sequence
                            })
                            .unwrap_or(state.admission_queue.len());
                        state.admission_queue.insert(position, waiter);
                    }
                    registration.armed = true;
                    registration.requeue_at_tail = false;
                }
                let global_available =
                    state.active_global < usize::from(state.policy.global_concurrency);
                let next_eligible = global_available.then(|| {
                    state.admission_queue.iter().find(|waiter| {
                        state
                            .active_by_host
                            .get(&waiter.host_key)
                            .copied()
                            .unwrap_or(0)
                            < usize::from(state.policy.per_host_concurrency)
                    })
                });
                if next_eligible.flatten().map(|waiter| waiter.transfer_id) == Some(transfer_id) {
                    let position = state
                        .admission_queue
                        .iter()
                        .position(|waiter| waiter.transfer_id == transfer_id)
                        .expect("eligible transfer must still be queued");
                    state.admission_queue.remove(position);
                    registration.armed = false;
                    state.active_global += 1;
                    *state.active_by_host.entry(host_key.to_owned()).or_default() += 1;
                    true
                } else {
                    false
                }
            };
            if acquired {
                return Ok(Some(AdmissionPermit {
                    inner: Arc::clone(&self.inner),
                    host_key: host_key.to_owned(),
                }));
            }

            tokio::select! {
                _ = notified => {}
                changed = control.changed() => {
                    changed.map_err(|_| anyhow::anyhow!("transfer control channel closed"))?;
                }
            }
        }
    }

    async fn acquire_bandwidth(
        &self,
        direction: BandwidthDirection,
        maximum_bytes: usize,
        control: &mut watch::Receiver<TransferControl>,
    ) -> anyhow::Result<BandwidthWaitOutcome> {
        if maximum_bytes == 0 {
            return Ok(BandwidthWaitOutcome::Ready(BandwidthPermit::new(
                self.clone(),
                direction,
                0,
                false,
            )));
        }
        let mut registration =
            BandwidthWaitRegistration::register(Arc::clone(&self.inner), direction)?;
        self.bandwidth_notify(direction).notify_waiters();

        loop {
            let current_control = *control.borrow_and_update();
            match current_control {
                TransferControl::Cancelled => return Ok(BandwidthWaitOutcome::Cancelled),
                TransferControl::Paused => return Ok(BandwidthWaitOutcome::Paused),
                TransferControl::Running => {}
            }

            let notified = self.bandwidth_notify(direction).notified();
            let decision = {
                let mut state =
                    self.inner.state.lock().map_err(|_| {
                        anyhow::anyhow!("SFTP transfer scheduler state is unavailable")
                    })?;
                let rate = match direction {
                    BandwidthDirection::Upload => state.policy.upload_limit_bytes_per_second,
                    BandwidthDirection::Download => state.policy.download_limit_bytes_per_second,
                };
                let bandwidth = bandwidth_state_mut(&mut state, direction);
                if bandwidth.queue.front().copied() != Some(registration.ticket) {
                    BandwidthDecision::WaitForTurn
                } else {
                    let now = tokio::time::Instant::now();
                    bandwidth.sync_rate(rate, now);
                    let requested = maximum_bytes
                        .min(usize::try_from(bandwidth_burst_bytes(rate)).unwrap_or(maximum_bytes));
                    if rate == 0 {
                        bandwidth.queue.pop_front();
                        registration.armed = false;
                        BandwidthDecision::Ready {
                            bytes: maximum_bytes,
                            rate_limited: false,
                        }
                    } else if bandwidth.tokens >= requested as f64 {
                        bandwidth.tokens -= requested as f64;
                        bandwidth.queue.pop_front();
                        registration.armed = false;
                        BandwidthDecision::Ready {
                            bytes: requested,
                            rate_limited: true,
                        }
                    } else {
                        let missing = requested as f64 - bandwidth.tokens;
                        BandwidthDecision::WaitForTokens(Duration::from_secs_f64(
                            missing / rate as f64,
                        ))
                    }
                }
            };
            match decision {
                BandwidthDecision::Ready {
                    bytes,
                    rate_limited,
                } => {
                    self.bandwidth_notify(direction).notify_waiters();
                    return Ok(BandwidthWaitOutcome::Ready(BandwidthPermit::new(
                        self.clone(),
                        direction,
                        bytes,
                        rate_limited,
                    )));
                }
                BandwidthDecision::WaitForTurn => {
                    tokio::select! {
                        _ = notified => {}
                        changed = control.changed() => {
                            if changed.is_err() {
                                bail!("transfer control channel closed");
                            }
                        }
                    }
                }
                BandwidthDecision::WaitForTokens(delay) => {
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = notified => {}
                        changed = control.changed() => {
                            if changed.is_err() {
                                bail!("transfer control channel closed");
                            }
                        }
                    }
                }
            }
        }
    }

    fn refund_bandwidth(&self, direction: BandwidthDirection, bytes: usize) -> anyhow::Result<()> {
        if bytes == 0 {
            return Ok(());
        }
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        let rate = match direction {
            BandwidthDirection::Upload => state.policy.upload_limit_bytes_per_second,
            BandwidthDirection::Download => state.policy.download_limit_bytes_per_second,
        };
        if rate > 0 {
            let bandwidth = bandwidth_state_mut(&mut state, direction);
            bandwidth.sync_rate(rate, tokio::time::Instant::now());
            bandwidth.tokens =
                (bandwidth.tokens + bytes as f64).min(bandwidth_burst_bytes(rate) as f64);
        }
        drop(state);
        self.bandwidth_notify(direction).notify_waiters();
        Ok(())
    }
}

fn bandwidth_state_mut(
    state: &mut TransferSchedulerState,
    direction: BandwidthDirection,
) -> &mut DirectionBandwidthState {
    match direction {
        BandwidthDirection::Upload => &mut state.upload_bandwidth,
        BandwidthDirection::Download => &mut state.download_bandwidth,
    }
}

impl AdmissionWaitRegistration {
    fn new(
        inner: Arc<TransferSchedulerInner>,
        transfer_id: TransferId,
        submission_sequence: u64,
    ) -> Self {
        Self {
            inner,
            transfer_id,
            submission_sequence,
            armed: false,
            requeue_at_tail: false,
        }
    }

    fn claim_existing(&mut self) -> anyhow::Result<()> {
        let state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        self.armed = state
            .admission_queue
            .iter()
            .any(|waiter| waiter.transfer_id == self.transfer_id);
        Ok(())
    }

    fn remove(&mut self) -> anyhow::Result<()> {
        if !self.armed {
            return Ok(());
        }
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
        if let Some(position) = state
            .admission_queue
            .iter()
            .position(|waiter| waiter.transfer_id == self.transfer_id)
        {
            state.admission_queue.remove(position);
        }
        self.armed = false;
        drop(state);
        self.inner.admission_notify.notify_waiters();
        Ok(())
    }
}

impl Drop for AdmissionWaitRegistration {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut state) = self.inner.state.lock()
            && let Some(position) = state
                .admission_queue
                .iter()
                .position(|waiter| waiter.transfer_id == self.transfer_id)
        {
            state.admission_queue.remove(position);
        }
        self.inner.admission_notify.notify_waiters();
    }
}

impl BandwidthWaitRegistration {
    fn register(
        inner: Arc<TransferSchedulerInner>,
        direction: BandwidthDirection,
    ) -> anyhow::Result<Self> {
        let ticket = {
            let mut state = inner
                .state
                .lock()
                .map_err(|_| anyhow::anyhow!("SFTP transfer scheduler state is unavailable"))?;
            let ticket = state.next_bandwidth_ticket;
            state.next_bandwidth_ticket = state.next_bandwidth_ticket.wrapping_add(1);
            bandwidth_state_mut(&mut state, direction)
                .queue
                .push_back(ticket);
            ticket
        };
        Ok(Self {
            inner,
            direction,
            ticket,
            armed: true,
        })
    }
}

impl Drop for BandwidthWaitRegistration {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut state) = self.inner.state.lock() {
            let queue = &mut bandwidth_state_mut(&mut state, self.direction).queue;
            if let Some(position) = queue.iter().position(|candidate| *candidate == self.ticket) {
                queue.remove(position);
            }
        }
        match self.direction {
            BandwidthDirection::Upload => self.inner.upload_bandwidth_notify.notify_waiters(),
            BandwidthDirection::Download => self.inner.download_bandwidth_notify.notify_waiters(),
        }
    }
}

impl BandwidthPermit {
    fn new(
        scheduler: TransferScheduler,
        direction: BandwidthDirection,
        reserved_bytes: usize,
        rate_limited: bool,
    ) -> Self {
        Self {
            scheduler,
            direction,
            reserved_bytes,
            rate_limited,
            committed: false,
        }
    }

    fn bytes(&self) -> usize {
        self.reserved_bytes
    }

    fn commit(mut self, actual_bytes: usize) -> anyhow::Result<()> {
        if actual_bytes > self.reserved_bytes {
            bail!("SFTP bandwidth permit was exceeded");
        }
        let unused = self.reserved_bytes - actual_bytes;
        self.committed = true;
        if self.rate_limited {
            self.scheduler.refund_bandwidth(self.direction, unused)?;
        }
        Ok(())
    }
}

impl Drop for BandwidthPermit {
    fn drop(&mut self) {
        if !self.committed && self.rate_limited {
            let _ = self
                .scheduler
                .refund_bandwidth(self.direction, self.reserved_bytes);
        }
    }
}

impl Drop for AdmissionPermit {
    fn drop(&mut self) {
        if let Ok(mut state) = self.inner.state.lock() {
            state.active_global = state.active_global.saturating_sub(1);
            if let Some(active) = state.active_by_host.get_mut(&self.host_key) {
                *active = active.saturating_sub(1);
                if *active == 0 {
                    state.active_by_host.remove(&self.host_key);
                }
            }
        }
        self.inner.admission_notify.notify_waiters();
    }
}

impl TransferRunGate {
    fn new(scheduler: TransferScheduler, transfer_id: TransferId, host_key: String) -> Self {
        Self {
            scheduler,
            transfer_id,
            host_key,
            submission_sequence: 0,
            permit: None,
            status_snapshot: None,
            status_events: None,
        }
    }

    fn set_submission_sequence(&mut self, submission_sequence: u64) {
        self.submission_sequence = submission_sequence;
    }

    fn attach_status_reporter(
        &mut self,
        snapshot: Arc<StdMutex<TransferEvent>>,
        events: mpsc::Sender<TransferEvent>,
    ) {
        self.status_snapshot = Some(snapshot);
        self.status_events = Some(events);
    }

    async fn wait_until_running(
        &mut self,
        control: &mut watch::Receiver<TransferControl>,
    ) -> anyhow::Result<Option<TransferStatus>> {
        loop {
            let current_control = *control.borrow_and_update();
            match current_control {
                TransferControl::Cancelled => {
                    self.permit.take();
                    return Ok(Some(TransferStatus::Cancelled));
                }
                TransferControl::Paused => {
                    self.permit.take();
                    control
                        .changed()
                        .await
                        .map_err(|_| anyhow::anyhow!("transfer control channel closed"))?;
                }
                TransferControl::Running if self.permit.is_some() => {
                    self.publish_running_status();
                    if *control.borrow_and_update() == TransferControl::Running {
                        return Ok(None);
                    }
                }
                TransferControl::Running => {
                    let permit = self
                        .scheduler
                        .acquire_admission_with_sequence(
                            self.transfer_id,
                            &self.host_key,
                            control,
                            self.submission_sequence,
                        )
                        .await?;
                    let Some(permit) = permit else {
                        return Ok(Some(TransferStatus::Cancelled));
                    };
                    self.permit = Some(permit);
                }
            }
        }
    }

    fn publish_running_status(&self) {
        let (Some(snapshot), Some(events)) = (&self.status_snapshot, &self.status_events) else {
            return;
        };
        let event = {
            let Ok(mut current) = snapshot.lock() else {
                return;
            };
            if current.status != TransferStatus::Queued {
                return;
            }
            current.status = TransferStatus::Running;
            current.speed_bytes_per_second = None;
            current.queue_position = None;
            current.waiting_reason = None;
            current.clone()
        };
        let _ = events.try_send(event);
    }

    fn release(&mut self) {
        self.permit.take();
    }
}

struct ManagedTransfer {
    connection_id: ConnectionId,
    control: watch::Sender<TransferControl>,
    snapshot: Arc<StdMutex<TransferEvent>>,
    worker_finished: Arc<AtomicBool>,
    /// Set when the worker reaches a terminal state; drives retention-based
    /// pruning so finished transfers cannot accumulate unboundedly.
    finished_at: Option<Instant>,
    overwrite: bool,
    retry_pending: bool,
}

fn transfer_keeps_connection(transfer: &ManagedTransfer) -> bool {
    !transfer.worker_finished.load(Ordering::Acquire)
        || transfer.retry_pending
        || transfer.snapshot.lock().is_ok_and(|snapshot| {
            matches!(
                snapshot.status,
                TransferStatus::Failed | TransferStatus::Cancelled
            )
        })
}

struct ManagedTransferParams {
    connection_id: ConnectionId,
    direction: TransferDirection,
    local_path: PathBuf,
    remote_path: String,
    total_bytes: u64,
    scheduler_host_key: String,
    destination_lease: TransferDestinationLease,
    backend: ConnectionBackend,
    overwrite: bool,
    retry_of: Option<TransferId>,
    retry_count: u32,
    batch_id: Option<Uuid>,
}

#[derive(Default)]
struct TransferLineage {
    retry_of: Option<TransferId>,
    retry_count: u32,
    batch_id: Option<Uuid>,
}

/// Owns the per-transfer progress reporter plus the last reported byte count
/// so the terminal event can carry it no matter how the transfer ended.
struct TransferProgressSink {
    reporter: TransferProgressReporter,
    latest_transferred: u64,
}

impl TransferProgressSink {
    fn new(
        events: mpsc::Sender<TransferEvent>,
        context: TerminalTransferContext,
        snapshot: Arc<StdMutex<TransferEvent>>,
    ) -> Self {
        Self {
            reporter: TransferProgressReporter::new(events, context, snapshot),
            latest_transferred: 0,
        }
    }

    fn report(&mut self, transferred_bytes: u64) {
        self.latest_transferred = transferred_bytes;
        self.reporter.report(transferred_bytes);
    }

    fn latest_transferred(&self) -> u64 {
        self.latest_transferred
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum TransferArtifact {
    Local(String),
    Remote {
        source_identity: String,
        remote_path: String,
    },
    RemoteTree {
        source_identity: String,
        remote_path: String,
    },
}

#[derive(Debug, Clone)]
enum TransferDestination {
    Local(PathBuf),
    Remote {
        source_identity: String,
        remote_path: String,
    },
}

impl TransferDestination {
    fn local(path: &Path) -> Self {
        Self::Local(path.to_owned())
    }

    fn remote(source_identity: String, remote_path: String) -> Self {
        Self::Remote {
            source_identity,
            remote_path,
        }
    }

    fn artifacts(&self) -> anyhow::Result<Vec<TransferArtifact>> {
        match self {
            Self::Local(path) => {
                let final_path = normalize_local_destination(path)?;
                let temporary_path = format!("{final_path}.xsh-part");
                let metadata_path = format!("{temporary_path}.meta");
                Ok(vec![
                    TransferArtifact::Local(final_path),
                    TransferArtifact::Local(temporary_path),
                    TransferArtifact::Local(metadata_path.clone()),
                    TransferArtifact::Local(format!("{metadata_path}.tmp")),
                ])
            }
            Self::Remote {
                source_identity,
                remote_path,
            } => {
                let final_path = normalize_remote_destination(remote_path);
                let temporary_path = format!("{final_path}.xsh-part");
                let metadata_path = format!("{temporary_path}.meta");
                let replace_paths = remote_replace::RemoteReplacePaths::new(&final_path);
                let mut artifacts = vec![
                    TransferArtifact::Remote {
                        source_identity: source_identity.clone(),
                        remote_path: final_path,
                    },
                    TransferArtifact::Remote {
                        source_identity: source_identity.clone(),
                        remote_path: temporary_path,
                    },
                    TransferArtifact::Remote {
                        source_identity: source_identity.clone(),
                        remote_path: metadata_path.clone(),
                    },
                    TransferArtifact::Remote {
                        source_identity: source_identity.clone(),
                        remote_path: format!("{metadata_path}.tmp"),
                    },
                ];
                artifacts.extend(replace_paths.lease_artifacts().into_iter().map(|path| {
                    TransferArtifact::Remote {
                        source_identity: source_identity.clone(),
                        remote_path: path.to_owned(),
                    }
                }));
                Ok(artifacts)
            }
        }
    }
}

fn normalize_local_destination(path: &Path) -> anyhow::Result<String> {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()
            .context("failed to resolve the current directory for a transfer destination")?
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(value) => normalized.push(value),
        }
    }
    let normalized = normalized.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    let normalized = normalized.to_lowercase();
    Ok(normalized)
}

fn normalize_remote_destination(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|part| *part != "..") => {
                parts.pop();
            }
            ".." if !absolute => parts.push(part),
            ".." => {}
            _ => parts.push(part),
        }
    }
    let normalized = parts.join("/");
    if absolute {
        format!("/{normalized}")
    } else if normalized.is_empty() {
        ".".to_owned()
    } else {
        normalized
    }
}

fn remote_destinations_match(left: &str, right: &str) -> bool {
    normalize_remote_destination(left) == normalize_remote_destination(right)
}

fn remote_path_is_within(path: &str, parent: &str) -> bool {
    if path == parent {
        return true;
    }
    if parent == "/" {
        return path.starts_with('/');
    }
    if parent == "." {
        return !path.starts_with('/');
    }
    path.strip_prefix(parent)
        .is_some_and(|suffix| suffix.starts_with('/'))
}

fn transfer_artifacts_overlap(left: &TransferArtifact, right: &TransferArtifact) -> bool {
    match (left, right) {
        (TransferArtifact::Local(left), TransferArtifact::Local(right)) => left == right,
        (
            TransferArtifact::Remote {
                source_identity: left_source,
                remote_path: left_path,
            },
            TransferArtifact::Remote {
                source_identity: right_source,
                remote_path: right_path,
            },
        ) => left_source == right_source && left_path == right_path,
        (
            TransferArtifact::RemoteTree {
                source_identity: tree_source,
                remote_path: tree_path,
            },
            TransferArtifact::Remote {
                source_identity: path_source,
                remote_path: path,
            },
        )
        | (
            TransferArtifact::Remote {
                source_identity: path_source,
                remote_path: path,
            },
            TransferArtifact::RemoteTree {
                source_identity: tree_source,
                remote_path: tree_path,
            },
        ) => tree_source == path_source && remote_path_is_within(path, tree_path),
        (
            TransferArtifact::RemoteTree {
                source_identity: left_source,
                remote_path: left_path,
            },
            TransferArtifact::RemoteTree {
                source_identity: right_source,
                remote_path: right_path,
            },
        ) => {
            left_source == right_source
                && (remote_path_is_within(left_path, right_path)
                    || remote_path_is_within(right_path, left_path))
        }
        _ => false,
    }
}

struct TransferDestinationLease {
    inner: Arc<SftpManagerInner>,
    artifacts: Vec<TransferArtifact>,
}

impl Drop for TransferDestinationLease {
    fn drop(&mut self) {
        if let Ok(mut active) = self.inner.active_destinations.lock() {
            for artifact in &self.artifacts {
                active.remove(artifact);
            }
        }
    }
}

fn update_transfer_snapshot(snapshot: &StdMutex<TransferEvent>, event: TransferEvent) {
    if let Ok(mut current) = snapshot.lock() {
        *current = event;
    }
}

struct TransferProgressReporter {
    events: mpsc::Sender<TransferEvent>,
    context: TerminalTransferContext,
    snapshot: Arc<StdMutex<TransferEvent>>,
    last_speed_sample: Instant,
    last_speed_bytes: u64,
    last_sent_at: Option<Instant>,
}

impl TransferProgressReporter {
    fn new(
        events: mpsc::Sender<TransferEvent>,
        context: TerminalTransferContext,
        snapshot: Arc<StdMutex<TransferEvent>>,
    ) -> Self {
        Self {
            events,
            context,
            snapshot,
            last_speed_sample: Instant::now(),
            last_speed_bytes: 0,
            last_sent_at: None,
        }
    }

    fn report(&mut self, transferred_bytes: u64) {
        let now = Instant::now();
        // Speed must be sampled over the SAME window that throttles event
        // delivery. Resetting the sample point on every (unthrottled) report
        // made `elapsed` tiny — a few ms between progress callbacks — so the
        // per-window byte delta was divided by a near-zero interval and the
        // displayed rate was wildly inflated (e.g. 42 MB/s on a 1 MB/s link).
        // Anchor the sample to the last *sent* event, not the last callback.
        let elapsed = now.duration_since(self.last_speed_sample);
        let speed_bytes_per_second = if elapsed.is_zero() {
            None
        } else {
            let bytes = transferred_bytes.saturating_sub(self.last_speed_bytes);
            Some((bytes as f64 / elapsed.as_secs_f64()) as u64)
        };
        // Building the event clones three path strings; on a fast transfer
        // this method runs thousands of times per second, so the throttle
        // window must be checked before the event exists. Between sends, only
        // the snapshot scalars are updated so list_transfers stays fresh.
        let throttled = self
            .last_sent_at
            .is_some_and(|last_sent| now.duration_since(last_sent) < TRANSFER_PROGRESS_INTERVAL);
        if throttled {
            if let Ok(mut current) = self.snapshot.lock() {
                match current.status {
                    TransferStatus::Queued
                    | TransferStatus::Running
                    | TransferStatus::Paused
                    | TransferStatus::Cancelling
                    | TransferStatus::Cancelled => {
                        current.transferred_bytes = transferred_bytes;
                        // Keep the previously reported rate while throttled;
                        // refreshing it here would again use the tiny gap
                        // between raw progress callbacks, not the emit window.
                        if !matches!(
                            current.status,
                            TransferStatus::Queued | TransferStatus::Running
                        ) {
                            current.speed_bytes_per_second = Some(0);
                        }
                    }
                    TransferStatus::Completed | TransferStatus::Failed => {}
                }
            }
            return;
        }
        self.last_sent_at = Some(now);
        // Only advance the speed anchor when an event is actually emitted, so
        // the next delta covers a full throttle window rather than the gap
        // between two raw progress callbacks.
        self.last_speed_sample = now;
        self.last_speed_bytes = transferred_bytes;
        let event = {
            let Ok(mut current) = self.snapshot.lock() else {
                return;
            };
            let (status, speed) = match &current.status {
                TransferStatus::Queued | TransferStatus::Running => {
                    (TransferStatus::Running, speed_bytes_per_second)
                }
                TransferStatus::Paused => (TransferStatus::Paused, Some(0)),
                TransferStatus::Cancelling => (TransferStatus::Cancelling, Some(0)),
                TransferStatus::Cancelled => (TransferStatus::Cancelled, Some(0)),
                TransferStatus::Completed | TransferStatus::Failed => return,
            };
            let event = self
                .context
                .event(status, transferred_bytes, speed, current.error.clone());
            *current = event.clone();
            event
        };
        let _ = self.events.try_send(event);
    }
}

struct SftpHostKeyHandler {
    role: HostKeyRole,
    host: String,
    port: u16,
    known_host: Option<KnownHost>,
    failure: Arc<Mutex<Option<SftpHostKeyFailure>>>,
}

impl client::Handler for SftpHostKeyHandler {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key.fingerprint(HashAlg::Sha256).to_string();
        let public_key = server_public_key
            .to_openssh()
            .context("could not encode SFTP server key")?;
        let key_type = server_public_key.algorithm().as_str().to_owned();
        match &self.known_host {
            Some(known) if known.fingerprint == fingerprint && known.public_key == public_key => {
                Ok(true)
            }
            Some(known) => {
                *self.failure.lock().await = Some(SftpHostKeyFailure::Changed {
                    role: self.role,
                    host: self.host.clone(),
                    port: self.port,
                    expected_fingerprint: known.fingerprint.clone(),
                    presented_fingerprint: fingerprint,
                });
                Ok(false)
            }
            None => {
                *self.failure.lock().await = Some(SftpHostKeyFailure::Unknown(HostKeyApproval {
                    role: self.role,
                    host: self.host.clone(),
                    port: self.port,
                    key_type,
                    fingerprint,
                    public_key,
                }));
                Ok(false)
            }
        }
    }
}

async fn sftp_connect_error(
    error: anyhow::Error,
    failure: &Arc<Mutex<Option<SftpHostKeyFailure>>>,
    context: String,
) -> SftpManagerError {
    match failure.lock().await.take() {
        Some(SftpHostKeyFailure::Unknown(challenge)) => SftpManagerError::HostKeyUnknown(challenge),
        Some(SftpHostKeyFailure::Changed {
            role,
            host,
            port,
            expected_fingerprint,
            presented_fingerprint,
        }) => SftpManagerError::HostKeyChanged {
            role,
            host,
            port,
            expected_fingerprint,
            presented_fingerprint,
        },
        None => SftpManagerError::Operation(error.context(context)),
    }
}

struct ActiveSftpConnection {
    session_id: Option<Uuid>,
    backend: ConnectionBackend,
    download_source_identity: String,
    scheduler_host_key: String,
    _transport: SftpTransport,
}

#[derive(Clone)]
enum ConnectionBackend {
    Ssh {
        sftp: Arc<SftpSession>,
    },
    Ftp {
        ftp: Arc<tokio::sync::Mutex<xsh_ftp::FtpClient>>,
    },
}

enum SftpTransport {
    Independent {
        _target: client::Handle<SftpHostKeyHandler>,
        _hops: Vec<client::Handle<SftpHostKeyHandler>>,
    },
    Shared {
        _connection: Arc<xsh_ssh::AuthenticatedTransport>,
    },
    Ftp,
}

#[derive(Default)]
struct SftpManagerInner {
    connections: Mutex<HashMap<ConnectionId, ActiveSftpConnection>>,
    transfers: Mutex<HashMap<TransferId, ManagedTransfer>>,
    released_connections: Mutex<HashSet<ConnectionId>>,
    active_destinations: StdMutex<HashSet<TransferArtifact>>,
    scheduler: TransferScheduler,
    next_submission_sequence: AtomicU64,
    retention_cleanup_scheduled: AtomicBool,
}

#[derive(Clone, Default)]
pub struct SftpManager {
    inner: Arc<SftpManagerInner>,
}

impl SftpManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn transfer_policy(&self) -> Result<SftpTransferPolicy, SftpManagerError> {
        self.inner
            .scheduler
            .policy()
            .map_err(SftpManagerError::Operation)
    }

    pub fn set_transfer_policy(&self, policy: SftpTransferPolicy) -> Result<(), SftpManagerError> {
        self.inner
            .scheduler
            .set_policy(policy)
            .map_err(SftpManagerError::Operation)
    }

    fn next_submission_sequence(&self) -> u64 {
        self.inner
            .next_submission_sequence
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1)
    }

    pub async fn connect(
        &self,
        options: SftpConnectOptions,
        prompts: &mut impl xsh_ssh::authentication::AuthPrompter,
    ) -> Result<SftpConnectResult, SftpManagerError> {
        let target_host_key_failure = Arc::new(Mutex::new(None));
        let target_handler = SftpHostKeyHandler {
            role: HostKeyRole::Target,
            host: options.host.clone(),
            port: options.port,
            known_host: options.known_host.clone(),
            failure: Arc::clone(&target_host_key_failure),
        };
        let config = Arc::new(sftp_client_config());
        let mut proxy_ssh = Vec::new();
        for (index, hop) in options.proxy_route.into_iter().enumerate() {
            let failure = Arc::new(Mutex::new(None));
            let handler = SftpHostKeyHandler {
                role: HostKeyRole::ProxyJump,
                host: hop.host.clone(),
                port: hop.port,
                known_host: hop.known_host,
                failure: Arc::clone(&failure),
            };
            let label = format!(
                "SFTP ProxyJump #{} {}@{}:{}",
                index + 1,
                hop.username,
                hop.host,
                hop.port
            );
            let mut jump = match xsh_ssh::connect_route_endpoint(
                Arc::clone(&config),
                proxy_ssh.last_mut(),
                &hop.host,
                hop.port,
                handler,
            )
            .await
            {
                Ok(session) => session,
                Err(e) => {
                    return Err(
                        sftp_connect_error(e, &failure, format!("connecting to {label}")).await,
                    );
                }
            };
            xsh_ssh::authentication::authenticate(
                &mut jump,
                &hop.username,
                &hop.host,
                hop.authentication,
                prompts,
            )
            .await
            .with_context(|| format!("{label} authentication failed"))?;
            proxy_ssh.push(jump);
        }
        let mut ssh = match xsh_ssh::connect_route_endpoint(
            config,
            proxy_ssh.last_mut(),
            &options.host,
            options.port,
            target_handler,
        )
        .await
        {
            Ok(session) => session,
            Err(e) => {
                return Err(sftp_connect_error(
                    e,
                    &target_host_key_failure,
                    format!(
                        "connecting to SFTP target {}:{}",
                        options.host, options.port
                    ),
                )
                .await);
            }
        };

        xsh_ssh::authentication::authenticate(
            &mut ssh,
            &options.username,
            &options.host,
            options.authentication,
            prompts,
        )
        .await?;

        let channel = ssh
            .channel_open_session()
            .await
            .context("failed to open SFTP channel")?;
        self.initialize_channel(
            channel,
            options.session_id,
            &options.host,
            options.port,
            options
                .known_host
                .as_ref()
                .map(|k| k.fingerprint.as_str())
                .unwrap_or("unverified"),
            SftpTransport::Independent {
                _target: ssh,
                _hops: proxy_ssh,
            },
        )
        .await
    }

    pub async fn connect_shared(
        &self,
        session_id: Uuid,
        host: &str,
        port: u16,
        fingerprint: &str,
        transport: Arc<xsh_ssh::AuthenticatedTransport>,
    ) -> Result<SftpConnectResult, SftpManagerError> {
        let channel = transport.open_channel().await?;
        self.initialize_channel(
            channel,
            Some(session_id),
            host,
            port,
            fingerprint,
            SftpTransport::Shared {
                _connection: transport,
            },
        )
        .await
    }

    async fn initialize_channel(
        &self,
        channel: russh::Channel<client::Msg>,
        session_id: Option<Uuid>,
        host: &str,
        port: u16,
        fingerprint: &str,
        transport: SftpTransport,
    ) -> Result<SftpConnectResult, SftpManagerError> {
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("the server rejected the SFTP subsystem")?;
        let sftp = SftpSession::new_with_config(channel.into_stream(), sftp_session_config())
            .await
            .context("failed to initialize the SFTP protocol")?;
        sftp.set_timeout(30);
        let download_source_identity = format!("{host}:{port}:{fingerprint}");
        let scheduler_host_key = format!("{}:{port}", host.to_ascii_lowercase());
        let connection_id = Uuid::new_v4();
        self.inner.connections.lock().await.insert(
            connection_id,
            ActiveSftpConnection {
                session_id,
                backend: ConnectionBackend::Ssh {
                    sftp: Arc::new(sftp),
                },
                download_source_identity,
                scheduler_host_key,
                _transport: transport,
            },
        );
        Ok(SftpConnectResult { connection_id })
    }

    /// Connect a plain FTP session (no SSH, no TLS). Used for `kind == Ftp`
    /// sessions. Returns the same connection handle shape so the existing
    /// file panel commands work unchanged.
    pub async fn connect_ftp(
        &self,
        session_id: Option<Uuid>,
        host: &str,
        port: u16,
        username: &str,
        password: Option<String>,
        anonymous: bool,
    ) -> Result<SftpConnectResult, SftpManagerError> {
        let ftp = xsh_ftp::FtpClient::connect(xsh_ftp::FtpConnectOptions {
            host: host.to_owned(),
            port,
            username: username.to_owned(),
            password,
            anonymous,
            timeout: Duration::from_secs(15),
        })
        .await
        .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
        let endpoint_key = ftp.endpoint_key().to_owned();
        let source_identity = format!("{host}:{port}:ftp");
        let connection_id = Uuid::new_v4();
        self.inner.connections.lock().await.insert(
            connection_id,
            ActiveSftpConnection {
                session_id,
                backend: ConnectionBackend::Ftp {
                    ftp: Arc::new(tokio::sync::Mutex::new(ftp)),
                },
                download_source_identity: source_identity,
                scheduler_host_key: endpoint_key,
                _transport: SftpTransport::Ftp,
            },
        );
        Ok(SftpConnectResult { connection_id })
    }

    pub async fn disconnect(&self, connection_id: ConnectionId) -> Result<(), SftpManagerError> {
        self.inner
            .released_connections
            .lock()
            .await
            .remove(&connection_id);
        self.close_connection(connection_id).await
    }

    pub async fn release_connection(
        &self,
        connection_id: ConnectionId,
    ) -> Result<(), SftpManagerError> {
        self.inner
            .released_connections
            .lock()
            .await
            .insert(connection_id);
        self.close_released_connection_if_idle(connection_id).await
    }

    pub async fn list_transfers(&self) -> TransferListSnapshot {
        self.prune_finished_transfers().await;
        let transfers = {
            let transfers = self.inner.transfers.lock().await;
            transfers
                .values()
                .filter_map(|transfer| {
                    transfer
                        .snapshot
                        .lock()
                        .ok()
                        .map(|snapshot| snapshot.clone())
                })
                .collect::<Vec<_>>()
        };
        let scheduler = self
            .inner
            .scheduler
            .runtime_snapshot()
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "could not read the SFTP scheduler runtime snapshot");
                TransferSchedulerRuntimeSnapshot {
                    occupied_slots: 0,
                    global_limit: SftpTransferPolicy::default().global_concurrency,
                    queue: HashMap::new(),
                }
            });
        build_transfer_list_snapshot(transfers, scheduler)
    }

    pub async fn pause_transfer(
        &self,
        transfer_id: TransferId,
    ) -> Result<TransferEvent, SftpManagerError> {
        self.update_transfer_control(transfer_id, TransferControl::Paused)
            .await
    }

    pub async fn resume_transfer(
        &self,
        transfer_id: TransferId,
    ) -> Result<TransferEvent, SftpManagerError> {
        self.update_transfer_control(transfer_id, TransferControl::Running)
            .await
    }

    pub async fn cancel_transfer(
        &self,
        transfer_id: TransferId,
    ) -> Result<TransferEvent, SftpManagerError> {
        self.update_transfer_control(transfer_id, TransferControl::Cancelled)
            .await
    }

    pub async fn remove_transfer(&self, transfer_id: TransferId) -> Result<(), SftpManagerError> {
        let connection_id = {
            let mut transfers = self.inner.transfers.lock().await;
            let Some(transfer) = transfers.get_mut(&transfer_id) else {
                // Already pruned or removed; treat as success so UI cleanup
                // flows stay idempotent.
                return Ok(());
            };
            if !transfer.worker_finished.load(Ordering::Acquire) || transfer.retry_pending {
                return Err(SftpManagerError::Operation(anyhow::anyhow!(
                    "cannot remove an active transfer"
                )));
            }
            transfers
                .remove(&transfer_id)
                .map(|transfer| transfer.connection_id)
        };
        if let Some(connection_id) = connection_id {
            self.close_released_connection_if_idle(connection_id)
                .await?;
        }
        Ok(())
    }

    /// Drop finished transfers that expired or exceeded the retention cap,
    /// then release connections those transfers were keeping alive. Active
    /// transfers are never touched.
    async fn prune_finished_transfers(&self) {
        let now = Instant::now();
        let expired_connections = {
            let mut transfers = self.inner.transfers.lock().await;
            if transfers.is_empty() {
                return;
            }
            let mut finished: Vec<(Instant, TransferId)> = transfers
                .iter()
                .filter_map(|(transfer_id, transfer)| {
                    (!transfer.retry_pending)
                        .then_some(transfer.finished_at)
                        .flatten()
                        .map(|finished_at| (finished_at, *transfer_id))
                })
                .collect();
            finished.sort_unstable();
            let evict: HashSet<TransferId> = finished
                .iter()
                .filter(|(finished_at, _)| {
                    now.duration_since(*finished_at) > FINISHED_TRANSFER_RETENTION
                })
                .map(|(_, transfer_id)| *transfer_id)
                .chain(
                    finished
                        .iter()
                        .take(finished.len().saturating_sub(MAX_FINISHED_TRANSFERS))
                        .map(|(_, transfer_id)| *transfer_id),
                )
                .collect();
            if evict.is_empty() {
                return;
            }
            let evict_connections = transfers
                .iter()
                .filter(|(transfer_id, _)| evict.contains(transfer_id))
                .map(|(_, transfer)| transfer.connection_id)
                .collect::<HashSet<_>>();
            transfers.retain(|transfer_id, _| {
                if evict.contains(transfer_id) {
                    tracing::debug!(%transfer_id, "pruned a finished SFTP transfer");
                    false
                } else {
                    true
                }
            });
            evict_connections
        };
        for connection_id in expired_connections {
            let _ = self.close_released_connection_if_idle(connection_id).await;
        }
    }

    async fn update_transfer_control(
        &self,
        transfer_id: TransferId,
        control: TransferControl,
    ) -> Result<TransferEvent, SftpManagerError> {
        let transfers = self.inner.transfers.lock().await;
        let transfer = transfers
            .get(&transfer_id)
            .ok_or(SftpManagerError::TransferNotFound(transfer_id))?;
        let mut snapshot = transfer.snapshot.lock().map_err(|_| {
            SftpManagerError::Operation(anyhow::anyhow!("transfer state lock poisoned"))
        })?;
        if !transfer_is_active(&snapshot.status) {
            return Ok(snapshot.clone());
        }
        if snapshot.status == TransferStatus::Cancelling {
            return Ok(snapshot.clone());
        }
        match control {
            TransferControl::Running => {
                if snapshot.status == TransferStatus::Paused {
                    snapshot.status = TransferStatus::Queued;
                    snapshot.speed_bytes_per_second = None;
                }
            }
            TransferControl::Paused => {
                if snapshot.status == TransferStatus::Running
                    || snapshot.status == TransferStatus::Queued
                {
                    snapshot.status = TransferStatus::Paused;
                    snapshot.speed_bytes_per_second = Some(0);
                }
            }
            TransferControl::Cancelled => {
                snapshot.status = TransferStatus::Cancelling;
                snapshot.speed_bytes_per_second = Some(0);
            }
        }
        snapshot.queue_position = None;
        snapshot.waiting_reason = (snapshot.status == TransferStatus::Paused)
            .then_some(TransferWaitingReason::UserPaused);
        let event = snapshot.clone();
        transfer
            .control
            .send(control)
            .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error.to_string())))?;
        Ok(event)
    }

    async fn close_connection(&self, connection_id: ConnectionId) -> Result<(), SftpManagerError> {
        let connection = self
            .inner
            .connections
            .lock()
            .await
            .remove(&connection_id)
            .ok_or(SftpManagerError::ConnectionNotFound(connection_id))?;
        match &connection.backend {
            ConnectionBackend::Ssh { sftp } => {
                sftp.close().await.context("failed to close SFTP session")?;
            }
            ConnectionBackend::Ftp { .. } => {
                // Drop the client; the inner `quit()` runs on Drop via our
                // wrapper (xsh_ftp::FtpClient::quit consumes self but we
                // cannot easily await here, so we just drop the Arc).
            }
        }
        Ok(())
    }

    async fn close_released_connection_if_idle(
        &self,
        connection_id: ConnectionId,
    ) -> Result<(), SftpManagerError> {
        let has_active_transfers = self
            .inner
            .transfers
            .lock()
            .await
            .values()
            .filter(|transfer| transfer.connection_id == connection_id)
            .any(transfer_keeps_connection);
        if has_active_transfers {
            return Ok(());
        }
        if self
            .inner
            .released_connections
            .lock()
            .await
            .remove(&connection_id)
        {
            self.close_connection(connection_id).await?;
        }
        Ok(())
    }

    pub async fn canonicalize(
        &self,
        connection_id: ConnectionId,
        path: String,
    ) -> Result<String, SftpManagerError> {
        let (backend, _, _) = self.transfer_connection(connection_id).await?;
        match &backend {
            ConnectionBackend::Ssh { sftp } => sftp
                .canonicalize(path)
                .await
                .context("failed to canonicalize remote path")
                .map_err(Into::into),
            ConnectionBackend::Ftp { ftp } => ftp
                .lock()
                .await
                .canonicalize(&path)
                .await
                .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error))),
        }
    }

    pub async fn list_directory(
        &self,
        connection_id: ConnectionId,
        path: String,
    ) -> Result<Vec<RemoteEntry>, SftpManagerError> {
        let (backend, _, _) = self.transfer_connection(connection_id).await?;
        let mut entries = match &backend {
            ConnectionBackend::Ssh { sftp } => sftp
                .read_dir(path)
                .await
                .context("failed to read remote directory")?
                .map(|entry| {
                    let metadata = entry.metadata();
                    RemoteEntry {
                        name: entry.file_name(),
                        path: entry.path(),
                        file_type: map_file_type(entry.file_type()),
                        size: metadata.len(),
                        modified_at_unix: metadata.mtime.map(u64::from),
                        permissions: metadata.permissions,
                        owner: metadata.user,
                        group: metadata.group,
                    }
                })
                .collect::<Vec<_>>(),
            ConnectionBackend::Ftp { ftp } => ftp
                .lock()
                .await
                .list_directory(&path)
                .await
                .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?,
        };
        // `to_lowercase` inside the comparator would allocate per comparison;
        // the cached key keeps large directory refreshes allocation-light.
        entries
            .sort_by_cached_key(|entry| (entry_rank(&entry.file_type), entry.name.to_lowercase()));
        Ok(entries)
    }

    pub async fn stat(
        &self,
        connection_id: ConnectionId,
        path: String,
    ) -> Result<RemoteEntry, SftpManagerError> {
        let (backend, _, _) = self.transfer_connection(connection_id).await?;
        match &backend {
            ConnectionBackend::Ssh { sftp } => {
                let metadata = sftp
                    .metadata(path.clone())
                    .await
                    .context("failed to read remote metadata")?;
                let name = path
                    .trim_end_matches('/')
                    .rsplit('/')
                    .next()
                    .filter(|value| !value.is_empty())
                    .unwrap_or(&path)
                    .to_owned();
                Ok(RemoteEntry {
                    name,
                    path,
                    file_type: map_file_type(metadata.file_type()),
                    size: metadata.len(),
                    modified_at_unix: metadata.mtime.map(u64::from),
                    permissions: metadata.permissions,
                    owner: metadata.user,
                    group: metadata.group,
                })
            }
            ConnectionBackend::Ftp { ftp } => ftp
                .lock()
                .await
                .stat(&path)
                .await
                .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error))),
        }
    }

    pub async fn create_directory(
        &self,
        connection_id: ConnectionId,
        path: String,
    ) -> Result<(), SftpManagerError> {
        let (backend, source_identity, _) = self.transfer_connection(connection_id).await?;
        let _mutation_lease = self.reserve_remote_mutation(&source_identity, [&path], true)?;
        match &backend {
            ConnectionBackend::Ssh { sftp } => {
                sftp.create_dir(path)
                    .await
                    .context("failed to create remote directory")?;
            }
            ConnectionBackend::Ftp { ftp } => {
                ftp.lock()
                    .await
                    .create_directory(&path)
                    .await
                    .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
            }
        }
        Ok(())
    }

    pub async fn rename(
        &self,
        connection_id: ConnectionId,
        old_path: String,
        new_path: String,
    ) -> Result<(), SftpManagerError> {
        let (backend, source_identity, _) = self.transfer_connection(connection_id).await?;
        let _mutation_lease =
            self.reserve_remote_mutation(&source_identity, [&old_path, &new_path], true)?;
        match &backend {
            ConnectionBackend::Ssh { sftp } => {
                sftp.rename(old_path, new_path)
                    .await
                    .context("failed to rename remote path")?;
            }
            ConnectionBackend::Ftp { ftp } => {
                ftp.lock()
                    .await
                    .rename(&old_path, &new_path)
                    .await
                    .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
            }
        }
        Ok(())
    }

    pub async fn delete(
        &self,
        connection_id: ConnectionId,
        path: String,
        is_directory: bool,
    ) -> Result<(), SftpManagerError> {
        let (backend, source_identity, _) = self.transfer_connection(connection_id).await?;
        let _mutation_lease =
            self.reserve_remote_mutation(&source_identity, [&path], is_directory)?;
        match &backend {
            ConnectionBackend::Ssh { sftp } => {
                if is_directory {
                    sftp.remove_dir(path)
                        .await
                        .context("failed to delete remote directory")?;
                } else {
                    sftp.remove_file(path)
                        .await
                        .context("failed to delete remote file")?;
                }
            }
            ConnectionBackend::Ftp { ftp } => {
                let mut client = ftp.lock().await;
                if is_directory {
                    client
                        .remove_directory_recursive(&path)
                        .await
                        .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
                } else {
                    client
                        .remove_file(&path)
                        .await
                        .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
                }
            }
        }
        Ok(())
    }

    pub async fn upload(
        &self,
        connection_id: ConnectionId,
        local_path: PathBuf,
        remote_path: String,
        overwrite: bool,
    ) -> Result<TransferSubscription, SftpManagerError> {
        self.upload_in_batch(connection_id, local_path, remote_path, overwrite, None)
            .await
    }

    pub async fn upload_in_batch(
        &self,
        connection_id: ConnectionId,
        local_path: PathBuf,
        remote_path: String,
        overwrite: bool,
        batch_id: Option<Uuid>,
    ) -> Result<TransferSubscription, SftpManagerError> {
        self.upload_with_retry(
            connection_id,
            local_path,
            remote_path,
            overwrite,
            TransferLineage {
                batch_id,
                ..Default::default()
            },
        )
        .await
    }

    async fn upload_with_retry(
        &self,
        connection_id: ConnectionId,
        local_path: PathBuf,
        remote_path: String,
        overwrite: bool,
        lineage: TransferLineage,
    ) -> Result<TransferSubscription, SftpManagerError> {
        let (backend, source_identity, scheduler_host_key) =
            self.transfer_connection(connection_id).await?;
        let local_metadata = tokio::fs::metadata(&local_path)
            .await
            .with_context(|| format!("failed to read {}", local_path.display()))?;
        if !local_metadata.is_file() {
            return Err(SftpManagerError::Operation(anyhow::anyhow!(
                "上传路径不是普通文件"
            )));
        }
        let upload_metadata =
            make_upload_resume_metadata(&local_path, &remote_path, &local_metadata);
        let destination_lease = self.reserve_destination(TransferDestination::remote(
            source_identity,
            remote_path.clone(),
        ))?;
        self.submit_managed_transfer(
            ManagedTransferParams {
                connection_id,
                direction: TransferDirection::Upload,
                local_path: local_path.clone(),
                remote_path: remote_path.clone(),
                total_bytes: local_metadata.len(),
                scheduler_host_key,
                destination_lease,
                backend,
                overwrite,
                retry_of: lineage.retry_of,
                retry_count: lineage.retry_count,
                batch_id: lineage.batch_id,
            },
            move |backend, control, run_gate, progress_sink| async move {
                let mut control = control;
                let mut run_gate = run_gate;
                let mut progress_sink = progress_sink;
                let result = upload_file(
                    UploadFileRequest {
                        backend: &backend,
                        local_path: &local_path,
                        remote_path: &remote_path,
                        overwrite,
                        expected_metadata: &upload_metadata,
                    },
                    &mut control,
                    &mut run_gate,
                    |transferred| progress_sink.report(transferred),
                )
                .await;
                (result, progress_sink)
            },
        )
        .await
    }

    pub async fn download(
        &self,
        connection_id: ConnectionId,
        remote_path: String,
        local_path: PathBuf,
        overwrite: bool,
    ) -> Result<TransferSubscription, SftpManagerError> {
        self.download_in_batch(connection_id, remote_path, local_path, overwrite, None)
            .await
    }

    pub async fn download_in_batch(
        &self,
        connection_id: ConnectionId,
        remote_path: String,
        local_path: PathBuf,
        overwrite: bool,
        batch_id: Option<Uuid>,
    ) -> Result<TransferSubscription, SftpManagerError> {
        self.download_with_retry(
            connection_id,
            remote_path,
            local_path,
            overwrite,
            TransferLineage {
                batch_id,
                ..Default::default()
            },
        )
        .await
    }

    async fn download_with_retry(
        &self,
        connection_id: ConnectionId,
        remote_path: String,
        local_path: PathBuf,
        overwrite: bool,
        lineage: TransferLineage,
    ) -> Result<TransferSubscription, SftpManagerError> {
        let (backend, source_identity, scheduler_host_key) =
            self.transfer_connection(connection_id).await?;
        let (total_bytes, modified_at_unix) = match &backend {
            ConnectionBackend::Ssh { sftp } => {
                let remote_metadata = sftp
                    .metadata(remote_path.clone())
                    .await
                    .context("failed to read remote file metadata")?;
                (remote_metadata.len(), remote_metadata.mtime.map(u64::from))
            }
            ConnectionBackend::Ftp { ftp } => {
                let mut client = ftp.lock().await;
                let size = client
                    .file_size(&remote_path)
                    .await
                    .map_err(|error| SftpManagerError::Operation(anyhow::anyhow!(error)))?;
                (size, None)
            }
        };
        let destination_lease =
            self.reserve_destination(TransferDestination::local(&local_path))?;
        self.submit_managed_transfer(
            ManagedTransferParams {
                connection_id,
                direction: TransferDirection::Download,
                local_path: local_path.clone(),
                remote_path: remote_path.clone(),
                total_bytes,
                scheduler_host_key,
                destination_lease,
                backend,
                overwrite,
                retry_of: lineage.retry_of,
                retry_count: lineage.retry_count,
                batch_id: lineage.batch_id,
            },
            move |backend, control, run_gate, progress_sink| async move {
                let backend = &backend;
                let mut control = control;
                let mut run_gate = run_gate;
                let mut progress_sink = progress_sink;
                let result = download_file(
                    backend,
                    DownloadFileRequest {
                        remote_path: &remote_path,
                        local_path: &local_path,
                        overwrite,
                        total_bytes,
                        modified_at_unix,
                        source_identity: &source_identity,
                    },
                    &mut control,
                    &mut run_gate,
                    |transferred| progress_sink.report(transferred),
                )
                .await;
                (result, progress_sink)
            },
        )
        .await
    }

    /// Retry only the original backend-owned target and overwrite decision.
    /// The failed record stays available for diagnosis; a new job carries its lineage.
    pub async fn retry_transfer(
        &self,
        transfer_id: TransferId,
    ) -> Result<TransferSubscription, SftpManagerError> {
        let (original, overwrite) = {
            let mut transfers = self.inner.transfers.lock().await;
            let transfer = transfers
                .get_mut(&transfer_id)
                .ok_or(SftpManagerError::TransferNotFound(transfer_id))?;
            let original = transfer
                .snapshot
                .lock()
                .map_err(|_| {
                    SftpManagerError::Operation(anyhow::anyhow!("transfer state lock poisoned"))
                })?
                .clone();
            if transfer.retry_pending
                || !transfer.worker_finished.load(Ordering::Acquire)
                || !matches!(
                    original.status,
                    TransferStatus::Failed | TransferStatus::Cancelled
                )
            {
                return Err(SftpManagerError::Operation(anyhow::anyhow!(
                    "只能重试已经结束的失败或已取消任务"
                )));
            }
            transfer.retry_pending = true;
            (original, transfer.overwrite)
        };
        let count = original.retry_count.saturating_add(1);
        let result = match original.direction {
            TransferDirection::Upload => {
                self.upload_with_retry(
                    original.connection_id,
                    original.local_path,
                    original.remote_path,
                    overwrite,
                    TransferLineage {
                        retry_of: Some(transfer_id),
                        retry_count: count,
                        batch_id: original.batch_id,
                    },
                )
                .await
            }
            TransferDirection::Download => {
                self.download_with_retry(
                    original.connection_id,
                    original.remote_path,
                    original.local_path,
                    overwrite,
                    TransferLineage {
                        retry_of: Some(transfer_id),
                        retry_count: count,
                        batch_id: original.batch_id,
                    },
                )
                .await
            }
        };
        if let Some(transfer) = self.inner.transfers.lock().await.get_mut(&transfer_id) {
            transfer.retry_pending = false;
        }
        result
    }

    fn schedule_retention_cleanup(&self) {
        if self
            .inner
            .retention_cleanup_scheduled
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Some(inner) = weak.upgrade() else { return };
                let manager = SftpManager { inner };
                manager.prune_finished_transfers().await;
                let transfers = manager.inner.transfers.lock().await;
                if !transfers
                    .values()
                    .any(|transfer| transfer.finished_at.is_some())
                {
                    manager
                        .inner
                        .retention_cleanup_scheduled
                        .store(false, Ordering::Release);
                    return;
                }
            }
        });
    }

    /// Shared submission scaffolding for upload/download: admission queue,
    /// transfer registry, event/control channels, and the worker tail
    /// (terminal event, lease release, finished bookkeeping, idle-connection
    /// close, retention pruning). `run` only contains the transfer itself and
    /// returns the progress sink so the terminal event carries the last
    /// reported byte count.
    async fn submit_managed_transfer<F, Fut>(
        &self,
        params: ManagedTransferParams,
        run: F,
    ) -> Result<TransferSubscription, SftpManagerError>
    where
        F: FnOnce(
                ConnectionBackend,
                watch::Receiver<TransferControl>,
                TransferRunGate,
                TransferProgressSink,
            ) -> Fut
            + Send
            + 'static,
        Fut: std::future::Future<Output = (anyhow::Result<TransferStatus>, TransferProgressSink)>
            + Send,
    {
        let ManagedTransferParams {
            connection_id,
            direction,
            local_path,
            remote_path,
            total_bytes,
            scheduler_host_key,
            destination_lease,
            backend,
            overwrite,
            retry_of,
            retry_count,
            batch_id,
        } = params;
        let session_id = self
            .inner
            .connections
            .lock()
            .await
            .get(&connection_id)
            .and_then(|connection| connection.session_id);
        let submission_sequence = self.next_submission_sequence();
        let transfer_id = Uuid::new_v4();
        self.inner
            .scheduler
            .enqueue_admission(transfer_id, submission_sequence, &scheduler_host_key)
            .map_err(SftpManagerError::Operation)?;
        let (event_tx, event_rx) = mpsc::channel(TRANSFER_EVENT_CAPACITY);
        let (control_tx, control_rx) = watch::channel(TransferControl::Running);
        let context = TerminalTransferContext {
            transfer_id,
            connection_id,
            session_id,
            batch_id,
            endpoint: scheduler_host_key.clone(),
            submission_sequence,
            direction,
            local_path,
            remote_path,
            total_bytes,
            retry_of,
            retry_count,
        };
        let snapshot = Arc::new(StdMutex::new(context.event(
            TransferStatus::Queued,
            0,
            None,
            None,
        )));
        let worker_finished = Arc::new(AtomicBool::new(false));
        self.inner.transfers.lock().await.insert(
            transfer_id,
            ManagedTransfer {
                connection_id,
                control: control_tx,
                snapshot: Arc::clone(&snapshot),
                worker_finished: Arc::clone(&worker_finished),
                finished_at: None,
                overwrite,
                retry_pending: false,
            },
        );
        let _ = event_tx.try_send(
            snapshot
                .lock()
                .map(|event| event.clone())
                .unwrap_or_else(|_| context.event(TransferStatus::Queued, 0, None, None)),
        );
        let manager = self.clone();

        tokio::spawn(async move {
            let mut control_rx = control_rx;
            let mut run_gate = TransferRunGate::new(
                manager.inner.scheduler.clone(),
                transfer_id,
                scheduler_host_key,
            );
            run_gate.set_submission_sequence(context.submission_sequence);
            run_gate.attach_status_reporter(Arc::clone(&snapshot), event_tx.clone());
            let progress_sink =
                TransferProgressSink::new(event_tx.clone(), context.clone(), Arc::clone(&snapshot));
            let (result, progress_sink) = match run_gate.wait_until_running(&mut control_rx).await {
                Err(error) => (Err(error), progress_sink),
                Ok(Some(status)) => (Ok(status), progress_sink),
                Ok(None) => run(backend, control_rx, run_gate, progress_sink).await,
            };
            let terminal_event =
                terminal_transfer_event(context, progress_sink.latest_transferred(), result);
            update_transfer_snapshot(&snapshot, terminal_event.clone());
            drop(destination_lease);
            worker_finished.store(true, Ordering::Release);
            if let Some(transfer) = manager.inner.transfers.lock().await.get_mut(&transfer_id) {
                transfer.finished_at = Some(Instant::now());
            }
            let _ = event_tx.send(terminal_event).await;
            let _ = manager
                .close_released_connection_if_idle(connection_id)
                .await;
            manager.prune_finished_transfers().await;
            manager.schedule_retention_cleanup();
        });

        Ok(TransferSubscription {
            transfer_id,
            events: event_rx,
        })
    }

    async fn transfer_connection(
        &self,
        connection_id: ConnectionId,
    ) -> Result<(ConnectionBackend, String, String), SftpManagerError> {
        self.inner
            .connections
            .lock()
            .await
            .get(&connection_id)
            .map(|connection| {
                (
                    // Clone enum by re-borrowing (ConnectionBackend is cheap
                    // to clone: both variants wrap Arc).
                    match &connection.backend {
                        ConnectionBackend::Ssh { sftp } => ConnectionBackend::Ssh {
                            sftp: Arc::clone(sftp),
                        },
                        ConnectionBackend::Ftp { ftp } => ConnectionBackend::Ftp {
                            ftp: Arc::clone(ftp),
                        },
                    },
                    connection.download_source_identity.clone(),
                    connection.scheduler_host_key.clone(),
                )
            })
            .ok_or(SftpManagerError::ConnectionNotFound(connection_id))
    }

    fn reserve_destination(
        &self,
        destination: TransferDestination,
    ) -> Result<TransferDestinationLease, SftpManagerError> {
        let artifacts = destination
            .artifacts()
            .map_err(SftpManagerError::Operation)?;
        self.reserve_artifacts(artifacts)
    }

    fn reserve_remote_mutation<'a>(
        &self,
        source_identity: &str,
        paths: impl IntoIterator<Item = &'a String>,
        include_descendants: bool,
    ) -> Result<TransferDestinationLease, SftpManagerError> {
        let artifacts = paths
            .into_iter()
            .map(|path| {
                let remote_path = normalize_remote_destination(path);
                if include_descendants {
                    TransferArtifact::RemoteTree {
                        source_identity: source_identity.to_owned(),
                        remote_path,
                    }
                } else {
                    TransferArtifact::Remote {
                        source_identity: source_identity.to_owned(),
                        remote_path,
                    }
                }
            })
            .collect();
        self.reserve_artifacts(artifacts)
    }

    fn reserve_artifacts(
        &self,
        artifacts: Vec<TransferArtifact>,
    ) -> Result<TransferDestinationLease, SftpManagerError> {
        let mut active =
            self.inner.active_destinations.lock().map_err(|_| {
                SftpManagerError::Operation(anyhow::anyhow!("传输目标租约状态不可用"))
            })?;
        if artifacts.iter().any(|artifact| {
            active
                .iter()
                .any(|active| transfer_artifacts_overlap(artifact, active))
        }) {
            return Err(SftpManagerError::Operation(anyhow::anyhow!(
                "已有传输任务或文件操作正在使用同一远端目标，请等待其完成或先取消"
            )));
        }
        active.extend(artifacts.iter().cloned());
        drop(active);
        Ok(TransferDestinationLease {
            inner: Arc::clone(&self.inner),
            artifacts,
        })
    }
}

fn build_transfer_list_snapshot(
    mut transfers: Vec<TransferEvent>,
    runtime: TransferSchedulerRuntimeSnapshot,
) -> TransferListSnapshot {
    let mut summary = TransferRuntimeSummary {
        occupied_slots: runtime.occupied_slots,
        global_limit: runtime.global_limit,
        ..TransferRuntimeSummary::default()
    };

    for transfer in &mut transfers {
        match &transfer.status {
            TransferStatus::Queued => {
                summary.queued = summary.queued.saturating_add(1);
                if let Some(observation) = runtime.queue.get(&transfer.transfer_id) {
                    transfer.queue_position = Some(observation.queue_position);
                    transfer.waiting_reason = Some(observation.waiting_reason);
                } else {
                    transfer.queue_position = None;
                    transfer.waiting_reason = None;
                }
            }
            TransferStatus::Running => {
                summary.running = summary.running.saturating_add(1);
                transfer.queue_position = None;
                transfer.waiting_reason = None;
                if let Some(speed) = transfer.speed_bytes_per_second {
                    match transfer.direction {
                        TransferDirection::Upload => {
                            summary.aggregate_upload_bytes_per_second = summary
                                .aggregate_upload_bytes_per_second
                                .saturating_add(speed);
                        }
                        TransferDirection::Download => {
                            summary.aggregate_download_bytes_per_second = summary
                                .aggregate_download_bytes_per_second
                                .saturating_add(speed);
                        }
                    }
                }
            }
            TransferStatus::Paused => {
                summary.paused = summary.paused.saturating_add(1);
                transfer.queue_position = None;
                transfer.waiting_reason = Some(TransferWaitingReason::UserPaused);
            }
            TransferStatus::Cancelling => {
                summary.cancelling = summary.cancelling.saturating_add(1);
                transfer.queue_position = None;
                transfer.waiting_reason = None;
            }
            TransferStatus::Completed | TransferStatus::Cancelled | TransferStatus::Failed => {
                transfer.queue_position = None;
                transfer.waiting_reason = None;
            }
        }
    }

    transfers.sort_by(|left, right| {
        left.submission_sequence
            .cmp(&right.submission_sequence)
            .then_with(|| left.transfer_id.cmp(&right.transfer_id))
    });
    TransferListSnapshot { transfers, summary }
}

async fn wait_for_transfer_bandwidth(
    run_gate: &mut TransferRunGate,
    control: &mut watch::Receiver<TransferControl>,
    direction: BandwidthDirection,
    maximum_bytes: usize,
) -> anyhow::Result<TransferBandwidthWaitOutcome> {
    let scheduler = run_gate.scheduler.clone();
    loop {
        if let Some(status) = run_gate.wait_until_running(control).await? {
            return Ok(TransferBandwidthWaitOutcome::Finished(status));
        }
        match scheduler
            .acquire_bandwidth(direction, maximum_bytes, control)
            .await?
        {
            BandwidthWaitOutcome::Ready(permit) => {
                return Ok(TransferBandwidthWaitOutcome::Ready(permit));
            }
            BandwidthWaitOutcome::Paused => run_gate.release(),
            BandwidthWaitOutcome::Cancelled => {
                run_gate.release();
                return Ok(TransferBandwidthWaitOutcome::Finished(
                    TransferStatus::Cancelled,
                ));
            }
        }
    }
}

async fn read_remote_exact_with_bandwidth<R: AsyncRead + Unpin>(
    remote: &mut R,
    buffer: &mut [u8],
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
) -> anyhow::Result<LimitedRemoteReadOutcome> {
    let mut offset = 0;
    while offset < buffer.len() {
        let permit = match wait_for_transfer_bandwidth(
            run_gate,
            control,
            BandwidthDirection::Download,
            buffer.len() - offset,
        )
        .await?
        {
            TransferBandwidthWaitOutcome::Ready(permit) => permit,
            TransferBandwidthWaitOutcome::Finished(status) => {
                return Ok(LimitedRemoteReadOutcome::Finished(status));
            }
        };
        let read = remote
            .read(&mut buffer[offset..offset + permit.bytes()])
            .await?;
        permit.commit(read)?;
        if read == 0 {
            return Ok(LimitedRemoteReadOutcome::Eof);
        }
        offset += read;
    }
    Ok(LimitedRemoteReadOutcome::Complete)
}

struct UploadFileRequest<'a> {
    backend: &'a ConnectionBackend,
    local_path: &'a Path,
    remote_path: &'a str,
    overwrite: bool,
    expected_metadata: &'a UploadResumeMetadata,
}

async fn upload_file(
    request: UploadFileRequest<'_>,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
    progress: impl FnMut(u64),
) -> anyhow::Result<TransferStatus> {
    match request.backend {
        ConnectionBackend::Ssh { sftp } => {
            upload_file_sftp(sftp, request, control, run_gate, progress).await
        }
        ConnectionBackend::Ftp { ftp } => {
            upload_file_ftp(ftp, request, control, run_gate, progress).await
        }
    }
}

async fn upload_file_sftp(
    session: &Arc<SftpSession>,
    request: UploadFileRequest<'_>,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
    mut progress: impl FnMut(u64),
) -> anyhow::Result<TransferStatus> {
    let UploadFileRequest {
        local_path,
        remote_path,
        overwrite,
        expected_metadata,
        ..
    } = request;
    let upload_source_token = serde_json::to_string(expected_metadata)
        .context("failed to encode the SFTP upload source token")?;
    if remote_replace::recover_remote_replace(session, remote_path, &upload_source_token).await?
        == remote_replace::RecoveryOutcome::InstalledCurrent
    {
        progress(expected_metadata.total_bytes);
        cleanup_recovered_upload_metadata(
            session,
            &upload_metadata_path(remote_path),
            expected_metadata,
        )
        .await;
        return Ok(TransferStatus::Completed);
    }

    let temporary_path = upload_temporary_path(remote_path);
    let metadata_path = upload_metadata_path(remote_path);
    let (destination, local_metadata, checkpoint) = tokio::try_join!(
        remote_symlink_metadata_if_exists(session, remote_path),
        async { Ok(tokio::fs::metadata(local_path).await?) },
        inspect_upload_checkpoint(session, &temporary_path, &metadata_path, expected_metadata),
    )?;
    if let Some(destination) = destination {
        if destination.file_type() != FileType::File {
            bail!("remote destination is not a regular file and cannot be overwritten");
        }
        if !overwrite {
            bail!("remote destination already exists");
        }
    }

    let actual_metadata = make_upload_resume_metadata(local_path, remote_path, &local_metadata);
    if &actual_metadata != expected_metadata {
        bail!("local source changed before upload started");
    }

    let mut transferred = match checkpoint {
        UploadCheckpoint::Resume(bytes) => bytes,
        _ => 0,
    };
    let resume_matches = if transferred == 0 {
        true
    } else {
        match verify_upload_resume_samples(
            session,
            local_path,
            &temporary_path,
            transferred,
            control,
            run_gate,
        )
        .await?
        {
            ResumeVerificationOutcome::Matches(matches) => matches,
            ResumeVerificationOutcome::Finished(status) => return Ok(status),
        }
    };
    let reuse_partial = matches!(checkpoint, UploadCheckpoint::Resume(_)) && resume_matches;
    if !reuse_partial {
        if matches!(
            checkpoint,
            UploadCheckpoint::Restart { has_partial: true } | UploadCheckpoint::Resume(_)
        ) {
            remove_remote_file_if_exists(session, &temporary_path).await?;
        }
        if !matches!(checkpoint, UploadCheckpoint::Fresh) {
            remove_remote_file_if_exists(session, &metadata_path).await?;
        }
        write_upload_resume_metadata(session, &metadata_path, expected_metadata).await?;
        transferred = 0;
    }
    progress(transferred);

    let mut local = tokio::fs::File::open(local_path).await?;
    if transferred > 0 {
        local.seek(SeekFrom::Start(transferred)).await?;
    }

    let flags = if reuse_partial {
        OpenFlags::WRITE
    } else {
        OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE
    };
    let mut remote = session
        .open_with_flags(temporary_path.clone(), flags)
        .await?;
    if transferred > 0 {
        remote.seek(SeekFrom::Start(transferred)).await?;
    }

    // russh-sftp pipelines the writes and splits them at the peer's limit.
    let mut buffer = vec![0_u8; 256 * 1024];
    loop {
        if let Some(status) = run_gate.wait_until_running(control).await? {
            remote.flush().await.ok();
            remote.shutdown().await.ok();
            return Ok(status);
        }
        let Some(chunk_size) =
            remaining_transfer_chunk_size(expected_metadata.total_bytes, transferred, buffer.len())
        else {
            break;
        };
        let permit = match wait_for_transfer_bandwidth(
            run_gate,
            control,
            BandwidthDirection::Upload,
            chunk_size,
        )
        .await?
        {
            TransferBandwidthWaitOutcome::Ready(permit) => permit,
            TransferBandwidthWaitOutcome::Finished(status) => {
                remote.flush().await.ok();
                remote.shutdown().await.ok();
                return Ok(status);
            }
        };
        let read = local.read(&mut buffer[..permit.bytes()]).await?;
        if read == 0 {
            permit.commit(0)?;
            break;
        }
        permit.commit(read)?;
        remote.write_all(&buffer[..read]).await?;
        transferred += read as u64;
        progress(transferred);
    }

    remote.flush().await?;
    remote.shutdown().await?;
    drop(remote);
    if let Some(status) = run_gate.wait_until_running(control).await? {
        return Ok(status);
    }
    if transferred != expected_metadata.total_bytes {
        bail!(
            "local file changed during upload: expected {} bytes, read {transferred} bytes",
            expected_metadata.total_bytes
        );
    }

    let final_local_metadata = tokio::fs::metadata(local_path).await?;
    let final_expected_metadata =
        make_upload_resume_metadata(local_path, remote_path, &final_local_metadata);
    if &final_expected_metadata != expected_metadata {
        bail!("local source changed during upload");
    }

    finalize_upload(
        session,
        &temporary_path,
        &metadata_path,
        remote_path,
        overwrite,
        expected_metadata.total_bytes,
        &upload_source_token,
    )
    .await?;
    Ok(TransferStatus::Completed)
}

/// FTP upload: stream via STOR (truncate/create). Resume uses APPE after a
/// SIZE probe when the partial file size is non-zero; FTP lacks atomic
/// rename, so a failed upload leaves the partial file for the next attempt
/// (same on-the-wire shape as the SFTP `.xsh-part` scheme).
async fn upload_file_ftp(
    ftp: &Arc<Mutex<xsh_ftp::FtpClient>>,
    request: UploadFileRequest<'_>,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
    mut progress: impl FnMut(u64),
) -> anyhow::Result<TransferStatus> {
    let UploadFileRequest {
        local_path,
        remote_path,
        expected_metadata,
        ..
    } = request;

    let local_metadata = tokio::fs::metadata(local_path).await?;
    let actual_metadata = make_upload_resume_metadata(local_path, remote_path, &local_metadata);
    if &actual_metadata != expected_metadata {
        bail!("local source changed before upload started");
    }

    let temporary_path = upload_temporary_path(remote_path);
    let mut transferred = 0u64;
    let partial_size = {
        let mut client = ftp.lock().await;
        match client.file_size(&temporary_path).await {
            Ok(size) if size > 0 && size < expected_metadata.total_bytes => size,
            _ => 0,
        }
    };

    let mut local = tokio::fs::File::open(local_path).await?;
    if partial_size > 0 {
        // Verify the first bytes match before resuming (best effort).
        let mut client = ftp.lock().await;
        let mut remote_head = client
            .open_read(&temporary_path)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        let mut head_buf = vec![0u8; partial_size.min(RESUME_VERIFICATION_BLOCK_BYTES) as usize];
        remote_head.read_exact(&mut head_buf).await?;
        drop(remote_head);
        let mut local_head = vec![0u8; head_buf.len()];
        local.read_exact(&mut local_head).await?;
        if local_head == head_buf {
            transferred = partial_size;
        }
        // STOR replaces the partial on mismatch. Rewind the sampled prefix.
        local.seek(SeekFrom::Start(transferred)).await?;
    }

    progress(transferred);

    // Open a single STOR (or APPE for resume) stream and write all chunks
    // through it. FTP data connections are expensive to set up; opening one
    // per 256 KiB chunk both wastes round-trips and triggers servers that
    // rate-limit or reject frequent APPE commands (e.g. proftpd with
    // "AllowStoreRestart off").
    let mut buffer = vec![0_u8; 256 * 1024];
    let mut client = ftp.lock().await;
    let mut writer: Box<dyn xsh_ftp::FtpWriteStream> = if transferred == 0 {
        client
            .open_write(&temporary_path)
            .await
            .map_err(|error| anyhow::anyhow!(error))?
    } else {
        // Resume path: try APPE first. Some servers (proftpd with
        // AllowStoreRestart=off) reject APPE; fall back to truncating STOR
        // and re-uploading from scratch in that case.
        match client.open_append(&temporary_path).await {
            Ok(w) => w,
            Err(_) => {
                transferred = 0;
                local.seek(SeekFrom::Start(0)).await?;
                client
                    .open_write(&temporary_path)
                    .await
                    .map_err(|error| anyhow::anyhow!(error))?
            }
        }
    };
    drop(client);
    progress(transferred);
    loop {
        if let Some(status) = run_gate.wait_until_running(control).await? {
            writer.shutdown().await.ok();
            return Ok(status);
        }
        let Some(chunk_size) =
            remaining_transfer_chunk_size(expected_metadata.total_bytes, transferred, buffer.len())
        else {
            break;
        };
        let permit = match wait_for_transfer_bandwidth(
            run_gate,
            control,
            BandwidthDirection::Upload,
            chunk_size,
        )
        .await?
        {
            TransferBandwidthWaitOutcome::Ready(permit) => permit,
            TransferBandwidthWaitOutcome::Finished(status) => {
                writer.shutdown().await.ok();
                return Ok(status);
            }
        };
        let read = local.read(&mut buffer[..permit.bytes()]).await?;
        if read == 0 {
            permit.commit(0)?;
            break;
        }
        permit.commit(read)?;
        writer
            .write_all(&buffer[..read])
            .await
            .context("FTP upload write failed")?;
        transferred += read as u64;
        progress(transferred);
    }
    // Shutdown the write side. We intentionally do NOT call finish() here:
    // some servers (proftpd with certain configs) close the control
    // connection without sending a 226 after STOR, which makes finish()
    // block forever. Dropping the writer closes the data connection; the
    // next command on the control connection absorbs the pending reply.
    writer
        .shutdown()
        .await
        .context("FTP upload shutdown failed")?;
    drop(writer);

    if transferred != expected_metadata.total_bytes {
        bail!(
            "local file changed during upload: expected {} bytes, read {transferred} bytes",
            expected_metadata.total_bytes
        );
    }

    let final_local_metadata = tokio::fs::metadata(local_path).await?;
    let final_expected_metadata =
        make_upload_resume_metadata(local_path, remote_path, &final_local_metadata);
    if &final_expected_metadata != expected_metadata {
        bail!("local source changed during upload");
    }

    // No atomic rename on most FTP servers for arbitrary overwrite; RNFR/RNTE
    // works only when the destination does not exist on strict servers. We
    // therefore best-effort rename the temporary file to the final path.
    let mut client = ftp.lock().await;
    if let Err(rename_error) = client.rename(&temporary_path, remote_path).await {
        tracing::warn!(
            %remote_path,
            %rename_error,
            "FTP rename after upload failed; leaving the temporary file in place"
        );
        // Surface the rename failure so the UI reports a failed transfer and
        // the user can retry; the partial is still resumable.
        bail!("FTP 上传后重命名失败：{rename_error}");
    }
    let _ = client.remove_file(&upload_metadata_path(remote_path)).await;
    Ok(TransferStatus::Completed)
}

fn upload_temporary_path(remote_path: &str) -> String {
    format!("{remote_path}.xsh-part")
}

fn upload_metadata_path(remote_path: &str) -> String {
    format!("{remote_path}.xsh-part.meta")
}

fn make_upload_resume_metadata(
    local_path: &Path,
    remote_path: &str,
    local_metadata: &std::fs::Metadata,
) -> UploadResumeMetadata {
    UploadResumeMetadata {
        version: UPLOAD_RESUME_METADATA_VERSION,
        local_path: local_path.to_string_lossy().into_owned(),
        remote_path: normalize_remote_destination(remote_path),
        total_bytes: local_metadata.len(),
        modified_at_unix_nanos: local_metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos()),
    }
}

fn can_resume_upload(
    saved: &UploadResumeMetadata,
    expected: &UploadResumeMetadata,
    partial_bytes: u64,
) -> bool {
    upload_resume_metadata_matches(saved, expected) && partial_bytes <= expected.total_bytes
}

fn upload_resume_metadata_matches(
    saved: &UploadResumeMetadata,
    expected: &UploadResumeMetadata,
) -> bool {
    saved.version == expected.version
        && saved.local_path == expected.local_path
        && remote_destinations_match(&saved.remote_path, &expected.remote_path)
        && saved.total_bytes == expected.total_bytes
        && saved.modified_at_unix_nanos == expected.modified_at_unix_nanos
}

enum UploadCheckpoint {
    Fresh,
    Restart { has_partial: bool },
    Resume(u64),
}

async fn inspect_upload_checkpoint(
    session: &SftpSession,
    temporary_path: &str,
    metadata_path: &str,
    expected: &UploadResumeMetadata,
) -> anyhow::Result<UploadCheckpoint> {
    let (temporary_metadata, resume_metadata) = tokio::try_join!(
        remote_symlink_metadata_if_exists(session, temporary_path),
        remote_symlink_metadata_if_exists(session, metadata_path),
    )?;
    let Some(resume_metadata) = resume_metadata else {
        if temporary_metadata.is_some() {
            bail!(
                "SFTP upload checkpoint collision at {temporary_path}; its metadata is missing, so the existing file was left untouched"
            );
        }
        return Ok(UploadCheckpoint::Fresh);
    };
    if resume_metadata.file_type() != FileType::File {
        bail!(
            "SFTP upload checkpoint metadata is not a regular file: {metadata_path}; it was left untouched"
        );
    }
    if resume_metadata.len() > RESUME_METADATA_MAX_BYTES {
        bail!(
            "SFTP upload checkpoint metadata is too large: {metadata_path}; it was left untouched"
        );
    }
    let raw_metadata = read_remote_resume_metadata(session, metadata_path)
        .await
        .with_context(|| {
            format!("failed to read SFTP upload checkpoint metadata {metadata_path}")
        })?;
    let saved = serde_json::from_slice::<UploadResumeMetadata>(&raw_metadata).with_context(|| {
        format!(
            "SFTP upload checkpoint metadata is not recognized: {metadata_path}; existing artifacts were left untouched"
        )
    })?;
    if saved.version != UPLOAD_RESUME_METADATA_VERSION
        || !remote_destinations_match(&saved.remote_path, &expected.remote_path)
    {
        bail!(
            "SFTP upload checkpoint metadata does not belong to {remote_path}; existing artifacts were left untouched",
            remote_path = expected.remote_path.as_str()
        );
    }

    let Some(temporary_metadata) = temporary_metadata else {
        return Ok(UploadCheckpoint::Restart { has_partial: false });
    };
    if temporary_metadata.file_type() != FileType::File {
        bail!(
            "SFTP upload checkpoint is not a regular file: {temporary_path}; it was left untouched"
        );
    }
    let partial_bytes = temporary_metadata.len();

    Ok(if can_resume_upload(&saved, expected, partial_bytes) {
        UploadCheckpoint::Resume(partial_bytes)
    } else {
        UploadCheckpoint::Restart { has_partial: true }
    })
}

async fn verify_upload_resume_samples(
    session: &SftpSession,
    local_path: &Path,
    temporary_path: &str,
    partial_bytes: u64,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
) -> anyhow::Result<ResumeVerificationOutcome> {
    let sample_bytes = partial_bytes.min(RESUME_VERIFICATION_BLOCK_BYTES) as usize;
    for offset in resume_sample_offsets(partial_bytes) {
        let mut local = tokio::fs::File::open(local_path).await?;
        local.seek(SeekFrom::Start(offset)).await?;
        let mut remote = session.open(temporary_path.to_owned()).await?;
        remote.seek(SeekFrom::Start(offset)).await?;
        let mut local_sample = vec![0_u8; sample_bytes];
        let mut remote_sample = vec![0_u8; sample_bytes];
        if local.read_exact(&mut local_sample).await.is_err() {
            return Ok(ResumeVerificationOutcome::Matches(false));
        }
        match read_remote_exact_with_bandwidth(&mut remote, &mut remote_sample, control, run_gate)
            .await?
        {
            LimitedRemoteReadOutcome::Complete => {}
            LimitedRemoteReadOutcome::Eof => {
                return Ok(ResumeVerificationOutcome::Matches(false));
            }
            LimitedRemoteReadOutcome::Finished(status) => {
                return Ok(ResumeVerificationOutcome::Finished(status));
            }
        }
        if local_sample != remote_sample {
            return Ok(ResumeVerificationOutcome::Matches(false));
        }
    }
    Ok(ResumeVerificationOutcome::Matches(true))
}

async fn write_upload_resume_metadata(
    session: &SftpSession,
    metadata_path: &str,
    metadata: &UploadResumeMetadata,
) -> anyhow::Result<()> {
    let temporary_metadata_path = format!("{metadata_path}.tmp");
    if let Some(existing) =
        remote_symlink_metadata_if_exists(session, &temporary_metadata_path).await?
    {
        if existing.file_type() != FileType::File || existing.len() > RESUME_METADATA_MAX_BYTES {
            bail!(
                "SFTP upload checkpoint metadata temporary path is occupied: {temporary_metadata_path}; it was left untouched"
            );
        }
        let raw = read_remote_resume_metadata(session, &temporary_metadata_path).await?;
        let saved = serde_json::from_slice::<UploadResumeMetadata>(&raw).ok();
        if !saved
            .as_ref()
            .is_some_and(|saved| upload_resume_metadata_matches(saved, metadata))
        {
            bail!(
                "SFTP upload checkpoint metadata temporary path contains unrecognized data: {temporary_metadata_path}; it was left untouched"
            );
        }
        session.remove_file(temporary_metadata_path.clone()).await?;
    }
    let encoded =
        serde_json::to_vec(metadata).context("failed to encode upload resume metadata")?;
    let mut remote = session
        .open_with_flags(
            temporary_metadata_path.clone(),
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
        )
        .await?;
    let write_result = async {
        remote.write_all(&encoded).await?;
        remote.flush().await?;
        remote.shutdown().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    drop(remote);
    if let Err(error) = write_result {
        let _ = session.remove_file(temporary_metadata_path).await;
        return Err(error);
    }
    if let Err(error) = session
        .rename(temporary_metadata_path.clone(), metadata_path.to_owned())
        .await
    {
        let _ = session.remove_file(temporary_metadata_path).await;
        return Err(error.into());
    }
    Ok(())
}

async fn finalize_upload(
    session: &SftpSession,
    temporary_path: &str,
    metadata_path: &str,
    remote_path: &str,
    overwrite: bool,
    replacement_size: u64,
    upload_source_token: &str,
) -> anyhow::Result<()> {
    if let Some(destination) = remote_symlink_metadata_if_exists(session, remote_path).await? {
        if destination.file_type() != FileType::File {
            bail!("远程目标不是普通文件，不能执行覆盖");
        }
        if !overwrite {
            bail!("remote destination already exists");
        }
    }
    let replacement_fingerprint =
        remote_replace::fingerprint_remote_file(session, temporary_path, replacement_size).await?;
    match session
        .rename(temporary_path.to_owned(), remote_path.to_owned())
        .await
    {
        Ok(()) => {}
        Err(rename_error) => {
            let destination = remote_symlink_metadata_if_exists(session, remote_path)
                .await
                .with_context(|| {
                    format!(
                        "failed to inspect the remote destination after rename failed: {rename_error}"
                    )
                })?;
            let temporary = remote_symlink_metadata_if_exists(session, temporary_path)
                .await
                .with_context(|| {
                    format!(
                        "failed to inspect the upload temporary file after rename failed: {rename_error}"
                    )
                })?;
            match (destination, temporary) {
                (Some(destination), None) if destination.file_type() == FileType::File => {
                    if destination.len() != replacement_size
                        || !remote_replace::verify_remote_file_fingerprint(
                            session,
                            remote_path,
                            &replacement_fingerprint,
                        )
                        .await?
                    {
                        bail!(
                            "remote rename returned an error and the destination fingerprint is ambiguous: {rename_error}"
                        );
                    }
                }
                (Some(destination), Some(temporary))
                    if overwrite
                        && destination.file_type() == FileType::File
                        && temporary.file_type() == FileType::File =>
                {
                    let initial_error = rename_error.to_string();
                    remote_replace::replace_remote_file(
                        session,
                        remote_path,
                        &replacement_fingerprint,
                        upload_source_token,
                        &initial_error,
                    )
                    .await?;
                }
                (Some(destination), _) if destination.file_type() != FileType::File => {
                    bail!("远程目标不是普通文件，不能执行覆盖");
                }
                (_, Some(temporary)) if temporary.file_type() != FileType::File => {
                    bail!(
                        "SFTP upload temporary path is not a regular file: {temporary_path}; it was left untouched"
                    );
                }
                _ => return Err(rename_error.into()),
            }
        }
    }
    if let Err(error) = remove_remote_file_if_exists(session, metadata_path).await {
        tracing::warn!(path = %metadata_path, %error, "could not remove completed upload metadata");
    }
    Ok(())
}

async fn remove_remote_file_if_exists(session: &SftpSession, path: &str) -> anyhow::Result<()> {
    if session.try_exists(path.to_owned()).await? {
        session.remove_file(path.to_owned()).await?;
    }
    Ok(())
}

async fn cleanup_recovered_upload_metadata(
    session: &SftpSession,
    metadata_path: &str,
    expected: &UploadResumeMetadata,
) {
    for path in [metadata_path.to_owned(), format!("{metadata_path}.tmp")] {
        let existing = match remote_symlink_metadata_if_exists(session, &path).await {
            Ok(existing) => existing,
            Err(error) => {
                tracing::warn!(%path, %error, "could not inspect recovered upload metadata");
                continue;
            }
        };
        let Some(existing) = existing else {
            continue;
        };
        if existing.file_type() != FileType::File || existing.len() > RESUME_METADATA_MAX_BYTES {
            tracing::warn!(
                %path,
                "recovered upload metadata is not a recognized regular file and was left untouched"
            );
            continue;
        }
        let matches = match read_remote_resume_metadata(session, &path).await {
            Ok(raw) => serde_json::from_slice::<UploadResumeMetadata>(&raw)
                .is_ok_and(|saved| upload_resume_metadata_matches(&saved, expected)),
            Err(error) => {
                tracing::warn!(%path, %error, "could not read recovered upload metadata");
                false
            }
        };
        if !matches {
            tracing::warn!(
                %path,
                "recovered upload metadata does not match the installed source and was left untouched"
            );
            continue;
        }
        if let Err(error) = session.remove_file(path.clone()).await {
            tracing::warn!(%path, %error, "could not remove recovered upload metadata");
        }
    }
}

async fn remote_symlink_metadata_if_exists(
    session: &SftpSession,
    path: &str,
) -> anyhow::Result<Option<russh_sftp::client::fs::Metadata>> {
    match session.symlink_metadata(path.to_owned()).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(None),
        Err(error) => Err(error.into()),
    }
}

async fn read_remote_resume_metadata(session: &SftpSession, path: &str) -> anyhow::Result<Vec<u8>> {
    let remote = session.open(path.to_owned()).await?;
    let mut limited = remote.take(RESUME_METADATA_MAX_BYTES + 1);
    let mut raw = Vec::new();
    limited.read_to_end(&mut raw).await?;
    if raw.len() as u64 > RESUME_METADATA_MAX_BYTES {
        bail!("SFTP resume metadata exceeds the size limit: {path}");
    }
    Ok(raw)
}

// Concurrent READ pipelining for downloads. `fs::File` keeps at most one
// SSH_FXP_READ in flight, which caps serial throughput at chunk/RTT, so
// downloads open several handles and claim disjoint ranges from one queue.
const DOWNLOAD_PIPELINE_HANDLES: usize = 6;
// russh-sftp's default packet limit includes nine bytes of FXP_DATA framing
// when the peer does not advertise limits. Start with one usable payload.
const DOWNLOAD_CHUNK_BYTES: usize = 256 * 1024 - 9;
// Covers readers, the channel AND the writer's out-of-order map. A chunk
// releases its slot only after it has been written or discarded.
const DOWNLOAD_BUFFERED_CHUNKS: usize = DOWNLOAD_PIPELINE_HANDLES * 2;

struct DownloadChunk {
    data: Vec<u8>,
    _buffer_permit: OwnedSemaphorePermit,
}

enum DownloadReadMessage {
    Chunk { offset: u64, chunk: DownloadChunk },
    EndOfStream,
    Failed { error: anyhow::Error },
}

/// Buffers returned by the writer after a chunk lands on disk, so readers
/// stop allocating a fresh 256 KiB Vec for every chunk at high throughput.
type DownloadBufferPool = Arc<StdMutex<Vec<Vec<u8>>>>;
const DOWNLOAD_RECYCLE_MIN_CAPACITY: usize = 64 * 1024;
const DOWNLOAD_RECYCLE_MAX_BUFFERS: usize = 16;

fn take_recycled_download_buffer(recycle: &DownloadBufferPool, needed: usize) -> Option<Vec<u8>> {
    let mut pool = recycle.lock().ok()?;
    while let Some(mut buffer) = pool.pop() {
        if buffer.capacity() >= needed {
            buffer.clear();
            buffer.resize(needed, 0);
            return Some(buffer);
        }
    }
    None
}

fn recycle_download_buffer(recycle: &DownloadBufferPool, buffer: Vec<u8>) {
    if buffer.capacity() < DOWNLOAD_RECYCLE_MIN_CAPACITY {
        return;
    }
    if let Ok(mut pool) = recycle.lock()
        && pool.len() < DOWNLOAD_RECYCLE_MAX_BUFFERS
    {
        pool.push(buffer);
    }
}

struct DownloadPipeline {
    receiver: mpsc::Receiver<DownloadReadMessage>,
    readers: usize,
    recycle: DownloadBufferPool,
    // Dropping the writer cancels all readers, including those blocked on
    // network reads, pause notifications, bandwidth or buffer credit.
    _tasks: JoinSet<()>,
}

struct DownloadReadWork {
    next_offset: AtomicU64,
    range_bytes: AtomicU64,
    total_bytes: u64,
    buffers: Arc<Semaphore>,
}

impl DownloadReadWork {
    fn claim_range(&self) -> Option<(u64, usize)> {
        // Use the same size for the reservation and the returned range even if
        // a sibling observes a smaller server limit concurrently.
        let range_bytes = self.range_bytes.load(Ordering::Relaxed);
        self.next_offset
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |offset| {
                (offset < self.total_bytes)
                    .then(|| offset.saturating_add(range_bytes).min(self.total_bytes))
            })
            .ok()
            .map(|offset| {
                let bytes = (self.total_bytes - offset).min(range_bytes);
                (offset, bytes as usize)
            })
    }
}

async fn spawn_download_pipeline(
    session: &SftpSession,
    remote_path: &str,
    start_offset: u64,
    total_bytes: u64,
    scheduler: TransferScheduler,
    control: watch::Receiver<TransferControl>,
) -> anyhow::Result<DownloadPipeline> {
    let remaining = total_bytes.saturating_sub(start_offset);
    let chunk_cap = (DOWNLOAD_CHUNK_BYTES as u64).max(1);
    let handle_count = DOWNLOAD_PIPELINE_HANDLES
        .min(usize::try_from(remaining.div_ceil(chunk_cap)).unwrap_or(DOWNLOAD_PIPELINE_HANDLES))
        .max(1);
    let opens = (0..handle_count).map(|_| {
        let path = remote_path.to_owned();
        async move { session.open(path).await }
    });
    let mut opened = Vec::with_capacity(handle_count);
    let mut first_error: Option<anyhow::Error> = None;
    for result in join_all(opens).await {
        match result {
            Ok(handle) => opened.push(handle),
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(error.into());
                }
            }
        }
    }
    if opened.is_empty() {
        bail!("failed to open the remote file for download: {first_error:?}");
    }
    let readers = opened.len();
    let (chunk_tx, receiver) = mpsc::channel::<DownloadReadMessage>(DOWNLOAD_BUFFERED_CHUNKS);
    let recycle: DownloadBufferPool = Arc::new(StdMutex::new(Vec::new()));
    let work = Arc::new(DownloadReadWork {
        next_offset: AtomicU64::new(start_offset),
        range_bytes: AtomicU64::new(DOWNLOAD_CHUNK_BYTES as u64),
        total_bytes,
        buffers: Arc::new(Semaphore::new(DOWNLOAD_BUFFERED_CHUNKS)),
    });
    let mut tasks = JoinSet::new();
    for handle in opened {
        let task_tx = chunk_tx.clone();
        let task_scheduler = scheduler.clone();
        let task_control = control.clone();
        let task_recycle = Arc::clone(&recycle);
        let task_work = Arc::clone(&work);
        tasks.spawn(async move {
            let outcome = run_download_reader(
                handle,
                Arc::clone(&task_work),
                task_scheduler,
                task_control,
                task_tx.clone(),
                task_recycle,
            )
            .await;
            if outcome.is_err() {
                // A missing range cannot be repaired by later chunks. Wake
                // readers waiting for credit so the writer can finish draining
                // the contiguous prefix instead of deadlocking on a hole.
                task_work.buffers.close();
            }
            let message = outcome.unwrap_or_else(|error| DownloadReadMessage::Failed { error });
            let _ = task_tx.send(message).await;
        });
    }
    drop(chunk_tx);
    Ok(DownloadPipeline {
        receiver,
        readers,
        recycle,
        _tasks: tasks,
    })
}

async fn run_download_reader(
    mut remote: RemoteFile,
    work: Arc<DownloadReadWork>,
    scheduler: TransferScheduler,
    mut control: watch::Receiver<TransferControl>,
    chunk_tx: mpsc::Sender<DownloadReadMessage>,
    recycle: DownloadBufferPool,
) -> anyhow::Result<DownloadReadMessage> {
    loop {
        if work.next_offset.load(Ordering::Relaxed) >= work.total_bytes {
            return Ok(DownloadReadMessage::EndOfStream);
        }
        let control_state = *control.borrow_and_update();
        match control_state {
            TransferControl::Running => {}
            TransferControl::Paused => {
                control
                    .changed()
                    .await
                    .context("transfer control channel closed")?;
                continue;
            }
            TransferControl::Cancelled => bail!("transfer cancelled"),
        }
        // Reserve memory BEFORE claiming the next offset. Otherwise later
        // chunks could exhaust the budget while the earliest chunk waits.
        let buffer_permit = tokio::select! {
            changed = control.changed() => {
                changed.context("transfer control channel closed")?;
                continue;
            }
            permit = Arc::clone(&work.buffers).acquire_owned() => {
                permit.context("download buffer budget closed")?
            }
        };
        let Some((offset, desired)) = work.claim_range() else {
            return Ok(DownloadReadMessage::EndOfStream);
        };
        remote.seek(SeekFrom::Start(offset)).await?;
        let mut buffer =
            take_recycled_download_buffer(&recycle, desired).unwrap_or_else(|| vec![0_u8; desired]);
        let mut filled = 0_usize;
        let mut hit_end = false;
        let mut failure = None;
        while filled < buffer.len() {
            let permit = match scheduler
                .acquire_bandwidth(
                    BandwidthDirection::Download,
                    buffer.len() - filled,
                    &mut control,
                )
                .await?
            {
                BandwidthWaitOutcome::Ready(permit) => permit,
                BandwidthWaitOutcome::Paused => {
                    control
                        .changed()
                        .await
                        .context("transfer control channel closed")?;
                    continue;
                }
                BandwidthWaitOutcome::Cancelled => bail!("transfer cancelled"),
            };
            let reserved_end = filled + permit.bytes();
            let mut received = 0;
            while filled < reserved_end {
                match remote.read(&mut buffer[filled..reserved_end]).await {
                    Ok(0) => {
                        hit_end = true;
                        break;
                    }
                    Ok(read) => {
                        if filled == 0 && reserved_end == desired && read < desired && read >= 4096
                        {
                            // Keep future ranges a whole number of observed
                            // payloads. Still fill this already-claimed range.
                            let aligned = desired / read * read;
                            work.range_bytes
                                .fetch_min(aligned as u64, Ordering::Relaxed);
                        }
                        filled += read;
                        received += read;
                    }
                    Err(error) => {
                        failure =
                            Some(anyhow::Error::from(error).context("SFTP download read failed"));
                        break;
                    }
                }
            }
            permit.commit(received)?;
            if hit_end || failure.is_some() {
                break;
            }
        }
        if filled > 0 {
            buffer.truncate(filled);
            if chunk_tx
                .send(DownloadReadMessage::Chunk {
                    offset,
                    chunk: DownloadChunk {
                        data: buffer,
                        _buffer_permit: buffer_permit,
                    },
                })
                .await
                .is_err()
            {
                bail!("the download writer stopped before the reader finished");
            }
        }
        if let Some(error) = failure {
            // The contiguous prefix can still be saved as a resume checkpoint.
            return Err(error);
        }
        if hit_end {
            bail!("remote file ended early in download range at offset {offset}");
        }
    }
}

async fn download_file(
    backend: &ConnectionBackend,
    request: DownloadFileRequest<'_>,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
    mut progress: impl FnMut(u64),
) -> anyhow::Result<TransferStatus> {
    if tokio::fs::try_exists(request.local_path).await? && !request.overwrite {
        bail!("local destination already exists");
    }
    if let Some(parent) = request.local_path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }

    let temporary_path = download_temporary_path(request.local_path);
    let metadata_path = download_metadata_path(request.local_path);
    let expected_metadata = DownloadResumeMetadata {
        version: DOWNLOAD_RESUME_METADATA_VERSION,
        remote_path: request.remote_path.to_owned(),
        total_bytes: request.total_bytes,
        modified_at_unix: request.modified_at_unix,
        source_identity: request.source_identity.to_owned(),
    };
    let partial_bytes =
        resumable_partial_bytes(&temporary_path, &metadata_path, &expected_metadata).await?;

    if partial_bytes.is_none() {
        remove_file_if_exists(&temporary_path).await?;
        remove_file_if_exists(&metadata_path).await?;
        write_download_resume_metadata(&metadata_path, &expected_metadata).await?;
    }
    let mut transferred = partial_bytes.unwrap_or(0);
    let resume_matches = if transferred == 0 {
        true
    } else {
        match backend {
            ConnectionBackend::Ssh { sftp } => {
                match verify_download_resume_samples(
                    sftp,
                    request.remote_path,
                    &temporary_path,
                    transferred,
                    control,
                    run_gate,
                )
                .await?
                {
                    ResumeVerificationOutcome::Matches(matches) => matches,
                    ResumeVerificationOutcome::Finished(status) => return Ok(status),
                }
            }
            ConnectionBackend::Ftp { .. } => true,
        }
    };
    if !resume_matches {
        remove_file_if_exists(&temporary_path).await?;
        remove_file_if_exists(&metadata_path).await?;
        write_download_resume_metadata(&metadata_path, &expected_metadata).await?;
        transferred = 0;
    }
    progress(transferred);

    let mut local = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&temporary_path)
        .await?;
    if transferred == request.total_bytes {
        drop(local);
        finalize_download(
            &temporary_path,
            &metadata_path,
            request.local_path,
            request.overwrite,
        )
        .await?;
        return Ok(TransferStatus::Completed);
    }
    if transferred > 0 {
        local.seek(SeekFrom::Start(transferred)).await?;
    }

    match backend {
        ConnectionBackend::Ssh { sftp } => {
            let pipeline = spawn_download_pipeline(
                sftp,
                request.remote_path,
                transferred,
                request.total_bytes,
                run_gate.scheduler.clone(),
                control.clone(),
            )
            .await?;
            let DownloadPipeline {
                receiver: mut chunk_rx,
                recycle,
                readers: mut live_readers,
                _tasks,
            } = pipeline;
            let mut pending_chunks: HashMap<u64, DownloadChunk> = HashMap::new();
            let mut next_write_offset = transferred;
            let mut reader_failure: Option<anyhow::Error> = None;
            while live_readers > 0 {
                if let Some(status) = run_gate.wait_until_running(control).await? {
                    local.flush().await.ok();
                    local.shutdown().await.ok();
                    return Ok(status);
                }
                let message = tokio::select! {
                    changed = control.changed() => {
                        if changed.is_err() {
                            bail!("transfer control channel closed");
                        }
                        continue;
                    }
                    message = chunk_rx.recv() => match message {
                        Some(message) => message,
                        None => break,
                    },
                };
                match message {
                    DownloadReadMessage::Chunk { offset, chunk } => {
                        if offset < next_write_offset || pending_chunks.contains_key(&offset) {
                            bail!("SFTP download returned an overlapping chunk at offset {offset}");
                        }
                        if offset != next_write_offset {
                            pending_chunks.insert(offset, chunk);
                            continue;
                        }
                        let mut chunk = chunk;
                        loop {
                            local.write_all(&chunk.data).await?;
                            next_write_offset += chunk.data.len() as u64;
                            transferred += chunk.data.len() as u64;
                            progress(transferred);
                            recycle_download_buffer(&recycle, chunk.data);
                            drop(chunk._buffer_permit);
                            match pending_chunks.remove(&next_write_offset) {
                                Some(buffered) => chunk = buffered,
                                None => break,
                            }
                        }
                    }
                    DownloadReadMessage::EndOfStream => {
                        live_readers -= 1;
                    }
                    DownloadReadMessage::Failed { error } => {
                        if reader_failure.is_none() {
                            reader_failure = Some(error);
                        }
                        live_readers -= 1;
                    }
                }
            }
            local.flush().await?;
            local.shutdown().await.ok();
            drop(local);
            if let Some(error) = reader_failure {
                return Err(error);
            }
            if transferred != request.total_bytes {
                bail!(
                    "remote file ended early: expected {} bytes, received {transferred} bytes",
                    request.total_bytes
                );
            }
        }
        ConnectionBackend::Ftp { ftp } => {
            // FTP data connections are single-stream by protocol design;
            // opening many concurrent RETR handles on real servers leads to
            // "already in transfer" rejections. We therefore download with a
            // single stream and rely on the existing bandwidth scheduler.
            let mut client = ftp.lock().await;
            let (mut remote, stream_start) = client
                .open_read_from(request.remote_path, transferred)
                .await
                .map_err(|error| anyhow::anyhow!(error))?;
            drop(client);
            if stream_start != transferred {
                local.set_len(stream_start).await?;
                local.seek(SeekFrom::Start(stream_start)).await?;
                transferred = stream_start;
                progress(transferred);
            }
            let mut buffer = vec![0u8; 256 * 1024];
            loop {
                if let Some(status) = run_gate.wait_until_running(control).await? {
                    local.flush().await.ok();
                    local.shutdown().await.ok();
                    return Ok(status);
                }
                let Some(chunk_size) =
                    remaining_transfer_chunk_size(request.total_bytes, transferred, buffer.len())
                else {
                    break;
                };
                let permit = match wait_for_transfer_bandwidth(
                    run_gate,
                    control,
                    BandwidthDirection::Download,
                    chunk_size,
                )
                .await?
                {
                    TransferBandwidthWaitOutcome::Ready(permit) => permit,
                    TransferBandwidthWaitOutcome::Finished(status) => {
                        local.flush().await.ok();
                        local.shutdown().await.ok();
                        return Ok(status);
                    }
                };
                let read = remote.read(&mut buffer[..permit.bytes()]).await?;
                permit.commit(read)?;
                if read == 0 {
                    break;
                }
                // Validate REST before the last write: even an interruption
                // must not leave a full-size, unverified checkpoint to publish.
                if stream_start > 0 && transferred + read as u64 == request.total_bytes {
                    match remote.read(&mut [0; 1]).await {
                        Ok(0) => {}
                        result => {
                            local.set_len(0).await?;
                            result?;
                            bail!("FTP server returned data past the expected resume range");
                        }
                    }
                }
                local.write_all(&buffer[..read]).await?;
                transferred += read as u64;
                progress(transferred);
            }
            local.flush().await?;
            local.shutdown().await.ok();
            drop(local);
            if transferred != request.total_bytes {
                bail!(
                    "remote file ended early: expected {} bytes, received {transferred} bytes",
                    request.total_bytes
                );
            }
        }
    }
    finalize_download(
        &temporary_path,
        &metadata_path,
        request.local_path,
        request.overwrite,
    )
    .await?;
    Ok(TransferStatus::Completed)
}

fn download_temporary_path(local_path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.xsh-part", local_path.to_string_lossy()))
}

fn download_metadata_path(local_path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.xsh-part.meta", local_path.to_string_lossy()))
}

fn can_resume_download(
    saved: &DownloadResumeMetadata,
    expected: &DownloadResumeMetadata,
    partial_bytes: u64,
) -> bool {
    saved == expected && partial_bytes <= expected.total_bytes
}

fn remaining_transfer_chunk_size(
    total_bytes: u64,
    transferred_bytes: u64,
    maximum: usize,
) -> Option<usize> {
    let remaining = total_bytes.saturating_sub(transferred_bytes);
    (remaining > 0).then(|| maximum.min(usize::try_from(remaining).unwrap_or(usize::MAX)))
}

async fn resumable_partial_bytes(
    temporary_path: &Path,
    metadata_path: &Path,
    expected: &DownloadResumeMetadata,
) -> anyhow::Result<Option<u64>> {
    let temporary_metadata = local_symlink_metadata_if_exists(temporary_path).await?;
    let resume_metadata = local_symlink_metadata_if_exists(metadata_path).await?;
    let Some(resume_metadata) = resume_metadata else {
        if temporary_metadata.is_some() {
            bail!(
                "download checkpoint collision at {}; its metadata is missing, so the existing file was left untouched",
                temporary_path.display()
            );
        }
        return Ok(None);
    };
    if !resume_metadata.is_file() {
        bail!(
            "download checkpoint metadata is not a regular file: {}; it was left untouched",
            metadata_path.display()
        );
    }
    if resume_metadata.len() > RESUME_METADATA_MAX_BYTES {
        bail!(
            "download checkpoint metadata is too large: {}; it was left untouched",
            metadata_path.display()
        );
    }
    let raw_metadata = read_local_resume_metadata(metadata_path)
        .await
        .with_context(|| {
            format!(
                "failed to read download checkpoint metadata {}",
                metadata_path.display()
            )
        })?;
    let saved = serde_json::from_slice::<DownloadResumeMetadata>(&raw_metadata).with_context(|| {
        format!(
            "download checkpoint metadata is not recognized: {}; existing artifacts were left untouched",
            metadata_path.display()
        )
    })?;
    if saved.version != DOWNLOAD_RESUME_METADATA_VERSION {
        bail!(
            "download checkpoint metadata version is unsupported at {}; existing artifacts were left untouched",
            metadata_path.display()
        );
    }

    let Some(temporary_metadata) = temporary_metadata else {
        return Ok(None);
    };
    if !temporary_metadata.is_file() {
        bail!(
            "download checkpoint is not a regular file: {}; it was left untouched",
            temporary_path.display()
        );
    }
    let partial_bytes = temporary_metadata.len();

    Ok(can_resume_download(&saved, expected, partial_bytes).then_some(partial_bytes))
}

async fn local_symlink_metadata_if_exists(
    path: &Path,
) -> anyhow::Result<Option<std::fs::Metadata>> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

async fn read_local_resume_metadata(path: &Path) -> anyhow::Result<Vec<u8>> {
    let local = tokio::fs::File::open(path).await?;
    let mut limited = local.take(RESUME_METADATA_MAX_BYTES + 1);
    let mut raw = Vec::new();
    limited.read_to_end(&mut raw).await?;
    if raw.len() as u64 > RESUME_METADATA_MAX_BYTES {
        bail!("resume metadata exceeds the size limit: {}", path.display());
    }
    Ok(raw)
}

fn resume_sample_offsets(partial_bytes: u64) -> Vec<u64> {
    if partial_bytes == 0 {
        return Vec::new();
    }
    let sample_bytes = partial_bytes.min(RESUME_VERIFICATION_BLOCK_BYTES);
    let tail_offset = partial_bytes - sample_bytes;
    if tail_offset == 0 {
        vec![0]
    } else {
        vec![0, tail_offset]
    }
}

async fn verify_download_resume_samples(
    session: &SftpSession,
    remote_path: &str,
    temporary_path: &Path,
    partial_bytes: u64,
    control: &mut watch::Receiver<TransferControl>,
    run_gate: &mut TransferRunGate,
) -> anyhow::Result<ResumeVerificationOutcome> {
    let sample_bytes = partial_bytes.min(RESUME_VERIFICATION_BLOCK_BYTES) as usize;
    for offset in resume_sample_offsets(partial_bytes) {
        let mut remote = session.open(remote_path.to_owned()).await?;
        remote.seek(SeekFrom::Start(offset)).await?;
        let mut local = tokio::fs::File::open(temporary_path).await?;
        local.seek(SeekFrom::Start(offset)).await?;
        let mut remote_sample = vec![0_u8; sample_bytes];
        let mut local_sample = vec![0_u8; sample_bytes];
        match read_remote_exact_with_bandwidth(&mut remote, &mut remote_sample, control, run_gate)
            .await?
        {
            LimitedRemoteReadOutcome::Complete => {}
            LimitedRemoteReadOutcome::Eof => {
                return Ok(ResumeVerificationOutcome::Matches(false));
            }
            LimitedRemoteReadOutcome::Finished(status) => {
                return Ok(ResumeVerificationOutcome::Finished(status));
            }
        }
        if local.read_exact(&mut local_sample).await.is_err() || remote_sample != local_sample {
            return Ok(ResumeVerificationOutcome::Matches(false));
        }
    }
    Ok(ResumeVerificationOutcome::Matches(true))
}

async fn write_download_resume_metadata(
    metadata_path: &Path,
    metadata: &DownloadResumeMetadata,
) -> anyhow::Result<()> {
    let temporary_metadata_path = PathBuf::from(format!("{}.tmp", metadata_path.to_string_lossy()));
    if let Some(existing) = local_symlink_metadata_if_exists(&temporary_metadata_path).await? {
        if !existing.is_file() || existing.len() > RESUME_METADATA_MAX_BYTES {
            bail!(
                "download checkpoint metadata temporary path is occupied: {}; it was left untouched",
                temporary_metadata_path.display()
            );
        }
        let raw = read_local_resume_metadata(&temporary_metadata_path).await?;
        let saved = serde_json::from_slice::<DownloadResumeMetadata>(&raw).ok();
        if saved.as_ref() != Some(metadata) {
            bail!(
                "download checkpoint metadata temporary path contains unrecognized data: {}; it was left untouched",
                temporary_metadata_path.display()
            );
        }
        tokio::fs::remove_file(&temporary_metadata_path).await?;
    }
    let encoded =
        serde_json::to_vec(metadata).context("failed to encode download resume metadata")?;
    let mut temporary_metadata = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary_metadata_path)
        .await
        .with_context(|| {
            format!(
                "download checkpoint metadata temporary path is already occupied or unavailable: {}; existing data was left untouched",
                temporary_metadata_path.display()
            )
        })?;
    let write_result = async {
        temporary_metadata.write_all(&encoded).await?;
        temporary_metadata.flush().await?;
        temporary_metadata.shutdown().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    drop(temporary_metadata);
    if let Err(error) = write_result {
        let _ = tokio::fs::remove_file(&temporary_metadata_path).await;
        return Err(error);
    }
    if let Err(error) = tokio::fs::rename(&temporary_metadata_path, metadata_path).await {
        let _ = tokio::fs::remove_file(&temporary_metadata_path).await;
        return Err(error.into());
    }
    Ok(())
}

async fn finalize_download(
    temporary_path: &Path,
    metadata_path: &Path,
    local_path: &Path,
    overwrite: bool,
) -> anyhow::Result<()> {
    let destination_exists = match tokio::fs::symlink_metadata(local_path).await {
        Ok(metadata) if metadata.is_file() => true,
        Ok(_) => bail!("本地目标不是普通文件，不能执行覆盖"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    if destination_exists && !overwrite {
        bail!("local destination already exists");
    }
    if destination_exists {
        replace_local_file(temporary_path, local_path).await?;
    } else if overwrite {
        tokio::fs::rename(temporary_path, local_path).await?;
    } else {
        install_local_file_without_overwrite(temporary_path, local_path).await?;
    }
    if let Err(error) = remove_file_if_exists(metadata_path).await {
        tracing::warn!(path = %metadata_path.display(), %error, "could not remove completed download metadata");
    }
    Ok(())
}

async fn install_local_file_without_overwrite(
    temporary_path: &Path,
    local_path: &Path,
) -> anyhow::Result<()> {
    tokio::fs::hard_link(temporary_path, local_path).await?;
    if let Err(error) = tokio::fs::remove_file(temporary_path).await {
        tracing::warn!(path = %temporary_path.display(), %error, "could not remove installed download checkpoint");
    }
    Ok(())
}

async fn replace_local_file(temporary_path: &Path, local_path: &Path) -> anyhow::Result<()> {
    tokio::fs::rename(temporary_path, local_path).await?;
    Ok(())
}

async fn remove_file_if_exists(path: &Path) -> anyhow::Result<()> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn terminal_transfer_event(
    context: TerminalTransferContext,
    last_transferred_bytes: u64,
    result: anyhow::Result<TransferStatus>,
) -> TransferEvent {
    let (status, error, transferred_bytes) = match result {
        Ok(status) => {
            let transferred = if status == TransferStatus::Completed {
                context.total_bytes
            } else {
                last_transferred_bytes
            };
            (status, None, transferred)
        }
        Err(error) => (
            TransferStatus::Failed,
            Some(format!("{error:#}")),
            last_transferred_bytes,
        ),
    };
    context.event(status, transferred_bytes, Some(0), error)
}

fn transfer_is_active(status: &TransferStatus) -> bool {
    matches!(
        status,
        TransferStatus::Queued
            | TransferStatus::Running
            | TransferStatus::Paused
            | TransferStatus::Cancelling
    )
}

fn map_file_type(file_type: FileType) -> RemoteFileType {
    match file_type {
        FileType::Dir => RemoteFileType::Directory,
        FileType::File => RemoteFileType::File,
        FileType::Symlink => RemoteFileType::Symlink,
        FileType::Other => RemoteFileType::Other,
    }
}

fn entry_rank(file_type: &RemoteFileType) -> u8 {
    match file_type {
        RemoteFileType::Directory => 0,
        RemoteFileType::Symlink => 1,
        RemoteFileType::File => 2,
        RemoteFileType::Other => 3,
    }
}

fn sftp_client_config() -> client::Config {
    client::Config {
        nodelay: true,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        ..Default::default()
    }
}

// The SFTP write pipeline depth: how many SSH_FXP_WRITE requests may be in
// flight before we wait for acknowledgements. The default of 8 caps upload
// throughput at 8 x write_size / RTT on high-latency links.
const SFTP_MAX_CONCURRENT_WRITES: usize = 32;

fn sftp_session_config() -> SftpSessionConfig {
    SftpSessionConfig {
        max_concurrent_writes: SFTP_MAX_CONCURRENT_WRITES,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unknown_host_handler_captures_the_presented_key_and_role() {
        const ED25519_KEY: &str =
            "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
        let public_key = PublicKey::from_openssh(&format!("ssh-ed25519 {ED25519_KEY}"))
            .expect("test public key");
        let failure = Arc::new(Mutex::new(None));
        let mut handler = SftpHostKeyHandler {
            role: HostKeyRole::ProxyJump,
            host: "jump.example.com".into(),
            port: 2222,
            known_host: None,
            failure: Arc::clone(&failure),
        };

        assert!(
            !client::Handler::check_server_key(&mut handler, &public_key)
                .await
                .unwrap()
        );
        let captured = failure.lock().await.take().expect("host key challenge");
        let SftpHostKeyFailure::Unknown(captured) = captured else {
            panic!("expected an unknown Host Key challenge");
        };
        assert_eq!(captured.role, HostKeyRole::ProxyJump);
        assert_eq!(captured.host, "jump.example.com");
        assert_eq!(captured.port, 2222);
        assert_eq!(captured.key_type, "ssh-ed25519");
        assert_eq!(
            captured.fingerprint,
            public_key.fingerprint(HashAlg::Sha256).to_string()
        );
        assert_eq!(captured.public_key, public_key.to_openssh().unwrap());
    }

    #[tokio::test]
    async fn handshake_error_returns_the_exact_structured_host_key_challenge() {
        let challenge = HostKeyApproval {
            role: HostKeyRole::ProxyJump,
            host: "jump.example.com".into(),
            port: 2222,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:test".into(),
            public_key: "ssh-ed25519 AAAA".into(),
        };
        let presented = Arc::new(Mutex::new(Some(SftpHostKeyFailure::Unknown(
            challenge.clone(),
        ))));

        let error = sftp_connect_error(
            anyhow::anyhow!("russh rejected the key"),
            &presented,
            "outer connection context".into(),
        )
        .await;

        assert!(matches!(
            error,
            SftpManagerError::HostKeyUnknown(value) if value == challenge
        ));
        assert!(presented.lock().await.is_none());
    }

    #[tokio::test]
    async fn changed_host_key_keeps_the_role_endpoint_and_both_fingerprints() {
        const ED25519_KEY: &str =
            "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
        let public_key = PublicKey::from_openssh(&format!("ssh-ed25519 {ED25519_KEY}"))
            .expect("test public key");
        let failure = Arc::new(Mutex::new(None));
        let mut handler = SftpHostKeyHandler {
            role: HostKeyRole::Target,
            host: "target.example.com".into(),
            port: 22,
            known_host: Some(
                serde_json::from_str(
                    r#"{"host":"target.example.com","port":22,"keyType":"ssh-ed25519","fingerprint":"SHA256:expected","publicKey":"ssh-ed25519 AAAAexpected","firstSeen":"2026-01-01T00:00:00Z","lastSeen":"2026-01-01T00:00:00Z"}"#,
                )
                .unwrap(),
            ),
            failure: Arc::clone(&failure),
        };

        assert!(
            !client::Handler::check_server_key(&mut handler, &public_key)
                .await
                .unwrap()
        );
        let error = sftp_connect_error(
            anyhow::anyhow!("russh rejected the changed key"),
            &failure,
            "outer connection context".into(),
        )
        .await;

        assert!(matches!(
            error,
            SftpManagerError::HostKeyChanged {
                role: HostKeyRole::Target,
                host,
                port: 22,
                expected_fingerprint,
                presented_fingerprint,
            } if host == "target.example.com"
                && expected_fingerprint == "SHA256:expected"
                && presented_fingerprint == public_key.fingerprint(HashAlg::Sha256).to_string()
        ));
    }

    #[tokio::test]
    async fn ordinary_handshake_error_keeps_its_context() {
        let presented = Arc::new(Mutex::new(None));
        let error = sftp_connect_error(
            anyhow::anyhow!("connection reset"),
            &presented,
            "target handshake failed".into(),
        )
        .await;

        assert!(matches!(&error, SftpManagerError::Operation(_)));
        assert!(error.to_string().contains("target handshake failed"));
    }

    fn test_transfer_event(
        transfer_id: TransferId,
        sequence: u64,
        status: TransferStatus,
        direction: TransferDirection,
        speed: Option<u64>,
    ) -> TransferEvent {
        TerminalTransferContext {
            transfer_id,
            connection_id: Uuid::new_v4(),
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: sequence,
            direction,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2_048,
            retry_of: None,
            retry_count: 0,
        }
        .event(status, 512, speed, None)
    }

    #[test]
    fn transfer_list_snapshot_sorts_by_submission_and_aggregates_directional_speed() {
        let running_upload = Uuid::from_u128(1);
        let queued_download = Uuid::from_u128(2);
        let paused_upload = Uuid::from_u128(3);
        let mut queue = HashMap::new();
        queue.insert(
            queued_download,
            TransferQueueObservation {
                queue_position: 1,
                waiting_reason: TransferWaitingReason::PerHostConcurrency,
            },
        );
        let snapshot = build_transfer_list_snapshot(
            vec![
                test_transfer_event(
                    queued_download,
                    2,
                    TransferStatus::Queued,
                    TransferDirection::Download,
                    None,
                ),
                test_transfer_event(
                    paused_upload,
                    3,
                    TransferStatus::Paused,
                    TransferDirection::Upload,
                    Some(0),
                ),
                test_transfer_event(
                    running_upload,
                    1,
                    TransferStatus::Running,
                    TransferDirection::Upload,
                    Some(u64::MAX),
                ),
            ],
            TransferSchedulerRuntimeSnapshot {
                occupied_slots: 1,
                global_limit: 2,
                queue,
            },
        );

        assert_eq!(
            snapshot
                .transfers
                .iter()
                .map(|transfer| transfer.submission_sequence)
                .collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        let queued = &snapshot.transfers[1];
        assert_eq!(queued.queue_position, Some(1));
        assert_eq!(
            queued.waiting_reason,
            Some(TransferWaitingReason::PerHostConcurrency)
        );
        assert_eq!(
            snapshot.transfers[2].waiting_reason,
            Some(TransferWaitingReason::UserPaused)
        );
        assert_eq!(snapshot.summary.occupied_slots, 1);
        assert_eq!(snapshot.summary.global_limit, 2);
        assert_eq!(snapshot.summary.running, 1);
        assert_eq!(snapshot.summary.queued, 1);
        assert_eq!(snapshot.summary.paused, 1);
        assert_eq!(snapshot.summary.aggregate_upload_bytes_per_second, u64::MAX);
        assert_eq!(snapshot.summary.aggregate_download_bytes_per_second, 0);
    }

    #[test]
    fn scheduler_runtime_snapshot_explains_global_and_per_host_waiters() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 2,
                per_host_concurrency: 1,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let host_a_waiter = Uuid::from_u128(11);
        let host_c_waiter = Uuid::from_u128(12);
        {
            let mut state = scheduler.inner.state.lock().unwrap();
            state.active_global = 2;
            state.active_by_host.insert("host-a:22".into(), 1);
            state.active_by_host.insert("host-b:22".into(), 1);
            state.admission_queue.push_back(AdmissionWaiter {
                transfer_id: host_a_waiter,
                host_key: "host-a:22".into(),
                submission_sequence: 0,
            });
            state.admission_queue.push_back(AdmissionWaiter {
                transfer_id: host_c_waiter,
                host_key: "host-c:22".into(),
                submission_sequence: 0,
            });
        }

        let full = scheduler.runtime_snapshot().unwrap();
        assert_eq!(full.queue[&host_a_waiter].queue_position, 1);
        assert_eq!(
            full.queue[&host_a_waiter].waiting_reason,
            TransferWaitingReason::GlobalConcurrency
        );
        assert_eq!(
            full.queue[&host_c_waiter].waiting_reason,
            TransferWaitingReason::GlobalConcurrency
        );

        {
            let mut state = scheduler.inner.state.lock().unwrap();
            state.active_global = 1;
        }
        let host_limited = scheduler.runtime_snapshot().unwrap();
        assert_eq!(
            host_limited.queue[&host_a_waiter].waiting_reason,
            TransferWaitingReason::PerHostConcurrency
        );
        assert_eq!(
            host_limited.queue[&host_c_waiter].waiting_reason,
            TransferWaitingReason::QueueOrder
        );
    }

    #[tokio::test]
    async fn pre_registered_admission_is_released_when_worker_is_cancelled_before_start() {
        let scheduler = TransferScheduler::default();
        let transfer_id = Uuid::from_u128(21);
        let earlier_transfer_id = Uuid::from_u128(22);
        scheduler
            .enqueue_admission(transfer_id, 2, "host-a:22")
            .unwrap();
        scheduler
            .enqueue_admission(earlier_transfer_id, 1, "host-a:22")
            .unwrap();
        assert_eq!(
            scheduler.runtime_snapshot().unwrap().queue[&earlier_transfer_id].queue_position,
            1
        );
        assert_eq!(
            scheduler.runtime_snapshot().unwrap().queue[&transfer_id].queue_position,
            2
        );

        let (control, mut receiver) = watch::channel(TransferControl::Cancelled);
        let result = scheduler
            .acquire_admission(transfer_id, "host-a:22", &mut receiver)
            .await
            .unwrap();
        assert!(result.is_none());
        drop(control);
        assert_eq!(
            scheduler.runtime_snapshot().unwrap().queue[&earlier_transfer_id].queue_position,
            1
        );

        let (earlier_control, mut earlier_receiver) = watch::channel(TransferControl::Cancelled);
        assert!(
            scheduler
                .acquire_admission(earlier_transfer_id, "host-a:22", &mut earlier_receiver,)
                .await
                .unwrap()
                .is_none()
        );
        drop(earlier_control);
        assert!(scheduler.runtime_snapshot().unwrap().queue.is_empty());
    }

    #[test]
    fn submission_sequence_is_monotonic_and_one_based() {
        let manager = SftpManager::new();
        assert_eq!(manager.next_submission_sequence(), 1);
        assert_eq!(manager.next_submission_sequence(), 2);
        assert_eq!(manager.next_submission_sequence(), 3);
    }

    fn resume_metadata(remote_path: &str, total_bytes: u64) -> DownloadResumeMetadata {
        DownloadResumeMetadata {
            version: DOWNLOAD_RESUME_METADATA_VERSION,
            remote_path: remote_path.to_owned(),
            total_bytes,
            modified_at_unix: Some(1_700_000_000),
            source_identity: "files.example.com:22:SHA256:expected".into(),
        }
    }

    #[test]
    fn transfer_progress_is_throttled_before_the_event_queue() {
        let (events, mut received) = mpsc::channel(TRANSFER_EVENT_CAPACITY);
        let context = TerminalTransferContext {
            transfer_id: Uuid::new_v4(),
            connection_id: Uuid::new_v4(),
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: 0,
            direction: TransferDirection::Upload,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2_048,
            retry_of: None,
            retry_count: 0,
        };
        let snapshot = Arc::new(StdMutex::new(context.event(
            TransferStatus::Queued,
            0,
            None,
            None,
        )));
        let mut reporter = TransferProgressReporter::new(events, context, snapshot);

        reporter.report(0);
        reporter.report(1_024);

        assert_eq!(received.try_recv().unwrap().transferred_bytes, 0);
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn transfer_progress_cannot_overwrite_paused_or_cancelled_state() {
        let (events, _received) = mpsc::channel(TRANSFER_EVENT_CAPACITY);
        let context = TerminalTransferContext {
            transfer_id: Uuid::new_v4(),
            connection_id: Uuid::new_v4(),
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: 0,
            direction: TransferDirection::Upload,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2_048,
            retry_of: None,
            retry_count: 0,
        };
        let snapshot = Arc::new(StdMutex::new(context.event(
            TransferStatus::Paused,
            512,
            Some(0),
            None,
        )));
        let mut reporter = TransferProgressReporter::new(events, context, Arc::clone(&snapshot));

        reporter.report(1_024);
        {
            let paused = snapshot.lock().unwrap();
            assert_eq!(paused.status, TransferStatus::Paused);
            assert_eq!(paused.transferred_bytes, 1_024);
            assert_eq!(paused.speed_bytes_per_second, Some(0));
        }

        snapshot.lock().unwrap().status = TransferStatus::Cancelling;
        reporter.report(1_536);
        let cancelling = snapshot.lock().unwrap();
        assert_eq!(cancelling.status, TransferStatus::Cancelling);
        assert_eq!(cancelling.transferred_bytes, 1_536);
        assert_eq!(cancelling.speed_bytes_per_second, Some(0));
    }

    #[test]
    fn terminal_transfer_event_preserves_terminal_status() {
        let context = TerminalTransferContext {
            transfer_id: Uuid::new_v4(),
            connection_id: Uuid::new_v4(),
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: 0,
            direction: TransferDirection::Download,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2_048,
            retry_of: None,
            retry_count: 0,
        };
        let event = terminal_transfer_event(context, 1_024, Ok(TransferStatus::Completed));
        assert_eq!(event.status, TransferStatus::Completed);
        assert_eq!(event.transferred_bytes, 2_048);
        assert_eq!(event.speed_bytes_per_second, Some(0));
    }

    #[tokio::test]
    async fn scheduler_enforces_global_and_per_host_limits_without_head_of_line_blocking() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 2,
                per_host_concurrency: 1,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (_control_a1, mut receiver_a1) = watch::channel(TransferControl::Running);
        let permit_a1 = scheduler
            .acquire_admission(Uuid::new_v4(), "host-a:22", &mut receiver_a1)
            .await
            .unwrap()
            .unwrap();

        let (control_a2, mut receiver_a2) = watch::channel(TransferControl::Running);
        let transfer_a2 = Uuid::new_v4();
        let mut waiting_a2 =
            Box::pin(scheduler.acquire_admission(transfer_a2, "host-a:22", &mut receiver_a2));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiting_a2)
                .await
                .is_err()
        );

        let (_control_b, mut receiver_b) = watch::channel(TransferControl::Running);
        let permit_b = scheduler
            .acquire_admission(Uuid::new_v4(), "host-b:22", &mut receiver_b)
            .await
            .unwrap()
            .unwrap();

        let (_control_c, mut receiver_c) = watch::channel(TransferControl::Running);
        let mut waiting_c =
            Box::pin(scheduler.acquire_admission(Uuid::new_v4(), "host-c:22", &mut receiver_c));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiting_c)
                .await
                .is_err()
        );
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 3,
                per_host_concurrency: 1,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let permit_c = tokio::time::timeout(Duration::from_millis(100), &mut waiting_c)
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        control_a2.send(TransferControl::Cancelled).unwrap();
        assert!(waiting_a2.await.unwrap().is_none());
        drop((permit_a1, permit_b, permit_c));
    }

    #[tokio::test]
    async fn lowering_concurrency_waits_for_running_tasks_to_drain() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 3,
                per_host_concurrency: 3,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (_control_a, mut receiver_a) = watch::channel(TransferControl::Running);
        let (_control_b, mut receiver_b) = watch::channel(TransferControl::Running);
        let (_control_c, mut receiver_c) = watch::channel(TransferControl::Running);
        let permit_a = scheduler
            .acquire_admission(Uuid::new_v4(), "host-a:22", &mut receiver_a)
            .await
            .unwrap()
            .unwrap();
        let permit_b = scheduler
            .acquire_admission(Uuid::new_v4(), "host-b:22", &mut receiver_b)
            .await
            .unwrap()
            .unwrap();
        let permit_c = scheduler
            .acquire_admission(Uuid::new_v4(), "host-c:22", &mut receiver_c)
            .await
            .unwrap()
            .unwrap();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 1,
                per_host_concurrency: 1,
                ..SftpTransferPolicy::default()
            })
            .unwrap();

        let (_waiting_control, mut waiting_receiver) = watch::channel(TransferControl::Running);
        let mut waiting = Box::pin(scheduler.acquire_admission(
            Uuid::new_v4(),
            "host-d:22",
            &mut waiting_receiver,
        ));
        drop(permit_a);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiting)
                .await
                .is_err()
        );
        drop(permit_b);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiting)
                .await
                .is_err()
        );
        drop(permit_c);
        let permit_d = tokio::time::timeout(Duration::from_millis(100), waiting)
            .await
            .expect("new transfer should run after active count reaches the lower limit")
            .unwrap()
            .unwrap();
        drop(permit_d);
    }

    #[tokio::test]
    async fn paused_run_gate_releases_its_host_slot_and_requeues_on_resume() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 1,
                per_host_concurrency: 1,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (control_a, mut receiver_a) = watch::channel(TransferControl::Running);
        let mut gate = TransferRunGate::new(scheduler.clone(), Uuid::new_v4(), "host-a:22".into());
        assert!(
            gate.wait_until_running(&mut receiver_a)
                .await
                .unwrap()
                .is_none()
        );

        control_a.send(TransferControl::Paused).unwrap();
        let mut paused_gate = Box::pin(gate.wait_until_running(&mut receiver_a));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut paused_gate)
                .await
                .is_err()
        );
        let (_control_b, mut receiver_b) = watch::channel(TransferControl::Running);
        let permit_b = scheduler
            .acquire_admission(Uuid::new_v4(), "host-a:22", &mut receiver_b)
            .await
            .unwrap()
            .unwrap();
        drop(permit_b);

        control_a.send(TransferControl::Cancelled).unwrap();
        assert_eq!(paused_gate.await.unwrap(), Some(TransferStatus::Cancelled));
    }

    #[tokio::test]
    async fn run_gate_publishes_running_with_transfer_ownership() {
        let scheduler = TransferScheduler::default();
        let transfer_id = Uuid::new_v4();
        let connection_id = Uuid::new_v4();
        let context = TerminalTransferContext {
            transfer_id,
            connection_id,
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: 0,
            direction: TransferDirection::Download,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2048,
            retry_of: None,
            retry_count: 0,
        };
        let snapshot = Arc::new(StdMutex::new(context.event(
            TransferStatus::Queued,
            0,
            None,
            None,
        )));
        let (events, mut received) = mpsc::channel(TRANSFER_EVENT_CAPACITY);
        let mut gate = TransferRunGate::new(scheduler, transfer_id, context.endpoint.clone());
        gate.attach_status_reporter(Arc::clone(&snapshot), events);
        let (_control, mut receiver) = watch::channel(TransferControl::Running);

        assert!(
            gate.wait_until_running(&mut receiver)
                .await
                .unwrap()
                .is_none()
        );
        let running = snapshot.lock().unwrap().clone();
        assert_eq!(running.status, TransferStatus::Running);
        assert_eq!(running.connection_id, connection_id);
        assert_eq!(running.endpoint, context.endpoint);
        assert_eq!(received.try_recv().unwrap(), running);
    }

    #[tokio::test]
    async fn aggregate_bandwidth_wait_is_directional_dynamic_and_cancellable() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 1024,
                download_limit_bytes_per_second: 0,
                ..SftpTransferPolicy::default()
            })
            .unwrap();

        let (_initial_control, mut initial_receiver) = watch::channel(TransferControl::Running);
        let initial = match scheduler
            .acquire_bandwidth(BandwidthDirection::Upload, 64 * 1024, &mut initial_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected an initial bandwidth permit, got {outcome:?}"),
        };
        assert_eq!(initial.bytes(), 1024);
        initial.commit(1024).unwrap();

        let (_download_control, mut download_receiver) = watch::channel(TransferControl::Running);
        let download = match scheduler
            .acquire_bandwidth(
                BandwidthDirection::Download,
                64 * 1024,
                &mut download_receiver,
            )
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected an unlimited download permit, got {outcome:?}"),
        };
        assert_eq!(download.bytes(), 64 * 1024);
        download.commit(64 * 1024).unwrap();

        let (cancel, mut receiver) = watch::channel(TransferControl::Running);
        let mut waiting =
            Box::pin(scheduler.acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut receiver));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiting)
                .await
                .is_err()
        );
        cancel.send(TransferControl::Cancelled).unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_millis(100), &mut waiting)
                .await
                .unwrap()
                .unwrap(),
            BandwidthWaitOutcome::Cancelled
        ));

        let (_control, mut receiver) = watch::channel(TransferControl::Running);
        let mut dynamic =
            Box::pin(scheduler.acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut receiver));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut dynamic)
                .await
                .is_err()
        );
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 0,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let dynamic = tokio::time::timeout(Duration::from_millis(100), &mut dynamic)
            .await
            .unwrap()
            .unwrap();
        let BandwidthWaitOutcome::Ready(dynamic) = dynamic else {
            panic!("expected a dynamic bandwidth permit");
        };
        dynamic.commit(1024).unwrap();
    }

    #[tokio::test]
    async fn bandwidth_wait_preserves_elapsed_time_across_queue_notifications() {
        tokio::time::pause();
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 0,
                download_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();

        let (_initial_control, mut initial_receiver) = watch::channel(TransferControl::Running);
        let initial = match scheduler
            .acquire_bandwidth(BandwidthDirection::Download, 1024, &mut initial_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected an initial bandwidth permit, got {outcome:?}"),
        };
        initial.commit(1024).unwrap();

        let download_scheduler = scheduler.clone();
        let (_download_control, mut download_receiver) = watch::channel(TransferControl::Running);
        let download = tokio::spawn(async move {
            download_scheduler
                .acquire_bandwidth(BandwidthDirection::Download, 1024, &mut download_receiver)
                .await
                .unwrap()
        });
        tokio::task::yield_now().await;
        assert!(!download.is_finished());

        tokio::time::advance(Duration::from_millis(400)).await;
        let (_upload_control, mut upload_receiver) = watch::channel(TransferControl::Running);
        let upload = match scheduler
            .acquire_bandwidth(BandwidthDirection::Upload, 64 * 1024, &mut upload_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected an unlimited upload permit, got {outcome:?}"),
        };
        upload.commit(64 * 1024).unwrap();
        scheduler
            .bandwidth_notify(BandwidthDirection::Download)
            .notify_waiters();

        tokio::time::advance(Duration::from_millis(700)).await;
        tokio::task::yield_now().await;
        assert!(download.is_finished());
        let BandwidthWaitOutcome::Ready(download) = download.await.unwrap() else {
            panic!("expected the queued download permit");
        };
        download.commit(1024).unwrap();
    }

    #[tokio::test]
    async fn bandwidth_permit_refunds_a_short_read() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                download_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (_first_control, mut first_receiver) = watch::channel(TransferControl::Running);
        let first = match scheduler
            .acquire_bandwidth(BandwidthDirection::Download, 1024, &mut first_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected the initial download permit, got {outcome:?}"),
        };
        first.commit(512).unwrap();

        let (_second_control, mut second_receiver) = watch::channel(TransferControl::Running);
        let second = tokio::time::timeout(
            Duration::from_millis(20),
            scheduler.acquire_bandwidth(BandwidthDirection::Download, 512, &mut second_receiver),
        )
        .await
        .expect("unused reservation should be immediately reusable")
        .unwrap();
        let BandwidthWaitOutcome::Ready(second) = second else {
            panic!("expected the refunded download permit");
        };
        second.commit(512).unwrap();
    }

    #[tokio::test]
    async fn upload_tail_reserves_only_the_remaining_bytes() {
        tokio::time::pause();
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let total_bytes = 1025;
        let mut transferred = 0;
        let (_control, mut receiver) = watch::channel(TransferControl::Running);

        let first_maximum =
            remaining_transfer_chunk_size(total_bytes, transferred, 64 * 1024).unwrap();
        let first = match scheduler
            .acquire_bandwidth(BandwidthDirection::Upload, first_maximum, &mut receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected the initial upload permit, got {outcome:?}"),
        };
        assert_eq!(first.bytes(), 1024);
        transferred += first.bytes() as u64;
        first.commit(1024).unwrap();

        let tail_maximum =
            remaining_transfer_chunk_size(total_bytes, transferred, 64 * 1024).unwrap();
        assert_eq!(tail_maximum, 1);
        let tail_scheduler = scheduler.clone();
        let tail = tokio::spawn(async move {
            tail_scheduler
                .acquire_bandwidth(BandwidthDirection::Upload, tail_maximum, &mut receiver)
                .await
                .unwrap()
        });
        tokio::task::yield_now().await;
        assert!(!tail.is_finished());
        tokio::time::advance(Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        let BandwidthWaitOutcome::Ready(tail) = tail.await.unwrap() else {
            panic!("expected the upload tail permit");
        };
        assert_eq!(tail.bytes(), 1);
        transferred += 1;
        tail.commit(1).unwrap();
        assert_eq!(
            remaining_transfer_chunk_size(total_bytes, transferred, 64 * 1024),
            None
        );
    }

    #[tokio::test]
    async fn remote_resume_reads_share_the_download_bandwidth_limit() {
        tokio::time::pause();
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                download_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (mut writer, reader) = tokio::io::duplex(4096);
        let expected = vec![0x5a; 2048];
        writer.write_all(&expected).await.unwrap();
        writer.shutdown().await.unwrap();

        let read_scheduler = scheduler.clone();
        let read = tokio::spawn(async move {
            let mut reader = reader;
            let mut buffer = vec![0_u8; 2048];
            let mut gate = TransferRunGate::new(read_scheduler, Uuid::new_v4(), "host-a:22".into());
            let (_control, mut receiver) = watch::channel(TransferControl::Running);
            let outcome = read_remote_exact_with_bandwidth(
                &mut reader,
                &mut buffer,
                &mut receiver,
                &mut gate,
            )
            .await
            .unwrap();
            (outcome, buffer)
        });
        tokio::task::yield_now().await;
        assert!(!read.is_finished());
        tokio::time::advance(Duration::from_millis(999)).await;
        tokio::task::yield_now().await;
        assert!(!read.is_finished());
        tokio::time::advance(Duration::from_millis(2)).await;
        tokio::task::yield_now().await;

        let (outcome, actual) = read.await.unwrap();
        assert!(matches!(outcome, LimitedRemoteReadOutcome::Complete));
        assert_eq!(actual, expected);
    }

    #[tokio::test]
    async fn high_bandwidth_limit_uses_a_multi_chunk_burst() {
        tokio::time::pause();
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: SftpTransferPolicy::MAX_LIMIT_BYTES_PER_SECOND,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let started_at = tokio::time::Instant::now();
        let (_control, mut receiver) = watch::channel(TransferControl::Running);
        for _ in 0..256 {
            let permit = match scheduler
                .acquire_bandwidth(BandwidthDirection::Upload, 64 * 1024, &mut receiver)
                .await
                .unwrap()
            {
                BandwidthWaitOutcome::Ready(permit) => permit,
                outcome => panic!("expected a high-rate permit, got {outcome:?}"),
            };
            assert_eq!(permit.bytes(), 64 * 1024);
            permit.commit(64 * 1024).unwrap();
        }
        assert_eq!(tokio::time::Instant::now(), started_at);
    }

    #[tokio::test]
    async fn dropped_admission_and_bandwidth_waiters_do_not_block_successors() {
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 1,
                per_host_concurrency: 1,
                upload_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();

        let (_active_control, mut active_receiver) = watch::channel(TransferControl::Running);
        let active = scheduler
            .acquire_admission(Uuid::new_v4(), "host-a:22", &mut active_receiver)
            .await
            .unwrap()
            .unwrap();
        let (_abandoned_control, mut abandoned_receiver) = watch::channel(TransferControl::Running);
        let mut abandoned = Box::pin(scheduler.acquire_admission(
            Uuid::new_v4(),
            "host-a:22",
            &mut abandoned_receiver,
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut abandoned)
                .await
                .is_err()
        );
        drop(abandoned);
        drop(active);

        let (_successor_control, mut successor_receiver) = watch::channel(TransferControl::Running);
        let successor = tokio::time::timeout(
            Duration::from_millis(100),
            scheduler.acquire_admission(Uuid::new_v4(), "host-a:22", &mut successor_receiver),
        )
        .await
        .expect("dropped admission waiter must be removed")
        .unwrap()
        .unwrap();
        drop(successor);

        let (_initial_control, mut initial_receiver) = watch::channel(TransferControl::Running);
        let initial = match scheduler
            .acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut initial_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected the initial upload permit, got {outcome:?}"),
        };
        initial.commit(1024).unwrap();
        let (_abandoned_control, mut abandoned_receiver) = watch::channel(TransferControl::Running);
        let mut abandoned = Box::pin(scheduler.acquire_bandwidth(
            BandwidthDirection::Upload,
            1024,
            &mut abandoned_receiver,
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut abandoned)
                .await
                .is_err()
        );
        drop(abandoned);
        scheduler
            .set_policy(SftpTransferPolicy {
                global_concurrency: 1,
                per_host_concurrency: 1,
                upload_limit_bytes_per_second: 0,
                ..SftpTransferPolicy::default()
            })
            .unwrap();

        let (_successor_control, mut successor_receiver) = watch::channel(TransferControl::Running);
        let successor = tokio::time::timeout(
            Duration::from_millis(100),
            scheduler.acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut successor_receiver),
        )
        .await
        .expect("dropped bandwidth ticket must be removed")
        .unwrap();
        let BandwidthWaitOutcome::Ready(successor) = successor else {
            panic!("expected the successor bandwidth permit");
        };
        successor.commit(1024).unwrap();
    }

    #[tokio::test]
    async fn nonzero_bandwidth_policy_changes_preserve_earned_tokens() {
        tokio::time::pause();
        let scheduler = TransferScheduler::default();
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 1024,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        let (_initial_control, mut initial_receiver) = watch::channel(TransferControl::Running);
        let initial = match scheduler
            .acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut initial_receiver)
            .await
            .unwrap()
        {
            BandwidthWaitOutcome::Ready(permit) => permit,
            outcome => panic!("expected the initial upload permit, got {outcome:?}"),
        };
        initial.commit(1024).unwrap();

        let wait_scheduler = scheduler.clone();
        let (_control, mut receiver) = watch::channel(TransferControl::Running);
        let waiting = tokio::spawn(async move {
            wait_scheduler
                .acquire_bandwidth(BandwidthDirection::Upload, 1024, &mut receiver)
                .await
                .unwrap()
        });
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_millis(400)).await;
        scheduler
            .set_policy(SftpTransferPolicy {
                upload_limit_bytes_per_second: 2048,
                ..SftpTransferPolicy::default()
            })
            .unwrap();
        tokio::time::advance(Duration::from_millis(299)).await;
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        tokio::time::advance(Duration::from_millis(2)).await;
        tokio::task::yield_now().await;
        assert!(waiting.is_finished());
        let BandwidthWaitOutcome::Ready(waiting) = waiting.await.unwrap() else {
            panic!("expected the adjusted bandwidth permit");
        };
        waiting.commit(1024).unwrap();
    }

    #[tokio::test]
    async fn manager_updates_paused_transfer_snapshot() {
        let manager = SftpManager::new();
        let transfer_id = Uuid::new_v4();
        let connection_id = Uuid::new_v4();
        let context = TerminalTransferContext {
            transfer_id,
            connection_id,
            session_id: None,
            batch_id: None,
            endpoint: "files.example.com:22".into(),
            submission_sequence: 0,
            direction: TransferDirection::Upload,
            local_path: PathBuf::from("C:/tmp/archive.tar"),
            remote_path: "/tmp/archive.tar".into(),
            total_bytes: 2_048,
            retry_of: None,
            retry_count: 0,
        };
        let (control, _control_receiver) = watch::channel(TransferControl::Running);
        let worker_finished = Arc::new(AtomicBool::new(false));
        manager.inner.transfers.lock().await.insert(
            transfer_id,
            ManagedTransfer {
                connection_id,
                control,
                worker_finished: Arc::clone(&worker_finished),
                finished_at: None,
                overwrite: false,
                retry_pending: false,
                snapshot: Arc::new(StdMutex::new(context.event(
                    TransferStatus::Running,
                    512,
                    Some(42),
                    None,
                ))),
            },
        );

        let paused = manager.pause_transfer(transfer_id).await.unwrap();
        assert_eq!(paused.status, TransferStatus::Paused);
        assert_eq!(paused.speed_bytes_per_second, Some(0));
        assert_eq!(paused.queue_position, None);
        assert_eq!(
            paused.waiting_reason,
            Some(TransferWaitingReason::UserPaused)
        );
        let resumed = manager.resume_transfer(transfer_id).await.unwrap();
        assert_eq!(resumed.status, TransferStatus::Queued);
        assert_eq!(resumed.speed_bytes_per_second, None);
        assert_eq!(resumed.queue_position, None);
        assert_eq!(resumed.waiting_reason, None);
        assert_eq!(
            manager.cancel_transfer(transfer_id).await.unwrap().status,
            TransferStatus::Cancelling
        );
        assert!(manager.remove_transfer(transfer_id).await.is_err());
        worker_finished.store(true, Ordering::Release);
        assert!(manager.remove_transfer(transfer_id).await.is_ok());
    }

    async fn register_finished_fixture(
        manager: &SftpManager,
        status: TransferStatus,
        direction: TransferDirection,
        overwrite: bool,
    ) -> TransferEvent {
        let mut event = test_transfer_event(Uuid::new_v4(), 1, status, direction, None);
        event.error = Some("original fixture failure".into());
        let (control, _) = watch::channel(TransferControl::Running);
        manager.inner.transfers.lock().await.insert(
            event.transfer_id,
            ManagedTransfer {
                connection_id: event.connection_id,
                control,
                snapshot: Arc::new(StdMutex::new(event.clone())),
                worker_finished: Arc::new(AtomicBool::new(true)),
                finished_at: Some(Instant::now()),
                overwrite,
                retry_pending: false,
            },
        );
        event
    }

    #[tokio::test]
    async fn retry_uses_original_connection_and_preserves_failure_and_overwrite_policy() {
        for direction in [TransferDirection::Upload, TransferDirection::Download] {
            for overwrite in [false, true] {
                let manager = SftpManager::new();
                let original = register_finished_fixture(
                    &manager,
                    TransferStatus::Failed,
                    direction.clone(),
                    overwrite,
                )
                .await;
                let error = manager
                    .retry_transfer(original.transfer_id)
                    .await
                    .expect_err("missing original connection");
                assert!(
                    matches!(error, SftpManagerError::ConnectionNotFound(id) if id == original.connection_id)
                );
                let records = manager.inner.transfers.lock().await;
                let retained = records.get(&original.transfer_id).unwrap();
                assert_eq!(*retained.snapshot.lock().unwrap(), original);
                assert_eq!(retained.overwrite, overwrite);
                assert!(
                    !retained.retry_pending,
                    "an unsuccessful submission must unlock retry"
                );
                assert_eq!(records.len(), 1, "must not replace the original failure");
            }
        }
    }

    #[tokio::test]
    async fn retry_rejects_completed_active_and_concurrent_submissions() {
        let manager = SftpManager::new();
        for status in [
            TransferStatus::Completed,
            TransferStatus::Running,
            TransferStatus::Queued,
            TransferStatus::Paused,
        ] {
            let record =
                register_finished_fixture(&manager, status, TransferDirection::Upload, false).await;
            assert!(matches!(
                manager.retry_transfer(record.transfer_id).await,
                Err(SftpManagerError::Operation(_))
            ));
        }
        let record = register_finished_fixture(
            &manager,
            TransferStatus::Failed,
            TransferDirection::Download,
            false,
        )
        .await;
        manager
            .inner
            .transfers
            .lock()
            .await
            .get_mut(&record.transfer_id)
            .unwrap()
            .retry_pending = true;
        assert!(matches!(
            manager.retry_transfer(record.transfer_id).await,
            Err(SftpManagerError::Operation(_))
        ));
        assert!(manager.remove_transfer(record.transfer_id).await.is_err());
    }

    #[tokio::test]
    async fn closing_panel_retains_retryable_connection_until_record_expiry() {
        let manager = SftpManager::new();
        let original = register_finished_fixture(
            &manager,
            TransferStatus::Failed,
            TransferDirection::Upload,
            false,
        )
        .await;
        manager
            .release_connection(original.connection_id)
            .await
            .unwrap();
        assert!(
            manager
                .inner
                .released_connections
                .lock()
                .await
                .contains(&original.connection_id)
        );
        manager
            .inner
            .transfers
            .lock()
            .await
            .get_mut(&original.transfer_id)
            .unwrap()
            .finished_at =
            Some(Instant::now() - FINISHED_TRANSFER_RETENTION - Duration::from_secs(1));
        manager.prune_finished_transfers().await;
        assert!(
            !manager
                .inner
                .transfers
                .lock()
                .await
                .contains_key(&original.transfer_id)
        );
        assert!(
            !manager
                .inner
                .released_connections
                .lock()
                .await
                .contains(&original.connection_id)
        );
        assert!(matches!(
            manager.retry_transfer(original.transfer_id).await,
            Err(SftpManagerError::TransferNotFound(_))
        ));
    }

    #[test]
    fn manager_rejects_overlapping_local_transfer_artifacts_and_path_aliases() {
        let manager = SftpManager::new();
        let directory = std::env::temp_dir().join("xsh-sftp-lease-tests");
        let path = directory.join("archive.tar");
        let destination = TransferDestination::local(&path);

        let local_lease = manager.reserve_destination(destination.clone()).unwrap();
        assert!(manager.reserve_destination(destination.clone()).is_err());
        assert!(
            manager
                .reserve_destination(TransferDestination::local(&download_temporary_path(&path)))
                .is_err()
        );
        assert!(
            manager
                .reserve_destination(TransferDestination::local(&download_metadata_path(&path)))
                .is_err()
        );
        assert!(
            manager
                .reserve_destination(TransferDestination::local(&PathBuf::from(format!(
                    "{}.tmp",
                    download_metadata_path(&path).to_string_lossy()
                ))))
                .is_err()
        );
        assert!(
            manager
                .reserve_destination(TransferDestination::local(
                    &directory.join("unused").join("..").join("archive.tar")
                ))
                .is_err()
        );

        drop(local_lease);
        let _replacement_lease = manager.reserve_destination(destination).unwrap();
    }

    #[test]
    fn manager_rejects_overlapping_remote_transfer_artifacts_and_path_aliases() {
        let manager = SftpManager::new();
        let source_identity = "files.example.com:22:SHA256:key";

        let remote = TransferDestination::remote(source_identity.into(), "/tmp/archive.tar".into());
        let _remote_lease = manager.reserve_destination(remote.clone()).unwrap();
        assert!(manager.reserve_destination(remote).is_err());
        assert!(
            manager
                .reserve_destination(TransferDestination::remote(
                    source_identity.into(),
                    "/tmp/archive.tar.xsh-part".into(),
                ))
                .is_err()
        );
        assert!(
            manager
                .reserve_destination(TransferDestination::remote(
                    source_identity.into(),
                    "/tmp/archive.tar.xsh-part.meta".into(),
                ))
                .is_err()
        );
        assert!(
            manager
                .reserve_destination(TransferDestination::remote(
                    source_identity.into(),
                    "/tmp/archive.tar.xsh-part.meta.tmp".into(),
                ))
                .is_err()
        );
        for artifact in [
            "/tmp/archive.tar.xsh-replace-backup",
            "/tmp/archive.tar.xsh-replace-journal",
            "/tmp/archive.tar.xsh-replace-journal.tmp",
            "/tmp/archive.tar.xsh-replace-installed",
            "/tmp/archive.tar.xsh-replace-installed.tmp",
        ] {
            assert!(
                manager
                    .reserve_destination(TransferDestination::remote(
                        source_identity.into(),
                        artifact.into(),
                    ))
                    .is_err()
            );
        }
        assert!(
            manager
                .reserve_destination(TransferDestination::remote(
                    source_identity.into(),
                    "/tmp/unused/../archive.tar".into(),
                ))
                .is_err()
        );
        let _other_remote_lease = manager
            .reserve_destination(TransferDestination::remote(
                "other.example.com:22:SHA256:key".into(),
                "/tmp/archive.tar".into(),
            ))
            .unwrap();
    }

    #[test]
    fn remote_mutations_and_transfer_artifacts_share_the_same_lease_space() {
        let manager = SftpManager::new();
        let source_identity = "files.example.com:22:SHA256:key";
        let destination = "/tmp/archive.tar".to_owned();
        let journal = "/tmp/archive.tar.xsh-replace-journal".to_owned();
        let parent = "/tmp".to_owned();
        let unrelated = "/var/tmp/other.tar".to_owned();
        let transfer = manager
            .reserve_destination(TransferDestination::remote(
                source_identity.into(),
                destination.clone(),
            ))
            .unwrap();

        assert!(
            manager
                .reserve_remote_mutation(source_identity, [&destination], false)
                .is_err()
        );
        assert!(
            manager
                .reserve_remote_mutation(source_identity, [&journal], false)
                .is_err()
        );
        assert!(
            manager
                .reserve_remote_mutation(source_identity, [&parent], true)
                .is_err()
        );
        let unrelated_mutation = manager
            .reserve_remote_mutation(source_identity, [&unrelated], true)
            .unwrap();

        drop(unrelated_mutation);
        drop(transfer);
        let mutation = manager
            .reserve_remote_mutation(source_identity, [&destination], false)
            .unwrap();
        assert!(
            manager
                .reserve_destination(TransferDestination::remote(
                    source_identity.into(),
                    destination,
                ))
                .is_err()
        );
        let _other_source = manager
            .reserve_destination(TransferDestination::remote(
                "other.example.com:22:SHA256:key".into(),
                "/tmp/archive.tar".into(),
            ))
            .unwrap();
        drop(mutation);
    }

    #[tokio::test]
    async fn completed_download_replaces_existing_file_without_deleting_first() {
        let directory = std::env::temp_dir().join(format!("xsh-sftp-finalize-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.join("archive.tar");
        let temporary = download_temporary_path(&destination);
        let metadata = download_metadata_path(&destination);
        tokio::fs::write(&destination, b"old contents")
            .await
            .unwrap();
        tokio::fs::write(&temporary, b"new contents").await.unwrap();
        tokio::fs::write(&metadata, b"metadata").await.unwrap();

        finalize_download(&temporary, &metadata, &destination, true)
            .await
            .unwrap();

        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"new contents"
        );
        assert!(!tokio::fs::try_exists(&temporary).await.unwrap());
        assert!(!tokio::fs::try_exists(&metadata).await.unwrap());
        let mut entries = tokio::fs::read_dir(&directory).await.unwrap();
        let mut names = Vec::new();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        assert_eq!(names, vec!["archive.tar"]);

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn completed_download_never_replaces_a_directory() {
        let directory = std::env::temp_dir().join(format!("xsh-sftp-finalize-{}", Uuid::new_v4()));
        let destination = directory.join("existing-directory");
        tokio::fs::create_dir_all(&destination).await.unwrap();
        let temporary = download_temporary_path(&destination);
        let metadata = download_metadata_path(&destination);
        tokio::fs::write(&temporary, b"new contents").await.unwrap();
        tokio::fs::write(&metadata, b"metadata").await.unwrap();

        assert!(
            finalize_download(&temporary, &metadata, &destination, true)
                .await
                .is_err()
        );
        assert!(tokio::fs::metadata(&destination).await.unwrap().is_dir());
        assert!(tokio::fs::try_exists(&temporary).await.unwrap());

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn no_overwrite_install_is_atomic_against_a_concurrent_destination() {
        let directory =
            std::env::temp_dir().join(format!("xsh-sftp-no-clobber-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.join("archive.tar");
        let temporary = download_temporary_path(&destination);
        tokio::fs::write(&temporary, b"downloaded contents")
            .await
            .unwrap();
        tokio::fs::write(&destination, b"concurrent contents")
            .await
            .unwrap();

        assert!(
            install_local_file_without_overwrite(&temporary, &destination)
                .await
                .is_err()
        );
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"concurrent contents"
        );
        assert_eq!(
            tokio::fs::read(&temporary).await.unwrap(),
            b"downloaded contents"
        );

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn upload_resume_metadata_round_trips_and_validates_checkpoint() {
        let source = std::env::temp_dir().join(format!("xsh-sftp-upload-test-{}", Uuid::new_v4()));
        std::fs::write(&source, b"partial upload contents").expect("create upload fixture");
        let file_metadata = std::fs::metadata(&source).expect("stat upload fixture");
        let expected = make_upload_resume_metadata(&source, "/tmp/archive.tar", &file_metadata);
        let encoded = serde_json::to_vec(&expected).expect("encode upload metadata");
        let decoded: UploadResumeMetadata =
            serde_json::from_slice(&encoded).expect("decode upload metadata");

        assert_eq!(decoded, expected);
        assert!(can_resume_upload(&decoded, &expected, 0));
        assert!(can_resume_upload(&decoded, &expected, expected.total_bytes));
        let mut equivalent_alias = decoded.clone();
        equivalent_alias.remote_path = "/tmp/staging/../archive.tar".into();
        assert!(can_resume_upload(
            &equivalent_alias,
            &expected,
            expected.total_bytes
        ));
        assert_eq!(expected.remote_path, "/tmp/archive.tar");
        assert!(!can_resume_upload(
            &decoded,
            &expected,
            expected.total_bytes + 1
        ));

        let _ = std::fs::remove_file(source);
    }

    #[test]
    fn changed_upload_source_or_destination_cannot_resume() {
        let source = std::env::temp_dir().join(format!("xsh-sftp-upload-test-{}", Uuid::new_v4()));
        std::fs::write(&source, b"upload contents").expect("create upload fixture");
        let file_metadata = std::fs::metadata(&source).expect("stat upload fixture");
        let expected = make_upload_resume_metadata(&source, "/tmp/archive.tar", &file_metadata);

        let mut changed_source = expected.clone();
        changed_source.local_path.push_str(".renamed");
        assert!(!can_resume_upload(&changed_source, &expected, 4));

        let mut changed_destination = expected.clone();
        changed_destination.remote_path = "/tmp/other.tar".into();
        assert!(!can_resume_upload(&changed_destination, &expected, 4));

        let mut changed_size = expected.clone();
        changed_size.total_bytes += 1;
        assert!(!can_resume_upload(&changed_size, &expected, 4));

        let _ = std::fs::remove_file(source);
    }

    #[test]
    fn upload_checkpoint_paths_are_stable_and_separate() {
        let temporary = upload_temporary_path("/var/tmp/archive.tar");
        let metadata = upload_metadata_path("/var/tmp/archive.tar");
        assert_eq!(temporary, "/var/tmp/archive.tar.xsh-part");
        assert_eq!(metadata, "/var/tmp/archive.tar.xsh-part.meta");
        assert_ne!(temporary, metadata);
    }

    #[test]
    fn directories_sort_before_files() {
        assert!(entry_rank(&RemoteFileType::Directory) < entry_rank(&RemoteFileType::File));
    }

    #[test]
    fn matching_partial_download_can_resume() {
        let metadata = resume_metadata("/logs/archive.tar", 2_048);
        assert!(can_resume_download(&metadata, &metadata, 1_024));
        assert!(can_resume_download(&metadata, &metadata, 2_048));
    }

    #[test]
    fn changed_remote_file_cannot_resume() {
        let expected = resume_metadata("/logs/archive.tar", 2_048);

        let mut changed_path = expected.clone();
        changed_path.remote_path = "/logs/other.tar".into();
        assert!(!can_resume_download(&changed_path, &expected, 1_024));

        let mut changed_size = expected.clone();
        changed_size.total_bytes = 4_096;
        assert!(!can_resume_download(&changed_size, &expected, 1_024));

        let mut changed_time = expected.clone();
        changed_time.modified_at_unix = Some(1_800_000_000);
        assert!(!can_resume_download(&changed_time, &expected, 1_024));

        let mut changed_source = expected.clone();
        changed_source.source_identity = "other.example.com:22:SHA256:other".into();
        assert!(!can_resume_download(&changed_source, &expected, 1_024));
    }

    #[tokio::test]
    async fn unrecognized_download_checkpoint_is_preserved() {
        let directory =
            std::env::temp_dir().join(format!("xsh-sftp-checkpoint-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.join("archive.tar");
        let temporary = download_temporary_path(&destination);
        let metadata = download_metadata_path(&destination);
        tokio::fs::write(&temporary, b"user partial file")
            .await
            .unwrap();
        tokio::fs::write(&metadata, b"not xsh metadata")
            .await
            .unwrap();

        assert!(
            resumable_partial_bytes(
                &temporary,
                &metadata,
                &resume_metadata("/logs/archive.tar", 2_048),
            )
            .await
            .is_err()
        );
        assert_eq!(
            tokio::fs::read(&temporary).await.unwrap(),
            b"user partial file"
        );
        assert_eq!(
            tokio::fs::read(&metadata).await.unwrap(),
            b"not xsh metadata"
        );

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn download_partial_without_metadata_is_preserved() {
        let directory =
            std::env::temp_dir().join(format!("xsh-sftp-checkpoint-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.join("archive.tar");
        let temporary = download_temporary_path(&destination);
        let metadata = download_metadata_path(&destination);
        tokio::fs::write(&temporary, b"user partial file")
            .await
            .unwrap();

        assert!(
            resumable_partial_bytes(
                &temporary,
                &metadata,
                &resume_metadata("/logs/archive.tar", 2_048),
            )
            .await
            .is_err()
        );
        assert_eq!(
            tokio::fs::read(&temporary).await.unwrap(),
            b"user partial file"
        );

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn download_metadata_temporary_collision_is_preserved() {
        let directory =
            std::env::temp_dir().join(format!("xsh-sftp-checkpoint-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let metadata = directory.join("archive.tar.xsh-part.meta");
        let temporary_metadata = PathBuf::from(format!("{}.tmp", metadata.to_string_lossy()));
        tokio::fs::write(&temporary_metadata, b"user temporary file")
            .await
            .unwrap();

        assert!(
            write_download_resume_metadata(
                &metadata,
                &resume_metadata("/logs/archive.tar", 2_048),
            )
            .await
            .is_err()
        );
        assert_eq!(
            tokio::fs::read(&temporary_metadata).await.unwrap(),
            b"user temporary file"
        );
        assert!(!tokio::fs::try_exists(&metadata).await.unwrap());

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn matching_download_metadata_temporary_file_is_recovered() {
        let directory =
            std::env::temp_dir().join(format!("xsh-sftp-checkpoint-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let metadata_path = directory.join("archive.tar.xsh-part.meta");
        let temporary_metadata = PathBuf::from(format!("{}.tmp", metadata_path.to_string_lossy()));
        let metadata = resume_metadata("/logs/archive.tar", 2_048);
        tokio::fs::write(&temporary_metadata, serde_json::to_vec(&metadata).unwrap())
            .await
            .unwrap();

        write_download_resume_metadata(&metadata_path, &metadata)
            .await
            .unwrap();

        assert!(!tokio::fs::try_exists(&temporary_metadata).await.unwrap());
        assert_eq!(
            serde_json::from_slice::<DownloadResumeMetadata>(
                &tokio::fs::read(&metadata_path).await.unwrap()
            )
            .unwrap(),
            metadata
        );

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn download_resume_samples_cover_the_start_and_tail() {
        assert_eq!(resume_sample_offsets(0), Vec::<u64>::new());
        assert_eq!(resume_sample_offsets(512), vec![0]);
        assert_eq!(
            resume_sample_offsets(RESUME_VERIFICATION_BLOCK_BYTES + 512),
            vec![0, 512]
        );
    }

    #[test]
    fn oversized_partial_download_cannot_resume() {
        let metadata = resume_metadata("/logs/archive.tar", 2_048);
        assert!(!can_resume_download(&metadata, &metadata, 2_049));
    }

    #[tokio::test]
    async fn missing_connection_is_reported() {
        let manager = SftpManager::new();
        let result = manager.list_directory(Uuid::new_v4(), "/".into()).await;
        assert!(matches!(
            result,
            Err(SftpManagerError::ConnectionNotFound(_))
        ));
    }
}
