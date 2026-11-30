//! Local Windows Subsystem for Linux sessions backed by ConPTY.
#[cfg(windows)]
mod conpty;
#[cfg(windows)]
mod manager;
#[cfg(windows)]
pub use manager::{WslManager, list_distributions};

#[cfg(not(windows))]
mod unsupported {
    use anyhow::{Result, bail};
    use tokio::sync::mpsc;
    use xsh_domain::{ConnectionId, TerminalEvent};

    #[derive(Clone, Default)]
    pub struct WslManager {
        _private: (),
    }

    pub async fn list_distributions() -> Result<Vec<String>> {
        bail!("本机 WSL 会话仅支持 Windows。")
    }

    impl WslManager {
        pub fn contains(&self, _: ConnectionId) -> bool {
            false
        }
        pub async fn connect(
            &self,
            _: String,
            _: Option<String>,
            _: Option<String>,
            _: u16,
            _: u16,
        ) -> Result<(ConnectionId, mpsc::Receiver<TerminalEvent>)> {
            bail!("本机 WSL 会话仅支持 Windows。")
        }
        pub async fn send_input(&self, _: ConnectionId, _: Vec<u8>) -> Result<()> {
            bail!("本机 WSL 会话仅支持 Windows。")
        }
        pub async fn resize(&self, _: ConnectionId, _: u16, _: u16) -> Result<()> {
            bail!("本机 WSL 会话仅支持 Windows。")
        }
        pub async fn disconnect(&self, _: ConnectionId) -> Result<()> {
            bail!("本机 WSL 会话仅支持 Windows。")
        }
        pub fn acknowledge_output(&self, _: ConnectionId, _: u64) -> Result<()> {
            bail!("本机 WSL 会话仅支持 Windows。")
        }
    }
}
#[cfg(not(windows))]
pub use unsupported::{WslManager, list_distributions};
