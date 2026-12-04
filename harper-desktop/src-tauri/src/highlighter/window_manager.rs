use std::time::{Duration, Instant};

use winit::application::ApplicationHandler;
use winit::event::{ElementState, MouseButton, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
#[cfg(target_os = "macos")]
use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS};
use winit::window::WindowId;

use super::AddToDictionary;
use super::DisableRule;
use super::Error;
use super::IgnoreLint;
use super::OpenSettings;
use super::RefreshConfig;
use super::render_state::{HitTarget, RenderState};
use super::window::Window;
use crate::os_broker::{LintText, OsBroker};
use crate::rect::ActionableLint;

const CONFIG_POLL_INTERVAL: Duration = Duration::from_secs(2);

// Harper Plus battery fix: upstream spun the event loop continuously (`ControlFlow::Poll`), walking
// the focused app's accessibility tree and redrawing every overlay window on every frame even when
// nothing changed. Now the loop ticks at display rate only while something is moving (text, layout,
// cursor, an open card) and backs off when the screen is still.
/// Tick rate while highlights, the cursor, or an open card are changing.
const ACTIVE_TICK: Duration = Duration::from_millis(16);
/// Tick rate once nothing has changed for `ACTIVE_LINGER`.
const IDLE_TICK: Duration = Duration::from_millis(200);
/// Tick rate when the focused element has nothing to highlight (other apps, disabled apps).
const EMPTY_TICK: Duration = Duration::from_millis(500);
/// How long the fast rate is kept after the last change, so scrolling and typing stay smooth.
const ACTIVE_LINGER: Duration = Duration::from_millis(1500);

/// Owns the winit event loop and the overlay windows created for each monitor.
///
/// `WindowManager` is intentionally separate from `Highlighter` because winit event-loop ownership
/// is a process-level concern. It also keeps monitor enumeration, native window lifecycle, and event
/// dispatch out of the public highlighter API.
pub struct WindowManager {
    event_loop: EventLoop<()>,
    rects: Vec<ActionableLint>,
    os_broker: Box<dyn OsBroker>,
    lint_text: LintText,
    ignore_lint: IgnoreLint,
    add_to_dictionary: AddToDictionary,
    disable_rule: DisableRule,
    refresh_config: RefreshConfig,
    open_settings: OpenSettings,
}

pub struct WindowManagerCallbacks {
    pub lint_text: LintText,
    pub ignore_lint: IgnoreLint,
    pub add_to_dictionary: AddToDictionary,
    pub disable_rule: DisableRule,
    pub refresh_config: RefreshConfig,
    pub open_settings: OpenSettings,
}

impl WindowManager {
    /// Creates the event loop before windows exist because winit requires window creation to happen
    /// from inside that loop's lifecycle callbacks.
    pub fn new(
        os_broker: Box<dyn OsBroker>,
        callbacks: WindowManagerCallbacks,
    ) -> Result<Self, Error> {
        let mut event_loop_builder = EventLoop::builder();

        #[cfg(target_os = "macos")]
        event_loop_builder
            .with_activation_policy(ActivationPolicy::Accessory)
            .with_default_menu(false);

        Ok(Self {
            event_loop: event_loop_builder.build()?,
            rects: Vec::new(),
            os_broker,
            lint_text: callbacks.lint_text,
            ignore_lint: callbacks.ignore_lint,
            add_to_dictionary: callbacks.add_to_dictionary,
            disable_rule: callbacks.disable_rule,
            refresh_config: callbacks.refresh_config,
            open_settings: callbacks.open_settings,
        })
    }

    /// Seeds externally supplied lint rectangles before the event loop takes ownership of rendering.
    pub fn set_rects(&mut self, rects: Vec<ActionableLint>) {
        self.rects = rects;
    }

