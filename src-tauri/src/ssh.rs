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
    sync::{mpsc, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, String>;
type Sink = Arc<dyn Fn(Event) -> Result<()> + Send + Sync>;
const DISPLAY_DELAY: Duration = Duration::from_millis(18);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(120);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Size {
    cols: u32,
    rows: u32,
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
    Connected,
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
    cancelled: CancellationToken,
    finished: CancellationToken,
}

struct Decision {
    fingerprint: String,
    answer: oneshot::Sender<bool>,
}

pub struct Sessions {
    entries: Mutex<HashMap<String, Session>>,
    settings: watch::Sender<Settings>,
    stopping: CancellationToken,
    #[cfg(windows)]
    installing: std::sync::atomic::AtomicBool,
}

impl Sessions {
    pub fn new(settings: Settings) -> Self {
        Self {
            entries: Mutex::default(),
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
        if id.is_empty() || id.len() > 100 {
            return Err("连接 ID 无效".into());
        }
        if connection.auth == AuthKind::Password && secret.as_ref().is_none_or(|v| v.is_empty()) {
            return Err("请输入 SSH 密码".into());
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
        let (highlight, highlight_rx) = watch::channel(highlight);
        let cancelled = self.stopping.child_token();
        let finished = CancellationToken::new();
        let decision = Arc::new(Mutex::new(None));
        entries.insert(
            id.clone(),
            Session {
                input,
                size,
                highlight,
                decision: decision.clone(),
                cancelled: cancelled.clone(),
                finished: finished.clone(),
            },
        );
        let sessions = self.clone();
        let settings = self.settings.subscribe();
        tauri::async_runtime::spawn(async move {
            let host = HostVerifier {
                host: connection.host_id(),
                store: store.clone(),
                sink: sink.clone(),
                decision,
                cancelled: cancelled.clone(),
            };
            let handshake = tokio::select! {
                _ = cancelled.cancelled() => Ok(None),
                result = timeout(HANDSHAKE_TIMEOUT, connect(&connection, secret, *size_rx.borrow(), host)) => {
                    result.map_err(|_| "SSH 握手超时".to_string()).and_then(|inner| inner.map(Some))
                }
            };
            let result = match handshake {
                Ok(Some((mut handle, channel))) => {
                    let result = interact(
                        channel,
                        input_rx,
                        size_rx,
                        highlight_rx,
                        settings,
                        &store,
                        &connection,
                        &sink,
                        &cancelled,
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
                    let _ = timeout(Duration::from_secs(2), &mut handle).await;
                    result
                }
                Ok(None) => Ok("连接已关闭".into()),
                Err(error) => Err(error),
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

struct HostVerifier {
    host: String,
    store: Arc<Store>,
    sink: Sink,
    decision: Arc<Mutex<Option<Decision>>>,
    cancelled: CancellationToken,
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

async fn connect(
    connection: &Connection,
    secret: Option<Zeroizing<String>>,
    size: Size,
    host: HostVerifier,
) -> Result<(client::Handle<HostVerifier>, SshChannel)> {
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        keepalive_max: 3,
        ..Default::default()
    };
    let mut handle = client::connect(
        Arc::new(config),
        (connection.host.as_str(), connection.port),
        host,
    )
    .await
    .map_err(|e| format!("SSH 连接失败：{}", e.0))?;
    let result = match connection.auth {
        AuthKind::Password => {
            handle
                .authenticate_password(
                    &connection.username,
                    secret.as_ref().map_or("", |s| s.as_str()),
                )
                .await
        }
        AuthKind::Key => {
            let path = connection.key_path.clone();
            let private = tokio::task::spawn_blocking(move || {
                russh::keys::load_secret_key(
                    path,
                    secret
                        .as_ref()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.as_str()),
                )
            })
            .await
            .map_err(|_| "读取私钥任务异常")?
            .map_err(|e| format!("读取私钥失败，请检查路径和口令：{e}"))?;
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
    Ok((handle, channel))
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

fn current_rules(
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

fn emit_bytes(sink: &Sink, bytes: Vec<u8>) -> Result<()> {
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
        .then(|| logging::spawn(store.log_dir(&config), connection, config.logs));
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
                    Some(ChannelMsg::ExitStatus { exit_status }) => exit = format!("远程会话已退出（{exit_status}）"),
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
            _: Channel<Msg>,
            reply: ChannelOpenHandle,
            _: &mut Session,
        ) -> std::result::Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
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
            session.data(channel, bytes.to_vec())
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
                Some(Zeroizing::new(secret.into())),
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
        let (server, mut server_events) =
            run_fixture(listener, client_key.public_key().clone(), host_key).await;
        let mut connection = Connection {
            name: "fixture".into(),
            host: address.ip().to_string(),
            port: address.port(),
            username: "fixture".into(),
            auth: AuthKind::Password,
            key_path: String::new(),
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

        let mut password = start_fixture(
            &sessions,
            &store,
            "password",
            connection.clone(),
            "password-fixture",
        );
        let Event::HostKey {
            fingerprint: presented,
            ..
        } = next(&mut password).await
        else {
            panic!("host confirmation missing")
        };
        assert_eq!(presented, fingerprint);
        sessions.answer("password", &fingerprint, true).unwrap();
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
}
