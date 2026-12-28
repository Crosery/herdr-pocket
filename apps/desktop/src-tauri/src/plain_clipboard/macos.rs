//! The only module allowed to touch the macOS pasteboard.
//! A non-Send marker is required for every entry, including reads and delayed restores.
use dispatch2::DispatchQueue;
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::ProtocolObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL, NSPasteboardTypeString,
    NSPasteboardWriting,
};
use objc2_foundation::{NSArray, NSData, NSString};
use std::path::PathBuf;

pub(crate) struct Lane(MainThreadMarker);

/// Do not block a runtime worker waiting for the window loop. Commands already on main
/// run inline, including re-entry from an AppKit callback.
pub(crate) async fn perform<T: Send + 'static>(
    op: impl FnOnce(Lane) -> T + Send + 'static,
) -> Result<T, String> {
    if let Some(mtm) = MainThreadMarker::new() {
        return Ok(autoreleasepool(|_| op(Lane(mtm))));
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    DispatchQueue::main().exec_async(move || {
        if !tx.is_closed() {
            if let Some(mtm) = MainThreadMarker::new() {
                let _ = tx.send(autoreleasepool(|_| op(Lane(mtm))));
            }
        }
    });
    rx.await
        .map_err(|_| "clipboard main queue unavailable".to_owned())
}

/// Synchronous adapter for the legacy voice worker, including in-place execution on main.
#[allow(dead_code)]
pub(crate) fn with_main<T: Send>(op: impl FnOnce(Lane) -> T + Send) -> T {
    dispatch2::run_on_main(|mtm| autoreleasepool(|_| op(Lane(mtm))))
}

pub(crate) fn copy_link(mtm: MainThreadMarker, text: &str) {
    if !text.is_empty() {
        super::LATEST_GEN.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Lane(mtm).set_text(text);
    }
}

pub(crate) fn drag_item(_mtm: MainThreadMarker, url: &NSString) -> Retained<NSPasteboardItem> {
    let item = NSPasteboardItem::new();
    if !item.setString_forType(url, &NSString::from_str("public.file-url")) {
        let _ = unsafe { item.setString_forType(url, NSPasteboardTypeFileURL) };
    }
    item
}

impl Lane {
    fn general(&self) -> Retained<NSPasteboard> {
        let Self(_mtm) = self;
        NSPasteboard::generalPasteboard()
    }

    pub(crate) fn set_text(&self, text: &str) -> Option<isize> {
        // The public string pasteboard type is UTF-8. The input has already been
        // validated. Avoid expanding large selections to UTF-16 on the event loop.
        let bytes = NSData::with_bytes(text.as_bytes());
        let pb = self.general();
        pb.clearContents();
        let ok = unsafe { pb.setData_forType(Some(&bytes), NSPasteboardTypeString) };
        ok.then(|| pb.changeCount())
    }

    #[allow(deprecated)]
    pub(crate) fn drag_paths(&self) -> Vec<PathBuf> {
        use objc2_app_kit::NSFilenamesPboardType;
        use objc2_foundation::{ns_string, NSURL};
        let pb = NSPasteboard::pasteboardWithName(ns_string!("Apple CFPasteboard drag"));
        let mut candidates: Vec<PathBuf> = Vec::new();

        let url_to_path = |raw: &str| -> Option<PathBuf> {
            let trimmed = raw.trim().trim_end_matches('\0').trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.starts_with("file://") {
                let ns = NSString::from_str(trimmed);
                if let Some(nsurl) = NSURL::URLWithString(&ns) {
                    if nsurl.isFileURL() {
                        if let Some(resolved) = nsurl.filePathURL().and_then(|u| u.to_file_path()) {
                            return Some(resolved);
                        }
                        if let Some(resolved) = nsurl.to_file_path() {
                            return Some(resolved);
                        }
                    }
                }
            }
            crate::drag_paths::decode_file_url_to_path(trimmed)
        };

        let file_url_type = unsafe { NSPasteboardTypeFileURL };
        let public_file_url = ns_string!("public.file-url");
        let filenames_type = unsafe { NSFilenamesPboardType };

        if let Some(items) = pb.pasteboardItems() {
            for item in items.iter() {
                let mut got_from_item = false;
                for ty in [file_url_type, public_file_url] {
                    if let Some(s) = item.stringForType(ty) {
                        if let Some(p) = url_to_path(&s.to_string()) {
                            candidates.push(p);
                            got_from_item = true;
                            break;
                        }
                    }
                    if let Some(data) = item.dataForType(ty) {
                        let s = String::from_utf8_lossy(&data.to_vec()).into_owned();
                        if let Some(p) = url_to_path(&s) {
                            candidates.push(p);
                            got_from_item = true;
                            break;
                        }
                    }
                }
                if !got_from_item {
                    if let Some(plist) = item.propertyListForType(filenames_type) {
                        if let Some(s) = plist.downcast_ref::<NSString>() {
                            if let Some(p) =
                                crate::drag_paths::decode_file_url_to_path(&s.to_string())
                            {
                                candidates.push(p);
                            }
                        } else if let Some(arr) = plist.downcast_ref::<NSArray>() {
                            for elem in arr.iter() {
                                if let Some(s) = elem.downcast_ref::<NSString>() {
                                    if let Some(p) =
                                        crate::drag_paths::decode_file_url_to_path(&s.to_string())
                                    {
                                        candidates.push(p);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(plist) = pb.propertyListForType(filenames_type) {
            if let Some(arr) = plist.downcast_ref::<NSArray>() {
                for elem in arr.iter() {
                    if let Some(s) = elem.downcast_ref::<NSString>() {
                        if let Some(p) = crate::drag_paths::decode_file_url_to_path(&s.to_string())
                        {
                            candidates.push(p);
                        }
                    }
                }
            } else if let Some(s) = plist.downcast_ref::<NSString>() {
                if let Some(p) = crate::drag_paths::decode_file_url_to_path(&s.to_string()) {
                    candidates.push(p);
                }
            }
        }

        candidates
    }
}

pub(crate) type Snapshot = Vec<Vec<(String, Vec<u8>)>>;

#[allow(dead_code)]
impl Lane {
    pub(crate) fn replace_for_paste(&self, text: &str) -> Option<(Snapshot, isize)> {
        let pb = self.general();
        let owner = pb.changeCount();
        let saved = self.snapshot(&pb);
        if pb.changeCount() != owner {
            return None;
        }
        self.set_text(text).map(|generation| (saved, generation))
    }

    fn snapshot(&self, pb: &NSPasteboard) -> Snapshot {
        let mut out = Vec::new();
        let mut total = 0usize;
        if let Some(items) = pb.pasteboardItems() {
            for item in items.iter() {
                let mut entry = Vec::new();
                for t in item.types().iter() {
                    if let Some(data) = item.dataForType(&t) {
                        let bytes = data.to_vec();
                        total += bytes.len();
                        // Very large clipboards (videos, huge images) are not worth holding twice.
                        if total > 64 * 1024 * 1024 {
                            return Vec::new();
                        }
                        entry.push((t.to_string(), bytes));
                    }
                }
                if !entry.is_empty() {
                    out.push(entry);
                }
            }
        }
        out
    }

    pub(crate) fn still_ours(&self, generation: isize) -> bool {
        self.general().changeCount() == generation
    }

    pub(crate) fn restore_if_current(&self, saved: Snapshot, generation: isize) {
        let pb = self.general();
        // Build the objects first. Recheck ownership immediately before clearing; never
        // schedule the check and restore as separate main-queue jobs.
        let mut items: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = Vec::new();
        for entry in saved {
            let item = NSPasteboardItem::new();
            for (t, bytes) in entry {
                let data = NSData::with_bytes(&bytes);
                let ty = NSString::from_str(&t);
                item.setData_forType(&data, &ty);
            }
            items.push(ProtocolObject::from_retained(item));
        }
        let array = NSArray::from_retained_slice(&items);
        if pb.changeCount() == generation {
            pb.clearContents();
            if !items.is_empty() {
                pb.writeObjects(&array);
            }
        }
    }
}