    /// Transfers ownership into winit's application handler because `run_app` owns the process-level
    /// event loop until the overlay exits.
    pub fn run_window_for_each_monitor(self) -> Result<(), Error> {
        let mut app = WindowManagerApp::new(
            self.rects,
            self.os_broker,
            WindowManagerCallbacks {
                lint_text: self.lint_text,
                ignore_lint: self.ignore_lint,
                add_to_dictionary: self.add_to_dictionary,
                disable_rule: self.disable_rule,
                refresh_config: self.refresh_config,
                open_settings: self.open_settings,
            },
        );

        // Ticks are scheduled from `about_to_wait`; see `ACTIVE_TICK`.
        self.event_loop.set_control_flow(ControlFlow::Poll);
        let result = self.event_loop.run_app(&mut app);

        if let Some(error) = app.error {
            return Err(error);
        }

        result.map_err(Error::from)
    }
}

struct WindowManagerApp {
    windows: Vec<Window>,
    render_state: RenderState,
    os_broker: Box<dyn OsBroker>,
    lint_text: LintText,
    last_config_poll: Instant,
    refresh_config: RefreshConfig,
    hovered_lint: Option<usize>,
    cursor_hittest_enabled: bool,
    error: Option<Error>,
    next_tick: Instant,
    active_until: Instant,
    lint_signature: u64,
    has_lints: bool,
    last_cursor: Option<egui::Pos2>,
}

impl WindowManagerApp {
    /// Builds the mutable application state consumed by winit callbacks after `WindowManager` gives
    /// up direct control of the event loop.
    fn new(
        rects: Vec<ActionableLint>,
        os_broker: Box<dyn OsBroker>,
        callbacks: WindowManagerCallbacks,
    ) -> Self {
        Self {
            windows: Vec::new(),
            render_state: RenderState::new(
                rects,
                callbacks.ignore_lint,
                callbacks.add_to_dictionary,
                callbacks.disable_rule,
                callbacks.open_settings,
            ),
            os_broker,
            lint_text: callbacks.lint_text,
            last_config_poll: Instant::now(),
            refresh_config: callbacks.refresh_config,
            hovered_lint: None,
            cursor_hittest_enabled: false,
            error: None,
            next_tick: Instant::now(),
            active_until: Instant::now() + ACTIVE_LINGER,
            lint_signature: 0,
            has_lints: false,
            last_cursor: None,
        }
    }

    /// Refreshes lint geometry from the OS broker inside the event loop so repaint requests happen on
    /// the same thread that owns the overlay windows.
    /// Returns whether anything visible changed, and only then repaints.
    fn read_rect_updates(&mut self) -> bool {
        let lints = self.os_broker.get_boxes(self.lint_text.as_mut());
        let mut changed = false;
        if let Some(lints) = lints {
            let signature = lint_signature(&lints);
            self.has_lints = !lints.is_empty();
            changed = signature != self.lint_signature;
            self.lint_signature = signature;
            self.render_state.set_lints(lints);
        }

        // An open card shows AI rewrites that arrive in the background, so keep painting it.
        if changed || self.render_state.has_open_card() {
            for window in &self.windows {
                window.request_redraw();
            }
        }
        changed
    }

    fn refresh_config(&mut self) {
        (self.refresh_config)();
    }

    /// Toggles native click-through behavior based on the cursor's current interactive Harper target,
    /// keeping editor clicks from being swallowed when the pointer is outside highlights and popups.
    fn update_cursor_hittest(&mut self, event_loop: &ActiveEventLoop) {
        let Some(cursor_pos) = self.os_broker.cursor_position() else {
            return;
        };

        let hit_target = self.render_state.hit_target_at_pos(cursor_pos);

        self.hovered_lint = match hit_target {
            HitTarget::Lint(index) => Some(index),
            HitTarget::Popup | HitTarget::None => None,
        };

        let should_enable_hittest = !matches!(hit_target, HitTarget::None);

        if self.cursor_hittest_enabled == should_enable_hittest {
            return;
        }

        for window in &self.windows {
            if let Err(error) = window.set_cursor_hittest(should_enable_hittest) {
                self.error = Some(error);
                event_loop.exit();
                return;
            }
        }

        self.cursor_hittest_enabled = should_enable_hittest;
    }

