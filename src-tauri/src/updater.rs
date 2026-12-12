use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct ReleaseConfig {
    pub repository: String,
    #[serde(rename = "publicKey")]
    pub public_key: String,
}

impl ReleaseConfig {
    pub fn load() -> Self {
        serde_json::from_str(
            option_env!("TERMINAL_RELEASE_CONFIG_JSON")
                .unwrap_or(include_str!("../../release-config.json")),
        )
        .expect("release-config.json must be valid")
    }

    pub fn release_url(&self) -> Option<String> {
        let (owner, repository) = self.repository.split_once('/')?;
        let valid = |part: &str| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        };
        (valid(owner) && valid(repository))
            .then(|| format!("https://github.com/{}/releases", self.repository))
    }

    pub fn unavailable(&self) -> Option<&'static str> {
        if self.release_url().is_none() {
            Some("更新仓库尚未配置。")
        } else if !cfg!(windows) {
            Some("当前平台可通过 GitHub Releases 查看发布。自动更新面向 Windows x64。")
        } else if self.public_key.trim().is_empty() {
            Some("自动更新未启用，缺少签名公钥。可在 GitHub Releases 查看发布。")
        } else {
            None
        }
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Checking,
    Available,
    Downloading,
    Downloaded,
    Installing,
    Error,
}
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Check,
    Download,
    Install,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub phase: Phase,
    pub current: String,
    pub version: Option<String>,
    pub notes: String,
    pub transferred: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
    pub stage: Option<Stage>,
    pub available: bool,
    pub information: Option<String>,
    pub releases: Option<String>,
}

impl Snapshot {
    pub fn new(config: &ReleaseConfig) -> Self {
        let information = config.unavailable().map(str::to_owned);
        Self {
            phase: Phase::Idle,
            current: env!("CARGO_PKG_VERSION").into(),
            version: None,
            notes: String::new(),
            transferred: 0,
            total: None,
            error: None,
            stage: None,
            available: information.is_none(),
            information,
            releases: config.release_url(),
        }
    }
}

#[cfg(any(windows, test))]
impl Snapshot {
    pub fn begin(&mut self, stage: Stage) -> bool {
        if !self.available {
            return false;
        }
        let phase = match (stage, self.phase, self.stage) {
            (Stage::Check, Phase::Idle | Phase::Available, _)
            | (Stage::Check, Phase::Error, Some(Stage::Check)) => Phase::Checking,
            (Stage::Download, Phase::Available, _)
            | (Stage::Download, Phase::Error, Some(Stage::Download)) => Phase::Downloading,
            (Stage::Install, Phase::Downloaded, _)
            | (Stage::Install, Phase::Error, Some(Stage::Install)) => Phase::Installing,
            _ => return false,
        };
        self.set_phase(phase);
        if phase == Phase::Checking {
            self.information = None;
        }
        if phase == Phase::Downloading {
            self.transferred = 0;
            self.total = None;
        }
        true
    }

    pub fn set_phase(&mut self, phase: Phase) {
        self.phase = phase;
        self.error = None;
        self.stage = None;
    }

    pub fn fail(&mut self, stage: Stage, message: String) {
        self.phase = Phase::Error;
        self.error = Some(message);
        self.stage = Some(stage);
    }

