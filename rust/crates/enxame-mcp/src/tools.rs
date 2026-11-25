use enxame_core::{EnxameClient, EnxameError};
use serde_json::{json, Value};

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "enxame_status",
            "description": "Return overall Enxame controller health, service manifest, mesh discovery URLs, registered nodes, job count, and rule count.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_inspect_download",
            "description": "Preview what Enxame will auto-fill (sourceType, name, category, matched destination rule, suite inbox app, and target mesh node) for a magnet, URL, or local .torrent file without starting a download.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source_uri": { "type": "string", "description": "Magnet URI, HTTP/HTTPS URL, or video URL (YouTube/Vimeo/etc.)." },
                    "torrent_path": { "type": "string", "description": "Optional absolute path to a local .torrent file." },
                    "torrent_b64": { "type": "string", "description": "Optional base64-encoded .torrent file contents." },
                    "category": { "type": "string", "description": "Optional category override (filmes, series, musica, livros, arquivos)." },
                    "name": { "type": "string", "description": "Optional display name override." }
                }
            }
        },
        {
            "name": "enxame_add_download",
            "description": "Enqueue a download on the Enxame mesh. Only source_uri (or torrent_path/torrent_b64) is needed — sourceType, name, category, suite inbox destination rule, and best mesh node are filled automatically unless overridden.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source_uri": { "type": "string", "description": "Magnet URI, HTTP/HTTPS URL, or video URL." },
                    "torrent_path": { "type": "string", "description": "Absolute path to a local .torrent file (read & base64-encoded automatically)." },
                    "torrent_b64": { "type": "string", "description": "Base64-encoded .torrent file." },
                    "source_type": { "type": "string", "enum": ["magnet", "torrent", "http", "ytdlp"], "description": "Optional override; auto-detected by default." },
                    "name": { "type": "string", "description": "Optional override; extracted automatically from magnet/URL/.torrent." },
                    "category": { "type": "string", "description": "Optional override (filmes, series, musica, livros, arquivos); inferred automatically." },
                    "placement_mode": { "type": "string", "enum": ["freest", "manual", "fanout"], "description": "Mesh node placement strategy (default: freest or rule)." },
                    "target_node_id": { "type": "string", "description": "Node ID when placement_mode is manual." },
                    "dest_type": { "type": "string", "enum": ["local", "suite_inbox", "node", "mount", "rclone"], "description": "Destination override (leave empty to apply automatic rules)." },
                    "suite_app": { "type": "string", "enum": ["matine", "vitrola", "lume-books", "bau-drive"], "description": "Target SelfStream suite app when dest_type is suite_inbox." },
                    "dest_target": { "type": "string", "description": "Target node ID, mount path, or rclone remote." },
                    "dest_subpath": { "type": "string", "description": "Optional relative subfolder inside the destination." },
                    "max_seed_ratio": { "type": "number", "description": "Optional seed ratio cap for torrent jobs." }
                }
            }
        },
        {
            "name": "enxame_list_downloads",
            "description": "List Enxame download jobs, optionally filtered by state.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state": {
                        "type": "string",
                        "enum": ["all", "queued", "dispatching", "downloading", "seeding", "transferring", "paused", "completed", "failed", "cancelled"],
                        "description": "Optional job state filter."
                    }
                }
            }
        },
        {
            "name": "enxame_get_download",
            "description": "Get full details of a download job including SHA-256 checksum, final delivered path, event history, and fan-out child jobs.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {
                    "job_id": { "type": "string" }
                }
            }
        },
        {
            "name": "enxame_pause_download",
            "description": "Pause an active download job while preserving partial files for resume.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": { "job_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_resume_download",
            "description": "Resume a paused or failed download job on its node (or another online node).",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": { "job_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_cancel_download",
            "description": "Cancel a download job and instruct the node to purge temporary files.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": { "job_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_delete_download",
            "description": "Remove a download job record from the controller history.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": { "job_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_list_nodes",
            "description": "List all enxame-node mesh workers with status, engine, free/total disk space, active jobs, tags, and capabilities.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_register_node",
            "description": "Register a new enxame-node worker with the controller.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "base_url", "agent_token"],
                "properties": {
                    "name": { "type": "string" },
                    "base_url": { "type": "string", "description": "Node agent URL (e.g. http://127.0.0.1:4641 or https://rpi.<mesh>:8641)." },
                    "agent_token": { "type": "string" },
                    "max_concurrent": { "type": "integer" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "suite_data_root": { "type": "string" }
                }
            }
        },
        {
            "name": "enxame_refresh_node",
            "description": "Probe a mesh node immediately to refresh its live disk capacity, engine, and online status.",
            "inputSchema": {
                "type": "object",
                "required": ["node_id"],
                "properties": { "node_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_delete_node",
            "description": "Unregister a mesh node from the controller.",
            "inputSchema": {
                "type": "object",
                "required": ["node_id"],
                "properties": { "node_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_list_rules",
            "description": "List automatic destination & suite inbox routing rules ordered by priority.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_create_rule",
            "description": "Create an automatic routing rule matching by category, extension, source type, or regex.",
            "inputSchema": {
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": { "type": "string" },
                    "priority": { "type": "integer", "description": "Lower number runs first (default 50)." },
                    "enabled": { "type": "boolean" },
                    "match_category": { "type": "string" },
                    "match_ext": { "type": "string", "description": "Comma-separated extensions, e.g. flac,mp3,m4a" },
                    "match_source_type": { "type": "string", "enum": ["magnet", "torrent", "http", "ytdlp"] },
                    "match_regex": { "type": "string" },
                    "placement_mode": { "type": "string", "enum": ["freest", "manual", "fanout"] },
                    "target_node_id": { "type": "string" },
                    "dest_type": { "type": "string", "enum": ["suite_inbox", "local", "node", "mount", "rclone"] },
                    "suite_app": { "type": "string", "enum": ["matine", "vitrola", "lume-books", "bau-drive"] },
                    "dest_target": { "type": "string" },
                    "dest_subpath": { "type": "string" },
                    "max_seed_ratio": { "type": "number" }
                }
            }
        },
        {
            "name": "enxame_update_rule",
            "description": "Update an existing routing rule by ID.",
            "inputSchema": {
                "type": "object",
                "required": ["rule_id", "name"],
                "properties": {
                    "rule_id": { "type": "string" },
                    "name": { "type": "string" },
                    "priority": { "type": "integer" },
                    "enabled": { "type": "boolean" },
                    "match_category": { "type": "string" },
                    "match_ext": { "type": "string" },
                    "match_source_type": { "type": "string" },
                    "match_regex": { "type": "string" },
                    "dest_type": { "type": "string" },
                    "suite_app": { "type": "string" },
                    "dest_target": { "type": "string" },
                    "dest_subpath": { "type": "string" },
                    "max_seed_ratio": { "type": "number" }
                }
            }
        },
        {
            "name": "enxame_delete_rule",
            "description": "Delete a routing rule by ID.",
            "inputSchema": {
                "type": "object",
                "required": ["rule_id"],
                "properties": { "rule_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_get_settings",
            "description": "Get global bandwidth caps, schedule window, default seed ratio, temp cleanup age, and disk safety margin.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_update_settings",
            "description": "Update global bandwidth limits, scheduled caps, seed ratio, or cleanup settings (partial update merged with current settings).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "global_max_down_bps": { "type": "integer" },
                    "global_max_up_bps": { "type": "integer" },
                    "schedule_enabled": { "type": "boolean" },
                    "schedule_start": { "type": "string" },
                    "schedule_end": { "type": "string" },
                    "schedule_down_bps": { "type": "integer" },
                    "schedule_up_bps": { "type": "integer" },
                    "default_seed_ratio": { "type": "number" },
                    "temp_cleanup_hours": { "type": "integer" },
                    "default_dest_type": { "type": "string" },
                    "disk_safety_margin_bytes": { "type": "integer" }
                }
            }
        },
        {
            "name": "enxame_cleanup_temp",
            "description": "Trigger temporary download directory cleanup across all online mesh nodes.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_pair_create_secret",
            "description": "Generate an ephemeral one-time Pairing v2 secret & enxame://pair QR URI for connecting a new phone/desktop/MCP client.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_pair_list_pending",
            "description": "List pending Pairing v2 device claims awaiting owner approval (includes 6-digit HMAC-SHA256 verification code).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_pair_approve",
            "description": "Approve a pending Pairing v2 device claim after confirming its 6-digit code.",
            "inputSchema": {
                "type": "object",
                "required": ["request_id"],
                "properties": {
                    "request_id": { "type": "string" },
                    "role": { "type": "string", "enum": ["owner", "member"], "description": "Default: owner" }
                }
            }
        },
        {
            "name": "enxame_pair_deny",
            "description": "Deny a pending Pairing v2 device claim.",
            "inputSchema": {
                "type": "object",
                "required": ["request_id"],
                "properties": { "request_id": { "type": "string" } }
            }
        },
        {
            "name": "enxame_list_devices",
            "description": "List all paired client devices registered on the Enxame controller.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "enxame_revoke_device",
            "description": "Revoke an individual paired device token immediately.",
            "inputSchema": {
                "type": "object",
                "required": ["device_id"],
                "properties": { "device_id": { "type": "string" } }
            }
        }
    ])
}

pub fn resource_definitions() -> Value {
    json!([
        {
            "uri": "enxame://status",
            "name": "Enxame Mesh Status",
            "description": "Controller health, manifest, mesh endpoints, and node/job counts.",
            "mimeType": "application/json"
        },
        {
            "uri": "enxame://jobs",
            "name": "Enxame Download Queue",
            "description": "Current download jobs and history.",
            "mimeType": "application/json"
        },
        {
            "uri": "enxame://nodes",
            "name": "Enxame Mesh Nodes",
            "description": "Registered enxame-node workers and free disk capacity.",
            "mimeType": "application/json"
        },
        {
            "uri": "enxame://rules",
            "name": "Enxame Routing Rules",
            "description": "Automatic destination & suite inbox rules.",
            "mimeType": "application/json"
        },
        {
            "uri": "enxame://settings",
            "name": "Enxame Settings",
            "description": "Bandwidth caps, schedule, seed ratio, and cleanup configuration.",
            "mimeType": "application/json"
        }
    ])
}

pub fn read_resource(client: &EnxameClient, uri: &str) -> Result<Value, EnxameError> {
    match uri {
        "enxame://status" => client.full_status(),
        "enxame://jobs" => client.list_jobs(None),
        "enxame://nodes" => client.list_nodes(),
        "enxame://rules" => client.list_rules(),
        "enxame://settings" => client.get_settings(),
        other => Err(EnxameError::InvalidInput(format!("unknown resource: {other}"))),
    }
}

pub fn dispatch_tool(client: &EnxameClient, name: &str, args: &Value) -> Result<Value, EnxameError> {
    match name {
        "enxame_status" => client.full_status(),
        "enxame_inspect_download" => client.inspect_job(&build_job_payload(args)),
        "enxame_add_download" => client.create_job(&build_job_payload(args)),
        "enxame_list_downloads" => client.list_jobs(opt_str(args, "state")),
        "enxame_get_download" => client.get_job(req_str(args, "job_id")?),
        "enxame_pause_download" => client.pause_job(req_str(args, "job_id")?),
        "enxame_resume_download" => client.resume_job(req_str(args, "job_id")?),
        "enxame_cancel_download" => client.cancel_job(req_str(args, "job_id")?),
        "enxame_delete_download" => client.delete_job(req_str(args, "job_id")?),
        "enxame_list_nodes" => client.list_nodes(),
        "enxame_register_node" => {
            let mut body = json!({
                "name": req_str(args, "name")?,
                "baseUrl": req_str(args, "base_url")?,
                "agentToken": req_str(args, "agent_token")?,
            });
            copy_opt(args, "max_concurrent", &mut body, "maxConcurrent");
            copy_opt(args, "tags", &mut body, "tags");
            copy_opt(args, "suite_data_root", &mut body, "suiteDataRoot");
            client.register_node(&body)
        }
        "enxame_refresh_node" => client.refresh_node(req_str(args, "node_id")?),
        "enxame_delete_node" => client.delete_node(req_str(args, "node_id")?),
        "enxame_list_rules" => client.list_rules(),
        "enxame_create_rule" => client.create_rule(&build_rule_payload(args)?),
        "enxame_update_rule" => {
            let id = req_str(args, "rule_id")?;
            client.update_rule(id, &build_rule_payload(args)?)
        }
        "enxame_delete_rule" => client.delete_rule(req_str(args, "rule_id")?),
        "enxame_get_settings" => client.get_settings(),
        "enxame_update_settings" => {
            let mut merged = client.get_settings()?;
            copy_opt(args, "global_max_down_bps", &mut merged, "globalMaxDownBps");
            copy_opt(args, "global_max_up_bps", &mut merged, "globalMaxUpBps");
            copy_opt(args, "schedule_enabled", &mut merged, "scheduleEnabled");
            copy_opt(args, "schedule_start", &mut merged, "scheduleStart");
            copy_opt(args, "schedule_end", &mut merged, "scheduleEnd");
            copy_opt(args, "schedule_down_bps", &mut merged, "scheduleDownBps");
            copy_opt(args, "schedule_up_bps", &mut merged, "scheduleUpBps");
            copy_opt(args, "default_seed_ratio", &mut merged, "defaultSeedRatio");
            copy_opt(args, "temp_cleanup_hours", &mut merged, "tempCleanupHours");
            copy_opt(args, "default_dest_type", &mut merged, "defaultDestType");
            copy_opt(args, "disk_safety_margin_bytes", &mut merged, "diskSafetyMarginBytes");
            client.update_settings(&merged)
        }
        "enxame_cleanup_temp" => client.trigger_cleanup(),
        "enxame_pair_create_secret" => client.create_pair_secret(),
        "enxame_pair_list_pending" => client.list_pending_claims(),
        "enxame_pair_approve" => {
            client.approve_claim(req_str(args, "request_id")?, opt_str(args, "role").unwrap_or("owner"))
        }
        "enxame_pair_deny" => client.deny_claim(req_str(args, "request_id")?),
        "enxame_list_devices" => client.list_devices(),
        "enxame_revoke_device" => client.revoke_device(req_str(args, "device_id")?),
        other => Err(EnxameError::InvalidInput(format!("unknown tool: {other}"))),
    }
}

fn build_job_payload(args: &Value) -> Value {
    let mut body = json!({});
    copy_opt(args, "source_uri", &mut body, "sourceUri");
    copy_opt(args, "torrent_path", &mut body, "torrentPath");
    copy_opt(args, "torrent_b64", &mut body, "torrentB64");
    copy_opt(args, "source_type", &mut body, "sourceType");
    copy_opt(args, "name", &mut body, "name");
    copy_opt(args, "category", &mut body, "category");
    copy_opt(args, "placement_mode", &mut body, "placementMode");
    copy_opt(args, "target_node_id", &mut body, "targetNodeId");
    copy_opt(args, "dest_type", &mut body, "destType");
    copy_opt(args, "suite_app", &mut body, "suiteApp");
    copy_opt(args, "dest_target", &mut body, "destTarget");
    copy_opt(args, "dest_subpath", &mut body, "destSubpath");
    copy_opt(args, "max_seed_ratio", &mut body, "maxSeedRatio");
    body
}

fn build_rule_payload(args: &Value) -> Result<Value, EnxameError> {
    let mut body = json!({
        "name": req_str(args, "name")?,
        "enabled": args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "priority": args.get("priority").and_then(|v| v.as_i64()).unwrap_or(50),
    });
    copy_opt(args, "match_category", &mut body, "matchCategory");
    copy_opt(args, "match_ext", &mut body, "matchExt");
    copy_opt(args, "match_source_type", &mut body, "matchSourceType");
    copy_opt(args, "match_regex", &mut body, "matchRegex");
    copy_opt(args, "placement_mode", &mut body, "placementMode");
    copy_opt(args, "target_node_id", &mut body, "targetNodeId");
    copy_opt(args, "dest_type", &mut body, "destType");
    copy_opt(args, "suite_app", &mut body, "suiteApp");
    copy_opt(args, "dest_target", &mut body, "destTarget");
    copy_opt(args, "dest_subpath", &mut body, "destSubpath");
    copy_opt(args, "max_seed_ratio", &mut body, "maxSeedRatio");
    Ok(body)
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
}

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, EnxameError> {
    opt_str(args, key).ok_or_else(|| EnxameError::InvalidInput(format!("missing required argument: {key}")))
}

fn copy_opt(src: &Value, src_key: &str, dst: &mut Value, dst_key: &str) {
    if let Some(val) = src.get(src_key) {
        if !val.is_null() {
            if let Some(map) = dst.as_object_mut() {
                map.insert(dst_key.to_string(), val.clone());
            }
        }
    }
}
