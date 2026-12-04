//! Harper Plus: settings sync with the browser extension (`packages/chrome-plugin`).
//!
//! An extension cannot read files, so instead of watching a file like the Obsidian sync,
//! Harper Desktop answers `POST /harper-plus/sync` on `127.0.0.1:47321`. The extension sends
//! its settings in the same shape as the Obsidian plugin's `data.json` (dialect index,
//! `lintSettings`, `userDictionary`, `ignoredLints`, camelCase `ai`). The reconciliation is the
//! same as [`crate::obsidian_sync`]: compare both sides with the last snapshot they agreed on
//! and copy whichever side moved. The response carries the agreed settings, which the extension
//! stores. Harper Desktop wins when both sides changed.
//!
//! Only the extension may call this: requests need an `X-Harper-Plus` header (which makes a
//! web page's cross-origin request preflight, and preflights are refused), a loopback `Host`
//! (no DNS rebinding), and either no `Origin` or an extension origin.

use crate::config::Config;
use crate::obsidian_sync::SharedSettings;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tracing::{error, info};

pub const PORT: u16 = 47321;
const MAX_BODY: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize)]
pub struct BrowserSyncStatus {
    pub last_sync_ms: Option<u64>,
    /// "merged", "from_browser", "to_browser", or "in_sync".
    pub last_action: Option<String>,
    pub client: Option<String>,
    pub error: Option<String>,
}

fn status_cell() -> &'static StdMutex<BrowserSyncStatus> {
    static STATUS: OnceLock<StdMutex<BrowserSyncStatus>> = OnceLock::new();
    STATUS.get_or_init(Default::default)
}

pub fn status() -> BrowserSyncStatus {
    status_cell().lock().map(|s| s.clone()).unwrap_or_default()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn state_path() -> Option<PathBuf> {
    Config::folder_path().map(|p| p.join("browser-sync-state.json"))
}

/// Last agreed snapshot per extension (`client` is e.g. "firefox").
fn load_state() -> BTreeMap<String, SharedSettings> {
    state_path()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_state(state: &BTreeMap<String, SharedSettings>) {
    if let (Some(path), Ok(text)) = (state_path(), serde_json::to_string(state)) {
        let _ = fs::write(path, text);
    }
}

/// Forget every extension's shared history so the next sync merges instead of overwriting.
pub fn reset_state() {
    if let Some(path) = state_path() {
        let _ = fs::remove_file(path);
    }
}

#[derive(Deserialize)]
struct SyncRequest {
    client: String,
    settings: Value,
}

/// Reconciles the extension's settings with Harper Desktop and returns the agreed settings in
/// the extension's shape.
fn sync(config: &Arc<Mutex<Config>>, req: SyncRequest) -> Result<Value, (u16, String)> {
    if !req.settings.is_object() {
        return Err((400, "settings must be an object".into()));
    }
    let client: String = req
        .client
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(32)
        .collect();
    let browser = SharedSettings::from_obsidian(&req.settings);

    let mut config = config.blocking_lock();
    if !config.browser_sync {
        return Err((403, "Browser sync is turned off in Harper Desktop.".into()));
    }
    let desktop = SharedSettings::from_config(&config);

    let mut state = load_state();
    let last = state.get(&client);
    let (target, action) = match last {
        _ if browser == desktop => (desktop.clone(), "in_sync"),
        None => (SharedSettings::merge(&desktop, &browser), "merged"),
        Some(prev) if desktop == *prev => (browser.clone(), "from_browser"),
        Some(prev) if browser == *prev => (desktop.clone(), "to_browser"),
        // Both changed since the last sync: Harper Desktop wins, but no words or ignores are lost.
        Some(_) => (SharedSettings::merge(&desktop, &browser), "merged"),
    };

    if target != desktop {
        target.apply_to_config(&mut config);
        tauri::async_runtime::block_on(config.save_to_system())
            .map_err(|e| (500, format!("Could not save Harper settings: {e}")))?;
        info!("Browser sync ({action}): updated Harper Desktop from {client}");
    }
    drop(config);

    if state.get(&client) != Some(&target) {
        state.insert(client.clone(), target.clone());
        save_state(&state);
    }

    if let Ok(mut s) = status_cell().lock() {
        if action != "in_sync" || s.last_action.is_none() || s.client.as_deref() != Some(&client) {
            s.last_action = Some(action.to_owned());
        }
        s.last_sync_ms = Some(now_ms());
        s.client = Some(client);
        s.error = None;
    }

    let mut settings = req.settings;
    target.apply_to_obsidian(&mut settings);
    Ok(json!({ "action": action, "settings": settings }))
}

struct HttpRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &TcpStream) -> Option<HttpRequest> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();

    let mut headers = BTreeMap::new();
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 {
            return None;
        }
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let (name, value) = header.split_once(':')?;
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        if headers.len() > 100 {
            return None;
        }
    }

    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if len > MAX_BODY {
        return None;
    }
    let mut body = vec![0; len];
    reader.read_exact(&mut body).ok()?;
    Some(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn respond(mut stream: &TcpStream, status: u16, body: &Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let body = body.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

/// Rejects anything that did not come from the extension itself.
fn allowed(req: &HttpRequest) -> bool {
    let host_ok = req.headers.get("host").is_some_and(|h| {
        h == &format!("127.0.0.1:{PORT}") || h == &format!("localhost:{PORT}")
    });
    let origin_ok = req.headers.get("origin").is_none_or(|o| {
        o.starts_with("moz-extension://") || o.starts_with("chrome-extension://")
    });
    host_ok && origin_ok && req.headers.contains_key("x-harper-plus")
}

fn handle(config: &Arc<Mutex<Config>>, stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let Some(req) = read_request(&stream) else {
        respond(&stream, 400, &json!({ "error": "bad request" }));
        return;
    };
    if !allowed(&req) {
        respond(&stream, 403, &json!({ "error": "forbidden" }));
        return;
    }
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/harper-plus/ping") => {
            let enabled = config.blocking_lock().browser_sync;
            respond(&stream, 200, &json!({ "app": "harper-plus", "enabled": enabled }));
        }
        ("POST", "/harper-plus/sync") => {
            let result = serde_json::from_slice::<SyncRequest>(&req.body)
                .map_err(|e| (400, e.to_string()))
                .and_then(|r| sync(config, r));
            match result {
                Ok(body) => respond(&stream, 200, &body),
                Err((code, message)) => {
                    if code >= 500 {
                        error!("Browser sync failed: {message}");
                        if let Ok(mut s) = status_cell().lock() {
                            s.error = Some(message.clone());
                        }
                    }
                    respond(&stream, code, &json!({ "error": message }));
                }
            }
        }
        _ => respond(&stream, 404, &json!({ "error": "not found" })),
    }
}

