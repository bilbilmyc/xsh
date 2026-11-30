use russh::{Channel, ChannelId, keys, server};
use russh_sftp::protocol::{StatusCode, Version};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::net::{TcpListener, TcpStream};
use xsh_domain::{
    AuthChallenge, ConnectionState, HostKeyApproval, HostKeyRole, KnownHost, TerminalEvent,
};
use xsh_sftp::{SftpConnectOptions, SftpManager, SftpManagerError};
use xsh_ssh::{ConnectOptions, RuntimeAuthentication, RuntimeJump, SshSessionManager};

struct NoPrompts;
impl xsh_ssh::authentication::AuthPrompter for NoPrompts {
    async fn respond(&mut self, _: AuthChallenge) -> anyhow::Result<Vec<String>> {
        anyhow::bail!("unexpected challenge")
    }
}
struct Subsystem;
impl russh_sftp::server::Handler for Subsystem {
    type Error = StatusCode;
    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }
    async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, StatusCode> {
        Ok(Version::new())
    }
}

struct Peer {
    user: &'static str,
    next: Option<(&'static str, u16)>,
    channel: Option<Channel<server::Msg>>,
}

impl server::Handler for Peer {
    type Error = russh::Error;
    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        Ok(if user == self.user && password == format!("key-{user}") {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if !self
            .next
            .is_some_and(|(name, p)| name == host && u32::from(p) == port)
        {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        let mut next = TcpStream::connect(("127.0.0.1", port as u16)).await?;
        reply.accept().await;
        tokio::spawn(async move {
            let _ = tokio::io::copy_bidirectional(&mut channel.into_stream(), &mut next).await;
        });
        Ok(())
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.next.is_some() {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
        } else {
            self.channel = Some(channel);
            reply.accept().await;
        }
        Ok(())
    }
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(russh::Pty, u32)],
        s: &mut server::Session,
    ) -> Result<(), Self::Error> {
        s.channel_success(channel)
    }
    async fn shell_request(
        &mut self,
        channel: ChannelId,
        s: &mut server::Session,
    ) -> Result<(), Self::Error> {
        s.channel_success(channel)?;
        s.data(channel, b"route-ready".to_vec())
    }
    async fn subsystem_request(
        &mut self,
        id: ChannelId,
        name: &str,
        s: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            return s.channel_failure(id);
        }
        let channel = self.channel.take().unwrap();
        s.channel_success(id)?;
        tokio::spawn(async move {
            russh_sftp::server::run(channel.into_stream(), Subsystem).await;
        });
        Ok(())
    }
}

struct Endpoint {
    host: &'static str,
    user: &'static str,
    port: u16,
    key: KnownHost,
}

impl Endpoint {
    async fn start(
        host: &'static str,
        user: &'static str,
        seed: u8,
        next: Option<&Endpoint>,
    ) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key: keys::PrivateKey =
            keys::ssh_key::private::Ed25519Keypair::from_seed(&[seed; 32]).into();
        let pk = key.public_key();
        let approval = HostKeyApproval {
            host: host.into(),
            port,
            role: HostKeyRole::Target,
            key_type: pk.algorithm().to_string(),
            public_key: pk.to_openssh().unwrap(),
            fingerprint: pk.fingerprint(keys::HashAlg::Sha256).to_string(),
        };
        let config = Arc::new(server::Config {
            keys: vec![key],
            auth_rejection_time: Duration::ZERO,
            ..Default::default()
        });
        let next = next.map(|e| (e.host, e.port));
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let config = Arc::clone(&config);
                tokio::spawn(async move {
                    if let Ok(s) = server::run_stream(
                        config,
                        tcp,
                        Peer {
                            user,
                            next,
                            channel: None,
                        },
                    )
                    .await
                    {
                        let _ = s.await;
                    }
                });
            }
        });
        Self {
            host,
            user,
            port,
            key: xsh_ssh::validate_host_key_approval(&approval).unwrap(),
        }
    }
    fn hop(&self) -> RuntimeJump {
        RuntimeJump {
            host: self.host.into(),
            username: self.user.into(),
            port: self.port,
            authentication: self.auth(),
            known_host: Some(self.key.clone()),
        }
    }
    fn auth(&self) -> RuntimeAuthentication {
        RuntimeAuthentication::Password(format!("key-{}", self.user).into())
    }
}

