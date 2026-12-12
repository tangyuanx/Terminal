use crate::{
    ansi::{self, Highlighter, Utf8Chunks},
    logging,
    model::{AuthKind, Connection, Settings},
    store::Store,
};
use russh::{
    ChannelMsg, Disconnect, Pty, client,
    keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, String>;
pub(crate) type Sink = Arc<dyn Fn(Event) -> Result<()> + Send + Sync>;
const DISPLAY_DELAY: Duration = Duration::from_millis(18);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(120);
const FILE_CHANNELS: u32 = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Size {
    pub(crate) cols: u32,
    pub(crate) rows: u32,
}

impl Size {
    fn bounded(self) -> Self {
        Self {
            cols: self.cols.clamp(2, 4096),
            rows: self.rows.clamp(1, 4096),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    HostKey {
        host: String,
        algorithm: String,
        fingerprint: String,
    },
    SecretRequired {
        host: String,
        username: String,
        key: bool,
    },
    Connected,
    Rtt {
        milliseconds: u64,
    },
    Exit {
        code: u32,
    },
    Output {
        bytes: Vec<u8>,
    },
    Warning {
        message: String,
    },
    Closed {
        message: String,
        error: bool,
    },
}

struct Session {
    input: mpsc::Sender<Vec<u8>>,
    size: watch::Sender<Size>,
    highlight: watch::Sender<bool>,
    decision: Arc<Mutex<Option<Decision>>>,
    secret: SecretRequest,
    cancelled: CancellationToken,
    finished: CancellationToken,
    files: Arc<FileChannel>,
    file_slots: Arc<Semaphore>,
}

type SecretRequest = Arc<Mutex<Option<oneshot::Sender<Zeroizing<String>>>>>;

type FileChannel = tokio::sync::OnceCell<Arc<client::Handle<HostVerifier>>>;

enum SessionKind {
    Ssh(Connection, Option<Zeroizing<String>>),
    Local(crate::local::Shell),
}

struct Decision {
    fingerprint: String,
    answer: oneshot::Sender<bool>,
}

pub struct Sessions {
    entries: Mutex<HashMap<String, Session>>,
    archives: Mutex<HashMap<String, logging::Archive>>,
    settings: watch::Sender<Settings>,
    stopping: CancellationToken,
    #[cfg(windows)]
    installing: std::sync::atomic::AtomicBool,
}

impl Sessions {
    pub fn new(settings: Settings) -> Self {
        Self {
            entries: Mutex::default(),
            archives: Mutex::default(),
            settings: watch::channel(settings).0,
            stopping: CancellationToken::new(),
            #[cfg(windows)]
            installing: false.into(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start(
        self: &Arc<Self>,
        id: String,
        mut connection: Connection,
        secret: Option<Zeroizing<String>>,
        size: Size,
        highlight: bool,
        store: Arc<Store>,
        sink: Sink,
    ) -> Result<()> {
        connection.validate()?;
        self.start_session(
            id,
            SessionKind::Ssh(connection, secret),
            size,
            highlight,
            store,
            sink,
        )
    }

    pub fn start_local(
        self: &Arc<Self>,
        id: String,
        shell: crate::local::Shell,
        size: Size,
        store: Arc<Store>,
        sink: Sink,
    ) -> Result<()> {
        self.start_session(id, SessionKind::Local(shell), size, true, store, sink)
    }

    fn start_session(
        self: &Arc<Self>,
        id: String,
        kind: SessionKind,
        size: Size,
        enabled: bool,
        store: Arc<Store>,
        sink: Sink,
    ) -> Result<()> {
        if id.is_empty() || id.len() > 100 {
            return Err("连接 ID 无效".into());
        }
        let mut entries = self.entries.lock().unwrap();
        if entries.len() >= 64 {
            return Err("最多同时打开 64 个 SSH 连接".into());
        }
        #[cfg(windows)]
        if self.installing.load(std::sync::atomic::Ordering::Acquire) {
            return Err("应用正在安装更新".into());
        }
        if entries.contains_key(&id) || self.stopping.is_cancelled() {
            return Err("连接已存在或应用正在退出".into());
        }
        let (input, input_rx) = mpsc::channel(64);
        let (size, size_rx) = watch::channel(size.bounded());
        let (highlight, highlight_rx) = watch::channel(enabled);
        let cancelled = self.stopping.child_token();
        let finished = CancellationToken::new();
        let decision = Arc::new(Mutex::new(None));
        let files = Arc::new(FileChannel::new());
        let file_slots = Arc::new(Semaphore::new(FILE_CHANNELS as usize));
        let secret_request: SecretRequest = Default::default();
        entries.insert(
            id.clone(),
            Session {
                input,
                size,
                highlight,
                decision: decision.clone(),
                secret: secret_request.clone(),
                cancelled: cancelled.clone(),
                finished: finished.clone(),
                files: files.clone(),
                file_slots: file_slots.clone(),
            },
        );
        let archive = logging::Archive::default();
        self.archives
            .lock()
            .unwrap()
            .insert(id.clone(), archive.clone());
        let sessions = self.clone();
        let settings = self.settings.subscribe();
        tauri::async_runtime::spawn(async move {
            let result = match kind {
                SessionKind::Local(shell) => {
                    crate::local::interact(
                        shell,
                        input_rx,
                        size_rx,
                        highlight_rx,
                        settings,
                        &store,
                        archive,
                        &sink,
                        &cancelled,
                    )
                    .await
                }
                SessionKind::Ssh(connection, secret) => {
                    run_ssh(
                        connection,
                        secret,
                        decision,
                        secret_request,
                        files,
                        file_slots,
                        input_rx,
                        size_rx,
                        highlight_rx,
                        settings,
                        &store,
                        archive,
                        &sink,
                        &cancelled,
                    )
                    .await
                }
            };
            let (message, error) = match result {
                Ok(message) => (message, false),
                Err(message) => (message, true),
            };
            sessions.entries.lock().unwrap().remove(&id);
            let _ = sink(Event::Closed { message, error });
            finished.cancel();
        });
        Ok(())
    }

    pub fn archive(&self, id: &str) -> Option<logging::Archive> {
        self.archives.lock().unwrap().get(id).cloned()
    }

    pub fn forget_archive(&self, id: &str) {
        self.archives.lock().unwrap().remove(id);
    }

    pub async fn file_channel(
        &self,
        id: &str,
    ) -> Result<(
        russh_sftp::client::SftpSession,
        CancellationToken,
        OwnedSemaphorePermit,
    )> {
        let (handle, cancelled, slots) = {
            let entries = self.entries.lock().unwrap();
            let entry = entries.get(id).ok_or("SSH 会话已断开")?;
            let handle = entry
                .files
                .get()
                .cloned()
                .ok_or("当前没有可用的 SSH 连接")?;
            (handle, entry.cancelled.clone(), entry.file_slots.clone())
        };
        let permit = slots
            .try_acquire_owned()
            .map_err(|_| "当前 SSH 会话的 SFTP 通道已用完")?;
        let open = async {
            let mut channel = handle
                .channel_open_session()
                .await
                .map_err(|error| error.to_string())?;
            channel
                .request_subsystem(true, "sftp")
                .await
                .map_err(|error| error.to_string())?;
            await_success(&mut channel, "启动 SFTP").await?;
            russh_sftp::client::SftpSession::new(channel.into_stream())
                .await
                .map_err(|error| error.to_string())
        };
        tokio::select! {
            _ = cancelled.cancelled() => Err("SSH 会话已断开".into()),
            result = timeout(REQUEST_TIMEOUT, open) => {
                Ok((result.map_err(|_| "SFTP 握手超时")??, cancelled, permit))
            }
        }
    }

    pub fn input(&self, id: &str, bytes: Vec<u8>) -> Result<()> {
        if bytes.len() > 16 * 1024 {
            return Err("单次输入过长".into());
        }
        let sender = self
            .entries
            .lock()
            .unwrap()
            .get(id)
            .map(|entry| entry.input.clone())
            .ok_or("SSH 连接已关闭")?;
        sender.try_send(bytes).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => {
                "SSH 写入队列已满，请缩小粘贴内容或稍后重试".into()
            }
            mpsc::error::TrySendError::Closed(_) => "SSH 连接已关闭".into(),
        })
    }

    pub fn resize(&self, id: &str, size: Size) -> Result<()> {
        let entries = self.entries.lock().unwrap();
        let session = entries.get(id).ok_or("SSH 连接已关闭")?;
        session.size.send_replace(size.bounded());
        Ok(())
    }

    pub fn set_highlight(&self, id: &str, enabled: bool) -> Result<()> {
        let entries = self.entries.lock().unwrap();
        let session = entries.get(id).ok_or("SSH 连接已关闭")?;
        session.highlight.send_replace(enabled);
        Ok(())
    }

    pub fn update_settings(&self, settings: Settings) {
        self.settings.send_replace(settings);
    }

    pub fn answer(&self, id: &str, fingerprint: &str, accept: bool) -> Result<()> {
        let decision = self
            .entries
            .lock()
            .unwrap()
            .get(id)
            .map(|s| s.decision.clone())
            .ok_or("SSH 连接已关闭")?;
        let mut decision = decision.lock().unwrap();
        if decision
            .as_ref()
            .is_none_or(|request| request.fingerprint != fingerprint)
        {
            return Err("主机指纹确认已失效".into());
        }
        decision
            .take()
            .unwrap()
            .answer
            .send(accept)
            .map_err(|_| "主机指纹确认已失效".into())
    }

    pub fn answer_secret(&self, id: &str, value: Zeroizing<String>) -> Result<()> {
        if value.is_empty() || value.len() > 16 * 1024 {
            return Err("凭据长度无效".into());
        }
        let pending = self
            .entries
            .lock()
            .unwrap()
            .get(id)
            .map(|session| session.secret.clone())
            .ok_or("连接已关闭")?;
        let send = pending.lock().unwrap().take().ok_or("当前会话未请求凭据")?;
        send.send(value).map_err(|_| "认证请求已结束".into())
    }

    pub fn close(&self, id: &str) {
        if let Some(session) = self.entries.lock().unwrap().get(id) {
            session.cancelled.cancel();
        }
    }

    pub async fn shutdown(&self) {
        self.stopping.cancel();
        let sessions = self
            .entries
            .lock()
            .unwrap()
            .values()
            .map(|s| s.finished.clone())
            .collect();
        Self::finish(sessions).await;
    }

    #[cfg(windows)]
    pub async fn quiesce_for_install(&self) {
        let sessions = {
            let entries = self.entries.lock().unwrap();
            self.installing
                .store(true, std::sync::atomic::Ordering::Release);
            entries
                .values()
                .map(|session| {
                    session.cancelled.cancel();
                    session.finished.clone()
                })
                .collect()
        };
        Self::finish(sessions).await;
    }

    #[cfg(windows)]
    pub fn resume_after_install_error(&self) {
        self.installing
            .store(false, std::sync::atomic::Ordering::Release);
    }

    async fn finish(sessions: Vec<CancellationToken>) {
        let _ = timeout(Duration::from_secs(5), async {
            for session in sessions {
                session.cancelled().await;
            }
        })
        .await;
    }
}

#[derive(Debug)]
struct SshError(String);
impl From<russh::Error> for SshError {
    fn from(error: russh::Error) -> Self {
        Self(error.to_string())
    }
}

#[derive(Clone)]
struct HostVerifier {
    host: String,
    store: Arc<Store>,
    sink: Sink,
    decision: Arc<Mutex<Option<Decision>>>,
    secret: SecretRequest,
    cancelled: CancellationToken,
}

impl HostVerifier {
    async fn request_secret(&self, connection: &Connection) -> Result<Zeroizing<String>> {
        let (send, receive) = oneshot::channel();
        *self.secret.lock().unwrap() = Some(send);
        (self.sink)(Event::SecretRequired {
            host: self.host.clone(),
            username: connection.username.clone(),
            key: connection.auth == AuthKind::Key,
        })?;
        tokio::select! {
            _ = self.cancelled.cancelled() => Err("连接已关闭".into()),
            value = receive => value.map_err(|_| "认证请求已结束".into()),
        }
    }
}

impl client::Handler for HostVerifier {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, SshError> {
        // Pin the cryptographically verified server public key. Host CA certificates
        // are not given implicit trust: the concrete key must still match the pin.
        let key = key.public_key();
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        if let Some(known) = self.store.host_fingerprint(&self.host) {
            if known == fingerprint {
                return Ok(true);
            }
            return Err(SshError(format!(
                "主机密钥已变更。连接已拒绝。原指纹 {known}，当前指纹 {fingerprint}"
            )));
        }
        let (answer, receiver) = oneshot::channel();
        *self.decision.lock().unwrap() = Some(Decision {
            fingerprint: fingerprint.clone(),
            answer,
        });
        (self.sink)(Event::HostKey {
            host: self.host.clone(),
            algorithm: key.algorithm().to_string(),
            fingerprint: fingerprint.clone(),
        })
        .map_err(SshError)?;
        let accepted = tokio::select! {
            _ = self.cancelled.cancelled() => false,
            result = receiver => result.unwrap_or(false),
        };
        if !accepted {
            return Err(SshError("主机密钥未获信任".into()));
        }
        self.store
            .trust_host(&self.host, &fingerprint)
            .map_err(SshError)?;
        Ok(true)
    }
}

type SshChannel = russh::Channel<client::Msg>;

#[allow(clippy::too_many_arguments)]
async fn run_ssh(
    connection: Connection,
    secret: Option<Zeroizing<String>>,
    decision: Arc<Mutex<Option<Decision>>>,
    secret_request: SecretRequest,
    files: Arc<FileChannel>,
    file_slots: Arc<Semaphore>,
    input: mpsc::Receiver<Vec<u8>>,
    size: watch::Receiver<Size>,
    highlight: watch::Receiver<bool>,
    settings: watch::Receiver<Settings>,
    store: &Arc<Store>,
    archive: logging::Archive,
    sink: &Sink,
    cancelled: &CancellationToken,
) -> Result<String> {
    let initial_size = *size.borrow();
    let host = HostVerifier {
        host: connection.host_id(),
        store: store.clone(),
        sink: sink.clone(),
        decision,
        secret: secret_request,
        cancelled: cancelled.clone(),
    };
    let (handle, channel, _jump) = tokio::select! {
        _ = cancelled.cancelled() => return Ok("连接已关闭".into()),
        result = timeout(HANDSHAKE_TIMEOUT, connect(&connection, secret, initial_size, host)) =>
            result.map_err(|_| "SSH 握手超时".to_string())??,
    };
    let handle = Arc::new(handle);
    let _ = files.set(handle.clone());
    let ping_handle = handle.clone();
    let ping_sink = sink.clone();
    let ping_cancel = cancelled.clone();
    let ping = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(12));
        loop {
            tokio::select! {
                _ = ping_cancel.cancelled() => break,
                _ = interval.tick() => {
                    let now = Instant::now();
                    if matches!(timeout(Duration::from_secs(3), ping_handle.send_ping()).await, Ok(Ok(()))) {
                        let _ = ping_sink(Event::Rtt { milliseconds: now.elapsed().as_millis() as u64 });
                    }
                }
            }
        }
    });
    let result = interact(
        channel,
        input,
        size,
        highlight,
        settings,
        store,
        &connection,
        archive,
        sink,
        cancelled,
    )
    .await;
    cancelled.cancel();
    ping.abort();
    // Let in-flight SFTP operations remove staged files before disconnecting the transport.
    let _ = timeout(
        Duration::from_secs(3),
        file_slots.acquire_many_owned(FILE_CHANNELS),
    )
    .await;
    let _ = timeout(
        Duration::from_secs(2),
        handle.disconnect(
            Disconnect::ByApplication,
            "Terminal closed the session",
            "en",
        ),
    )
    .await;
    result
}

async fn connect(
    connection: &Connection,
    secret: Option<Zeroizing<String>>,
    size: Size,
    host: HostVerifier,
) -> Result<(
    client::Handle<HostVerifier>,
    SshChannel,
    Option<client::Handle<HostVerifier>>,
)> {
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        keepalive_max: 3,
        ..Default::default()
    });
    let (mut handle, jump) = if let Some(profile) = &connection.jump_profile {
        let (jump, password) = host
            .store
            .resolve(profile, true)
            .map_err(|error| format!("读取跳板主机：{error}"))?;
        if jump.jump_profile.is_some() || jump.host_id() == connection.host_id() {
            return Err("请选择独立且不同于目标的跳板主机".into());
        }
        let jump_host = HostVerifier {
            host: jump.host_id(),
            ..host.clone()
        };
        let mut proxy = client::connect(
            config.clone(),
            (jump.host.as_str(), jump.port),
            jump_host.clone(),
        )
        .await
        .map_err(|error| format!("跳板 SSH 连接失败：{}", error.0))?;
        authenticate(&mut proxy, &jump, password, &jump_host)
            .await
            .map_err(|error| format!("跳板：{error}"))?;
        let tunnel = proxy
            .channel_open_direct_tcpip(
                connection.host.as_str(),
                u32::from(connection.port),
                "127.0.0.1",
                0,
            )
            .await
            .map_err(|error| format!("跳板转发失败：{error}"))?;
        let handle = client::connect_stream(config, tunnel.into_stream(), host.clone())
            .await
            .map_err(|error| format!("目标 SSH 连接失败：{}", error.0))?;
        (handle, Some(proxy))
    } else {
        let handle = client::connect(
            config,
            (connection.host.as_str(), connection.port),
            host.clone(),
        )
        .await
        .map_err(|error| format!("SSH 连接失败：{}", error.0))?;
        (handle, None)
    };
    authenticate(&mut handle, connection, secret, &host).await?;
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("打开 SSH 会话失败：{e}"))?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            size.cols,
            size.rows,
            0,
            0,
            &[(Pty::IUTF8, 1)],
        )
        .await
        .map_err(|e| e.to_string())?;
    await_success(&mut channel, "分配 PTY").await?;
    channel
        .request_shell(true)
        .await
        .map_err(|e| e.to_string())?;
    // The shell may write its prompt before acknowledging the request.
    Ok((handle, channel, jump))
}

