mod tools;

use enxame_core::{
    format_code, load_effective_session, pairing::pair_with_uri, save_session_to_disk,
    EnxameClient,
};
use serde_json::{json, Value};
use std::env;
use std::io::{self, BufRead, Write};

const SERVER_NAME: &str = "enxame-mcp";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if let Some(first) = args.first().map(|s| s.as_str()) {
        match first {
            "--help" | "-h" => {
                print_help();
                return;
            }
            "--version" | "-V" => {
                println!("{SERVER_NAME} {SERVER_VERSION}");
                return;
            }
            "--print-mcp-config" => {
                print_mcp_config();
                return;
            }
            "--pair" => {
                let uri = args.get(1).cloned().unwrap_or_default();
                let device = args
                    .iter()
                    .position(|a| a == "--device")
                    .and_then(|i| args.get(i + 1))
                    .cloned()
                    .unwrap_or_else(|| "Enxame MCP".to_string());
                if uri.is_empty() {
                    eprintln!("usage: enxame-mcp --pair \"enxame://pair?v=2&...\" [--device \"Mac MCP\"]");
                    std::process::exit(2);
                }
                match pair_with_uri(&uri, &device, std::env::consts::OS, |code, server| {
                    eprintln!(
                        "Confirme o código {} no servidor \"{}\"…",
                        format_code(code),
                        server
                    );
                }) {
                    Ok(session) => {
                        if let Err(e) = save_session_to_disk(Some(&session)) {
                            eprintln!("erro ao salvar sessão: {e}");
                            std::process::exit(1);
                        }
                        eprintln!("Pareado com sucesso em {}", session.base_url);
                    }
                    Err(e) => {
                        eprintln!("falha no pareamento: {e}");
                        std::process::exit(1);
                    }
                }
                return;
            }
            _ => {}
        }
    }

    let session = load_effective_session();
    let client = EnxameClient::new(session);
    if let Err(e) = run_stdio_loop(&client) {
        eprintln!("[enxame-mcp] fatal stdio error: {e}");
        std::process::exit(1);
    }
}

fn print_help() {
    println!(
        "{SERVER_NAME} {SERVER_VERSION} — Rust MCP server for Enxame (SelfStream Hub)\n\
         \n\
         USAGE:\n\
           enxame-mcp                             Start MCP JSON-RPC 2.0 server on stdio\n\
           enxame-mcp --pair <uri> [--device N]   Pair via Pairing v2 and save session\n\
           enxame-mcp --print-mcp-config          Print ready-to-paste MCP client JSON snippet\n\
         \n\
         ENVIRONMENT:\n\
           ENXAME_URL            Controller URL (e.g. https://homelab.example:8640)\n\
           ENXAME_TOKEN          Paired Bearer token (optional if ~/.config/enxame/session.json exists)\n\
           ENXAME_SESSION_FILE   Override session JSON path"
    );
}

fn print_mcp_config() {
    let exe = env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "enxame-mcp".to_string());
    let snippet = json!({
        "mcpServers": {
            "enxame": {
                "command": exe,
                "args": [],
                "env": {
                    "ENXAME_URL": "https://<your-host>:8640"
                }
            }
        }
    });
    println!("{}", serde_json::to_string_pretty(&snippet).unwrap());
}

fn run_stdio_loop(client: &EnxameClient) -> io::Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();

    for line_res in stdin.lock().lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                });
                writeln!(stdout, "{err_resp}")?;
                stdout.flush()?;
                continue;
            }
        };

        if let Some(resp) = handle_jsonrpc_message(client, &req) {
            writeln!(stdout, "{resp}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

pub fn handle_jsonrpc_message(client: &EnxameClient, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no id) require no response.
    if id.is_none() && method.starts_with("notifications/") {
        return None;
    }

    let id_val = id.unwrap_or(Value::Null);

    match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let protocol = match client_ver {
                "2024-11-05" | "2025-03-26" | "2025-06-18" => client_ver,
                _ => "2025-03-26",
            };
            Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": protocol,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    },
                    "instructions": "Enxame distributed torrent & HTTP download manager for SelfStream Hub. Use enxame_add_download with just a magnet, HTTP URL, video link, or local .torrent path — sourceType, name, category, suite inbox routing rules, and target mesh node are filled automatically."
                }
            }))
        }
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {}
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "tools": tools::tool_definitions()
            }
        })),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match tools::dispatch_tool(client, name, &args) {
                Ok(val) => {
                    let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [{ "type": "text", "text": pretty }],
                            "isError": false
                        }
                    }))
                }
                Err(err) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [{ "type": "text", "text": format!("Error: {err}") }],
                        "isError": true
                    }
                })),
            }
        }
        "resources/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "resources": tools::resource_definitions()
            }
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            match tools::read_resource(client, uri) {
                Ok(val) => {
                    let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "contents": [{
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": pretty
                            }]
                        }
                    }))
                }
                Err(err) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": { "code": -32002, "message": err.to_string() }
                })),
            }
        }
        _ => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": { "code": -32601, "message": format!("Method not found: {method}") }
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use enxame_core::SessionConfig;

    #[test]
    fn mcp_initialize_and_lists_all_tools_and_resources() {
        let client = EnxameClient::new(SessionConfig {
            base_url: "http://127.0.0.1:4640".into(),
            token: String::new(),
            mode: "loopback".into(),
        });

        let init = handle_jsonrpc_message(
            &client,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}),
        )
        .expect("init response");
        assert_eq!(init["result"]["serverInfo"]["name"], "enxame-mcp");

        let tools_resp = handle_jsonrpc_message(
            &client,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        )
        .expect("tools/list");
        let tools = tools_resp["result"]["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 26);

        let res_resp = handle_jsonrpc_message(
            &client,
            &json!({"jsonrpc":"2.0","id":3,"method":"resources/list"}),
        )
        .expect("resources/list");
        let resources = res_resp["result"]["resources"].as_array().expect("resources array");
        assert_eq!(resources.len(), 5);
    }
}
