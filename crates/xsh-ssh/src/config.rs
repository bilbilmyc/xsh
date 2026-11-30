use anyhow::{Context, Result, anyhow};
use glob::{MatchOptions, Pattern};
use serde::Serialize;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// A concrete host alias from the user's OpenSSH configuration.
///
/// Secrets are intentionally not part of this type: OpenSSH config does not
/// define password storage, and XSH must never import passwords from shell
/// files or environment variables.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigEntry {
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub identity_file: Option<PathBuf>,
    /// OpenSSH accepts more than one IdentityFile and tries them in order.
    /// XSH imports the first one as the session default but exposes every
    /// resolved path so the user can choose a different identity later.
    pub identity_files: Vec<PathBuf>,
    pub proxy_jump: Option<String>,
    pub source_path: PathBuf,
    pub proxy_route: Vec<ProxyJumpTarget>,
    pub configured_jump_identity_file: Option<PathBuf>,
    pub route_error: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct HostOptions {
    hostname: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    identity_files: Vec<PathBuf>,
    proxy: Option<ProxySetting>,
}

#[derive(Debug, Clone)]
enum ProxySetting {
    Direct,
    Jump(String),
    Command,
}

#[derive(Debug)]
enum Directive {
    Host(Vec<String>, PathBuf),
    Match(Vec<(String, Vec<String>)>),
    Inactive,
    Include(Vec<Directive>),
    Option(String, String),
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigPreview {
    pub source_path: PathBuf,
    pub exists: bool,
    pub entries: Vec<SshConfigEntry>,
    pub warnings: Vec<String>,
}

#[derive(Default)]
struct Configuration {
    source_path: PathBuf,
    exists: bool,
    directives: Vec<Directive>,
    aliases: Vec<String>,
    warnings: Vec<String>,
}

impl Configuration {
    fn read(path: &Path) -> Result<Self> {
        let mut config = Self {
            source_path: path.to_owned(),
            exists: path.try_exists()?,
            ..Self::default()
        };
        if config.exists {
            let base = path.parent().unwrap_or_else(|| Path::new("."));
            config.directives = config.parse_file(path, base, &mut HashSet::new())?;
        }
        Ok(config)
    }

    fn parse_file(
        &mut self,
        path: &Path,
        base: &Path,
        active_files: &mut HashSet<PathBuf>,
    ) -> Result<Vec<Directive>> {
        let canonical = path.canonicalize()?;
        if active_files.len() >= 16 || !active_files.insert(canonical.clone()) {
            return Err(anyhow!(
                "SSH config Include cycle or nesting limit at {}",
                path.display()
            ));
        }
        let text = fs::read_to_string(path)
            .with_context(|| format!("reading SSH config {}", path.display()))?;
        let mut directives = Vec::new();
        let mut inactive = false;
        for (index, raw) in text.lines().enumerate() {
            let line = raw.trim_start_matches('\u{feff}').trim();
            if line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = split_directive(line) else {
                if line.eq_ignore_ascii_case("match") || line.eq_ignore_ascii_case("host") {
                    anyhow::bail!("{}:{}: empty {line} directive", path.display(), index + 1);
                }
                continue;
            };
            match key.to_ascii_lowercase().as_str() {
                "host" => {
                    inactive = false;
                    let patterns = tokenize(value);
                    for alias in patterns.iter().filter(|p| !has_pattern_syntax(p)) {
                        if !self
                            .aliases
                            .iter()
                            .any(|name| name.eq_ignore_ascii_case(alias))
                        {
                            self.aliases.push(alias.clone());
                        }
                    }
                    directives.push(Directive::Host(patterns, path.to_owned()));
                }
                "match" => match parse_match(value) {
                    Ok(criteria) => {
                        inactive = false;
                        directives.push(Directive::Match(criteria));
                    }
                    Err(criterion) => {
                        inactive = true;
                        self.warnings.push(format!(
                            "{}:{} · 跳过 Match {criterion} 条件块",
                            path.display(),
                            index + 1
                        ));
                        directives.push(Directive::Inactive);
                    }
                },
                "include" if !inactive => {
                    for file in resolve_include_paths(value, base)? {
                        directives.push(Directive::Include(self.parse_file(
                            &file,
                            base,
                            active_files,
                        )?));
                    }
                }
                _ if !inactive => {
                    directives.push(Directive::Option(key.to_owned(), value.to_owned()))
                }
                _ => {}
            }
        }
        active_files.remove(&canonical);
        Ok(directives)
    }

