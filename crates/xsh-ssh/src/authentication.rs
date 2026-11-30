use crate::{RuntimeAuthentication, connect_agent};
use anyhow::{Context, Result, anyhow, bail};
use russh::MethodKind;
use russh::client::{self, AuthResult, KeyboardInteractiveAuthResponse};
use russh::keys::agent::AgentIdentity;
use russh::keys::{
    Certificate, HashAlg, PrivateKeyWithHashAlg, load_secret_key, ssh_key::certificate::CertType,
};
use std::{future::Future, path::PathBuf, sync::Arc};
use uuid::Uuid;
use xsh_domain::{AuthChallenge, AuthPrompt};

pub trait AuthPrompter: Send {
    fn respond(
        &mut self,
        challenge: AuthChallenge,
    ) -> impl Future<Output = Result<Vec<String>>> + Send;
}

pub(crate) fn certificate_time(seconds: u64) -> String {
    if seconds == u64::MAX {
        return "无期限".into();
    }
    i64::try_from(seconds)
        .ok()
        .and_then(|s| chrono::DateTime::from_timestamp(s, 0))
        .map(|date| date.to_rfc3339())
        .unwrap_or_else(|| seconds.to_string())
}

pub(crate) fn identity_id(identity: &AgentIdentity) -> Result<String> {
    match identity {
        AgentIdentity::Certificate { certificate, .. } => {
            let digest = HashAlg::Sha256.digest(&certificate.to_bytes()?);
            let bytes = digest
                .try_into()
                .map_err(|_| anyhow!("无效的 SHA-256 指纹长度"))?;
            Ok(format!(
                "cert:{}",
                russh::keys::ssh_key::Fingerprint::Sha256(bytes)
            ))
        }
        AgentIdentity::PublicKey { key, .. } => Ok(key.fingerprint(HashAlg::Sha256).to_string()),
    }
}

fn validate_user_cert(cert: &Certificate, now: u64) -> Result<()> {
    if cert.cert_type() != CertType::User {
        bail!("请选择 SSH 用户证书");
    }
    if now < cert.valid_after() || now >= cert.valid_before() {
        bail!(
            "SSH 用户证书超出有效期（{} 至 {}，principals: {}）",
            certificate_time(cert.valid_after()),
            certificate_time(cert.valid_before()),
            cert.valid_principals().join(", ")
        );
    }
    Ok(())
}

fn load_key(
    path: PathBuf,
    certificate_path: Option<PathBuf>,
    passphrase: Option<zeroize::Zeroizing<String>>,
) -> Result<(russh::keys::PrivateKey, Option<Certificate>)> {
    let key = load_secret_key(&path, passphrase.as_deref().map(String::as_str))
        .context("无法读取或解密 OpenSSH 私钥")?;
    let sibling = PathBuf::from({
        let mut name = path.into_os_string();
        name.push("-cert.pub");
        name
    });
    let path = match certificate_path {
        Some(path) => path,
        None if sibling.try_exists()? => sibling,
        None => return Ok((key, None)),
    };
    let cert = Certificate::read_file(&path)
        .with_context(|| format!("无法读取 SSH 用户证书 {}", path.display()))?;
    if key.public_key().key_data() != cert.public_key() {
        bail!("SSH 用户证书与所选私钥不匹配");
    }
    validate_user_cert(&cert, chrono::Utc::now().timestamp() as u64)?;
    Ok((key, Some(cert)))
}

async fn agent_auth<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    selected: Option<&str>,
) -> Result<AuthResult> {
    authenticate_agent_identities(session, user, selected, connect_agent().await?).await
}

fn select_agent_identities(
    mut identities: Vec<AgentIdentity>,
    selected: Option<&str>,
) -> Result<Vec<AgentIdentity>> {
    let Some(wanted) = selected else {
        identities.sort_by_key(|id| matches!(id, AgentIdentity::PublicKey { .. }));
        return Ok(identities);
    };
    let mut exact = Vec::new();
    let mut legacy = Vec::new();
    for identity in identities {
        if identity_id(&identity)? == wanted {
            exact.push(identity);
        } else if identity
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string()
            == wanted
        {
            // Older versions persisted only the subject key's fingerprint, even for certificates.
            legacy.push(identity);
        }
    }
    Ok(if exact.is_empty() { legacy } else { exact })
}

