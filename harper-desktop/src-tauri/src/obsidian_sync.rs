//! Harper Plus: two-way settings sync between Harper Desktop and the `harper-plus` Obsidian
//! plugin.
//!
//! Both apps keep their own store (`config.json` + `dictionary.txt` here, the plugin's
//! `data.json` in the vault). A background loop reduces each side to a [`SharedSettings`]
//! snapshot and compares it with the last snapshot both sides agreed on. Whichever side
//! moved is copied onto the other. The Obsidian plugin reloads `data.json` on its own when
//! it changes on disk (`onExternalSettingsChange`), and the highlighter polls the main
//! process for config, so neither app needs restarting.
//!
//! Synced: dialect, rule overrides, user dictionary, ignored lints, and AI settings.
//! Not synced: anything that only exists in one app (integrations, debounce, web worker...).

use crate::config::Config;
use harper_core::spell::MutableDictionary;
use harper_core::{
    Dialect, DictWordMetadata, IgnoredLints, linting::FlatConfig, spell::Dictionary,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tracing::{error, info};

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const PLUGIN_ID: &str = "harper-plus";

/// Order of `Dialect` in harper.js (`harper-wasm`), which is what `data.json` stores.
const JS_DIALECTS: [Dialect; 5] = [
    Dialect::American,
    Dialect::British,
    Dialect::Australian,
    Dialect::Canadian,
    Dialect::Indian,
];

/// User-facing sync settings, stored in `config.json` under `obsidian_sync`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ObsidianSyncConfig {
    pub enabled: bool,
    /// Path to the plugin's `data.json`.
    pub data_path: Option<String>,
}

/// The settings both apps understand, in a normalized form so equal settings compare equal.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedSettings {
    dialect: Dialect,
    /// Only rules switched away from their curated default.
    rule_overrides: BTreeMap<String, bool>,
    words: BTreeSet<String>,
    ignored_hashes: BTreeSet<u64>,
    /// `AiConfig` serialized with snake_case keys.
    ai: Value,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct SyncStatus {
    pub last_sync_ms: Option<u64>,
    /// "merged", "from_obsidian", "to_obsidian", or "in_sync".
    pub last_action: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultInfo {
    pub name: String,
    pub vault_path: String,
    pub data_path: String,
    /// Whether the Harper Plus plugin has saved settings in this vault yet.
    pub has_plugin_data: bool,
}

fn status_cell() -> &'static StdMutex<SyncStatus> {
    static STATUS: OnceLock<StdMutex<SyncStatus>> = OnceLock::new();
    STATUS.get_or_init(Default::default)
}

pub fn status() -> SyncStatus {
    status_cell().lock().map(|s| s.clone()).unwrap_or_default()
}

