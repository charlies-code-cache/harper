// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod debug_broker;
mod tray;
mod windows;

use self::debug_broker::DebugBroker;
use self::highlighter::Highlighter;
use self::highlighter_service::HighlighterService;
use self::tray::set_up_tray_menu;
use crate::args::{Args, Command};
use crate::communication::{Client, ProtocolError};
use crate::config::{Config, Integration, OnboardingState};
use crate::debounce::{DebounceState, DebounceStatus};
use clap::Parser;
use harper_core::{
    DictWordMetadata, Document, IgnoredLints,
    linting::{Lint, LintGroup},
    spell::{MergedDictionary, MutableDictionary},
};
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::stderr;
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{Arc, Mutex as StdMutex, RwLock},
};
use tauri::Manager as _;
use tracing::{Level, error};
use tracing_subscriber::FmtSubscriber;

use crate::os_broker::{AccessibilityPermissionStatus, OsBroker};
use tokio::{
    io::{Stdin, Stdout},
    runtime::{Builder, Runtime},
    sync::Mutex,
};

pub mod ai;
mod app_restart;
mod args;
pub mod color;
mod commands;
pub mod communication;
pub mod config;
mod debounce;
mod desktop_updater;
pub mod highlighter;
pub mod highlighter_service;
pub mod lint_kind_color;
pub mod obsidian_sync;
pub mod browser_sync;
mod os_broker;
pub mod rect;

#[cfg(target_os = "macos")]
mod mac_broker;

#[cfg(target_os = "windows")]
mod windows_broker;

#[derive(Debug, Clone, Serialize)]
struct IntegrationView {
    bundle_id: String,
    enabled: bool,
    display_name: String,
}

#[cfg(target_os = "macos")]
pub(crate) type PlatformBroker = mac_broker::MacBroker;

#[cfg(target_os = "windows")]
pub(crate) type PlatformBroker = windows_broker::WindowsBroker;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) type PlatformBroker = os_broker::NoopBroker;

/// Creates the process-local platform broker.
///
/// The Tauri process stores its single broker as managed state, while the highlighter subprocess
/// creates its own broker because it is a separate process.
fn platform_broker(
    is_integration_enabled: impl FnMut(&str) -> bool + Send + Sync + 'static,
) -> PlatformBroker {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        PlatformBroker::new(is_integration_enabled)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = is_integration_enabled;
        PlatformBroker::default()
    }
}

fn warm_app_search_cache(app: tauri::AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        let broker = app.state::<RwLock<PlatformBroker>>();
        let result = broker
            .read()
            .map_err(|error| format!("failed to read platform broker: {error}"))
            .and_then(|broker| broker.search_apps("").map(|_| ()));

        if let Err(error) = result {
            eprintln!("failed to warm app search cache: {error}");
        }
    });
}

pub fn main() {
    let subscriber = FmtSubscriber::builder()
        .map_writer(move |_| stderr)
        .with_ansi(false)
        .with_max_level(Level::WARN)
        .finish();

    tracing::subscriber::set_global_default(subscriber)
        .expect("Unable to set up tracing subscriber.");

    let args = Args::parse();

    match args.command {
        Some(Command::Highlighter { no_parent }) => run_highlighter(!no_parent),
        Some(Command::PopupDebug) => popup_debug(),
        None => run_tauri(),
    }
}

pub fn run_tauri() {
    let async_runtime = Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build config runtime");

    // Infer
    let is_first_launch = match Config::main_config_exists() {
        Ok(exists) => !exists,
        Err(error) => {
            eprintln!("failed to check config existence: {error}");
            false
        }
    };

    let config = if is_first_launch {
        let config = Config::new();

        if let Err(error) = async_runtime.block_on(config.save_to_system()) {
            eprintln!("failed to save initial config: {error}");
        }

        config
    } else {
        match async_runtime.block_on(Config::load_from_system()) {
            Ok(config) => config,
            Err(error) => {
                eprintln!("failed to load config, using defaults: {error}");
                Config::new()
            }
        }
    };

    let show_onboarding = config.onboarding_state != OnboardingState::Complete;
    let broker = platform_broker(|_| false);

    let should_start_highlighter = config.highlighter_service_enabled
        && broker.accessibility_permission_status() == AccessibilityPermissionStatus::Granted;
    let config = Arc::new(Mutex::new(config));

    tauri::Builder::default()
        .manage(config.clone())
        .manage(desktop_updater::DesktopUpdater::default())
        .manage(RwLock::new(broker))
        .manage(async_runtime)
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .invoke_handler(commands::application_message_handler())
        .setup(move |app| {
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            obsidian_sync::spawn(config.clone());
            browser_sync::spawn(config.clone());

            let highlighter_service = HighlighterService::new(config, app.handle().clone());
            if should_start_highlighter {
                let _ = highlighter_service
                    .start()
                    .inspect_err(|err| error!("Unable to start highlighter: {err}"));
            }
            app.manage(highlighter_service);

            set_up_tray_menu(app.handle())?;
            warm_app_search_cache(app.handle().clone());
            desktop_updater::start_auto_updates(app.handle().clone());

            if is_first_launch || show_onboarding {
                windows::show_settings_window(app.handle())?;
            }

            #[cfg(target_os = "macos")]
            windows::sync_dock_visibility(app.handle(), None)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } = &event
            {
                let _ = windows::sync_dock_visibility(_app, Some(label))
                    .inspect_err(|err| error!("Could not update Dock visibility: {err}"));
            }

            // Keep the tray and service alive after the last window closes, but allow Quit.
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
            }
        });
}

