//! Linux WebKit2GTK & glibc allocator environment tuning and legacy wrapper diagnostics.
//!
//! Pure, cross-platform-testable helpers shared between early process startup (`main.rs`),
//! resource telemetry/Settings warnings (`resources.rs`), and diagnostic bundles (`diagnostics.rs`).

use serde::Serialize;

/// glibc dynamic mmap threshold env var (overrides automatic threshold growth).
pub const ENV_MALLOC_MMAP_THRESHOLD: &str = "MALLOC_MMAP_THRESHOLD_";
/// Primary opt-out escape hatch preventing Atmamis from setting a default `MALLOC_MMAP_THRESHOLD_`.
pub const ENV_ATMAMIS_DISABLE_LINUX_MALLOC_TUNE: &str = "ATMAMIS_DISABLE_LINUX_MALLOC_TUNE";
/// Legacy opt-out escape hatch preventing Atmamis from setting a default `MALLOC_MMAP_THRESHOLD_`.
pub const ENV_DISABLE_LINUX_MALLOC_TUNE: &str = "HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE";
/// Legacy WebKitGTK env var that forces software compositing (full CPU rasterization).
pub const ENV_WEBKIT_DISABLE_COMPOSITING_MODE: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
/// Targeted WebKitGTK env var that disables DMABUF renderer while preserving GPU compositing.
pub const ENV_WEBKIT_DISABLE_DMABUF_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
/// glibc heap trim threshold env var.
pub const ENV_MALLOC_TRIM_THRESHOLD: &str = "MALLOC_TRIM_THRESHOLD_";
/// Dynamic linker preload env var.
pub const ENV_LD_PRELOAD: &str = "LD_PRELOAD";

/// Default Linux glibc `MALLOC_MMAP_THRESHOLD_` (1 MiB = 1,048,576 bytes).
///
/// Rationale (Issues #40 & #98):
/// - Issue #40 previously set 64 KiB (`65536`) so freed multi-megabyte WebKit buffers return via
///   `munmap` rather than growing glibc ptmalloc2 `[heap]` toward ~2 GiB.
/// - Issue #98 profiling revealed that 64 KiB forces 64 KiB–1 MiB WebKit2GTK Cairo frame/tile
///   buffers through `mmap`/`munmap` on every animation tick, driving 130k–140k minor page
///   faults/sec and pegging one CPU core at 96–110% while ChatUI is in working state.
/// - Raising the default to 1 MiB keeps hot Cairo tile/frame buffers inside the ptmalloc2 heap
///   arena (eliminating the minor page-fault storm) while still returning multi-megabyte
///   allocations directly to the OS via `munmap`.
pub const LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES: u64 = 1024 * 1024;

/// Legacy Issue #40 `MALLOC_MMAP_THRESHOLD_` ceiling (64 KiB) at or below which WebKit2GTK Cairo
/// frame/tile allocations trigger minor page-fault storms during ChatUI animations (Issue #98).
pub const LINUX_LEGACY_MALLOC_MMAP_THRESHOLD_MAX_BYTES: u64 = 64 * 1024;

/// Legacy Issue #40 `MALLOC_TRIM_THRESHOLD_` ceiling (128 KiB) at or below which glibc repeatedly
/// trims and re-faults heap pages under continuous WebKit2GTK painting (Issue #98).
pub const LINUX_LEGACY_MALLOC_TRIM_THRESHOLD_MAX_BYTES: u64 = 128 * 1024;

/// Shared NVIDIA + X11 rendering recommendation preserving GPU compositing acceleration.
pub const LINUX_NVIDIA_X11_DMABUF_ADVICE: &str =
    "若在 Linux NVIDIA + X11 环境下遇到 DMABUF 渲染异常，请优先使用 WEBKIT_DISABLE_DMABUF_RENDERER=1（保留硬件合成加速），不要使用 WEBKIT_DISABLE_COMPOSITING_MODE=1。";

/// Structured diagnostic warning emitted when obsolete Issue #40 aggressive wrapper variables
/// are active in the Linux desktop process environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyLinuxWebKitEnvWarning {
    pub code: &'static str,
    pub env_var: &'static str,
    pub detected_value: String,
    pub summary: String,
    pub recommendation: String,
}

