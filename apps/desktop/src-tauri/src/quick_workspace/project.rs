//! A private, persistent ownership record, not a mutable Compose script.
//! Docker commands only address a verified project or a full immutable container ID.
use super::cli::{Runner, CONTROL, PULL};
use super::{random_id, Outcome, BUSY, OCCUPIED, UNAVAILABLE};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const COMPOSE: &str = include_str!("../../../../../deploy/docker/compose.yml");
const MARKER: &str = "owner.json";
const PRIVATE: &str = "无法创建专用工作台目录，请检查本机存储权限。";
const LOAD: &str = "未能创建中转容器，请检查网络、磁盘空间和 Docker Compose 版本。";
const LABEL: &str = "dev.atmamis.quick-owner";
const PROJECT_LABEL: &str = "com.docker.compose.project";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    project_id: String,
    owner: String,
    engine: String,
}

pub(super) struct Project {
    dir: PathBuf,
    owner: Owner,
    _lock: File,
}

fn private(metadata: &fs::Metadata) -> bool {
    if metadata.is_symlink() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // No junctions, cloud reparse points or links in the managed folder.
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            == 0
    }
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

impl Project {
    pub fn open(dir: &Path, engine: &str, create: bool) -> Outcome<Option<Self>> {
        let exists = match fs::symlink_metadata(dir) {
            Ok(meta) if private(&meta) && meta.is_dir() => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            _ => return Err(OCCUPIED),
        };
        if !exists && !create {
            return Ok(None);
        }
        let file = dir.join(MARKER);
        let mut options = OpenOptions::new();
        options.read(true).write(true);
        if !exists {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
                builder.mode(0o700);
                options.mode(0o600);
            }
            fs::create_dir_all(dir.parent().ok_or(PRIVATE)?).map_err(|_| PRIVATE)?;
            builder.create(dir).map_err(|_| PRIVATE)?;
            options.create_new(true);
        } else {
            // No Compose override or relay.env from disk is ever consumed.
            for entry in fs::read_dir(dir).map_err(|_| OCCUPIED)? {
                if entry.map_err(|_| OCCUPIED)?.file_name() != MARKER {
                    return Err(OCCUPIED);
                }
            }
            let meta = fs::symlink_metadata(&file).map_err(|_| OCCUPIED)?;
            if !meta.is_file() || !private(&meta) || meta.len() > 4096 {
                return Err(OCCUPIED);
            }
        }
        let mut lock = options.open(file).map_err(|_| PRIVATE)?;
        lock.try_lock().map_err(|_| BUSY)?;
        let owner = if exists {
            let mut data = String::new();
            lock.read_to_string(&mut data).map_err(|_| OCCUPIED)?;
            let record: Owner = serde_json::from_str(&data).map_err(|_| OCCUPIED)?;
            if !hex(&record.project_id, 32) || !hex(&record.owner, 32) || record.engine != engine {
                return Err(OCCUPIED);
            }
            record
        } else {
            let record = Owner {
                project_id: random_id()?,
                owner: random_id()?,
                engine: engine.to_owned(),
            };
            serde_json::to_writer(&mut lock, &record).map_err(|_| PRIVATE)?;
            lock.flush()
                .and_then(|_| lock.sync_all())
                .map_err(|_| PRIVATE)?;
            record
        };
        Ok(Some(Self {
            dir: dir.to_owned(),
            owner,
            _lock: lock,
        }))
    }

    fn name(&self) -> String {
        format!("atmamis-quick-{}", self.owner.project_id)
    }

    pub fn inventory(&self, cli: &impl Runner) -> Outcome<Inventory> {
        let filter = format!("label={PROJECT_LABEL}={}", self.name());
        let fields = format!("{{{{.ID}}}}|{{{{.Label \"com.docker.compose.service\"}}}}|{{{{.Label \"{LABEL}\"}}}}|{{{{.State}}}}");
        let lines = cli.query(&[
            "ps",
            "-a",
            "--no-trunc",
            "--filter",
            &filter,
            "--format",
            &fields,
        ])?;
        Inventory::parse(&lines, &self.owner.owner)
    }

    fn check_resource(&self, cli: &impl Runner, resource: &str, suffix: &str) -> Outcome<()> {
        let name = format!("{}_{suffix}", self.name());
        let filter = format!("name={name}");
        let list = cli.query(&[resource, "ls", "--filter", &filter, "--format", "{{.Name}}"])?;
        if list.lines().any(|line| line == name) {
            let own = format!("label={LABEL}={}", self.owner.owner);
            let project = format!("label={PROJECT_LABEL}={}", self.name());
            // Docker ORs some repeated filter keys. Check independently.
            for label in [own, project] {
                let found = cli.query(&[
                    resource,
                    "ls",
                    "--filter",
                    &filter,
                    "--filter",
                    &label,
                    "--format",
                    "{{.Name}}",
                ])?;
                if !found.lines().any(|line| line == name) {
                    return Err(OCCUPIED);
                }
            }
        }
        Ok(())
    }

    // Compose only creates stopped containers. A timeout during pull or plugin
    // execution can therefore never start an unattended public tunnel.
    pub fn provision(&self, cli: &impl Runner) -> Outcome<Inventory> {
        self.check_resource(cli, "volume", "data")?;
        self.check_resource(cli, "network", "default")?;
        let name = self.name();
        let args = [
            "compose",
            "--project-directory",
            self.dir.to_str().ok_or(PRIVATE)?,
            "-p",
            &name,
            "-f",
            "-",
            "--profile",
            "quicktunnel",
            "create",
            "--no-recreate",
            "relay",
            "quicktunnel",
        ];
        let recipe = recipe(&self.owner.owner)?;
        cli.run(&args, Some(&recipe), PULL)?.success(LOAD)?;
        let created = self.inventory(cli)?;
        if created.relay.is_none() || created.tunnel.is_none() {
            return Err(LOAD);
        }
        Ok(created)
    }
}

