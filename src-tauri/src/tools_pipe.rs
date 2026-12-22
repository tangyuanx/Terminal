mod windows;

use crate::{
    delivery_input::{Input, Line, MAX_LINE, Outcome, Progress, now_ms},
    ssh::Sessions,
};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Emitter, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::NamedPipeServer,
    sync::{Semaphore, mpsc, oneshot},
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;
use windows::{Peer, Security};

const MAX_FRAME: usize = 128 * 1024;
const MAX_CONNECTIONS: usize = 32;
const MAX_GRANTS: usize = 16;
const MAX_RECORDS: usize = 16_384;
const CLAIM_WINDOW: Duration = Duration::from_secs(15);
const FRAME_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
struct Header {
    v: u32,
    id: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum Operation {
    Bind {
        window: String,
        x: i32,
        y: i32,
    },
    Claim {
        instance: String,
        capability: String,
    },
    WriteLine {
        instance: String,
        capability: String,
        text: String,
        cr: bool,
        character_interval: u16,
        expires_at: u64,
    },
    Cancel {
        instance: String,
        capability: String,
        request_id: String,
    },
    Revoke {
        instance: String,
        capability: String,
    },
}

type Target = (mpsc::Sender<Input>, CancellationToken);

struct Bind {
    ticket: String,
    point: (i32, i32),
    client_point: Option<(i32, i32)>,
    candidate: Option<Candidate>,
    reply: oneshot::Sender<Result<Candidate, &'static str>>,
}

struct Candidate {
    id: String,
    label: String,
    target: Target,
}

#[derive(Clone, Serialize)]
struct Hit {
    ticket: String,
    x: i32,
    y: i32,
    app: String,
    pid: u32,
}

struct Grant {
    instance: String,
    peer: Arc<Peer>,
    offered: Instant,
    claimed: bool,
}

struct Active {
    capability: String,
    progress: Arc<Progress>,
}

struct Record {
    capability: String,
    digest: Option<hmac::Tag>,
    progress: Arc<Progress>,
}

struct Instance {
    target: Target,
    active: Option<Active>,
    records: HashMap<String, Record>,
}

#[derive(Default)]
struct Registry {
    instances: HashMap<String, Instance>,
    grants: HashMap<String, Grant>,
    pending: Option<Bind>,
}

impl Registry {
    fn revoke(&mut self, capability: &str) {
        if let Some(grant) = self.grants.remove(capability)
            && let Some(active) = self
                .instances
                .get(&grant.instance)
                .and_then(|target| target.active.as_ref())
            && active.capability == capability
        {
            active.progress.cancel();
        }
    }

    fn prune(&mut self) {
        let dead: Vec<_> = self
            .grants
            .iter()
            .filter(|(_, grant)| {
                !grant.peer.alive()
                    || (!grant.claimed && grant.offered.elapsed() >= CLAIM_WINDOW)
                    || self
                        .instances
                        .get(&grant.instance)
                        .is_none_or(|instance| instance.target.1.is_cancelled())
            })
            .map(|(capability, _)| capability.clone())
            .collect();
        for capability in dead {
            self.revoke(&capability);
        }
        self.instances
            .retain(|_, instance| !instance.target.1.is_cancelled());
    }

    fn authorized(&self, instance: &str, capability: &str, peer: &Peer, claimed: bool) -> bool {
        self.grants.get(capability).is_some_and(|grant| {
            grant.instance == instance && grant.peer.same(peer) && (!claimed || grant.claimed)
        })
    }

    fn has_capacity(&self) -> bool {
        self.instances
            .values()
            .map(|instance| instance.records.len())
            .sum::<usize>()
            < MAX_RECORDS
    }
}

pub(crate) struct Hub {
    sessions: Arc<Sessions>,
    registry: Mutex<Registry>,
    shutdown: CancellationToken,
    digest_key: hmac::Key,
}

impl Hub {
    pub(crate) fn new(sessions: Arc<Sessions>) -> Result<Arc<Self>, std::io::Error> {
        let mut key = [0u8; 32];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| std::io::Error::other("randomness unavailable"))?;
        Ok(Arc::new(Self {
            sessions,
            registry: Mutex::default(),
            shutdown: CancellationToken::new(),
            digest_key: hmac::Key::new(hmac::HMAC_SHA256, &key),
        }))
    }

