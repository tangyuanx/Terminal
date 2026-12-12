#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ansi;
mod logging;
mod model;
mod ssh;
mod store;
mod updater;

use model::{Connection, Profile, ProfileSummary, Settings};
use serde::Serialize;
use ssh::{Event, Sessions, Size};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use store::{PlatformProtector, SecretEdit, Store};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use updater::{ReleaseConfig, Snapshot, Updates};
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, String>;

struct AppState {
    store: Arc<Store>,
    ssh: Arc<Sessions>,
    updates: Updates,
    quit: AtomicBool,
    smoke: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialState {
    profiles: Vec<ProfileSummary>,
    settings: Settings,
    persistent_secrets: bool,
    update: Snapshot,
}

#[tauri::command]
fn initialize(state: State<'_, AppState>) -> InitialState {
    InitialState {
        profiles: state.store.profiles(),
        settings: state.store.settings(),
        persistent_secrets: state.store.persistent_secrets(),
        update: state.updates.snapshot(),
    }
}

#[tauri::command]
fn save_profile(
    state: State<'_, AppState>,
    profile: Profile,
    secret: SecretEdit,
    source: Option<String>,
) -> Result<Vec<ProfileSummary>> {
    state.store.save_profile(profile, secret, source)?;
    Ok(state.store.profiles())
}

#[tauri::command]
fn delete_profile(state: State<'_, AppState>, id: String) -> Result<Vec<ProfileSummary>> {
    state.store.delete_profile(&id)?;
    Ok(state.store.profiles())
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: Settings) -> Result<()> {
    state.store.save_settings(settings.clone())?;
    state.ssh.update_settings(settings);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn ssh_start(
    state: State<'_, AppState>,
    id: String,
    saved_id: Option<String>,
    connection: Option<Connection>,
    secret: Option<String>,
    size: Size,
    highlight: bool,
    events: Channel<Event>,
) -> Result<()> {
    let secret = secret.map(Zeroizing::new);
    let (connection, secret) = if let Some(id) = saved_id {
        let (connection, stored) = state.store.resolve(&id, secret.is_none())?;
        (connection, secret.or(stored))
    } else {
        (connection.ok_or("缺少连接信息")?, secret)
    };
    state.ssh.start(
        id,
        connection,
        secret,
        size,
        highlight,
        state.store.clone(),
        Arc::new(move |event| {
            events
                .send(event)
                .map_err(|e| format!("终端通信已关闭：{e}"))
        }),
    )
}

#[tauri::command]
fn ssh_input(state: State<'_, AppState>, id: String, bytes: Vec<u8>) -> Result<()> {
    state.ssh.input(&id, bytes)
}
#[tauri::command]
fn ssh_resize(state: State<'_, AppState>, id: String, size: Size) -> Result<()> {
    state.ssh.resize(&id, size)
}
#[tauri::command]
fn ssh_highlight(state: State<'_, AppState>, id: String, enabled: bool) -> Result<()> {
    state.ssh.set_highlight(&id, enabled)
}
#[tauri::command]
fn ssh_answer(
    state: State<'_, AppState>,
    id: String,
    fingerprint: String,
    accept: bool,
) -> Result<()> {
    state.ssh.answer(&id, &fingerprint, accept)
}
#[tauri::command]
fn ssh_close(state: State<'_, AppState>, id: String) {
    state.ssh.close(&id);
}

#[tauri::command]
fn update_snapshot(state: State<'_, AppState>) -> Snapshot {
    state.updates.snapshot()
}
#[tauri::command]
async fn update_check(
    app: AppHandle,
    state: State<'_, AppState>,
    manual: bool,
) -> std::result::Result<Snapshot, ()> {
    Ok(state.updates.check(app, manual).await)
}
#[tauri::command]
async fn update_download(state: State<'_, AppState>) -> std::result::Result<Snapshot, ()> {
    Ok(state.updates.download().await)
}
#[tauri::command]
fn update_cancel(state: State<'_, AppState>) -> Snapshot {
    state.updates.cancel()
}
#[tauri::command]
async fn update_install(state: State<'_, AppState>) -> std::result::Result<Snapshot, ()> {
    Ok(state.updates.install(&state.ssh).await)
}

#[tauri::command]
fn open_releases(state: State<'_, AppState>) -> Result<()> {
    if state.smoke.is_some() {
        return Err("后台验证模式".into());
    }
    let url = ReleaseConfig::load()
        .release_url()
        .ok_or("发布仓库尚未配置")?;
    open::that_detached(url).map_err(|e| format!("无法打开发布页面：{e}"))
}

#[tauri::command]
fn open_logs(state: State<'_, AppState>) -> Result<()> {
    if state.smoke.is_some() {
        return Err("后台验证模式".into());
    }
    let directory = state.store.log_dir(&state.store.settings());
    std::fs::create_dir_all(&directory).map_err(|e| format!("无法创建日志目录：{e}"))?;
    open::that_detached(directory).map_err(|e| format!("无法打开日志目录：{e}"))
}

#[tauri::command]
fn clipboard_read(state: State<'_, AppState>) -> Result<String> {
    if state.smoke.is_some() {
        return Err("后台验证模式".into());
    }
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_text())
        .map_err(|e| format!("无法读取剪贴板：{e}"))
}

#[tauri::command]
fn clipboard_write(state: State<'_, AppState>, text: String) -> Result<()> {
    if state.smoke.is_some() {
        return Err("后台验证模式".into());
    }
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set_text(text))
        .map_err(|e| format!("无法写入剪贴板：{e}"))
}