impl LegacyLinuxWebKitEnvWarning {
    /// Concise single-line Chinese text suitable for Settings resource warnings and startup logs.
    pub fn to_user_message(&self) -> String {
        format!("{} 建议：{}", self.summary, self.recommendation)
    }
}

/// Snapshot of Linux WebKit2GTK / glibc environment state for diagnostic bundles and telemetry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxWebKitEnvSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub malloc_mmap_threshold: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub malloc_trim_threshold: Option<String>,
    pub disable_compositing_mode: bool,
    pub disable_dmabuf_renderer: bool,
    pub ld_preload_autotrim: bool,
    pub malloc_tune_disabled: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<LegacyLinuxWebKitEnvWarning>,
}

/// Evaluates whether an environment flag string represents an enabled boolean/numeric toggle.
/// Empty strings and explicit falsy values (`0`, `false`, `no`, `off`) return `false`.
pub fn is_env_flag_enabled(raw: Option<&str>) -> bool {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if trimmed.eq_ignore_ascii_case("false")
        || trimmed.eq_ignore_ascii_case("no")
        || trimmed.eq_ignore_ascii_case("off")
    {
        return false;
    }
    if let Ok(num) = trimmed.parse::<i64>() {
        return num != 0;
    }
    true
}

/// Parses a non-negative byte threshold from a glibc `MALLOC_*_THRESHOLD_` environment variable.
/// Negative values (such as glibc's `-1` sentinel to disable dynamic trimming) return `None`.
fn parse_non_negative_byte_threshold(raw: Option<&str>) -> Option<u64> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    trimmed.parse::<u64>().ok()
}

/// Finds the first `LD_PRELOAD` entry referencing an `autotrim` shared object and returns only
/// its sanitized file basename so diagnostic output never exposes local home directory paths.
fn find_ld_preload_autotrim_basename(raw: Option<&str>) -> Option<String> {
    let value = raw.map(str::trim).filter(|s| !s.is_empty())?;
    for token in value.split(|c: char| c == ':' || c.is_ascii_whitespace()) {
        if token.is_empty() {
            continue;
        }
        if token.to_ascii_lowercase().contains("autotrim") {
            let basename = token
                .rsplit(['/', '\\'])
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("autotrim");
            return Some(basename.to_string());
        }
    }
    None
}

/// Computes the `MALLOC_MMAP_THRESHOLD_` byte value Atmamis should apply before GTK/WebKit
/// initializes on Linux.
///
/// - Returns `None` when the user opted out via `ATMAMIS_DISABLE_LINUX_MALLOC_TUNE` or legacy
///   `HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE` (truthy flag) or provided an explicit non-empty
///   `MALLOC_MMAP_THRESHOLD_` override.
/// - Otherwise returns `Some(LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES)` (`1_048_576`, 1 MiB).
pub fn resolve_linux_malloc_mmap_threshold(
    existing_mmap_threshold: Option<&str>,
    disable_tune: Option<&str>,
) -> Option<u64> {
    if is_env_flag_enabled(disable_tune) {
        return None;
    }
    if existing_mmap_threshold
        .map(str::trim)
        .is_some_and(|v| !v.is_empty())
    {
        return None;
    }
    Some(LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES)
}