async fn authenticate(
    handle: &mut client::Handle<HostVerifier>,
    connection: &Connection,
    secret: Option<Zeroizing<String>>,
    verifier: &HostVerifier,
) -> Result<()> {
    let result = match connection.auth {
        AuthKind::Agent => return authenticate_agent(handle, &connection.username).await,
        AuthKind::Password => {
            let first = match secret.filter(|value| !value.is_empty()) {
                Some(secret) => secret,
                None => verifier.request_secret(connection).await?,
            };
            let result = handle
                .authenticate_password(&connection.username, first.as_str())
                .await;
            drop(first);
            match result {
                Ok(result) if !result.success() => {
                    (verifier.sink)(Event::Warning {
                        message: "密码认证失败，请重新输入".into(),
                    })?;
                    let second = verifier.request_secret(connection).await?;
                    handle
                        .authenticate_password(&connection.username, second.as_str())
                        .await
                }
                result => result,
            }
        }
        AuthKind::Key => {
            let path = &connection.key_path;
            let mut private = load_private_key(path.clone(), secret).await?;
            if matches!(private, Err(russh::keys::Error::KeyIsEncrypted)) {
                let passphrase = verifier.request_secret(connection).await?;
                private = load_private_key(path.clone(), Some(passphrase)).await?;
            }
            let private =
                private.map_err(|error| format!("读取私钥失败，请检查路径和口令：{error}"))?;
            let hash = if private.algorithm().is_rsa() {
                Some(
                    handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|e| e.to_string())?
                        .flatten()
                        .ok_or("服务器未提供安全的 RSA SHA-2 签名算法")?,
                )
            } else {
                None
            };
            handle
                .authenticate_publickey(
                    &connection.username,
                    PrivateKeyWithHashAlg::new(Arc::new(private), hash),
                )
                .await
        }
    }
    .map_err(|e| format!("SSH 认证失败：{e}"))?;
    if !result.success() {
        return Err("SSH 认证被服务器拒绝，请检查用户名和凭据".into());
    }
    Ok(())
}

