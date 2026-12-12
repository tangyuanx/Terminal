use crate::{
    ansi::{Stripper, Utf8Chunks, utf8_cut},
    model::{Connection, LogSettings},
};
use chrono::Local;
use std::{
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::{
    fs::{File, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::mpsc,
};

pub fn spawn(
    directory: PathBuf,
    connection: &Connection,
    settings: LogSettings,
    archive: Archive,
) -> (
    mpsc::Sender<Vec<u8>>,
    tokio::task::JoinHandle<io::Result<()>>,
) {
    let (sender, receiver) = mpsc::channel(128);
    let basename = format!(
        "{}_{}_{}",
        sanitize(&connection.name),
        sanitize(&connection.host),
        Local::now().format("%Y%m%d_%H%M%S")
    );
    let task = tokio::spawn(async move {
        let mut writer = LogWriter::new(
            directory,
            basename,
            u64::from(settings.rotate_mb) * 1024 * 1024,
            settings.strip_ansi,
            settings.timestamps,
            archive,
        )
        .await?;
        writer.run(receiver).await
    });
    (sender, task)
}

#[derive(Clone, Default)]
pub struct Archive(Arc<Mutex<Vec<PathBuf>>>);

#[derive(serde::Serialize)]
pub struct ArchivePreview {
    text: String,
    bytes: u64,
    files: usize,
    truncated: bool,
}

impl Archive {
    async fn snapshot(&self) -> io::Result<Vec<(PathBuf, u64)>> {
        let paths = self.0.lock().unwrap().clone();
        let mut snapshot = Vec::with_capacity(paths.len());
        for path in paths {
            let size = tokio::fs::metadata(&path).await?.len();
            snapshot.push((path, size));
        }
        Ok(snapshot)
    }

    pub async fn preview(&self) -> io::Result<ArchivePreview> {
        let files = self.snapshot().await?;
        let count = files.len();
        let bytes = files.iter().map(|(_, size)| size).sum::<u64>();
        let mut remaining = bytes.saturating_sub(32 * 1024);
        let truncated = remaining != 0;
        let mut output = Vec::new();
        for (path, size) in files {
            if remaining >= size {
                remaining -= size;
                continue;
            }
            let mut file = File::open(path).await?;
            file.seek(io::SeekFrom::Start(remaining)).await?;
            file.take(size - remaining).read_to_end(&mut output).await?;
            remaining = 0;
        }
        Ok(ArchivePreview {
            text: String::from_utf8_lossy(&output).into_owned(),
            bytes,
            files: count,
            truncated,
        })
    }

    pub async fn export(&self, output: &mut File) -> io::Result<()> {
        let files = self.snapshot().await?;
        if files.is_empty() {
            return Err(io::Error::other("当前会话没有落盘日志"));
        }
        for (path, length) in files {
            let file = File::open(path).await?;
            let copied = tokio::io::copy(&mut file.take(length), output).await?;
            if copied != length {
                return Err(io::Error::other("读取期间日志文件被截断"));
            }
        }
        Ok(())
    }
}

pub fn sanitize(value: &str) -> String {
    // Leave room for both fields, the timestamp, rolling suffix and extension.
    let mut safe = String::new();
    for character in value.chars().take(40) {
        let character = if character.is_alphanumeric() || matches!(character, '-' | '_' | '.') {
            character
        } else {
            '_'
        };
        if safe.len() + character.len_utf8() > 96 {
            break;
        }
        safe.push(character);
    }
    let safe = safe.trim_matches('.');
    if safe.is_empty() {
        return "ssh".into();
    }
    let stem = safe
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let numbered_device = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || numbered_device.is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        return format!("_{safe}");
    }
    safe.into()
}

struct LogWriter {
    directory: PathBuf,
    basename: String,
    archive: Archive,
    next: u32,
    file: File,
    size: u64,
    limit: u64,
    at_line_start: bool,
    strip: Option<Stripper>,
    timestamps: bool,
    utf8: Utf8Chunks,
}

async fn allocate(
    directory: &Path,
    basename: &str,
    next: &mut u32,
    archive: &Archive,
) -> io::Result<File> {
    loop {
        let suffix = if *next == 0 {
            String::new()
        } else {
            format!("_{next:03}")
        };
        *next = next
            .checked_add(1)
            .ok_or_else(|| io::Error::other("日志文件编号已用完"))?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let path = directory.join(format!("{basename}{suffix}.log"));
        match options.open(&path).await {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Ok(file) => {
                archive.0.lock().unwrap().push(path);
                return Ok(file);
            }
            Err(error) => return Err(error),
        }
    }
}

impl LogWriter {
    async fn new(
        directory: PathBuf,
        basename: String,
        limit: u64,
        strip: bool,
        timestamps: bool,
        archive: Archive,
    ) -> io::Result<Self> {
        tokio::fs::create_dir_all(&directory).await?;
        let mut next = 0;
        let file = allocate(&directory, &basename, &mut next, &archive).await?;
        Ok(Self {
            directory,
            basename,
            archive,
            next,
            file,
            size: 0,
            limit: limit.max(64),
            at_line_start: true,
            strip: strip.then(Stripper::default),
            timestamps,
            utf8: Utf8Chunks::default(),
        })
    }

    async fn run(&mut self, mut receiver: mpsc::Receiver<Vec<u8>>) -> io::Result<()> {
        while let Some(bytes) = receiver.recv().await {
            let data = match &mut self.strip {
                Some(strip) => strip.feed(&bytes),
                None => bytes,
            };
            let bytes = self.utf8.feed(&data);
            self.write(&bytes).await?;
        }
        let tail = self.utf8.finish();
        self.write(&tail).await?;
        self.file.flush().await
    }

    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            if self.at_line_start && self.timestamps {
                let timestamp = Local::now().format("[%Y-%m-%d %H:%M:%S] ").to_string();
                if self.size + timestamp.len() as u64 + 4 > self.limit {
                    self.roll().await?;
                }
                self.write_part(timestamp.as_bytes()).await?;
            }
            self.write_part(line).await?;
            self.at_line_start = line.ends_with(b"\n");
        }
        Ok(())
    }

    async fn write_part(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        while !bytes.is_empty() {
            let cut = utf8_cut(bytes, bytes.len().min((self.limit - self.size) as usize));
            if cut == 0 {
                self.roll().await?;
                continue;
            }
            self.file.write_all(&bytes[..cut]).await?;
            self.size += cut as u64;
            bytes = &bytes[cut..];
        }
        Ok(())
    }

    async fn roll(&mut self) -> io::Result<()> {
        self.file.flush().await?;
        self.file = allocate(
            &self.directory,
            &self.basename,
            &mut self.next,
            &self.archive,
        )
        .await?;
        self.size = 0;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_windows_devices_and_limits_multibyte_filenames() {
        assert_eq!(sanitize("Con.example"), "_Con.example");
        assert_eq!(sanitize("lpt².name"), "_lpt².name");
        assert_eq!(sanitize("logs.example"), "logs.example");
        let field = sanitize(&"𠀀".repeat(40));
        assert_eq!(field.len(), 96);
        assert!(format!("{field}_{field}_20261212_090000_4294967294.log").len() < 255);
    }

    #[tokio::test]
    async fn strips_cross_chunk_ansi_and_keeps_utf8_timestamps_and_rolls_without_clobbering() {
        let root = tempfile::tempdir().unwrap();
        let name = sanitize("../蓝/host:*");
        assert_eq!(name, "_蓝_host__");
        let mut first = LogWriter::new(
            root.path().into(),
            name.clone(),
            64,
            true,
            true,
            Archive::default(),
        )
        .await
        .unwrap();
        let mut second = LogWriter::new(
            root.path().into(),
            name.clone(),
            64,
            false,
            false,
            Archive::default(),
        )
        .await
        .unwrap();
        let (tx, rx) = mpsc::channel(8);
        for chunk in [
            b"\x1b[3".as_slice(),
            b"1m\x1b]2;label",
            b"\x1b\\\xe4",
            b"\xb8\xad\x1b[0m tail\n",
            &vec![b'A'; 116],
            b"\n",
        ] {
            tx.send(chunk.to_vec()).await.unwrap();
        }
        drop(tx);
        first.run(rx).await.unwrap();
        second.write(b"\x1b[31mraw\x1b[0m").await.unwrap();
        second.file.flush().await.unwrap();

        let mut files = std::fs::read_dir(root.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        files.sort();
        assert_eq!(files.len(), 4);
        let start = std::fs::read_to_string(&files[0]).unwrap();
        assert!(start.starts_with('[') && start.contains("] 中 tail\n["));
        assert!(!start.contains("label") && !start.contains('\x1b'));
        assert_eq!(std::fs::read(&files[1]).unwrap(), b"\x1b[31mraw\x1b[0m");
        for file in &files {
            assert!(file.metadata().unwrap().len() <= 64);
        }
        assert_eq!(
            std::fs::read_to_string(&files[3]).unwrap().chars().last(),
            Some('\n')
        );
    }

    #[tokio::test]
    async fn archive_tracks_exact_rolled_files_and_exports_in_order() {
        let root = tempfile::tempdir().unwrap();
        let archive = Archive::default();
        let mut writer = LogWriter::new(
            root.path().into(),
            "same".into(),
            64,
            false,
            false,
            archive.clone(),
        )
        .await
        .unwrap();
        let _other = LogWriter::new(
            root.path().into(),
            "same".into(),
            64,
            false,
            false,
            Archive::default(),
        )
        .await
        .unwrap();
        let expected = format!("{}tail", "界".repeat(48));
        writer.write(expected.as_bytes()).await.unwrap();
        writer.file.flush().await.unwrap();
        let preview = archive.preview().await.unwrap();
        assert_eq!(preview.text, expected);
        assert_eq!(preview.files, 3);
        let mut export = crate::download::Download::new(root.path().into()).unwrap();
        archive.export(&mut export.file).await.unwrap();
        let path = export.finish("export.log").await.unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
    }

    #[tokio::test]
    async fn directory_error_is_reported_by_async_task() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("file");
        std::fs::write(&file, "not a directory").unwrap();
        let connection = Connection {
            name: "test".into(),
            host: "127.0.0.1".into(),
            port: 22,
            username: "fixture".into(),
            auth: crate::model::AuthKind::Password,
            key_path: String::new(),
            jump_profile: None,
        };
        let (_sender, task) = spawn(
            file,
            &connection,
            LogSettings::default(),
            Archive::default(),
        );
        assert!(task.await.unwrap().is_err());
    }
}