    pub fn cancel(&mut self) {
        self.set_phase(Phase::Available);
        self.transferred = 0;
        self.total = None;
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::store::write_atomic;
    use std::{
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
        time::{Duration, Instant},
    };
    use tauri_plugin_updater::{Update, UpdaterExt};
    use tokio_util::sync::CancellationToken;

    #[derive(Clone)]
    pub struct Updates {
        config: Arc<ReleaseConfig>,
        cache: PathBuf,
        state: Arc<Mutex<State>>,
    }

    struct State {
        snapshot: Snapshot,
        release: Option<Arc<Update>>,
        package: Option<Arc<Vec<u8>>>,
        download: Option<CancellationToken>,
        cache_checked: bool,
        last_check: Option<Instant>,
    }

    impl Updates {
        pub fn new(config: ReleaseConfig, root: &Path) -> Self {
            let snapshot = Snapshot::new(&config);
            Self {
                config: Arc::new(config),
                cache: root.join("update-cache"),
                state: Arc::new(Mutex::new(State {
                    snapshot,
                    release: None,
                    package: None,
                    download: None,
                    cache_checked: false,
                    last_check: None,
                })),
            }
        }

        pub fn snapshot(&self) -> Snapshot {
            self.state.lock().unwrap().snapshot.clone()
        }

        pub fn cancel(&self) -> Snapshot {
            let mut state = self.state.lock().unwrap();
            if let Some(token) = state.download.take() {
                token.cancel();
                state.snapshot.cancel();
            }
            state.snapshot.clone()
        }

        pub async fn check(&self, app: tauri::AppHandle, manual: bool) -> Snapshot {
            let check_cache = {
                let mut state = self.state.lock().unwrap();
                let cooldown = if manual {
                    Duration::from_secs(2)
                } else {
                    Duration::from_secs(15 * 60)
                };
                if state
                    .last_check
                    .is_some_and(|last| last.elapsed() < cooldown)
                    || !state.snapshot.begin(Stage::Check)
                {
                    return state.snapshot.clone();
                }
                state.last_check = Some(Instant::now());
                !std::mem::replace(&mut state.cache_checked, true)
            };
            let result = self.find(app, check_cache).await;
            let mut state = self.state.lock().unwrap();
            match result {
                Ok(Some((update, bytes))) => {
                    state.snapshot.version = Some(update.version.clone());
                    state.snapshot.notes = update.body.clone().unwrap_or_default();
                    state.snapshot.transferred = bytes.as_ref().map_or(0, |b| b.len() as u64);
                    state.snapshot.total = bytes.as_ref().map(|b| b.len() as u64);
                    state.snapshot.set_phase(if bytes.is_some() {
                        Phase::Downloaded
                    } else {
                        Phase::Available
                    });
                    state.release = Some(Arc::new(update));
                    state.package = bytes.map(Arc::new);
                }
                Ok(None) => {
                    state.release = None;
                    state.snapshot.version = None;
                    state.snapshot.notes.clear();
                    state.snapshot.information = Some("已是最新版本。".into());
                    state.snapshot.set_phase(Phase::Idle);
                }
                Err(error) => state
                    .snapshot
                    .fail(Stage::Check, format!("检查更新失败：{error}")),
            }
            state.snapshot.clone()
        }

        async fn find(
            &self,
            app: tauri::AppHandle,
            check_cache: bool,
        ) -> Result<Option<(Update, Option<Vec<u8>>)>, String> {
            let url = format!(
                "{}/latest/download/latest.json",
                self.config.release_url().ok_or("更新仓库无效")?
            );
            let endpoints = vec![url.parse().map_err(|_| "更新地址无效")?];
            let updater = app
                .updater_builder()
                .pubkey(self.config.public_key.clone())
                .timeout(Duration::from_secs(20))
                .endpoints(endpoints)
                .map_err(|e| e.to_string())?
                .build()
                .map_err(|e| e.to_string())?;
            if check_cache {
                let metadata = tokio::fs::read(self.cache.join("release.json")).await;
                if let Ok(metadata) = metadata
                    && let Ok(json) = serde_json::from_slice(&metadata)
                    && let Ok(Some(update)) = updater.restore_update(json)
                    && let Ok(bytes) = tokio::fs::read(self.cache.join("installer.exe")).await
                    && update.verify(&bytes).is_ok()
                {
                    return Ok(Some((update, Some(bytes))));
                }
                let _ = tokio::fs::remove_file(self.cache.join("release.json")).await;
                let _ = tokio::fs::remove_file(self.cache.join("installer.exe")).await;
            }
            let mut update = updater.check().await.map_err(|e| e.to_string())?;
            if update
                .as_ref()
                .is_some_and(|u| u.download_url.scheme() != "https")
            {
                return Err("安装包地址必须使用 HTTPS".into());
            }
            if let Some(update) = &mut update {
                // The metadata deadline should not cut off a slow installer transfer.
                update.timeout = Some(Duration::from_secs(10 * 60));
            }
            Ok(update.map(|update| (update, None)))
        }

        pub async fn download(&self) -> Snapshot {
            let (release, token) = {
                let mut state = self.state.lock().unwrap();
                let Some(release) = state.release.clone() else {
                    return state.snapshot.clone();
                };
                if !state.snapshot.begin(Stage::Download) {
                    return state.snapshot.clone();
                }
                let token = CancellationToken::new();
                state.download = Some(token.clone());
                (release, token)
            };
            let download = release.download(
                |size, total| {
                    let mut state = self.state.lock().unwrap();
                    if !token.is_cancelled() && state.snapshot.phase == Phase::Downloading {
                        state.snapshot.transferred += size as u64;
                        state.snapshot.total = total;
                    }
                },
                || (),
            );
            let result = tokio::select! {
                biased;
                _ = token.cancelled() => return self.snapshot(),
                result = download => result,
            };
            // Commit the cache and state while cancellation and installation cannot
            // interleave. A canceled or failed download never publishes a package.
            let state = self.state.clone();
            let cache = self.cache.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let mut state = state.lock().unwrap();
                if token.is_cancelled() {
                    return;
                }
                state.download = None;
                match result {
                    Ok(bytes) => {
                        let size = bytes.len() as u64;
                        let cache_result = save_cache(&cache, &release.raw_json, &bytes);
                        state.package = Some(Arc::new(bytes));
                        state.snapshot.transferred = size;
                        state.snapshot.total = Some(size);
                        state.snapshot.set_phase(Phase::Downloaded);
                        if let Err(error) = cache_result {
                            state.snapshot.information =
                                Some(format!("已验证安装包，重启后缓存将不可用：{error}"));
                        }
                    }
                    Err(error) => state
                        .snapshot
                        .fail(Stage::Download, format!("下载或签名验证失败：{error}")),
                }
            })
            .await;
            self.snapshot()
        }

