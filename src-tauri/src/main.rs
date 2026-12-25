#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ansi;
mod delivery_input;
mod download;
mod local;
mod logging;
mod model;
mod sftp;
mod ssh;
mod store;
#[cfg(windows)]
mod tools_pipe;
mod updater;

use model::{Connection, LocalShell, Profile, Settings};
use serde::Serialize;
use ssh::{Credential, Event, Sessions, Size};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use store::{GroupEdit, PlatformProtector, ProfileCatalog, SecretEdit, Store};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use updater::{ReleaseConfig, Snapshot, Updates};
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, String>;

struct AppState {
    store: Arc<Store>,
    ssh: Arc<Sessions>,
    #[cfg(windows)]
    delivery: Arc<tools_pipe::Hub>,
    updates: Updates,
    uploads: Arc<std::sync::Mutex<std::collections::HashMap<String, Arc<Upload>>>>,
    quit: AtomicBool,
    smoke: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialState {
    #[serde(flatten)]
    catalog: ProfileCatalog,
    settings: Settings,
    persistent_secrets: bool,
    hidden_smoke: bool,
    directory_picker_available: bool,
    update: Snapshot,
}

#[tauri::command]
fn initialize(state: State<'_, AppState>) -> InitialState {
    InitialState {
        catalog: state.store.profile_catalog(),
        settings: state.store.settings(),
        persistent_secrets: state.store.persistent_secrets(),
        hidden_smoke: state.smoke.is_some(),
        directory_picker_available: cfg!(windows) && state.smoke.is_none(),
        update: state.updates.snapshot(),
    }
}

#[tauri::command]
fn save_profile(
    state: State<'_, AppState>,
    profile: Profile,
    secret: SecretEdit,
    source: Option<String>,
) -> Result<ProfileCatalog> {
    state.store.save_profile(profile, secret, source)?;
    Ok(state.store.profile_catalog())
}

#[tauri::command]
fn delete_profile(state: State<'_, AppState>, id: String) -> Result<ProfileCatalog> {
    state.store.delete_profile(&id)?;
    Ok(state.store.profile_catalog())
}

#[tauri::command]
fn move_profile(state: State<'_, AppState>, id: String, from: String, to: String) -> Result<bool> {
    state.store.move_profile(&id, &from, &to)
}

#[tauri::command]
fn edit_group(state: State<'_, AppState>, edit: GroupEdit) -> Result<ProfileCatalog> {
    state.store.edit_group(edit)?;
    Ok(state.store.profile_catalog())
}

#[tauri::command]
fn validate_rules(
    rules: Vec<model::Rule>,
    lines: Vec<String>,
    enabled: bool,
) -> Result<Vec<Vec<ansi::PreviewSpan>>> {
    ansi::preview(&rules, &lines, enabled)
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
    skip_stored: Option<bool>,
    size: Size,
    highlight: bool,
    events: Channel<Event>,
) -> Result<()> {
    let secret = secret.map(Zeroizing::new);
    let allow_password_updates = saved_id.is_some();
    let (connection, secret, saved_password) = if let Some(id) = saved_id {
        let (connection, stored, saved_password) = state
            .store
            .resolve(&id, secret.is_none() && !skip_stored.unwrap_or(false))?;
        (connection, secret.or(stored), saved_password)
    } else {
        (connection.ok_or("缺少连接信息")?, secret, None)
    };
    state.ssh.start(
        id,
        connection,
        Credential {
            secret,
            saved_password,
        },
        allow_password_updates,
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
async fn sftp_request(
    state: State<'_, AppState>,
    id: String,
    request: sftp::Request,
) -> Result<sftp::Response> {
    let (channel, cancelled, _lease) = state.ssh.file_channel(&id).await?;
    let result = sftp::execute(&channel, request, &cancelled).await;
    let _ = channel.close().await;
    result
}

#[tauri::command]
async fn sftp_choose_download_directory(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<PathBuf>> {
    if state.smoke.is_some() {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        let owner = window.clone();
        window
            .run_on_main_thread(move || {
                let _ = send.send(download::choose_directory(&owner));
            })
            .map_err(|error| format!("无法打开目录选择器：{error}"))?;
        let directory = receive.await.map_err(|error| error.to_string())??;
        if let Some(path) = &directory {
            download::validate_directory(path)
                .await
                .map_err(|error| format!("无法使用所选下载目录：{error}"))?;
        }
        Ok(directory)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("当前平台不支持选择本地下载目录".into())
    }
}

#[tauri::command]
async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    path: String,
    directory: Option<PathBuf>,
    progress: Channel<sftp::Progress>,
) -> Result<PathBuf> {
    let name = path
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or("远端文件名无效")?
        .to_owned();
    let directory = match directory {
        Some(directory) if state.smoke.is_none() => directory,
        _ => download_directory(&app, &state)?,
    };
    let resolved = download::validate_directory(&directory)
        .await
        .map_err(|error| format!("无法使用下载目录：{error}"))?;
    let mut local = download::Download::new(resolved)
        .map_err(|error| format!("无法在下载目录创建文件：{error}"))?;
    let (channel, cancelled, _lease) = state.ssh.file_channel(&id).await?;
    let result = sftp::download(&channel, path, &mut local.file, Some(&progress), &cancelled).await;
    let _ = channel.close().await;
    result?;
    let saved = local
        .finish(&name)
        .await
        .map_err(|error| error.to_string())?;
    let file = saved.file_name().ok_or("下载文件名无效")?;
    Ok(directory.join(file))
}

fn download_directory(app: &AppHandle, state: &AppState) -> Result<PathBuf> {
    if let Some(root) = &state.smoke {
        return Ok(root.clone());
    }
    app.path().download_dir().map_err(|error| error.to_string())
}

struct Upload {
    input: tokio::sync::Mutex<Option<tokio::io::DuplexStream>>,
    done: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<Result<()>>>>,
    cancel: tokio_util::sync::CancellationToken,
}

#[tauri::command]
async fn sftp_upload_start(
    state: State<'_, AppState>,
    id: String,
    transfer: String,
    path: String,
    total: u64,
    progress: Channel<sftp::Progress>,
) -> Result<()> {
    if transfer.len() != 32 || !transfer.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("传输 ID 无效".into());
    }
    let (channel, session, lease) = state.ssh.file_channel(&id).await?;
    let (input, mut reader) = tokio::io::duplex(256 * 1024);
    let (finish, done) = tokio::sync::oneshot::channel();
    let cancel = session.child_token();
    let upload = Arc::new(Upload {
        input: tokio::sync::Mutex::new(Some(input)),
        done: tokio::sync::Mutex::new(Some(done)),
        cancel,
    });
    let entries = state.uploads.clone();
    {
        let mut entries = entries.lock().unwrap();
        if entries.contains_key(&transfer) || entries.len() >= 64 {
            return Err("无法打开更多上传队列".into());
        }
        entries.insert(transfer.clone(), upload.clone());
    }
    tauri::async_runtime::spawn(async move {
        let result = sftp::upload(
            &channel,
            &path,
            &mut reader,
            total,
            Some(&progress),
            &upload.cancel,
        )
        .await;
        let _ = channel.close().await;
        drop(lease);
        let _ = finish.send(result);
        // A closed renderer may never collect the result.
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        let mut entries = entries.lock().unwrap();
        if entries
            .get(&transfer)
            .is_some_and(|current| Arc::ptr_eq(current, &upload))
        {
            entries.remove(&transfer);
        }
    });
    Ok(())
}

#[tauri::command]
async fn sftp_upload_chunk(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制上传数据".into());
    };
    if bytes.len() > 256 * 1024 {
        return Err("上传数据块超过上限".into());
    }
    let key = request
        .headers()
        .get("x-terminal-transfer")
        .and_then(|value| value.to_str().ok())
        .ok_or("缺少上传参数")?;
    let upload = state
        .uploads
        .lock()
        .unwrap()
        .get(key)
        .cloned()
        .ok_or("上传已结束")?;
    let mut input = upload.input.lock().await;
    input
        .as_mut()
        .ok_or("上传已结束")?
        .write_all(bytes)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn sftp_upload_end(state: State<'_, AppState>, transfer: String, commit: bool) -> Result<()> {
    let upload = state
        .uploads
        .lock()
        .unwrap()
        .remove(&transfer)
        .ok_or("上传已结束")?;
    if !commit {
        upload.cancel.cancel();
    }
    upload.input.lock().await.take();
    let done = upload.done.lock().await.take().ok_or("上传已结束")?;
    done.await.map_err(|_| "SFTP 上传中断".to_owned())?
}

#[tauri::command]
async fn archive_preview(
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<logging::ArchivePreview>> {
    let Some(archive) = state.ssh.archive(&id) else {
        return Ok(None);
    };
    archive
        .preview()
        .await
        .map(Some)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn archive_export(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    title: String,
) -> Result<PathBuf> {
    let archive = state.ssh.archive(&id).ok_or("当前会话没有落盘日志")?;
    let mut output = download::Download::new(download_directory(&app, &state)?)
        .map_err(|error| error.to_string())?;
    archive
        .export(&mut output.file)
        .await
        .map_err(|error| error.to_string())?;
    let name = format!("{}.log", logging::sanitize(&title));
    output
        .finish(&name)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn archive_forget(state: State<'_, AppState>, id: String) {
    state.ssh.forget_archive(&id);
}

#[tauri::command]
fn local_start(
    state: State<'_, AppState>,
    id: String,
    shell: LocalShell,
    size: Size,
    events: Channel<Event>,
) -> Result<()> {
    state.ssh.start_local(
        id,
        shell,
        size,
        state.store.clone(),
        Arc::new(move |event| events.send(event).map_err(|error| error.to_string())),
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
fn ssh_secret(state: State<'_, AppState>, id: String, request: u32, value: String) -> Result<()> {
    state.ssh.answer_secret(&id, request, Zeroizing::new(value))
}

#[tauri::command]
fn ssh_password_update(
    state: State<'_, AppState>,
    id: String,
    reference: String,
    save: bool,
) -> Result<()> {
    state
        .ssh
        .answer_password_update(&id, &reference, save, &state.store)
}

#[tauri::command]
fn ssh_discard_password_updates(state: State<'_, AppState>, id: String) {
    state.ssh.discard_password_updates(&id);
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
fn open_terminal_url(state: State<'_, AppState>, value: String) -> Result<()> {
    if state.smoke.is_some() {
        return Err("后台验证模式禁用外部链接".into());
    }
    let url = tauri::Url::parse(&value).map_err(|error| error.to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("仅支持 HTTP 或 HTTPS 链接".into());
    }
    open::that_detached(url.as_str()).map_err(|error| error.to_string())
}

#[tauri::command]
fn window_action(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    action: &str,
) -> Result<()> {
    if state.smoke.is_some() {
        return Err("后台验证模式禁用窗口操作".into());
    }
    match action {
        "drag" => window.start_dragging(),
        "minimize" => window.minimize(),
        "maximize" if window.is_maximized().map_err(|e| e.to_string())? => window.unmaximize(),
        "maximize" => window.maximize(),
        "close" => window.close(),
        _ => return Err("未知窗口操作".into()),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn window_always_on_top(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    enabled: Option<bool>,
) -> Result<bool> {
    if state.smoke.is_some() {
        return Err("后台验证模式禁用窗口操作".into());
    }
    if let Some(enabled) = enabled {
        window
            .set_always_on_top(enabled)
            .map_err(|error| error.to_string())?;
    }
    #[cfg(windows)]
    let actual = {
        let (send, receive) = tokio::sync::oneshot::channel();
        let owner = window.clone();
        // Read the Win32 style on the window thread after the queued Tauri setter.
        window
            .run_on_main_thread(move || {
                let _ = send.send(window_topmost_style(&owner));
            })
            .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())??
    };
    #[cfg(not(windows))]
    let actual = window
        .is_always_on_top()
        .map_err(|error| error.to_string())?;
    if enabled.is_some_and(|enabled| enabled != actual) {
        return Err("窗口置顶状态未生效".into());
    }
    Ok(actual)
}

#[cfg(windows)]
fn window_topmost_style(window: &tauri::WebviewWindow) -> Result<bool> {
    use windows_sys::Win32::{
        Foundation::{ERROR_SUCCESS, GetLastError, SetLastError},
        UI::WindowsAndMessaging::{GWL_EXSTYLE, GetWindowLongW, WS_EX_TOPMOST},
    };

    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let style = unsafe {
        SetLastError(ERROR_SUCCESS);
        let style = GetWindowLongW(hwnd.0, GWL_EXSTYLE);
        if style == 0 {
            let error = GetLastError();
            if error != ERROR_SUCCESS {
                return Err(std::io::Error::from_raw_os_error(error as i32).to_string());
            }
        }
        style
    };
    Ok(style as u32 & WS_EX_TOPMOST != 0)
}

#[tauri::command]
fn smoke_binary(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response> {
    if state.smoke.is_none() {
        return Err("仅后台验证模式可用".into());
    }
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes == &[0, 33, 127, 128, 255] => {
            Ok(tauri::ipc::Response::new(bytes.clone()))
        }
        _ => Err("未收到二进制 IPC 验证数据".into()),
    }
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
            || window.is_decorated().map_err(|e| e.to_string())?
        {
            return Err("后台验证窗口可见、聚焦或使用了原生装饰".into());
        }
        std::fs::write(
            root.join("webview-ready"),
            b"Terminal hidden native WebView initialized and xterm DOM fit verified\n",
        )
        .map_err(|e| e.to_string())?;
        eprintln!("Terminal hidden native WebView initialized and xterm DOM fit verified");
        app.exit(0);
    }
    Ok(())
}

#[tauri::command]
fn tools_delivery_capture(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    ticket: String,
    instance: String,
    label: String,
) -> bool {
    #[cfg(windows)]
    return state.delivery.capture(&window, &ticket, &instance, &label);
    #[cfg(not(windows))]
    {
        let _ = (window, state, ticket, instance, label);
        false
    }
}

#[tauri::command]
fn tools_delivery_answer(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    ticket: String,
    approved: bool,
) {
    #[cfg(windows)]
    if window.label() == "main" {
        state.delivery.answer(&ticket, approved);
    }
    #[cfg(not(windows))]
    let _ = (window, state, ticket, approved);
}

#[tauri::command]
fn tools_delivery_revoke(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    instance: String,
) -> bool {
    #[cfg(windows)]
    return window.label() == "main" && state.delivery.revoke_instance(&instance);
    #[cfg(not(windows))]
    {
        let _ = (window, state, instance);
        false
    }
}

fn isolated_directory() -> std::io::Result<(Option<PathBuf>, bool)> {
    let mut arguments = std::env::args_os().skip(1);
    let smoke = match arguments
        .next()
        .as_deref()
        .and_then(std::ffi::OsStr::to_str)
    {
        Some("--headless-smoke") => true,
        Some("--isolated-workspace") => false,
        _ => return Ok((None, false)),
    };
    let directory = arguments
        .next()
        .map(PathBuf::from)
        .ok_or_else(|| std::io::Error::other("missing isolated workspace data path"))?;
    if !directory.is_absolute()
        || directory.exists()
        || directory.parent().is_none_or(|parent| !parent.is_dir())
    {
        return Err(std::io::Error::other(
            "smoke data path must be a new absolute directory",
        ));
    }
    std::fs::create_dir(&directory)?;
    Ok((Some(directory), smoke))
}

fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let (isolated_directory, smoke) = isolated_directory()?;
    let isolated = isolated_directory.is_some();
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
            let root = isolated_directory
                .clone()
                .map_or_else(|| app.path().app_data_dir(), Ok)?;
            let store = Arc::new(Store::open(root.clone(), Box::new(PlatformProtector))?);
            let ssh = Arc::new(
                Sessions::new(store.settings()).with_local_root(isolated.then(|| root.clone())),
            );
            #[cfg(windows)]
            let delivery = tools_pipe::Hub::new(ssh.clone())?;
            let mut release = ReleaseConfig::load();
            if isolated {
                release.public_key.clear();
            }
            app.manage(AppState {
                store,
                ssh,
                #[cfg(windows)]
                delivery: delivery.clone(),
                updates: Updates::new(release, &root),
                uploads: Default::default(),
                quit: AtomicBool::new(false),
                smoke: smoke.then(|| root.clone()),
            });
            config.visible = false;
            config.focus = !smoke;
            if isolated {
                config.data_directory = Some(root.join("webview"));
            }
            if isolated && !smoke {
                config.title = "Terminal · 隔离工作区".into();
            }
            if smoke {
                config.incognito = true;
                config.skip_taskbar = true;
                config.background_throttling =
                    Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
            }
            let window = tauri::WebviewWindowBuilder::from_config(app, &config)?.build()?;
            if !smoke {
                window.show()?;
                #[cfg(windows)]
                delivery.start(window);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                api.prevent_close();
                if !state.quit.swap(true, Ordering::AcqRel) {
                    #[cfg(windows)]
                    state.delivery.stop();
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
            move_profile,
            edit_group,
            save_settings,
            validate_rules,
            ssh_start,
            local_start,
            sftp_request,
            sftp_upload_start,
            sftp_upload_chunk,
            sftp_upload_end,
            archive_preview,
            archive_export,
            archive_forget,
            sftp_choose_download_directory,
            sftp_download,
            ssh_input,
            ssh_resize,
            ssh_highlight,
            ssh_answer,
            ssh_secret,
            ssh_password_update,
            ssh_discard_password_updates,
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
            desktop_ready,
            tools_delivery_capture,
            tools_delivery_answer,
            tools_delivery_revoke,
            smoke_binary,
            open_terminal_url,
            window_action,
            window_always_on_top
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