fn set_status(action: Option<&str>, error: Option<String>) {
    if let Ok(mut status) = status_cell().lock() {
        if let Some(action) = action {
            status.last_action = Some(action.to_owned());
            status.last_sync_ms = Some(now_ms());
        }
        status.error = error;
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Vaults Obsidian knows about, from its global `obsidian.json`.
pub fn detect_vaults() -> Vec<VaultInfo> {
    let Some(registry) = dirs::config_dir().map(|p| p.join("obsidian").join("obsidian.json"))
    else {
        return Vec::new();
    };
    let Ok(text) = fs::read_to_string(registry) else {
        return Vec::new();
    };
    let Ok(json) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let mut vaults: Vec<VaultInfo> = json
        .get("vaults")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|v| v.values())
        .filter_map(|vault| vault.get("path")?.as_str().map(PathBuf::from))
        .map(|vault_path| {
            let data_path = vault_path
                .join(".obsidian")
                .join("plugins")
                .join(PLUGIN_ID)
                .join("data.json");
            VaultInfo {
                name: vault_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                has_plugin_data: data_path.exists(),
                vault_path: vault_path.to_string_lossy().into_owned(),
                data_path: data_path.to_string_lossy().into_owned(),
            }
        })
        .collect();
    vaults.sort_by(|a, b| {
        b.has_plugin_data
            .cmp(&a.has_plugin_data)
            .then_with(|| a.name.cmp(&b.name))
    });
    vaults
}

fn curated_rules() -> BTreeMap<String, Option<bool>> {
    serde_json::from_value(serde_json::to_value(FlatConfig::new_curated()).unwrap_or_default())
        .unwrap_or_default()
}

fn overrides_from(
    rules: impl IntoIterator<Item = (String, Option<bool>)>,
) -> BTreeMap<String, bool> {
    let curated = curated_rules();
    rules
        .into_iter()
        .filter_map(|(key, value)| {
            let value = value?;
            let default = curated.get(&key).copied().flatten();
            (default != Some(value)).then_some((key, value))
        })
        .collect()
}

fn ignored_hashes(ignored: &IgnoredLints) -> BTreeSet<u64> {
    serde_json::to_value(ignored)
        .ok()
        .and_then(|v| v.get("context_hashes").cloned())
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn ignored_from_hashes(hashes: &BTreeSet<u64>) -> IgnoredLints {
    let mut ignored = IgnoredLints::new();
    for hash in hashes {
        ignored.ignore_hash(*hash);
    }
    ignored
}

fn snake_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper = false;
    for c in key.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

/// Round-trips an AI settings object through `AiConfig` so defaults and number types match.
fn normalize_ai(ai: Value) -> Value {
    serde_json::from_value::<crate::ai::AiConfig>(ai)
        .ok()
        .and_then(|c| serde_json::to_value(c).ok())
        .unwrap_or(Value::Null)
}

impl SharedSettings {
    pub fn from_config(config: &Config) -> Self {
        let rules: BTreeMap<String, Option<bool>> =
            serde_json::from_value(serde_json::to_value(&config.lint_config).unwrap_or_default())
                .unwrap_or_default();
        Self {
            dialect: config.dialect,
            rule_overrides: overrides_from(rules),
            words: config
                .mutable_dictionary
                .words_iter()
                .map(|w| w.iter().collect())
                .collect(),
            ignored_hashes: ignored_hashes(&config.ignored_lints),
            ai: normalize_ai(serde_json::to_value(&config.ai).unwrap_or_default()),
        }
    }

    /// Reads the plugin's `data.json`. Missing fields fall back to the defaults the plugin uses.
    pub fn from_obsidian(data: &Value) -> Self {
        let dialect = data
            .get("dialect")
            .and_then(Value::as_u64)
            .and_then(|i| JS_DIALECTS.get(i as usize).copied())
            .unwrap_or(Dialect::American);

        let rules = data
            .get("lintSettings")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.as_bool()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let words = data
            .get("userDictionary")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|w| w.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();

        // The plugin stores `IgnoredLints` as a JSON string produced by harper-wasm.
        let ignored_hashes = data
            .get("ignoredLints")
            .and_then(Value::as_str)
            .and_then(|s| serde_json::from_str::<IgnoredLints>(s).ok())
            .map(|i| ignored_hashes(&i))
            .unwrap_or_default();

        let mut ai = serde_json::to_value(crate::ai::AiConfig::default()).unwrap_or_default();
        if let (Some(target), Some(source)) = (
            ai.as_object_mut(),
            data.get("ai").and_then(Value::as_object),
        ) {
            for (key, value) in target.iter_mut() {
                if let Some(v) = source.get(&snake_to_camel(key)) {
                    *value = v.clone();
                }
            }
        }

        Self {
            dialect,
            rule_overrides: overrides_from(rules),
            words,
            ignored_hashes,
            ai: normalize_ai(ai),
        }
    }

    pub fn apply_to_config(&self, config: &mut Config) {
        config.dialect = self.dialect;

        let mut lint_config = FlatConfig::new_curated();
        for (key, value) in &self.rule_overrides {
            lint_config.set_rule_enabled(key, *value);
        }
        config.lint_config = lint_config;

        let mut dictionary = MutableDictionary::new();
        dictionary.extend_words(
            self.words
                .iter()
                .map(|w| (w.chars().collect::<Vec<_>>(), DictWordMetadata::default())),
        );
        config.mutable_dictionary = dictionary;

        config.ignored_lints = ignored_from_hashes(&self.ignored_hashes);

        if let Ok(ai) = serde_json::from_value(self.ai.clone()) {
            config.ai = ai;
        }
    }

    /// Writes these settings into the plugin's `data.json` object, keeping plugin-only fields.
    pub fn apply_to_obsidian(&self, data: &mut Value) {
        if !data.is_object() {
            *data = Value::Object(Map::new());
        }
        let obj = data.as_object_mut().expect("just made an object");

        let dialect_index = JS_DIALECTS
            .iter()
            .position(|d| *d == self.dialect)
            .unwrap_or(0);
        obj.insert("dialect".into(), dialect_index.into());

        let mut lint_settings = obj
            .get("lintSettings")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, value) in lint_settings.iter_mut() {
            *value = self
                .rule_overrides
                .get(key)
                .map_or(Value::Null, |b| Value::Bool(*b));
        }
        for (key, value) in &self.rule_overrides {
            lint_settings.insert(key.clone(), Value::Bool(*value));
        }
        obj.insert("lintSettings".into(), Value::Object(lint_settings));

        obj.insert(
            "userDictionary".into(),
            self.words.iter().cloned().map(Value::String).collect(),
        );

        let ignored = serde_json::to_string(&ignored_from_hashes(&self.ignored_hashes))
            .unwrap_or_else(|_| "{\"context_hashes\":[]}".into());
        obj.insert("ignoredLints".into(), Value::String(ignored));

        let mut ai = obj
            .get("ai")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(source) = self.ai.as_object() {
            for (key, value) in source {
                ai.insert(snake_to_camel(key), value.clone());
            }
        }
        obj.insert("ai".into(), Value::Object(ai));
    }

    /// First sync with no shared history: keep every word, ignore, and rule change from both
    /// sides; where both changed the same thing, Obsidian wins.
    pub(crate) fn merge(obsidian: &Self, desktop: &Self) -> Self {
        let mut merged = obsidian.clone();
        for (key, value) in &desktop.rule_overrides {
            merged.rule_overrides.entry(key.clone()).or_insert(*value);
        }
        merged.words.extend(desktop.words.iter().cloned());
        merged
            .ignored_hashes
            .extend(desktop.ignored_hashes.iter().copied());

        let union_ai_ignored = |ai: &Value| -> BTreeSet<String> {
            ai.get("ignored")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default()
        };
        let mut ai_ignored = union_ai_ignored(&obsidian.ai);
        ai_ignored.extend(union_ai_ignored(&desktop.ai));
        if let Some(obj) = merged.ai.as_object_mut() {
            obj.insert(
                "ignored".into(),
                ai_ignored.into_iter().map(Value::String).collect(),
            );
        }
        merged
    }
}

fn state_path() -> Option<PathBuf> {
    Config::folder_path().map(|p| p.join("obsidian-sync-state.json"))
}

#[derive(Serialize, Deserialize)]
struct PersistedState {
    data_path: String,
    last: SharedSettings,
}

fn load_state(data_path: &str) -> Option<SharedSettings> {
    let text = fs::read_to_string(state_path()?).ok()?;
    let state: PersistedState = serde_json::from_str(&text).ok()?;
    (state.data_path == data_path).then_some(state.last)
}

fn save_state(data_path: &str, last: &SharedSettings) {
    let Some(path) = state_path() else { return };
    let state = PersistedState {
        data_path: data_path.to_owned(),
        last: last.clone(),
    };
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = fs::write(path, text);
    }
}