    pub(crate) fn stop(&self) {
        self.shutdown.cancel();
        let mut registry = self.registry.lock().unwrap();
        for instance in registry.instances.values() {
            if let Some(active) = &instance.active {
                active.progress.cancel();
            }
        }
        *registry = Registry::default();
    }

    pub(crate) fn start(self: &Arc<Self>, window: WebviewWindow) {
        let hub = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = hub.listen(window).await {
                hub.stop();
                // Do not report pipe messages, process metadata, grants or terminal input.
                eprintln!(
                    "Tools background delivery pipe unavailable ({:?})",
                    error.raw_os_error()
                );
            }
        });
    }

    async fn listen(self: &Arc<Self>, window: WebviewWindow) -> std::io::Result<()> {
        let security = Arc::new(Security::current()?);
        let name = format!(r"\\.\pipe\orca-terminal-tools-v1-{}", std::process::id());
        let mut listener = security.create_pipe(&name, true, MAX_CONNECTIONS + 1)?;
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        let mut sweep = tokio::time::interval(Duration::from_millis(250));
        loop {
            let permit = tokio::select! {
                _ = self.shutdown.cancelled() => return Ok(()),
                _ = sweep.tick() => {
                    self.registry.lock().unwrap().prune();
                    continue;
                }
                permit = slots.clone().acquire_owned() => permit.expect("pipe slots are never closed"),
            };
            tokio::select! {
                _ = self.shutdown.cancelled() => return Ok(()),
                _ = sweep.tick() => {
                    self.registry.lock().unwrap().prune();
                    continue;
                }
                connection = listener.connect() => connection?,
            }
            // Create the replacement before handing the connected instance off.
            let pipe = std::mem::replace(
                &mut listener,
                security.create_pipe(&name, false, MAX_CONNECTIONS + 1)?,
            );
            let hub = self.clone();
            let window = window.clone();
            let security = security.clone();
            tokio::spawn(async move {
                let _permit = permit;
                hub.serve(pipe, &window, &security).await;
            });
        }
    }

    async fn serve(&self, mut pipe: NamedPipeServer, window: &WebviewWindow, security: &Security) {
        let Ok(Some(frame)) = timeout(FRAME_TIMEOUT, read_frame(&mut pipe)).await else {
            return;
        };
        let Ok(peer) = security.peer(&pipe) else {
            return;
        };
        let Ok(Header { v, id }) = serde_json::from_slice::<Header>(&frame) else {
            return;
        };
        if !uuid(&id) {
            return;
        }
        let mut extra = [0_u8; 1];
        let result = if v != 1 {
            json!(Outcome::empty("unsupported"))
        } else if let Ok(operation) = serde_json::from_slice::<Operation>(&frame) {
            tokio::select! {
                biased;
                _ = self.shutdown.cancelled() => return,
                _ = pipe.read(&mut extra) => return,
                result = self.dispatch(window, peer, &id, operation) => result,
            }
        } else {
            json!(Outcome::empty("invalid"))
        };
        let mut response = result;
        response["v"] = json!(1);
        response["id"] = json!(id);
        let Ok(mut bytes) = serde_json::to_vec(&response) else {
            return;
        };
        bytes.push(b'\n');
        if timeout(FRAME_TIMEOUT, pipe.write_all(&bytes))
            .await
            .is_ok_and(|result| result.is_ok())
        {
            // Leave the instance connected while the client reads its response.
            let _ = timeout(Duration::from_secs(1), pipe.read(&mut extra)).await;
        }
    }

    async fn dispatch(
        &self,
        window: &WebviewWindow,
        peer: Arc<Peer>,
        id: &str,
        operation: Operation,
    ) -> Value {
        match operation {
            Operation::Bind { window: hwnd, x, y } => self.bind(window, peer, hwnd, (x, y)).await,
            Operation::Claim {
                instance,
                capability,
            } => {
                let mut registry = self.registry.lock().unwrap();
                registry.prune();
                if registry.authorized(&instance, &capability, &peer, false) {
                    registry.grants.get_mut(&capability).unwrap().claimed = true;
                    json!({ "status": "claimed" })
                } else {
                    json!(Outcome::empty("stale"))
                }
            }
            Operation::WriteLine {
                instance,
                capability,
                text,
                cr,
                character_interval,
                expires_at,
            } => {
                let submission = self.write(
                    &peer,
                    &instance,
                    capability,
                    id.to_owned(),
                    Line {
                        text,
                        cr,
                        interval_ms: character_interval,
                        expires_at,
                        progress: Progress::new(),
                    },
                );
                json!(match submission {
                    Ok((progress, newly_queued)) => {
                        // Only the originating socket owns the cancellation-on-disconnect
                        // guard. A duplicate reader must never cancel the original.
                        let _cancel = newly_queued.then(|| CancelOnDrop(progress.clone()));
                        progress.settled().await
                    }
                    Err(outcome) => outcome,
                })
            }
            Operation::Cancel {
                instance,
                capability,
                request_id,
            } => {
                let mut result = json!(
                    match self.cancel(&peer, &instance, capability, &request_id) {
                        Ok(progress) => timeout(Duration::from_secs(2), progress.settled())
                            .await
                            .unwrap_or(Outcome::Unknown),
                        Err(outcome) => outcome,
                    }
                );
                result["requestId"] = json!(request_id);
                result
            }
            Operation::Revoke {
                instance,
                capability,
            } => {
                let mut registry = self.registry.lock().unwrap();
                registry.prune();
                if registry.authorized(&instance, &capability, &peer, false) {
                    registry.revoke(&capability);
                    json!({ "status": "revoked" })
                } else {
                    json!(Outcome::empty("stale"))
                }
            }
        }
    }

    async fn bind(
        &self,
        window: &WebviewWindow,
        peer: Arc<Peer>,
        hwnd: String,
        point: (i32, i32),
    ) -> Value {
        let no_pane = || json!(Outcome::empty("no-pane"));
        let Some(root) =
            root_handle(window).filter(|root| hwnd.parse::<usize>().ok() == Some(*root))
        else {
            return no_pane();
        };
        let Some(ticket) = random_hex::<16>() else {
            return json!(Outcome::empty("denied"));
        };
        let Some(capability) = random_hex::<32>() else {
            return json!(Outcome::empty("denied"));
        };
        let (reply, receiver) = oneshot::channel();
        {
            let mut registry = self.registry.lock().unwrap();
            registry.prune();
            if registry.pending.is_some() || registry.grants.len() >= MAX_GRANTS {
                return json!(Outcome::empty("busy"));
            }
            registry.pending = Some(Bind {
                ticket: ticket.clone(),
                point,
                client_point: None,
                candidate: None,
                reply,
            });
        }
        let _pending = PendingOnDrop {
            hub: self,
            window,
            ticket: &ticket,
        };
        let Some((x, y)) = windows::physical_hit(root, point.0, point.1) else {
            return no_pane();
        };
        {
            let mut registry = self.registry.lock().unwrap();
            if let Some(request) = &mut registry.pending {
                request.client_point = Some((x, y));
            }
        }
        let hit = Hit {
            ticket: ticket.clone(),
            x,
            y,
            app: peer.image(),
            pid: peer.pid,
        };
        if window
            .emit_to(window.label(), "tools-delivery-hit", hit)
            .is_err()
        {
            return no_pane();
        }
        let candidate = match timeout(Duration::from_secs(52), receiver).await {
            Ok(Ok(Ok(candidate))) => candidate,
            Ok(Ok(Err(code))) => return json!(Outcome::empty(code)),
            _ => return json!(Outcome::empty("denied")),
        };
        let mut registry = self.registry.lock().unwrap();
        if registry.grants.len() >= MAX_GRANTS {
            return json!(Outcome::empty("busy"));
        }
        if self.shutdown.is_cancelled() || candidate.target.1.is_cancelled() || !peer.alive() {
            return json!(Outcome::empty("stale"));
        }
        registry
            .instances
            .entry(candidate.id.clone())
            .or_insert_with(|| Instance {
                target: candidate.target,
                active: None,
                records: HashMap::new(),
            });
        registry.grants.insert(
            capability.clone(),
            Grant {
                instance: candidate.id.clone(),
                peer,
                offered: Instant::now(),
                claimed: false,
            },
        );
        json!({
            "status": "bound",
            "instance": candidate.id,
            "capability": capability,
            "label": candidate.label,
            "maxLineBytes": MAX_LINE,
        })
    }

    pub(crate) fn capture(
        &self,
        window: &WebviewWindow,
        ticket: &str,
        instance: &str,
        label: &str,
    ) -> bool {
        let mut registry = self.registry.lock().unwrap();
        let Some(bind) = registry
            .pending
            .as_mut()
            .filter(|bind| bind.ticket == ticket)
        else {
            return false;
        };
        if bind.candidate.is_some() || !identity(instance) || label.is_empty() {
            return false;
        }
        let native_hit = root_handle(window)
            .and_then(|root| windows::physical_hit(root, bind.point.0, bind.point.1));
        if native_hit.is_none() || native_hit != bind.client_point {
            return false;
        }
        let Some(target) = self.sessions.delivery_target(instance) else {
            return false;
        };
        let label = label
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        bind.candidate = Some(Candidate {
            id: instance.to_owned(),
            label,
            target,
        });
        true
    }

    pub(crate) fn answer(&self, ticket: &str, approved: bool) {
        let mut registry = self.registry.lock().unwrap();
        if registry
            .pending
            .as_ref()
            .is_some_and(|bind| bind.ticket == ticket)
        {
            let bind = registry.pending.take().unwrap();
            let result = match bind.candidate {
                Some(candidate) if approved => Ok(candidate),
                Some(_) => Err("denied"),
                None => Err("no-pane"),
            };
            let _ = bind.reply.send(result);
        }
    }

    pub(crate) fn revoke_instance(&self, instance: &str) -> bool {
        let mut registry = self.registry.lock().unwrap();
        registry.prune();
        let ids: Vec<_> = registry
            .grants
            .iter()
            .filter(|(_, grant)| grant.instance == instance)
            .map(|(capability, _)| capability.clone())
            .collect();
        for id in &ids {
            registry.revoke(id);
        }
        !ids.is_empty()
    }

    fn write(
        &self,
        peer: &Peer,
        instance: &str,
        capability: String,
        id: String,
        line: Line,
    ) -> Result<(Arc<Progress>, bool), Outcome> {
        if line.text.len() > MAX_LINE
            || line.text.contains(['\r', '\n', '\0'])
            || line.interval_ms > 1000
            || line.expires_at > now_ms().saturating_add(5 * 60_000)
        {
            return Err(Outcome::empty("invalid"));
        }
        let mut digest = hmac::Context::with_key(&self.digest_key);
        digest.update(&line.expires_at.to_le_bytes());
        digest.update(&line.interval_ms.to_le_bytes());
        digest.update(&[u8::from(line.cr)]);
        digest.update(line.text.as_bytes());
        let digest = digest.sign();
        let mut registry = self.registry.lock().unwrap();
        registry.prune();
        if !registry.authorized(instance, &capability, peer, true) {
            return Err(Outcome::empty("stale"));
        }
        let room = registry.has_capacity();
        let session = registry
            .instances
            .get_mut(instance)
            .ok_or_else(|| Outcome::empty("stale"))?;
        if let Some(existing) = session.records.get(&id) {
            if existing.capability != capability
                || existing
                    .digest
                    .as_ref()
                    .is_some_and(|previous| previous.as_ref() != digest.as_ref())
            {
                return Err(Outcome::empty("invalid"));
            }
            return Ok((existing.progress.clone(), false));
        }
        if !room {
            return Err(Outcome::empty("invalid"));
        }
        if now_ms() >= line.expires_at {
            return Err(Outcome::empty("expired"));
        }
        if session
            .active
            .as_ref()
            .is_some_and(|active| !active.progress.is_settled())
        {
            return Err(Outcome::empty("busy"));
        }
        let permit = session
            .target
            .0
            .try_reserve()
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(()) => Outcome::empty("busy"),
                mpsc::error::TrySendError::Closed(()) => Outcome::empty("stale"),
            })?;
        let progress = line.progress.clone();
        session.active = Some(Active {
            capability: capability.clone(),
            progress: progress.clone(),
        });
        session.records.insert(
            id,
            Record {
                capability,
                digest: Some(digest),
                progress: progress.clone(),
            },
        );
        permit.send(Input::Line(line));
        Ok((progress, true))
    }

    fn cancel(
        &self,
        peer: &Peer,
        instance: &str,
        capability: String,
        id: &str,
    ) -> Result<Arc<Progress>, Outcome> {
        if !uuid(id) {
            return Err(Outcome::Unknown);
        }
        let mut registry = self.registry.lock().unwrap();
        registry.prune();
        if !registry.authorized(instance, &capability, peer, true) {
            // An old write may have completed before reconnect or revocation.
            return Err(Outcome::Unknown);
        }
        let room = registry.has_capacity();
        let target = registry
            .instances
            .get_mut(instance)
            .ok_or(Outcome::Unknown)?;
        if let Some(record) = target.records.get(id) {
            if record.capability == capability {
                record.progress.cancel();
                return Ok(record.progress.clone());
            }
            return Err(Outcome::Unknown);
        }
        if !room {
            return Err(Outcome::Unknown);
        }
        let progress = Progress::new();
        progress.cancel();
        target.records.insert(
            id.to_owned(),
            Record {
                capability,
                digest: None,
                progress: progress.clone(),
            },
        );
        Ok(progress)
    }
}