async fn authenticate_agent_identities<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    selected: Option<&str>,
    mut agent: crate::DynamicAgentClient,
) -> Result<AuthResult> {
    let identities = agent
        .request_identities()
        .await
        .context("无法读取 SSH Agent 身份列表")?;
    let hash = session.best_supported_rsa_hash().await?.flatten();
    let mut last_failure = None;
    let mut invalid_cert = None;
    for identity in select_agent_identities(identities, selected)? {
        let result = match identity {
            AgentIdentity::Certificate { certificate, .. } => {
                if let Err(error) =
                    validate_user_cert(&certificate, chrono::Utc::now().timestamp() as u64)
                {
                    invalid_cert = Some(error);
                    continue;
                }
                session
                    .authenticate_certificate_with(user, certificate, hash, &mut agent)
                    .await?
            }
            AgentIdentity::PublicKey { key, .. } => {
                session
                    .authenticate_publickey_with(user, key, hash, &mut agent)
                    .await?
            }
        };
        if matches!(
            result,
            AuthResult::Success
                | AuthResult::Failure {
                    partial_success: true,
                    ..
                }
        ) {
            return Ok(result);
        }
        last_failure = Some(result);
    }
    last_failure
        .ok_or_else(|| invalid_cert.unwrap_or_else(|| anyhow!("SSH Agent 中没有匹配的可用身份")))
}

async fn interactive<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    endpoint: &str,
    prompter: &mut impl AuthPrompter,
) -> Result<AuthResult> {
    let mut reply = session
        .authenticate_keyboard_interactive_start(user, None)
        .await?;
    for _ in 0..32 {
        match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(AuthResult::Success),
            KeyboardInteractiveAuthResponse::Failure {
                remaining_methods,
                partial_success,
            } => {
                return Ok(AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                });
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let count = prompts.len();
                let answers = if count == 0 && instructions.is_empty() && name.is_empty() {
                    Vec::new()
                } else {
                    prompter
                        .respond(AuthChallenge {
                            challenge_id: Uuid::new_v4(),
                            endpoint: endpoint.into(),
                            name,
                            instructions,
                            prompts: prompts
                                .into_iter()
                                .map(|p| AuthPrompt {
                                    prompt: p.prompt,
                                    echo: p.echo,
                                })
                                .collect(),
                        })
                        .await?
                };
                if answers.len() != count {
                    bail!("认证响应数与服务器提示不一致");
                }
                reply = session
                    .authenticate_keyboard_interactive_respond(answers)
                    .await?;
            }
        }
    }
    bail!("服务器交互式认证轮数超过限制")
}

pub async fn authenticate<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    host: &str,
    method: RuntimeAuthentication,
    prompter: &mut impl AuthPrompter,
) -> Result<()> {
    let endpoint = format!("{user}@{host}");
    let password_fallback = matches!(method, RuntimeAuthentication::Password(_));
    let result = match method {
        RuntimeAuthentication::KeyboardInteractive => {
            interactive(session, user, &endpoint, prompter).await?
        }
        RuntimeAuthentication::Password(password) => {
            session
                .authenticate_password(user, password.as_str())
                .await?
        }
        RuntimeAuthentication::PrivateKey {
            private_key_path,
            certificate_path,
            passphrase,
        } => {
            let (key, cert) = tokio::task::spawn_blocking(move || {
                load_key(private_key_path, certificate_path, passphrase)
            })
            .await??;
            if let Some(cert) = cert {
                session
                    .authenticate_openssh_cert(user, Arc::new(key), cert)
                    .await?
            } else {
                let hash = session.best_supported_rsa_hash().await?.flatten();
                session
                    .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                    .await?
            }
        }
        RuntimeAuthentication::Agent {
            identity_fingerprint,
        } => agent_auth(session, user, identity_fingerprint.as_deref()).await?,
    };
    complete_authentication(
        session,
        user,
        &endpoint,
        result,
        password_fallback,
        prompter,
    )
    .await
}

