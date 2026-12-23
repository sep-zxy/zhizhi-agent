use crate::{settings, Desktop};
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, State,
    WebviewWindow,
};

const MAIN: &str = "main";
const FLOAT: &str = "capture";

// Logical pixel sizes for the 3 floating window states.
const COMPACT_SIZE: (f64, f64) = (144.0, 42.0);
const EXPANDED_SIZE: (f64, f64) = (244.0, 132.0);
const DOCKED_SIDE_SIZE: (f64, f64) = (10.0, 60.0);
const DOCKED_TOP_SIZE: (f64, f64) = (68.0, 10.0);
const SNAP_THRESHOLD_LOGICAL: f64 = 20.0;
const HOVER_MARGIN_LOGICAL: f64 = 14.0;
const DRAG_SETTLE_DELAY: Duration = Duration::from_millis(320);
const COLLAPSE_DELAY: Duration = Duration::from_millis(420);
const SUPPRESS_MOVE_WINDOW: Duration = Duration::from_millis(260);
const WATCHER_TICK: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DockEdge {
    Left,
    Right,
    Top,
}

impl DockEdge {
    pub fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "top" => Some(Self::Top),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Top => "top",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FloatMode {
    Compact,
    Expanded,
    Docked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatStatePayload {
    pub mode: FloatMode,
    pub edge: Option<DockEdge>,
}

struct DockInner {
    edge: Option<DockEdge>,
    mode: FloatMode,
    frontend_active: bool,
    last_moved_at: Option<Instant>,
    leave_since: Option<Instant>,
    anchor: Option<PhysicalPosition<i32>>,
    dock_center: Option<i32>,
    expected_pos: Option<PhysicalPosition<i32>>,
    suppress_move_until: Option<Instant>,
}

pub struct FloatDockState {
    inner: Mutex<DockInner>,
    suppress_move: AtomicBool,
}

impl FloatDockState {
    pub fn new(saved_edge: Option<&str>) -> Self {
        let edge = saved_edge.and_then(DockEdge::from_str);
        Self {
            inner: Mutex::new(DockInner {
                edge,
                mode: if edge.is_some() {
                    FloatMode::Docked
                } else {
                    FloatMode::Compact
                },
                frontend_active: false,
                last_moved_at: None,
                leave_since: None,
                anchor: None,
                dock_center: None,
                expected_pos: None,
                suppress_move_until: None,
            }),
            suppress_move: AtomicBool::new(false),
        }
    }

    fn payload(&self) -> FloatStatePayload {
        match self.inner.lock() {
            Ok(inner) => FloatStatePayload {
                mode: inner.mode,
                edge: inner.edge,
            },
            Err(_) => FloatStatePayload {
                mode: FloatMode::Compact,
                edge: None,
            },
        }
    }
}

fn scaled_size(logical: (f64, f64), scale: f64) -> PhysicalSize<u32> {
    PhysicalSize::new(
        (logical.0 * scale).round().max(1.0) as u32,
        (logical.1 * scale).round().max(1.0) as u32,
    )
}

fn target_size(mode: FloatMode, edge: Option<DockEdge>, scale: f64) -> PhysicalSize<u32> {
    let logical = match mode {
        FloatMode::Compact => COMPACT_SIZE,
        FloatMode::Expanded => EXPANDED_SIZE,
        FloatMode::Docked => match edge {
            Some(DockEdge::Top) => DOCKED_TOP_SIZE,
            _ => DOCKED_SIDE_SIZE,
        },
    };
    scaled_size(logical, scale)
}

fn window(app: &AppHandle, name: &str) -> Result<WebviewWindow, String> {
    app.get_webview_window(name).ok_or_else(window_error)
}

fn emit_float_state(app: &AppHandle, payload: FloatStatePayload) {
    let _ = app.emit_to(FLOAT, "float-state", payload);
}

fn monitor_work_area(float: &WebviewWindow) -> Option<(PhysicalRect<i32, u32>, f64)> {
    let monitor = float
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| float.primary_monitor().ok().flatten())?;
    Some((*monitor.work_area(), monitor.scale_factor()))
}

fn clamp_i64(value: i64, min: i64, max: i64) -> i32 {
    value.clamp(min, max.max(min)) as i32
}

fn detect_edge(
    area: &PhysicalRect<i32, u32>,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    threshold: i32,
) -> Option<DockEdge> {
    let left_dist = i64::from(pos.x) - i64::from(area.position.x);
    let right_dist = (i64::from(area.position.x) + i64::from(area.size.width))
        - (i64::from(pos.x) + i64::from(size.width));
    let top_dist = i64::from(pos.y) - i64::from(area.position.y);
    let thresh = i64::from(threshold);
    if left_dist <= thresh {
        Some(DockEdge::Left)
    } else if right_dist <= thresh {
        Some(DockEdge::Right)
    } else if top_dist <= thresh {
        Some(DockEdge::Top)
    } else {
        None
    }
}

fn axis_center(pos: PhysicalPosition<i32>, size: PhysicalSize<u32>, edge: DockEdge) -> i32 {
    match edge {
        DockEdge::Left | DockEdge::Right => (i64::from(pos.y) + i64::from(size.height) / 2) as i32,
        DockEdge::Top => (i64::from(pos.x) + i64::from(size.width) / 2) as i32,
    }
}

fn compute_target_position(
    area: &PhysicalRect<i32, u32>,
    next_size: PhysicalSize<u32>,
    edge: Option<DockEdge>,
    dock_center: Option<i32>,
    anchor: Option<PhysicalPosition<i32>>,
    fallback_pos: PhysicalPosition<i32>,
) -> PhysicalPosition<i32> {
    let min_x = i64::from(area.position.x);
    let min_y = i64::from(area.position.y);
    let max_x = min_x + i64::from(area.size.width) - i64::from(next_size.width);
    let max_y = min_y + i64::from(area.size.height) - i64::from(next_size.height);

    match edge {
        Some(DockEdge::Left) => {
            let center_y = i64::from(dock_center.unwrap_or(fallback_pos.y));
            let y = clamp_i64(center_y - i64::from(next_size.height) / 2, min_y, max_y);
            PhysicalPosition::new(area.position.x, y)
        }
        Some(DockEdge::Right) => {
            let center_y = i64::from(dock_center.unwrap_or(fallback_pos.y));
            let y = clamp_i64(center_y - i64::from(next_size.height) / 2, min_y, max_y);
            PhysicalPosition::new(max_x.max(min_x) as i32, y)
        }
        Some(DockEdge::Top) => {
            let center_x = i64::from(dock_center.unwrap_or(fallback_pos.x));
            let x = clamp_i64(center_x - i64::from(next_size.width) / 2, min_x, max_x);
            PhysicalPosition::new(x, area.position.y)
        }
        None => {
            let base = anchor.unwrap_or(fallback_pos);
            let x = clamp_i64(i64::from(base.x), min_x, max_x);
            let y = clamp_i64(i64::from(base.y), min_y, max_y);
            PhysicalPosition::new(x, y)
        }
    }
}

fn apply_float_geometry(
    app: &AppHandle,
    float: &WebviewWindow,
    next_mode: FloatMode,
    edge: Option<DockEdge>,
) {
    let Some((area, scale)) = monitor_work_area(float) else {
        return;
    };
    let Ok(current_pos) = float.outer_position() else {
        return;
    };
    let Ok(current_size) = float.outer_size() else {
        return;
    };
    let next_size = target_size(next_mode, edge, scale);
    let state = app.state::<Desktop>();
    let (anchor, dock_center) = {
        let Ok(mut inner) = state.float_dock.inner.lock() else {
            return;
        };
        let center = match edge {
            Some(dock_edge) => {
                let c = inner
                    .dock_center
                    .unwrap_or_else(|| axis_center(current_pos, current_size, dock_edge));
                inner.dock_center = Some(c);
                Some(c)
            }
            None => None,
        };
        inner.suppress_move_until = Some(Instant::now() + SUPPRESS_MOVE_WINDOW);
        (inner.anchor, center)
    };

    state.float_dock.suppress_move.store(true, Ordering::SeqCst);
    let _ = float.set_size(next_size);
    // Read actual OS-enforced outer size (e.g. Win32 min width/height or DPI rounding)
    // before positioning so the docked edge aligns flush without drift.
    let actual_size = float.outer_size().unwrap_or(next_size);
    let next_pos =
        compute_target_position(&area, actual_size, edge, dock_center, anchor, current_pos);
    let _ = float.set_position(next_pos);
    state
        .float_dock
        .suppress_move
        .store(false, Ordering::SeqCst);

    if let Ok(mut inner) = state.float_dock.inner.lock() {
        inner.mode = next_mode;
        inner.edge = edge;
        inner.expected_pos = Some(next_pos);
        inner.suppress_move_until = Some(Instant::now() + SUPPRESS_MOVE_WINDOW);
        if edge.is_none() && next_mode == FloatMode::Compact {
            inner.anchor = Some(next_pos);
        }
    }
    emit_float_state(
        app,
        FloatStatePayload {
            mode: next_mode,
            edge,
        },
    );
}

fn cursor_near_window(
    app: &AppHandle,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    margin: i32,
) -> bool {
    let Ok(cursor) = app.cursor_position() else {
        return false;
    };
    let cx = cursor.x.round() as i64;
    let cy = cursor.y.round() as i64;
    let m = i64::from(margin);
    cx >= i64::from(pos.x) - m
        && cx <= i64::from(pos.x) + i64::from(size.width) + m
        && cy >= i64::from(pos.y) - m
        && cy <= i64::from(pos.y) + i64::from(size.height) + m
}

pub fn on_float_moved(app: &AppHandle) {
    let Some(state) = app.try_state::<Desktop>() else {
        return;
    };
    if state.float_dock.suppress_move.load(Ordering::SeqCst) {
        return;
    }
    let Ok(float) = window(app, FLOAT) else {
        return;
    };
    let pos = float.outer_position().ok();
    if let Ok(mut inner) = state.float_dock.inner.lock() {
        if inner
            .suppress_move_until
            .is_some_and(|until| Instant::now() < until)
        {
            return;
        }
        if let (Some(point), Some(expected)) = (pos, inner.expected_pos) {
            if point == expected {
                return;
            }
        }
        inner.last_moved_at = Some(Instant::now());
        inner.leave_since = None;
        if let Some(point) = pos {
            inner.anchor = Some(point);
        }
    };
}

pub fn start_dock_watcher(app: AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(WATCHER_TICK);
        let Some(desktop) = app.try_state::<Desktop>() else {
            return;
        };
        let Ok(float) = window(&app, FLOAT) else {
            continue;
        };
        if !float.is_visible().unwrap_or(false) {
            continue;
        }
        let Some((area, scale)) = monitor_work_area(&float) else {
            continue;
        };
        let Ok(pos) = float.outer_position() else {
            continue;
        };
        let Ok(size) = float.outer_size() else {
            continue;
        };

        // 1. After a user drag settles, detect whether the window should snap to an edge or undock.
        let settled_edge_update = {
            let Ok(mut inner) = desktop.float_dock.inner.lock() else {
                continue;
            };
            if let Some(moved_at) = inner.last_moved_at {
                if moved_at.elapsed() >= DRAG_SETTLE_DELAY {
                    inner.last_moved_at = None;
                    let threshold = (SNAP_THRESHOLD_LOGICAL * scale).round() as i32;
                    let detected = detect_edge(&area, pos, size, threshold);
                    let changed = detected != inner.edge;
                    inner.edge = detected;
                    match detected {
                        Some(dock_edge) => {
                            inner.dock_center = Some(axis_center(pos, size, dock_edge));
                        }
                        None => {
                            inner.dock_center = None;
                            inner.anchor = Some(pos);
                        }
                    }
                    Some((detected, changed))
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((detected_edge, changed)) = settled_edge_update {
            if changed {
                let state = app.state::<Desktop>();
                if let Ok(db) = state.db() {
                    if let Ok(mut saved) = settings::load(&db) {
                        saved.dock_edge = detected_edge.map(|e| e.as_str().to_owned());
                        saved.position = Some([pos.x, pos.y]);
                        let _ = settings::save(&db, &saved);
                    }
                };
            }
            if detected_edge.is_some() {
                apply_float_geometry(&app, &float, FloatMode::Expanded, detected_edge);
            } else if changed {
                apply_float_geometry(&app, &float, FloatMode::Compact, None);
            }
            continue;
        }

        // 2. Skip hover auto-collapse while user is actively dragging the window.
        let (mode, edge, frontend_active, moving) = {
            let Ok(inner) = desktop.float_dock.inner.lock() else {
                continue;
            };
            (
                inner.mode,
                inner.edge,
                inner.frontend_active,
                inner.last_moved_at.is_some(),
            )
        };
        if moving {
            continue;
        }

        let margin = if mode == FloatMode::Docked {
            (HOVER_MARGIN_LOGICAL * scale).round() as i32
        } else {
            (6.0 * scale).round() as i32
        };
        let near = cursor_near_window(&app, pos, size, margin);
        let want_expanded = near || frontend_active;

        if want_expanded {
            if let Ok(mut inner) = desktop.float_dock.inner.lock() {
                inner.leave_since = None;
            }
            if mode != FloatMode::Expanded {
                apply_float_geometry(&app, &float, FloatMode::Expanded, edge);
            }
        } else {
            let should_collapse = {
                let Ok(mut inner) = desktop.float_dock.inner.lock() else {
                    continue;
                };
                match inner.leave_since {
                    Some(since) => since.elapsed() >= COLLAPSE_DELAY,
                    None => {
                        inner.leave_since = Some(Instant::now());
                        false
                    }
                }
            };
            if should_collapse {
                let target_mode = if edge.is_some() {
                    FloatMode::Docked
                } else {
                    FloatMode::Compact
                };
                if mode != target_mode {
                    apply_float_geometry(&app, &float, target_mode, edge);
                }
            }
        }
    });
}

#[tauri::command]
pub fn set_float_active(app: AppHandle, state: State<'_, Desktop>, active: bool) {
    let expand_needed = {
        let Ok(mut inner) = state.float_dock.inner.lock() else {
            return;
        };
        inner.frontend_active = active;
        if active {
            inner.leave_since = None;
            if inner.mode != FloatMode::Expanded {
                Some(inner.edge)
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some(edge) = expand_needed {
        if let Ok(float) = window(&app, FLOAT) {
            if float.is_visible().unwrap_or(false) {
                apply_float_geometry(&app, &float, FloatMode::Expanded, edge);
            }
        }
    }
}

#[tauri::command]
pub fn get_float_state(state: State<'_, Desktop>) -> FloatStatePayload {
    state.float_dock.payload()
}

pub fn show_main(app: &AppHandle) -> Result<(), String> {
    let main = window(app, MAIN)?;
    main.unminimize().map_err(|_| window_error())?;
    main.show().map_err(|_| window_error())?;
    main.set_focus().map_err(|_| window_error())
}

pub fn show_inbox(app: &AppHandle) -> Result<(), String> {
    show_main(app)?;
    app.emit_to(MAIN, "show-inbox", ())
        .map_err(|_| window_error())
}

pub fn show_float(app: &AppHandle) -> Result<(), String> {
    let float = window(app, FLOAT)?;
    let (position, saved_edge) = {
        let state = app.state::<Desktop>();
        let db = state.db()?;
        let loaded = settings::load(&db)?;
        (loaded.position, loaded.dock_edge)
    };
    let edge = saved_edge.as_deref().and_then(DockEdge::from_str);
    let initial_mode = if edge.is_some() {
        FloatMode::Docked
    } else {
        FloatMode::Compact
    };
    let areas = float.available_monitors().map_err(|_| window_error())?;
    let scale = float
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| float.primary_monitor().ok().flatten())
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let size = target_size(initial_mode, edge, scale);

    let state = app.state::<Desktop>();
    state.float_dock.suppress_move.store(true, Ordering::SeqCst);
    let _ = float.set_size(size);

    let saved = position.map(|[x, y]| PhysicalPosition::new(x, y));
    if let Some(point) =
        saved.filter(|point| areas.iter().any(|m| fits(m.work_area(), size, *point)))
    {
        float.set_position(point).map_err(|_| window_error())?;
        if let Ok(mut inner) = state.float_dock.inner.lock() {
            inner.anchor = Some(point);
            inner.edge = edge;
            inner.mode = initial_mode;
            inner.dock_center = edge.map(|e| axis_center(point, size, e));
            inner.expected_pos = Some(point);
            inner.suppress_move_until = Some(Instant::now() + SUPPRESS_MOVE_WINDOW);
        }
    } else if let Some(primary) = float.primary_monitor().map_err(|_| window_error())? {
        let area = primary.work_area();
        let x = area
            .position
            .x
            .saturating_add(area.size.width.saturating_sub(size.width + 24) as i32);
        let y = area
            .position
            .y
            .saturating_add(area.size.height.saturating_sub(size.height + 24) as i32);
        let point = PhysicalPosition::new(x, y);
        float.set_position(point).map_err(|_| window_error())?;
        if let Ok(mut inner) = state.float_dock.inner.lock() {
            inner.anchor = Some(point);
            inner.edge = None;
            inner.mode = FloatMode::Compact;
            inner.dock_center = None;
            inner.expected_pos = Some(point);
            inner.suppress_move_until = Some(Instant::now() + SUPPRESS_MOVE_WINDOW);
        }
    }
    state
        .float_dock
        .suppress_move
        .store(false, Ordering::SeqCst);
    float.show().map_err(|_| window_error())?;
    emit_float_state(app, state.float_dock.payload());
    Ok(())
}

fn fits(
    area: &PhysicalRect<i32, u32>,
    size: PhysicalSize<u32>,
    point: PhysicalPosition<i32>,
) -> bool {
    let x = i64::from(point.x) - i64::from(area.position.x);
    let y = i64::from(point.y) - i64::from(area.position.y);
    x >= 0
        && y >= 0
        && x + i64::from(size.width) <= i64::from(area.size.width)
        && y + i64::from(size.height) <= i64::from(area.size.height)
}

pub fn remember_float_position(app: &AppHandle) -> Result<(), String> {
    let float = window(app, FLOAT)?;
    if float.is_visible().map_err(|_| window_error())? {
        let position = float.outer_position().map_err(|_| window_error())?;
        let state = app.state::<Desktop>();
        let edge = state
            .float_dock
            .inner
            .lock()
            .ok()
            .and_then(|inner| inner.edge);
        let db = state.db()?;
        let mut current = settings::load(&db)?;
        current.position = Some([position.x, position.y]);
        current.dock_edge = edge.map(|e| e.as_str().to_owned());
        settings::save(&db, &current)?;
    }
    Ok(())
}

pub fn hide(app: &AppHandle, name: &str) -> Result<(), String> {
    if name == FLOAT {
        report(remember_float_position(app));
    }
    window(app, name)?.hide().map_err(|_| window_error())
}

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开收件箱", true, None::<&str>)?;
    let toggle = MenuItem::with_id(
        app,
        "toggle-float",
        "显示／隐藏悬浮卡片",
        true,
        None::<&str>,
    )?;
    let exit = MenuItem::with_id(app, "exit", "退出知枝采集", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &toggle, &exit])?;
    let mut tray = TrayIconBuilder::new().menu(&menu).tooltip("知枝采集");
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| {
        report(match event.id.as_ref() {
            "open" => show_inbox(app),
            "toggle-float" => window(app, FLOAT).and_then(|float| {
                if float.is_visible().map_err(|_| window_error())? {
                    hide(app, FLOAT)
                } else {
                    show_float(app)
                }
            }),
            "exit" => {
                app.exit(0);
                Ok(())
            }
            _ => Ok(()),
        });
    })
    .build(app)?;
    Ok(())
}

pub fn report(result: Result<(), String>) {
    if let Err(message) = result {
        eprintln!("{message}");
    }
}

fn window_error() -> String {
    "无法操作采集器窗口。".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_float_inside_negative_coordinate_monitor() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(-800, 0),
            size: PhysicalSize::new(800, 600),
        };
        let size = PhysicalSize::new(144, 42);
        assert!(fits(&area, size, PhysicalPosition::new(-790, 2)));
        assert!(!fits(&area, size, PhysicalPosition::new(-801, 2)));
        assert!(!fits(&area, size, PhysicalPosition::new(-100, 2)));
    }

    #[test]
    fn detects_left_right_top_and_undocked_edges() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(1920, 1080),
        };
        let size = PhysicalSize::new(144, 42);
        assert_eq!(
            detect_edge(&area, PhysicalPosition::new(12, 300), size, 20),
            Some(DockEdge::Left)
        );
        assert_eq!(
            detect_edge(&area, PhysicalPosition::new(1766, 300), size, 20),
            Some(DockEdge::Right)
        );
        assert_eq!(
            detect_edge(&area, PhysicalPosition::new(500, 10), size, 20),
            Some(DockEdge::Top)
        );
        assert_eq!(
            detect_edge(&area, PhysicalPosition::new(500, 300), size, 20),
            None
        );
    }

    #[test]
    fn expands_inward_from_docked_edge_without_leaving_work_area() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(1920, 1080),
        };
        let expanded = PhysicalSize::new(244, 132);
        let right_pos = compute_target_position(
            &area,
            expanded,
            Some(DockEdge::Right),
            Some(430),
            None,
            PhysicalPosition::new(1910, 400),
        );
        assert_eq!(right_pos.x, 1920 - 244);
        assert_eq!(right_pos.y, 430 - 66);
        assert!(fits(&area, expanded, right_pos));

        let left_pos = compute_target_position(
            &area,
            expanded,
            Some(DockEdge::Left),
            Some(40),
            None,
            PhysicalPosition::new(0, 10),
        );
        assert_eq!(left_pos.x, 0);
        assert_eq!(left_pos.y, 0);
        assert!(fits(&area, expanded, left_pos));
    }

    #[test]
    fn repeated_top_and_right_dock_cycles_never_drift_even_with_os_min_size() {
        let area = PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(1920, 1080),
        };
        // Simulate Windows clamping small docked windows to a larger actual OS size.
        let docked_top_actual = PhysicalSize::new(136, 39);
        let expanded = PhysicalSize::new(244, 132);
        let top_center = Some(600);
        let p1 = compute_target_position(
            &area,
            docked_top_actual,
            Some(DockEdge::Top),
            top_center,
            None,
            PhysicalPosition::new(0, 0),
        );
        let p2 =
            compute_target_position(&area, expanded, Some(DockEdge::Top), top_center, None, p1);
        let p3 = compute_target_position(
            &area,
            docked_top_actual,
            Some(DockEdge::Top),
            top_center,
            None,
            p2,
        );
        assert_eq!(p1, p3);
        assert_eq!(p1.y, 0);
        assert_eq!(p2.y, 0);

        let docked_right_actual = PhysicalSize::new(136, 60);
        let right_center = Some(500);
        let r1 = compute_target_position(
            &area,
            docked_right_actual,
            Some(DockEdge::Right),
            right_center,
            None,
            PhysicalPosition::new(0, 0),
        );
        let r2 = compute_target_position(
            &area,
            expanded,
            Some(DockEdge::Right),
            right_center,
            None,
            r1,
        );
        let r3 = compute_target_position(
            &area,
            docked_right_actual,
            Some(DockEdge::Right),
            right_center,
            None,
            r2,
        );
        assert_eq!(r1, r3);
        assert_eq!(r1.x, 1920 - 136);
        assert_eq!(r2.x, 1920 - 244);
    }
}
