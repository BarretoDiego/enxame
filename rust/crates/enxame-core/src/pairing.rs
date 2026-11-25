use crate::client::{EnxameClient, EnxameError};
use crate::session::SessionConfig;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Sha256;
use std::collections::HashMap;
use std::thread;
use std::time::Duration;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const FORBIDDEN_PARAMS: &[&str] = &[
    "token",
    "mastertoken",
    "apikey",
    "api_key",
    "password",
    "secret",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ParsedPairingUri {
    pub scheme: String,
    pub version: u8,
    pub name: String,
    pub pair: String,
    pub urls: Vec<String>,
    pub fp: Option<String>,
}

pub fn parse_pairing_uri(raw: &str) -> Result<ParsedPairingUri, EnxameError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|e| EnxameError::InvalidInput(format!("invalid pairing URI: {e}")))?;

    if parsed.host_str() != Some("pair") {
        return Err(EnxameError::InvalidInput(
            "URI must follow <scheme>://pair?v=2&...".into(),
        ));
    }

    let mut version = String::new();
    let mut name = String::new();
    let mut pair = String::new();
    let mut urls = Vec::new();
    let mut fp = None;

    for (k, v) in parsed.query_pairs() {
        let key_lower = k.to_lowercase();
        if FORBIDDEN_PARAMS.contains(&key_lower.as_str()) {
            return Err(EnxameError::InvalidInput(format!(
                "forbidden parameter in pairing QR: {k}"
            )));
        }
        match key_lower.as_str() {
            "v" => version = v.trim().to_string(),
            "name" => name = v.trim().to_string(),
            "pair" => pair = v.trim().to_lowercase(),
            "url" => {
                let u = v.trim().to_string();
                if u.starts_with("https://") || u.starts_with("http://127.0.0.1") || u.starts_with("http://localhost") {
                    urls.push(u.trim_end_matches('/').to_string());
                }
            }
            "fp" => {
                let f = v.trim().to_lowercase();
                if !f.is_empty() {
                    fp = Some(f);
                }
            }
            _ => {}
        }
    }

    if version != "2" {
        return Err(EnxameError::InvalidInput(
            "only Pairing v2 (v=2) is supported".into(),
        ));
    }
    if name.is_empty() {
        return Err(EnxameError::InvalidInput("missing server name".into()));
    }
    if pair.len() != 32 || !pair.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(EnxameError::InvalidInput(
            "pairing secret must be 32 hex chars".into(),
        ));
    }
    if urls.is_empty() {
        return Err(EnxameError::InvalidInput(
            "pairing URI contains no valid URLs".into(),
        ));
    }

    Ok(ParsedPairingUri {
        scheme: parsed.scheme().to_lowercase(),
        version: 2,
        name,
        pair,
        urls,
        fp,
    })
}

pub fn generate_nonce_hex() -> Result<String, EnxameError> {
    let mut buf = [0u8; 8];
    getrandom::fill(&mut buf)
        .map_err(|e| EnxameError::InvalidInput(format!("rng failed: {e}")))?;
    Ok(hex::encode(buf))
}

/// Computes the canonical SelfStream Hub Pairing v2 6-digit verification code:
/// `big_endian_u32(HMAC-SHA256(key=hex_decode(secret_hex), msg=nonce)[0..4]) % 1_000_000`.
pub fn compute_verification_code(secret_hex: &str, nonce: &str) -> Result<String, EnxameError> {
    let key = hex::decode(secret_hex.trim())
        .map_err(|e| EnxameError::InvalidInput(format!("invalid secret hex: {e}")))?;
    let mut mac = HmacSha256::new_from_slice(&key)
        .map_err(|e| EnxameError::InvalidInput(format!("hmac init failed: {e}")))?;
    mac.update(nonce.as_bytes());
    let digest = mac.finalize().into_bytes();
    let num = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    Ok(format!("{num:06}"))
}

pub fn format_code(code: &str) -> String {
    if code.len() == 6 {
        format!("{} {}", &code[0..3], &code[3..6])
    } else {
        code.to_string()
    }
}

