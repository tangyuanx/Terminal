use crate::model::{AuthKind, Connection, Profile, ProfileSummary, Settings};
use atomic_write_file::AtomicWriteFile;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use zeroize::Zeroizing;

type Secret = Zeroizing<String>;
type Result<T> = std::result::Result<T, String>;

pub trait SecretProtector: Send + Sync {
    fn persistent(&self) -> bool;
    fn seal(&self, input: &[u8]) -> Result<Vec<u8>>;
    fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>>;
}

#[cfg(not(windows))]
pub struct PlatformProtector;

#[cfg(not(windows))]
impl SecretProtector for PlatformProtector {
    fn persistent(&self) -> bool {
        false
    }
    fn seal(&self, _: &[u8]) -> Result<Vec<u8>> {
        Err("当前系统仅支持本次运行期间保存凭据".into())
    }
    fn open(&self, _: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        Err("当前系统无法读取 Windows 加密凭据".into())
    }
}

#[cfg(windows)]
pub struct PlatformProtector;

#[cfg(windows)]
impl SecretProtector for PlatformProtector {
    fn persistent(&self) -> bool {
        true
    }
    fn seal(&self, input: &[u8]) -> Result<Vec<u8>> {
        Ok(dpapi(input, true)?.to_vec())
    }
    fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        dpapi(input, false)
    }
}