    /// Opens or replaces the popup only when the actual click target is a lint, leaving popup clicks
    /// for egui controls such as the close button.
    fn select_hit_lint(&mut self) {
        let Some(cursor_pos) = self.os_broker.cursor_position() else {
            return;
        };

        let HitTarget::Lint(index) = self.render_state.hit_target_at_pos(cursor_pos) else {
            return;
        };

        self.render_state.set_highlighted_lint(Some(index));

        for window in &self.windows {
            window.request_redraw();
        }
    }
}

impl ApplicationHandler for WindowManagerApp {
    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        let now = Instant::now();
        if now < self.next_tick {
            event_loop.set_control_flow(ControlFlow::WaitUntil(self.next_tick));
            return;
        }

        let mut active = self.read_rect_updates();

        if now.duration_since(self.last_config_poll) >= CONFIG_POLL_INTERVAL {
            self.refresh_config();
            self.last_config_poll = now;
        }

        let cursor = self.os_broker.cursor_position();
        if cursor != self.last_cursor {
            self.last_cursor = cursor;
            // Only cursor motion near highlights needs the fast rate (hover and click-through).
            active |= self.has_lints;
        }
        active |= self.render_state.has_open_card();

        self.update_cursor_hittest(event_loop);

        let now = Instant::now();
        if active {
            self.active_until = now + ACTIVE_LINGER;
        }
        let tick = if now < self.active_until {
            ACTIVE_TICK
        } else if self.has_lints {
            IDLE_TICK
        } else {
            EMPTY_TICK
        };
        self.next_tick = now + tick;
        event_loop.set_control_flow(ControlFlow::WaitUntil(self.next_tick));
    }

    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if !self.windows.is_empty() {
            return;
        }

        let monitors = event_loop.available_monitors().collect::<Vec<_>>();

        for monitor in monitors {
            match pollster::block_on(Window::new(event_loop, monitor)) {
                Ok(window) => self.windows.push(window),
                Err(error) => {
                    self.error = Some(error);
                    event_loop.exit();
                    return;
                }
            }
        }
    }

    fn window_event(
        &mut self,
        event_loop: &ActiveEventLoop,
        window_id: WindowId,
        event: WindowEvent,
    ) {
        let should_select_hit_lint = matches!(
            &event,
            WindowEvent::MouseInput {
                state: ElementState::Pressed,
                button: MouseButton::Left,
                ..
            }
        );
        let should_render = matches!(&event, WindowEvent::RedrawRequested);
        let screen_rects = if should_render {
            self.windows.iter().map(Window::screen_rect).collect()
        } else {
            Vec::new()
        };

        if let Some((index, window)) = self
            .windows
            .iter_mut()
            .enumerate()
            .find(|(_, window)| window.id() == window_id)
        {
            window.handle_event(&event);

            if should_render {
                window.render(&mut self.render_state, &screen_rects, index);
            }
        }

        if should_select_hit_lint {
            self.select_hit_lint();
        }

        // Input on the overlay (hover, clicks, scrolling a card) means the user is here: tick fast.
        if !should_render {
            self.active_until = Instant::now() + ACTIVE_LINGER;
            self.next_tick = Instant::now();
        }

        if matches!(&event, WindowEvent::CloseRequested) {
            event_loop.exit();
        }
    }
}

/// A cheap fingerprint of what the overlay would draw, used to skip repaints when nothing moved.
fn lint_signature(lints: &[ActionableLint]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    lints.len().hash(&mut h);
    for l in lints {
        l.rect.x.to_bits().hash(&mut h);
        l.rect.y.to_bits().hash(&mut h);
        l.rect.width.to_bits().hash(&mut h);
        l.rect.height.to_bits().hash(&mut h);
        l.rule_name.hash(&mut h);
        l.lint.span.start.hash(&mut h);
        l.lint.span.end.hash(&mut h);
        l.lint.message.hash(&mut h);
    }
    h.finish()
}