/// Executes the full Pairing v2 client handshake against the first reachable URL in the QR URI.
pub fn pair_with_uri<F>(
    uri: &str,
    device_name: &str,
    platform: &str,
    mut on_code: F,
) -> Result<SessionConfig, EnxameError>
where
    F: FnMut(&str, &str),
{
    let parsed = parse_pairing_uri(uri)?;
    let base_url = parsed.urls[0].clone();
    let nonce = generate_nonce_hex()?;
    let expected_code = compute_verification_code(&parsed.pair, &nonce)?;

    let client = EnxameClient::new(SessionConfig {
        base_url: base_url.clone(),
        token: String::new(),
        mode: "loopback".to_string(),
    });

    let claim_body = json!({
        "secret": parsed.pair,
        "device": if device_name.trim().is_empty() { "Enxame Rust Client" } else { device_name.trim() },
        "platform": platform,
        "nonce": nonce,
    });
    let claim_res = client.raw_request(
        "POST",
        &format!("{base_url}/v1/pair/claim"),
        &HashMap::from([("Content-Type".to_string(), "application/json".to_string())]),
        Some(&claim_body.to_string()),
    )?;
    if claim_res.status >= 300 {
        return Err(EnxameError::HttpStatus {
            status: claim_res.status,
            body: claim_res.body,
        });
    }
    let claim_json: serde_json::Value = serde_json::from_str(&claim_res.body)?;
    let returned_code = claim_json
        .get("code")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if returned_code != expected_code {
        return Err(EnxameError::InvalidInput(format!(
            "HMAC-SHA256 verification code mismatch: expected {expected_code}, got {returned_code}"
        )));
    }
    let request_id = claim_json
        .get("requestId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EnxameError::InvalidInput("missing requestId in claim response".into()))?;

    on_code(returned_code, &parsed.name);

    let pair_headers = HashMap::from([("X-Pair-Secret".to_string(), parsed.pair.clone())]);
    for _ in 0..80 {
        thread::sleep(Duration::from_millis(1500));
        let poll_res = client.raw_request(
            "GET",
            &format!("{base_url}/v1/pair/claim/{request_id}"),
            &pair_headers,
            None,
        )?;
        if poll_res.status >= 300 {
            continue;
        }
        let poll_json: serde_json::Value = serde_json::from_str(&poll_res.body)?;
        let status = poll_json
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if status == "approved" {
            if let Some(token) = poll_json.get("token").and_then(|v| v.as_str()) {
                let _ = client.raw_request(
                    "POST",
                    &format!("{base_url}/v1/pair/claim/{request_id}/ack"),
                    &pair_headers,
                    None,
                );
                return Ok(SessionConfig {
                    base_url,
                    token: token.to_string(),
                    mode: "paired".to_string(),
                });
            }
        } else if status == "denied" || status == "expired" {
            return Err(EnxameError::InvalidInput(format!("pairing {status}")));
        }
    }

    Err(EnxameError::InvalidInput(
        "timed out waiting for pairing approval".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_selfstream_hmac_vector() {
        // Canonical vector from docs/pairing-protocol.md:
        // secret = 00112233445566778899aabbccddeeff, nonce = 0123456789abcdef -> 625877
        let code = compute_verification_code(
            "00112233445566778899aabbccddeeff",
            "0123456789abcdef",
        )
        .expect("compute code");
        assert_eq!(code, "625877");
        assert_eq!(format_code(&code), "625 877");
    }

    #[test]
    fn parse_valid_and_reject_secret_params() {
        let ok = parse_pairing_uri(
            "enxame://pair?v=2&name=HomeLab&pair=0123456789abcdef0123456789abcdef&url=https%3A%2F%2Fhomelab.example%3A8640",
        )
        .expect("valid uri");
        assert_eq!(ok.scheme, "enxame");
        assert_eq!(ok.name, "HomeLab");
        assert_eq!(ok.urls, vec!["https://homelab.example:8640"]);

        let bad = parse_pairing_uri(
            "enxame://pair?v=2&name=HomeLab&pair=0123456789abcdef0123456789abcdef&token=leak&url=https://a:8640",
        );
        assert!(bad.is_err());
    }
}
