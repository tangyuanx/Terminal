use std::{
    io,
    path::{Path, PathBuf},
};

pub struct Download {
    path: tempfile::TempPath,
    dir: PathBuf,
    pub file: tokio::fs::File,
}

impl Download {
    pub fn new(dir: PathBuf) -> io::Result<Self> {
        let (file, path) = tempfile::Builder::new()
            .prefix(".terminal-transfer-")
            .tempfile_in(&dir)?
            .into_parts();
        Ok(Self {
            path,
            dir,
            file: tokio::fs::File::from_std(file),
        })
    }

    pub async fn finish(self, name: &str) -> io::Result<PathBuf> {
        let Self {
            mut path,
            dir,
            file,
        } = self;
        file.sync_all().await?;
        drop(file);
        let name = Path::new(name);
        let stem = crate::logging::sanitize(
            name.file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or_default(),
        );
        let ext = name
            .extension()
            .and_then(|ext| ext.to_str())
            .filter(|ext| !ext.is_empty())
            .map(|ext| format!(".{}", crate::logging::sanitize(ext)))
            .unwrap_or_default();
        for index in 0..10_000 {
            let name = if index == 0 {
                format!("{stem}{ext}")
            } else {
                format!("{stem} ({index}){ext}")
            };
            let destination = dir.join(name);
            match path.persist_noclobber(&destination) {
                Ok(()) => return Ok(destination),
                Err(tempfile::PathPersistError {
                    error,
                    path: temporary,
                }) if error.kind() == io::ErrorKind::AlreadyExists => path = temporary,
                Err(error) => return Err(error.error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "没有可用下载文件名",
        ))
    }
}
