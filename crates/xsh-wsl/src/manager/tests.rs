use super::*;

#[test]
fn decodes_both_wsl_cli_encodings() {
    let names = "Ubuntu 测试\r\nDebian\r\n";
    let wide: Vec<_> = names.encode_utf16().flat_map(u16::to_le_bytes).collect();
    assert_eq!(cli_text(&wide).unwrap(), names);
    assert_eq!(cli_text(names.as_bytes()).unwrap(), names);
    assert_eq!(cli_text(&[]).unwrap(), "");
    assert!(cli_text(&[65, 0, 65]).is_err());
}

fn cmd(manager: &WslManager, args: &[&str]) -> (ConnectionId, mpsc::Receiver<TerminalEvent>) {
    manager.launch(
        conpty::start(
            &conpty::system_executable("cmd.exe").unwrap(),
            &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            100,
            30,
        )
        .unwrap(),
    )
}

async fn transcript(
    manager: &WslManager,
    id: ConnectionId,
    rx: &mut mpsc::Receiver<TerminalEvent>,
) -> Result<(Vec<u8>, u32)> {
    let mut out = vec![];
    let mut exit = None;
    while let Some(event) = rx.recv().await {
        match event {
            TerminalEvent::Output(bytes) => {
                ensure!(exit.is_none(), "Output arrived after exit");
                out.extend(bytes);
                let _ = manager.acknowledge_output(id, out.len() as u64);
            }
            TerminalEvent::ExitStatus(code) => exit = Some(code),
            TerminalEvent::Error(error) => bail!("{error}"),
            TerminalEvent::StateChanged(ConnectionState::Disconnected) => {
                return Ok((out, exit.context("Missing exit code")?));
            }
            _ => {}
        }
    }
    bail!("Missing disconnect event")
}

#[tokio::test]
async fn natural_exit_delivers_final_output_and_exit_status_in_order() {
    let manager = WslManager::default();
    let (id, mut rx) = cmd(
        &manager,
        &["/d", "/q", "/c", "echo LAST_OUTPUT_MARK & exit /b 37"],
    );
    let (out, code) =
        tokio::time::timeout(Duration::from_secs(10), transcript(&manager, id, &mut rx))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(code, 37);
    assert!(String::from_utf8_lossy(&out).contains("LAST_OUTPUT_MARK"));
    assert!(!manager.contains(id));
}

#[tokio::test]
async fn chunks_merge_with_preserved_bytes_limit_and_eof() {
    let (send, read) = mpsc::channel(32);
    let (events, mut outgoing) = mpsc::channel(8);
    let flow = TerminalOutputFlow::default();
    let mut expected = Vec::new();
    for i in 0..19u8 {
        // An awkward size exercises carrying a read into the next IPC frame.
        let piece = vec![i; 4000];
        expected.extend_from_slice(&piece);
        send.send(piece).await.unwrap();
    }
    drop(send);
    forward_output(read, &events, &flow).await;
    drop(events);
    let mut frames = Vec::new();
    while let Some(TerminalEvent::Output(bytes)) = outgoing.recv().await {
        assert!(bytes.len() <= TERMINAL_OUTPUT_CHUNK_BYTES);
        frames.push(bytes);
    }
    assert_eq!(frames.len(), 2);
    assert_eq!(frames.concat(), expected);
    assert_eq!(flow.acknowledge(expected.len() as u64), expected.len());
}

#[test]
fn native_output_drains_after_the_relay_closes() {
    let bytes = vec![b'x'; TERMINAL_OUTPUT_CHUNK_BYTES * 2 + 1];
    let mut output = io::Cursor::new(&bytes);
    let (chunks, relay) = mpsc::channel(1);
    drop(relay);

    read_output(&mut output, chunks).unwrap();

    assert_eq!(output.position(), bytes.len() as u64);
}