pub fn popup_debug() {
    let highlighter = Highlighter::new(
        DebugBroker,
        |_| BTreeMap::new(),
        |_, _| {},
        |_| {},
        |_| {},
        || {},
        || {},
    )
    .unwrap();
    highlighter.run_window_for_each_monitor().unwrap();
}

/// Run as a highlighter process.
/// Can configure whether to run standalone, or with a parent Tauri process
pub fn run_highlighter(has_parent: bool) {
    let client = Arc::new(StdMutex::new(Client::current_process()));
    let sync_runtime = Arc::new(
        Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("failed to build highlighter protocol runtime"),
    );

    let startup_config = if has_parent {
        fetch_highlighter_config(
            &mut client.lock().expect("IPC client lock poisoned"),
            &sync_runtime,
        )
    } else {
        Ok(Config::default())
    };

    let startup_config = match startup_config {
        Ok(config) => config,
        Err(error) => {
            eprintln!("failed to hydrate highlighter config, using defaults: {error}");
            Config::new()
        }
    };

    let startup_linter = startup_config.create_linter();
    let ignored_lints = Rc::new(RefCell::new(startup_config.ignored_lints.clone()));
    let dictionary = Rc::new(RefCell::new(startup_config.create_dictionary()));
    let integrations = Arc::new(StdMutex::new(IntegrationState {
        integrations: startup_config.integrations.clone(),
        auto_enable_new_apps: startup_config.auto_enable_new_apps,
    }));
    let debounce_ms = Rc::new(RefCell::new(startup_config.debounce_ms));
    let linter = Rc::new(RefCell::new(startup_linter));
    let config_snapshot = Rc::new(RefCell::new(startup_config));

    let integration_client = client.clone();
    let integration_runtime = sync_runtime.clone();
    let is_integration_enabled = integration_callback(integrations.clone(), move |bundle_id| {
        if !has_parent {
            return true;
        }
        match integration_runtime.block_on(
            integration_client
                .lock()
                .expect("IPC client lock poisoned")
                .resolve_integration(bundle_id),
        ) {
            Ok(enabled) => enabled,
            Err(error) => {
                eprintln!("failed to register integration: {error}");
                false
            }
        }
    });
    let broker = platform_broker(is_integration_enabled);

    let lint_ignored_lints = ignored_lints.clone();
    let lint_linter = linter.clone();
    let lint_dictionary = dictionary.clone();
    let lint_debounce_ms = debounce_ms.clone();
    let lint_debounce_state = Rc::new(RefCell::new(DebounceState::default()));
    let lint_typing = Rc::new(RefCell::new(ai::text::TypingTracker::default()));

    let ignore_client = client.clone();
    let ignore_runtime = sync_runtime.clone();
    let ignore_ignored_lints = ignored_lints.clone();

    let dictionary_client = client.clone();
    let dictionary_runtime = sync_runtime.clone();
    let dictionary_config = config_snapshot.clone();
    let dictionary_linter = linter.clone();
    let dictionary_merged = dictionary.clone();

    let disable_client = client.clone();
    let disable_runtime = sync_runtime.clone();
    let disable_linter = linter.clone();

    let settings_client = client.clone();
    let settings_runtime = sync_runtime.clone();

    let refresh_client = client.clone();
    let refresh_runtime = sync_runtime.clone();
    let refresh_ignored_lints = ignored_lints.clone();
    let refresh_snapshot = config_snapshot.clone();
    let refresh_dictionary = dictionary.clone();
    let refresh_debounce_state = lint_debounce_state.clone();
    let refresh_integrations = integrations.clone();
    let refresh_debounce_ms = debounce_ms.clone();
    let refresh_linter = linter.clone();

    let lint_text = move |text: &str| {
        let debounce_ms = *lint_debounce_ms.borrow();
        let mut debounce_state = lint_debounce_state.borrow_mut();
        let typing = {
            let mut tracker = lint_typing.borrow_mut();
            let chars: Vec<char> = text.chars().collect();
            tracker.observe(&chars);
            Typing {
                word: tracker.typing_word(),
                at: tracker.edit_point(),
            }
        };

        match debounce_state.status(text, debounce_ms) {
            DebounceStatus::Cached(mut lints) => {
                typing.hold_back(&mut lints);
                add_ai_lints(text, &mut lints, &lint_ignored_lints.borrow(), &typing);
                return lints;
            }
            DebounceStatus::Ready => {}
        }

        let dictionary = lint_dictionary.borrow();
        let doc = Document::new_markdown_default(text, &*dictionary);
        let mut organized_lints = lint_linter.borrow_mut().organized_lints(&doc);

        for lints in organized_lints.values_mut() {
            lint_ignored_lints.borrow().remove_ignored(lints, &doc);
        }

        debounce_state.store_lints(text, debounce_ms, &organized_lints);

        typing.hold_back(&mut organized_lints);
        add_ai_lints(
            text,
            &mut organized_lints,
            &lint_ignored_lints.borrow(),
            &typing,
        );
        organized_lints
    };

    let ignore_lint = move |lint: &Lint, document: &Document| {
        {
            ignore_ignored_lints
                .borrow_mut()
                .ignore_lint(lint, document);
        }

        let snapshot = ignore_ignored_lints.borrow().clone();
        if let Err(error) = ignore_runtime.block_on(
            ignore_client
                .lock()
                .expect("IPC client lock poisoned")
                .ignore_lint(&snapshot),
        ) {
            eprintln!("failed to sync ignored lints: {error}");
        }
    };

    let add_to_dictionary = move |word: &str| {
        let mut config = dictionary_config.borrow_mut();
        config
            .mutable_dictionary
            .append_word_str(word, DictWordMetadata::default());
        config.lint_config = dictionary_linter.borrow().config.clone();
        *dictionary_linter.borrow_mut() = config.create_linter();
        *dictionary_merged.borrow_mut() = config.create_dictionary();

        if let Err(error) = dictionary_runtime.block_on(
            dictionary_client
                .lock()
                .expect("IPC client lock poisoned")
                .add_to_dictionary(word),
        ) {
            eprintln!("failed to sync dictionary update: {error}");
        }
    };

    let disable_rule_inner = move |rule_name: &str| match disable_runtime.block_on(
        disable_client
            .lock()
            .expect("IPC client lock poisoned")
            .disable_rule(rule_name),
    ) {
        Ok(config) => disable_linter.borrow_mut().config.merge_from(config),
        Err(error) => eprintln!("failed to disable rule {rule_name}: {error}"),
    };
    let ai_client = client.clone();
    let ai_runtime = sync_runtime.clone();
    let disable_rule = move |rule_name: &str| {
        if rule_name == ai::AI_RULE {
            // "Disable this rule" on an AI lint turns off the AI scans instead of a Harper rule.
            let mut config = ai::engine().config();
            config.clarity = false;
            config.word_choice = false;
            ai::engine().set_config(config.clone());
            if has_parent
                && let Err(error) = ai_runtime.block_on(
                    ai_client
                        .lock()
                        .expect("IPC client lock poisoned")
                        .set_ai_config(config),
                )
            {
                eprintln!("failed to save AI config: {error}");
            }
            return;
        }
        disable_rule_inner(rule_name)
    };

    let open_settings = move || {
        if !has_parent {
            eprintln!("cannot open settings without a parent app");
            return;
        }

        if let Err(error) = settings_runtime.block_on(
            settings_client
                .lock()
                .expect("IPC client lock poisoned")
                .open_settings(),
        ) {
            eprintln!("failed to request settings window: {error}");
        }
    };

    let refresh_config = move || {
        if !has_parent {
            return;
        }

        match fetch_highlighter_config(
            &mut refresh_client.lock().expect("IPC client lock poisoned"),
            &refresh_runtime,
        ) {
            Ok(config) => {
                if apply_highlighter_config(
                    config,
                    &refresh_ignored_lints,
                    &refresh_snapshot,
                    &refresh_dictionary,
                    &refresh_integrations,
                    &refresh_debounce_ms,
                    &refresh_linter,
                ) {
                    *refresh_debounce_state.borrow_mut() = DebounceState::default();
                }
            }
            Err(error) => {
                eprintln!("failed to refresh highlighter config: {error}");
                std::process::exit(1);
            }
        }
    };

    if let Err(error) = Highlighter::new(
        broker,
        lint_text,
        ignore_lint,
        add_to_dictionary,
        disable_rule,
        refresh_config,
        open_settings,
    )
    .and_then(Highlighter::run_window_for_each_monitor)
    {
        eprintln!("failed to run highlighter: {error}");
    }
}

