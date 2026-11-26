use crate::session::SessionConfig;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::path::Path;
use std::time::Duration;

#[derive(Debug)]
pub enum EnxameError {
    InvalidInput(String),
    Transport(String),
    HttpStatus { status: u16, body: String },
    Json(serde_json::Error),
    Io(std::io::Error),
}

impl fmt::Display for EnxameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EnxameError::InvalidInput(msg) => write!(f, "{msg}"),
            EnxameError::Transport(msg) => write!(f, "transport error: {msg}"),
            EnxameError::HttpStatus { status, body } => {
                if let Ok(v) = serde_json::from_str::<Value>(body) {
                    if let Some(msg) = v
                        .get("message")
                        .or_else(|| v.get("error"))
                        .and_then(|m| m.as_str())
                    {
                        return write!(f, "HTTP {status}: {msg}");
                    }
                }
                write!(f, "HTTP {status}: {body}")
            }
            EnxameError::Json(e) => write!(f, "json error: {e}"),
            EnxameError::Io(e) => write!(f, "io error: {e}"),
        }
    }
}

impl std::error::Error for EnxameError {}

impl From<serde_json::Error> for EnxameError {
    fn from(value: serde_json::Error) -> Self {
        EnxameError::Json(value)
    }
}

impl From<std::io::Error> for EnxameError {
    fn from(value: std::io::Error) -> Self {
        EnxameError::Io(value)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawHttpResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Clone)]
pub struct EnxameClient {
    session: SessionConfig,
    agent: ureq::Agent,
}

impl EnxameClient {
    pub fn new(session: SessionConfig) -> Self {
        let cfg = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build();
        Self {
            session,
            agent: ureq::Agent::new_with_config(cfg),
        }
    }

