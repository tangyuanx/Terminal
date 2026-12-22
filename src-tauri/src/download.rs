use std::{
    io,
    path::{Component, Path, PathBuf},
};

pub async fn validate_directory(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "下载目录必须是绝对路径",
        ));
    }
    let directory = tokio::fs::canonicalize(path).await?;
    if !tokio::fs::metadata(&directory).await?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotADirectory,
            "下载位置必须是目录",
        ));
    }
    Ok(directory)
}

#[cfg(windows)]
pub fn choose_directory(window: &tauri::WebviewWindow) -> Result<Option<PathBuf>, String> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{
        System::{
            Com::CoTaskMemFree,
            Ole::{OleInitialize, OleUninitialize},
        },
        UI::Shell::{
            BIF_EDITBOX, BIF_NEWDIALOGSTYLE, BIF_RETURNONLYFSDIRS, BROWSEINFOW, GPFIDL_DEFAULT,
            SHBrowseForFolderW, SHGetPathFromIDListEx,
        },
    };

    let owner = window.hwnd().map_err(|error| error.to_string())?;
    let title: Vec<u16> = "选择本地下载目录".encode_utf16().chain([0]).collect();
    let mut display_name = [0; 260];
    let mut path = vec![0; 32_768];
    let browse = BROWSEINFOW {
        hwndOwner: owner.0,
        pszDisplayName: display_name.as_mut_ptr(),
        lpszTitle: title.as_ptr(),
        ulFlags: BIF_RETURNONLYFSDIRS | BIF_EDITBOX | BIF_NEWDIALOGSTYLE,
        ..Default::default()
    };
    // This runs on the window thread. S_FALSE also requires OleUninitialize.
    let result = unsafe { OleInitialize(ptr::null()) };
    if result < 0 {
        return Err(format!("无法初始化目录选择器（0x{result:08X}）"));
    }
    let folder = unsafe { SHBrowseForFolderW(&browse) };
    let selected = if folder.is_null() {
        Ok(None)
    } else {
        let resolved = unsafe {
            let resolved = SHGetPathFromIDListEx(
                folder,
                path.as_mut_ptr(),
                path.len() as u32,
                GPFIDL_DEFAULT,
            );
            CoTaskMemFree(folder.cast());
            resolved
        };
        match path.iter().position(|&unit| unit == 0) {
            Some(end) if resolved != 0 && end > 0 => {
                Ok(Some(PathBuf::from(OsString::from_wide(&path[..end]))))
            }
            _ => Err("无法读取所选文件夹的本地路径".into()),
        }
    };
    unsafe { OleUninitialize() };
    selected
}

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
            let name = Path::new(&name);
            let mut components = name.components();
            if !matches!(components.next(), Some(Component::Normal(part)) if part == name.as_os_str())
                || components.next().is_some()
            {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "下载文件名无效"));
            }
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
