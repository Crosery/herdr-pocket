//! Compile-time isolation guard for local trial desktop builds (`POCKET_TRIAL_ISOLATED=1`).
//!
//! Baked directly into the binary via `option_env!` so double-clicking a local trial `.app`
//! from Finder NEVER depends on shell environment variables and NEVER reads or modifies real
//! user config/state directories (`~/.config/herdr-pocket`, `~/.local/state/herdr-pocket`,
//! `~/.local/share/herdr-pocket`). Normal production builds leave `POCKET_TRIAL_ISOLATED` unset.

use std::path::PathBuf;

pub const fn is_trial_isolated() -> bool {
    match option_env!("POCKET_TRIAL_ISOLATED") {
        Some(v) => matches!(v.as_bytes(), b"1" | b"true"),
        None => false,
    }
}

pub fn trial_root_dir() -> PathBuf {
    let tag = option_env!("POCKET_TRIAL_TAG").unwrap_or("local");
    std::env::temp_dir().join(format!("atmamis-trial-state-{tag}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trial_root_stays_inside_temp_dir() {
        let root = trial_root_dir();
        assert!(root.starts_with(std::env::temp_dir()));
        assert!(root
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("atmamis-trial-state-")));
    }
}
