use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub base_url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default = "default_mode")]
    pub mode: String,
}

fn default_mode() -> String {
    "paired".to_string()
}

impl SessionConfig {
    pub fn normalized_base_url(&self) -> String {
        self.base_url.trim().trim_end_matches('/').to_string()
    }
}

/// Returns the canonical cross-tool session file path (`~/.config/enxame/session.json`
/// or `$XDG_CONFIG_HOME/enxame/session.json` or `$ENXAME_SESSION_FILE`).
pub fn default_session_path() -> PathBuf {
    if let Ok(explicit) = env::var("ENXAME_SESSION_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("enxame").join("session.json");
        }
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home)
            .join(".config")
            .join("enxame")
            .join("session.json");
    }
    PathBuf::from(".enxame-session.json")
}

pub fn load_session_from_disk() -> io::Result<Option<SessionConfig>> {
    let path = default_session_path();
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)?;
    let parsed: SessionConfig = serde_json::from_str(&raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if parsed.base_url.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(parsed))
}

pub fn save_session_to_disk(session: Option<&SessionConfig>) -> io::Result<()> {
    let path = default_session_path();
    match session {
        None => {
            if path.exists() {
                fs::remove_file(&path)?;
            }
            Ok(())
        }
        Some(cfg) => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let json = serde_json::to_string_pretty(cfg)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            fs::write(&path, json)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
            }
            Ok(())
        }
    }
}

/// Resolves the effective session in priority order:
/// 1. `ENXAME_URL` (+ optional `ENXAME_TOKEN`) environment variables
/// 2. Persisted session file (`~/.config/enxame/session.json`)
/// 3. Local loopback fallback (`http://127.0.0.1:4640`)
pub fn load_effective_session() -> SessionConfig {
    if let Ok(url) = env::var("ENXAME_URL") {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            let token = env::var("ENXAME_TOKEN").unwrap_or_default().trim().to_string();
            let mode = if token.is_empty() {
                "loopback".to_string()
            } else {
                "paired".to_string()
            };
            return SessionConfig {
                base_url: trimmed.trim_end_matches('/').to_string(),
                token,
                mode,
            };
        }
    }
    if let Ok(Some(disk)) = load_session_from_disk() {
        return disk;
    }
    SessionConfig {
        base_url: "http://127.0.0.1:4640".to_string(),
        token: String::new(),
        mode: "loopback".to_string(),
    }
}