/// Highlighter-local app policy snapshot, replaced on each config poll.
/// Also caches discovery decisions (including denials) until the next poll to avoid per-frame IPC.
struct IntegrationState {
    integrations: Vec<Integration>,
    auto_enable_new_apps: bool,
}

/// Builds the broker's policy callback. Known apps are checked locally; only unknown apps with
/// automatic enablement on reach `resolve`, which persists registration in the parent process.
/// Harper itself is excluded from discovery, but explicitly configured entries are respected.
/// Standalone callers can approve registration locally without IPC.
fn integration_callback(
    state: Arc<StdMutex<IntegrationState>>,
    mut resolve: impl FnMut(&str) -> bool + Send + Sync + 'static,
) -> impl FnMut(&str) -> bool + Send + Sync + 'static {
    move |bundle_id| {
        let bundle_id = bundle_id.trim();
        if bundle_id.is_empty() {
            return false;
        }
        let mut state = state.lock().expect("integration state lock poisoned");
        if let Some(integration) = state
            .integrations
            .iter()
            .find(|item| item.bundle_id == bundle_id)
        {
            return integration.enabled;
        }
        if !state.auto_enable_new_apps || PlatformBroker::is_harper_desktop(bundle_id) {
            return false;
        }
        let enabled = resolve(bundle_id);
        state.integrations.push(Integration {
            bundle_id: bundle_id.to_owned(),
            enabled,
        });
        enabled
    }
}