#[tokio::test]
#[ignore = "measures output event sizes from one real installed WSL distribution"]
async fn installed_distribution_output_chunk_sizes() {
    let distro = std::env::var("XSH_WSL_TEST_DISTRO").expect("Set XSH_WSL_TEST_DISTRO");
    let manager = WslManager::default();
    let (id, mut rx) = manager.connect(distro, None, None, 100, 32).await.unwrap();
    let command = " unset HISTFILE; python3 -c 'import sys; b=(\"x\"*62+\"\\n\")*512; [sys.stdout.write(b) and sys.stdout.flush() for i in range(64)]'; printf 'DONE_%d\\n' 731; exit 0\r";
    manager
        .send_input(id, command.as_bytes().to_vec())
        .await
        .unwrap();
    let mut lengths = Vec::new();
    let mut transcript = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(event) = rx.recv().await {
            match event {
                TerminalEvent::Output(bytes) => {
                    lengths.push(bytes.len());
                    transcript.extend(bytes);
                    let _ = manager.acknowledge_output(id, transcript.len() as u64);
                }
                TerminalEvent::ExitStatus(code) => assert_eq!(code, 0),
                TerminalEvent::StateChanged(ConnectionState::Disconnected) => break,
                TerminalEvent::Error(message) => panic!("{message}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let total = transcript.len();
    assert!(
        transcript
            .windows(b"DONE_731".len())
            .any(|window| window == b"DONE_731")
    );
    lengths.sort_unstable();
    assert!(
        lengths
            .iter()
            .all(|len| *len <= TERMINAL_OUTPUT_CHUNK_BYTES)
    );
    println!(
        "ConPTY bytes={total}, events={}, p50={} B, p95={} B, events >8KiB={}",
        lengths.len(),
        lengths[lengths.len() / 2],
        lengths[lengths.len() * 95 / 100],
        lengths.iter().filter(|count| **count > 8192).count()
    );
}

#[tokio::test]
async fn closing_one_console_keeps_its_sibling_alive() {
    let manager = WslManager::default();
    let (id, mut first) = cmd(&manager, &["/d", "/q"]);
    let (other, mut second) = cmd(&manager, &["/d", "/q"]);
    manager.disconnect(id).await.unwrap();
    tokio::time::timeout(
        Duration::from_secs(10),
        transcript(&manager, id, &mut first),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(manager.contains(other));
    manager
        .send_input(other, b"echo SIBLING_ALIVE & exit 23\r".to_vec())
        .await
        .unwrap();
    let (out, code) = tokio::time::timeout(
        Duration::from_secs(10),
        transcript(&manager, other, &mut second),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(code, 23);
    assert!(String::from_utf8_lossy(&out).contains("SIBLING_ALIVE"));
}

#[tokio::test]
#[ignore = "opens the explicitly named installed WSL distribution"]
async fn installed_distribution_tty_resize_unicode_and_exit() {
    let distro = std::env::var("XSH_WSL_TEST_DISTRO").expect("Set XSH_WSL_TEST_DISTRO");
    let manager = WslManager::default();
    let (id, mut rx) = manager
        .connect(distro, None, Some("/".into()), 80, 24)
        .await
        .unwrap();
    manager.resize(id, 103, 33).await.unwrap();
    // The command constructs the success marker on Linux; the input echo
    // cannot satisfy this check. Disable history in this test session.
    let command=b" unset HISTFILE; test -t 0 && test -t 1 && test \"$(stty size)\" = '33 103' && test \"$PWD\" = '/' && printf '%s%s %s\\n' XSH_ WSL_TTY_OK ";
    let mut line = command.to_vec();
    line.extend_from_slice("'中文'; exit 37\r".as_bytes());
    manager.send_input(id, line).await.unwrap();
    let (out, status) =
        tokio::time::timeout(Duration::from_secs(30), transcript(&manager, id, &mut rx))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(status, 37);
    assert!(String::from_utf8_lossy(&out).contains("XSH_WSL_TTY_OK 中文"));
}

#[tokio::test]
async fn closing_with_exhausted_output_credit_and_pending_writes_terminates() {
    let manager = WslManager::default();
    let (id, mut rx) = cmd(&manager, &["/d", "/q"]);
    manager
        .send_input(
            id,
            b"for /l %i in (1,1,400000) do @echo XSH0123456789_%i\r".to_vec(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut unacknowledged = 0;
        while let Some(event) = rx.recv().await {
            if let TerminalEvent::Output(bytes) = event {
                unacknowledged += bytes.len();
                if unacknowledged
                    >= xsh_domain::output_flow::TERMINAL_OUTPUT_WINDOW_BYTES
                        - TERMINAL_OUTPUT_CHUNK_BYTES
                {
                    return;
                }
            }
        }
        panic!("The child exited before the output window was occupied")
    })
    .await
    .unwrap();
    // More callers than there are input queue slots. Disconnect does not join
    // this queue; active and queued writes must all resolve after closing.
    let mut callers = tokio::task::JoinSet::new();
    for _ in 0..36 {
        let manager = manager.clone();
        callers.spawn(async move { manager.send_input(id, vec![b' '; 16384]).await });
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    manager.disconnect(id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        transcript(&manager, id, &mut rx).await.unwrap();
        while callers.join_next().await.is_some() {}
    })
    .await
    .unwrap();
    assert!(!manager.contains(id));
}

#[tokio::test]
#[ignore = "checks teardown of a shell in the explicitly named installed WSL distribution"]
async fn closing_a_wsl_tab_ends_its_linux_shell() {
    let distro = std::env::var("XSH_WSL_TEST_DISTRO").expect("Set XSH_WSL_TEST_DISTRO");
    let manager = WslManager::default();
    let (id, mut rx) = manager
        .connect(distro.clone(), None, None, 100, 30)
        .await
        .unwrap();
    manager
        .send_input(
            id,
            b" unset HISTFILE; printf '\\nXSH_PID_%s_END\\n' $$\r".to_vec(),
        )
        .await
        .unwrap();
    let pid = tokio::time::timeout(Duration::from_secs(15), async {
        let mut bytes = Vec::new();
        while let Some(event) = rx.recv().await {
            if let TerminalEvent::Output(chunk) = event {
                bytes.extend(chunk);
                manager.acknowledge_output(id, bytes.len() as u64).unwrap();
                let text = String::from_utf8_lossy(&bytes);
                if let Some(pid) = text
                    .split("XSH_PID_")
                    .filter_map(|p| p.split_once("_END"))
                    .find_map(|(pid, _)| pid.parse::<u32>().ok())
                {
                    return pid;
                }
            }
        }
        panic!("Timed out obtaining shell PID")
    })
    .await
    .unwrap();
    manager.disconnect(id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), transcript(&manager, id, &mut rx))
        .await
        .unwrap()
        .unwrap();
    let result=tokio::process::Command::new(conpty::system_executable("wsl.exe").unwrap())
        .args(["--distribution",&distro,"--exec","sh","-c",
            r#"for n in 1 2 3 4 5; do test ! -e "/proc/$1" && exit 0; sleep 1; done; test ! -e "/proc/$1""#,
            "sh",&pid.to_string()])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW).status().await.unwrap();
    assert!(
        result.success(),
        "The tab's Linux shell survived disconnect"
    );
}
