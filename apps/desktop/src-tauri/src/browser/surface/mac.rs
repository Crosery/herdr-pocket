use super::*;
use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_foundation::{
    ns_string, NSKeyValueObservingOptions, NSObjectNSKeyValueObserverRegistration, NSPoint, NSRect,
    NSSize, NSString,
};
use objc2_web_kit::{WKFullscreenState, WKWebView};

pub(super) fn with_panel(
    w: &Webview,
    id: &str,
    f: impl FnOnce(&WKWebView, &str) + Send + 'static,
) -> Result<(), String> {
    let id = id.to_owned();
    w.with_webview(move |platform| {
        // SAFETY: Tauri dispatches this closure on the main thread. The WKWebView
        // borrow cannot escape the lifetime of the platform view.
        if let Some(wk) = unsafe { (platform.inner() as *const WKWebView).as_ref() } {
            f(wk, &id);
        }
    })
    .map_err(|e| e.to_string())
}

pub(in crate::browser) fn fullscreen(wk: &WKWebView) -> bool {
    // WKFullscreenState is available from macOS 13. Treat both transitions
    // as fullscreen: WebKit has already moved the view by the entering event.
    wk.respondsToSelector(sel!(fullscreenState))
        && unsafe { wk.fullscreenState() != WKFullscreenState::NotInFullscreen }
}

pub(super) fn layout(wk: &WKWebView, id: &str, rect: Option<Rect>, visible: Option<bool>) {
    let blocked = fullscreen(wk);
    let Some(next) = update(id, |s| s.layout(blocked, rect, visible)).flatten() else {
        invalidate_panel_bounds(id);
        return;
    };
    if let Some(rect) = next.rect {
        apply_frame(wk, id, rect);
    }
    if wk.isHidden() == next.visible {
        wk.setHidden(!next.visible);
    }
}

/// Apply position and size atomically without implicit animation during resize.
fn apply_frame(wk: &WKWebView, id: &str, rect: Rect) {
    let Some(superview) = (unsafe { wk.superview() }) else {
        invalidate_panel_bounds(id);
        return;
    };
    let is_flipped = superview.isFlipped();
    let parent_h = if is_flipped {
        0.0
    } else {
        superview.bounds().size.height
    };
    if !should_apply_panel_bounds_update(id, rect, parent_h) {
        return;
    }
    let y = if is_flipped {
        rect.y
    } else {
        parent_h - rect.y - rect.height
    };
    let frame = NSRect::new(
        NSPoint::new(rect.x, y),
        NSSize::new(rect.width, rect.height),
    );
    unsafe {
        if let Some(tx_cls) = AnyClass::get(c"CATransaction") {
            let _: () = msg_send![tx_cls, begin];
            let _: () = msg_send![tx_cls, setDisableActions: true];
            wk.setFrame(frame);
            let _: () = msg_send![tx_cls, commit];
        } else {
            wk.setFrame(frame);
        }
        let layer: *mut AnyObject = msg_send![wk, layer];
        if !layer.is_null() {
            let _: () = msg_send![layer, removeAllAnimations];
        }
    }
    record_panel_bounds(id, rect, parent_h);
}

pub(super) fn sync_zoom(wk: &WKWebView, app: &AppHandle, id: &str, factor: Option<f64>) {
    let blocked = fullscreen(wk);
    let Some((zoom, reset_pinch)) = update(id, |s| s.zoom_plan(blocked, factor)).flatten() else {
        return;
    };
    unsafe {
        if reset_pinch && wk.magnification() != 1.0 {
            wk.setMagnification(1.0);
        }
        if wk.pageZoom() != zoom {
            wk.setPageZoom(zoom);
        }
    }
    publish_zoom(wk, app, id);
}

fn publish_zoom(wk: &WKWebView, app: &AppHandle, id: &str) {
    let raw = unsafe { wk.magnification() };
    let Some((bounded, zoom)) = update(id, |s| (s.pinch(raw), s.effective_zoom)) else {
        return;
    };
    // Never hold panel_states while invoking a setter: KVO can reenter synchronously.
    if raw != bounded {
        unsafe { wk.setMagnification(bounded) };
        return;
    }
    emit(app, id, "zoom", json!({ "zoom": zoom }));
}

pub(in crate::browser) struct ObserverState {
    wk: Weak<WKWebView>,
    app: AppHandle,
    id: String,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "HerdrPocketBrowserSurfaceObserver"]
    #[ivars = ObserverState]
    pub(in crate::browser) struct Observer;
    unsafe impl NSObjectProtocol for Observer {}

    impl Observer {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn changed(&self, key: &NSString, wk: &WKWebView, _change: &AnyObject, _context: *mut std::ffi::c_void) {
            let ObserverState { app, id, .. } = self.ivars();
            if key.isEqualToString(ns_string!("fullscreenState")) {
                invalidate_panel_bounds(id);
                if !fullscreen(wk) {
                    layout(wk, id, None, None);
                    sync_zoom(wk, app, id, None);
                }
            } else if !fullscreen(wk) {
                publish_zoom(wk, app, id);
            }
        }
    }
);

/// Retained by the isolated guest handler. The weak view avoids a cycle through
/// its WKUserContentController; closing the panel tears down both observations.
pub(in crate::browser) fn observe(
    mtm: MainThreadMarker,
    wk: &WKWebView,
    app: &AppHandle,
    id: &str,
) -> Retained<Observer> {
    let this = Observer::alloc(mtm).set_ivars(ObserverState {
        wk: Weak::new(wk),
        app: app.clone(),
        id: id.to_owned(),
    });
    let observer: Retained<Observer> = unsafe { msg_send![super(this), init] };
    unsafe {
        wk.setAllowsMagnification(true);
        wk.setAllowsBackForwardNavigationGestures(true);
        for key in observed_keys(wk) {
            wk.addObserver_forKeyPath_options_context(
                &observer,
                key,
                NSKeyValueObservingOptions::New,
                std::ptr::null_mut(),
            );
        }
    }
    observer
}

fn observed_keys(wk: &WKWebView) -> impl Iterator<Item = &'static NSString> {
    std::iter::once(ns_string!("magnification")).chain(
        wk.respondsToSelector(sel!(fullscreenState))
            .then(|| ns_string!("fullscreenState")),
    )
}

impl Drop for Observer {
    fn drop(&mut self) {
        if let Some(wk) = self.ivars().wk.load() {
            for key in observed_keys(&wk) {
                unsafe { wk.removeObserver_forKeyPath(self, key) };
            }
        }
    }
}