/// Forget the shared history so the next sync merges both sides instead of overwriting.
pub fn reset_state() {
    if let Some(path) = state_path() {
        let _ = fs::remove_file(path);
    }
}

fn read_obsidian(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "The Harper Plus plugin has no saved settings in this vault yet. Open Obsidian with the plugin enabled once.".to_owned()
        } else {
            format!("Could not read {}: {e}", path.display())
        }
    })?;
    serde_json::from_str(&text).map_err(|e| format!("Could not parse {}: {e}", path.display()))
}

fn write_obsidian(path: &Path, data: &Value) -> Result<(), String> {
    // Write then rename, so Obsidian never reloads a half-written file (a failed parse there
    // would reset the plugin to defaults, which would then sync back here).
    let text = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.harper-sync-tmp");
    fs::write(&tmp, text)
        .and_then(|()| fs::rename(&tmp, path))
        .map_err(|e| format!("Could not write {}: {e}", path.display()))
}

/// One sync pass. `last` is the snapshot both sides agreed on after the previous pass.
async fn sync_once(
    config: &Arc<Mutex<Config>>,
    data_path: &str,
    last: &mut Option<SharedSettings>,
) -> Result<(), String> {
    let path = Path::new(data_path);
    let mut data = read_obsidian(path)?;
    let obsidian = SharedSettings::from_obsidian(&data);

    let mut config = config.lock().await;
    let desktop = SharedSettings::from_config(&config);

    let (target, action) = match last.as_ref() {
        _ if obsidian == desktop => (obsidian.clone(), "in_sync"),
        None => (SharedSettings::merge(&obsidian, &desktop), "merged"),
        Some(prev) if desktop == *prev => (obsidian.clone(), "from_obsidian"),
        Some(prev) if obsidian == *prev => (desktop.clone(), "to_obsidian"),
        // Both changed between polls: Obsidian wins, but no words or ignores are lost.
        Some(_) => (SharedSettings::merge(&obsidian, &desktop), "merged"),
    };

    if target != desktop {
        target.apply_to_config(&mut config);
        config
            .save_to_system()
            .await
            .map_err(|e| format!("Could not save Harper settings: {e}"))?;
    }
    drop(config);

    if target != obsidian {
        target.apply_to_obsidian(&mut data);
        write_obsidian(path, &data)?;
        info!("Obsidian sync ({action}): wrote {data_path}");
    }

    let changed = last.as_ref() != Some(&target);
    if changed {
        save_state(data_path, &target);
        *last = Some(target);
    }
    if changed || action != "in_sync" || status().last_action.is_none() {
        set_status(Some(action), None);
    } else {
        set_status(None, None);
    }
    Ok(())
}