struct PendingOnDrop<'a> {
    hub: &'a Hub,
    window: &'a WebviewWindow,
    ticket: &'a str,
}

impl Drop for PendingOnDrop<'_> {
    fn drop(&mut self) {
        self.hub.answer(self.ticket, false);
        let _ = self
            .window
            .emit_to(self.window.label(), "tools-delivery-end", self.ticket);
    }
}

struct CancelOnDrop(Arc<Progress>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn root_handle(window: &WebviewWindow) -> Option<usize> {
    (window.label() == "main")
        .then(|| window.hwnd().ok())
        .flatten()
        .map(|hwnd| hwnd.0 as usize)
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase(),
        })
}

fn identity(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn random_hex<const N: usize>() -> Option<String> {
    let mut bytes = [0_u8; N];
    SystemRandom::new().fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

async fn read_frame(pipe: &mut NamedPipeServer) -> Option<Vec<u8>> {
    let mut frame = Vec::new();
    let mut buffer = [0_u8; 4096];
    loop {
        let count = pipe.read(&mut buffer).await.ok()?;
        if count == 0 || frame.len() + count > MAX_FRAME {
            return None;
        }
        let piece = &buffer[..count];
        if let Some(end) = piece.iter().position(|&byte| byte == b'\n') {
            if end + 1 != count {
                return None;
            }
            frame.extend_from_slice(&piece[..end]);
            return Some(frame);
        }
        frame.extend_from_slice(piece);
    }
}
