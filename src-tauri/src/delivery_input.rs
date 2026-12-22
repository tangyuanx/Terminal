#[cfg(windows)]
use serde::Serialize;
#[cfg(windows)]
use std::{
    io::{self, Write},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use tokio::sync::watch;
#[cfg(windows)]
use tokio_util::sync::CancellationToken;

pub(crate) enum Input {
    Keyboard(Vec<u8>),
    #[cfg(windows)]
    Line(Line),
}

#[cfg(windows)]
pub(crate) const MAX_LINE: usize = 16 * 1024;

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Outcome {
    Written {
        body_bytes: usize,
        cr: bool,
    },
    NotWritten {
        code: &'static str,
        body_bytes: usize,
        cr: bool,
    },
    Partial {
        body_bytes: usize,
        cr: bool,
    },
    Unknown,
}

#[cfg(windows)]
impl Outcome {
    pub(crate) fn empty(code: &'static str) -> Self {
        Self::NotWritten {
            code,
            body_bytes: 0,
            cr: false,
        }
    }
}

#[cfg(windows)]
enum Phase {
    Queued,
    Writing,
    Done,
}

#[cfg(windows)]
pub(crate) struct Progress {
    phase: Mutex<Phase>,
    result: watch::Sender<Option<Outcome>>,
    stop: CancellationToken,
}

#[cfg(windows)]
impl Progress {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            phase: Mutex::new(Phase::Queued),
            result: watch::channel(None).0,
            stop: CancellationToken::new(),
        })
    }

    fn begin(&self, expires_at: u64, session: &CancellationToken) -> bool {
        let mut phase = self.phase.lock().unwrap();
        if !matches!(*phase, Phase::Queued) {
            return false;
        }
        if session.is_cancelled() || now_ms() >= expires_at {
            let code = if session.is_cancelled() {
                "stale"
            } else {
                "expired"
            };
            self.result.send_replace(Some(Outcome::empty(code)));
            *phase = Phase::Done;
            return false;
        }
        *phase = Phase::Writing;
        true
    }

    pub(crate) fn cancel(&self) {
        let mut phase = self.phase.lock().unwrap();
        self.stop.cancel();
        if matches!(*phase, Phase::Queued) {
            self.result.send_replace(Some(Outcome::empty("cancelled")));
            *phase = Phase::Done;
        }
    }

    fn finish(&self, result: Outcome) {
        let mut phase = self.phase.lock().unwrap();
        if !matches!(*phase, Phase::Done) {
            self.result.send_replace(Some(result));
            *phase = Phase::Done;
        }
    }

    fn dropped(&self) {
        let mut phase = self.phase.lock().unwrap();
        let result = match *phase {
            Phase::Queued => Outcome::empty("stale"),
            Phase::Writing => Outcome::Unknown,
            Phase::Done => return,
        };
        self.result.send_replace(Some(result));
        *phase = Phase::Done;
    }

    pub(crate) fn is_settled(&self) -> bool {
        self.result.borrow().is_some()
    }

    pub(crate) async fn settled(&self) -> Outcome {
        let mut result = self.result.subscribe();
        loop {
            if let Some(outcome) = *result.borrow_and_update() {
                return outcome;
            }
            if result.changed().await.is_err() {
                return Outcome::Unknown;
            }
        }
    }
}

#[cfg(windows)]
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(windows)]
pub(crate) struct Line {
    pub(crate) text: String,
    pub(crate) cr: bool,
    pub(crate) interval_ms: u16,
    pub(crate) expires_at: u64,
    pub(crate) progress: Arc<Progress>,
}

#[cfg(windows)]
impl Drop for Line {
    fn drop(&mut self) {
        self.progress.dropped();
    }
}

#[cfg(windows)]
pub(crate) enum WriteFailure {
    // The writer did not accept bytes from this attempt.
    Unwritten,
    // An asynchronous writer may have accepted a prefix before it failed.
    Unknown,
}

#[cfg(windows)]
impl Line {
    pub(crate) async fn run<F>(
        self,
        session: &CancellationToken,
        mut write: impl FnMut(&[u8]) -> F,
    ) -> bool
    where
        F: Future<Output = Result<usize, WriteFailure>>,
    {
        let body = self.text.as_bytes();
        let mut packet = Vec::new();
        if self.interval_ms == 0 && self.cr {
            packet.extend_from_slice(body);
            packet.push(b'\r');
        }
        if !self.progress.begin(self.expires_at, session) {
            return true;
        }
        let mut body_bytes = 0;
        let mut sent_cr = false;
        loop {
            if self.progress.stop.is_cancelled() || session.is_cancelled() {
                let result = if body_bytes == 0 {
                    Outcome::empty(if session.is_cancelled() {
                        "stale"
                    } else {
                        "cancelled"
                    })
                } else {
                    Outcome::Partial {
                        body_bytes,
                        cr: false,
                    }
                };
                self.progress.finish(result);
                return true;
            }
            let bytes = if self.interval_ms == 0 && self.cr {
                &packet[body_bytes..]
            } else if body_bytes < body.len() {
                let mut end = body.len();
                if self.interval_ms > 0 {
                    // A PTY write can split a UTF-8 code point. Finish that point
                    // before applying the next configured interval.
                    end = body_bytes + 1;
                    while end < body.len() && !self.text.is_char_boundary(end) {
                        end += 1;
                    }
                }
                &body[body_bytes..end]
            } else if self.cr {
                b"\r"
            } else {
                break;
            };
            let count = match write(bytes).await {
                Ok(count) if count > 0 && count <= bytes.len() => count,
                Err(WriteFailure::Unknown) => {
                    self.progress.finish(Outcome::Unknown);
                    return false;
                }
                _ => {
                    let result = if body_bytes == 0 {
                        Outcome::empty("stale")
                    } else {
                        Outcome::Partial {
                            body_bytes,
                            cr: false,
                        }
                    };
                    self.progress.finish(result);
                    return false;
                }
            };
            let total = body_bytes + count;
            body_bytes = total.min(body.len());
            sent_cr = total > body.len();
            if sent_cr || (body_bytes == body.len() && !self.cr) {
                break;
            }
            if self.interval_ms > 0
                && body_bytes < body.len()
                && self.text.is_char_boundary(body_bytes)
            {
                tokio::select! {
                    _ = self.progress.stop.cancelled() => (),
                    _ = session.cancelled() => (),
                    _ = tokio::time::sleep(Duration::from_millis(self.interval_ms.into())) => (),
                }
            }
        }
        self.progress.finish(Outcome::Written {
            body_bytes,
            cr: sent_cr,
        });
        true
    }