    fn host(
        &self,
        alias: &str,
        explicit_user: Option<&str>,
        explicit_port: Option<u16>,
        default_user: &str,
    ) -> Result<(SshConfigEntry, bool)> {
        let mut options = HostOptions {
            username: explicit_user.map(str::to_owned),
            port: explicit_port,
            ..Default::default()
        };
        let mut declared_in = None;
        evaluate(
            &self.directives,
            alias,
            default_user,
            &mut options,
            &mut declared_in,
        )?;
        let hostname = options
            .hostname
            .unwrap_or_else(|| alias.to_owned())
            .replace("%h", alias);
        let username = options.username.unwrap_or_else(|| default_user.to_owned());
        let port = options.port.unwrap_or(22);
        let identity_files = options
            .identity_files
            .into_iter()
            .filter(|p| !p.to_string_lossy().eq_ignore_ascii_case("none"))
            .map(|p| {
                let mut result = String::new();
                let path = p.to_string_lossy();
                let mut chars = path.chars();
                while let Some(c) = chars.next() {
                    if c != '%' {
                        result.push(c);
                        continue;
                    }
                    match chars.next() {
                        Some('h') => result.push_str(&hostname),
                        Some('n') => result.push_str(alias),
                        Some('r') => result.push_str(&username),
                        Some('p') => result.push_str(&port.to_string()),
                        Some('d') => result
                            .push_str(&user_home_directory().unwrap_or_default().to_string_lossy()),
                        Some('%') | None => result.push('%'),
                        Some(other) => {
                            result.push('%');
                            result.push(other);
                        }
                    }
                }
                PathBuf::from(result)
            })
            .collect::<Vec<_>>();
        let (proxy_jump, route_error) = match options.proxy {
            Some(ProxySetting::Jump(value)) => (Some(value), None),
            Some(ProxySetting::Command) => (
                None,
                Some(format!("{alias} 使用了 XSH 无法导入的 ProxyCommand")),
            ),
            _ => (None, None),
        };
        Ok((
            SshConfigEntry {
                alias: alias.to_owned(),
                hostname,
                port,
                username,
                identity_file: identity_files.first().cloned(),
                identity_files,
                proxy_jump,
                source_path: declared_in.map(Path::to_owned).unwrap_or_default(),
                proxy_route: vec![],
                configured_jump_identity_file: None,
                route_error,
            },
            declared_in.is_some(),
        ))
    }

    fn route(
        &self,
        value: &str,
        default_user: &str,
        first_user: Option<&str>,
        hops: &mut Vec<ProxyJumpTarget>,
        seen: &mut HashSet<(String, u16)>,
    ) -> Result<()> {
        let binding = SessionJumpBinding {
            configured_endpoint: value
                .split(',')
                .next()
                .unwrap_or_default()
                .trim()
                .to_owned(),
            username_override: first_user.map(str::to_owned),
            only_explicit_hop: !value.contains(','),
        };
        self.append_hops(value, default_user, Some(binding), hops, seen)
    }

    fn append_hops(
        &self,
        value: &str,
        default_user: &str,
        mut binding: Option<SessionJumpBinding>,
        hops: &mut Vec<ProxyJumpTarget>,
        seen: &mut HashSet<(String, u16)>,
    ) -> Result<()> {
        if value.trim().is_empty() || value.trim().eq_ignore_ascii_case("none") {
            return Ok(());
        }
        for part in value.split(',') {
            let (user, address) = part
                .trim()
                .rsplit_once('@')
                .map(|(u, a)| (Some(u), a))
                .unwrap_or((None, part.trim()));
            if user == Some("")
                || user.is_some_and(|u| u.contains('@'))
                || address.is_empty()
                || address.eq_ignore_ascii_case("none")
                || part.chars().any(char::is_whitespace)
            {
                anyhow::bail!("invalid ProxyJump endpoint: {part}");
            }
            let (alias, port) = parse_jump_address(address)?;
            // The session's override belongs to the literal endpoint the user
            // configured. Nested prerequisites must not inherit it.
            let session_binding = binding.take();
            let account = session_binding
                .as_ref()
                .and_then(|b| b.username_override.as_deref())
                .or(user);
            let entry = self.jump_host(&alias, account, port, default_user)?;
            if let Some(error) = entry.route_error {
                anyhow::bail!("{error}");
            }
            if seen.len() >= 16 || !seen.insert((entry.hostname.to_ascii_lowercase(), entry.port)) {
                anyhow::bail!(
                    "ProxyJump cycle or 16-hop limit at {}:{}",
                    entry.hostname,
                    entry.port
                );
            }
            if hops.is_empty()
                && let Some(nested) = entry.proxy_jump.as_deref()
            {
                self.append_hops(nested, default_user, None, hops, seen)?;
            }
            hops.push(ProxyJumpTarget {
                session_binding,
                host: entry.hostname,
                port: entry.port,
                username: Some(entry.username),
                identity_file: entry.identity_file,
            });
        }
        Ok(())
    }

