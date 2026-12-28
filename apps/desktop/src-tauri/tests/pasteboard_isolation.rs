//! AppKit actor boundary. Covers inactive modules too, independently of the CI host OS.
use std::path::Path;

fn scan_tree(dir: &Path, root: &Path, leaks: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let file = entry.unwrap();
        let path = file.path();
        if file.file_type().unwrap().is_dir() {
            scan_tree(&path, root, leaks);
            continue;
        }
        if path.extension().is_none_or(|ext| ext != "rs")
            || path == root.join("plain_clipboard/macos.rs")
        {
            continue;
        }
        for (line, body) in std::fs::read_to_string(&path).unwrap().lines().enumerate() {
            if body.trim_start().starts_with("//") {
                continue;
            }
            if ["NSPasteboard", "generalPasteboard", "pasteboardWithName"]
                .iter()
                .any(|selector| body.contains(selector))
            {
                leaks.push(format!(
                    "{}:{}",
                    path.strip_prefix(root).unwrap().display(),
                    line + 1
                ));
            }
        }
    }
}

#[test]
fn only_the_main_thread_lane_may_touch_the_platform_pasteboard() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut leaks = Vec::new();
    scan_tree(&root, &root, &mut leaks);
    assert!(
        leaks.is_empty(),
        "unscoped AppKit clipboard access: {leaks:?}"
    );
}