/// Starts the localhost endpoint on its own thread. Requests are handled one at a time.
pub fn spawn(config: Arc<Mutex<Config>>) {
    std::thread::Builder::new()
        .name("browser-sync".into())
        .spawn(move || {
            let listener = match TcpListener::bind(("127.0.0.1", PORT)) {
                Ok(l) => l,
                Err(e) => {
                    error!("Browser sync could not listen on 127.0.0.1:{PORT}: {e}");
                    if let Ok(mut s) = status_cell().lock() {
                        s.error = Some(format!("Could not listen on port {PORT}: {e}"));
                    }
                    return;
                }
            };
            info!("Browser sync listening on 127.0.0.1:{PORT}");
            for stream in listener.incoming().flatten() {
                handle(&config, stream);
            }
        })
        .expect("spawn browser-sync thread");
}

#[cfg(test)]
mod tests {
    use super::*;
    use harper_core::{DictWordMetadata, spell::Dictionary};

    fn request(headers: &[(&str, &str)]) -> HttpRequest {
        HttpRequest {
            method: "POST".into(),
            path: "/harper-plus/sync".into(),
            headers: headers
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            body: Vec::new(),
        }
    }

    #[test]
    fn only_the_extension_gets_in() {
        let host = format!("127.0.0.1:{PORT}");
        assert!(allowed(&request(&[("host", &host), ("x-harper-plus", "1")])));
        assert!(allowed(&request(&[
            ("host", &host),
            ("x-harper-plus", "1"),
            ("origin", "moz-extension://abc"),
        ])));
        assert!(!allowed(&request(&[("host", &host)])), "header required");
        assert!(!allowed(&request(&[
            ("host", &host),
            ("x-harper-plus", "1"),
            ("origin", "https://evil.example"),
        ])));
        assert!(!allowed(&request(&[
            ("host", "evil.example:47321"),
            ("x-harper-plus", "1"),
        ])));
    }

    #[test]
    fn first_sync_merges_then_settles() {
        reset_state();
        let mut desktop = Config::new();
        desktop
            .mutable_dictionary
            .append_word_str("Deckard", DictWordMetadata::default());
        desktop.ai.model = "gemma3:4b".into();
        let config = Arc::new(Mutex::new(desktop));

        let browser = json!({
            "dialect": 0,
            "lintSettings": {},
            "userDictionary": ["Rachael"],
            "ignoredLints": "{\"context_hashes\":[]}",
            "ai": { "model": "gemma3:12b", "browserOnly": 3 },
        });
        let out = sync(
            &config,
            SyncRequest {
                client: "firefox".into(),
                settings: browser,
            },
        )
        .unwrap();
        assert_eq!(out["action"], "merged");
        let settings = out["settings"].clone();
        let words: Vec<&str> = settings["userDictionary"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(words, ["Deckard", "Rachael"]);
        assert_eq!(settings["ai"]["model"], "gemma3:4b", "desktop wins conflicts");
        assert_eq!(settings["ai"]["browserOnly"], 3, "extension-only keys survive");
        assert!(
            config
                .blocking_lock()
                .mutable_dictionary
                .contains_word_str("Rachael")
        );

        let again = sync(
            &config,
            SyncRequest {
                client: "firefox".into(),
                settings: settings.clone(),
            },
        )
        .unwrap();
        assert_eq!(again["action"], "in_sync");

        config.blocking_lock().ai.model = "qwen3:8b".into();
        let pulled = sync(
            &config,
            SyncRequest {
                client: "firefox".into(),
                settings,
            },
        )
        .unwrap();
        assert_eq!(pulled["action"], "to_browser");
        assert_eq!(pulled["settings"]["ai"]["model"], "qwen3:8b");
        reset_state();
    }
}