    pub fn session(&self) -> &SessionConfig {
        &self.session
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.session.normalized_base_url(), path)
    }

    /// Low-level HTTP transport used both by typed SDK calls and by the Tauri desktop IPC bridge.
    pub fn raw_request(
        &self,
        method: &str,
        full_url: &str,
        headers: &HashMap<String, String>,
        body: Option<&str>,
    ) -> Result<RawHttpResponse, EnxameError> {
        let upper = method.to_uppercase();
        let resp = match upper.as_str() {
            "GET" => {
                let mut req = self.agent.get(full_url);
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.call()
            }
            "DELETE" => {
                let mut req = self.agent.delete(full_url);
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.call()
            }
            "POST" => {
                let mut req = self.agent.post(full_url);
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                match body {
                    Some(b) => req.send(b),
                    None => req.send_empty(),
                }
            }
            "PUT" => {
                let mut req = self.agent.put(full_url);
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                match body {
                    Some(b) => req.send(b),
                    None => req.send_empty(),
                }
            }
            "PATCH" => {
                let mut req = self.agent.patch(full_url);
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                match body {
                    Some(b) => req.send(b),
                    None => req.send_empty(),
                }
            }
            other => {
                return Err(EnxameError::InvalidInput(format!(
                    "unsupported HTTP method: {other}"
                )))
            }
        }
        .map_err(|e| EnxameError::Transport(e.to_string()))?;

        let status = resp.status().as_u16();
        let text = resp
            .into_body()
            .read_to_string()
            .map_err(|e| EnxameError::Transport(e.to_string()))?;
        Ok(RawHttpResponse { status, body: text })
    }

    fn request_json(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, EnxameError> {
        let mut headers = HashMap::new();
        if !self.session.token.trim().is_empty() {
            headers.insert(
                "Authorization".to_string(),
                format!("Bearer {}", self.session.token.trim()),
            );
        }
        let body_str = match body {
            Some(v) => {
                headers.insert("Content-Type".to_string(), "application/json".to_string());
                Some(serde_json::to_string(v)?)
            }
            None => None,
        };
        let res = self.raw_request(method, &self.url(path), &headers, body_str.as_deref())?;
        if res.status >= 300 {
            return Err(EnxameError::HttpStatus {
                status: res.status,
                body: res.body,
            });
        }
        if res.body.trim().is_empty() {
            return Ok(json!({ "ok": true }));
        }
        Ok(serde_json::from_str(&res.body)?)
    }

    // --- Discovery & health ---
    pub fn health(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/healthz", None)
    }
    pub fn manifest(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/.well-known/suite-service.json", None)
    }
    pub fn brand(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/brand", None)
    }
    pub fn mesh_info(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/mesh/info", None)
    }

    // --- Jobs ---
    pub fn list_jobs(&self, state: Option<&str>) -> Result<Value, EnxameError> {
        let path = match state.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
            Some(st) => format!("/v1/jobs?state={}", url::form_urlencoded::byte_serialize(st.as_bytes()).collect::<String>()),
            None => "/v1/jobs".to_string(),
        };
        self.request_json("GET", &path, None)
    }

    pub fn get_job(&self, job_id: &str) -> Result<Value, EnxameError> {
        self.request_json("GET", &format!("/v1/jobs/{job_id}"), None)
    }

    pub fn inspect_job(&self, payload: &Value) -> Result<Value, EnxameError> {
        let enriched = attach_local_torrent_if_present(payload)?;
        self.request_json("POST", "/v1/jobs/inspect", Some(&enriched))
    }

    pub fn create_job(&self, payload: &Value) -> Result<Value, EnxameError> {
        let enriched = attach_local_torrent_if_present(payload)?;
        self.request_json("POST", "/v1/jobs", Some(&enriched))
    }

    pub fn pause_job(&self, job_id: &str) -> Result<Value, EnxameError> {
        self.request_json("POST", &format!("/v1/jobs/{job_id}/pause"), None)
    }

    pub fn resume_job(&self, job_id: &str) -> Result<Value, EnxameError> {
        self.request_json("POST", &format!("/v1/jobs/{job_id}/resume"), None)
    }

    pub fn cancel_job(&self, job_id: &str) -> Result<Value, EnxameError> {
        self.request_json("POST", &format!("/v1/jobs/{job_id}/cancel"), None)
    }

    pub fn delete_job(&self, job_id: &str) -> Result<Value, EnxameError> {
        self.request_json("DELETE", &format!("/v1/jobs/{job_id}"), None)
    }

    // --- Nodes ---
    pub fn list_nodes(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/nodes", None)
    }

    pub fn register_node(&self, payload: &Value) -> Result<Value, EnxameError> {
        self.request_json("POST", "/v1/nodes", Some(payload))
    }

    pub fn refresh_node(&self, node_id: &str) -> Result<Value, EnxameError> {
        self.request_json("POST", &format!("/v1/nodes/{node_id}/refresh"), None)
    }

    pub fn delete_node(&self, node_id: &str) -> Result<Value, EnxameError> {
        self.request_json("DELETE", &format!("/v1/nodes/{node_id}"), None)
    }

    // --- Rules ---
    pub fn list_rules(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/rules", None)
    }

    pub fn create_rule(&self, payload: &Value) -> Result<Value, EnxameError> {
        self.request_json("POST", "/v1/rules", Some(payload))
    }

    pub fn update_rule(&self, rule_id: &str, payload: &Value) -> Result<Value, EnxameError> {
        self.request_json("PUT", &format!("/v1/rules/{rule_id}"), Some(payload))
    }

    pub fn delete_rule(&self, rule_id: &str) -> Result<Value, EnxameError> {
        self.request_json("DELETE", &format!("/v1/rules/{rule_id}"), None)
    }

    // --- Settings & Maintenance ---
    pub fn get_settings(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/settings", None)
    }

    pub fn update_settings(&self, payload: &Value) -> Result<Value, EnxameError> {
        self.request_json("PUT", "/v1/settings", Some(payload))
    }

    pub fn trigger_cleanup(&self) -> Result<Value, EnxameError> {
        self.request_json("POST", "/v1/maintenance/cleanup", None)
    }

    // --- Pairing v2 Admin ---
    pub fn create_pair_secret(&self) -> Result<Value, EnxameError> {
        self.request_json("POST", "/v1/admin/pair/secret", None)
    }

    pub fn list_pending_claims(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/admin/pair/pending", None)
    }

    pub fn approve_claim(&self, request_id: &str, role: &str) -> Result<Value, EnxameError> {
        let body = json!({ "role": if role.trim().is_empty() { "owner" } else { role.trim() } });
        self.request_json(
            "POST",
            &format!("/v1/admin/pair/approve/{request_id}"),
            Some(&body),
        )
    }

    pub fn deny_claim(&self, request_id: &str) -> Result<Value, EnxameError> {
        self.request_json("POST", &format!("/v1/admin/pair/deny/{request_id}"), None)
    }

    pub fn list_devices(&self) -> Result<Value, EnxameError> {
        self.request_json("GET", "/v1/admin/devices", None)
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<Value, EnxameError> {
        self.request_json("DELETE", &format!("/v1/admin/devices/{device_id}"), None)
    }

    /// Composite status snapshot used by MCP `enxame_status` and CLI `enxame status`.
    pub fn full_status(&self) -> Result<Value, EnxameError> {
        let health = self.health()?;
        let manifest = self.manifest().unwrap_or_else(|_| json!(null));
        let mesh = self.mesh_info().unwrap_or_else(|_| json!(null));
        let nodes = self.list_nodes().unwrap_or_else(|_| json!({"nodes": []}));
        let jobs = self.list_jobs(None).unwrap_or_else(|_| json!({"jobs": []}));
        let rules = self.list_rules().unwrap_or_else(|_| json!({"rules": []}));
        Ok(json!({
            "controllerUrl": self.session.normalized_base_url(),
            "mode": self.session.mode,
            "health": health,
            "manifest": manifest,
            "mesh": mesh,
            "nodes": nodes.get("nodes").cloned().unwrap_or_else(|| json!([])),
            "jobsCount": jobs.get("jobs").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "rulesCount": rules.get("rules").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
        }))
    }
}

/// If the payload includes a local `torrentPath` (or `sourceUri` pointing to an existing `.torrent` file),
/// reads the file into `torrentB64` so callers don't have to base64-encode manually.
fn attach_local_torrent_if_present(payload: &Value) -> Result<Value, EnxameError> {
    let Some(obj) = payload.as_object() else {
        return Ok(payload.clone());
    };
    let mut out = obj.clone();

    let candidate_path = out
        .remove("torrentPath")
        .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            out.get("sourceUri")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| {
                    !s.starts_with("http://")
                        && !s.starts_with("https://")
                        && !s.starts_with("magnet:")
                        && Path::new(s).is_file()
                })
        });

    if let Some(file_path) = candidate_path {
        let bytes = fs::read(&file_path)?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        out.insert("torrentB64".to_string(), Value::String(b64));
        if out.get("sourceType").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
            out.insert("sourceType".to_string(), Value::String("torrent".to_string()));
        }
        if out.get("name").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
            if let Some(stem) = Path::new(&file_path).file_stem().and_then(|s| s.to_str()) {
                out.insert("name".to_string(), Value::String(stem.to_string()));
            }
        }
        if out.get("sourceUri").and_then(|v| v.as_str()) == Some(file_path.as_str()) {
            out.remove("sourceUri");
        }
    }

    Ok(Value::Object(out))
}
