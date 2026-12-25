use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AuthKind {
    Password,
    Key,
    Agent,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthKind,
    pub key_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_profile: Option<String>,
}

impl Connection {
    pub fn validate(&mut self) -> Result<(), String> {
        self.host = self
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        self.username = self.username.trim().to_owned();
        self.name = self.name.trim().to_owned();
        self.key_path = self.key_path.trim().to_owned();
        if self.host.is_empty()
            || self.host.len() > 253
            || self
                .host
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || "/\\@".contains(c))
            || self.port == 0
            || self.username.is_empty()
            || self.username.len() > 256
            || self.username.chars().any(char::is_control)
        {
            return Err("请输入有效的主机、端口和用户名".into());
        }
        if self.name.is_empty() {
            self.name.clone_from(&self.host);
        }
        if self.auth == AuthKind::Key && self.key_path.is_empty() {
            return Err("请输入本机私钥文件路径".into());
        }
        Ok(())
    }

    pub fn host_id(&self) -> String {
        format!("[{}]:{}", self.host.to_ascii_lowercase(), self.port)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub group: String,
    #[serde(flatten)]
    pub connection: Connection,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSummary {
    #[serde(flatten)]
    pub profile: Profile,
    pub has_secret: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LogSettings {
    pub enabled: bool,
    pub strip_ansi: bool,
    pub timestamps: bool,
    pub rotate_mb: u32,
    pub directory: String,
}

impl Default for LogSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            strip_ansi: true,
            timestamps: false,
            rotate_mb: 50,
            directory: String::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    pub enabled: bool,
    pub pattern: String,
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    pub color: String,
    pub scope: Scope,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    Word,
    Line,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub logs: LogSettings,
    pub highlight: bool,
    pub rules: Vec<Rule>,
    pub font_size: u8,
    pub default_local_shell: LocalShell,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalShell {
    Powershell,
    Wsl,
    GitBash,
}

impl Default for Settings {
    fn default() -> Self {
        let presets = [
            ("ERROR|FATAL|FAIL|Exception", "#F78489"),
            ("WARN|WARNING", "#EDB675"),
            ("INFO", "#80D6AE"),
            ("DEBUG|TRACE", "#8DA9DF"),
        ];
        Self {
            logs: LogSettings::default(),
            highlight: true,
            rules: presets
                .into_iter()
                .map(|(pattern, color)| Rule {
                    name: pattern.split('|').next().unwrap_or_default().into(),
                    enabled: true,
                    pattern: pattern.into(),
                    regex: false,
                    case_sensitive: false,
                    color: color.into(),
                    scope: Scope::Word,
                })
                .collect(),
            font_size: 13,
            default_local_shell: LocalShell::Powershell,
        }
    }
}
