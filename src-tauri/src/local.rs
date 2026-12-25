use crate::{
    ansi::{Highlighter, Utf8Chunks},
    delivery_input::Input,
    logging,
    model::{AuthKind, Connection, LocalShell, Settings},
    ssh::{Event, Sink, Size, current_rules, emit_bytes},
    store::Store,
};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, String>;

fn pty_size(size: Size) -> PtySize {
    PtySize {
        rows: size.rows as u16,
        cols: size.cols as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[cfg(windows)]
fn git_bash_in(root: &Path) -> Option<(PathBuf, PathBuf)> {
    ["bin/bash.exe", "usr/bin/bash.exe"]
        .into_iter()
        .map(|relative| root.join(relative))
        .find(|bash| bash.is_file())
        .map(|bash| (root.to_path_buf(), bash))
}

#[cfg(windows)]
fn find_git_bash() -> Option<(PathBuf, PathBuf)> {
    if let Some(path) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path) {
            if !directory.is_absolute() || !directory.join("git.exe").is_file() {
                continue;
            }
            // Git for Windows exposes git.exe from cmd, bin, or an MSYS2 subsystem's bin.
            let component = |path: &Path| {
                path.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_ascii_lowercase()
            };
            let parent = directory.parent().unwrap_or(&directory);
            let root = match component(&directory).as_str() {
                "bin"
                    if matches!(
                        component(parent).as_str(),
                        "usr" | "mingw32" | "mingw64" | "clangarm64"
                    ) =>
                {
                    parent.parent().unwrap_or(parent)
                }
                "cmd" | "bin" => parent,
                _ => &directory,
            };
            if let Some(found) = git_bash_in(root) {
                return Some(found);
            }
        }
    }

    [
        ("ProgramFiles", "Git"),
        ("ProgramFiles(x86)", "Git"),
        ("LocalAppData", "Programs/Git"),
    ]
    .into_iter()
    .filter_map(|(variable, relative)| {
        std::env::var_os(variable).map(|base| PathBuf::from(base).join(relative))
    })
    .chain(std::iter::once(PathBuf::from(r"D:\tools\Git")))
    .find_map(|root| git_bash_in(&root))
}

#[cfg(windows)]
fn git_bash_command(isolated: bool) -> Result<CommandBuilder> {
    let (root, bash) = find_git_bash().ok_or(
        "找不到 Git Bash（bash.exe）。请安装 Git for Windows，或将其 git.exe 所在目录加入 PATH 后重新启动 Terminal。",
    )?;
    let mut command = CommandBuilder::new(bash);
    if isolated {
        command.args(["--noprofile", "--norc"]);
    }
    command.args(["--login", "-i"]);
    command.env("CHERE_INVOKING", "1");
    for (directory, subsystem) in [
        ("clangarm64", "CLANGARM64"),
        ("mingw64", "MINGW64"),
        ("mingw32", "MINGW32"),
    ] {
        if root.join(directory).is_dir() {
            command.env("MSYSTEM", subsystem);
            break;
        }
    }
    let inherited_path = std::env::var_os("PATH").unwrap_or_default();
    if let Ok(path) = std::env::join_paths(
        std::iter::once(root.join("cmd")).chain(std::env::split_paths(&inherited_path)),
    ) {
        command.env("PATH", path);
    }
    Ok(command)
}

