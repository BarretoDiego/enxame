use enxame_core::{
    load_session_from_disk, save_session_to_disk, EnxameClient, RawHttpResponse, SessionConfig,
};
use std::collections::HashMap;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager,
};

#[tauri::command]
fn enxame_load_session() -> Result<Option<SessionConfig>, String> {
    load_session_from_disk().map_err(|e| e.to_string())
}

#[tauri::command]
fn enxame_save_session(session: Option<SessionConfig>) -> Result<(), String> {
    save_session_to_disk(session.as_ref()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn enxame_http_request(
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
) -> Result<RawHttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = EnxameClient::new(SessionConfig {
            base_url: String::new(),
            token: String::new(),
            mode: "paired".to_string(),
        });
        client
            .raw_request(&method, &url, &headers, body.as_deref())
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn dispatch_initial_deep_link(app: &tauri::App) {
    let maybe_uri = std::env::args().skip(1).find(|arg| {
        let lower = arg.to_lowercase();
        lower.starts_with("magnet:")
            || lower.starts_with("enxame://")
            || lower.starts_with("http://")
            || lower.starts_with("https://")
    });
    if let (Some(uri), Some(window)) = (maybe_uri, app.get_webview_window("main")) {
        if let Ok(encoded) = serde_json::to_string(&uri) {
            let js = format!(
                "setTimeout(() => window.dispatchEvent(new CustomEvent('enxame:deep-link', {{ detail: {encoded} }})), 600);"
            );
            let _ = window.eval(&js);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Abrir Enxame", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Enxame — SelfStream Hub")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            let _ = tray.build(app)?;

            dispatch_initial_deep_link(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            enxame_load_session,
            enxame_save_session,
            enxame_http_request,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Enxame Desktop");
}