#[cfg(windows)]
fn dpapi(input: &[u8], encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::Zeroize;
    let source = CRYPT_INTEGER_BLOB {
        cbData: input.len().try_into().map_err(|_| "凭据太长")?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI allocates the output with LocalAlloc. No machine flag is used.
    let ok = unsafe {
        if encrypt {
            CryptProtectData(
                &source,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &source,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(format!(
            "Windows DPAPI 操作失败（{}）",
            io::Error::last_os_error()
        ));
    }
    if output.cbData == 0 || output.pbData.is_null() {
        if !output.pbData.is_null() {
            unsafe {
                LocalFree(output.pbData.cast());
            }
        }
        return Ok(Zeroizing::new(Vec::new()));
    }
    let buffer = unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
    let result = Zeroizing::new(buffer.to_vec());
    buffer.zeroize();
    unsafe {
        LocalFree(output.pbData.cast());
    }
    Ok(result)
}

#[derive(Clone, Deserialize, Serialize)]
struct StoredProfile {
    profile: Profile,
    encrypted: Option<Vec<u8>>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum SecretEdit {
    Keep,
    Clear,
    Replace { value: String },
}

struct StoreData {
    profiles: Vec<StoredProfile>,
    temporary: HashMap<String, Secret>,
    hosts: HashMap<String, String>,
    settings: Settings,
}

pub struct Store {
    root: PathBuf,
    data: Mutex<StoreData>,
    _lock: fs::File,
    protection: Box<dyn SecretProtector>,
}

pub fn read_json<T: DeserializeOwned + Default>(path: &Path) -> io::Result<T> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error),
    }
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    let options = AtomicWriteFile::options();
    #[cfg(unix)]
    let options = {
        let mut options = options;
        options.mode(0o600);
        options
    };
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.commit()
}

fn write_json(path: &Path, data: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(data).map_err(|e| e.to_string())?;
    write_atomic(path, &bytes).map_err(|e| {
        format!(
            "保存 {} 失败：{e}",
            path.file_name().unwrap_or_default().to_string_lossy()
        )
    })
}

impl Store {
    pub fn open(root: PathBuf, protection: Box<dyn SecretProtector>) -> io::Result<Self> {
        fs::create_dir_all(&root)?;
        let lock = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("instance.lock"))?;
        lock.try_lock()
            .map_err(|e| io::Error::other(format!("应用数据目录已被使用：{e}")))?;
        let mut settings: Settings = read_json(&root.join("settings.json"))?;
        settings.font_size = settings.font_size.clamp(10, 24);
        let data = StoreData {
            profiles: read_json(&root.join("profiles.json"))?,
            hosts: read_json(&root.join("known-hosts.json"))?,
            settings,
            temporary: HashMap::new(),
        };
        Ok(Self {
            root,
            data: Mutex::new(data),
            protection,
            _lock: lock,
        })
    }

    pub fn persistent_secrets(&self) -> bool {
        self.protection.persistent()
    }

    pub fn profiles(&self) -> Vec<ProfileSummary> {
        let data = self.data.lock().unwrap();
        data.profiles
            .iter()
            .map(|stored| ProfileSummary {
                profile: stored.profile.clone(),
                has_secret: (self.protection.persistent() && stored.encrypted.is_some())
                    || data.temporary.contains_key(&stored.profile.id),
            })
            .collect()
    }

    pub fn save_profile(
        &self,
        mut profile: Profile,
        edit: SecretEdit,
        source: Option<String>,
    ) -> Result<()> {
        if profile.id.is_empty() || profile.id.len() > 100 {
            return Err("会话 ID 无效".into());
        }
        profile.connection.validate()?;
        profile.group = profile.group.trim().to_owned();
        let mut data = self.data.lock().unwrap();
        let index = data
            .profiles
            .iter()
            .position(|p| p.profile.id == profile.id);
        if source.is_some() && index.is_some() {
            return Err("复制目标已存在".into());
        }
        let previous = match (&source, index) {
            (Some(id), None) => Some(
                data.profiles
                    .iter()
                    .find(|p| p.profile.id == *id)
                    .ok_or("源会话已删除")?,
            ),
            (_, Some(index)) => Some(&data.profiles[index]),
            _ => None,
        };
        let edit = match (edit, previous) {
            (SecretEdit::Keep, Some(old))
                if !same_credential_target(&old.profile.connection, &profile.connection) =>
            {
                SecretEdit::Clear
            }
            (edit, _) => edit,
        };
        let (encrypted, temporary) = match edit {
            SecretEdit::Keep => (
                previous.and_then(|p| p.encrypted.clone()),
                previous.and_then(|p| data.temporary.get(&p.profile.id).cloned()),
            ),
            SecretEdit::Clear => (None, None),
            SecretEdit::Replace { value } => {
                let value = Zeroizing::new(value);
                if value.len() > 16_384 {
                    return Err("凭据太长".into());
                }
                if value.is_empty() {
                    (None, None)
                } else if self.protection.persistent() {
                    (Some(self.protection.seal(value.as_bytes())?), None)
                } else {
                    (None, Some(value))
                }
            }
        };
        let id = profile.id.clone();
        let mut profiles = data.profiles.clone();
        let stored = StoredProfile { profile, encrypted };
        match index {
            Some(index) => profiles[index] = stored,
            None => profiles.push(stored),
        }
        write_json(&self.root.join("profiles.json"), &profiles)?;
        data.profiles = profiles;
        match temporary {
            Some(secret) => {
                data.temporary.insert(id, secret);
            }
            None => {
                data.temporary.remove(&id);
            }
        }
        Ok(())
    }

    pub fn delete_profile(&self, id: &str) -> Result<()> {
        let mut data = self.data.lock().unwrap();
        let mut profiles = data.profiles.clone();
        profiles.retain(|p| p.profile.id != id);
        write_json(&self.root.join("profiles.json"), &profiles)?;
        data.profiles = profiles;
        data.temporary.remove(id);
        Ok(())
    }

    pub fn resolve(&self, id: &str, use_stored: bool) -> Result<(Connection, Option<Secret>)> {
        let data = self.data.lock().unwrap();
        let stored = data
            .profiles
            .iter()
            .find(|p| p.profile.id == id)
            .ok_or("会话已删除")?;
        let secret = if !use_stored {
            None
        } else if let Some(secret) = data.temporary.get(id) {
            Some(secret.clone())
        } else if let Some(ciphertext) = &stored.encrypted {
            if !self.protection.persistent() {
                None
            } else {
                let plaintext = self.protection.open(ciphertext)?;
                let decoded = std::str::from_utf8(&plaintext).map_err(|_| "凭据编码无效")?;
                Some(Zeroizing::new(decoded.to_owned()))
            }
        } else {
            None
        };
        Ok((stored.profile.connection.clone(), secret))
    }

    pub fn host_fingerprint(&self, host: &str) -> Option<String> {
        self.data.lock().unwrap().hosts.get(host).cloned()
    }

    pub fn trust_host(&self, host: &str, fingerprint: &str) -> Result<()> {
        let mut data = self.data.lock().unwrap();
        if let Some(known) = data.hosts.get(host) {
            return if known == fingerprint {
                Ok(())
            } else {
                Err("主机密钥已变更，连接已拒绝".into())
            };
        }
        let mut hosts = data.hosts.clone();
        hosts.insert(host.into(), fingerprint.into());
        write_json(&self.root.join("known-hosts.json"), &hosts)?;
        data.hosts = hosts;
        Ok(())
    }

    pub fn settings(&self) -> Settings {
        self.data.lock().unwrap().settings.clone()
    }

    pub fn save_settings(&self, settings: Settings) -> Result<()> {
        if !(10..=24).contains(&settings.font_size)
            || !(1..=2048).contains(&settings.logs.rotate_mb)
        {
            return Err("字号须为 10–24，日志滚动大小须为 1–2048 MB".into());
        }
        if !settings.logs.directory.trim().is_empty()
            && !Path::new(settings.logs.directory.trim()).is_absolute()
        {
            return Err("日志目录须为绝对路径".into());
        }
        crate::ansi::compile(&settings.rules)?;
        let mut data = self.data.lock().unwrap();
        write_json(&self.root.join("settings.json"), &settings)?;
        data.settings = settings;
        Ok(())
    }

    pub fn log_dir(&self, settings: &Settings) -> PathBuf {
        let directory = settings.logs.directory.trim();
        if directory.is_empty() {
            self.root.join("logs")
        } else {
            PathBuf::from(directory)
        }
    }
}