/// Runs forever, syncing while the option is on.
pub fn spawn(config: Arc<Mutex<Config>>) {
    tauri::async_runtime::spawn(async move {
        let mut last: Option<SharedSettings> = None;
        let mut active_path: Option<String> = None;
        let mut last_seen_mtime: Option<SystemTime> = None;
        let mut last_desktop: Option<SharedSettings> = None;

        loop {
            tokio::time::sleep(POLL_INTERVAL).await;

            let sync = config.lock().await.obsidian_sync.clone();
            let Some(data_path) = sync.data_path.filter(|_| sync.enabled) else {
                active_path = None;
                continue;
            };

            if active_path.as_deref() != Some(&data_path) {
                last = load_state(&data_path);
                active_path = Some(data_path.clone());
                last_seen_mtime = None;
                last_desktop = None;
            }

            // Skip the work when neither side changed since the previous pass.
            let mtime = fs::metadata(&data_path).and_then(|m| m.modified()).ok();
            let desktop = SharedSettings::from_config(&*config.lock().await);
            if last.is_some()
                && mtime.is_some()
                && mtime == last_seen_mtime
                && last_desktop.as_ref() == Some(&desktop)
            {
                continue;
            }

            match sync_once(&config, &data_path, &mut last).await {
                Ok(()) => {
                    last_seen_mtime = fs::metadata(&data_path).and_then(|m| m.modified()).ok();
                    last_desktop = Some(SharedSettings::from_config(&*config.lock().await));
                }
                Err(error) => {
                    error!("Obsidian sync failed: {error}");
                    set_status(None, Some(error));
                    last_seen_mtime = None;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_through_obsidian_json() {
        let mut config = Config::new();
        config.dialect = Dialect::British;
        config.lint_config.set_rule_enabled("AvoidCurses", false);
        config
            .mutable_dictionary
            .append_word_str("Deckard", DictWordMetadata::default());
        config.ignored_lints.ignore_hash(10699842313735535413);
        config.ai.model = "gemma3:4b".into();
        config.ai.temperature = 0.7;

        let shared = SharedSettings::from_config(&config);
        let mut data =
            serde_json::json!({ "useWebWorker": true, "ai": { "maxParagraphsPerNote": 12 } });
        shared.apply_to_obsidian(&mut data);

        assert_eq!(data["dialect"], 1);
        assert_eq!(data["lintSettings"]["AvoidCurses"], false);
        assert!(
            data["lintSettings"].get("SpellCheck").is_none(),
            "no keys the plugin lacks"
        );
        assert_eq!(data["useWebWorker"], true);
        assert_eq!(data["ai"]["maxParagraphsPerNote"], 12);
        assert_eq!(data["ai"]["model"], "gemma3:4b");
        assert_eq!(SharedSettings::from_obsidian(&data), shared);

        let mut fresh = Config::new();
        SharedSettings::from_obsidian(&data).apply_to_config(&mut fresh);
        assert_eq!(SharedSettings::from_config(&fresh), shared);
    }

    #[test]
    fn explicit_defaults_count_as_unset() {
        let curated = curated_rules();
        let (key, default) = curated
            .iter()
            .find_map(|(k, v)| v.map(|b| (k.clone(), b)))
            .unwrap();
        let data = serde_json::json!({ "lintSettings": { key.clone(): default } });
        assert!(
            SharedSettings::from_obsidian(&data)
                .rule_overrides
                .is_empty()
        );
    }

    #[test]
    fn merge_keeps_words_from_both_sides() {
        let mut a = SharedSettings::from_config(&Config::new());
        let mut b = a.clone();
        a.words.insert("Tyrell".into());
        b.words.insert("Rachael".into());
        b.dialect = Dialect::Canadian;
        a.rule_overrides.insert("AvoidCurses".into(), true);
        b.rule_overrides.insert("AvoidCurses".into(), false);
        b.rule_overrides.insert("SpellCheck".into(), false);
        let merged = SharedSettings::merge(&a, &b);
        assert!(merged.words.contains("Tyrell") && merged.words.contains("Rachael"));
        assert_eq!(merged.dialect, a.dialect);
        assert_eq!(merged.rule_overrides.get("AvoidCurses"), Some(&true));
        assert_eq!(merged.rule_overrides.get("SpellCheck"), Some(&false));
    }

    #[test]
    fn camel_case_keys() {
        assert_eq!(snake_to_camel("ollama_url"), "ollamaUrl");
        assert_eq!(snake_to_camel("scan_idle_ms"), "scanIdleMs");
    }
}
