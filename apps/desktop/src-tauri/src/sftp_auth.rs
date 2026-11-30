use crate::{AppState, CommandResult};
use anyhow::{Result, anyhow};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{State, ipc::Channel};
use tokio::sync::oneshot;
use uuid::Uuid;
use xsh_domain::AuthChallenge;
use xsh_ssh::authentication::AuthPrompter;

#[derive(Default)]
pub(super) struct PendingChallenges(Mutex<HashMap<Uuid, oneshot::Sender<Option<Vec<String>>>>>);

struct Registration<'a>(&'a PendingChallenges, Uuid);
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut items) = self.0.0.lock() {
            items.remove(&self.1);
        }
    }
}

pub(super) struct Prompter<'a> {
    pub pending: &'a PendingChallenges,
    pub channel: Channel<AuthChallenge>,
}

impl AuthPrompter for Prompter<'_> {
    async fn respond(&mut self, challenge: AuthChallenge) -> Result<Vec<String>> {
        let (sender, receiver) = oneshot::channel();
        let id = challenge.challenge_id;
        self.pending
            .0
            .lock()
            .map_err(|_| anyhow!("认证状态不可用"))?
            .insert(id, sender);
        let _registration = Registration(self.pending, id);
        self.channel.send(challenge)?;
        tokio::time::timeout(Duration::from_secs(300), receiver)
            .await
            .map_err(|_| anyhow!("SFTP 认证已超时"))?
            .ok()
            .flatten()
            .ok_or_else(|| anyhow!("SFTP 认证已取消"))
    }
}

#[tauri::command]
pub(super) fn sftp_respond_auth(
    state: State<'_, AppState>,
    challenge_id: Uuid,
    responses: Option<Vec<String>>,
) -> CommandResult<()> {
    state
        .sftp_auth
        .0
        .lock()
        .map_err(|_| "认证状态不可用".to_owned())?
        .remove(&challenge_id)
        .ok_or_else(|| "认证请求已结束".to_owned())?
        .send(responses)
        .map_err(|_| "认证请求已结束".to_owned())
}