fn shell_command(shell: LocalShell, isolated: bool) -> Result<CommandBuilder> {
    #[cfg(windows)]
    {
        let executable = match shell {
            LocalShell::Powershell => "WindowsPowerShell/v1.0/powershell.exe",
            LocalShell::Wsl => "wsl.exe",
            LocalShell::GitBash => return git_bash_command(isolated),
        };
        let system =
            PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录")?)
                .join("System32");
        let mut command = CommandBuilder::new(system.join(executable));
        if matches!(shell, LocalShell::Powershell) {
            command.arg("-NoLogo");
            if isolated {
                command.arg("-NoProfile");
            }
        }
        Ok(command)
    }
    #[cfg(not(windows))]
    {
        let _ = isolated;
        if matches!(shell, LocalShell::GitBash) {
            return Err("Git Bash 仅在 Windows 上可用".into());
        }
        let path = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_file())
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        let mut command = CommandBuilder::new(path);
        command.arg("-i");
        Ok(command)
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn interact(
    shell: LocalShell,
    isolated: Option<&Path>,
    input: mpsc::Receiver<Input>,
    size: watch::Receiver<Size>,
    highlight: watch::Receiver<bool>,
    settings: watch::Receiver<Settings>,
    store: &Store,
    archive: logging::Archive,
    sink: &Sink,
    cancelled: &CancellationToken,
) -> Result<String> {
    let config = settings.borrow().clone();
    let name = match shell {
        LocalShell::Powershell => "PowerShell",
        LocalShell::Wsl => "WSL",
        LocalShell::GitBash => "Git Bash",
    };
    let source = Connection {
        name: if cfg!(windows) { name } else { "Shell" }.into(),
        host: "localhost".into(),
        port: 0,
        username: String::new(),
        auth: AuthKind::Agent,
        key_path: String::new(),
        jump_profile: None,
    };
    let log = config
        .logs
        .enabled
        .then(|| logging::spawn(store.log_dir(&config), &source, config.logs, archive));
    let mut command = shell_command(shell, isolated.is_some())?;
    if let Some(root) = isolated {
        if matches!(shell, LocalShell::Wsl) {
            return Err("隔离工作区不使用现有 WSL 发行版".into());
        }
        command.cwd(root);
        command.env("USERPROFILE", root);
        command.env("HOME", root);
    }
    run(
        command, input, size, highlight, settings, log, sink, cancelled,
    )
    .await
}

type Recording = (
    mpsc::Sender<Vec<u8>>,
    tokio::task::JoinHandle<std::io::Result<()>>,
);

#[allow(clippy::too_many_arguments)]
async fn run(
    mut command: CommandBuilder,
    mut input: mpsc::Receiver<Input>,
    mut size: watch::Receiver<Size>,
    mut highlight: watch::Receiver<bool>,
    mut settings: watch::Receiver<Settings>,
    mut log: Option<Recording>,
    sink: &Sink,
    cancelled: &CancellationToken,
) -> Result<String> {
    let initial = *size.borrow();
    let (master, mut child, mut reader, mut writer) = tokio::task::spawn_blocking(move || {
        command.env("TERM", "xterm-256color");
        let pair = native_pty_system()
            .openpty(pty_size(initial))
            .map_err(|error| error.to_string())?;
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| error.to_string())?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| error.to_string())?;
        Ok::<_, String>((pair.master, child, reader, writer))
    })
    .await
    .map_err(|error| error.to_string())??;
    let (send, mut output) = mpsc::channel(32);
    let read_task = tokio::task::spawn_blocking(move || {
        let mut buffer = [0; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => return,
                Ok(count) => {
                    if send.blocking_send(buffer[..count].to_vec()).is_err() {
                        return;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            }
        }
    });
    let (send_input, mut write_queue) = mpsc::channel::<Input>(16);
    let write_cancelled = cancelled.child_token();
    #[cfg(windows)]
    let runtime = tokio::runtime::Handle::current();
    let stop_writer = write_cancelled.clone();
    let write_task = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        while let Some(item) = write_queue.blocking_recv() {
            if write_cancelled.is_cancelled() {
                break;
            }
            match item {
                Input::Keyboard(bytes) => {
                    writer.write_all(&bytes)?;
                    writer.flush()?;
                }
                #[cfg(windows)]
                Input::Line(line) => {
                    if !runtime.block_on(line.local(&write_cancelled, writer.as_mut())) {
                        return Err(std::io::Error::other("PTY writer stopped"));
                    }
                }
            }
        }
        Ok(())
    });
    let master = std::sync::Mutex::new(master);
    let mut highlighter = Highlighter::new(current_rules(&settings, &highlight));
    let mut utf8 = Utf8Chunks::default();
    let mut deadline = None;
    let result = async {
        sink(Event::Connected)?;
        let mut waiting = None;
        let mut exit_check = tokio::time::interval(Duration::from_millis(100));
        let mut exited = None;
        loop {
            tokio::select! {
                biased;
                _ = cancelled.cancelled() => return Ok("本地终端已关闭".into()),
                _ = exit_check.tick(), if exited.is_none() => {
                    if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                        stop_writer.cancel();
                        // ConPTY can keep its output pipe open after the shell exits.
                        // Drain its final output briefly, with input already disabled.
                        exited = Some((status.exit_code(), Instant::now() + Duration::from_millis(100)));
                    }
                },
                code = async {
                    match exited {
                        Some((code, until)) => { sleep_until(until).await; code }
                        None => std::future::pending().await,
                    }
                } => {
                    sink(Event::Exit { code })?;
                    return Ok(format!("本地终端已退出（{code}）"));
                },
                Ok(()) = size.changed() => master.lock().unwrap().resize(pty_size(*size.borrow_and_update())).map_err(|error| error.to_string())?,
                _ = async { match deadline { Some(at) => sleep_until(at).await, None => std::future::pending().await } } => {
                    deadline = None;
                    emit_bytes(sink, highlighter.flush())?;
                }
                Ok(()) = highlight.changed() => {
                    emit_bytes(sink, highlighter.flush())?;
                    highlighter.set_rules(current_rules(&settings, &highlight));
                }
                Ok(()) = settings.changed() => {
                    emit_bytes(sink, highlighter.flush())?;
                    highlighter.set_rules(current_rules(&settings, &highlight));
                }
                result = async { match &mut log { Some((_, task)) => task.await, None => std::future::pending().await } } => {
                    log = None;
                    if let Ok(Err(error)) = result { sink(Event::Warning { message: format!("日志写入失败：{error}") })?; }
                }
                bytes = output.recv() => match bytes {
                    Some(bytes) => {
                        let text = utf8.feed(&bytes);
                        emit_bytes(sink, highlighter.push(&text))?;
                        deadline.get_or_insert_with(|| Instant::now() + Duration::from_millis(18));
                        if let Some((sender, _)) = &log {
                            tokio::select! {
                                _ = cancelled.cancelled() => return Ok("本地终端已关闭".into()),
                                _ = sender.send(bytes) => (),
                            }
                        }
                    },
                    None => {
                        if let Some((code, _)) = exited {
                            sink(Event::Exit { code })?;
                            return Ok(format!("本地终端已退出（{code}）"));
                        }
                        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                            sink(Event::Exit { code: status.exit_code() })?;
                            return Ok(format!("本地终端已退出（{}）", status.exit_code()));
                        }
                        return Ok("本地终端已关闭".into());
                    }
                },
                bytes = input.recv(), if waiting.is_none() => match bytes {
                    Some(bytes) => waiting = Some(bytes),
                    None => return Ok("本地终端已关闭".into()),
                },
                permit = send_input.reserve(), if waiting.is_some() => match permit {
                    Ok(permit) => permit.send(waiting.take().unwrap()),
                    Err(_) => return Err("本地终端写入已中断".into()),
                },
            }
        }
    }.await;
    stop_writer.cancel();
    cancelled.cancel();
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
            Err(_) => task.abort(),
            _ => (),
        }
    }
    drop(output);
    drop(send_input);
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    // The child is stopped before the master and its blocking reader are released.
    let _ = tokio::task::spawn_blocking(move || {
        let _ = child.wait();
        drop(master);
    })
    .await;
    let _ = read_task.await;
    let _ = write_task.await;
    result
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::sync::Arc;

    async fn conpty_roundtrip(mut command: CommandBuilder, input_line: Input, marker: &str) {
        let root = tempfile::tempdir().unwrap();
        command.cwd(root.path());
        command.env("USERPROFILE", root.path());
        let (input, rx) = mpsc::channel(1);
        let (size, dimensions) = watch::channel(Size { cols: 80, rows: 24 });
        let (_settings, settings) = watch::channel(Settings::default());
        let (_highlight, highlight) = watch::channel(false);
        let (event, mut output) = mpsc::unbounded_channel();
        let sink: Sink =
            Arc::new(move |value| event.send(value).map_err(|error| error.to_string()));
        let cancelled = CancellationToken::new();
        let task_cancelled = cancelled.clone();
        let task = tokio::spawn(async move {
            run(
                command,
                rx,
                dimensions,
                highlight,
                settings,
                None,
                &sink,
                &task_cancelled,
            )
            .await
        });
        let mut bytes = Vec::new();
        let capture = timeout(Duration::from_secs(25), async {
            assert!(matches!(output.recv().await, Some(Event::Connected)));
            let mut answered = 0;
            let mut pending = Some(input_line);
            while let Some(event) = output.recv().await {
                if let Event::Output { bytes: chunk } = event {
                    bytes.extend(chunk);
                    let text = String::from_utf8_lossy(&bytes);
                    // ConPTY requests the cursor position before running the shell.
                    // xterm answers this request in the application.
                    let queries = text.matches("\x1b[6n").count();
                    for _ in answered..queries {
                        input
                            .send(Input::Keyboard(b"\x1b[1;1R".to_vec()))
                            .await
                            .unwrap();
                    }
                    answered = queries;
                    if text.contains("terminal-pty-ready")
                        && let Some(input_line) = pending.take()
                    {
                        size.send(Size {
                            cols: 103,
                            rows: 36,
                        })
                        .unwrap();
                        input.send(input_line).await.unwrap();
                    }
                    if pending.is_none() && text.contains(marker) {
                        break;
                    }
                }
            }
        })
        .await;
        cancelled.cancel();
        timeout(Duration::from_secs(10), task)
            .await
            .expect("ConPTY cleanup timed out")
            .unwrap()
            .unwrap();
        let captured = String::from_utf8_lossy(&bytes);
        assert!(
            capture.is_ok() && captured.contains(marker),
            "ConPTY did not return {marker:?}: {captured:?}"
        );
    }

    #[tokio::test]
    async fn native_conpty_powershell_input_output_and_resize() {
        let mut command = shell_command(LocalShell::Powershell, false).unwrap();
        command.args([
            "-NoProfile",
            "-Command",
            "$value = Read-Host 'terminal-pty-ready'; Write-Output ('pty-{0}-{1}x{2}' -f $value,[Console]::WindowWidth,[Console]::WindowHeight); $null = Read-Host",
        ]);
        conpty_roundtrip(
            command,
            Input::Keyboard(b"roundtrip\r".to_vec()),
            "pty-roundtrip-103x36",
        )
        .await;
    }

    #[tokio::test]
    async fn native_conpty_delivery_line_reaches_powershell_and_reports_bytes() {
        use crate::delivery_input::{Line, Outcome, Progress, now_ms};

        let mut command = shell_command(LocalShell::Powershell, false).unwrap();
        command.args([
            "-NoProfile",
            "-Command",
            "$value = Read-Host 'terminal-pty-ready'; Write-Output ('pty-delivery:' + $value); $null = Read-Host",
        ]);
        let progress = Progress::new();
        let text = "fixture-line";
        let line = Line {
            text: text.into(),
            cr: true,
            interval_ms: 0,
            expires_at: now_ms() + 24_000,
            progress: progress.clone(),
        };
        conpty_roundtrip(command, Input::Line(line), "pty-delivery:fixture-line").await;
        assert_eq!(
            progress.settled().await,
            Outcome::Written {
                body_bytes: text.len(),
                cr: true
            }
        );
    }

    #[tokio::test]
    #[ignore = "requires a preinstalled WSL distribution"]
    async fn native_conpty_wsl_input_output() {
        let mut command = shell_command(LocalShell::Wsl, false).unwrap();
        command.args([
            "--exec",
            "/bin/sh",
            "-c",
            "PS1='terminal-pty-ready> ' exec /bin/sh -i",
        ]);
        conpty_roundtrip(
            command,
            Input::Keyboard(b"printf '%s%s\\n' wsl- pty-roundtrip\r".to_vec()),
            "wsl-pty-roundtrip",
        )
        .await;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn isolated_pty_passes_shell_integration_markers() {
        let root = tempfile::tempdir().unwrap();
        let mut command = CommandBuilder::new("/bin/sh");
        command.args([
            "-c",
            r#"printf '\x1b]133;A\x07fixture$ \x1b]133;B\x07false
\x1b]133;C\x07'; false; printf '\x1b]133;D;%s\x07' "$?""#,
        ]);
        command.cwd(root.path());
        command.env("HOME", root.path());
        let (_input, rx) = mpsc::channel(1);
        let (_size, dimensions) = watch::channel(Size { cols: 80, rows: 24 });
        let (_settings_tx, settings) = watch::channel(Settings::default());
        let (_highlight_tx, highlight) = watch::channel(true);
        let (event, mut output) = mpsc::unbounded_channel();
        let sink: Sink =
            Arc::new(move |value| event.send(value).map_err(|error| error.to_string()));
        run(
            command,
            rx,
            dimensions,
            highlight,
            settings,
            None,
            &sink,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        drop(sink);
        let mut bytes = Vec::new();
        while let Some(event) = output.recv().await {
            if let Event::Output { bytes: chunk } = event {
                bytes.extend(chunk);
            }
        }
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.contains("\x1b]133;B\x07false"), "{text:?}");
        assert!(text.contains("\x1b]133;D;1\x07"), "{text:?}");
    }

    #[tokio::test]
    async fn isolated_local_pty_roundtrip_resize_and_exit() {
        let root = tempfile::tempdir().unwrap();
        let mut command = CommandBuilder::new("/bin/sh");
        command.args(["-i"]);
        command.cwd(root.path());
        command.env_remove("ENV");
        command.env_remove("BASH_ENV");
        command.env("HOME", root.path());
        command.env("PS1", "fixture-pty$ ");
        let (input, rx) = mpsc::channel(8);
        let (size, dimensions) = watch::channel(Size { cols: 80, rows: 24 });
        let (event, mut output) = mpsc::unbounded_channel();
        let sink: Sink =
            Arc::new(move |value| event.send(value).map_err(|error| error.to_string()));
        let cancelled = CancellationToken::new();
        let (settings_tx, settings) = watch::channel(Settings::default());
        let (highlight_tx, highlight) = watch::channel(false);
        let task = tokio::spawn(async move {
            let _hold_senders = (settings_tx, highlight_tx);
            run(
                command, rx, dimensions, highlight, settings, None, &sink, &cancelled,
            )
            .await
        });
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(5), output.recv())
                .await
                .unwrap(),
            Some(Event::Connected)
        ));
        size.send(Size {
            cols: 103,
            rows: 36,
        })
        .unwrap();
        input
            .send(Input::Keyboard(
                b"stty size; printf '%s%s\n' pty- roundtrip; exit 7
"
                .to_vec(),
            ))
            .await
            .unwrap();
        let captured = tokio::time::timeout(Duration::from_secs(6), async {
            let mut bytes = Vec::new();
            while let Some(event) = output.recv().await {
                if let Event::Output { bytes: chunk } = event {
                    bytes.extend(chunk);
                }
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
        .await
        .unwrap();
        assert!(captured.contains("pty-roundtrip"), "{captured:?}");
        assert!(captured.contains("36 103"), "{captured:?}");
        assert!(task.await.unwrap().unwrap().contains("7"));
    }
}