    fn jump_host(
        &self,
        alias: &str,
        explicit_user: Option<&str>,
        port: Option<u16>,
        target_user: &str,
    ) -> Result<SshConfigEntry> {
        // Existing sessions resolved a declared Host alias as an independent
        // SSH config entry, but inherited the target user for a bare hostname.
        // Evaluate Match user and IdentityFile %r with that same default.
        if explicit_user.is_none()
            && self
                .aliases
                .iter()
                .any(|name| name.eq_ignore_ascii_case(alias))
            && let Some(local) =
                current_username().filter(|user| !user.is_empty() && user != target_user)
        {
            let (entry, declared) = self.host(alias, None, port, &local)?;
            if declared {
                return Ok(entry);
            }
        }
        self.host(alias, explicit_user, port, target_user)
            .map(|(entry, _)| entry)
    }

    fn preview(&self) -> Result<SshConfigPreview> {
        let mut entries = Vec::new();
        let local_user = current_username().unwrap_or_default();
        for alias in &self.aliases {
            let (mut entry, declared) = self.host(alias, None, None, &local_user)?;
            if !declared {
                continue;
            }
            if let Some(jump) = entry.proxy_jump.as_deref() {
                let mut route = Vec::new();
                match self.route(
                    jump,
                    &entry.username,
                    None,
                    &mut route,
                    &mut HashSet::from([(entry.hostname.to_ascii_lowercase(), entry.port)]),
                ) {
                    Ok(()) => {
                        entry.configured_jump_identity_file = route
                            .iter()
                            .find(|hop| hop.session_binding.is_some())
                            .and_then(|hop| hop.identity_file.clone());
                        entry.proxy_route = route;
                    }
                    Err(e) => entry.route_error = Some(e.to_string()),
                }
            }
            entries.push(entry);
        }
        Ok(SshConfigPreview {
            source_path: self.source_path.clone(),
            exists: self.exists,
            entries,
            warnings: self.warnings.clone(),
        })
    }
}

fn parse_match(value: &str) -> std::result::Result<Vec<(String, Vec<String>)>, String> {
    let tokens = tokenize(value);
    if tokens.len() == 1 && tokens[0].eq_ignore_ascii_case("all") {
        return Ok(vec![]);
    }
    if tokens.is_empty() {
        return Err("(empty)".into());
    }
    let mut criteria = Vec::new();
    let mut tokens = tokens.into_iter();
    while let Some(key) = tokens.next() {
        let key = key.to_ascii_lowercase();
        match key.trim_start_matches('!') {
            "host" | "originalhost" | "user" | "localuser" => {
                let patterns = tokens.next().ok_or_else(|| key.clone())?;
                criteria.push((key, patterns.split(',').map(str::to_owned).collect()));
            }
            _ => return Err(key),
        }
    }
    Ok(criteria)
}

fn matches_patterns(patterns: &[String], value: &str, fold_case: bool) -> bool {
    let mut positive = false;
    for pattern in patterns {
        let (negated, pattern) = pattern
            .strip_prefix('!')
            .map(|p| (true, p))
            .unwrap_or((false, pattern.as_str()));
        if wildcard_match(pattern, value, fold_case) {
            if negated {
                return false;
            }
            positive = true;
        }
    }
    positive
}

fn evaluate<'a>(
    nodes: &'a [Directive],
    alias: &str,
    default_user: &str,
    opts: &mut HostOptions,
    declared_in: &mut Option<&'a Path>,
) -> Result<()> {
    let mut active = true;
    for node in nodes {
        match node {
            Directive::Host(pats, path) => {
                active = matches_patterns(pats, alias, true);
                if active && pats.iter().any(|p| p.eq_ignore_ascii_case(alias)) {
                    declared_in.get_or_insert(path);
                }
            }
            Directive::Match(criteria) => {
                let local = current_username().unwrap_or_default();
                active = criteria.iter().all(|(key, pats)| {
                    let (v, fold_case) = match key.trim_start_matches('!') {
                        "host" => (opts.hostname.as_deref().unwrap_or(alias), true),
                        "originalhost" => (alias, true),
                        "user" => (opts.username.as_deref().unwrap_or(default_user), false),
                        _ => (local.as_str(), false),
                    };
                    matches_patterns(pats, v, fold_case) != key.starts_with('!')
                });
            }
            Directive::Inactive => active = false,
            Directive::Include(children) if active => {
                evaluate(children, alias, default_user, opts, declared_in)?
            }
            Directive::Option(k, v) if active => apply_option(opts, k, v)?,
            _ => {}
        }
    }
    Ok(())
}

impl SshConfigEntry {
    pub async fn read_user_config_async() -> Result<SshConfigPreview> {
        tokio::task::spawn_blocking(|| Configuration::read(&user_config_path()?)?.preview())
            .await
            .context("reading SSH config")?
    }
    pub fn read_from(path: impl AsRef<Path>) -> Result<Vec<Self>> {
        Ok(Configuration::read(path.as_ref())?.preview()?.entries)
    }
}