async fn load_private_key(
    path: String,
    secret: Option<Zeroizing<String>>,
) -> Result<std::result::Result<russh::keys::PrivateKey, russh::keys::Error>> {
    tokio::task::spawn_blocking(move || {
        russh::keys::load_secret_key(
            path,
            secret
                .as_ref()
                .filter(|value| !value.is_empty())
                .map(|value| value.as_str()),
        )
    })
    .await
    .map_err(|_| "读取私钥任务异常".into())
}

async fn authenticate_agent(handle: &mut client::Handle<HostVerifier>, user: &str) -> Result<()> {
    use russh::keys::agent::client::AgentClient;
    #[cfg(unix)]
    let agent = AgentClient::connect_env().await;
    #[cfg(windows)]
    let agent = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await;
    let mut agent = agent.map_err(|error| format!("无法连接 SSH Agent：{error}"))?;
    authenticate_agent_stream(handle, user, &mut agent).await
}

async fn authenticate_agent_stream<S>(
    handle: &mut client::Handle<HostVerifier>,
    user: &str,
    agent: &mut russh::keys::agent::client::AgentClient<S>,
) -> Result<()>
where
    S: russh::keys::agent::client::AgentStream + Send + Unpin,
{
    use russh::keys::agent::AgentIdentity;
    if let Some(binding) = handle.agent_session_binding() {
        let _ = agent.bind_session(binding, false).await;
    }
    let identities = agent
        .request_identities()
        .await
        .map_err(|error| error.to_string())?;
    for identity in identities {
        let AgentIdentity::PublicKey { key, .. } = identity else {
            continue;
        };
        let hash = if key.algorithm().is_rsa() {
            let Some(hash) = handle
                .best_supported_rsa_hash()
                .await
                .map_err(|error| error.to_string())?
                .flatten()
            else {
                continue;
            };
            Some(hash)
        } else {
            None
        };
        if handle
            .authenticate_publickey_with(user, key, hash, agent)
            .await
            .is_ok_and(|result| result.success())
        {
            return Ok(());
        }
    }
    Err("服务器未接受 SSH Agent 提供的公钥".into())
}