async fn complete_authentication<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    endpoint: &str,
    mut result: AuthResult,
    password_fallback: bool,
    prompter: &mut impl AuthPrompter,
) -> Result<()> {
    for step in 0..8 {
        match result {
            AuthResult::Success => return Ok(()),
            AuthResult::Failure {
                ref remaining_methods,
                partial_success,
            } => {
                if (partial_success || (password_fallback && step == 0))
                    && remaining_methods.contains(&MethodKind::KeyboardInteractive)
                {
                    result = interactive(session, user, endpoint, prompter).await?;
                } else if partial_success && remaining_methods.contains(&MethodKind::Password) {
                    let mut answers = prompter
                        .respond(AuthChallenge {
                            challenge_id: Uuid::new_v4(),
                            endpoint: endpoint.to_owned(),
                            name: String::new(),
                            instructions: String::new(),
                            prompts: vec![AuthPrompt {
                                prompt: "SSH 密码".into(),
                                echo: false,
                            }],
                        })
                        .await?;
                    if answers.len() != 1 {
                        bail!("需要一个密码响应");
                    }
                    result = session
                        .authenticate_password(user, answers.remove(0))
                        .await?;
                } else {
                    bail!("SSH 服务器拒绝了当前认证方式（剩余方式：{remaining_methods:?}）");
                }
            }
        }
    }
    bail!("SSH 认证步骤超过限制")
}
#[cfg(test)]
mod tests {
    use super::*;
    use russh::{
        keys::{
            PrivateKey, PublicKey,
            ssh_key::{
                LineEnding,
                certificate::Builder,
                private::{Ed25519Keypair, KeypairData},
            },
        },
        server,
    };
    use std::{borrow::Cow, time::Duration};

