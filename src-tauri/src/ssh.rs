use crate::{
    ansi::{self, Highlighter, Utf8Chunks},
    delivery_input::Input,
    logging,
    model::{AuthKind, Connection, Settings},
    store::{SavedPassword, Store},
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
const PASSWORD_UPDATE_TTL: Duration = Duration::from_secs(60);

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
        request: u32,
    },
    Connected,
    PasswordUpdate {
        offer: PasswordOffer,
    },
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
    input: mpsc::Sender<Input>,
    #[cfg(windows)]
    connected: Arc<std::sync::atomic::AtomicBool>,
    size: watch::Sender<Size>,
    highlight: watch::Sender<bool>,
    decision: Arc<Mutex<Option<Decision>>>,
    secret: SecretRequest,
    passwords: Arc<PasswordUpdates>,
    cancelled: CancellationToken,
    finished: CancellationToken,
    files: Arc<FileChannel>,
    file_slots: Arc<Semaphore>,
}

#[derive(Default)]
struct SecretRequests {
    sequence: u32,
    pending: Option<oneshot::Sender<Zeroizing<String>>>,
}

type SecretRequest = Arc<Mutex<SecretRequests>>;

type FileChannel = tokio::sync::OnceCell<Arc<client::Handle<HostVerifier>>>;

enum SessionKind {
    Ssh(Connection, Credential, bool),
    Local(crate::local::Shell),
}

pub(crate) struct Credential {
    pub secret: Option<Zeroizing<String>>,
    pub saved_password: Option<SavedPassword>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PasswordOffer {
    reference: &'static str,
    name: String,
    jump: bool,
}

struct PendingPassword {
    offer: PasswordOffer,
    record: SavedPassword,
    value: Zeroizing<String>,
    expires: Option<Instant>,
}

struct PasswordUpdates(Mutex<Option<Vec<PendingPassword>>>);

impl PasswordUpdates {
    fn disable(&self) {
        self.0.lock().unwrap().take();
    }

    fn stage(&self, record: SavedPassword, value: Zeroizing<String>, name: String, jump: bool) {
        if let Some(pending) = self.0.lock().unwrap().as_mut() {
            pending.push(PendingPassword {
                offer: PasswordOffer {
                    reference: if jump { "jump" } else { "target" },
                    name,
                    jump,
                },
                record,
                value,
                expires: None,
            });
        }
    }

    fn publish(self: &Arc<Self>, sink: &Sink) -> Result<()> {
        let expires = Instant::now() + PASSWORD_UPDATE_TTL;
        let offers = {
            let mut guard = self.0.lock().unwrap();
            guard
                .as_mut()
                .into_iter()
                .flatten()
                .map(|pending| {
                    pending.expires = Some(expires);
                    pending.offer.clone()
                })
                .collect::<Vec<_>>()
        };
        if offers.is_empty() {
            return Ok(());
        }
        let updates = Arc::downgrade(self);
        tokio::spawn(async move {
            sleep_until(expires).await;
            if let Some(updates) = updates.upgrade() {
                updates.disable();
            }
        });
        for offer in offers {
            sink(Event::PasswordUpdate { offer })?;
        }
        Ok(())
    }

