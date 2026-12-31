//! Primary `atma` CLI binary discovery, status inspection, and dynamic index Skill action helpers.
//!
//! Resolves `atma` first (`~/.local/bin/atma`, Windows `atma.cmd`/`atma.exe`) and keeps
//! legacy `hrp` / `herdr-pocket` strictly as compatibility fallbacks.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpSkillTargetItem {
    pub harness: String,
    pub path: String,
    pub installed: bool,
    pub up_to_date: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpIndexedPluginItem {
    pub id: String,
    pub cli_name: String,
    pub prefix: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpCliStatus {
    pub installed: bool,
    pub atma_path: Option<String>,
    pub hrp_path: Option<String>,
    pub legacy_path: Option<String>,
    pub on_path: bool,
    pub version: Option<String>,
    pub skill_installed_count: usize,
    pub skill_targets: Vec<HrpSkillTargetItem>,
    pub indexed_plugins: Vec<HrpIndexedPluginItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocatedAtmaCli {
    pub atma_path: Option<PathBuf>,
    pub legacy_path: Option<PathBuf>,
    pub on_path: bool,
}

impl LocatedAtmaCli {
    pub fn active_bin(&self) -> Option<&PathBuf> {
        self.atma_path.as_ref().or(self.legacy_path.as_ref())
    }
}

fn is_cli_candidate(p: &Path) -> bool {
    p.is_file()
}

fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| is_cli_candidate(p)).cloned()
}

pub(crate) fn locate_atma_binary_in(
    path_atma: Option<PathBuf>,
    path_hrp: Option<PathBuf>,
    path_herdr_pocket: Option<PathBuf>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    is_windows: bool,
) -> LocatedAtmaCli {
    let mut atma_cands: Vec<PathBuf> = Vec::new();
    let mut legacy_cands: Vec<PathBuf> = Vec::new();

    if let Some(h) = home {
        if is_windows {
            atma_cands.push(h.join("AppData/Local/Programs/atmamis/bin/atma.cmd"));
            atma_cands.push(h.join("AppData/Local/Programs/atmamis/bin/atma.exe"));
            atma_cands.push(h.join("AppData/Local/Programs/herdr-pocket/bin/atma.cmd"));
            atma_cands.push(h.join("AppData/Local/Programs/herdr-pocket/bin/atma.exe"));
            legacy_cands.push(h.join("AppData/Local/Programs/herdr-pocket/bin/hrp.cmd"));
            legacy_cands.push(h.join("AppData/Local/Programs/herdr-pocket/bin/hrp.exe"));
            legacy_cands.push(h.join("AppData/Local/Programs/herdr-pocket/bin/herdr-pocket.cmd"));
        } else {
            atma_cands.push(h.join(".local/bin/atma"));
            atma_cands.push(h.join(".local/share/atmamis/bin/atma"));
            atma_cands.push(h.join(".local/share/herdr-pocket/bin/atma"));
            legacy_cands.push(h.join(".local/bin/hrp"));
            legacy_cands.push(h.join(".local/share/atmamis/bin/hrp"));
            legacy_cands.push(h.join(".local/share/herdr-pocket/bin/hrp"));
            legacy_cands.push(h.join(".local/bin/herdr-pocket"));
        }
    }
    if is_windows {
        if let Some(local) = local_app_data {
            atma_cands.insert(0, local.join("Programs/atmamis/bin/atma.cmd"));
            atma_cands.insert(1, local.join("Programs/atmamis/bin/atma.exe"));
            atma_cands.insert(2, local.join("Programs/herdr-pocket/bin/atma.cmd"));
            atma_cands.insert(3, local.join("Programs/herdr-pocket/bin/atma.exe"));
            legacy_cands.insert(0, local.join("Programs/herdr-pocket/bin/hrp.cmd"));
            legacy_cands.insert(1, local.join("Programs/herdr-pocket/bin/hrp.exe"));
            legacy_cands.insert(2, local.join("Programs/herdr-pocket/bin/herdr-pocket.cmd"));
        }
    }

    let atma_on_path = path_atma.is_some();
    let legacy_on_path = path_hrp.is_some() || path_herdr_pocket.is_some();
    let atma_path = path_atma.or_else(|| first_existing(&atma_cands));
    let legacy_path = path_hrp
        .or(path_herdr_pocket)
        .or_else(|| first_existing(&legacy_cands));
    let on_path = if atma_path.is_some() {
        atma_on_path
    } else {
        legacy_on_path
    };

    LocatedAtmaCli {
        atma_path,
        legacy_path,
        on_path,
    }
}

pub(crate) fn locate_atma_binary() -> LocatedAtmaCli {
    let path_atma = crate::find_program_path("atma");
    let path_hrp = crate::find_program_path("hrp");
    let path_herdr_pocket = crate::find_program_path("herdr-pocket");
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    locate_atma_binary_in(
        path_atma,
        path_hrp,
        path_herdr_pocket,
        home.as_deref(),
        local_app_data.as_deref(),
        cfg!(windows),
    )
}