    fn key(byte: u8) -> PrivateKey {
        PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[byte; 32])),
            "xsh fixture",
        )
        .unwrap()
    }
    fn cert(user_key: &PrivateKey, start: u64, end: u64) -> Certificate {
        let mut builder = Builder::new(vec![1; 32], user_key.public_key(), start, end).unwrap();
        builder.key_id("fixture").unwrap();
        builder.valid_principal("developer").unwrap();
        builder.sign(&key(3)).unwrap()
    }

    struct Client;
    impl client::Handler for Client {
        type Error = russh::Error;
        async fn check_server_key(&mut self, actual: &PublicKey) -> Result<bool, Self::Error> {
            Ok(actual.key_data() == key(1).public_key().key_data())
        }
    }

    struct Server {
        require_cert: bool,
        first_factor: bool,
    }
    impl server::Handler for Server {
        type Error = russh::Error;
        async fn auth_publickey_offered(
            &mut self,
            _: &str,
            _: &PublicKey,
        ) -> Result<server::Auth, Self::Error> {
            Ok(server::Auth::Accept)
        }
        async fn auth_openssh_certificate(
            &mut self,
            _: &str,
            cert: &Certificate,
        ) -> Result<server::Auth, Self::Error> {
            assert_eq!(cert.signature_key(), key(3).public_key().key_data());
            Ok(server::Auth::Accept)
        }
        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _: &str,
            _: &str,
            response: Option<server::Response<'a>>,
        ) -> Result<server::Auth, Self::Error> {
            if self.require_cert && !self.first_factor {
                return Ok(server::Auth::reject());
            }
            if let Some(mut answers) = response {
                return Ok(
                    if answers
                        .next()
                        .is_some_and(|answer| answer.as_ref() == b"123456")
                    {
                        server::Auth::Accept
                    } else {
                        server::Auth::reject()
                    },
                );
            }
            Ok(server::Auth::Partial {
                name: "Second factor".into(),
                instructions: "Enter your OTP".into(),
                prompts: Cow::Owned(vec![("Verification code".into(), false)]),
            })
        }
    }

    struct Prompter {
        cancel: bool,
        count: usize,
    }
    impl AuthPrompter for Prompter {
        async fn respond(&mut self, challenge: AuthChallenge) -> Result<Vec<String>> {
            self.count += 1;
            assert_eq!(challenge.endpoint, "fixture@target");
            assert_eq!(challenge.instructions, "Enter your OTP");
            assert!(!challenge.prompts[0].echo);
            if self.cancel {
                bail!("cancelled from UI");
            }
            Ok(vec!["123456".into()])
        }
    }

    async fn test_connection(
        require_cert: bool,
    ) -> Result<(
        client::Handle<Client>,
        tokio::task::JoinHandle<Result<(), russh::Error>>,
    )> {
        let (client_io, server_io) = tokio::io::duplex(131072);
        let config = server::Config {
            keys: vec![key(1)],
            auth_rejection_time: Duration::ZERO,
            ..Default::default()
        };
        let server = tokio::spawn(async move {
            server::run_stream(
                Arc::new(config),
                server_io,
                Server {
                    require_cert,
                    first_factor: false,
                },
            )
            .await
            .unwrap()
            .await
        });
        let client =
            client::connect_stream(Arc::new(client::Config::default()), client_io, Client).await?;
        Ok((client, server))
    }

    async fn exchange(
        method: Option<RuntimeAuthentication>,
        require_cert: bool,
        cancel: bool,
    ) -> Result<()> {
        let (mut client, server) = test_connection(require_cert).await?;
        let mut prompter = Prompter { cancel, count: 0 };
        let result = tokio::time::timeout(Duration::from_secs(10), async {
            match method {
                Some(method) => {
                    authenticate(&mut client, "fixture", "target", method, &mut prompter).await
                }
                None => {
                    complete_authentication(
                        &mut client,
                        "fixture",
                        "fixture@target",
                        AuthResult::Failure {
                            remaining_methods: russh::MethodSet::from(
                                [MethodKind::KeyboardInteractive].as_slice(),
                            ),
                            partial_success: true,
                        },
                        false,
                        &mut prompter,
                    )
                    .await
                }
            }
        })
        .await?;
        server.abort();
        assert_eq!(
            prompter.count,
            if require_cert { 0 } else { 1 },
            "{result:?}"
        );
        result
    }

    #[tokio::test]
    async fn password_fallback_asks_for_hidden_otp_instead_of_reusing_saved_password() {
        exchange(
            Some(RuntimeAuthentication::Password(
                "fixture-password".to_string().into(),
            )),
            false,
            false,
        )
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn keyboard_interactive_can_cancel_without_a_saved_password() {
        assert!(
            exchange(
                Some(RuntimeAuthentication::KeyboardInteractive),
                false,
                true
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("cancelled")
        );
    }
    #[tokio::test]
    async fn partial_publickey_success_continues_with_the_servers_hidden_otp_challenge() {
        exchange(None, false, false).await.unwrap();
    }
    #[tokio::test]
    async fn file_certificate_is_presented_to_a_certificate_only_server() {
        let dir = std::env::temp_dir().join(format!("xsh-cert-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let private_key_path = dir.join("identity");
        let user_key = key(2);
        user_key
            .write_openssh_file(&private_key_path, LineEnding::LF)
            .unwrap();
        cert(&user_key, 0, u64::MAX)
            .write_file(&dir.join("identity-cert.pub"))
            .unwrap();
        let result = exchange(
            Some(RuntimeAuthentication::PrivateKey {
                private_key_path: private_key_path.clone(),
                certificate_path: None,
                passphrase: None,
            }),
            true,
            false,
        )
        .await;
        let mismatched = dir.join("alternate.pub");
        cert(&key(4), 0, u64::MAX).write_file(&mismatched).unwrap();
        let invalid = load_key(private_key_path, Some(mismatched), None).unwrap_err();
        std::fs::remove_dir_all(dir).unwrap();
        assert!(invalid.to_string().contains("不匹配"));
        result.unwrap();
    }

    #[tokio::test]
    async fn agent_receives_certificate_identity_for_signing() {
        use russh::keys::ssh_key::{Signature, SigningKey};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        fn field(out: &mut Vec<u8>, bytes: &[u8]) {
            out.extend((bytes.len() as u32).to_be_bytes());
            out.extend(bytes);
        }
        fn signature<K: SigningKey>(key: &K, data: &[u8]) -> Signature {
            key.try_sign(data).unwrap()
        }
        let (mut client, server) = test_connection(true).await.unwrap();
        let (sock, mut backend) = tokio::io::duplex(32768);
        let user = key(2);
        let cert = cert(&user, 0, u64::MAX);
        let selector = identity_id(&AgentIdentity::from(cert.clone())).unwrap();
        let agent = tokio::spawn(async move {
            let blob = cert.to_bytes().unwrap();
            assert_eq!(backend.read_u32().await.unwrap(), 1);
            assert_eq!(backend.read_u8().await.unwrap(), 11); // SSH2_AGENTC_REQUEST_IDENTITIES
            let mut identities = vec![12, 0, 0, 0, 1]; // SSH2_AGENT_IDENTITIES_ANSWER
            field(&mut identities, &blob);
            field(&mut identities, b"test certificate");
            backend.write_u32(identities.len() as u32).await.unwrap();
            backend.write_all(&identities).await.unwrap();
            let _packet_size = backend.read_u32().await.unwrap();
            assert_eq!(backend.read_u8().await.unwrap(), 13); // SSH2_AGENTC_SIGN_REQUEST
            let mut identity = vec![0; backend.read_u32().await.unwrap() as usize];
            backend.read_exact(&mut identity).await.unwrap();
            assert_eq!(identity, blob);
            let mut data = vec![0; backend.read_u32().await.unwrap() as usize];
            backend.read_exact(&mut data).await.unwrap();
            assert_eq!(backend.read_u32().await.unwrap(), 0);
            let mut encoded = Vec::new();
            field(&mut encoded, b"ssh-ed25519");
            field(&mut encoded, signature(&user, &data).as_bytes());
            let mut reply = vec![14]; // SSH2_AGENT_SIGN_RESPONSE
            field(&mut reply, &encoded);
            backend.write_u32(reply.len() as u32).await.unwrap();
            backend.write_all(&reply).await.unwrap();
        });
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            authenticate_agent_identities(
                &mut client,
                "fixture",
                Some(&selector),
                russh::keys::agent::client::AgentClient::connect(sock).dynamic(),
            ),
        )
        .await
        .unwrap();
        agent.await.unwrap();
        server.abort();
        assert!(result.unwrap().success());
    }

    #[test]
    fn same_key_id_and_subject_can_identify_distinct_certificates() {
        let user = key(2);
        let make = |serial, principal| {
            let mut builder = Builder::new(vec![1; 32], user.public_key(), 0, u64::MAX).unwrap();
            builder.key_id("same-id").unwrap();
            builder.serial(serial).unwrap();
            builder.valid_principal(principal).unwrap();
            AgentIdentity::from(builder.sign(&key(3)).unwrap())
        };
        let first = make(10, "alice");
        let other_serial = make(11, "alice");
        let other_principal = make(10, "bob");
        assert_ne!(
            identity_id(&first).unwrap(),
            identity_id(&other_serial).unwrap()
        );
        assert_ne!(
            identity_id(&first).unwrap(),
            identity_id(&other_principal).unwrap()
        );
        assert_eq!(
            identity_id(&AgentIdentity::from(user.public_key().clone())).unwrap(),
            user.public_key().fingerprint(HashAlg::Sha256).to_string()
        );
    }

    #[test]
    fn explicit_plain_identity_wins_over_a_certificate_with_the_same_subject() {
        let user = key(2);
        let raw = AgentIdentity::from(user.public_key().clone());
        let signed = AgentIdentity::from(cert(&user, 0, u64::MAX));
        let selected = identity_id(&raw).unwrap();
        let choices = select_agent_identities(vec![signed.clone(), raw], Some(&selected)).unwrap();
        assert!(matches!(&choices[..], [AgentIdentity::PublicKey { .. }]));
        let legacy = select_agent_identities(vec![signed], Some(&selected)).unwrap();
        assert!(matches!(&legacy[..], [AgentIdentity::Certificate { .. }]));
    }

    #[test]
    fn expired_certificate_identifies_its_principals_and_expiry() {
        let expired = cert(&key(2), 50, 100);
        let error = validate_user_cert(&expired, 100).unwrap_err().to_string();
        assert!(error.contains("developer"));
        assert!(error.contains("1970-01-01T00:01:40"));
    }
}
