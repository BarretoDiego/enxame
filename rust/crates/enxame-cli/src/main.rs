use enxame_core::{
    format_code, load_effective_session, pairing::pair_with_uri, save_session_to_disk,
    EnxameClient, SessionConfig,
};
use serde_json::{json, Value};
use std::env;
use std::process;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        print_help();
        return;
    }

    let cmd = args[0].as_str();
    let rest = &args[1..];

    let res: Result<Value, String> = match cmd {
        "pair" => run_pair(rest),
        "connect" => run_connect(rest),
        _ => {
            let client = EnxameClient::new(load_effective_session());
            run_client_cmd(&client, cmd, rest)
        }
    };

    match res {
        Ok(val) => println!("{}", serde_json::to_string_pretty(&val).unwrap()),
        Err(msg) => {
            eprintln!("error: {msg}");
            process::exit(1);
        }
    }
}

fn run_pair(args: &[String]) -> Result<Value, String> {
    let uri = args
        .first()
        .ok_or_else(|| "usage: enxame pair \"enxame://pair?v=2&...\" [--device NAME]".to_string())?;
    let device = flag_val(args, "--device").unwrap_or_else(|| format!("Enxame CLI ({})", env::consts::OS));
    let session = pair_with_uri(uri, &device, env::consts::OS, |code, name| {
        eprintln!("Confirme o código {} no servidor \"{}\"…", format_code(code), name);
    })
    .map_err(|e| e.to_string())?;
    save_session_to_disk(Some(&session)).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "baseUrl": session.base_url, "mode": session.mode }))
}

fn run_connect(args: &[String]) -> Result<Value, String> {
    let url = args
        .first()
        .ok_or_else(|| "usage: enxame connect <url> [--token TOKEN]".to_string())?;
    let token = flag_val(args, "--token").unwrap_or_default();
    let session = SessionConfig {
        base_url: url.trim_end_matches('/').to_string(),
        mode: if token.is_empty() { "loopback".into() } else { "paired".into() },
        token,
    };
    save_session_to_disk(Some(&session)).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "baseUrl": session.base_url, "mode": session.mode }))
}

fn run_client_cmd(client: &EnxameClient, cmd: &str, args: &[String]) -> Result<Value, String> {
    match cmd {
        "status" => client.full_status().map_err(|e| e.to_string()),
        "ls" | "list" => client
            .list_jobs(flag_val(args, "--state").as_deref())
            .map_err(|e| e.to_string()),
        "get" => {
            let id = args.first().ok_or("usage: enxame get <job_id>")?;
            client.get_job(id).map_err(|e| e.to_string())
        }
        "inspect" => {
            let payload = parse_add_args(args)?;
            client.inspect_job(&payload).map_err(|e| e.to_string())
        }
        "add" => {
            let payload = parse_add_args(args)?;
            client.create_job(&payload).map_err(|e| e.to_string())
        }
        "pause" => {
            let id = args.first().ok_or("usage: enxame pause <job_id>")?;
            client.pause_job(id).map_err(|e| e.to_string())
        }
        "resume" => {
            let id = args.first().ok_or("usage: enxame resume <job_id>")?;
            client.resume_job(id).map_err(|e| e.to_string())
        }
        "cancel" => {
            let id = args.first().ok_or("usage: enxame cancel <job_id>")?;
            client.cancel_job(id).map_err(|e| e.to_string())
        }
        "rm" | "delete" => {
            let id = args.first().ok_or("usage: enxame rm <job_id>")?;
            client.delete_job(id).map_err(|e| e.to_string())
        }
        "nodes" => client.list_nodes().map_err(|e| e.to_string()),
        "rules" => client.list_rules().map_err(|e| e.to_string()),
        "settings" => client.get_settings().map_err(|e| e.to_string()),
        "cleanup" => client.trigger_cleanup().map_err(|e| e.to_string()),
        other => Err(format!("unknown subcommand: {other} (run `enxame --help`)")),
    }
}

fn parse_add_args(args: &[String]) -> Result<Value, String> {
    let uri = args
        .first()
        .filter(|a| !a.starts_with("--"))
        .ok_or_else(|| "usage: enxame add <magnet|url|file.torrent> [--category CAT] [--name NAME] [--node ID] [--dest TYPE] [--app SLUG] [--subpath PATH] [--fanout]".to_string())?;
    let mut map = serde_json::Map::new();
    map.insert("sourceUri".into(), Value::String(uri.clone()));
    if let Some(c) = flag_val(args, "--category") {
        map.insert("category".into(), Value::String(c));
    }
    if let Some(n) = flag_val(args, "--name") {
        map.insert("name".into(), Value::String(n));
    }
    if let Some(node) = flag_val(args, "--node") {
        map.insert("placementMode".into(), Value::String("manual".into()));
        map.insert("targetNodeId".into(), Value::String(node));
    } else if args.iter().any(|a| a == "--fanout") {
        map.insert("placementMode".into(), Value::String("fanout".into()));
    }
    if let Some(dest) = flag_val(args, "--dest") {
        map.insert("destType".into(), Value::String(dest));
    }
    if let Some(app) = flag_val(args, "--app") {
        map.insert("destType".into(), Value::String("suite_inbox".into()));
        map.insert("suiteApp".into(), Value::String(app));
    }
    if let Some(sub) = flag_val(args, "--subpath") {
        map.insert("destSubpath".into(), Value::String(sub));
    }
    Ok(Value::Object(map))
}

fn flag_val(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn print_help() {
    println!(
        "enxame {} — Fast Rust CLI for Enxame (macOS & Linux)\n\
         \n\
         COMMANDS:\n\
           enxame status                      Show controller health, nodes, and counts\n\
           enxame pair <uri> [--device NAME]  Pair with Pairing v2 QR URI\n\
           enxame connect <url> [--token T]   Save controller URL/token\n\
           enxame inspect <uri|file.torrent>  Preview auto-filled fields & matched rule\n\
           enxame add <uri|file.torrent>      Start download (auto-fills type/name/cat/rule)\n\
           enxame ls [--state STATE]          List downloads\n\
           enxame get <job_id>                Inspect job details, SHA-256, and events\n\
           enxame pause|resume|cancel|rm <id> Control a job\n\
           enxame nodes | rules | settings    Inspect mesh nodes, rules, or bandwidth settings\n\
           enxame cleanup                     Trigger temp directory cleanup on all nodes",
        env!("CARGO_PKG_VERSION")
    );
}
