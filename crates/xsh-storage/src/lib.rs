use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;
use xsh_domain::{
    AuthenticationMethod, ForwardProfile, GroupId, KnownHost, RemoteDesktopProfile, SavedSession,
    SessionBundle, SessionDraft, SessionGroup, SessionGroupDraft, SessionId, SessionKind,
    TerminalProfile,
};

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_initial.sql");

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("invalid UUID in database: {0}")]
    InvalidUuid(#[from] uuid::Error),
    #[error("invalid timestamp in database: {0}")]
    InvalidTimestamp(#[from] chrono::ParseError),
    #[error("storage lock was poisoned")]
    Poisoned,
    #[error("session not found: {0}")]
    SessionNotFound(SessionId),
    #[error("session group not found: {0}")]
    GroupNotFound(GroupId),
    #[error("不能将目录移入自身或其子目录")]
    GroupCycle,
    #[error("确认期间 {host}:{port} 的已信任主机密钥已变化，请重新核对指纹")]
    ConflictingHostKey { host: String, port: u16 },
    #[error("{0}")]
    InvalidImport(String),
    #[error("{0}")]
    InvalidSession(String),
}

pub type Result<T> = std::result::Result<T, StorageError>;

pub struct SessionRepository {
    connection: Mutex<Connection>,
}

impl SessionRepository {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let connection = Connection::open(path)?;
        Self::from_connection(connection)
    }

    pub fn in_memory() -> Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(connection: Connection) -> Result<Self> {
        connection.execute_batch(INITIAL_MIGRATION)?;
        ensure_session_columns(&connection)?;
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    fn connection(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection.lock().map_err(|_| StorageError::Poisoned)
    }

    pub fn list_groups(&self) -> Result<Vec<SessionGroup>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, parent_id, name, color, sort_order, created_at, updated_at
             FROM session_groups ORDER BY sort_order ASC, name COLLATE NOCASE ASC",
        )?;
        statement
            .query_map([], map_group)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(StorageError::from)
    }

    pub fn create_group(&self, draft: SessionGroupDraft) -> Result<SessionGroup> {
        let now = Utc::now();
        let group = SessionGroup {
            id: Uuid::new_v4(),
            parent_id: draft.parent_id,
            name: draft.name.trim().to_owned(),
            color: draft.color,
            sort_order: draft.sort_order,
            created_at: now,
            updated_at: now,
        };
        let connection = self.connection()?;
        connection.execute(
            "INSERT INTO session_groups
             (id, parent_id, name, color, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                group.id.to_string(),
                group.parent_id.map(|id| id.to_string()),
                group.name,
                group.color,
                group.sort_order,
                group.created_at.to_rfc3339(),
                group.updated_at.to_rfc3339(),
            ],
        )?;
        Ok(group)
    }

    pub fn update_group(&self, id: GroupId, draft: SessionGroupDraft) -> Result<SessionGroup> {
        let updated_at = Utc::now();
        let connection = self.connection()?;
        // Check the new parent's ancestry in the write itself. UNION also
        // terminates if a pre-existing cycle is encountered.
        let changed = connection.execute(
            "WITH RECURSIVE ancestors(id) AS (
                 SELECT ?2
                 UNION
                 SELECT g.parent_id FROM session_groups g JOIN ancestors a ON g.id = a.id
             )
             UPDATE session_groups SET parent_id = ?2, name = ?3, color = ?4,
             sort_order = ?5, updated_at = ?6
             WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ?1)",
            params![
                id.to_string(),
                draft.parent_id.map(|value| value.to_string()),
                draft.name.trim(),
                draft.color,
                draft.sort_order,
                updated_at.to_rfc3339(),
            ],
        )?;
        drop(connection);
        let group = self.get_group(id)?.ok_or(StorageError::GroupNotFound(id))?;
        if changed == 0 {
            return Err(StorageError::GroupCycle);
        }
        Ok(group)
    }

    pub fn delete_group(&self, id: GroupId) -> Result<Vec<SavedSession>> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let group_id = id.to_string();
        let mut sessions = {
            let mut statement = transaction.prepare(
                "WITH RECURSIVE descendants(id) AS (
                   SELECT ?1
                   UNION ALL
                   SELECT session_groups.id
                   FROM session_groups
                   JOIN descendants ON session_groups.parent_id = descendants.id
                 )
                 SELECT id, group_id, name, host, port, username, proxy_jump, proxy_jump_username,
                 proxy_jump_authentication_json, authentication_json, terminal_json, initial_directory, startup_command,
                 keepalive_seconds, auto_reconnect,
                 environment, color, notes, favorite, created_at, updated_at, forward_profiles_json, remote_desktop_json, kind, wsl_json, ftp_json
                 FROM sessions
                 WHERE group_id IN (SELECT id FROM descendants)
                 ORDER BY favorite DESC, name COLLATE NOCASE ASC",
            )?;
            statement
                .query_map(params![group_id], map_session_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };

        for session in &mut sessions {
            *session = self.attach_tags_with_connection(&transaction, session.clone())?;
        }

        transaction.execute(
            "WITH RECURSIVE descendants(id) AS (
               SELECT ?1
               UNION ALL
               SELECT session_groups.id
               FROM session_groups
               JOIN descendants ON session_groups.parent_id = descendants.id
             )
             DELETE FROM sessions WHERE group_id IN (SELECT id FROM descendants)",
            params![group_id],
        )?;
        let changed = transaction.execute(
            "DELETE FROM session_groups WHERE id = ?1",
            params![group_id],
        )?;
        if changed == 0 {
            return Err(StorageError::GroupNotFound(id));
        }
        transaction.commit()?;
        Ok(sessions)
    }

    pub fn get_group(&self, id: GroupId) -> Result<Option<SessionGroup>> {
        let connection = self.connection()?;
        connection
            .query_row(
                "SELECT id, parent_id, name, color, sort_order, created_at, updated_at
                 FROM session_groups WHERE id = ?1",
                params![id.to_string()],
                map_group,
            )
            .optional()
            .map_err(StorageError::from)
    }

    pub fn list_sessions(&self) -> Result<Vec<SavedSession>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, group_id, name, host, port, username, proxy_jump, proxy_jump_username,
             proxy_jump_authentication_json, authentication_json, terminal_json, initial_directory, startup_command,
             keepalive_seconds, auto_reconnect,
            environment, color, notes, favorite, created_at, updated_at, forward_profiles_json, remote_desktop_json, kind, wsl_json, ftp_json
            FROM sessions ORDER BY favorite DESC, name COLLATE NOCASE ASC",
        )?;
        let raw = statement
            .query_map([], map_session_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut tags_by_session = load_tags_for_sessions(&connection)?;
        Ok(raw
            .into_iter()
            .map(|mut session| {
                session.tags = tags_by_session
                    .remove(&session.id.to_string())
                    .unwrap_or_default();
                session
            })
            .collect())
    }

    pub fn get_session(&self, id: SessionId) -> Result<Option<SavedSession>> {
        let connection = self.connection()?;
        let raw = connection
            .query_row(
                "SELECT id, group_id, name, host, port, username, proxy_jump, proxy_jump_username,
                 proxy_jump_authentication_json, authentication_json, terminal_json, initial_directory, startup_command,
                 keepalive_seconds, auto_reconnect,
                 environment, color, notes, favorite, created_at, updated_at, forward_profiles_json, remote_desktop_json, kind, wsl_json, ftp_json
                 FROM sessions WHERE id = ?1",
                params![id.to_string()],
                map_session_row,
            )
            .optional()?;
        raw.map(|row| self.attach_tags_with_connection(&connection, row))
            .transpose()
    }

    pub fn create_session(&self, draft: SessionDraft) -> Result<SavedSession> {
        let now = Utc::now();
        let mut session = SavedSession {
            id: Uuid::new_v4(),
            group_id: draft.group_id,
            name: draft.name.trim().to_owned(),
            host: draft.host.trim().to_owned(),
            port: draft.port,
            username: draft.username.trim().to_owned(),
            proxy_jump: draft.proxy_jump,
            proxy_jump_username: draft.proxy_jump_username,
            proxy_jump_authentication: draft.proxy_jump_authentication,
            authentication: draft.authentication,
            terminal: draft.terminal,
            forward_profiles: draft.forward_profiles,
            remote_desktop: draft.remote_desktop,
            wsl: draft.wsl,
            ftp: draft.ftp,
            kind: draft.kind,
            initial_directory: draft.initial_directory,
            startup_command: draft.startup_command,
            keepalive_seconds: draft.keepalive_seconds,
            auto_reconnect: draft.auto_reconnect,
            environment: draft.environment,
            color: draft.color,
            notes: draft.notes,
            tags: normalize_tags(draft.tags),
            favorite: draft.favorite,
            created_at: now,
            updated_at: now,
        };
        normalize_wsl_session(&mut session)?;
        normalize_file_session(&mut session)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        insert_session(&transaction, &session)?;
        replace_tags(&transaction, session.id, &session.tags)?;
        transaction.commit()?;
        Ok(session)
    }

    pub fn update_session(&self, id: SessionId, draft: SessionDraft) -> Result<SavedSession> {
        let existing = self
            .get_session(id)?
            .ok_or(StorageError::SessionNotFound(id))?;
        let mut session = SavedSession {
            id,
            group_id: draft.group_id,
            name: draft.name.trim().to_owned(),
            host: draft.host.trim().to_owned(),
            port: draft.port,
            username: draft.username.trim().to_owned(),
            proxy_jump: draft.proxy_jump,
            proxy_jump_username: draft.proxy_jump_username,
            proxy_jump_authentication: draft.proxy_jump_authentication,
            authentication: draft.authentication,
            terminal: draft.terminal,
            forward_profiles: draft.forward_profiles,
            remote_desktop: draft.remote_desktop,
            wsl: draft.wsl,
            ftp: draft.ftp,
            kind: draft.kind,
            initial_directory: draft.initial_directory,
            startup_command: draft.startup_command,
            keepalive_seconds: draft.keepalive_seconds,
            auto_reconnect: draft.auto_reconnect,
            environment: draft.environment,
            color: draft.color,
            notes: draft.notes,
            tags: normalize_tags(draft.tags),
            favorite: draft.favorite,
            created_at: existing.created_at,
            updated_at: Utc::now(),
        };
        normalize_wsl_session(&mut session)?;
        normalize_file_session(&mut session)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let changed = transaction.execute(
            "UPDATE sessions SET group_id = ?2, name = ?3, host = ?4, port = ?5,
             username = ?6, proxy_jump = ?7, proxy_jump_username = ?8,
             proxy_jump_authentication_json = ?9, authentication_json = ?10, terminal_json = ?11,
             initial_directory = ?12, startup_command = ?13, keepalive_seconds = ?14, auto_reconnect = ?15,
             environment = ?16, color = ?17, notes = ?18, favorite = ?19,
             updated_at = ?20, forward_profiles_json = ?21, remote_desktop_json = ?22, kind = ?23, wsl_json = ?24, ftp_json = ?25 WHERE id = ?1",
            session_params(&session)?,
        )?;
        if changed == 0 {
            return Err(StorageError::SessionNotFound(id));
        }
        replace_tags(&transaction, id, &session.tags)?;
        transaction.commit()?;
        Ok(session)
    }

    pub fn delete_session(&self, id: SessionId) -> Result<()> {
        let connection = self.connection()?;
        let changed = connection.execute(
            "DELETE FROM sessions WHERE id = ?1",
            params![id.to_string()],
        )?;
        if changed == 0 {
            return Err(StorageError::SessionNotFound(id));
        }
        Ok(())
    }

    pub fn find_known_host(&self, host: &str, port: u16) -> Result<Option<KnownHost>> {
        let connection = self.connection()?;
        connection
            .query_row(
                "SELECT host, port, key_type, fingerprint, public_key, first_seen, last_seen
                 FROM known_hosts WHERE host = ?1 AND port = ?2",
                params![host, port],
                |row| {
                    Ok(KnownHost {
                        host: row.get(0)?,
                        port: row.get(1)?,
                        key_type: row.get(2)?,
                        fingerprint: row.get(3)?,
                        public_key: row.get(4)?,
                        first_seen: parse_datetime(row.get::<_, String>(5)?)?,
                        last_seen: parse_datetime(row.get::<_, String>(6)?)?,
                    })
                },
            )
            .optional()
            .map_err(StorageError::from)
    }

    pub fn delete_known_host(&self, host: &str, port: u16) -> Result<()> {
        let connection = self.connection()?;
        connection.execute(
            "DELETE FROM known_hosts WHERE host = ?1 AND port = ?2",
            params![host, port],
        )?;
        Ok(())
    }

    /// Record a TOFU decision without ever replacing a different key saved by
    /// another prompt while the user was reviewing this fingerprint.
    pub fn trust_first_host_key(&self, host: KnownHost) -> Result<()> {
        self.write_known_host(host, false)
    }

    pub fn save_known_host(&self, host: KnownHost) -> Result<()> {
        self.write_known_host(host, true)
    }

    fn write_known_host(&self, host: KnownHost, allow_replacement: bool) -> Result<()> {
        let connection = self.connection()?;
        let written = connection.execute(
            "INSERT INTO known_hosts
             (host, port, key_type, fingerprint, public_key, first_seen, last_seen)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(host, port) DO UPDATE SET
               key_type = excluded.key_type,
               fingerprint = excluded.fingerprint,
               public_key = excluded.public_key,
               last_seen = excluded.last_seen
             WHERE ?8 OR (known_hosts.key_type=excluded.key_type
                          AND known_hosts.fingerprint=excluded.fingerprint
                          AND known_hosts.public_key=excluded.public_key)",
            params![
                host.host,
                host.port,
                host.key_type,
                host.fingerprint,
                host.public_key,
                host.first_seen.to_rfc3339(),
                host.last_seen.to_rfc3339(),
                allow_replacement,
            ],
        )?;
        if written == 0 {
            return Err(StorageError::ConflictingHostKey {
                host: host.host,
                port: host.port,
            });
        }
        Ok(())
    }

    pub fn export_bundle(&self, include_known_hosts: bool) -> Result<SessionBundle> {
        let mut bundle = SessionBundle::new(self.list_groups()?, self.list_sessions()?);
        if include_known_hosts {
            bundle.known_hosts = self.list_known_hosts()?;
        }
        Ok(bundle)
    }

    /// Copy groups, sessions and related vault data together. Imported
    /// workspaces refer to the source session IDs, hence the explicit map.
    pub fn import_bundle(
        &self,
        bundle: SessionBundle,
        request_id: Uuid,
        digest: &str,
        related: impl FnOnce(
            &rusqlite::Transaction<'_>,
            &HashMap<SessionId, SessionId>,
        ) -> Result<String>,
    ) -> Result<String> {
        let mut connection = self.connection()?;
        let transaction =
            connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(summary) = import_receipt(&transaction, request_id, digest)? {
            return Ok(summary);
        }
        transaction.execute_batch("PRAGMA defer_foreign_keys = ON")?;
        let groups: HashMap<_, _> = bundle
            .groups
            .iter()
            .map(|g| (g.id, Uuid::new_v4()))
            .collect();
        let mut sessions = HashMap::new();
        if groups.len() != bundle.groups.len() {
            return Err(StorageError::InvalidImport(
                "会话包中存在重复目录 ID".into(),
            ));
        }
        let group_id = |id: Option<GroupId>| -> Result<Option<String>> {
            id.map(|id| {
                groups
                    .get(&id)
                    .map(Uuid::to_string)
                    .ok_or(StorageError::GroupNotFound(id))
            })
            .transpose()
        };
        for group in bundle.groups {
            transaction.execute("INSERT INTO session_groups (id,parent_id,name,color,sort_order,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![groups[&group.id].to_string(), group_id(group.parent_id)?, group.name.trim(), group.color,
                    group.sort_order, group.created_at.to_rfc3339(), group.updated_at.to_rfc3339()])?;
        }
        for mut session in bundle.sessions {
            normalize_wsl_session(&mut session)?;
            normalize_file_session(&mut session)?;
            let new_id = Uuid::new_v4();
            if sessions.insert(session.id, new_id).is_some() {
                return Err(StorageError::InvalidImport(
                    "会话包中存在重复会话 ID".into(),
                ));
            }
            session.id = new_id;
            session.group_id = session
                .group_id
                .map(|id| {
                    groups
                        .get(&id)
                        .copied()
                        .ok_or(StorageError::GroupNotFound(id))
                })
                .transpose()?;
            insert_session(&transaction, &session)?;
            replace_tags(&transaction, session.id, &normalize_tags(session.tags))?;
        }
        let result = related(&transaction, &sessions)?;
        transaction.execute(
            "INSERT INTO session_import_receipts VALUES (?1, ?2, ?3)",
            params![request_id.to_string(), digest, &result],
        )?;
        transaction.commit()?;
        Ok(result)
    }

    pub fn session_import_receipt(&self, request_id: Uuid, digest: &str) -> Result<Option<String>> {
        let connection = self.connection()?;
        import_receipt(&connection, request_id, digest)
    }

    pub fn pending_session_restores(&self) -> Result<Vec<(String, String)>> {
        let connection = self.connection()?;
        let mut query = connection
            .prepare("SELECT id, payload FROM pending_session_restores ORDER BY rowid")?;
        Ok(query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?)
    }

    pub fn finish_session_restore(&self, id: &str) -> Result<()> {
        self.connection()?
            .execute("DELETE FROM pending_session_restores WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn list_known_hosts(&self) -> Result<Vec<KnownHost>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT host, port, key_type, fingerprint, public_key, first_seen, last_seen
             FROM known_hosts ORDER BY host COLLATE NOCASE ASC, port ASC",
        )?;
        statement
            .query_map([], |row| {
                Ok(KnownHost {
                    host: row.get(0)?,
                    port: row.get(1)?,
                    key_type: row.get(2)?,
                    fingerprint: row.get(3)?,
                    public_key: row.get(4)?,
                    first_seen: parse_datetime(row.get::<_, String>(5)?)?,
                    last_seen: parse_datetime(row.get::<_, String>(6)?)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(StorageError::from)
    }

    fn attach_tags_with_connection(
        &self,
        connection: &Connection,
        mut session: SavedSession,
    ) -> Result<SavedSession> {
        let mut statement = connection.prepare(
            "SELECT tag FROM session_tags WHERE session_id = ?1 ORDER BY tag COLLATE NOCASE ASC",
        )?;
        session.tags = statement
            .query_map(params![session.id.to_string()], |row| row.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(session)
    }
}

fn import_receipt(
    connection: &Connection,
    request_id: Uuid,
    digest: &str,
) -> Result<Option<String>> {
    let row: Option<(String, String)> = connection
        .query_row(
            "SELECT digest,summary FROM session_import_receipts WHERE request_id = ?1",
            [request_id.to_string()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((previous, _)) if previous != digest => Err(StorageError::InvalidImport(
            "导入请求对应的文件已更换，请重新打开导入对话框".into(),
        )),
        _ => Ok(row.map(|(_, summary)| summary)),
    }
}

fn map_group(row: &Row<'_>) -> rusqlite::Result<SessionGroup> {
    Ok(SessionGroup {
        id: parse_uuid(row.get::<_, String>(0)?)?,
        parent_id: row
            .get::<_, Option<String>>(1)?
            .map(parse_uuid)
            .transpose()?,
        name: row.get(2)?,
        color: row.get(3)?,
        sort_order: row.get(4)?,
        created_at: parse_datetime(row.get::<_, String>(5)?)?,
        updated_at: parse_datetime(row.get::<_, String>(6)?)?,
    })
}

fn map_session_row(row: &Row<'_>) -> rusqlite::Result<SavedSession> {
    let authentication_json: String = row.get(9)?;
    let terminal_json: String = row.get(10)?;
    Ok(SavedSession {
        id: parse_uuid(row.get::<_, String>(0)?)?,
        group_id: row
            .get::<_, Option<String>>(1)?
            .map(parse_uuid)
            .transpose()?,
        name: row.get(2)?,
        host: row.get(3)?,
        port: row.get(4)?,
        username: row.get(5)?,
        proxy_jump: row.get(6)?,
        proxy_jump_username: row.get(7)?,
        proxy_jump_authentication: row
            .get::<_, Option<String>>(8)?
            .map(|value| serde_json::from_str::<AuthenticationMethod>(&value).map_err(to_sql_error))
            .transpose()?,
        authentication: serde_json::from_str::<AuthenticationMethod>(&authentication_json)
            .map_err(to_sql_error)?,
        terminal: serde_json::from_str::<TerminalProfile>(&terminal_json).map_err(to_sql_error)?,
        initial_directory: row.get(11)?,
        startup_command: row.get(12)?,
        keepalive_seconds: row.get::<_, i64>(13)? as u64,
        auto_reconnect: row.get(14)?,
        environment: row.get(15)?,
        color: row.get(16)?,
        notes: row.get(17)?,
        favorite: row.get(18)?,
        tags: Vec::new(),
        created_at: parse_datetime(row.get::<_, String>(19)?)?,
        updated_at: parse_datetime(row.get::<_, String>(20)?)?,
        forward_profiles: row
            .get::<_, Option<String>>(21)?
            .map(|value| serde_json::from_str::<Vec<ForwardProfile>>(&value).map_err(to_sql_error))
            .transpose()?
            .unwrap_or_default(),
        remote_desktop: row
            .get::<_, Option<String>>(22)?
            .map(|value| serde_json::from_str::<RemoteDesktopProfile>(&value).map_err(to_sql_error))
            .transpose()?,
        wsl: row
            .get::<_, Option<String>>(24)?
            .map(|s| serde_json::from_str(&s).map_err(to_sql_error))
            .transpose()?,
        ftp: row
            .get::<_, Option<String>>(25)?
            .map(|s| serde_json::from_str(&s).map_err(to_sql_error))
            .transpose()?,
        kind: row
            .get::<_, Option<String>>(23)?
            .map(|value| parse_session_kind(&value))
            .unwrap_or_default(),
    })
}

/// The `kind` column may hold either the JSON form (`"ssh"`, written by this
/// code) or the bare ALTER TABLE default (`ssh`) inherited by pre-existing
/// rows when the column was added; both must read back losslessly.
fn parse_session_kind(raw: &str) -> SessionKind {
    match raw.trim().trim_matches('"') {
        "remoteDesktop" => SessionKind::RemoteDesktop,
        "wsl" => SessionKind::Wsl,
        "sftp" => SessionKind::Sftp,
        "ftp" => SessionKind::Ftp,
        _ => SessionKind::Ssh,
    }
}

fn normalize_wsl_session(session: &mut SavedSession) -> Result<()> {
    if session.kind != SessionKind::Wsl {
        session.wsl = None;
        return Ok(());
    }
    let profile = session
        .wsl
        .as_ref()
        .ok_or_else(|| StorageError::InvalidSession("WSL 会话缺少发行版配置".into()))?;
    profile.validate().map_err(StorageError::InvalidSession)?;
    xsh_domain::WslProfile::validate_directory(session.initial_directory.as_deref())
        .map_err(StorageError::InvalidSession)?;
    // Reject hidden identity references before the import transaction restores vault records.
    if !matches!(
        session.authentication,
        AuthenticationMethod::Agent {
            identity_fingerprint: None
        }
    ) || session.proxy_jump_authentication.is_some()
        || session.remote_desktop.is_some()
    {
        return Err(StorageError::InvalidSession(
            "WSL 会话包含不适用的认证或远程桌面配置".into(),
        ));
    }
    session.host.clear();
    session.username.clear();
    session.port = 0;
    session.keepalive_seconds = 0;
    session.proxy_jump = None;
    session.proxy_jump_username = None;
    session.forward_profiles.clear();
    session.startup_command = None;
    session.terminal.tmux_session = None;
    session.auto_reconnect = false;
    Ok(())
}

/// FTP / standalone SFTP sessions constrain authentication and clear SSH-only
/// fields; file sessions never open a terminal, port forward, or ProxyJump.
fn normalize_file_session(session: &mut SavedSession) -> Result<()> {
    let kind = session.kind;
    if !matches!(kind, SessionKind::Ftp | SessionKind::Sftp) {
        session.ftp = None;
        return Ok(());
    }
    let anonymous = session
        .ftp
        .as_ref()
        .map(|profile| profile.anonymous)
        .unwrap_or(false);
    if anonymous {
        session.authentication = AuthenticationMethod::Password {
            credential_ref: None,
        };
    } else if !matches!(
        session.authentication,
        AuthenticationMethod::Password { .. }
    ) {
        return Err(StorageError::InvalidSession(
            "FTP/SFTP 文件会话仅支持密码认证（或匿名 FTP）".into(),
        ));
    }
    if kind == SessionKind::Ftp && session.port == 0 {
        session.port = 21;
    }
    session.proxy_jump = None;
    session.proxy_jump_username = None;
    session.proxy_jump_authentication = None;
    session.forward_profiles.clear();
    session.remote_desktop = None;
    session.startup_command = None;
    session.terminal.tmux_session = None;
    session.keepalive_seconds = 0;
    Ok(())
}

fn insert_session(connection: &Connection, session: &SavedSession) -> Result<()> {
    connection.execute(
        "INSERT INTO sessions
         (id, group_id, name, host, port, username, proxy_jump, proxy_jump_username,
         proxy_jump_authentication_json, authentication_json, terminal_json, initial_directory, startup_command,
          keepalive_seconds, auto_reconnect, environment, color, notes, favorite, created_at, updated_at,
          forward_profiles_json, remote_desktop_json, kind, wsl_json, ftp_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
        params![
            session.id.to_string(),
            session.group_id.map(|id| id.to_string()),
            session.name,
            session.host,
            session.port,
            session.username,
            session.proxy_jump,
            session.proxy_jump_username,
            session
                .proxy_jump_authentication
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            serde_json::to_string(&session.authentication)?,
            serde_json::to_string(&session.terminal)?,
            session.initial_directory,
            session.startup_command,
            session.keepalive_seconds as i64,
            session.auto_reconnect,
            session.environment,
            session.color,
            session.notes,
            session.favorite,
            session.created_at.to_rfc3339(),
            session.updated_at.to_rfc3339(),
            serde_json::to_string(&session.forward_profiles)?,
            session
                .remote_desktop
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            serde_json::to_string(&session.kind)?,
            session.wsl.as_ref().map(serde_json::to_string).transpose()?,
            session.ftp.as_ref().map(serde_json::to_string).transpose()?,
        ],
    )?;
    Ok(())
}

fn session_params(session: &SavedSession) -> Result<[rusqlite::types::Value; 25]> {
    use rusqlite::types::Value;
    Ok([
        Value::Text(session.id.to_string()),
        session
            .group_id
            .map(|id| Value::Text(id.to_string()))
            .unwrap_or(Value::Null),
        Value::Text(session.name.clone()),
        Value::Text(session.host.clone()),
        Value::Integer(session.port.into()),
        Value::Text(session.username.clone()),
        session
            .proxy_jump
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        session
            .proxy_jump_username
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        session
            .proxy_jump_authentication
            .as_ref()
            .map(|auth| serde_json::to_string(auth).map(Value::Text))
            .transpose()?
            .unwrap_or(Value::Null),
        Value::Text(serde_json::to_string(&session.authentication)?),
        Value::Text(serde_json::to_string(&session.terminal)?),
        session
            .initial_directory
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        session
            .startup_command
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        Value::Integer(session.keepalive_seconds as i64),
        Value::Integer(i64::from(session.auto_reconnect)),
        session
            .environment
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        session
            .color
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        session
            .notes
            .clone()
            .map(Value::Text)
            .unwrap_or(Value::Null),
        Value::Integer(i64::from(session.favorite)),
        Value::Text(session.updated_at.to_rfc3339()),
        Value::Text(serde_json::to_string(&session.forward_profiles)?),
        session
            .remote_desktop
            .as_ref()
            .map(|profile| serde_json::to_string(profile).map(Value::Text))
            .transpose()?
            .unwrap_or(Value::Null),
        Value::Text(serde_json::to_string(&session.kind)?),
        Value::from(
            session
                .wsl
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
        ),
        Value::from(
            session
                .ftp
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
        ),
    ])
}

fn ensure_session_columns(connection: &Connection) -> Result<()> {
    let columns = connection
        .prepare("PRAGMA table_info(sessions)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (name, definition) in [
        (
            "proxy_jump",
            "ALTER TABLE sessions ADD COLUMN proxy_jump TEXT",
        ),
        (
            "proxy_jump_username",
            "ALTER TABLE sessions ADD COLUMN proxy_jump_username TEXT",
        ),
        (
            "proxy_jump_authentication_json",
            "ALTER TABLE sessions ADD COLUMN proxy_jump_authentication_json TEXT",
        ),
        (
            "startup_command",
            "ALTER TABLE sessions ADD COLUMN startup_command TEXT",
        ),
        (
            "forward_profiles_json",
            "ALTER TABLE sessions ADD COLUMN forward_profiles_json TEXT NOT NULL DEFAULT '[]'",
        ),
        (
            "remote_desktop_json",
            "ALTER TABLE sessions ADD COLUMN remote_desktop_json TEXT",
        ),
        ("wsl_json", "ALTER TABLE sessions ADD COLUMN wsl_json TEXT"),
        (
            "kind",
            "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'ssh'",
        ),
        ("ftp_json", "ALTER TABLE sessions ADD COLUMN ftp_json TEXT"),
    ] {
        if !columns.iter().any(|column| column == name) {
            connection.execute(definition, [])?;
        }
    }
    Ok(())
}

fn load_tags_for_sessions(connection: &Connection) -> Result<HashMap<String, Vec<String>>> {
    let mut statement = connection.prepare(
        "SELECT session_id, tag FROM session_tags ORDER BY session_id ASC, tag COLLATE NOCASE ASC",
    )?;
    let mut tags_by_session = HashMap::<String, Vec<String>>::new();
    for row in statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (session_id, tag) = row?;
        tags_by_session.entry(session_id).or_default().push(tag);
    }
    Ok(tags_by_session)
}

fn replace_tags(connection: &Connection, session_id: SessionId, tags: &[String]) -> Result<()> {
    connection.execute(
        "DELETE FROM session_tags WHERE session_id = ?1",
        params![session_id.to_string()],
    )?;
    for tag in tags {
        connection.execute(
            "INSERT INTO session_tags (session_id, tag) VALUES (?1, ?2)",
            params![session_id.to_string(), tag],
        )?;
    }
    Ok(())
}

fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    let mut tags = tags
        .into_iter()
        .map(|tag| tag.trim().to_owned())
        .filter(|tag| !tag.is_empty())
        .collect::<Vec<_>>();
    tags.sort_by_key(|tag| tag.to_lowercase());
    tags.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
    tags
}

fn parse_uuid(value: String) -> rusqlite::Result<Uuid> {
    Uuid::parse_str(&value).map_err(to_sql_error)
}

fn parse_datetime(value: String) -> rusqlite::Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&value)
        .map(|value| value.with_timezone(&Utc))
        .map_err(to_sql_error)
}

fn to_sql_error(error: impl std::error::Error + Send + Sync + 'static) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_rolls_back_groups_sessions_and_related_rows_together() {
        let source = SessionRepository::in_memory().unwrap();
        let group = source
            .create_group(SessionGroupDraft {
                name: "Ops".into(),
                parent_id: None,
                color: None,
                sort_order: 0,
            })
            .unwrap();
        source.create_session(draft(Some(group.id))).unwrap();
        let target = SessionRepository::in_memory().unwrap();
        let result = target.import_bundle(
            source.export_bundle(false).unwrap(),
            Uuid::new_v4(),
            "test",
            |tx, _| {
                tx.execute(
                    "INSERT INTO pending_session_restores VALUES ('test','test')",
                    [],
                )?;
                Err(StorageError::InvalidImport(
                    "simulated vault write failure".into(),
                ))
            },
        );
        assert!(result.is_err());
        assert!(target.list_groups().unwrap().is_empty());
        assert!(target.list_sessions().unwrap().is_empty());
        assert!(target.pending_session_restores().unwrap().is_empty());
    }

    fn draft(group_id: Option<GroupId>) -> SessionDraft {
        SessionDraft {
            kind: SessionKind::Ssh,
            group_id,
            name: "Production API".into(),
            host: "10.0.0.10".into(),
            port: 22,
            username: "deploy".into(),
            proxy_jump: None,
            proxy_jump_username: None,
            proxy_jump_authentication: None,
            authentication: AuthenticationMethod::Password {
                credential_ref: Some("session/test".into()),
            },
            terminal: TerminalProfile::default(),
            forward_profiles: Vec::new(),
            remote_desktop: None,
            wsl: None,
            ftp: None,
            initial_directory: Some("/srv/app".into()),
            startup_command: Some("uname -a".into()),
            keepalive_seconds: 30,
            auto_reconnect: true,
            environment: Some("production".into()),
            color: Some("#ef4444".into()),
            notes: None,
            tags: vec!["api".into(), "Linux".into(), "API".into()],
            favorite: true,
        }
    }

    #[test]
    fn wsl_profile_survives_edit_export_and_import() {
        let source = SessionRepository::in_memory().unwrap();
        let mut wsl = draft(None);
        wsl.kind = SessionKind::Wsl;
        wsl.authentication = AuthenticationMethod::Agent {
            identity_fingerprint: None,
        };
        wsl.wsl = Some(xsh_domain::WslProfile {
            distribution: "Ubuntu-22.04".into(),
            username: None,
        });
        let created = source.create_session(wsl.clone()).unwrap();
        assert!(created.host.is_empty() && created.username.is_empty());
        assert_eq!(created.port, 0);
        assert!(created.startup_command.is_none() && !created.auto_reconnect);
        wsl.wsl.as_mut().unwrap().username = Some("dev".into());
        source.update_session(created.id, wsl.clone()).unwrap();
        let bundle = source.export_bundle(false).unwrap();
        assert_eq!(bundle.sessions[0].wsl, wsl.wsl);
        let target = SessionRepository::in_memory().unwrap();
        target
            .import_bundle(bundle, Uuid::new_v4(), "wsl", |_, _| Ok("restored".into()))
            .unwrap();
        let imported = target.list_sessions().unwrap().pop().unwrap();
        assert_ne!(imported.id, created.id);
        assert_eq!(imported.kind, SessionKind::Wsl);
        assert_eq!(imported.wsl, wsl.wsl);
        assert_eq!(imported.initial_directory, wsl.initial_directory);
    }

    #[test]
    fn wsl_rejects_unsafe_paths_and_hidden_credentials_before_vault_restore() {
        let source = SessionRepository::in_memory().unwrap();
        let mut wsl = draft(None);
        wsl.kind = SessionKind::Wsl;
        wsl.wsl = Some(xsh_domain::WslProfile {
            distribution: "Ubuntu".into(),
            username: None,
        });
        assert!(source.create_session(wsl.clone()).is_err());
        wsl.authentication = AuthenticationMethod::Agent {
            identity_fingerprint: None,
        };
        wsl.initial_directory = Some("C:/Windows".into());
        assert!(source.create_session(wsl.clone()).is_err());
        wsl.initial_directory = None;
        wsl.wsl.as_mut().unwrap().distribution = "../Other".into();
        assert!(source.create_session(wsl.clone()).is_err());
        wsl.wsl.as_mut().unwrap().distribution = "Debian".into();
        source.create_session(wsl).unwrap();
        let mut bundle = source.export_bundle(false).unwrap();
        bundle.sessions[0].proxy_jump_authentication = Some(AuthenticationMethod::Password {
            credential_ref: Some("secret".into()),
        });
        let target = SessionRepository::in_memory().unwrap();
        assert!(
            target
                .import_bundle(bundle, Uuid::new_v4(), "bad", |_, _| panic!(
                    "invalid import must not restore vault records"
                ))
                .is_err()
        );
        assert!(target.list_sessions().unwrap().is_empty());
    }

    #[test]
    fn session_crud_preserves_auth_and_normalizes_tags() {
        let repository = SessionRepository::in_memory().unwrap();
        let group = repository
            .create_group(SessionGroupDraft {
                parent_id: None,
                name: "Production".into(),
                color: Some("#ef4444".into()),
                sort_order: 0,
            })
            .unwrap();

        let mut session_draft = draft(Some(group.id));
        session_draft.proxy_jump = Some("bastion".into());
        session_draft.proxy_jump_username = Some("jump-user".into());
        session_draft.proxy_jump_authentication = Some(AuthenticationMethod::Password {
            credential_ref: Some("proxy/test".into()),
        });
        let created = repository.create_session(session_draft).unwrap();
        assert_eq!(created.tags, vec!["api", "Linux"]);
        assert_eq!(created.proxy_jump.as_deref(), Some("bastion"));
        assert_eq!(created.proxy_jump_username.as_deref(), Some("jump-user"));
        assert_eq!(
            created.proxy_jump_authentication,
            Some(AuthenticationMethod::Password {
                credential_ref: Some("proxy/test".into()),
            })
        );

        let loaded = repository.get_session(created.id).unwrap().unwrap();
        assert_eq!(loaded.authentication, created.authentication);
        assert_eq!(loaded.terminal, created.terminal);
        assert_eq!(loaded.startup_command, Some("uname -a".into()));
        assert_eq!(loaded.proxy_jump, created.proxy_jump);
        assert_eq!(loaded.proxy_jump_username, created.proxy_jump_username);
        assert_eq!(
            loaded.proxy_jump_authentication,
            created.proxy_jump_authentication
        );
        assert_eq!(loaded.tags, vec!["api", "Linux"]);

        repository.delete_session(created.id).unwrap();
        assert!(repository.get_session(created.id).unwrap().is_none());
    }

    #[test]
    fn forward_profiles_round_trip_through_crud_and_export() {
        let repository = SessionRepository::in_memory().unwrap();
        let profile = ForwardProfile {
            id: Uuid::from_u128(1),
            name: "API tunnel".into(),
            group: Some("APIs".into()),
            kind: xsh_domain::ForwardKind::Local,
            bind_host: "127.0.0.1".into(),
            bind_port: 18_080,
            target_host: Some("127.0.0.1".into()),
            target_port: Some(8_080),
            auto_start: true,
        };
        let mut session_draft = draft(None);
        session_draft.forward_profiles = vec![profile.clone()];

        let created = repository.create_session(session_draft).unwrap();
        assert_eq!(created.forward_profiles, vec![profile.clone()]);
        assert_eq!(
            repository
                .get_session(created.id)
                .unwrap()
                .unwrap()
                .forward_profiles,
            vec![profile.clone()]
        );

        let mut updated_draft = draft(None);
        updated_draft.name = "Updated API".into();
        updated_draft.forward_profiles = vec![ForwardProfile {
            kind: xsh_domain::ForwardKind::Dynamic,
            name: "SOCKS".into(),
            bind_host: "127.0.0.1".into(),
            bind_port: 10_800,
            target_host: None,
            target_port: None,
            auto_start: false,
            ..profile.clone()
        }];
        let updated = repository
            .update_session(created.id, updated_draft)
            .unwrap();
        assert_eq!(
            repository
                .list_sessions()
                .unwrap()
                .into_iter()
                .find(|session| session.id == created.id)
                .unwrap()
                .forward_profiles,
            updated.forward_profiles
        );

        let bundle = repository.export_bundle(false).unwrap();
        assert_eq!(
            bundle.sessions[0].forward_profiles,
            updated.forward_profiles
        );
    }

    #[test]
    fn remote_desktop_profile_round_trips_and_clears() {
        let repository = SessionRepository::in_memory().unwrap();
        let remote_desktop = RemoteDesktopProfile {
            kind: xsh_domain::RemoteDesktopKind::Vnc,
            transport: xsh_domain::RemoteDesktopTransport::SshTunnel,
            target_host: "127.0.0.1".into(),
            target_port: Some(5_901),
            auto_start: true,
            launch_viewer: false,
            viewer_command: Some("vncviewer {host}::{port}".into()),
            username: Some("administrator".into()),
            credential_ref: Some("xsh-local/password/rd".into()),
            forward_profile_id: Some(Uuid::from_u128(11)),
        };
        let mut session_draft = draft(None);
        session_draft.remote_desktop = Some(remote_desktop.clone());

        let created = repository.create_session(session_draft).unwrap();
        assert_eq!(created.remote_desktop, Some(remote_desktop.clone()));
        assert_eq!(
            repository
                .get_session(created.id)
                .unwrap()
                .unwrap()
                .remote_desktop,
            Some(remote_desktop)
        );

        let cleared = repository.update_session(created.id, draft(None)).unwrap();
        assert_eq!(cleared.remote_desktop, None);
        assert_eq!(
            repository
                .get_session(created.id)
                .unwrap()
                .unwrap()
                .remote_desktop,
            None
        );
    }

    #[test]
    fn remote_desktop_sessions_round_trip_their_kind() {
        let repository = SessionRepository::in_memory().unwrap();
        let mut session_draft = draft(None);
        session_draft.kind = SessionKind::RemoteDesktop;
        session_draft.remote_desktop = Some(RemoteDesktopProfile {
            kind: xsh_domain::RemoteDesktopKind::Rdp,
            transport: xsh_domain::RemoteDesktopTransport::SshTunnel,
            target_host: "127.0.0.1".into(),
            target_port: None,
            auto_start: true,
            launch_viewer: true,
            viewer_command: None,
            username: None,
            credential_ref: None,
            forward_profile_id: Some(Uuid::from_u128(21)),
        });

        let created = repository.create_session(session_draft).unwrap();
        assert_eq!(created.kind, SessionKind::RemoteDesktop);
        assert_eq!(
            repository.get_session(created.id).unwrap().unwrap().kind,
            SessionKind::RemoteDesktop
        );
    }

    #[test]
    fn session_kind_accepts_bare_and_json_column_values() {
        let repository = SessionRepository::in_memory().unwrap();
        let created = repository.create_session(draft(None)).unwrap();

        // Fresh rows carry the JSON form; the ALTER TABLE default leaves
        // bare text on pre-existing rows once the column is added.
        for raw in ["\"ssh\"", "ssh", "\"remoteDesktop\"", "remoteDesktop"] {
            {
                let connection = repository.connection().unwrap();
                connection
                    .execute(
                        "UPDATE sessions SET kind = ?1 WHERE id = ?2",
                        params![raw, created.id.to_string()],
                    )
                    .unwrap();
            }
            let expected = if raw.contains("remoteDesktop") {
                SessionKind::RemoteDesktop
            } else {
                SessionKind::Ssh
            };
            assert_eq!(
                repository.get_session(created.id).unwrap().unwrap().kind,
                expected,
                "raw column value {raw:?} must read back as {expected:?}"
            );
        }
    }

    #[test]
    fn legacy_sessions_without_forward_profiles_get_an_empty_list() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE sessions (
                    id TEXT PRIMARY KEY NOT NULL,
                    group_id TEXT,
                    name TEXT NOT NULL,
                    host TEXT NOT NULL,
                    port INTEGER NOT NULL,
                    username TEXT NOT NULL,
                    proxy_jump TEXT,
                    proxy_jump_username TEXT,
                    proxy_jump_authentication_json TEXT,
                    authentication_json TEXT NOT NULL,
                    terminal_json TEXT NOT NULL,
                    initial_directory TEXT,
                    startup_command TEXT,
                    keepalive_seconds INTEGER NOT NULL DEFAULT 30,
                    auto_reconnect INTEGER NOT NULL DEFAULT 0,
                    environment TEXT,
                    color TEXT,
                    notes TEXT,
                    favorite INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );",
            )
            .unwrap();

        let repository = SessionRepository::from_connection(connection).unwrap();
        let session = repository.create_session(draft(None)).unwrap();
        assert!(session.forward_profiles.is_empty());
        assert!(
            repository
                .get_session(session.id)
                .unwrap()
                .unwrap()
                .forward_profiles
                .is_empty()
        );
    }

    #[test]
    fn list_sessions_loads_tags_for_multiple_sessions() {
        let repository = SessionRepository::in_memory().unwrap();
        let first = repository.create_session(draft(None)).unwrap();
        let mut second_draft = draft(None);
        second_draft.name = "Analytics".into();
        second_draft.tags = vec!["metrics".into(), "dashboards".into()];
        let second = repository.create_session(second_draft).unwrap();

        let sessions = repository.list_sessions().unwrap();
        let tags_by_id = sessions
            .into_iter()
            .map(|session| (session.id, session.tags))
            .collect::<std::collections::HashMap<_, _>>();

        assert_eq!(
            tags_by_id.get(&first.id),
            Some(&vec!["api".into(), "Linux".into()])
        );
        assert_eq!(
            tags_by_id.get(&second.id),
            Some(&vec!["dashboards".into(), "metrics".into()])
        );
    }

    #[test]
    fn moving_groups_preserves_the_subtree_and_rejects_cycles() {
        let repository = SessionRepository::in_memory().unwrap();
        let folder = |name: &str, parent_id| SessionGroupDraft {
            parent_id,
            name: name.into(),
            color: Some("#39b8d6".into()),
            sort_order: 4,
        };
        let root = repository.create_group(folder("Root", None)).unwrap();
        let web = repository.create_group(folder("Web", None)).unwrap();
        let app = repository
            .create_group(folder("App", Some(web.id)))
            .unwrap();
        let session = repository.create_session(draft(Some(app.id))).unwrap();
        let moved = repository
            .update_group(web.id, folder("Web", Some(root.id)))
            .unwrap();
        assert_eq!(moved.parent_id, Some(root.id));
        assert_eq!(moved.color, web.color);
        assert_eq!(moved.sort_order, web.sort_order);
        for target in [root.id, web.id, app.id] {
            assert!(matches!(
                repository.update_group(root.id, folder("Root", Some(target))),
                Err(StorageError::GroupCycle)
            ));
        }
        assert_eq!(repository.get_group(root.id).unwrap(), Some(root));
        let restored = repository
            .update_group(web.id, folder("Web", None))
            .unwrap();
        assert_eq!(restored.parent_id, None);
        assert_eq!(repository.get_group(app.id).unwrap(), Some(app));
        assert_eq!(repository.get_session(session.id).unwrap(), Some(session));
    }

    #[test]
    fn deleting_group_cascades_children_and_deletes_sessions() {
        let repository = SessionRepository::in_memory().unwrap();
        let parent = repository
            .create_group(SessionGroupDraft {
                parent_id: None,
                name: "Production".into(),
                color: None,
                sort_order: 0,
            })
            .unwrap();
        let child = repository
            .create_group(SessionGroupDraft {
                parent_id: Some(parent.id),
                name: "Web".into(),
                color: None,
                sort_order: 0,
            })
            .unwrap();
        let session = repository.create_session(draft(Some(parent.id))).unwrap();
        let child_session = repository.create_session(draft(Some(child.id))).unwrap();

        let deleted = repository.delete_group(parent.id).unwrap();

        assert!(repository.list_groups().unwrap().is_empty());
        assert_eq!(deleted.len(), 2);
        assert!(deleted.iter().any(|deleted| deleted.id == session.id));
        assert!(deleted.iter().any(|deleted| deleted.id == child_session.id));
        assert!(repository.get_session(session.id).unwrap().is_none());
        assert!(repository.get_session(child_session.id).unwrap().is_none());
    }

    #[test]
    fn deleting_known_host_is_idempotent_and_preserves_other_hosts() {
        let repository = SessionRepository::in_memory().unwrap();
        let now = Utc::now();
        for (host, port) in [("alpha.example.com", 22), ("beta.example.com", 2222)] {
            repository
                .save_known_host(KnownHost {
                    host: host.into(),
                    port,
                    key_type: "ssh-ed25519".into(),
                    fingerprint: format!("SHA256:{host}"),
                    public_key: format!("public-key-{host}"),
                    first_seen: now,
                    last_seen: now,
                })
                .unwrap();
        }

        repository
            .delete_known_host("alpha.example.com", 22)
            .unwrap();
        repository
            .delete_known_host("alpha.example.com", 22)
            .unwrap();

        assert!(
            repository
                .find_known_host("alpha.example.com", 22)
                .unwrap()
                .is_none()
        );
        assert_eq!(repository.list_known_hosts().unwrap().len(), 1);
        assert_eq!(
            repository.list_known_hosts().unwrap()[0].host,
            "beta.example.com"
        );
    }

    #[test]
    fn known_host_upsert_replaces_rotated_key_explicitly() {
        let repository = SessionRepository::in_memory().unwrap();
        let now = Utc::now();
        repository
            .save_known_host(KnownHost {
                host: "example.com".into(),
                port: 22,
                key_type: "ssh-ed25519".into(),
                fingerprint: "SHA256:first".into(),
                public_key: "ssh-ed25519 AAAAfirst".into(),
                first_seen: now,
                last_seen: now,
            })
            .unwrap();
        repository
            .save_known_host(KnownHost {
                host: "example.com".into(),
                port: 22,
                key_type: "ssh-ed25519".into(),
                fingerprint: "SHA256:second".into(),
                public_key: "ssh-ed25519 AAAAsecond".into(),
                first_seen: now,
                last_seen: now,
            })
            .unwrap();

        let known = repository
            .find_known_host("example.com", 22)
            .unwrap()
            .unwrap();
        assert_eq!(known.fingerprint, "SHA256:second");
    }

    #[test]
    fn pending_first_trust_decisions_compare_with_the_key_that_won() {
        let repo = SessionRepository::in_memory().unwrap();
        let now = Utc::now();
        let first = KnownHost {
            host: "two-prompts.test".into(),
            port: 2202,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:first".into(),
            public_key: "ssh-ed25519 first".into(),
            first_seen: now,
            last_seen: now,
        };
        let changed = KnownHost {
            fingerprint: "SHA256:other".into(),
            public_key: "ssh-ed25519 other".into(),
            ..first.clone()
        };
        repo.trust_first_host_key(first.clone()).unwrap();
        repo.trust_first_host_key(first.clone()).unwrap();
        assert!(matches!(
            repo.trust_first_host_key(changed),
            Err(StorageError::ConflictingHostKey { .. })
        ));
        let saved = repo
            .find_known_host(&first.host, first.port)
            .unwrap()
            .unwrap();
        assert_eq!(saved, first);
    }

    #[test]
    fn export_bundle_excludes_secret_values_by_design() {
        let repository = SessionRepository::in_memory().unwrap();
        repository.create_session(draft(None)).unwrap();
        let bundle = repository.export_bundle(false).unwrap();
        let json = serde_json::to_string(&bundle).unwrap();
        assert!(json.contains("session/test"));
        assert!(!json.contains("passwordValue"));
        bundle.validate().unwrap();
    }
}