fn user_config_path() -> Result<PathBuf> {
    Ok(user_home_directory()
        .ok_or_else(|| anyhow!("no user home directory"))?
        .join(".ssh/config"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyJumpTarget {
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub identity_file: Option<PathBuf>,
    #[serde(skip)]
    session_binding: Option<SessionJumpBinding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionJumpBinding {
    configured_endpoint: String,
    username_override: Option<String>,
    only_explicit_hop: bool,
}

impl ProxyJumpTarget {
    /// Credentials saved against a user-entered endpoint stay with it after
    /// alias expansion, even if an implicit ProxyJump precedes that endpoint.
    pub fn authentication_for(
        &self,
        configured_first: &str,
        explicit: Option<&crate::RuntimeAuthentication>,
        target: &crate::RuntimeAuthentication,
    ) -> crate::RuntimeAuthentication {
        use crate::RuntimeAuthentication;
        let binding = self
            .session_binding
            .as_ref()
            .filter(|b| b.configured_endpoint == configured_first.trim());
        if binding.is_some()
            && let Some(auth) = explicit
        {
            return auth.clone();
        }
        // Older single-hop profiles without a separate jump authentication
        // explicitly inherit the target's method. Import saves any selected
        // IdentityFile as a jump override at profile creation instead.
        if binding.is_some_and(|b| b.only_explicit_hop) {
            return target.clone();
        }
        if let Some(path) = &self.identity_file {
            return RuntimeAuthentication::PrivateKey {
                private_key_path: path.clone(),
                certificate_path: None,
                passphrase: None,
            };
        }
        RuntimeAuthentication::Agent {
            identity_fingerprint: None,
        }
    }
}

pub async fn resolve_proxy_jump_async(
    value: &str,
    default_user: &str,
    first_user: Option<&str>,
) -> Result<Vec<ProxyJumpTarget>> {
    let default_user = default_user.to_owned();
    let first_user = first_user.map(str::to_owned);
    let value = value.to_owned();
    tokio::task::spawn_blocking(move || {
        let config = Configuration::read(&user_config_path()?)?;
        let mut route = Vec::new();
        config.route(
            &value,
            &default_user,
            first_user.as_deref(),
            &mut route,
            &mut HashSet::new(),
        )?;
        Ok(route)
    })
    .await
    .context("resolving SSH jump route")?
}

fn parse_jump_address(value: &str) -> Result<(String, Option<u16>)> {
    let (host, port) = if let Some(rest) = value.strip_prefix('[') {
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| anyhow!("invalid bracketed ProxyJump address"))?;
        (
            host,
            if tail.is_empty() {
                None
            } else {
                Some(
                    tail.strip_prefix(':')
                        .ok_or_else(|| anyhow!("invalid bracketed ProxyJump port"))?,
                )
            },
        )
    } else if value.matches(':').count() == 1 {
        let (host, p) = value.split_once(':').unwrap();
        (host, Some(p))
    } else {
        (value, None)
    };
    if host.is_empty() {
        anyhow::bail!("empty ProxyJump host");
    }
    let port = port
        .map(str::parse::<u16>)
        .transpose()
        .context("invalid ProxyJump port")?;
    if port == Some(0) {
        anyhow::bail!("invalid ProxyJump port 0");
    }
    Ok((host.to_owned(), port))
}
/// The one true home-directory probe; the Tauri layer and every xsh-ssh
/// module use this so USERPROFILE/HOME fallbacks cannot drift apart.
pub fn user_home_directory() -> Option<PathBuf> {
    env::home_dir()
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| {
            env::var_os("HOME")
                .filter(|p| !p.is_empty())
                .map(PathBuf::from)
        })
}

fn split_directive(line: &str) -> Option<(&str, &str)> {
    let separator = line.find(|character: char| character.is_whitespace() || character == '=')?;
    let key = line[..separator].trim();
    let value = line[separator + 1..]
        .trim_start_matches(|character: char| character.is_whitespace() || character == '=')
        .trim();
    (!key.is_empty() && !value.is_empty()).then_some((key, value))
}

fn apply_option(options: &mut HostOptions, key: &str, raw_value: &str) -> Result<()> {
    let value = tokenize(raw_value).into_iter().next().unwrap_or_default();
    if value.is_empty() {
        return Ok(());
    }
    match key.to_ascii_lowercase().as_str() {
        "hostname" => {
            options.hostname.get_or_insert(value);
        }
        "user" => {
            options.username.get_or_insert(value);
        }
        "identityfile" => {
            let path = expand_path(&value);
            if !options.identity_files.contains(&path) {
                options.identity_files.push(path);
            }
        }
        key @ ("proxyjump" | "proxycommand") if options.proxy.is_none() => {
            // OpenSSH uses the first of ProxyCommand and ProxyJump. Commands
            // are never executed or included in the preview (they may contain secrets).
            options.proxy = Some(
                if value.eq_ignore_ascii_case("none") && tokenize(raw_value).len() == 1 {
                    ProxySetting::Direct
                } else if key == "proxyjump" {
                    ProxySetting::Jump(value)
                } else {
                    ProxySetting::Command
                },
            );
        }
        "port" if options.port.is_none() => {
            if let Ok(port) = value.parse::<u16>() {
                options.port = Some(port);
            }
        }
        _ => {}
    }
    Ok(())
}

fn current_username() -> Option<String> {
    #[cfg(windows)]
    {
        env::var("USERNAME").ok()
    }
    #[cfg(not(windows))]
    {
        env::var("USER").ok()
    }
}

fn expand_path(value: &str) -> PathBuf {
    if value == "~" {
        return user_home_directory().unwrap_or_else(|| PathBuf::from(value));
    }
    let rest = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"));
    if let Some(rest) = rest
        && let Some(home) = user_home_directory()
    {
        return home.join(rest);
    }
    PathBuf::from(value)
}

fn tokenize(value: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    for ch in value.chars() {
        if escaped {
            if ch.is_whitespace() || ch == '\\' || ch == '\'' || ch == '"' {
                current.push(ch);
            } else {
                current.push('\\');
                current.push(ch);
            }
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch == '#' && current.is_empty() {
            break;
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if escaped {
        current.push('\\');
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn resolve_include_paths(value: &str, base_directory: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for raw_pattern in tokenize(value) {
        let path = expand_path(&raw_pattern);
        let mut matches = vec![base_directory.to_owned()];
        for component in path.components() {
            let name = component.as_os_str();
            if let Some(text) = name.to_str().filter(|s| s.contains(['*', '?', '['])) {
                // Glob each path component separately. OpenSSH's ** is an
                // ordinary wildcard, and wildcard directories are supported.
                let mut simple = String::new();
                for ch in text.chars() {
                    if ch != '*' || !simple.ends_with('*') {
                        simple.push(ch);
                    }
                }
                let pattern = Pattern::new(&simple)
                    .with_context(|| format!("invalid SSH config Include pattern {text}"))?;
                let mut expanded = Vec::new();
                for directory in matches.into_iter().filter(|dir| dir.is_dir()) {
                    for entry in fs::read_dir(&directory).with_context(|| {
                        format!("reading SSH config directory {}", directory.display())
                    })? {
                        let entry = entry?;
                        let options = MatchOptions {
                            case_sensitive: !cfg!(windows),
                            require_literal_separator: true,
                            require_literal_leading_dot: true,
                        };
                        if entry
                            .file_name()
                            .to_str()
                            .is_some_and(|s| pattern.matches_with(s, options))
                        {
                            expanded.push(entry.path());
                        }
                    }
                }
                matches = expanded;
            } else {
                for candidate in &mut matches {
                    candidate.push(name);
                }
            }
        }
        matches.retain(|p| p.is_file());
        matches.sort();
        paths.extend(matches);
    }
    Ok(paths)
}

fn has_pattern_syntax(value: &str) -> bool {
    value.contains('*') || value.contains('?') || value.contains('!')
}

fn wildcard_match(pattern: &str, value: &str, fold_case: bool) -> bool {
    let (p, v): (Vec<char>, Vec<char>) = (pattern.chars().collect(), value.chars().collect());
    let mut dp = vec![vec![false; v.len() + 1]; p.len() + 1];
    dp[0][0] = true;
    for i in 1..=p.len() {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        }
    }
    for i in 1..=p.len() {
        for j in 1..=v.len() {
            dp[i][j] = match p[i - 1] {
                '*' => dp[i - 1][j] || dp[i][j - 1],
                '?' => dp[i - 1][j - 1],
                ch => {
                    dp[i - 1][j - 1]
                        && (ch == v[j - 1] || (fold_case && ch.eq_ignore_ascii_case(&v[j - 1])))
                }
            };
        }
    }
    dp[p.len()][v.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn parses_aliases_and_inherits_wildcard_defaults() {
        let path = temp_config_path();
        fs::write(
            &path,
            r#"
            Host *
              Port 2222
              IdentityFile ~/.ssh/id_ed25519
            Host app prod
              HostName 10.0.0.8
              User deploy
              Port 2200
              ProxyJump bastion
            Host ignored*
              HostName no.example
        "#,
        )
        .unwrap();
        let entries = SshConfigEntry::read_from(&path).unwrap();
        let app = entries.iter().find(|entry| entry.alias == "app").unwrap();
        assert_eq!(app.hostname, "10.0.0.8");
        assert_eq!(app.username, "deploy");
        assert_eq!(
            app.port, 2222,
            "first OpenSSH value wins across matching blocks"
        );
        assert!(app.identity_file.is_some());
        assert_eq!(app.proxy_jump.as_deref(), Some("bastion"));
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.alias == "ignored*")
                .count(),
            0
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn supports_bom_equals_syntax_and_negative_patterns() {
        let path = temp_config_path();
        fs::write(
            &path,
            "\u{feff}Host *\n User=demo\nHost !blocked *\n Port=50001\nHost allowed\n HostName=203.0.113.40\nHost blocked\n HostName=blocked.example\n",
        )
        .unwrap();
        let entries = SshConfigEntry::read_from(&path).unwrap();
        let allowed = entries
            .iter()
            .find(|entry| entry.alias == "allowed")
            .unwrap();
        assert_eq!(allowed.port, 50001);
        assert_eq!(allowed.hostname, "203.0.113.40");
        let blocked = entries
            .iter()
            .find(|entry| entry.alias == "blocked")
            .unwrap();
        assert_eq!(blocked.port, 22);
        assert_eq!(blocked.hostname, "blocked.example");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn ignores_password_like_directives_and_handles_quotes() {
        let path = temp_config_path();
        fs::write(
            &path,
            "Host test\n HostName \"host.example\"\n User demo\n SetEnv PASSWORD=secret\n",
        )
        .unwrap();
        let entries = SshConfigEntry::read_from(&path).unwrap();
        assert_eq!(entries[0].hostname, "host.example");
        assert_eq!(entries[0].alias, "test");
        assert!(!entries[0].hostname.contains("secret"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn resolves_relative_include_wildcards_and_multiple_identity_files() {
        let directory = temp_config_directory();
        let includes = directory.join("conf.d");
        fs::create_dir_all(&includes).unwrap();
        let config = directory.join("config");
        fs::write(
            &config,
            "Include conf.d/*.conf\nHost app\n HostName app.example\n IdentityFile ~/.ssh/id_app\n",
        )
        .unwrap();
        fs::write(
            includes.join("00-defaults.conf"),
            "Host *\n User deploy\n IdentityFile ~/.ssh/id_default\n",
        )
        .unwrap();

        let entries = SshConfigEntry::read_from(&config).unwrap();
        let app = entries.iter().find(|entry| entry.alias == "app").unwrap();
        assert_eq!(app.hostname, "app.example");
        assert_eq!(app.username, "deploy");
        assert_eq!(app.identity_files.len(), 2);
        assert_eq!(app.identity_file.as_ref(), app.identity_files.first());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn preview_distinguishes_missing_and_empty_user_files() {
        let path = temp_config_path();
        let missing = Configuration::read(&path).unwrap().preview().unwrap();
        assert_eq!(missing.source_path, path);
        assert!(!missing.exists);
        fs::write(&path, "Host *\n User service\n").unwrap();
        let empty = Configuration::read(&path).unwrap().preview().unwrap();
        assert_eq!(empty.source_path, path);
        assert!(empty.exists);
        assert!(empty.entries.is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn includes_directory_globs_in_lexical_order_and_keeps_the_source_path() {
        let dir = temp_config_directory();
        let config = dir.join("config");
        let hosts = dir.join("office keys");
        let first = hosts.join("a/02-host.conf");
        for group in ["z", ".hidden", "a"] {
            let group_dir = hosts.join(group);
            fs::create_dir_all(&group_dir).unwrap();
            fs::write(
                group_dir.join("02-host.conf"),
                format!("Host work\n User {group}\n"),
            )
            .unwrap();
            fs::write(group_dir.join("ignore.txt"), "Host excluded\n").unwrap();
        }
        fs::write(dir.join("inactive"), "Host work\n User wrong\n").unwrap();
        fs::write(&config, "Host unrelated-*\n Include inactive\nHost *\n Include \"office keys/*/[0-9]?-*.conf\"\n").unwrap();
        let preview = Configuration::read(&config).unwrap().preview().unwrap();
        assert_eq!(preview.entries.len(), 1);
        let entry = &preview.entries[0];
        assert_eq!(entry.source_path, first);
        assert_eq!(entry.username, "a");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn proxy_command_and_proxy_jump_compete_in_order_for_targets_and_hops() {
        let path = temp_config_path();
        fs::write(&path, "Host gateway\n ProxyCommand private-tool secret\nHost blocked\n ProxyJump gateway\nHost bypass\n ProxyCommand none\n ProxyJump gateway\nHost jump-first\n ProxyJump edge\n ProxyCommand private-tool secret\nHost edge\n HostName edge.local\n").unwrap();
        let entries = SshConfigEntry::read_from(&path).unwrap();
        let get = |name| entries.iter().find(|e| e.alias == name).unwrap();
        for alias in ["gateway", "blocked"] {
            let error = get(alias).route_error.as_ref().unwrap();
            assert!(error.contains("ProxyCommand"));
            assert!(!error.contains("secret"));
        }
        assert!(get("bypass").proxy_jump.is_none());
        assert!(get("bypass").route_error.is_none());
        assert_eq!(get("jump-first").proxy_route[0].host, "edge.local");
        fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn preserves_quoted_windows_identity_paths_and_expands_tilde_backslashes() {
        let path = temp_config_path();
        fs::write(
            &path,
            r#"Host windows
  IdentityFile "C:\Users\Example User\.ssh\work"
  IdentityFile ~\.ssh\backup
"#,
        )
        .unwrap();
        let entry = SshConfigEntry::read_from(&path).unwrap().remove(0);
        assert_eq!(
            entry.identity_files,
            [
                PathBuf::from(r"C:\Users\Example User\.ssh\work"),
                user_home_directory().unwrap().join(r".ssh\backup"),
            ]
        );
        fs::remove_file(path).unwrap();
    }

    fn temp_config_path() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "xsh-ssh-config-{}-{timestamp}-{counter}",
            std::process::id()
        ))
    }

    fn temp_config_directory() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(10_000);
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "xsh-ssh-config-directory-{}-{timestamp}-{counter}",
            std::process::id()
        ))
    }
    #[test]
    fn parses_proxy_jump_addresses() {
        let mut route = Vec::new();
        Configuration::default()
            .route(
                "ops@bastion:2200,[2001:db8::1]:2222",
                "session-user",
                None,
                &mut route,
                &mut HashSet::new(),
            )
            .unwrap();
        assert_eq!(route[0].username.as_deref(), Some("ops"));
        assert_eq!(route[0].port, 2200);
        assert_eq!(route[1].host, "2001:db8::1");
        assert_eq!(route[1].port, 2222);
        assert!(
            Configuration::default()
                .route("a,b,a", "", None, &mut vec![], &mut HashSet::new())
                .is_err()
        );
    }

    #[test]
    fn jump_username_distinguishes_declared_alias_from_bare_host() {
        let path = temp_config_path();
        fs::write(&path, "Host gateway\n HostName gateway.test\n IdentityFile /keys/%r\nHost gateway-with-user\n User configured\nHost hidden !hidden\n HostName ignored.test\n").unwrap();
        let config = Configuration::read(&path).unwrap();
        fs::remove_file(path).unwrap();
        let target = "target-user";
        let local = current_username()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| target.into());
        for (spec, override_user, expected) in [
            ("gateWAY", None, local.as_str()),
            ("bare.test", None, target),
            ("hidden", None, target),
            ("gateway-with-user", None, "configured"),
            ("explicit@gateway", None, "explicit"),
            ("explicit@gateway", Some("override"), "override"),
        ] {
            let mut hops = Vec::new();
            config
                .route(spec, target, override_user, &mut hops, &mut HashSet::new())
                .unwrap();
            assert_eq!(hops[0].username.as_deref(), Some(expected), "{spec}");
            if hops[0].host == "gateway.test" {
                assert_eq!(
                    hops[0].identity_file.as_deref(),
                    Some(Path::new("/keys").join(expected).as_path())
                );
            }
        }
    }

    #[test]
    fn match_scopes_respect_order_patterns_conditional_includes_and_refresh() {
        let dir = temp_config_directory();
        fs::create_dir_all(dir.join("conf.d")).unwrap();
        let path = dir.join("config");
        let first = dir.join("conf.d/10-settings.conf");
        fs::write(&first, "Port 2201\nHost private-only\n User wrong\n").unwrap();
        fs::write(
            &path,
            r#"
Host app
    HostName live.example
Match originalhost app,!qa* host *.example
    User deploy
Match originalhost app user deploy
    IdentityFile ~/.ssh/%r-%h-%p.key
Host app
    Include conf.d/*.conf
    ProxyJump edge,ops@inner:2223
Match exec "do-not-run"
    Include config
    ProxyJump forbidden
    IdentityFile unsafe
Host qa
    HostName staging.example
Host edge
    HostName gw.example
    User entry
    Port 2200
    IdentityFile ~/.ssh/edge
Host inner
    HostName internal.example
    User default-in-config
"#,
        )
        .unwrap();
        let preview = Configuration::read(&path).unwrap().preview().unwrap();
        assert_eq!(preview.warnings.len(), 1);
        assert!(preview.warnings[0].contains("Match exec"));
        assert!(!preview.entries.iter().any(|e| e.alias == "private-only"));
        let app = preview.entries.iter().find(|e| e.alias == "app").unwrap();
        assert_eq!(app.username, "deploy");
        assert_eq!(app.port, 2201);
        assert_eq!(app.identity_files.len(), 1);
        assert!(app.identity_files[0].ends_with("deploy-live.example-2201.key"));
        assert_eq!(app.proxy_route.len(), 2);
        assert_eq!(
            (&app.proxy_route[0].host, app.proxy_route[0].port),
            (&"gw.example".to_string(), 2200)
        );
        assert_eq!(app.proxy_route[1].username.as_deref(), Some("ops"));
        assert_eq!(app.proxy_route[1].port, 2223);
        assert!(
            app.proxy_route[0]
                .identity_file
                .as_ref()
                .unwrap()
                .ends_with("edge")
        );
        let qa = preview.entries.iter().find(|e| e.alias == "qa").unwrap();
        assert_eq!(qa.port, 22);
        assert!(qa.identity_files.is_empty());
        fs::write(&first, "Port 2222\n").unwrap();
        assert_eq!(SshConfigEntry::read_from(&path).unwrap()[0].port, 2222);
        fs::write(dir.join("conf.d/00-override.conf"), "Port 2209\n").unwrap();
        assert_eq!(SshConfigEntry::read_from(&path).unwrap()[0].port, 2209);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn expanding_a_jump_alias_binds_secrets_to_the_configured_endpoint() {
        use crate::RuntimeAuthentication;
        let path = temp_config_path();
        fs::write(&path, "Host bastion\n HostName main-gw.test\n ProxyJump edge\nHost edge\n HostName edge.test\n User edge-user\n ProxyJump outer\n IdentityFile /keys/edge\nHost outer\n HostName outer.test\n User outer-user\n").unwrap();
        let config = Configuration::read(&path).unwrap();
        let target = RuntimeAuthentication::Password("target-only".to_string().into());
        let bastion = RuntimeAuthentication::Password("bastion-only".to_string().into());
        for spec in ["bastion", "bastion,next"] {
            let mut route = Vec::new();
            config
                .route(
                    spec,
                    "target-user",
                    Some("bastion-user"),
                    &mut route,
                    &mut HashSet::new(),
                )
                .unwrap();
            let endpoints: Vec<_> = route
                .iter()
                .map(|hop| (hop.host.as_str(), hop.username.as_deref()))
                .collect();
            assert_eq!(
                &endpoints[..3],
                &[
                    ("outer.test", Some("outer-user")),
                    ("edge.test", Some("edge-user")),
                    ("main-gw.test", Some("bastion-user"))
                ]
            );
            for explicit in [None, Some(&bastion)] {
                let credential =
                    |index: usize| route[index].authentication_for("bastion", explicit, &target);
                assert!(matches!(credential(0), RuntimeAuthentication::Agent { .. }));
                assert!(
                    matches!(credential(1),RuntimeAuthentication::PrivateKey{private_key_path,..} if private_key_path==Path::new("/keys/edge"))
                );
                if explicit.is_some() {
                    assert!(
                        matches!(credential(2),RuntimeAuthentication::Password(p) if p.as_str()=="bastion-only")
                    );
                } else if spec == "bastion" {
                    assert!(
                        matches!(credential(2),RuntimeAuthentication::Password(p) if p.as_str()=="target-only")
                    );
                } else {
                    assert!(matches!(credential(2), RuntimeAuthentication::Agent { .. }));
                }
                if spec.contains(',') {
                    assert!(matches!(credential(3), RuntimeAuthentication::Agent { .. }));
                }
            }
            assert!(matches!(
                route[2].authentication_for("outer", Some(&bastion), &target),
                RuntimeAuthentication::Agent { .. }
            ));
        }
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn single_jump_inherits_saved_auth_while_import_explicitly_selects_its_key() {
        use crate::RuntimeAuthentication;
        let path = temp_config_path();
        fs::write(&path,"Host app\n ProxyJump bastion\nHost bastion\n HostName gateway.test\n ProxyJump edge\n IdentityFile /keys/gateway\nHost edge\n IdentityFile /keys/edge\n").unwrap();
        let preview = Configuration::read(&path).unwrap().preview().unwrap();
        let app = preview.entries.iter().find(|e| e.alias == "app").unwrap();
        assert_eq!(
            app.configured_jump_identity_file.as_deref(),
            Some(Path::new("/keys/gateway"))
        );
        let imported = RuntimeAuthentication::PrivateKey {
            private_key_path: app.configured_jump_identity_file.clone().unwrap(),
            certificate_path: None,
            passphrase: None,
        };
        let inherited = RuntimeAuthentication::Password("saved-target-password".to_owned().into());
        let outer = &app.proxy_route[0];
        let configured = &app.proxy_route[1];
        for explicit in [None, Some(&imported)] {
            assert!(
                matches!(outer.authentication_for("bastion",explicit,&inherited),
                RuntimeAuthentication::PrivateKey{private_key_path,..} if private_key_path==Path::new("/keys/edge"))
            );
        }
        assert!(
            matches!(configured.authentication_for("bastion",None,&inherited), RuntimeAuthentication::Password(p) if p.as_str()=="saved-target-password")
        );
        assert!(
            matches!(configured.authentication_for("bastion",Some(&imported),&inherited),
            RuntimeAuthentication::PrivateKey{private_key_path,..} if private_key_path==Path::new("/keys/gateway"))
        );
        fs::remove_file(path).unwrap();
    }
}