fn run_atma_cli_json(bin: &Path, args: &[&str]) -> Option<serde_json::Value> {
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .env("NO_COLOR", "1")
        .env("HRP_OUTPUT", "json")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str::<serde_json::Value>(text.trim()).ok()
}

pub(crate) fn fallback_skill_targets_in(home: &Path) -> Vec<HrpSkillTargetItem> {
    [
        ("agents", ".agents"),
        ("claude", ".claude"),
        ("codex", ".codex"),
        ("gemini", ".gemini"),
    ]
    .into_iter()
    .map(|(harness, root)| {
        let primary = home.join(root).join("skills").join("atma").join("SKILL.md");
        let legacy = home.join(root).join("skills").join("hrp").join("SKILL.md");
        let has_primary = primary.is_file();
        let has_legacy = !has_primary && legacy.is_file();
        HrpSkillTargetItem {
            harness: harness.to_string(),
            path: primary.display().to_string(),
            installed: has_primary || has_legacy,
            up_to_date: has_primary,
        }
    })
    .collect()
}

fn fallback_skill_targets() -> Vec<HrpSkillTargetItem> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Vec::new();
    };
    fallback_skill_targets_in(&PathBuf::from(home))
}

fn fallback_indexed_plugins() -> Vec<HrpIndexedPluginItem> {
    let ai_browser_on = crate::config::read()
        .raw
        .pointer("/plugins/aiBrowser")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    vec![HrpIndexedPluginItem {
        id: "ai-browser".to_string(),
        cli_name: "browser".to_string(),
        prefix: "atma plugin browser".to_string(),
        enabled: ai_browser_on,
    }]
}

pub(crate) fn collect_atma_cli_status() -> HrpCliStatus {
    let located = locate_atma_binary();
    let active_bin = located.active_bin();
    let installed = active_bin.is_some();

    let mut version: Option<String> = None;
    let mut skill_targets: Option<Vec<HrpSkillTargetItem>> = None;
    let mut indexed_plugins: Option<Vec<HrpIndexedPluginItem>> = None;

    if let Some(bin) = active_bin {
        if let Some(v) = run_atma_cli_json(bin, &["skill", "status", "--json"]) {
            if let Some(targets) = v.pointer("/data/targets").and_then(|t| t.as_array()) {
                let mut parsed = Vec::new();
                for item in targets {
                    let harness = item
                        .get("harness")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let path = item
                        .get("path")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    if harness.is_empty() || path.is_empty() {
                        continue;
                    }
                    parsed.push(HrpSkillTargetItem {
                        harness,
                        path,
                        installed: item
                            .get("installed")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                        up_to_date: item
                            .get("upToDate")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                    });
                }
                if !parsed.is_empty() {
                    skill_targets = Some(parsed);
                }
            }
        }
        if let Some(v) = run_atma_cli_json(bin, &["plugin", "list", "--json"]) {
            if let Some(plugins) = v.pointer("/data/plugins").and_then(|p| p.as_array()) {
                let mut parsed = Vec::new();
                for p in plugins {
                    let id = p.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let cli_name = p
                        .get("cliName")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let prefix = p
                        .get("prefix")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    if id.is_empty() || prefix.is_empty() {
                        continue;
                    }
                    parsed.push(HrpIndexedPluginItem {
                        id,
                        cli_name,
                        prefix,
                        enabled: p.get("enabled").and_then(|x| x.as_bool()).unwrap_or(false),
                    });
                }
                if !parsed.is_empty() {
                    indexed_plugins = Some(parsed);
                }
            }
        }
        if let Some(v) = run_atma_cli_json(bin, &["capabilities", "--json"]) {
            version = v
                .pointer("/data/version")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string());
        }
    }

    let targets = skill_targets.unwrap_or_else(fallback_skill_targets);
    let skill_installed_count = targets.iter().filter(|t| t.installed).count();
    let plugins = indexed_plugins.unwrap_or_else(fallback_indexed_plugins);

    let atma_path_str = located.atma_path.as_ref().map(|p| p.display().to_string());
    let legacy_path_str = located.legacy_path.as_ref().map(|p| p.display().to_string());
    let primary_hrp_compat = atma_path_str.clone().or_else(|| legacy_path_str.clone());

    HrpCliStatus {
        installed,
        atma_path: atma_path_str,
        hrp_path: primary_hrp_compat,
        legacy_path: legacy_path_str,
        on_path: located.on_path,
        version,
        skill_installed_count,
        skill_targets: targets,
        indexed_plugins: plugins,
    }
}