async fn await_success(channel: &mut SshChannel, action: &str) -> Result<()> {
    timeout(REQUEST_TIMEOUT, async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => return Ok(()),
                Some(ChannelMsg::Failure | ChannelMsg::Close) | None => {
                    return Err(format!("服务器拒绝{action}"));
                }
                _ => (),
            }
        }
    })
    .await
    .map_err(|_| format!("{action}超时"))?
}

pub(crate) fn current_rules(
    settings: &watch::Receiver<Settings>,
    highlight: &watch::Receiver<bool>,
) -> Vec<ansi::CompiledRule> {
    let settings = settings.borrow();
    if settings.highlight && *highlight.borrow() {
        ansi::compile(&settings.rules).unwrap_or_default()
    } else {
        Vec::new()
    }
}

pub(crate) fn emit_bytes(sink: &Sink, bytes: Vec<u8>) -> Result<()> {
    if !bytes.is_empty() {
        sink(Event::Output { bytes })?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn interact(
    channel: SshChannel,
    mut input: mpsc::Receiver<Vec<u8>>,
    mut size: watch::Receiver<Size>,
    mut highlight: watch::Receiver<bool>,
    mut settings: watch::Receiver<Settings>,
    store: &Store,
    connection: &Connection,
    archive: logging::Archive,
    sink: &Sink,
    cancelled: &CancellationToken,
) -> Result<String> {
    let (mut reader, writer) = channel.split();
    let write_cancelled = cancelled.child_token();
    let stop_writer = write_cancelled.clone();
    let mut writer_task = tokio::spawn(async move {
        let _: std::result::Result<(), russh::Error> = async {
            loop {
                tokio::select! {
                    _ = write_cancelled.cancelled() => break,
                    Some(bytes) = input.recv() => {
                        tokio::select! {
                            _ = write_cancelled.cancelled() => break,
                            result = writer.data_bytes(bytes) => result?,
                        }
                    }
                    Ok(()) = size.changed() => {
                        let size = *size.borrow_and_update();
                        writer.window_change(size.cols, size.rows, 0, 0).await?;
                    }
                }
            }
            Ok(())
        }
        .await;
        let _ = timeout(Duration::from_secs(1), writer.close()).await;
    });
    let config = settings.borrow().clone();
    let mut log = config
        .logs
        .enabled
        .then(|| logging::spawn(store.log_dir(&config), connection, config.logs, archive));
    let mut highlighter = Highlighter::new(current_rules(&settings, &highlight));
    let mut utf8 = Utf8Chunks::default();
    let mut deadline = None;
    let request_deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut ready = false;
    let mut exit = String::from("SSH 连接已断开");
    let result: Result<String> = async {
        loop {
            tokio::select! {
                _ = cancelled.cancelled() => break Ok("连接已关闭".into()),
                _ = &mut writer_task => break if cancelled.is_cancelled() {
                    Ok("连接已关闭".into())
                } else {
                    Err("SSH 写入已中断".into())
                },
                _ = sleep_until(request_deadline), if !ready => break Err("启动远程 shell 超时".into()),
                _ = async { match deadline { Some(at) => sleep_until(at).await, None => std::future::pending().await } } => {
                    deadline = None;
                    emit_bytes(sink, highlighter.flush())?;
                }
                result = async { match &mut log { Some((_, task)) => task.await, None => std::future::pending().await } } => {
                    log = None;
                    if let Ok(Err(error)) = result {
                        sink(Event::Warning { message: format!("日志写入失败：{error}") })?;
                    }
                }
                Ok(()) = highlight.changed() => {
                    emit_bytes(sink, highlighter.flush())?;
                    highlighter.set_rules(current_rules(&settings, &highlight));
                }
                Ok(()) = settings.changed() => {
                    emit_bytes(sink, highlighter.flush())?;
                    highlighter.set_rules(current_rules(&settings, &highlight));
                }
                message = reader.wait() => match message {
                    Some(ChannelMsg::Success) if !ready => {
                        ready = true;
                        sink(Event::Connected)?;
                    }
                    Some(ChannelMsg::Failure) if !ready => break Err("服务器拒绝启动远程 shell".into()),
                    Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                        if let Some((sender, _)) = &log {
                            tokio::select! {
                                _ = cancelled.cancelled() => break Ok("连接已关闭".into()),
                                _ = sender.send(data.to_vec()) => (),
                            }
                        }
                        let bytes = utf8.feed(&data);
                        emit_bytes(sink, highlighter.push(&bytes))?;
                        deadline.get_or_insert_with(|| Instant::now() + DISPLAY_DELAY);
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        sink(Event::Exit { code: exit_status })?;
                        exit = format!("远程会话已退出（{exit_status}）");
                    },
                    Some(ChannelMsg::ExitSignal { signal_name, .. }) => exit = format!("远程会话被信号终止（{signal_name:?}）"),
                    Some(ChannelMsg::Close) | None => break Ok(exit),
                    _ => (),
                },
            }
        }
    }.await;
    stop_writer.cancel();
    if !writer_task.is_finished()
        && timeout(Duration::from_secs(2), &mut writer_task)
            .await
            .is_err()
    {
        writer_task.abort();
    }
    let _ = emit_bytes(sink, highlighter.push(&utf8.finish()));
    let _ = emit_bytes(sink, highlighter.finish());
    if let Some((sender, mut task)) = log {
        drop(sender);
        match timeout(Duration::from_secs(3), &mut task).await {
            Ok(Ok(Err(error))) => {
                let _ = sink(Event::Warning {
                    message: format!("日志关闭失败：{error}"),
                });
            }
            Err(_) => {
                task.abort();
                let _ = sink(Event::Warning {
                    message: "日志关闭超时".into(),
                });
            }
            _ => (),
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::PlatformProtector;
    use russh::{
        Channel, ChannelId,
        keys::{Algorithm, PrivateKey, PublicKey, ssh_key::LineEnding},
        server::{self, Auth, ChannelOpenHandle, Msg, Session, VerifiedPublicKey},
    };
    use tokio::net::TcpListener;

    #[derive(Debug, PartialEq, Eq)]
    enum ServerEvent {
        Password,
        Key,
        Pty(u32, u32),
        Shell,
        Resize(u32, u32),
        Close,
    }

    struct Server {
        key: PublicKey,
        tx: mpsc::UnboundedSender<ServerEvent>,
        channels: HashMap<ChannelId, Channel<Msg>>,
        tunnel: Option<std::net::SocketAddr>,
        files: Option<std::path::PathBuf>,
        streaming: std::collections::HashSet<ChannelId>,
    }

    #[cfg(windows)]
    fn sftp_server() -> std::io::Result<std::path::PathBuf> {
        use std::path::PathBuf;
        let native = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32/OpenSSH/sftp-server.exe"));
        let git = std::env::var_os("ProgramFiles")
            .map(|root| PathBuf::from(root).join("Git/usr/lib/ssh/sftp-server.exe"));
        native
            .into_iter()
            .chain(git)
            .find(|path| path.is_file())
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "OpenSSH sftp-server.exe is required for the Windows loopback test",
                )
            })
    }

    impl server::Handler for Server {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            user: &str,
            password: &str,
        ) -> std::result::Result<Auth, Self::Error> {
            if user == "fixture" && password == "password-fixture" {
                self.tx.send(ServerEvent::Password).unwrap();
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn auth_publickey(
            &mut self,
            user: &str,
            key: VerifiedPublicKey<'_>,
        ) -> std::result::Result<Auth, Self::Error> {
            if user == "fixture" && key.public_key.key_data() == self.key.key_data() {
                self.tx.send(ServerEvent::Key).unwrap();
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_session(
            &mut self,
            channel: Channel<Msg>,
            reply: ChannelOpenHandle,
            _: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            if self.files.is_some() {
                self.channels.insert(channel.id(), channel);
            }
            reply.accept().await;
            Ok(())
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host: &str,
            port: u32,
            _: &str,
            _: u32,
            reply: ChannelOpenHandle,
            _: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            if let Some(address) = self
                .tunnel
                .filter(|address| host == "127.0.0.1" && port == u32::from(address.port()))
            {
                let mut socket = tokio::net::TcpStream::connect(address).await?;
                self.streaming.insert(channel.id());
                reply.accept().await;
                tokio::spawn(async move {
                    let _ = tokio::io::copy_bidirectional(&mut channel.into_stream(), &mut socket)
                        .await;
                });
            }
            Ok(())
        }

        async fn subsystem_request(
            &mut self,
            id: ChannelId,
            name: &str,
            session: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            if let ("sftp", Some(root), Some(channel)) =
                (name, &self.files, self.channels.remove(&id))
            {
                // A real OpenSSH SFTP service, started with only fixture paths.
                #[cfg(windows)]
                let mut command = {
                    let mut command = tokio::process::Command::new(sftp_server()?);
                    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                    command
                };
                #[cfg(not(windows))]
                let mut command = {
                    let mut command = tokio::process::Command::new("/usr/libexec/sftp-server");
                    command.env_clear();
                    command
                };
                let mut child = command
                    .current_dir(root)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .spawn()?;
                let mut stdio =
                    tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
                self.streaming.insert(id);
                session.channel_success(id)?;
                tokio::spawn(async move {
                    let _ =
                        tokio::io::copy_bidirectional(&mut channel.into_stream(), &mut stdio).await;
                    let _ = child.kill().await;
                });
                Ok(())
            } else {
                session.channel_failure(id)
            }
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            term: &str,
            cols: u32,
            rows: u32,
            _: u32,
            _: u32,
            modes: &[(Pty, u32)],
            session: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            assert_eq!(term, "xterm-256color");
            assert!(
                modes
                    .iter()
                    .any(|(mode, value)| *mode as u8 == Pty::IUTF8 as u8 && *value == 1)
            );
            self.tx.send(ServerEvent::Pty(cols, rows)).unwrap();
            session.channel_success(channel)
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            self.tx.send(ServerEvent::Shell).unwrap();
            session.data(channel, b"ER".to_vec())?;
            session.data(channel, b"ROR shell\r\nssh$ ".to_vec())?;
            session.channel_success(channel)
        }

        async fn window_change_request(
            &mut self,
            _: ChannelId,
            cols: u32,
            rows: u32,
            _: u32,
            _: u32,
            _: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            self.tx.send(ServerEvent::Resize(cols, rows)).unwrap();
            Ok(())
        }

        async fn data(
            &mut self,
            channel: ChannelId,
            bytes: &[u8],
            session: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            if self.streaming.contains(&channel) {
                Ok(())
            } else {
                session.data(channel, bytes.to_vec())
            }
        }

        async fn channel_close(
            &mut self,
            _: ChannelId,
            _: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            let _ = self.tx.send(ServerEvent::Close);
            Ok(())
        }
    }

    async fn run_fixture(
        listener: TcpListener,
        key: PublicKey,
        host_key: PrivateKey,
        tunnel: Option<std::net::SocketAddr>,
        files: Option<std::path::PathBuf>,
    ) -> (
        tokio::task::JoinHandle<()>,
        mpsc::UnboundedReceiver<ServerEvent>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let config = Arc::new(server::Config {
            keys: vec![host_key],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let config = config.clone();
                let server = Server {
                    key: key.clone(),
                    tx: tx.clone(),
                    tunnel,
                    files: files.clone(),
                    channels: HashMap::new(),
                    streaming: Default::default(),
                };
                tokio::spawn(async move {
                    if let Ok(session) = server::run_stream(config, socket, server).await {
                        let _ = session.await;
                    }
                });
            }
        });
        (task, rx)
    }

    fn start_fixture(
        sessions: &Arc<Sessions>,
        store: &Arc<Store>,
        id: &str,
        connection: Connection,
        secret: &str,
    ) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded_channel();
        sessions
            .start(
                id.into(),
                connection,
                (!secret.is_empty()).then(|| Zeroizing::new(secret.into())),
                Size { cols: 80, rows: 24 },
                true,
                store.clone(),
                Arc::new(move |event| tx.send(event).map_err(|e| e.to_string())),
            )
            .unwrap();
        rx
    }

    async fn next<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
        timeout(Duration::from_secs(8), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }

    async fn output_until(rx: &mut mpsc::UnboundedReceiver<Event>, marker: &str) -> String {
        let mut output = Vec::new();
        loop {
            match next(rx).await {
                Event::Output { bytes } => output.extend(bytes),
                Event::Closed { message, .. } => panic!("closed before output: {message}"),
                _ => (),
            }
            if String::from_utf8_lossy(&output).contains(marker) {
                return String::from_utf8(output).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn loopback_password_encrypted_key_pty_resize_output_and_changed_host_rejection() {
        let root = tempfile::tempdir().unwrap();
        let store =
            Arc::new(Store::open(root.path().join("data"), Box::new(PlatformProtector)).unwrap());
        let sessions = Arc::new(Sessions::new(store.settings()));
        let client_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let host_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let path = root.path().join("encrypted-key");
        client_key
            .encrypt(&mut rand::rng(), "key-fixture")
            .unwrap()
            .write_openssh_file(&path, LineEnding::LF)
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (server, mut server_events) = run_fixture(
            listener,
            client_key.public_key().clone(),
            host_key,
            None,
            None,
        )
        .await;
        let mut connection = Connection {
            name: "fixture".into(),
            host: address.ip().to_string(),
            port: address.port(),
            username: "fixture".into(),
            auth: AuthKind::Password,
            key_path: String::new(),
            jump_profile: None,
        };
        let mut declined = start_fixture(
            &sessions,
            &store,
            "declined",
            connection.clone(),
            "password-fixture",
        );
        let Event::HostKey { fingerprint, .. } = next(&mut declined).await else {
            panic!("host confirmation missing")
        };
        assert!(sessions.answer("declined", "SHA256:other", true).is_err());
        sessions.answer("declined", &fingerprint, false).unwrap();
        assert!(matches!(
            next(&mut declined).await,
            Event::Closed { error: true, .. }
        ));
        assert!(server_events.try_recv().is_err());
        assert!(store.host_fingerprint(&connection.host_id()).is_none());

        let mut password = start_fixture(&sessions, &store, "password", connection.clone(), "");
        let Event::HostKey {
            fingerprint: presented,
            ..
        } = next(&mut password).await
        else {
            panic!("host confirmation missing")
        };
        assert_eq!(presented, fingerprint);
        sessions.answer("password", &fingerprint, true).unwrap();
        assert!(matches!(
            next(&mut password).await,
            Event::SecretRequired { key: false, .. }
        ));
        sessions
            .answer_secret("password", Zeroizing::new("password-fixture".into()))
            .unwrap();
        assert_eq!(next(&mut server_events).await, ServerEvent::Password);
        assert_eq!(next(&mut server_events).await, ServerEvent::Pty(80, 24));
        assert_eq!(next(&mut server_events).await, ServerEvent::Shell);
        let prompt = output_until(&mut password, "ssh$ ").await;
        assert!(prompt.contains("\x1b[38;2;247;132;137mERROR\x1b[0m"));

        connection.auth = AuthKind::Key;
        connection.key_path = path.to_string_lossy().into_owned();
        let mut private = start_fixture(
            &sessions,
            &store,
            "private",
            connection.clone(),
            "key-fixture",
        );
        assert_eq!(next(&mut server_events).await, ServerEvent::Key);
        assert_eq!(next(&mut server_events).await, ServerEvent::Pty(80, 24));
        assert_eq!(next(&mut server_events).await, ServerEvent::Shell);
        output_until(&mut private, "ssh$ ").await;
        sessions
            .resize(
                "private",
                Size {
                    cols: 127,
                    rows: 41,
                },
            )
            .unwrap();
        assert_eq!(next(&mut server_events).await, ServerEvent::Resize(127, 41));
        sessions
            .input("private", "中🙂".as_bytes().to_vec())
            .unwrap();
        assert!(output_until(&mut private, "中🙂").await.contains("中🙂"));
        sessions.close("private");
        assert_eq!(next(&mut server_events).await, ServerEvent::Close);
        let private_closed = next(&mut private).await;
        assert!(
            matches!(private_closed, Event::Closed { error: false, .. }),
            "expected clean close, got {private_closed:?}"
        );
        sessions.input("password", b"still alive".to_vec()).unwrap();
        output_until(&mut password, "still alive").await;
        sessions.close("password");
        assert_eq!(next(&mut server_events).await, ServerEvent::Close);
        let password_closed = next(&mut password).await;
        assert!(
            matches!(password_closed, Event::Closed { error: false, .. }),
            "expected clean close, got {password_closed:?}"
        );
        server.abort();
        let _ = server.await;

        let replacement = TcpListener::bind(address).await.unwrap();
        let (replacement, mut auth_events) = run_fixture(
            replacement,
            client_key.public_key().clone(),
            PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap(),
            None,
            None,
        )
        .await;
        let mut changed = start_fixture(&sessions, &store, "changed", connection, "key-fixture");
        let Event::Closed {
            message,
            error: true,
        } = next(&mut changed).await
        else {
            panic!("changed host must be rejected")
        };
        assert!(message.contains("主机密钥已变更"), "{message}");
        assert!(auth_events.try_recv().is_err());
        replacement.abort();

        let logs = std::fs::read_dir(root.path().join("data/logs"))
            .unwrap()
            .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(logs.len(), 2);
        assert!(logs.iter().any(|log| log.contains("中🙂")));
        assert!(
            logs.iter()
                .all(|log| log.contains("ERROR shell") && !log.contains('\x1b'))
        );
    }
    #[tokio::test]
    #[cfg(any(target_os = "macos", windows))]
    async fn loopback_jump_independent_host_pins_and_sftp_channel_operations() {
        use crate::{
            model::Profile,
            sftp::{Request, Response, download, execute, upload},
            store::SecretEdit,
        };
        let root = tempfile::tempdir().unwrap();
        let remote = root.path().join("remote");
        std::fs::create_dir(&remote).unwrap();
        let store =
            Arc::new(Store::open(root.path().join("data"), Box::new(PlatformProtector)).unwrap());
        let sessions = Arc::new(Sessions::new(store.settings()));
        let client = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let key = || PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_address = target_listener.local_addr().unwrap();
        let jump_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let jump_address = jump_listener.local_addr().unwrap();
        let (server, _target_events) = run_fixture(
            target_listener,
            client.public_key().clone(),
            key(),
            None,
            Some(remote.clone()),
        )
        .await;
        let (proxy, _proxy_events) = run_fixture(
            jump_listener,
            client.public_key().clone(),
            key(),
            Some(target_address),
            None,
        )
        .await;
        let jump = Connection {
            name: "jump".into(),
            host: "127.0.0.1".into(),
            port: jump_address.port(),
            username: "fixture".into(),
            auth: AuthKind::Password,
            key_path: String::new(),
            jump_profile: None,
        };
        let target = Connection {
            name: "target".into(),
            port: target_address.port(),
            jump_profile: Some("jump-fixture".into()),
            ..jump.clone()
        };
        store
            .save_profile(
                Profile {
                    id: "jump-fixture".into(),
                    group: String::new(),
                    connection: jump.clone(),
                },
                SecretEdit::Replace {
                    value: "password-fixture".into(),
                },
                None,
            )
            .unwrap();
        let mut events = start_fixture(
            &sessions,
            &store,
            "proxy-sftp",
            target.clone(),
            "password-fixture",
        );
        for address in [jump.host_id(), target.host_id()] {
            let Event::HostKey {
                host, fingerprint, ..
            } = next(&mut events).await
            else {
                panic!("expected independent pin")
            };
            assert_eq!(host, address);
            sessions.answer("proxy-sftp", &fingerprint, true).unwrap();
        }
        assert!(output_until(&mut events, "ssh$ ").await.contains("shell"));
        assert_ne!(
            store.host_fingerprint(&target.host_id()),
            store.host_fingerprint(&jump.host_id())
        );
        let (sftp, cancelled, lease) = sessions.file_channel("proxy-sftp").await.unwrap();
        let call = |request| execute(&sftp, request, &cancelled);
        let Response::Listing { path, entries } =
            call(Request::List { path: ".".into() }).await.unwrap()
        else {
            panic!("no listing")
        };
        assert!(path.starts_with('/'), "{path:?}");
        assert!(entries.is_empty());
        let directory = format!("{path}/fixture");
        call(Request::Mkdir {
            path: directory.clone(),
        })
        .await
        .unwrap();
        let file = format!("{directory}/settings.conf");
        let bytes = b"enabled=true\n".to_vec();
        upload(
            &sftp,
            &file,
            &mut bytes.as_slice(),
            bytes.len() as u64,
            None,
            &cancelled,
        )
        .await
        .unwrap();
        let local_directory = remote.join("fixture");
        let local_file = local_directory.join("settings.conf");
        assert_eq!(std::fs::read(&local_file).unwrap(), bytes);
        assert!(
            upload(&sftp, &file, &mut &[0][..], 1, None, &cancelled)
                .await
                .is_err()
        );
        let mut fetched = Vec::new();
        download(&sftp, file.clone(), &mut fetched, None, &cancelled)
            .await
            .unwrap();
        assert_eq!(fetched, bytes);
        let interrupted = format!("{directory}/interrupted");
        assert!(
            upload(&sftp, &interrupted, &mut &[0][..], 2, None, &cancelled)
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_dir(&local_directory).unwrap().count(), 1);
        assert!(
            call(Request::Save {
                path: file.clone(),
                text: "conflict".into(),
                original: "stale data".into()
            })
            .await
            .is_err()
        );
        assert_eq!(std::fs::read(&local_file).unwrap(), bytes);
        #[cfg(unix)]
        let expected_text = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&local_file, std::fs::Permissions::from_mode(0o640)).unwrap();
            call(Request::Save {
                path: file.clone(),
                text: "enabled=false\n".into(),
                original: "enabled=true\n".into(),
            })
            .await
            .unwrap();
            assert_eq!(
                std::fs::metadata(&local_file).unwrap().permissions().mode() & 0o777,
                0o640
            );
            "enabled=false\n"
        };
        #[cfg(windows)]
        let expected_text = "enabled=true\n";
        match call(Request::Preview { path: file.clone() }).await.unwrap() {
            Response::Text { text } => assert_eq!(text, expected_text),
            _ => panic!("no preview"),
        }
        use tokio::io::AsyncReadExt;
        let wide = format!("{directory}/stream.bin");
        let length = 65 * 1024 * 1024;
        let mut source = tokio::io::repeat(0x79).take(length);
        upload(&sftp, &wide, &mut source, length, None, &cancelled)
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(local_directory.join("stream.bin"))
                .unwrap()
                .len(),
            length
        );
        let mut destination = tokio::fs::File::create(root.path().join("received"))
            .await
            .unwrap();
        download(&sftp, wide.clone(), &mut destination, None, &cancelled)
            .await
            .unwrap();
        assert_eq!(destination.metadata().await.unwrap().len(), length);
        call(Request::Delete {
            path: wide,
            directory: false,
        })
        .await
        .unwrap();
        call(Request::Delete {
            path: file,
            directory: false,
        })
        .await
        .unwrap();
        call(Request::Delete {
            path: directory,
            directory: true,
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read_dir(&remote).unwrap().count(), 0);
        sftp.close().await.unwrap();
        drop(lease);
        let (channel, cancelled, lease) = sessions.file_channel("proxy-sftp").await.unwrap();
        let (mut input, mut pending) = tokio::io::duplex(4096);
        let incomplete = format!("{path}/disconnected.bin");
        let transfer = tokio::spawn(async move {
            let result = upload(
                &channel,
                &incomplete,
                &mut pending,
                64 * 1024,
                None,
                &cancelled,
            )
            .await;
            let _ = channel.close().await;
            drop(lease);
            result
        });
        use tokio::io::AsyncWriteExt;
        input.write_all(&[0x79; 1024]).await.unwrap();
        timeout(Duration::from_secs(5), async {
            loop {
                if std::fs::read_dir(&remote)
                    .unwrap()
                    .any(|entry| entry.unwrap().metadata().unwrap().len() == 1024)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        sessions.close("proxy-sftp");
        assert!(transfer.await.unwrap().is_err());
        sessions.shutdown().await;
        assert!(sessions.file_channel("proxy-sftp").await.is_err());
        assert_eq!(std::fs::read_dir(&remote).unwrap().count(), 0);
        proxy.abort();
        server.abort();
    }

    #[tokio::test]
    async fn isolated_agent_signs_live_ssh_authentication() {
        use futures::stream;
        use russh::keys::agent::{client::AgentClient, server as agent_server};
        let root = tempfile::tempdir().unwrap();
        let store =
            Arc::new(Store::open(root.path().join("data"), Box::new(PlatformProtector)).unwrap());
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let server_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let name = format!("[{}]:{}", address.ip(), address.port());
        store
            .trust_host(
                &name,
                &server_key
                    .public_key()
                    .fingerprint(HashAlg::Sha256)
                    .to_string(),
            )
            .unwrap();
        let (server, mut events) =
            run_fixture(listener, key.public_key().clone(), server_key, None, None).await;
        let (client, service) = tokio::io::duplex(32 * 1024);
        let agent_task = tokio::spawn(agent_server::serve(stream::iter([Ok(service)]), ()));
        let mut agent = AgentClient::connect(client);
        agent.add_identity(&key, &[]).await.unwrap();
        let mut handle = client::connect(
            Arc::new(client::Config::default()),
            address,
            HostVerifier {
                host: name,
                store,
                sink: Arc::new(|_| Ok(())),
                decision: Default::default(),
                secret: Default::default(),
                cancelled: CancellationToken::new(),
            },
        )
        .await
        .unwrap();
        authenticate_agent_stream(&mut handle, "fixture", &mut agent)
            .await
            .unwrap();
        assert_eq!(next(&mut events).await, ServerEvent::Key);
        handle
            .disconnect(Disconnect::ByApplication, "fixture complete", "en")
            .await
            .unwrap();
        agent_task.abort();
        server.abort();
    }
}