/// Detects obsolete Issue #40 aggressive Linux WebKit/glibc wrapper variables that cause
/// software compositing fallback, minor page-fault storms, and single-core CPU saturation (#98).
///
/// Legitimate `WEBKIT_DISABLE_DMABUF_RENDERER=1` (preserving GPU compositing on NVIDIA + X11)
/// produces zero warnings.
pub fn detect_legacy_linux_webkit_env_warnings(
    webkit_disable_compositing_mode: Option<&str>,
    malloc_trim_threshold: Option<&str>,
    ld_preload: Option<&str>,
    malloc_mmap_threshold: Option<&str>,
    webkit_disable_dmabuf_renderer: Option<&str>,
) -> Vec<LegacyLinuxWebKitEnvWarning> {
    let mut warnings = Vec::new();
    let dmabuf_disabled = is_env_flag_enabled(webkit_disable_dmabuf_renderer);

    if is_env_flag_enabled(webkit_disable_compositing_mode) {
        let detected = webkit_disable_compositing_mode
            .map(str::trim)
            .unwrap_or("1")
            .to_string();
        let recommendation = if dmabuf_disabled {
            "请移除 WEBKIT_DISABLE_COMPOSITING_MODE，保留现有的 WEBKIT_DISABLE_DMABUF_RENDERER=1 即可在维持硬件合成加速的同时规避 NVIDIA + X11 DMABUF 异常。".to_string()
        } else {
            format!("请移除启动脚本中的 WEBKIT_DISABLE_COMPOSITING_MODE；{LINUX_NVIDIA_X11_DMABUF_ADVICE}")
        };
        warnings.push(LegacyLinuxWebKitEnvWarning {
            code: "legacy_disable_compositing_mode",
            env_var: ENV_WEBKIT_DISABLE_COMPOSITING_MODE,
            detected_value: detected,
            summary: "检测到过时的 WEBKIT_DISABLE_COMPOSITING_MODE，已强制禁用 WebKit2GTK 硬件合成加速，导致全量 CPU 软件光栅化与高占用发热。".to_string(),
            recommendation,
        });
    }

    if let Some(trim_bytes) = parse_non_negative_byte_threshold(malloc_trim_threshold) {
        if trim_bytes <= LINUX_LEGACY_MALLOC_TRIM_THRESHOLD_MAX_BYTES {
            warnings.push(LegacyLinuxWebKitEnvWarning {
                code: "legacy_low_malloc_trim_threshold",
                env_var: ENV_MALLOC_TRIM_THRESHOLD,
                detected_value: trim_bytes.to_string(),
                summary: format!(
                    "检测到过低的 MALLOC_TRIM_THRESHOLD_={trim_bytes}（<= {} B），会在 WebKit2GTK 动画绘制期间反复裁剪并重新缺页分配堆内存。",
                    LINUX_LEGACY_MALLOC_TRIM_THRESHOLD_MAX_BYTES
                ),
                recommendation: format!(
                    "移除启动包装脚本中遗留的 MALLOC_TRIM_THRESHOLD_ 覆写，改用 Atmamis 默认的 1 MiB（{}）MALLOC_MMAP_THRESHOLD_ 策略。",
                    LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES
                ),
            });
        }
    }

    if let Some(lib_name) = find_ld_preload_autotrim_basename(ld_preload) {
        warnings.push(LegacyLinuxWebKitEnvWarning {
            code: "legacy_ld_preload_autotrim",
            env_var: ENV_LD_PRELOAD,
            detected_value: lib_name,
            summary: "检测到 LD_PRELOAD 注入了遗留的 autotrim 强制裁剪库，会在 WebKit2GTK 工作态动画期间持续触发 malloc_trim 与缺页抖动。".to_string(),
            recommendation: format!(
                "从启动脚本或桌面快捷方式中移除 LD_PRELOAD 里的 autotrim 注入库，依赖应用内置的 1 MiB（{}）MALLOC_MMAP_THRESHOLD_ 默认配置。",
                LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES
            ),
        });
    }

    if let Some(mmap_bytes) = parse_non_negative_byte_threshold(malloc_mmap_threshold) {
        if mmap_bytes <= LINUX_LEGACY_MALLOC_MMAP_THRESHOLD_MAX_BYTES {
            warnings.push(LegacyLinuxWebKitEnvWarning {
                code: "legacy_low_malloc_mmap_threshold",
                env_var: ENV_MALLOC_MMAP_THRESHOLD,
                detected_value: mmap_bytes.to_string(),
                summary: format!(
                    "检测到过低的 MALLOC_MMAP_THRESHOLD_={mmap_bytes}（<= {} B），会使 64 KiB–1 MiB 的 WebKit2GTK Cairo 帧/瓦片缓冲频繁走 mmap/munmap，产生大量 minor page faults 与单核满载。",
                    LINUX_LEGACY_MALLOC_MMAP_THRESHOLD_MAX_BYTES
                ),
                recommendation: format!(
                    "移除外部包装脚本中遗留的 MALLOC_MMAP_THRESHOLD_（或上调至 >= {}），让应用默认的 1 MiB 热堆复用策略生效。",
                    LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES
                ),
            });
        }
    }

    warnings
}

