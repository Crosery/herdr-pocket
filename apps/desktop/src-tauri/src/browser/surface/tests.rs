use super::*;

#[test]
fn fullscreen_defers_even_hide_and_replays_only_latest_host_layout() {
    let mut surface = Presentation::default();
    let original = Rect {
        x: 0.0,
        y: 0.0,
        width: DEFAULT_OPEN_WIDTH_PT,
        height: DEFAULT_OPEN_HEIGHT_PT,
    };
    let resized = Rect {
        width: original.width / 2.0,
        ..original
    };
    let initial = surface.layout(false, Some(original), None).unwrap();
    assert!(initial.visible);
    // Entering, playing, exiting: no request is allowed to mutate the fullscreen view.
    assert!(surface.layout(true, None, Some(false)).is_none());
    assert!(surface.layout(true, Some(resized), None).is_none());
    assert!(surface.layout(true, None, Some(true)).is_none());
    let restored = surface.layout(false, None, None).unwrap();
    assert!(restored.visible);
    assert_eq!(restored.rect.unwrap().width, resized.width);

    // Switching away must not cause the panel to cover a different tab on exit.
    assert!(surface.layout(true, None, Some(false)).is_none());
    assert!(!surface.layout(false, None, None).unwrap().visible);
}

#[test]
fn pinch_and_toolbar_zoom_have_distinct_lifetimes_and_a_shared_limit() {
    let mut surface = Presentation::default();
    let page = 1.25;
    surface.set_zoom(page);
    for pinch in [0.0, 0.5, 1.0, 1.5, MAX_ZOOM_FACTOR, f64::MAX, f64::NAN] {
        let bounded = surface.pinch(pinch);
        assert_eq!(surface.page_zoom, page, "a reload must not compound pinch");
        assert!((MIN_ZOOM_FACTOR..=MAX_ZOOM_FACTOR).contains(&surface.effective_zoom));
        assert_eq!(surface.effective_zoom, page * bounded);
    }
    surface.pinch(1.5);
    assert_eq!(surface.effective_zoom, page * 1.5);
    surface.set_zoom(1.0);
    assert_eq!((surface.page_zoom, surface.effective_zoom), (1.0, 1.0));
}

#[test]
fn zoom_belongs_to_the_live_panel_not_a_global_or_recycled_id() {
    let first = "zoom-regression:first";
    let second = "zoom-regression:second";
    for id in [first, second] {
        ensure_panel_token(id);
    }
    update(first, |s| s.set_zoom(MAX_ZOOM_FACTOR));
    assert_eq!(effective_zoom(first), MAX_ZOOM_FACTOR);
    assert_eq!(effective_zoom(second), 1.0);
    remove_panel_state(first);
    assert!(update(first, |s| s.set_zoom(MIN_ZOOM_FACTOR)).is_none());
    ensure_panel_token(first);
    assert_eq!(effective_zoom(first), 1.0);
    for id in [first, second] {
        remove_panel_state(id);
    }
}

#[test]
fn fullscreen_queues_reset_once_without_discarding_zoom_on_reload() {
    let mut surface = Presentation::default();
    surface.pinch(1.5);
    assert!(surface.zoom_plan(true, Some(1.0)).is_none());
    assert!(surface.zoom_plan(true, Some(1.25)).is_none());
    assert!(surface.zoom_plan(true, None).is_none());
    assert_eq!(surface.zoom_plan(false, None), Some((1.25, true)));
    assert_eq!(surface.zoom_plan(false, None), Some((1.25, false)));
}
