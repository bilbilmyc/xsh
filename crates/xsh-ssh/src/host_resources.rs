use anyhow::{Context, anyhow, bail, ensure};
use russh::{ChannelMsg, client};
use serde::Serialize;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

use super::HostKeyHandler;

// Run in a dedicated exec channel so the user's shell, history and PTY are untouched.
const SAMPLE: &str = r#"export LC_ALL=C
test -r /proc/loadavg && test -r /proc/meminfo || exit 2
awk '{print "load", $1, $2, $3}' /proc/loadavg
awk '$1=="MemTotal:" {print "total", $2} $1=="MemAvailable:" {print "available", $2}' /proc/meminfo
df -Pk / 2>/dev/null | awk 'NR==2 {print "disk", $5}'
"#;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResources {
    load: [f64; 3],
    memory_total_kib: u64,
    memory_available_kib: Option<u64>,
    root_disk_percent: Option<u8>,
}

fn parse_sample(output: &[u8]) -> anyhow::Result<HostResources> {
    let mut load = None;
    let mut total = None;
    let mut available = None;
    let mut disk = None;
    for line in std::str::from_utf8(output)?.lines() {
        let mut fields = line.split_ascii_whitespace();
        match fields.next() {
            Some("load") => {
                let mut values = [0.0_f64; 3];
                for value in &mut values {
                    *value = fields.next().context("缺少负载数据")?.parse()?;
                    ensure!(value.is_finite() && *value >= 0.0, "无效负载数据");
                }
                load = Some(values);
            }
            Some("total") => total = fields.next().and_then(|s| s.parse::<u64>().ok()),
            Some("available") => available = fields.next().and_then(|s| s.parse::<u64>().ok()),
            Some("disk") => {
                disk = fields
                    .next()
                    .and_then(|s| s.strip_suffix('%')?.parse::<u8>().ok());
            }
            _ => {}
        }
    }
    let memory_total_kib = total
        .filter(|n| *n > 0)
        .context("无法读取 Linux 内存总量")?;
    Ok(HostResources {
        load: load.context("无法读取 Linux 主机负载")?,
        memory_total_kib,
        memory_available_kib: available.filter(|n| *n <= memory_total_kib),
        root_disk_percent: disk,
    })
}

pub(super) async fn sample(
    session: &client::Handle<HostKeyHandler>,
) -> anyhow::Result<HostResources> {
    sample_until(session, Instant::now() + Duration::from_secs(8)).await
}

async fn sample_until<H: client::Handler>(
    session: &client::Handle<H>,
    deadline: Instant,
) -> anyhow::Result<HostResources> {
    // A cancelled russh open future cannot close a late channel confirmation.
    // The caller times out independently; its session owns this one pending open.
    let channel = session
        .channel_open_session()
        .await
        .context("无法打开监控通道")?;
    let (mut reader, writer) = channel.split();
    let result = timeout_at(deadline, async {
        ensure!(Instant::now() < deadline, "读取主机资源超时");
        writer.exec(true, SAMPLE).await?;
        let mut output = Vec::new();
        let mut remaining = 8192_usize;
        while let Some(message) = reader.wait().await {
            if let ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } = &message {
                remaining = remaining.checked_sub(data.len()).context("监控响应过大")?;
            }
            match message {
                ChannelMsg::Data { data } => {
                    output.extend_from_slice(&data);
                }
                ChannelMsg::ExitStatus { exit_status } if exit_status != 0 => {
                    bail!("采样失败，请确认远端为 Linux 且允许 SSH exec")
                }
                ChannelMsg::Failure => bail!("服务器拒绝了监控采样请求"),
                ChannelMsg::Close => return Ok(output),
                _ => {}
            }
        }
        bail!("监控通道意外中断")
    })
    .await
    .unwrap_or_else(|_| Err(anyhow!("读取主机资源超时")));
    drop(reader);
    if result.is_err() {
        // Dropping a raw Channel does not send CHANNEL_CLOSE. Release the reader
        // first so a full input queue cannot stall the session while closing.
        let _ = writer.close().await;
    }
    parse_sample(&result?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::{Channel, ChannelId, keys, server};
    use std::sync::Arc;
    use tokio::sync::mpsc;

    #[test]
    fn parses_linux_sample_and_preserves_missing_metrics() {
        let sample =
            parse_sample(b"load 0.1 0.2 0.3\ntotal 1024\navailable 512\ndisk 81%\n").unwrap();
        assert_eq!(sample.load, [0.1, 0.2, 0.3]);
        assert_eq!(sample.memory_available_kib, Some(512));
        assert_eq!(sample.root_disk_percent, Some(81));
        let partial = parse_sample(b"total 100\navailable 101\nload 0 0 0").unwrap();
        assert_eq!(partial.root_disk_percent, None);
        assert_eq!(partial.memory_available_kib, None);
        assert!(parse_sample(b"load NaN 0 0\ntotal 100").is_err());
        assert!(parse_sample(b"command not found").is_err());
    }

    struct TestClient;

    impl client::Handler for TestClient {
        type Error = russh::Error;

        async fn check_server_key(&mut self, _: &keys::PublicKey) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    struct SampleServer {
        executions: usize,
        closed: mpsc::UnboundedSender<usize>,
    }

    impl server::Handler for SampleServer {
        type Error = russh::Error;

        async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
            Ok(server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _: Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            id: ChannelId,
            data: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            assert_eq!(data, SAMPLE.as_bytes());
            self.executions += 1;
            session.channel_success(id)?;
            match self.executions {
                1 => {
                    session.data(id, vec![b' '; 4096])?;
                    session.extended_data(id, 1, vec![b' '; 4097])?;
                }
                2 => {} // Leave the command open until the client times out.
                _ => {
                    session.data(id, b"load 1 2 3\ntotal 42\n".to_vec())?;
                    session.close(id)?;
                }
            }
            Ok(())
        }

        async fn channel_close(
            &mut self,
            _: ChannelId,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            let _ = self.closed.send(self.executions);
            Ok(())
        }
    }

    #[tokio::test]
    async fn expired_open_oversize_and_timeout_close_only_the_monitor_channel() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let (closed, mut observe) = mpsc::unbounded_channel();
            let (server_io, client_io) = tokio::io::duplex(65536);
            let server_config = server::Config {
                keys: vec![keys::ssh_key::private::Ed25519Keypair::from_seed(&[7; 32]).into()],
                ..Default::default()
            };
            let (server, client) = tokio::join!(
                server::run_stream(
                    Arc::new(server_config),
                    server_io,
                    SampleServer {
                        executions: 0,
                        closed
                    }
                ),
                client::connect_stream(Arc::new(client::Config::default()), client_io, TestClient)
            );
            let _server = server.unwrap();
            let mut client = client.unwrap();
            assert!(client.authenticate_none("test").await.unwrap().success());
            for (executions, duration, reason) in [
                (0, Duration::ZERO, "超时"),
                (1, Duration::from_secs(2), "响应过大"),
                (2, Duration::from_millis(300), "超时"),
            ] {
                let error = sample_until(&client, Instant::now() + duration)
                    .await
                    .unwrap_err();
                assert!(error.to_string().contains(reason), "{error}");
                assert_eq!(observe.recv().await, Some(executions));
            }
            let next = sample_until(&client, Instant::now() + Duration::from_secs(2))
                .await
                .unwrap();
            assert_eq!(next.memory_total_kib, 42);
        })
        .await
        .expect("monitor lifecycle test timed out");
    }
}