        pub async fn install(&self, sessions: &crate::ssh::Sessions) -> Snapshot {
            let (release, package) = {
                let mut state = self.state.lock().unwrap();
                let (Some(release), Some(package)) = (state.release.clone(), state.package.clone())
                else {
                    return state.snapshot.clone();
                };
                if !state.snapshot.begin(Stage::Install) {
                    return state.snapshot.clone();
                }
                (release, package)
            };
            sessions.quiesce_for_install().await;
            let result =
                tokio::task::spawn_blocking(move || release.install(package.as_slice())).await;
            sessions.resume_after_install_error();
            let mut state = self.state.lock().unwrap();
            match result {
                Ok(Ok(())) => (),
                Ok(Err(error)) => state
                    .snapshot
                    .fail(Stage::Install, format!("启动安装程序失败：{error}")),
                Err(error) => state
                    .snapshot
                    .fail(Stage::Install, format!("安装任务失败：{error}")),
            }
            state.snapshot.clone()
        }
    }

    fn save_cache(cache: &Path, raw_json: &serde_json::Value, bytes: &[u8]) -> std::io::Result<()> {
        std::fs::create_dir_all(cache)?;
        write_atomic(&cache.join("installer.exe"), bytes)?;
        write_atomic(&cache.join("release.json"), &serde_json::to_vec(raw_json)?)
    }
}

#[cfg(windows)]
pub use windows::Updates;

#[cfg(not(windows))]
pub struct Updates(Snapshot);

#[cfg(not(windows))]
impl Updates {
    pub fn new(config: ReleaseConfig, _: &std::path::Path) -> Self {
        Self(Snapshot::new(&config))
    }
    pub fn snapshot(&self) -> Snapshot {
        self.0.clone()
    }
    pub fn cancel(&self) -> Snapshot {
        self.snapshot()
    }
    pub async fn check(&self, _: tauri::AppHandle, _: bool) -> Snapshot {
        self.snapshot()
    }
    pub async fn download(&self) -> Snapshot {
        self.snapshot()
    }
    pub async fn install(&self, _: &crate::ssh::Sessions) -> Snapshot {
        self.snapshot()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_restart_download_failure_and_install_retry_preserve_distinct_paths() {
        let mut state = Snapshot::new(&ReleaseConfig::load());
        state.available = true;
        assert!(state.begin(Stage::Check));
        assert!(!state.begin(Stage::Check));
        state.version = Some("0.2.0".into());
        state.set_phase(Phase::Available);
        assert!(state.begin(Stage::Download));
        state.transferred = 512;
        state.total = Some(1024);
        assert!(!state.begin(Stage::Install));
        state.cancel();
        assert_eq!(state.phase, Phase::Available);
        assert_eq!((state.transferred, state.total), (0, None));
        assert!(state.begin(Stage::Download));
        state.fail(Stage::Download, "fixture transfer failed".into());
        assert!(!state.begin(Stage::Install));
        assert!(!state.begin(Stage::Check));
        assert!(state.begin(Stage::Download));
        state.set_phase(Phase::Downloaded);
        assert!(!state.begin(Stage::Download));
        assert!(state.begin(Stage::Install));
        state.fail(Stage::Install, "fixture launch failed".into());
        assert!(!state.begin(Stage::Download));
        assert!(state.begin(Stage::Install));
        assert_eq!(state.phase, Phase::Installing);
        assert_eq!(state.version.as_deref(), Some("0.2.0"));
    }

    #[test]
    fn unsigned_build_has_manual_release_link() {
        let config = ReleaseConfig {
            repository: "tangyuanx/Terminal".into(),
            public_key: String::new(),
        };
        let mut state = Snapshot::new(&config);
        assert!(!state.begin(Stage::Check));
        assert_eq!(
            state.releases.as_deref(),
            Some("https://github.com/tangyuanx/Terminal/releases")
        );
        let invalid = ReleaseConfig {
            repository: "tangyuanx/../Terminal".into(),
            public_key: String::new(),
        };
        assert!(invalid.release_url().is_none());
    }
}