    fn answer(&self, reference: &str, save: bool, store: &Store) -> Result<()> {
        let mut guard = self.0.lock().unwrap();
        let pending = guard.as_mut().ok_or("密码更新确认已失效")?;
        let now = Instant::now();
        let index = pending
            .iter()
            .position(|candidate| {
                candidate.offer.reference == reference
                    && candidate.expires.is_some_and(|expires| now < expires)
            })
            .ok_or("密码更新确认已失效")?;
        let candidate = pending.remove(index);
        if save {
            store.replace_saved_password(candidate.record, candidate.value)?;
        }
        Ok(())
    }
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
    local_root: Option<std::path::PathBuf>,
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
            local_root: None,
            #[cfg(windows)]
            installing: false.into(),
        }
    }

    pub(crate) fn with_local_root(mut self, root: Option<std::path::PathBuf>) -> Self {
        self.local_root = root;
        self
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start(
        self: &Arc<Self>,
        id: String,
        mut connection: Connection,
        credential: Credential,
        allow_password_updates: bool,
        size: Size,
        highlight: bool,
        store: Arc<Store>,
        sink: Sink,
    ) -> Result<()> {
        connection.validate()?;
        self.start_session(
            id,
            SessionKind::Ssh(connection, credential, allow_password_updates),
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
        let passwords = Arc::new(PasswordUpdates(Mutex::new(
            matches!(&kind, SessionKind::Ssh(_, _, true)).then(Vec::new),
        )));
        #[cfg(windows)]
        let connected = Arc::new(std::sync::atomic::AtomicBool::new(false));
        entries.insert(
            id.clone(),
            Session {
                input,
                #[cfg(windows)]
                connected: connected.clone(),
                size,
                highlight,
                decision: decision.clone(),
                secret: secret_request.clone(),
                passwords: passwords.clone(),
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
        #[cfg(windows)]
        let sink: Sink = Arc::new(move |event| {
            if matches!(&event, Event::Connected) {
                connected.store(true, std::sync::atomic::Ordering::Release);
            }
            sink(event)
        });
        tauri::async_runtime::spawn(async move {
            let result = match kind {
                SessionKind::Local(shell) => {
                    crate::local::interact(
                        shell,
                        sessions.local_root.as_deref(),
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
                SessionKind::Ssh(connection, credential, _) => {
                    run_ssh(
                        connection,
                        credential,
                        decision,
                        secret_request,
                        &passwords,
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
            passwords.disable();
            let (message, error) = match result {
                Ok(message) => (message, false),
                Err(message) => (message, true),
            };
            cancelled.cancel();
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
        sender
            .try_send(Input::Keyboard(bytes))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => {
                    "SSH 写入队列已满，请缩小粘贴内容或稍后重试".into()
                }
                mpsc::error::TrySendError::Closed(_) => "SSH 连接已关闭".into(),
            })
    }

    #[cfg(windows)]
    pub(crate) fn delivery_target(
        &self,
        id: &str,
    ) -> Option<(mpsc::Sender<Input>, CancellationToken)> {
        let entries = self.entries.lock().unwrap();
        let session = entries.get(id)?;
        if session.input.is_closed()
            || session.cancelled.is_cancelled()
            || !session.connected.load(std::sync::atomic::Ordering::Acquire)
        {
            return None;
        }
        Some((session.input.clone(), session.cancelled.clone()))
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

    pub fn answer_secret(&self, id: &str, request: u32, value: Zeroizing<String>) -> Result<()> {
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
        let mut pending = pending.lock().unwrap();
        if pending.sequence != request {
            return Err("认证请求已结束".into());
        }
        let send = pending.pending.take().ok_or("当前会话未请求凭据")?;
        send.send(value).map_err(|_| "认证请求已结束".into())
    }

    pub fn answer_password_update(
        &self,
        id: &str,
        reference: &str,
        save: bool,
        store: &Store,
    ) -> Result<()> {
        let entries = self.entries.lock().unwrap();
        let entry = entries
            .get(id)
            .filter(|entry| !entry.cancelled.is_cancelled())
            .ok_or("连接已关闭")?;
        entry.passwords.answer(reference, save, store)
    }

    pub fn discard_password_updates(&self, id: &str) {
        if let Some(entry) = self.entries.lock().unwrap().get(id) {
            entry.passwords.disable();
        }
    }

    pub fn close(&self, id: &str) {
        if let Some(session) = self.entries.lock().unwrap().get(id) {
            session.passwords.disable();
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
        let request = {
            let mut requests = self.secret.lock().unwrap();
            requests.sequence += 1;
            requests.pending = Some(send);
            requests.sequence
        };
        (self.sink)(Event::SecretRequired {
            host: self.host.clone(),
            username: connection.username.clone(),
            key: connection.auth == AuthKind::Key,
            request,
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
    credential: Credential,
    decision: Arc<Mutex<Option<Decision>>>,
    secret_request: SecretRequest,
    passwords: &Arc<PasswordUpdates>,
    files: Arc<FileChannel>,
    file_slots: Arc<Semaphore>,
    input: mpsc::Receiver<Input>,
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
        result = timeout(HANDSHAKE_TIMEOUT, connect(&connection, credential, initial_size, host, passwords)) =>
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
        passwords,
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
    credential: Credential,
    size: Size,
    host: HostVerifier,
    passwords: &PasswordUpdates,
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
        let (jump, secret, saved_password) = host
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
        authenticate(
            &mut proxy,
            &jump,
            Credential {
                secret,
                saved_password,
            },
            &jump_host,
            passwords,
            true,
        )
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
    authenticate(&mut handle, connection, credential, &host, passwords, false).await?;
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
    credential: Credential,
    verifier: &HostVerifier,
    passwords: &PasswordUpdates,
    jump: bool,
) -> Result<()> {
    let Credential {
        secret,
        saved_password,
    } = credential;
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
            match result {
                Ok(result) if !result.success() => {
                    let saved_first = saved_password.as_ref().map(|_| first);
                    (verifier.sink)(Event::Warning {
                        message: "密码认证失败，请重新输入".into(),
                    })?;
                    let second = verifier.request_secret(connection).await?;
                    let changed = saved_first
                        .as_ref()
                        .is_some_and(|value| value.as_str() != second.as_str());
                    drop(saved_first);
                    let result = handle
                        .authenticate_password(&connection.username, second.as_str())
                        .await;
                    if let (Ok(result), Some(record)) = (&result, saved_password)
                        && changed
                        && result.success()
                    {
                        passwords.stage(record, second, connection.name.clone(), jump);
                    }
                    result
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
    mut input: mpsc::Receiver<Input>,
    mut size: watch::Receiver<Size>,
    mut highlight: watch::Receiver<bool>,
    mut settings: watch::Receiver<Settings>,
    store: &Store,
    connection: &Connection,
    archive: logging::Archive,
    sink: &Sink,
    cancelled: &CancellationToken,
    passwords: &Arc<PasswordUpdates>,
) -> Result<String> {
    let (mut reader, writer) = channel.split();
    #[cfg(windows)]
    let writer = Arc::new(writer);
    let write_cancelled = cancelled.child_token();
    let stop_writer = write_cancelled.clone();
    let mut writer_task = tokio::spawn(async move {
        let _: std::result::Result<(), russh::Error> = async {
            loop {
                tokio::select! {
                    _ = write_cancelled.cancelled() => break,
                    item = input.recv() => match item {
                        Some(Input::Keyboard(bytes)) => {
                            tokio::select! {
                                _ = write_cancelled.cancelled() => break,
                                result = writer.data_bytes(bytes) => result?,
                            }
                        }
                        #[cfg(windows)]
                        Some(Input::Line(line)) => {
                            use crate::delivery_input::WriteFailure;
                            let stop = line.stop();
                            let healthy = line.run(&write_cancelled, |bytes: &[u8]| {
                                let bytes = bytes.to_vec();
                                let count = bytes.len();
                                let writer = writer.clone();
                                let stop = stop.clone();
                                let session = write_cancelled.clone();
                                async move {
                                    // Dropping an active data_bytes cannot prove zero acceptance.
                                    tokio::select! {
                                        biased;
                                        _ = stop.cancelled() => Err(WriteFailure::Unknown),
                                        _ = session.cancelled() => Err(WriteFailure::Unknown),
                                        result = writer.data_bytes(bytes) => {
                                            result.map(|()| count).map_err(|_| WriteFailure::Unknown)
                                        }
                                    }
                                }
                            }).await;
                            if !healthy && !stop.is_cancelled() {
                                break;
                            }
                        }
                        None => break,
                    },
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
                        passwords.publish(sink)?;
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
    passwords.disable();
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
    use crate::{
        model::Profile,
        store::{PlatformProtector, SecretEdit},
    };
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
        retry_attempted: bool,
    }

    #[cfg(windows)]
    fn sftp_server() -> std::io::Result<std::path::PathBuf> {
        use std::path::PathBuf;
        let native = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32/OpenSSH/sftp-server.exe"));
        let test_server = std::env::var_os("TERMINAL_TEST_SFTP_SERVER").map(PathBuf::from);
        native
            .into_iter()
            .chain(test_server)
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
            if user == "same-password-fixture" && password == "password-fixture" {
                if std::mem::replace(&mut self.retry_attempted, true) {
                    return Ok(Auth::Accept);
                }
                return Ok(Auth::reject());
            }
            if (user == "fixture" && password == "password-fixture")
                || (user == "jump-fixture" && password == "proxy-password-fixture")
            {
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
                    retry_attempted: false,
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
                Credential {
                    secret: (!secret.is_empty()).then(|| Zeroizing::new(secret.into())),
                    saved_password: None,
                },
                false,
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
    async fn loopback_saved_password_retry_updates_only_the_confirmed_ssh_hop() {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(root.path().into(), Box::new(PlatformProtector)).unwrap());
        let sessions = Arc::new(Sessions::new(store.settings()));
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let jump_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_address = target_listener.local_addr().unwrap();
        let jump_address = jump_listener.local_addr().unwrap();
        let target_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let jump_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        for (id, address, user, host_key, jump_profile) in [
            ("jump", jump_address, "jump-fixture", &jump_key, None),
            (
                "target",
                target_address,
                "fixture",
                &target_key,
                Some("jump".into()),
            ),
        ] {
            let connection = Connection {
                name: id.into(),
                host: address.ip().to_string(),
                port: address.port(),
                username: user.into(),
                auth: AuthKind::Password,
                key_path: String::new(),
                jump_profile,
            };
            store
                .trust_host(
                    &connection.host_id(),
                    &host_key
                        .public_key()
                        .fingerprint(HashAlg::Sha256)
                        .to_string(),
                )
                .unwrap();
            store
                .save_profile(
                    Profile {
                        id: id.into(),
                        group: "fixtures".into(),
                        connection,
                    },
                    SecretEdit::Replace {
                        value: "old-fixture".into(),
                    },
                    None,
                )
                .unwrap();
        }
        let (target_server, _target_events) = run_fixture(
            target_listener,
            target_key.public_key().clone(),
            target_key,
            None,
            None,
        )
        .await;
        let (jump_server, _jump_events) = run_fixture(
            jump_listener,
            jump_key.public_key().clone(),
            jump_key,
            Some(target_address),
            None,
        )
        .await;
        let connect = |id: &str, profile: &str| {
            let (connection, secret, saved_password) = store.resolve(profile, true).unwrap();
            let (tx, rx) = mpsc::unbounded_channel();
            sessions
                .start(
                    id.into(),
                    connection,
                    Credential {
                        secret,
                        saved_password,
                    },
                    true,
                    Size { cols: 80, rows: 24 },
                    true,
                    store.clone(),
                    Arc::new(move |event| tx.send(event).map_err(|_| "fixture ended".into())),
                )
                .unwrap();
            rx
        };
        let matches_secret = |id, value| {
            store
                .resolve(id, true)
                .unwrap()
                .1
                .is_some_and(|secret| secret.as_str() == value)
        };

        async fn password(
            rx: &mut mpsc::UnboundedReceiver<Event>,
            expected_host: std::net::SocketAddr,
        ) -> u32 {
            assert!(matches!(next(rx).await, Event::Warning { .. }));
            let Event::SecretRequired {
                host,
                key: false,
                request,
                ..
            } = next(rx).await
            else {
                panic!("retry requires a new password");
            };
            assert_eq!(
                host,
                format!("[{}]:{}", expected_host.ip(), expected_host.port())
            );
            request
        }
        let mut failed = connect("failed", "target");
        let jump_request = password(&mut failed, jump_address).await;
        sessions
            .answer_secret(
                "failed",
                jump_request,
                Zeroizing::new("proxy-password-fixture".into()),
            )
            .unwrap();
        let target_request = password(&mut failed, target_address).await;
        assert!(
            sessions
                .answer_secret(
                    "failed",
                    jump_request,
                    Zeroizing::new("proxy-password-fixture".into())
                )
                .is_err()
        );
        sessions
            .answer_secret(
                "failed",
                target_request,
                Zeroizing::new("wrong-fixture".into()),
            )
            .unwrap();
        assert!(matches!(
            next(&mut failed).await,
            Event::Closed { error: true, .. }
        ));
        assert!(matches_secret("jump", "old-fixture"));

        let mut accepted = connect("accepted", "target");
        let jump_request = password(&mut accepted, jump_address).await;
        sessions
            .answer_secret(
                "accepted",
                jump_request,
                Zeroizing::new("proxy-password-fixture".into()),
            )
            .unwrap();
        let target_request = password(&mut accepted, target_address).await;
        sessions
            .answer_secret(
                "accepted",
                target_request,
                Zeroizing::new("password-fixture".into()),
            )
            .unwrap();
        let mut connected = false;
        let mut offers = Vec::new();
        while offers.len() < 2 {
            match next(&mut accepted).await {
                Event::Connected => connected = true,
                Event::PasswordUpdate { offer } => {
                    assert!(connected);
                    offers.push(offer);
                }
                Event::Closed { message, .. } => {
                    panic!("closed before offering password update: {message}")
                }
                _ => (),
            }
        }
        assert_eq!((offers[0].jump, offers[0].name.as_str()), (true, "jump"));
        assert_eq!((offers[1].jump, offers[1].name.as_str()), (false, "target"));
        assert!(matches_secret("target", "old-fixture"));
        assert!(
            sessions
                .answer_password_update("failed", offers[1].reference, true, &store)
                .is_err()
        );
        sessions
            .answer_password_update("accepted", offers[0].reference, false, &store)
            .unwrap();
        sessions
            .answer_password_update("accepted", offers[1].reference, true, &store)
            .unwrap();
        assert!(
            sessions
                .answer_password_update("accepted", offers[0].reference, true, &store)
                .is_err()
        );
        assert!(
            sessions
                .answer_password_update("accepted", offers[1].reference, true, &store)
                .is_err()
        );
        assert!(matches_secret("jump", "old-fixture"));
        assert!(matches_secret("target", "password-fixture"));

        let mut switched = connect("switched", "target");
        let jump_request = password(&mut switched, jump_address).await;
        sessions.discard_password_updates("switched");
        sessions
            .answer_secret(
                "switched",
                jump_request,
                Zeroizing::new("proxy-password-fixture".into()),
            )
            .unwrap();
        loop {
            match next(&mut switched).await {
                Event::Connected => break,
                Event::Closed { message, .. } => panic!("closed before starting shell: {message}"),
                _ => (),
            }
        }
        assert!(
            sessions
                .answer_password_update("switched", "jump", true, &store)
                .is_err()
        );
        let mut expired = connect("expired", "target");
        let jump_request = password(&mut expired, jump_address).await;
        sessions
            .answer_secret(
                "expired",
                jump_request,
                Zeroizing::new("proxy-password-fixture".into()),
            )
            .unwrap();
        loop {
            match next(&mut expired).await {
                Event::PasswordUpdate { offer } => {
                    assert!(offer.jump);
                    break;
                }
                Event::Closed { message, .. } => {
                    panic!("closed before offering password update: {message}")
                }
                _ => (),
            }
        }
        {
            let entries = sessions.entries.lock().unwrap();
            let mut updates = entries.get("expired").unwrap().passwords.0.lock().unwrap();
            updates.as_mut().unwrap()[0].expires = Some(Instant::now());
        }
        assert!(
            sessions
                .answer_password_update("expired", "jump", true, &store)
                .is_err()
        );
        assert!(matches_secret("jump", "old-fixture"));

        let mut connection = store.resolve("target", false).unwrap().0;
        connection.username = "same-password-fixture".into();
        connection.jump_profile = None;
        store
            .save_profile(
                Profile {
                    id: "same".into(),
                    group: "fixtures".into(),
                    connection,
                },
                SecretEdit::Replace {
                    value: "password-fixture".into(),
                },
                None,
            )
            .unwrap();
        let mut same = connect("same", "same");
        let request = password(&mut same, target_address).await;
        sessions
            .answer_secret("same", request, Zeroizing::new("password-fixture".into()))
            .unwrap();
        loop {
            match next(&mut same).await {
                Event::Connected => break,
                Event::Closed { message, .. } => panic!("closed before starting shell: {message}"),
                _ => (),
            }
        }
        let entries = sessions.entries.lock().unwrap();
        let updates = entries.get("same").unwrap().passwords.0.lock().unwrap();
        assert!(updates.as_ref().unwrap().is_empty());
        drop(updates);
        drop(entries);
        sessions.shutdown().await;
        jump_server.abort();
        target_server.abort();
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
        let Event::SecretRequired {
            key: false,
            request,
            ..
        } = next(&mut password).await
        else {
            panic!("password request missing")
        };
        sessions
            .answer_secret(
                "password",
                request,
                Zeroizing::new("password-fixture".into()),
            )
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
        #[cfg(windows)]
        {
            use crate::delivery_input::{Line, Outcome, Progress, now_ms};

            let (writer, _) = sessions.delivery_target("private").unwrap();
            let text = "fixture-ssh-delivery 中🙂";
            let progress = Progress::new();
            writer
                .send(Input::Line(Line {
                    text: text.into(),
                    cr: true,
                    interval_ms: 0,
                    expires_at: now_ms() + 8_000,
                    progress: progress.clone(),
                }))
                .await
                .unwrap();
            assert_eq!(
                timeout(Duration::from_secs(5), progress.settled())
                    .await
                    .unwrap(),
                Outcome::Written {
                    body_bytes: text.len(),
                    cr: true
                }
            );
            let echoed = output_until(&mut private, text).await;
            assert_eq!(echoed.matches(text).count(), 1);
        }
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