/// Builds a sanitized snapshot of Linux WebKit2GTK / glibc environment variables from raw inputs.
pub fn build_linux_webkit_env_snapshot(
    webkit_disable_compositing_mode: Option<&str>,
    malloc_trim_threshold: Option<&str>,
    ld_preload: Option<&str>,
    malloc_mmap_threshold: Option<&str>,
    webkit_disable_dmabuf_renderer: Option<&str>,
    disable_malloc_tune: Option<&str>,
) -> LinuxWebKitEnvSnapshot {
    let warnings = detect_legacy_linux_webkit_env_warnings(
        webkit_disable_compositing_mode,
        malloc_trim_threshold,
        ld_preload,
        malloc_mmap_threshold,
        webkit_disable_dmabuf_renderer,
    );
    LinuxWebKitEnvSnapshot {
        malloc_mmap_threshold: malloc_mmap_threshold
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        malloc_trim_threshold: malloc_trim_threshold
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        disable_compositing_mode: is_env_flag_enabled(webkit_disable_compositing_mode),
        disable_dmabuf_renderer: is_env_flag_enabled(webkit_disable_dmabuf_renderer),
        ld_preload_autotrim: find_ld_preload_autotrim_basename(ld_preload).is_some(),
        malloc_tune_disabled: is_env_flag_enabled(disable_malloc_tune),
        warnings,
    }
}

/// Reads the live process environment and returns all active legacy Linux WebKit/glibc warnings.
pub fn collect_current_linux_webkit_env_warnings() -> Vec<LegacyLinuxWebKitEnvWarning> {
    let compositing = std::env::var(ENV_WEBKIT_DISABLE_COMPOSITING_MODE).ok();
    let trim = std::env::var(ENV_MALLOC_TRIM_THRESHOLD).ok();
    let preload = std::env::var(ENV_LD_PRELOAD).ok();
    let mmap = std::env::var(ENV_MALLOC_MMAP_THRESHOLD).ok();
    let dmabuf = std::env::var(ENV_WEBKIT_DISABLE_DMABUF_RENDERER).ok();
    detect_legacy_linux_webkit_env_warnings(
        compositing.as_deref(),
        trim.as_deref(),
        preload.as_deref(),
        mmap.as_deref(),
        dmabuf.as_deref(),
    )
}

