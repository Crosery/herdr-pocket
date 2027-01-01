//! Opt-in desktop self-hosting. A read-only check never pulls images; only
//! the explicit start action may create an isolated local Docker project.
mod cli;
mod project;
#[cfg(test)]
mod tests;

use aes_gcm::aead::{rand_core::RngCore, OsRng};
use cli::{Docker, Runner, CONTROL};
use project::{Container, Inventory, Project};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::net::{Ipv4Addr, TcpListener};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

type Failure = &'static str;
type Outcome<T> = Result<T, Failure>;

const UNAVAILABLE: Failure =
    "请先启动本机 Docker，并用有 Docker 权限的普通用户运行。需要 Docker Compose v2 或更新版本。";
const OCCUPIED: Failure =
    "已有工作台、端口或专用目录冲突，未改动其他服务。请检查 Docker 或使用已有邀请。";
const BUSY: Failure = "正在处理工作台，请等待当前操作完成。";
const LINK_ERROR: Failure = "未取得有效的首次邀请，请检查本机中转后重试。";
const ALREADY: Failure = "工作台已接入设备，请在已连接的设备上获取新邀请。";
const NETWORK: Failure = "临时公网地址尚不可用，请检查网络后重试。";
const CLEANUP: Failure = "工作台未启动完成且未能确认停止，请点击停止并检查本机 Docker。";
const PORT: u16 = 7420; // deploy/docker/compose.yml
                        // Match the installer quick tunnel readiness window and per-request limit.
const READY_WINDOW: Duration = Duration::from_secs(90);
const RETRY: Duration = Duration::from_secs(2);
const REQUEST: Duration = Duration::from_secs(3);
static OPERATION: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ready,
    Started,
    Stopped,
    Unavailable,
    Occupied,
    Running,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(Debug))]
pub(crate) struct QuickWorkspaceStatus {
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    link: Option<String>,
}

impl QuickWorkspaceStatus {
    fn new(status: Status) -> Self {
        Self { status, link: None }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Check,
    Start,
    Stop,
}

fn requested(label: &str, action: &str) -> Outcome<Action> {
    if label != "main" {
        return Err("只能在主窗口管理本机工作台。");
    }
    match action {
        "check" => Ok(Action::Check),
        "start" => Ok(Action::Start),
        "stop" => Ok(Action::Stop),
        _ => Err("不支持此工作台操作。"),
    }
}

#[tauri::command]
pub(crate) async fn quick_workspace(
    window: tauri::WebviewWindow,
    action: String,
) -> Result<QuickWorkspaceStatus, String> {
    let action = requested(window.label(), &action)?;
    let url = window.url().map_err(|_| "无法确认主窗口来源。")?;
    let bundled = url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
        );
    let development = cfg!(debug_assertions)
        && window
            .config()
            .build
            .dev_url
            .as_ref()
            .is_some_and(|origin| origin.origin() == url.origin());
    if !bundled && !development {
        return Err("只能从桌面应用管理本机工作台。".into());
    }
    let dir = window
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法定位工作台目录。")?
        .join("quick-workspace");
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = OPERATION.try_lock().map_err(|_| BUSY)?;
        let result = Docker::local().and_then(|cli| operate(&cli, &dir, action));
        match (action, result) {
            (Action::Check, Err(OCCUPIED)) => Ok(QuickWorkspaceStatus::new(Status::Occupied)),
            (Action::Check, Err(UNAVAILABLE)) => Ok(QuickWorkspaceStatus::new(Status::Unavailable)),
            (_, result) => result,
        }
    })
    .await
    .map_err(|_| "工作台操作未完成。")?
    .map_err(str::to_owned)
}

fn random_id() -> Outcome<String> {
    let mut bytes = [0_u8; 16];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "无法生成工作台标识。")?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

fn operate(cli: &impl Runner, dir: &Path, action: Action) -> Outcome<QuickWorkspaceStatus> {
    let daemon = cli.query(&["info", "--format", "{{.ID}}"])?;
    if daemon.is_empty() {
        return Err(UNAVAILABLE);
    }
    let engine = format!("{:x}", Sha256::digest(daemon.as_bytes()));
    let existing = Project::open(dir, &engine, false)?;
    let mut inventory = match &existing {
        Some(project) => project.inventory(cli)?,
        None => Inventory::default(),
    };
    if action == Action::Stop {
        inventory.stop(cli)?;
        return Ok(QuickWorkspaceStatus::new(Status::Stopped));
    }
    if existing.is_none() {
        // The earlier copy-and-run guide used a fixed project. It is not ours.
        let label = "label=com.docker.compose.project=atmamis-quick";
        for args in [
            &["ps", "-aq", "--filter", label][..],
            &["volume", "ls", "-q", "--filter", label],
            &["network", "ls", "-q", "--filter", label],
        ] {
            if !cli.query(args)?.is_empty() {
                return Err(OCCUPIED);
            }
        }
    }
    if !inventory.relay.as_ref().is_some_and(|c| c.running)
        && TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).is_err()
    {
        return Err(OCCUPIED);
    }
    if action == Action::Check {
        let status = if inventory.active() {
            Status::Running
        } else if existing.is_some() {
            Status::Stopped
        } else {
            Status::Ready
        };
        return Ok(QuickWorkspaceStatus::new(status));
    }
    let project = match existing {
        Some(p) => p,
        None => Project::open(dir, &engine, true)?.ok_or(OCCUPIED)?,
    };
    if inventory.relay.is_none() || inventory.tunnel.is_none() {
        inventory = project.provision(cli)?;
    }
    let client = reqwest::Client::builder()
        .timeout(REQUEST)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| NETWORK)?;
    start(cli, &inventory, |cli, relay, tunnel| {
        let port = cli.query(&["port", &relay.id, &format!("{PORT}/tcp")])?;
        if port != format!("127.0.0.1:{PORT}") {
            return Err(OCCUPIED);
        }
        let url = tunnel_address(cli, tunnel)?;
        // A temporary hostname changes across starts. Keep the database and
        // containers intact: relay.publicUrl derives later links from Host and
        // X-Forwarded-Proto; the local bootstrap CLI explicitly gets this URL.
        let devices = tauri::async_runtime::block_on(healthy(&client, &url))?;
        if devices != 0 {
            if relay.running && tunnel.running {
                return Err(ALREADY);
            }
            return Ok(QuickWorkspaceStatus::new(Status::Running));
        }
        first_invite(cli, relay, &url)
    })
}