fn fetch_highlighter_config(
    client: &mut Client<Stdin, Stdout>,
    runtime: &Runtime,
) -> Result<Config, ProtocolError> {
    runtime.block_on(async {
        let dialect = client.get_dialect().await?;
        let mutable_dictionary = client.get_dictionary().await?;
        let ignored_lints = client.get_ignored_lints().await?;
        let lint_config = client.get_lint_config().await?;
        let integrations = client.get_integrations().await?;
        let auto_enable_new_apps = client.get_auto_enable_new_apps().await?;
        let debounce_ms = client.get_debounce_ms().await?;
        let ai = client.get_ai_config().await?;

        Ok(Config {
            weirpacks: client.get_weirpacks().await?,
            dialect,
            mutable_dictionary,
            ignored_lints,
            lint_config,
            integrations,
            auto_enable_new_apps,
            onboarding_state: OnboardingState::Welcome,
            debounce_ms,
            auto_update: false,
            last_update_check: None,
            highlighter_service_enabled: true,
            ai,
            obsidian_sync: Default::default(),
            browser_sync: true,
        })
    })
}

/// Refresh lint resources only when their inputs change; signal when cached lints must be cleared.
fn apply_highlighter_config(
    config: Config,
    ignored_lints: &Rc<RefCell<IgnoredLints>>,
    snapshot: &Rc<RefCell<Config>>,
    dictionary: &Rc<RefCell<Arc<MergedDictionary>>>,
    integrations: &Arc<StdMutex<IntegrationState>>,
    debounce_ms: &Rc<RefCell<u64>>,
    linter: &Rc<RefCell<LintGroup>>,
) -> bool {
    let changed = {
        let previous = snapshot.borrow();
        config.mutable_dictionary != previous.mutable_dictionary
            || config.dialect != previous.dialect
            || config.lint_config != previous.lint_config
            || config.weirpacks != previous.weirpacks
    };
    if changed {
        *linter.borrow_mut() = config.create_linter();
        *dictionary.borrow_mut() = config.create_dictionary();
    }
    *ignored_lints.borrow_mut() = config.ignored_lints.clone();
    match integrations.lock() {
        Ok(mut integrations) => {
            *integrations = IntegrationState {
                integrations: config.integrations.clone(),
                auto_enable_new_apps: config.auto_enable_new_apps,
            }
        }
        Err(error) => eprintln!("failed to update integrations: {error}"),
    }
    *debounce_ms.borrow_mut() = config.debounce_ms;
    ai::engine().set_config(config.ai.clone());
    *snapshot.borrow_mut() = config;
    changed
}