/// Reads the live process environment into a sanitized Linux WebKit/glibc diagnostic snapshot.
pub fn collect_current_linux_webkit_env_snapshot() -> LinuxWebKitEnvSnapshot {
    let compositing = std::env::var(ENV_WEBKIT_DISABLE_COMPOSITING_MODE).ok();
    let trim = std::env::var(ENV_MALLOC_TRIM_THRESHOLD).ok();
    let preload = std::env::var(ENV_LD_PRELOAD).ok();
    let mmap = std::env::var(ENV_MALLOC_MMAP_THRESHOLD).ok();
    let dmabuf = std::env::var(ENV_WEBKIT_DISABLE_DMABUF_RENDERER).ok();
    let disable_tune = crate::brand::brand_env("DISABLE_LINUX_MALLOC_TUNE");
    build_linux_webkit_env_snapshot(
        compositing.as_deref(),
        trim.as_deref(),
        preload.as_deref(),
        mmap.as_deref(),
        dmabuf.as_deref(),
        disable_tune.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_linux_malloc_mmap_threshold_is_one_mib_and_respects_overrides_and_escape_hatch() {
        assert_eq!(LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES, 1_048_576);
        assert!(
            LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES > LINUX_LEGACY_MALLOC_MMAP_THRESHOLD_MAX_BYTES
        );

        // Default: no user override and escape hatch unset -> 1 MiB.
        assert_eq!(
            resolve_linux_malloc_mmap_threshold(None, None),
            Some(1_048_576)
        );
        // Empty / whitespace-only user override still gets 1 MiB default.
        assert_eq!(
            resolve_linux_malloc_mmap_threshold(Some("   "), None),
            Some(1_048_576)
        );
        // Explicit falsy escape hatch still applies 1 MiB default.
        for falsy in ["", "0", "false", "FALSE", "no", "off"] {
            assert_eq!(
                resolve_linux_malloc_mmap_threshold(None, Some(falsy)),
                Some(1_048_576),
                "falsy disable flag {falsy:?} must not disable 1 MiB default"
            );
        }

        // Explicit user override is 100% preserved (returns None so caller does not overwrite).
        for user_val in ["65536", "262144", "1048576", "4194304", " 524288 "] {
            assert_eq!(
                resolve_linux_malloc_mmap_threshold(Some(user_val), None),
                None,
                "explicit MALLOC_MMAP_THRESHOLD_={user_val:?} must never be overwritten"
            );
        }

        // Escape hatch disables default tuning completely.
        for truthy in ["1", "true", "TRUE", "yes", "on", "disable"] {
            assert_eq!(
                resolve_linux_malloc_mmap_threshold(None, Some(truthy)),
                None,
                "escape hatch HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE={truthy:?} must skip tuning"
            );
        }
    }

    #[test]
    fn detects_all_four_legacy_issue40_aggressive_env_vars_with_clear_nvidia_dmabuf_advice() {
        let warnings = detect_legacy_linux_webkit_env_warnings(
            Some("1"),
            Some("131072"),
            Some("/opt/custom/libmalloc_autotrim.so:/usr/lib/libfoo.so"),
            Some("65536"),
            None,
        );
        let codes: Vec<&str> = warnings.iter().map(|w| w.code).collect();
        assert_eq!(
            codes,
            vec![
                "legacy_disable_compositing_mode",
                "legacy_low_malloc_trim_threshold",
                "legacy_ld_preload_autotrim",
                "legacy_low_malloc_mmap_threshold",
            ]
        );

        // Compositing warning explicitly recommends WEBKIT_DISABLE_DMABUF_RENDERER=1 for NVIDIA + X11.
        assert!(warnings[0]
            .recommendation
            .contains("WEBKIT_DISABLE_DMABUF_RENDERER=1"));
        assert!(warnings[0].recommendation.contains("NVIDIA + X11"));

        // LD_PRELOAD warning exposes only the basename, never full local paths.
        assert_eq!(warnings[2].detected_value, "libmalloc_autotrim.so");
        assert!(!warnings[2].detected_value.contains('/'));

        // Low MMAP threshold warning points to the 1 MiB default.
        assert!(warnings[3].recommendation.contains("1048576"));

        // Every warning renders a non-empty user message without emojis.
        for w in &warnings {
            let msg = w.to_user_message();
            assert!(!msg.is_empty());
            assert!(msg.contains("建议："));
        }
    }

    #[test]
    fn legitimate_dmabuf_flag_and_healthy_thresholds_produce_zero_false_positives() {
        // Legitimate NVIDIA + X11 workaround alone (preserving hardware compositing) -> 0 warnings.
        assert!(detect_legacy_linux_webkit_env_warnings(None, None, None, None, Some("1")).is_empty());

        // New 1 MiB default + healthy trim threshold + unrelated LD_PRELOAD + DMABUF=1 -> 0 warnings.
        assert!(detect_legacy_linux_webkit_env_warnings(
            Some("0"),
            Some("262144"),
            Some("/usr/lib/x86_64-linux-gnu/libjemalloc.so.2"),
            Some("1048576"),
            Some("1"),
        )
        .is_empty());

        // glibc `-1` disables dynamic trimming and is NOT an aggressive low threshold -> 0 warnings.
        assert!(detect_legacy_linux_webkit_env_warnings(
            Some("false"),
            Some("-1"),
            None,
            Some("65537"),
            Some("1"),
        )
        .is_empty());

        // Exact boundary checks: 65536 / 131072 flagged, 65537 / 131073 clean, 0 flagged.
        assert_eq!(
            detect_legacy_linux_webkit_env_warnings(None, Some("131073"), None, Some("65537"), None)
                .len(),
            0
        );
        assert_eq!(
            detect_legacy_linux_webkit_env_warnings(None, Some("0"), None, Some("0"), None).len(),
            2
        );
    }

    #[test]
    fn snapshot_preserves_dmabuf_flag_and_flags_compositing_even_when_both_are_set() {
        let snap = build_linux_webkit_env_snapshot(
            Some("1"),
            None,
            None,
            Some("1048576"),
            Some("1"),
            Some("0"),
        );
        assert!(snap.disable_compositing_mode);
        assert!(snap.disable_dmabuf_renderer);
        assert!(!snap.ld_preload_autotrim);
        assert!(!snap.malloc_tune_disabled);
        assert_eq!(snap.malloc_mmap_threshold.as_deref(), Some("1048576"));
        assert_eq!(snap.warnings.len(), 1);
        assert_eq!(snap.warnings[0].code, "legacy_disable_compositing_mode");
        assert!(snap.warnings[0]
            .recommendation
            .contains("WEBKIT_DISABLE_DMABUF_RENDERER=1"));
    }
}
