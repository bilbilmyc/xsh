use super::*;
use serde::{Deserialize, Serialize};
use std::path::Path;
use xsh_storage::StorageError;

pub(super) fn validate_structure(bundle: &SessionBundle) -> CommandResult<()> {
    let parents: HashMap<_, _> = bundle.groups.iter().map(|g| (g.id, g.parent_id)).collect();
    let mut valid = HashSet::new();
    if parents.len() != bundle.groups.len() {
        return Err("会话包含重复目录 ID".into());
    }
    for group in parents.keys() {
        let mut cursor = Some(*group);
        let mut path = HashSet::new();
        while let Some(id) = cursor {
            if valid.contains(&id) {
                break;
            }
            if !path.insert(id) {
                return Err("会话包中存在循环目录".into());
            }
            cursor = *parents.get(&id).ok_or("会话包中目录引用不存在")?;
        }
        valid.extend(path);
    }
    let mut ids = HashSet::new();
    for session in &bundle.sessions {
        if !ids.insert(session.id) {
            return Err("会话包中存在重复会话 ID".into());
        }
        if session
            .group_id
            .is_some_and(|id| !parents.contains_key(&id))
        {
            return Err("会话所属目录不存在".into());
        }
    }
    Ok(())
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MigrationExtras {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspaces: Option<Vec<PortableWorkspace>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display: Option<DisplayPreferences>,
}

// Only display fields travel with the pack. Never serialize the whole webview
// storage, terminal buffers, startup state, or AI configuration.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DisplayPreferences {
    theme: String,
    accent: String,
    ui_font_family: String,
    ui_font_size: f64,
    terminal_theme: String,
    terminal_font_family: String,
    terminal_font_size: f64,
    terminal_line_height: f64,
    terminal_font_weight: f64,
    terminal_font_weight_bold: f64,
    use_session_terminal_font: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortableWorkspace {
    id: String,
    name: String,
    created_at: String,
    updated_at: String,
    snapshot: PortableLayout,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortableLayout {
    version: u32,
    tabs: Vec<PortableTab>,
    active_tab_id: Option<String>,
    secondary_tab_id: Option<String>,
    pane_layout: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortableTab {
    id: String,
    session_id: Uuid,
    locked: bool,
    color: Option<String>,
}

impl MigrationExtras {
    pub(super) fn validate(&self) -> CommandResult<()> {
        if self.workspaces.as_ref().is_some_and(|spaces| {
            spaces.len() > 24
                || spaces.iter().any(|space| {
                    space.name.trim().is_empty()
                        || space.snapshot.version != 1
                        || space.snapshot.tabs.len() > 64
                })
        }) || serde_json::to_vec(self).map_err(display_error)?.len() > 1024 * 1024
        {
            return Err("会话包中的工作区或显示配置无效".into());
        }
        Ok(())
    }

    fn remap_workspaces(&mut self, session_ids: &HashMap<Uuid, Uuid>) {
        for workspace in self.workspaces.iter_mut().flatten() {
            // Stable across localStorage write retries; never replace a local workspace.
            workspace.id = Uuid::new_v4().to_string();
            let layout = &mut workspace.snapshot;
            layout.tabs.retain_mut(|tab| {
                if let Some(new_id) = session_ids.get(&tab.session_id) {
                    tab.session_id = *new_id;
                    true
                } else {
                    false
                }
            });
            let exists = |id: &str| layout.tabs.iter().any(|tab| tab.id == id);
            if !layout.active_tab_id.as_deref().is_some_and(exists) {
                layout.active_tab_id = layout.tabs.first().map(|tab| tab.id.clone());
            }
            if !layout.secondary_tab_id.as_deref().is_some_and(exists)
                || layout.active_tab_id == layout.secondary_tab_id
            {
                layout.secondary_tab_id = None;
                layout.pane_layout = "single".into();
            }
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MigrationPlan {
    request_id: Uuid,
    digest: String,
    #[serde(default)]
    files: HashMap<String, PathBuf>,
    #[serde(default)]
    identities: HashMap<String, String>,
    #[serde(default)]
    restore_workspaces: bool,
    #[serde(default)]
    restore_display: bool,
}

impl MigrationPlan {
    #[cfg(test)]
    pub(super) fn new(digest: String) -> Self {
        Self {
            digest,
            request_id: Uuid::new_v4(),
            ..Self::default()
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MigrationPreview {
    pub(super) digest: String,
    groups: usize,
    sessions: usize,
    credentials: usize,
    workspaces: usize,
    has_display: bool,
    checks: Vec<IdentityCheck>,
    agent_keys: Vec<SshAgentKey>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentityCheck {
    session: String,
    host: String,
    jump: bool,
    kind: &'static str,
    source: String,
    status: &'static str,
}

fn readable_file(path: &Path) -> bool {
    let path = expand_user_path(path);
    if !path.is_absolute() {
        return false;
    }
    // An imported Windows UNC path must not trigger outbound network authentication.
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
    {
        return false;
    }
    path.is_file() && std::fs::File::open(path).is_ok()
}

async fn agent_keys() -> Option<Vec<SshAgentKey>> {
    tokio::time::timeout(Duration::from_secs(3), list_agent_keys())
        .await
        .ok()?
        .ok()
}

fn agent_status(fingerprint: &str, keys: Option<&[SshAgentKey]>) -> &'static str {
    match keys {
        None | Some([]) => "agentUnavailable",
        Some(keys)
            if fingerprint.is_empty()
                || keys.iter().any(|key| {
                    key.fingerprint == fingerprint || key.selection_id == fingerprint
                }) =>
        {
            "available"
        }
        Some(_) => "missingIdentity",
    }
}

fn inspect_auth(
    session: &SavedSession,
    jump: bool,
    auth: &AuthenticationMethod,
    keys: Option<&[SshAgentKey]>,
) -> IdentityCheck {
    let (kind, source, status) = match auth {
        AuthenticationMethod::PrivateKey {
            private_key_path, ..
        } => (
            "file",
            private_key_path.to_string_lossy().into_owned(),
            if readable_file(private_key_path) {
                "readable"
            } else {
                "missingFile"
            },
        ),
        AuthenticationMethod::Agent {
            identity_fingerprint,
        } => {
            let fingerprint = identity_fingerprint.as_deref().unwrap_or("");
            let status = agent_status(fingerprint, keys);
            ("agent", fingerprint.to_owned(), status)
        }
        AuthenticationMethod::Password { credential_ref }
        | AuthenticationMethod::KeyboardInteractive { credential_ref } => (
            "login",
            String::new(),
            if credential_ref.is_some() {
                "saved"
            } else {
                "interactive"
            },
        ),
    };
    IdentityCheck {
        session: session.name.clone(),
        host: if jump {
            session.proxy_jump.clone().unwrap_or_default()
        } else {
            session.host.clone()
        },
        jump,
        kind,
        source,
        status,
    }
}

fn check_authentication(
    checks: &mut Vec<IdentityCheck>,
    session: &SavedSession,
    jump: bool,
    auth: &AuthenticationMethod,
    keys: Option<&[SshAgentKey]>,
) {
    let check = inspect_auth(session, jump, auth, keys);
    if let AuthenticationMethod::PrivateKey {
        certificate_path: Some(path),
        ..
    } = auth
    {
        checks.push(IdentityCheck {
            session: check.session.clone(),
            host: check.host.clone(),
            jump,
            kind: "certificate",
            source: path.to_string_lossy().into_owned(),
            status: if readable_file(path) {
                "readable"
            } else {
                "missingFile"
            },
        });
    }
    checks.push(check);
}

pub(super) async fn inspect(path: PathBuf, password: String) -> CommandResult<MigrationPreview> {
    let (bundle, credentials, extras, digest) = read_session_pack(path, password).await?;
    let count = credentials.len();
    drop(credentials);
    let has_wsl = bundle
        .sessions
        .iter()
        .any(|s| s.kind == xsh_domain::SessionKind::Wsl);
    let distributions = if has_wsl {
        xsh_wsl::list_distributions().await.ok()
    } else {
        None
    };
    let needs_agent = bundle.sessions.iter().any(|s| {
        s.kind != xsh_domain::SessionKind::Wsl
            && (matches!(s.authentication, AuthenticationMethod::Agent { .. })
                || matches!(
                    s.proxy_jump_authentication,
                    Some(AuthenticationMethod::Agent { .. })
                ))
    });
    let keys = if needs_agent {
        agent_keys().await
    } else {
        None
    };
    run_storage_operation(move || {
        let mut checks = Vec::new();
        for session in &bundle.sessions {
            if session.kind == xsh_domain::SessionKind::Wsl {
                let profile = wsl_profile(session)?;
                let status = match &distributions {
                    Some(names) if names.contains(&profile.distribution) => "wslInstalled",
                    Some(_) => "wslMissing",
                    None => "wslUnavailable",
                };
                checks.push(IdentityCheck {
                    session: session.name.clone(),
                    host: profile.distribution.clone(),
                    jump: false,
                    kind: "wsl",
                    source: String::new(),
                    status,
                });
                continue;
            }
            if session.kind == xsh_domain::SessionKind::RemoteDesktop
                && let Some(profile) = &session.remote_desktop
                && profile.transport == xsh_domain::RemoteDesktopTransport::Direct
            {
                checks.push(IdentityCheck {
                    session: session.name.clone(),
                    host: profile.target_host.clone(),
                    jump: false,
                    kind: "login",
                    source: String::new(),
                    status: if profile.credential_ref.is_some() {
                        "saved"
                    } else {
                        "interactive"
                    },
                });
                continue;
            }
            check_authentication(
                &mut checks,
                session,
                false,
                &session.authentication,
                keys.as_deref(),
            );
            if let Some(auth) = &session.proxy_jump_authentication {
                check_authentication(&mut checks, session, true, auth, keys.as_deref());
            } else if let Some(hop) = &session.proxy_jump {
                checks.push(IdentityCheck {
                    session: session.name.clone(),
                    host: hop.clone(),
                    jump: true,
                    kind: "login",
                    source: String::new(),
                    status: "routeConfig",
                });
            }
        }
        Ok(MigrationPreview {
            digest,
            groups: bundle.groups.len(),
            sessions: bundle.sessions.len(),
            credentials: count,
            workspaces: extras.workspaces.as_ref().map_or(0, Vec::len),
            has_display: extras.display.is_some(),
            checks,
            agent_keys: keys.unwrap_or_default(),
        })
    })
    .await
}

#[tauri::command]
pub(super) async fn inspect_session_pack(
    source_path: PathBuf,
    password: String,
) -> CommandResult<MigrationPreview> {
    inspect(source_path, password).await
}

fn apply_mapping(auth: &mut AuthenticationMethod, plan: &MigrationPlan) {
    match auth {
        AuthenticationMethod::PrivateKey {
            private_key_path,
            certificate_path,
            ..
        } => {
            if let Some(path) = plan.files.get(private_key_path.to_string_lossy().as_ref()) {
                *private_key_path = path.clone();
            }
            if let Some(cert) = certificate_path
                && let Some(path) = plan.files.get(cert.to_string_lossy().as_ref())
            {
                *cert = path.clone();
            }
        }
        AuthenticationMethod::Agent {
            identity_fingerprint,
        } => {
            if let Some(fp) = plan
                .identities
                .get(identity_fingerprint.as_deref().unwrap_or(""))
            {
                *identity_fingerprint = Some(fp.clone());
            }
        }
        _ => {}
    }
}

pub(super) async fn commit(
    state: &AppState,
    source: PathBuf,
    password: String,
    plan: MigrationPlan,
) -> CommandResult<ImportSummary> {
    let (mut bundle, records, mut extras, digest) = read_session_pack(source, password).await?;
    if digest != plan.digest {
        return Err("会话包已更换，请重新预检".into());
    }
    let repo = Arc::clone(&state.repository);
    let request_id = plan.request_id;
    let checked_digest = digest.clone();
    if let Some(summary) = run_storage_operation(move || {
        repo.session_import_receipt(request_id, &checked_digest)
            .map_err(display_error)
    })
    .await?
    {
        return serde_json::from_str(&summary).map_err(display_error);
    }
    if !plan.identities.is_empty() {
        let keys = agent_keys().await.unwrap_or_default();
        if !plan.identities.values().all(|fp| {
            keys.iter()
                .any(|key| &key.selection_id == fp || &key.fingerprint == fp)
        }) {
            return Err("所选 Agent 身份已不可用，请解锁代理或刷新预检".into());
        }
    }
    if !plan.restore_workspaces {
        extras.workspaces = None;
    }
    if !plan.restore_display {
        extras.display = None;
    }
    let _lifecycle = state.credential_lifecycle.lock().await;
    let repo = Arc::clone(&state.repository);
    let vault = Arc::clone(&state.credentials);
    run_credential_mutation(move || {
        if !plan.files.values().all(|p| readable_file(p)) {
            return Err("所选文件无法读取，请重新选择".into());
        }
        for session in &mut bundle.sessions {
            if session.kind == xsh_domain::SessionKind::Wsl {
                wsl_profile(session)?;
                continue;
            }
            apply_mapping(&mut session.authentication, &plan);
            if let Some(auth) = &mut session.proxy_jump_authentication {
                apply_mapping(auth, &plan);
            }
        }
        let groups_created = bundle.groups.len();
        let sessions_created = bundle.sessions.len();
        let summary = repo
            .import_bundle(bundle, request_id, &digest, |tx, ids| {
                let summary = vault
                    .import_selected_in_transaction(tx, &records)
                    .map_err(|e| StorageError::InvalidImport(e.to_string()))?;
                if extras.workspaces.is_some() || extras.display.is_some() {
                    extras.remap_workspaces(ids);
                    tx.execute(
                        "INSERT INTO pending_session_restores(id,payload) VALUES (?1,?2)",
                        [Uuid::new_v4().to_string(), serde_json::to_string(&extras)?],
                    )?;
                }
                Ok(serde_json::to_string(&ImportSummary {
                    groups_created,
                    sessions_created,
                    credentials_imported: summary.imported,
                    credentials_overwritten: summary.overwritten,
                })?)
            })
            .map_err(display_error)?;
        serde_json::from_str(&summary).map_err(display_error)
    })
    .await
}

#[tauri::command]
pub(super) async fn pending_session_restores(
    state: State<'_, AppState>,
) -> CommandResult<Vec<(String, MigrationExtras)>> {
    let repo = Arc::clone(&state.repository);
    run_storage_operation(move || {
        repo.pending_session_restores()
            .map_err(display_error)?
            .into_iter()
            .map(|(id, json)| Ok((id, serde_json::from_str(&json).map_err(display_error)?)))
            .collect()
    })
    .await
}

#[tauri::command]
pub(super) async fn finish_session_restore(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<()> {
    let repo = Arc::clone(&state.repository);
    run_storage_operation(move || repo.finish_session_restore(&id).map_err(display_error)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_sessions_agent_status_and_explicit_rebinding() {
        let key = SshAgentKey {
            fingerprint: "SHA256:new".into(),
            algorithm: "ssh-ed25519".into(),
            comment: String::new(),
            certificate: false,
            principals: vec![],
            valid_before: None,
            selection_id: "SHA256:new".into(),
        };
        let keys = Some(std::slice::from_ref(&key));
        assert_eq!(agent_status("SHA256:old", None), "agentUnavailable");
        assert_eq!(agent_status("SHA256:old", Some(&[])), "agentUnavailable");
        assert_eq!(agent_status("SHA256:old", keys), "missingIdentity");
        assert_eq!(agent_status("", keys), "available");
        let mut auth = AuthenticationMethod::Agent {
            identity_fingerprint: Some("SHA256:old".into()),
        };
        let mut plan = MigrationPlan::default();
        plan.identities
            .insert("SHA256:old".into(), key.fingerprint.clone());
        apply_mapping(&mut auth, &plan);
        let AuthenticationMethod::Agent {
            identity_fingerprint: Some(fp),
        } = auth
        else {
            panic!("lost selected fingerprint")
        };
        assert_eq!(agent_status(&fp, keys), "available");
    }
}