fn recipe(owner: &str) -> Outcome<String> {
    let labels = format!("    labels:\n      {LABEL}: \"{owner}\"");
    // Bind and image defaults are fixed by the embedded release file and the
    // sanitized process environment. Never load files from the user's cwd.
    let replace = |s: String, needle: &str, to: &str| {
        if !s.contains(needle) {
            return Err(UNAVAILABLE);
        }
        Ok(s.replace(needle, to))
    };
    let yaml = replace(
        COMPOSE.replace("\r\n", "\n"),
        "    restart: unless-stopped",
        &format!("    restart: \"no\"\n{labels}"),
    )?;
    let yaml = replace(
        yaml,
        "    env_file:\n      - path: relay.env\n        required: false\n    environment:",
        "    environment:\n      POCKET_TRUST_PROXY: \"1\"",
    )?;
    let yaml = replace(yaml, "\n  data:\n", &format!("\n  data:\n{labels}\n"))?;
    Ok(format!("{yaml}\nnetworks:\n  default:\n{labels}\n"))
}

#[derive(Default)]
pub(super) struct Inventory {
    pub relay: Option<Container>,
    pub tunnel: Option<Container>,
}

impl Inventory {
    fn parse(lines: &str, owner: &str) -> Outcome<Self> {
        let mut state = Self::default();
        for row in lines.lines() {
            let parts: Vec<_> = row.split('|').collect();
            let [id, service, label, status] = parts.as_slice() else {
                return Err(OCCUPIED);
            };
            if *label != owner || !hex(id, 64) {
                return Err(OCCUPIED);
            }
            let slot = match *service {
                "relay" => &mut state.relay,
                "quicktunnel" => &mut state.tunnel,
                _ => return Err(OCCUPIED),
            };
            let running = match *status {
                "running" => true,
                "created" | "exited" => false,
                _ => return Err(OCCUPIED),
            };
            if slot.is_some() {
                return Err(OCCUPIED);
            }
            *slot = Some(Container {
                id: (*id).to_owned(),
                running,
            });
        }
        Ok(state)
    }

    pub fn active(&self) -> bool {
        [&self.relay, &self.tunnel]
            .iter()
            .any(|slot| slot.as_ref().is_some_and(|c| c.running))
    }

    pub fn stop(&self, cli: &impl Runner) -> Outcome<()> {
        for container in [&self.tunnel, &self.relay]
            .into_iter()
            .flatten()
            .filter(|c| c.running)
        {
            container.stop(cli)?;
        }
        Ok(())
    }
}

pub(super) struct Container {
    pub id: String,
    pub running: bool,
}

impl Container {
    pub fn start(&self, cli: &impl Runner) -> Outcome<()> {
        cli.run(&["start", &self.id], None, CONTROL)?
            .success("启动容器失败，请检查 Docker 和本机端口。")?;
        Ok(())
    }

    pub fn stop(&self, cli: &impl Runner) -> Outcome<()> {
        cli.run(&["stop", &self.id], None, CONTROL)?
            .success("停止失败，请在 Docker 中检查工作台服务。")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inventory_rejects_mixed_ownership_and_ambiguous_services() {
        let id = "a".repeat(64);
        let valid = format!("{id}|relay|ours|running");
        assert!(Inventory::parse(&valid, "ours").unwrap().active());
        for invalid in [
            format!("{valid}\n{valid}"),
            format!("{valid}\n{id}|quicktunnel|other|exited"),
            format!("{id}|other|ours|running"),
            "partial|relay|ours|running".to_owned(),
        ] {
            assert!(Inventory::parse(&invalid, "ours").is_err());
        }
    }

    #[test]
    fn private_marker_survives_restart_but_not_engine_switch_or_foreign_files() {
        let dir = std::env::temp_dir().join(random_id().unwrap());
        assert!(Project::open(&dir, "local", false).unwrap().is_none());
        let p = Project::open(&dir, "local", true).unwrap().unwrap();
        let id = p.name();
        assert!(Project::open(&dir, "local", false).is_err());
        drop(p);
        assert!(Project::open(&dir, "other", true).is_err());
        let restored = Project::open(&dir, "local", false).unwrap().unwrap();
        assert_eq!(restored.name(), id);
        drop(restored);
        fs::write(dir.join(".env"), "POCKET_IMAGE=unexpected").unwrap();
        assert!(Project::open(&dir, "local", true).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn embedded_compose_exposes_only_loopback_and_has_no_disk_input() {
        let content = recipe("test-owner").unwrap();
        assert!(content.contains("cloudflare/cloudflared"));
        assert!(content.contains("POCKET_TRUST_PROXY: \"1\""));
        assert!(!content.contains("env_file:"));
        assert!(!content.contains("restart: unless-stopped"));
        assert!(content.contains("dev.atmamis.quick-owner: \"test-owner\""));
    }
}