fn same_credential_target(old: &Connection, new: &Connection) -> bool {
    old.host_id() == new.host_id()
        && old.username == new.username
        && old.auth == new.auth
        && (new.auth != AuthKind::Key || old.key_path == new.key_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    // Test-only stand-in for the platform cryptographic provider.
    struct TestProtector(Arc<AtomicBool>);
    impl SecretProtector for TestProtector {
        fn persistent(&self) -> bool {
            true
        }
        fn seal(&self, bytes: &[u8]) -> Result<Vec<u8>> {
            if self.0.load(Ordering::Relaxed) {
                return Err("injected encryption failure".into());
            }
            Ok(bytes.iter().map(|b| b ^ 0xd3).collect())
        }
        fn open(&self, bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
            Ok(Zeroizing::new(bytes.iter().map(|b| b ^ 0xd3).collect()))
        }
    }

    fn profile(id: &str) -> Profile {
        Profile {
            id: id.into(),
            group: "lab".into(),
            connection: Connection {
                name: "shell".into(),
                host: "fixture.example".into(),
                port: 22,
                username: "test".into(),
                auth: AuthKind::Password,
                key_path: String::new(),
                jump_profile: None,
            },
        }
    }
    fn replace(value: &str) -> SecretEdit {
        SecretEdit::Replace {
            value: value.into(),
        }
    }

    #[test]
    fn legacy_font_sizes_are_clamped_when_loading_settings() {
        for (legacy, clamped) in [(9, 10), (13, 13), (30, 24)] {
            let root = tempfile::tempdir().unwrap();
            fs::write(
                root.path().join("settings.json"),
                format!(r#"{{"fontSize":{legacy},"highlight":false}}"#),
            )
            .unwrap();
            let store = Store::open(root.path().into(), Box::new(PlatformProtector)).unwrap();
            let mut settings = store.settings();
            assert_eq!(settings.font_size, clamped);
            assert!(!settings.highlight);
            store.save_settings(settings.clone()).unwrap();
            for invalid in [9, 25] {
                settings.font_size = invalid;
                assert!(store.save_settings(settings.clone()).is_err());
            }
            assert_eq!(store.settings().font_size, clamped);
        }
    }

    #[test]
    fn credential_replace_copy_target_change_clear_and_transactional_failure() {
        let root = tempfile::tempdir().unwrap();
        let failure = Arc::new(AtomicBool::new(false));
        let store =
            Store::open(root.path().into(), Box::new(TestProtector(failure.clone()))).unwrap();
        store
            .save_profile(profile("one"), replace("a-sensitive-value"), None)
            .unwrap();
        let disk = root.path().join("profiles.json");
        let committed = fs::read_to_string(&disk).unwrap();
        assert!(!committed.contains("a-sensitive-value"));
        failure.store(true, Ordering::Relaxed);
        assert!(
            store
                .save_profile(profile("one"), replace("replacement"), None)
                .is_err()
        );
        assert_eq!(fs::read_to_string(&disk).unwrap(), committed);
        failure.store(false, Ordering::Relaxed);
        store
            .save_profile(profile("copy"), SecretEdit::Keep, Some("one".into()))
            .unwrap();
        assert_eq!(
            store.resolve("copy", true).unwrap().1.unwrap().as_str(),
            "a-sensitive-value"
        );
        let mut changed = profile("copy");
        changed.connection.port = 2222;
        store.save_profile(changed, SecretEdit::Keep, None).unwrap();
        assert!(store.resolve("copy", true).unwrap().1.is_none());
        fs::remove_file(&disk).unwrap();
        fs::create_dir(&disk).unwrap();
        assert!(
            store
                .save_profile(profile("one"), SecretEdit::Clear, None)
                .is_err()
        );
        assert_eq!(
            store.resolve("one", true).unwrap().1.unwrap().as_str(),
            "a-sensitive-value"
        );
        fs::remove_dir(&disk).unwrap();
        store
            .save_profile(profile("one"), SecretEdit::Clear, None)
            .unwrap();
        assert!(store.resolve("one", true).unwrap().1.is_none());
        store.delete_profile("one").unwrap();
        drop(store);
        let reopened = Store::open(root.path().into(), Box::new(TestProtector(failure))).unwrap();
        assert_eq!(reopened.profiles().len(), 1);
    }

    #[test]
    fn serialized_saves_and_host_pin_conflicts() {
        let root = tempfile::tempdir().unwrap();
        let failure = Arc::new(AtomicBool::new(false));
        let store =
            Store::open(root.path().into(), Box::new(TestProtector(failure.clone()))).unwrap();
        assert!(Store::open(root.path().into(), Box::new(TestProtector(failure))).is_err());
        std::thread::scope(|threads| {
            for index in 0..8 {
                let store = &store;
                threads.spawn(move || {
                    store
                        .save_profile(
                            profile(&format!("session-{index}")),
                            replace("fixture"),
                            None,
                        )
                        .unwrap()
                });
            }
        });
        assert_eq!(store.profiles().len(), 8);
        let first = store.trust_host("[fixture]:22", "SHA256:first");
        let second = store.trust_host("[fixture]:22", "SHA256:second");
        assert!(first.is_ok() && second.is_err());
        assert_eq!(
            store.host_fingerprint("[fixture]:22").as_deref(),
            Some("SHA256:first")
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_keeps_secrets_in_memory_only() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().into(), Box::new(PlatformProtector)).unwrap();
        assert!(!store.persistent_secrets());
        store
            .save_profile(profile("one"), replace("memory-only"), None)
            .unwrap();
        assert!(store.profiles()[0].has_secret);
        assert!(
            !fs::read_to_string(root.path().join("profiles.json"))
                .unwrap()
                .contains("memory-only")
        );
        drop(store);
        let reopened = Store::open(root.path().into(), Box::new(PlatformProtector)).unwrap();
        assert!(!reopened.profiles()[0].has_secret);
        assert!(reopened.resolve("one", true).unwrap().1.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_tamper_rejection() {
        let secret = b"Terminal DPAPI isolated test credential";
        let mut ciphertext = PlatformProtector.seal(secret).unwrap();
        assert!(
            !ciphertext
                .windows(secret.len())
                .any(|window| window == secret)
        );
        assert_eq!(
            PlatformProtector.open(&ciphertext).unwrap().as_slice(),
            secret
        );
        let center = ciphertext.len() / 2;
        ciphertext[center] ^= 1;
        assert!(PlatformProtector.open(&ciphertext).is_err());
    }
}