fn start<C: Runner>(
    cli: &C,
    inventory: &Inventory,
    after_start: impl FnOnce(&C, &Container, &Container) -> Outcome<QuickWorkspaceStatus>,
) -> Outcome<QuickWorkspaceStatus> {
    let relay = inventory.relay.as_ref().ok_or(OCCUPIED)?;
    let tunnel = inventory.tunnel.as_ref().ok_or(OCCUPIED)?;
    let mut attempted_tunnel = false;
    let result = (|| {
        if !relay.running {
            relay.start(cli)?;
        }
        if !tunnel.running {
            // A timed-out client may still have submitted the start to Docker.
            attempted_tunnel = true;
            tunnel.start(cli)?;
        }
        after_start(cli, relay, tunnel)
    })();
    if result.is_err() {
        let tunnel_failed = attempted_tunnel && tunnel.stop(cli).is_err();
        let relay_failed = !relay.running && relay.stop(cli).is_err();
        if tunnel_failed || relay_failed {
            return Err(CLEANUP);
        }
    }
    result
}

fn find_address(log: &str) -> Option<&str> {
    log.split_ascii_whitespace().rev().find(|text| {
        let Some(label) = text
            .strip_prefix("https://")
            .and_then(|host| host.strip_suffix(".trycloudflare.com"))
        else {
            return false;
        };
        // One DNS label, with no port, path, credentials, query or redirect.
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

fn tunnel_address(cli: &impl Runner, tunnel: &Container) -> Outcome<String> {
    let since = cli.query(&["inspect", "--format", "{{.State.StartedAt}}", &tunnel.id])?;
    if chrono::DateTime::parse_from_rfc3339(&since).is_err() {
        return Err(NETWORK);
    }
    let until = Instant::now() + READY_WINDOW;
    loop {
        // Never read the relay logs, which may contain the first setup code.
        let logs = cli.query(&["logs", "--tail", "200", "--since", &since, &tunnel.id])?;
        if let Some(url) = find_address(&logs) {
            return Ok(url.to_owned());
        }
        if Instant::now() >= until {
            return Err(NETWORK);
        }
        std::thread::sleep(RETRY);
    }
}

#[derive(Deserialize)]
struct Health {
    ok: bool,
    name: String,
    protocol: u32,
    devices: usize,
}

async fn probe(client: &reqwest::Client, base: &str) -> Option<Health> {
    let mut response = client.get(format!("{base}/v1/health")).send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if buf.len() + chunk.len() > 64 * 1024 {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    let state: Health = serde_json::from_slice(&buf).ok()?;
    (state.ok && state.name == "herdr-pocket-relay" && state.protocol != 0).then_some(state)
}

async fn healthy(client: &reqwest::Client, url: &str) -> Outcome<usize> {
    let local = format!("http://127.0.0.1:{PORT}");
    let until = Instant::now() + READY_WINDOW;
    loop {
        if let Some(a) = probe(client, &local).await {
            if let Some(b) = probe(client, url).await {
                if a.protocol == b.protocol && a.devices == b.devices {
                    return Ok(a.devices);
                }
            }
        }
        if Instant::now() >= until {
            return Err(NETWORK);
        }
        tokio::time::sleep(RETRY).await;
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    code: String,
    link: String,
    expires_at: i64,
}

fn first_invite(cli: &impl Runner, relay: &Container, url: &str) -> Outcome<QuickWorkspaceStatus> {
    let response = cli.run(
        &[
            "exec",
            relay.id.as_str(),
            "herdr-pocket-relay",
            "setup",
            "--json",
            "--server",
            url,
        ],
        None,
        CONTROL,
    )?;
    if response.code == Some(3) {
        return Err(ALREADY);
    }
    let data = response.success(LINK_ERROR)?;
    let setup: Setup = serde_json::from_str(&data).map_err(|_| LINK_ERROR)?;
    if setup.expires_at <= chrono::Utc::now().timestamp_millis()
        || setup.link != format!("{url}/p/{}", setup.code)
        || !regex::Regex::new(r"^[A-Z]{4}-[0-9]{6}$")
            .expect("setup code")
            .is_match(&setup.code)
    {
        return Err(LINK_ERROR);
    }
    Ok(QuickWorkspaceStatus {
        status: Status::Started,
        link: Some(setup.link),
    })
}
