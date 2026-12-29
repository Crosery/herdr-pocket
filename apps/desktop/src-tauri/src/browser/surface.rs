//! Child browser presentation state. WebKit owns the view (and its frame) from
//! the beginning of element fullscreen until the original superview is restored.
use super::*;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
pub(super) use mac::{fullscreen, observe, Observer};

#[derive(Debug, Clone, Copy)]
pub(super) struct Presentation {
    /// Page zoom survives navigation. Magnification is WebKit's transient,
    /// non-reflowing pinch and must never be multiplied into a reload.
    page_zoom: f64,
    effective_zoom: f64,
    #[cfg(any(target_os = "macos", test))]
    reset_pinch: bool,
    #[cfg(any(target_os = "macos", test))]
    rect: Option<Rect>,
    #[cfg(any(target_os = "macos", test))]
    visible: bool,
}

impl Default for Presentation {
    fn default() -> Self {
        Self {
            page_zoom: 1.0,
            effective_zoom: 1.0,
            #[cfg(any(target_os = "macos", test))]
            reset_pinch: false,
            #[cfg(any(target_os = "macos", test))]
            rect: None,
            #[cfg(any(target_os = "macos", test))]
            visible: true,
        }
    }
}

impl Presentation {
    fn set_zoom(&mut self, factor: f64) {
        self.page_zoom = clamp_zoom_factor(factor);
        self.effective_zoom = self.page_zoom;
    }

    // A user command during fullscreen is deferred, not dropped. Replay both
    // page zoom and its one-shot pinch reset after WebKit returns the view.
    #[cfg(any(target_os = "macos", test))]
    fn zoom_plan(&mut self, fullscreen: bool, factor: Option<f64>) -> Option<(f64, bool)> {
        if let Some(factor) = factor {
            self.set_zoom(factor);
            self.reset_pinch = true;
        }
        (!fullscreen).then(|| (self.page_zoom, std::mem::take(&mut self.reset_pinch)))
    }

    #[cfg(any(target_os = "macos", test))]
    fn pinch(&mut self, magnification: f64) -> f64 {
        let bounded = if magnification.is_finite() {
            magnification.clamp(
                MIN_ZOOM_FACTOR / self.page_zoom,
                MAX_ZOOM_FACTOR / self.page_zoom,
            )
        } else {
            1.0
        };
        self.effective_zoom = clamp_zoom_factor(self.page_zoom * bounded);
        bounded
    }

    /// Keep only the latest host layout, including visibility requests made
    /// while a dialog, tab switch or resize coincides with video fullscreen.
    #[cfg(any(target_os = "macos", test))]
    fn layout(
        &mut self,
        fullscreen: bool,
        rect: Option<Rect>,
        visible: Option<bool>,
    ) -> Option<Self> {
        if let Some(rect) = rect {
            self.rect = Some(rect);
        }
        if let Some(visible) = visible {
            self.visible = visible;
        }
        (!fullscreen).then_some(*self)
    }
}

fn update<T>(id: &str, f: impl FnOnce(&mut Presentation) -> T) -> Option<T> {
    let mut states = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    states.get_mut(id).map(|panel| f(&mut panel.surface))
}

pub(super) fn effective_zoom(id: &str) -> f64 {
    update(id, |s| s.effective_zoom).unwrap_or(1.0)
}

/// `None` replays the panel's last successful zoom, not the UI's possibly
/// stale percentage. A user command also resets any independent native pinch.
pub(super) fn apply_zoom(w: &Webview, id: &str, factor: Option<f64>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app = w.app_handle().clone();
        mac::with_panel(w, id, move |wk, id| {
            mac::sync_zoom(wk, &app, id, factor);
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let zoom = factor.unwrap_or_else(|| effective_zoom(id));
        w.set_zoom(zoom).map_err(|e| e.to_string())?;
        update(id, |s| s.set_zoom(zoom));
        Ok(())
    }
}

pub(super) fn set_panel_visible(w: &Webview, id: &str, visible: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::with_panel(w, id, move |wk, id| {
            mac::layout(wk, id, None, Some(visible));
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = id;
        if visible { w.show() } else { w.hide() }.map_err(|e| e.to_string())
    }
}

pub(super) fn apply_panel_bounds_atomic(
    _app: &AppHandle,
    id: &str,
    w: &Webview,
    rect: Rect,
) -> Result<(), String> {
    let rect = clamp_rect_logical(rect);
    #[cfg(target_os = "macos")]
    {
        // No unguarded set_position / set_size fallback on dispatch failure:
        // only the main-thread closure can tell which window owns the view.
        mac::with_panel(w, id, move |wk, id| {
            mac::layout(wk, id, Some(rect), None);
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !should_apply_panel_bounds_update(id, rect, 0.0) {
            return Ok(());
        }
        let (pos, size) = clamp(rect);
        w.set_position(pos).map_err(|e| e.to_string())?;
        w.set_size(size).map_err(|e| e.to_string())?;
        record_panel_bounds(id, rect, 0.0);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