pub(crate) fn run_atma_skill_action_blocking(
    norm_action: &str,
    clean_harness: Option<&str>,
) -> Result<HrpCliStatus, String> {
    let located = locate_atma_binary();
    let Some(bin) = located.active_bin() else {
        return Err("未检测到本机 atma 命令，请先按需安装 atma CLI".into());
    };
    let mut args: Vec<&str> = vec!["skill", norm_action];
    if let Some(h) = clean_harness {
        args.push("--harness");
        args.push(h);
    }
    args.push("--json");
    let mut cmd = std::process::Command::new(bin);
    cmd.args(&args)
        .env("NO_COLOR", "1")
        .env("HRP_OUTPUT", "json")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| format!("执行 atma 失败：{e}"))?;
    if !out.status.success() {
        let err_text = String::from_utf8_lossy(&out.stderr);
        let stdout_text = String::from_utf8_lossy(&out.stdout);
        let msg = if !err_text.trim().is_empty() {
            err_text.trim().to_string()
        } else if !stdout_text.trim().is_empty() {
            stdout_text.trim().to_string()
        } else {
            format!("atma skill {norm_action} 执行失败")
        };
        crate::logging::warn(
            "hrp.skill",
            "skill action failed",
            serde_json::json!({ "action": norm_action, "error": msg }),
        );
        return Err(msg);
    }
    let status = collect_atma_cli_status();
    crate::logging::info(
        "hrp.skill",
        "skill action completed",
        serde_json::json!({
            "action": norm_action,
            "installedCount": status.skill_installed_count,
        }),
    );
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_home(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("atma-cli-test-{tag}-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn prefers_atma_over_legacy_hrp_on_posix_and_windows() {
        let home = temp_home("posix");
        let bin_dir = home.join(".local/bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let atma = bin_dir.join("atma");
        let hrp = bin_dir.join("hrp");
        fs::write(&atma, b"#!/bin/sh\n").unwrap();
        fs::write(&hrp, b"#!/bin/sh\n").unwrap();

        let loc = locate_atma_binary_in(None, None, None, Some(&home), None, false);
        assert_eq!(loc.atma_path.as_ref(), Some(&atma));
        assert_eq!(loc.legacy_path.as_ref(), Some(&hrp));
        assert_eq!(loc.active_bin(), Some(&atma));
        assert!(!loc.on_path);

        let loc_on_path = locate_atma_binary_in(Some(atma.clone()), Some(hrp.clone()), None, Some(&home), None, false);
        assert_eq!(loc_on_path.atma_path.as_ref(), Some(&atma));
        assert_eq!(loc_on_path.legacy_path.as_ref(), Some(&hrp));
        assert!(loc_on_path.on_path);

        let win_home = temp_home("win");
        let win_local = win_home.join("AppData/Local");
        let win_bin = win_local.join("Programs/atmamis/bin");
        let legacy_bin = win_local.join("Programs/herdr-pocket/bin");
        fs::create_dir_all(&win_bin).unwrap();
        fs::create_dir_all(&legacy_bin).unwrap();
        let atma_cmd = win_bin.join("atma.cmd");
        let hrp_cmd = legacy_bin.join("hrp.cmd");
        fs::write(&atma_cmd, b"@echo off\r\n").unwrap();
        fs::write(&hrp_cmd, b"@echo off\r\n").unwrap();

        let win_loc = locate_atma_binary_in(None, None, None, Some(&win_home), Some(&win_local), true);
        assert_eq!(win_loc.atma_path.as_ref(), Some(&atma_cmd));
        assert_eq!(win_loc.legacy_path.as_ref(), Some(&hrp_cmd));
        assert_eq!(win_loc.active_bin(), Some(&atma_cmd));

        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&win_home);
    }

    #[test]
    fn falls_back_to_legacy_hrp_when_atma_missing() {
        let home = temp_home("fallback");
        let bin_dir = home.join(".local/bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let hrp = bin_dir.join("hrp");
        fs::write(&hrp, b"#!/bin/sh\n").unwrap();

        let loc = locate_atma_binary_in(None, Some(hrp.clone()), None, Some(&home), None, false);
        assert_eq!(loc.atma_path, None);
        assert_eq!(loc.legacy_path.as_ref(), Some(&hrp));
        assert_eq!(loc.active_bin(), Some(&hrp));
        assert!(loc.on_path);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn fallback_skill_targets_prefer_atma_and_flag_legacy_hrp_as_outdated() {
        let home = temp_home("skills");
        let atma_skill = home.join(".agents/skills/atma/SKILL.md");
        let legacy_claude = home.join(".claude/skills/hrp/SKILL.md");
        fs::create_dir_all(atma_skill.parent().unwrap()).unwrap();
        fs::create_dir_all(legacy_claude.parent().unwrap()).unwrap();
        fs::write(&atma_skill, b"---\nname: atma\n---\n").unwrap();
        fs::write(&legacy_claude, b"---\nname: hrp\n---\n").unwrap();

        let targets = fallback_skill_targets_in(&home);
        let agents = targets.iter().find(|t| t.harness == "agents").unwrap();
        assert!(agents.installed);
        assert!(agents.up_to_date);
        assert!(agents.path.ends_with(".agents/skills/atma/SKILL.md") || agents.path.ends_with(".agents\\skills\\atma\\SKILL.md"));

        let claude = targets.iter().find(|t| t.harness == "claude").unwrap();
        assert!(claude.installed);
        assert!(!claude.up_to_date, "legacy-only hrp skill must be marked pending sync to atma");

        let _ = fs::remove_dir_all(&home);
    }
}
