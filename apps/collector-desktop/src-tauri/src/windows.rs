use crate::{settings, Desktop};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, WebviewWindow,
};

const MAIN: &str = "main";
const FLOAT: &str = "capture";

fn window(app: &AppHandle, name: &str) -> Result<WebviewWindow, String> {
    app.get_webview_window(name).ok_or_else(window_error)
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
    let position = settings::load(&*app.state::<Desktop>().db()?)?.position;
    let size = float.outer_size().map_err(|_| window_error())?;
    let areas = float.available_monitors().map_err(|_| window_error())?;
    let current = float.outer_position().map_err(|_| window_error())?;
    let saved = position.map(|[x, y]| PhysicalPosition::new(x, y));
    if let Some(point) =
        saved.filter(|point| areas.iter().any(|m| fits(m.work_area(), size, *point)))
    {
        if current != point {
            float.set_position(point).map_err(|_| window_error())?;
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
        float
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|_| window_error())?;
    }
    float.show().map_err(|_| window_error())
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
        let db = state.db()?;
        let mut current = settings::load(&db)?;
        current.position = Some([position.x, position.y]);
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
        let size = PhysicalSize::new(344, 238);
        assert!(fits(&area, size, PhysicalPosition::new(-790, 2)));
        assert!(!fits(&area, size, PhysicalPosition::new(-200, 2)));
    }
}