#[tokio::test]
async fn terminal_and_sftp_verify_each_endpoint_across_two_bastions() {
    tokio::time::timeout(Duration::from_secs(20), exercise_route())
        .await
        .expect("timed out waiting for the loopback route");
}

async fn exercise_route() {
    let target = Endpoint::start("fixture-target.invalid", "target", 3, None).await;
    let middle = Endpoint::start("fixture-middle.invalid", "middle", 2, Some(&target)).await;
    let entry = Endpoint::start("127.0.0.1", "entry", 1, Some(&middle)).await;
    let make_sftp = || SftpConnectOptions {
        session_id: None,
        host: target.host.into(),
        port: target.port,
        username: target.user.into(),
        proxy_route: vec![entry.hop(), middle.hop()],
        authentication: target.auth(),
        known_host: Some(target.key.clone()),
    };
    let files = SftpManager::new();
    for (index, expected) in [&entry, &middle, &target].into_iter().enumerate() {
        let mut opts = make_sftp();
        if index < 2 {
            opts.proxy_route[index].known_host = None;
        } else {
            opts.known_host = None;
        }
        let err = files.connect(opts, &mut NoPrompts).await.unwrap_err();
        let SftpManagerError::HostKeyUnknown(challenge) = err else {
            panic!("unexpected failure: {err}")
        };
        assert_eq!(challenge.host, expected.host);
        assert_eq!(challenge.port, expected.port);
        assert_eq!(challenge.fingerprint, expected.key.fingerprint);
    }
    let mut invalid = make_sftp();
    invalid.proxy_route[1]
        .known_host
        .as_mut()
        .unwrap()
        .fingerprint = entry.key.fingerprint.clone();
    assert!(
        matches!(files.connect(invalid,&mut NoPrompts).await, Err(SftpManagerError::HostKeyChanged{host,..}) if host==middle.host)
    );
    let files_id = files
        .connect(make_sftp(), &mut NoPrompts)
        .await
        .unwrap()
        .connection_id;
    files.disconnect(files_id).await.unwrap();
    let terminals = SshSessionManager::new();
    let make_terminal = || ConnectOptions {
        session_version: xsh_ssh::SessionVersion {
            id: uuid::Uuid::new_v4(),
            updated_at: target.key.first_seen,
        },
        host: target.host.into(),
        port: target.port,
        username: target.user.into(),
        proxy_route: vec![entry.hop(), middle.hop()],
        authentication: target.auth(),
        terminal: Default::default(),
        keepalive_seconds: 0,
        columns: 80,
        rows: 25,
        initial_directory: None,
        startup_command: None,
        known_host: Some(target.key.clone()),
    };
    let mut bad = make_terminal();
    bad.proxy_route[1].authentication = entry.auth();
    let mut failed = terminals.connect(bad).await;
    loop {
        match failed.events.recv().await.unwrap() {
            TerminalEvent::Error(e) => {
                assert!(e.contains("ProxyJump #2") && e.contains(middle.host), "{e}");
                break;
            }
            TerminalEvent::StateChanged(ConnectionState::Connected) => {
                panic!("accepted incorrect second-hop identity")
            }
            _ => {}
        }
    }
    let mut shell = terminals.connect(make_terminal()).await;
    loop {
        match shell.events.recv().await.unwrap() {
            TerminalEvent::Output(data) if data == b"route-ready" => break,
            TerminalEvent::Error(e) => panic!("{e}"),
            _ => {}
        }
    }
    terminals.disconnect(shell.connection_id).await.unwrap();
}
