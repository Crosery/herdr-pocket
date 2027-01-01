//! Direct invocation only: no shell, no installer and no arbitrary CLI bridge.
use super::{Failure, Outcome, UNAVAILABLE};
use std::ffi::OsString;
use std::io::{Read, Write};
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub(super) const PROBE: Duration = Duration::from_secs(10);
// Image downloads are bounded separately from status probes and container stops.
pub(super) const PULL: Duration = Duration::from_secs(240);
pub(super) const CONTROL: Duration = Duration::from_secs(30);
const OUTPUT_LIMIT: usize = 128 * 1024;
const POLL: Duration = Duration::from_millis(100);
const TIMEOUT: Failure = "Docker 操作超时，请检查本机 Docker 和网络后重试。";

#[derive(Default)]
pub(super) struct Reply {
    pub code: Option<i32>,
    pub out: String,
}

impl Reply {
    pub fn success(self, error: Failure) -> Outcome<String> {
        if self.code == Some(0) {
            Ok(self.out)
        } else {
            Err(error)
        }
    }
}

pub(super) trait Runner {
    fn run(&self, args: &[&str], input: Option<&str>, timeout: Duration) -> Outcome<Reply>;

    fn query(&self, args: &[&str]) -> Outcome<String> {
        self.run(args, None, PROBE)?.success(UNAVAILABLE)
    }
}

pub(super) struct Docker {
    bin: PathBuf,
    endpoint: String,
    path: OsString,
}

fn trusted_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    return std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| vec![p.join(r"Docker\Docker\resources\bin")])
        .unwrap_or_default();
    #[cfg(not(windows))]
    [
        "/Applications/Docker.app/Contents/Resources/bin",
        "/usr/local/bin",
        "/opt/homebrew/bin",
        "/usr/bin",
        "/bin",
    ]
    .into_iter()
    .map(PathBuf::from)
    .collect()
}

fn local_endpoint(endpoint: &str) -> bool {
    #[cfg(windows)]
    return matches!(
        endpoint,
        "npipe:////./pipe/docker_engine" | "npipe:////./pipe/dockerDesktopLinuxEngine"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        let Some(path) = endpoint.strip_prefix("unix://") else {
            return false;
        };
        Path::new(path).is_absolute()
            && !path.contains(['?', '#'])
            && std::fs::metadata(path).is_ok_and(|m| m.file_type().is_socket())
    }
}

impl Docker {
    pub fn local() -> Outcome<Self> {
        // A service started with elevated privileges would belong to the wrong account.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } == 0 {
            return Err(UNAVAILABLE);
        }
        #[cfg(windows)]
        if unsafe { windows_sys::Win32::UI::Shell::IsUserAnAdmin() } != 0 {
            return Err(UNAVAILABLE);
        }
        let dirs = trusted_dirs();
        let exe = if cfg!(windows) {
            "docker.exe"
        } else {
            "docker"
        };
        let bin = dirs
            .iter()
            .map(|d| d.join(exe))
            .find(|f| f.is_file())
            .ok_or(UNAVAILABLE)?;
        let path = std::env::join_paths(&dirs).map_err(|_| UNAVAILABLE)?;
        let mut cli = Self {
            bin,
            path,
            endpoint: String::new(),
        };
        // Context inspection reads local CLI metadata only. Pin every daemon call to
        // this socket even if the user's active context subsequently changes.
        let endpoint = match std::env::var("DOCKER_HOST") {
            Ok(host) if !host.is_empty() => host,
            _ => cli.query(&[
                "context",
                "inspect",
                "--format",
                "{{.Endpoints.docker.Host}}",
            ])?,
        };
        if !local_endpoint(endpoint.trim()) {
            return Err(UNAVAILABLE);
        }
        cli.endpoint = endpoint.trim().to_owned();
        let version = cli.query(&["compose", "version", "--short"])?;
        if !version
            .trim()
            .trim_start_matches('v')
            .split('.')
            .next()
            .and_then(|major| major.parse::<u32>().ok())
            .is_some_and(|major| major >= 2)
        {
            return Err(UNAVAILABLE);
        }
        Ok(cli)
    }
}

fn drain(mut reader: impl Read + Send + 'static) -> mpsc::Receiver<Outcome<Vec<u8>>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut data = Vec::new();
        let result = reader
            .by_ref()
            .take((OUTPUT_LIMIT + 1) as u64)
            .read_to_end(&mut data);
        // Keep draining progress output so a verbose Compose cannot block on a full pipe.
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
        let _ = tx.send(if data.len() <= OUTPUT_LIMIT && result.is_ok() {
            Ok(data)
        } else {
            Err(UNAVAILABLE)
        });
    });
    rx
}

impl Runner for Docker {
    fn run(&self, args: &[&str], input: Option<&str>, timeout: Duration) -> Outcome<Reply> {
        let mut cmd = Command::new(&self.bin);
        // Never inherit a Compose project, environment file, image override, TLS or remote context.
        cmd.env_clear()
            .env("PATH", &self.path)
            .env("COMPOSE_DISABLE_ENV_FILE", "1")
            .env("RELAY_BIND", "127.0.0.1")
            .env("RELAY_PORT", super::PORT.to_string());
        for key in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "SystemRoot",
            "TEMP",
            "TMP",
            "TMPDIR",
            "XDG_RUNTIME_DIR",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        if !self.endpoint.is_empty() {
            cmd.args(["--host", &self.endpoint]);
        } else if let Some(context) = std::env::var_os("DOCKER_CONTEXT") {
            cmd.env("DOCKER_CONTEXT", context);
        }
        let logs = args.first() == Some(&"logs");
        cmd.args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(if logs { Stdio::piped() } else { Stdio::null() });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let deadline = Instant::now() + timeout;
        let mut child = cmd.spawn().map_err(|_| UNAVAILABLE)?;
        let out = drain(child.stdout.take().ok_or(UNAVAILABLE)?);
        let err = child.stderr.take().map(drain);
        let input_ok = match (input, child.stdin.take()) {
            (Some(data), Some(mut pipe)) => pipe.write_all(data.as_bytes()).is_ok(),
            (None, _) => true,
            _ => false,
        };
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(POLL),
                _ => {
                    // On Unix the Compose plugin is a child of the CLI.
                    #[cfg(unix)]
                    unsafe {
                        libc::kill(-(child.id() as i32), libc::SIGKILL);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(TIMEOUT);
                }
            }
        };
        if !input_ok {
            return Err(UNAVAILABLE);
        }
        let receive = |rx: mpsc::Receiver<Outcome<Vec<u8>>>| {
            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| TIMEOUT)?
        };
        let mut bytes = receive(out)?;
        if let Some(rx) = err {
            bytes.push(b'\n');
            bytes.extend(receive(rx)?);
        }
        Ok(Reply {
            code: status.code(),
            out: String::from_utf8_lossy(&bytes).trim().to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_use_a_remote_context_or_a_plain_file() {
        assert!(!local_endpoint("tcp://pocket.example.com"));
        assert!(!local_endpoint("ssh://pocket.example.com"));
        assert!(!local_endpoint("npipe:////remote/pipe/docker_engine"));
        #[cfg(unix)]
        {
            use std::os::unix::net::UnixListener;
            let path = std::env::temp_dir().join(super::super::random_id().unwrap());
            let endpoint = format!("unix://{}", path.display());
            let socket = UnixListener::bind(&path).unwrap();
            assert!(local_endpoint(&endpoint));
            drop(socket);
            std::fs::remove_file(&path).unwrap();
            assert!(!local_endpoint(&endpoint));
        }
    }
}