/// Harper Plus: where the author is writing, guessed from how the focused text changes.
struct Typing {
    /// The word still being typed; lints on it wait until typing moves on or pauses.
    word: Option<(usize, usize)>,
    /// Where the author last typed; holds back AI scans of an unfinished sentence there.
    at: Option<usize>,
}

impl Typing {
    fn overlaps(&self, span: harper_core::Span<char>) -> bool {
        self.word
            .is_some_and(|(start, end)| span.start <= end && span.end >= start)
    }

    fn hold_back(&self, lints: &mut BTreeMap<String, Vec<Lint>>) {
        if self.word.is_none() {
            return;
        }
        for rule_lints in lints.values_mut() {
            rule_lints.retain(|l| !self.overlaps(l.span));
        }
        lints.retain(|_, l| !l.is_empty());
    }
}

/// Harper Plus: merges cached AI findings into the lint map, starts prefetching rewrites in
/// background mode, and narrows long flags to the words a rewrite changes (Grammarly-style).
/// Never blocks: model work is queued on the AI thread.
fn add_ai_lints(
    text: &str,
    lints: &mut BTreeMap<String, Vec<Lint>>,
    ignored: &IgnoredLints,
    typing: &Typing,
) {
    let engine = ai::engine();
    let config = engine.config();
    if !config.enabled {
        return;
    }
    let chars: Vec<char> = text.chars().collect();

    let ai_lints: Vec<Lint> = engine
        .scan(&chars, typing.at)
        .into_iter()
        .filter(|finding| !typing.overlaps(harper_core::Span::new(finding.start, finding.end)))
        .map(|finding| Lint {
            span: harper_core::Span::new(finding.start, finding.end),
            lint_kind: finding.kind.lint_kind(),
            suggestions: Vec::new(),
            message: if finding.reason.is_empty() {
                format!("Possible {} issue.", finding.kind.label().to_lowercase())
            } else {
                finding.reason
            },
            priority: 200,
        })
        .collect();
    // An AI flag on words Harper already flags would only stack a second underline.
    let ai_lints: Vec<Lint> = ai_lints
        .into_iter()
        .filter(|a| {
            !lints.values().flatten().any(|h| {
                a.span.start < h.span.end && a.span.end > h.span.start && h.span.len() < 60
            })
        })
        .collect();
    if !ai_lints.is_empty() {
        lints.insert(ai::AI_RULE.to_string(), ai_lints);
    }

    let mut changed = false;
    for (rule, rule_lints) in lints.iter_mut() {
        let mut out = Vec::with_capacity(rule_lints.len());
        for lint in rule_lints.drain(..) {
            let target = ai::lint_target(&config, &chars, rule, &lint);
            if let Some(t) = &target
                && config.timing == ai::AiTiming::Prefetch
                && config.background_allowed()
            {
                engine.rewrites(&t.text, &t.context, &t.goal, ai::Priority::Prefetch);
            }
            let words = chars[lint.span.start.min(chars.len())..lint.span.end.min(chars.len())]
                .split(|c| c.is_whitespace())
                .filter(|w| !w.is_empty())
                .count();
            if words <= 4 || !lint.suggestions.is_empty() {
                out.push(lint);
                continue;
            }
            let ready = target
                .as_ref()
                .and_then(|t| engine.peek_rewrites(&t.text, &t.goal).map(|r| (t, r)));
            let mut ranges: Vec<(usize, usize)> = ready
                .as_ref()
                .map(|(t, r)| {
                    ai::changed_ranges(&t.text, &r[0])
                        .into_iter()
                        .map(|(s, e)| (t.start + s, t.start + e))
                        .collect()
                })
                .unwrap_or_default();
            if ranges.is_empty()
                && let Some((t, _)) = &ready
            {
                // A whole-sentence rewrite changes the whole sentence, so all of it is underlined.
                ranges.push((t.start, t.end));
            }
            if ranges.is_empty() {
                ranges.push(ai::anchor_range(&chars, lint.span.start, lint.span.end));
            }
            changed = true;
            for (start, end) in ranges.into_iter().take(6) {
                out.push(Lint {
                    span: harper_core::Span::new(start, end),
                    ..lint.clone()
                });
            }
        }
        *rule_lints = out;
    }

    if changed || lints.contains_key(ai::AI_RULE) {
        let dictionary = Config::dictionary_from_user_dictionary(MutableDictionary::new());
        let doc = Document::new_markdown_default(text, &dictionary);
        for rule_lints in lints.values_mut() {
            ignored.remove_ignored(rule_lints, &doc);
        }
    }
}