    pub(crate) async fn local(self, session: &CancellationToken, writer: &mut dyn Write) -> bool {
        self.run(session, |bytes: &[u8]| {
            let result = loop {
                match writer.write(bytes) {
                    Ok(count) if count > 0 => {
                        break writer
                            .flush()
                            .map(|()| count)
                            .map_err(|_| WriteFailure::Unknown);
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    _ => break Err(WriteFailure::Unwritten),
                }
            };
            std::future::ready(result)
        })
        .await
    }

    pub(crate) fn stop(&self) -> CancellationToken {
        self.progress.stop.clone()
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::future::ready;

    fn line(text: &str, cr: bool, interval_ms: u16) -> Line {
        Line {
            text: text.into(),
            cr,
            interval_ms,
            expires_at: now_ms() + 8_000,
            progress: Progress::new(),
        }
    }

    #[tokio::test]
    async fn delivery_zero_spacing_submits_one_utf8_packet_with_optional_cr() {
        for cr in [false, true] {
            let request = line("A中😀", cr, 0);
            let progress = request.progress.clone();
            let mut packets = Vec::new();
            assert!(
                request
                    .run(&CancellationToken::new(), |bytes: &[u8]| {
                        packets.push(bytes.to_vec());
                        ready(Ok(bytes.len()))
                    })
                    .await
            );
            let expected = if cr { "A中😀\r" } else { "A中😀" };
            assert_eq!(packets, [expected.as_bytes()]);
            assert_eq!(
                progress.settled().await,
                Outcome::Written { body_bytes: 8, cr }
            );
        }
    }

    #[tokio::test]
    async fn delivery_stop_preserves_written_codepoint_and_never_writes_cr() {
        let request = line("中😀B", true, 1000);
        let progress = request.progress.clone();
        let mut packets = Vec::new();
        assert!(
            request
                .run(&CancellationToken::new(), |bytes: &[u8]| {
                    packets.push(bytes.to_vec());
                    progress.cancel();
                    ready(Ok(bytes.len()))
                })
                .await
        );
        assert_eq!(packets, ["中".as_bytes()]);
        assert_eq!(
            progress.settled().await,
            Outcome::Partial {
                body_bytes: 3,
                cr: false
            }
        );
    }

    #[tokio::test]
    async fn delivery_prestart_rejection_never_calls_writer() {
        let session = CancellationToken::new();
        for code in ["cancelled", "expired", "stale"] {
            let mut request = line("fixture", true, 0);
            let progress = request.progress.clone();
            match code {
                "cancelled" => progress.cancel(),
                "expired" => request.expires_at = now_ms(),
                "stale" => session.cancel(),
                _ => unreachable!(),
            }
            assert!(
                request
                    .run(
                        &session,
                        |_: &[u8]| -> std::future::Ready<Result<usize, WriteFailure>> {
                            panic!("writer reached")
                        }
                    )
                    .await
            );
            assert_eq!(progress.settled().await, Outcome::empty(code));
        }
    }

    #[tokio::test]
    async fn delivery_short_write_reports_prefix_and_unknown_writer_stays_unknown() {
        let session = CancellationToken::new();
        let request = line("fixture", true, 0);
        let progress = request.progress.clone();
        let mut first = true;
        assert!(
            !request
                .run(&session, |input: &[u8]| {
                    if first {
                        first = false;
                        assert_eq!(input, b"fixture\r");
                        ready(Ok(2))
                    } else {
                        assert_eq!(input, b"xture\r");
                        ready(Err(WriteFailure::Unwritten))
                    }
                })
                .await
        );
        assert_eq!(
            progress.settled().await,
            Outcome::Partial {
                body_bytes: 2,
                cr: false
            }
        );

        let request = line("fixture", true, 0);
        let progress = request.progress.clone();
        assert!(
            !request
                .run(&session, |_: &[u8]| ready(Err(WriteFailure::Unknown)))
                .await
        );
        progress.cancel();
        assert_eq!(progress.settled().await, Outcome::Unknown);
    }
}