#[tauri::command]
fn desktop_ready(
    app: AppHandle,
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
) -> Result<()> {
    if let Some(root) = &state.smoke {
        if window.is_visible().map_err(|e| e.to_string())?
            || window.is_focused().map_err(|e| e.to_string())?
        {
            return Err("后台验证窗口出现可见或聚焦状态".into());
        }
        std::fs::write(
            root.join("webview-ready"),
            b"Terminal hidden native WebView initialized\n",
        )
        .map_err(|e| e.to_string())?;
        eprintln!("Terminal hidden native WebView initialized");
        app.exit(0);
    }
    Ok(())
}

fn smoke_directory() -> std::io::Result<Option<PathBuf>> {
    let mut arguments = std::env::args_os().skip(1);
    if arguments.next().as_deref() != Some(std::ffi::OsStr::new("--headless-smoke")) {
        return Ok(None);
    }
    let directory = arguments
        .next()
        .map(PathBuf::from)
        .ok_or_else(|| std::io::Error::other("missing isolated smoke data path"))?;
    if !directory.is_absolute()
        || directory.exists()
        || directory.parent().is_none_or(|parent| !parent.is_dir())
    {
        return Err(std::io::Error::other(
            "smoke data path must be a new absolute directory",
        ));
    }
    Ok(Some(directory))
}

fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let smoke_directory = smoke_directory()?;
    // A webview must not be created until the test-specific data directory is set.
    let smoke = smoke_directory.is_some();
    let context = tauri::generate_context!();
    let mut config = context.config().app.windows[0].clone();
    let runtime_default = context.config().app.windows[0].create;
    assert!(!runtime_default, "main window must be explicitly created");
    #[cfg(windows)]
    let builder = tauri::Builder::default().plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(not(windows))]
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(!smoke);
    let app = builder
        .setup(move |app| {
            let root = smoke_directory
                .clone()
                .map_or_else(|| app.path().app_data_dir(), Ok)?;
            let store = Arc::new(Store::open(root.clone(), Box::new(PlatformProtector))?);
            let ssh = Arc::new(Sessions::new(store.settings()));
            let mut release = ReleaseConfig::load();
            if smoke {
                release.public_key.clear();
            }
            app.manage(AppState {
                store,
                ssh,
                updates: Updates::new(release, &root),
                quit: AtomicBool::new(false),
                smoke: smoke.then(|| root.clone()),
            });
            config.visible = false;
            config.focus = !smoke;
            if smoke {
                config.data_directory = Some(root.join("webview"));
                config.incognito = true;
                config.skip_taskbar = true;
                config.background_throttling =
                    Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
            }
            let window = tauri::WebviewWindowBuilder::from_config(app, &config)?.build()?;
            if !smoke {
                window.show()?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                api.prevent_close();
                if !state.quit.swap(true, Ordering::AcqRel) {
                    let ssh = state.ssh.clone();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        ssh.shutdown().await;
                        app.exit(0);
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            initialize,
            save_profile,
            delete_profile,
            save_settings,
            ssh_start,
            ssh_input,
            ssh_resize,
            ssh_highlight,
            ssh_answer,
            ssh_close,
            update_snapshot,
            update_check,
            update_download,
            update_cancel,
            update_install,
            open_releases,
            open_logs,
            clipboard_read,
            clipboard_write,
            desktop_ready
        ])
        .build(context)?;
    #[cfg(target_os = "macos")]
    let mut app = app;
    #[cfg(target_os = "macos")]
    if smoke {
        app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
    }
    app.run(|_, _| {});
    Ok(())
}
