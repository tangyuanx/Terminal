use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags},
};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, String>;
const PREVIEW_LIMIT: usize = 256 * 1024;
const BLOCK: usize = 32 * 1024;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Request {
    List {
        path: String,
    },
    Preview {
        path: String,
    },
    Save {
        path: String,
        text: String,
        original: String,
    },
    Mkdir {
        path: String,
    },
    Delete {
        path: String,
        directory: bool,
    },
}

impl Request {
    fn path(&self) -> &str {
        match self {
            Self::List { path }
            | Self::Preview { path }
            | Self::Save { path, .. }
            | Self::Mkdir { path }
            | Self::Delete { path, .. } => path,
        }
    }
}

#[derive(Serialize)]
pub struct Entry {
    name: String,
    directory: bool,
    size: u64,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Response {
    Listing { path: String, entries: Vec<Entry> },
    Text { text: String },
    Done,
}

#[derive(Serialize)]
pub struct Progress {
    transferred: u64,
    total: u64,
}

fn validate_path(path: &str) -> Result<()> {
    if path.is_empty() || path.len() > 4096 || path.contains('\0') {
        return Err("远端路径无效".into());
    }
    Ok(())
}

pub async fn execute(
    session: &SftpSession,
    request: Request,
    cancelled: &CancellationToken,
) -> Result<Response> {
    validate_path(request.path())?;
    if let Request::Save {
        path,
        text,
        original,
    } = request
    {
        save(session, &path, &text, &original, cancelled).await?;
        return Ok(Response::Done);
    }
    let operation = async {
        match request {
            Request::List { path } => {
                let path = session
                    .canonicalize(path)
                    .await
                    .map_err(error)?
                    .into_string()
                    .map_err(|_| "远端目录路径不是 UTF-8")?;
                let mut entries = session
                    .read_dir(path.as_str())
                    .await
                    .map_err(error)?
                    .filter_map(|entry| {
                        let name = entry.file_name().into_string().ok()?;
                        if name.is_empty()
                            || name.contains('/')
                            || name.contains('\0')
                            || [".", ".."].contains(&name.as_str())
                        {
                            return None;
                        }
                        let metadata = entry.metadata();
                        Some(Entry {
                            name,
                            directory: metadata.is_dir(),
                            size: metadata.len(),
                        })
                    })
                    .collect::<Vec<_>>();
                entries.sort_unstable_by(|left, right| {
                    right
                        .directory
                        .cmp(&left.directory)
                        .then_with(|| left.name.cmp(&right.name))
                });
                Ok(Response::Listing { path, entries })
            }
            Request::Preview { path } => {
                let bytes = read(session, path, PREVIEW_LIMIT).await?;
                if bytes.contains(&0) {
                    return Err("文件含二进制数据".into());
                }
                let text = String::from_utf8(bytes).map_err(|_| "仅支持 UTF-8 文本预览")?;
                Ok(Response::Text { text })
            }
            Request::Save { .. } => unreachable!(),
            Request::Mkdir { path } => {
                session.create_dir(path).await.map_err(error)?;
                Ok(Response::Done)
            }
            Request::Delete { path, directory } => {
                if !path.starts_with('/')
                    || path
                        .trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .is_none_or(|name| ["", ".", ".."].contains(&name))
                {
                    return Err("无法删除该路径".into());
                }
                if directory {
                    session.remove_dir(path).await
                } else {
                    session.remove_file(path).await
                }
                .map_err(error)?;
                Ok(Response::Done)
            }
        }
    };
    tokio::select! {
        _ = cancelled.cancelled() => Err("SSH 会话已断开".into()),
        result = operation => result,
    }
}

pub async fn download(
    session: &SftpSession,
    path: String,
    output: &mut (impl AsyncWrite + Unpin),
    progress: Option<&Channel<Progress>>,
    cancelled: &CancellationToken,
) -> Result<()> {
    validate_path(&path)?;
    let transfer = async {
        let mut file = session.open(path).await.map_err(error)?;
        let total = file.metadata().await.map_err(error)?.len();
        let mut buffer = vec![0; BLOCK];
        let mut transferred = 0;
        loop {
            let count = file.read(&mut buffer).await.map_err(error)?;
            if count == 0 {
                break;
            }
            output.write_all(&buffer[..count]).await.map_err(error)?;
            transferred += count as u64;
            report(progress, transferred, total.max(transferred))?;
        }
        output.flush().await.map_err(error)?;
        file.close().await.map_err(error)?;
        Ok(())
    };
    tokio::select! {
        _ = cancelled.cancelled() => Err("SSH 会话已断开".into()),
        result = transfer => result,
    }
}

pub async fn upload(
    session: &SftpSession,
    path: &str,
    input: &mut (impl AsyncRead + Unpin),
    total: u64,
    progress: Option<&Channel<Progress>>,
    cancelled: &CancellationToken,
) -> Result<()> {
    validate_path(path)?;
    if session.symlink_metadata(path).await.is_ok() {
        return Err("远端文件已存在".into());
    }
    let staged = staging_path(path);
    let mut file = open_staging(session, &staged).await?;
    let write = async {
        let mut buffer = vec![0; BLOCK];
        let mut transferred = 0;
        loop {
            let count = timeout(Duration::from_secs(60), input.read(&mut buffer))
                .await
                .map_err(|_| "等待上传数据超时")?
                .map_err(error)?;
            if count == 0 {
                break;
            }
            transferred += count as u64;
            if transferred > total {
                return Err("上传数据超过预期长度".into());
            }
            file.write_all(&buffer[..count]).await.map_err(error)?;
            file.flush().await.map_err(error)?;
            report(progress, transferred, total)?;
        }
        if transferred != total {
            return Err("上传数据不完整".into());
        }
        file.close().await.map_err(error)
    };
    let result = tokio::select! {
        _ = cancelled.cancelled() => Err("SSH 会话已断开".into()),
        result = write => result,
    };
    let result = match result {
        Ok(()) if !cancelled.is_cancelled() => {
            session.rename(staged.as_str(), path).await.map_err(error)
        }
        Ok(()) => Err("SSH 会话已断开".into()),
        Err(error) => Err(error),
    };
    if result.is_err() {
        cleanup(session, &staged).await;
    }
    result
}

async fn save(
    session: &SftpSession,
    path: &str,
    text: &str,
    original: &str,
    cancelled: &CancellationToken,
) -> Result<()> {
    if text.len() > PREVIEW_LIMIT || original.len() > PREVIEW_LIMIT || text.contains('\0') {
        return Err("预览写回仅支持 256 KiB 以内的 UTF-8 文本".into());
    }
    let attributes = session.symlink_metadata(path).await.map_err(error)?;
    if !attributes.is_regular() {
        return Err("只能写回普通文件".into());
    }
    let mut protection = FileAttributes::empty();
    protection.permissions = Some(attributes.permissions.ok_or("服务器未提供原文件权限")? & 0o7777);
    let staged = staging_path(path);
    let mut file = open_staging(session, &staged).await?;
    let prepare = async {
        file.write_all(text.as_bytes()).await.map_err(error)?;
        file.flush().await.map_err(error)?;
        let staged_attributes = file.metadata().await.map_err(error)?;
        if attributes.uid != staged_attributes.uid || attributes.gid != staged_attributes.gid {
            protection.uid = attributes.uid;
            protection.gid = attributes.gid;
            let mut ownership = FileAttributes::empty();
            ownership.uid = protection.uid;
            ownership.gid = protection.gid;
            file.set_metadata(ownership).await.map_err(error)?;
            protection.uid = None;
            protection.gid = None;
        }
        file.set_metadata(protection).await.map_err(error)?;
        file.close().await.map_err(error)?;
        let current = session.symlink_metadata(path).await.map_err(error)?;
        if !current.is_regular()
            || current.permissions != attributes.permissions
            || current.uid != attributes.uid
            || current.gid != attributes.gid
            || read(session, path.to_owned(), PREVIEW_LIMIT).await? != original.as_bytes()
        {
            return Err("远端文件已修改，请关闭后重新打开".into());
        }
        Ok(())
    };
    let result = tokio::select! {
        _ = cancelled.cancelled() => Err("SSH 会话已断开".into()),
        result = prepare => result,
    };
    let result = match result {
        Ok(()) if !cancelled.is_cancelled() => {
            match session.posix_rename(staged.as_str(), path).await {
                Ok(true) => Ok(()),
                Ok(false) => Err("服务器不支持原子写回，原文件已保留".into()),
                Err(reason) => Err(error(reason)),
            }
        }
        Ok(()) => Err("SSH 会话已断开".into()),
        Err(error) => Err(error),
    };
    if result.is_err() {
        cleanup(session, &staged).await;
    }
    result
}

async fn open_staging(session: &SftpSession, path: &str) -> Result<russh_sftp::client::fs::File> {
    let mut attributes = FileAttributes::empty();
    attributes.permissions = Some(0o600);
    session
        .open_with_flags_and_attributes(
            path,
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            attributes,
        )
        .await
        .map_err(error)
}

async fn cleanup(session: &SftpSession, path: &str) {
    let _ = timeout(Duration::from_secs(2), session.remove_file(path)).await;
}

async fn read(session: &SftpSession, path: String, limit: usize) -> Result<Vec<u8>> {
    let mut file = session.open(path).await.map_err(error)?;
    let total = file.metadata().await.map_err(error)?.len();
    if total > limit as u64 {
        return Err(format!("文件超过 {} KiB 上限", limit / 1024));
    }
    let mut bytes = Vec::with_capacity(total as usize);
    let mut buffer = vec![0; BLOCK];
    loop {
        let count = file.read(&mut buffer).await.map_err(error)?;
        if count == 0 {
            break;
        }
        if bytes.len() + count > limit {
            return Err("读取期间文件大小超过上限".into());
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    file.close().await.map_err(error)?;
    Ok(bytes)
}

fn staging_path(path: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let directory = path
        .rsplit_once('/')
        .map_or(".", |(directory, _)| directory);
    let process = std::process::id();
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{directory}/.terminal-upload-{process}-{timestamp:x}-{sequence:x}")
}

fn report(progress: Option<&Channel<Progress>>, transferred: u64, total: u64) -> Result<()> {
    if let Some(progress) = progress {
        progress
            .send(Progress { transferred, total })
            .map_err(error)?;
    }
    Ok(())
}

fn error(error: impl std::fmt::Display) -> String {
    format!("SFTP：{error}")
}
