//! Exercise the real orchestration with a recording Docker transport. Never
//! launch a subprocess, contact a Docker daemon or resolve an external hostname.
use super::*;
use cli::Reply;
use std::cell::RefCell;
use std::collections::VecDeque;

const EXAMPLE: &str = "https://example.trycloudflare.com";

#[derive(Default)]
struct Fake {
    replies: RefCell<VecDeque<Outcome<Reply>>>,
    calls: RefCell<Vec<Vec<String>>>,
}

impl Fake {
    fn queue(&self, exit: i32, text: &str) {
        self.replies.borrow_mut().push_back(Ok(Reply {
            code: Some(exit),
            out: text.into(),
        }));
    }
    fn commands(&self) -> Vec<String> {
        self.calls
            .borrow()
            .iter()
            .map(|args| args.join(" "))
            .collect()
    }
}

impl Runner for Fake {
    fn run(&self, args: &[&str], _input: Option<&str>, _timeout: Duration) -> Outcome<Reply> {
        self.calls
            .borrow_mut()
            .push(args.iter().map(|s| s.to_string()).collect());
        self.replies
            .borrow_mut()
            .pop_front()
            .expect("unexpected Docker call")
    }
}

fn fixture(relay: bool, tunnel: bool) -> Inventory {
    Inventory {
        relay: Some(Container {
            id: "a".repeat(64),
            running: relay,
        }),
        tunnel: Some(Container {
            id: "b".repeat(64),
            running: tunnel,
        }),
    }
}

#[test]
fn only_main_window_and_known_actions() {
    for action in ["check", "start", "stop"] {
        assert!(requested("main", action).is_ok());
        assert!(requested("browser", action).is_err());
    }
    for action in ["", "START", "setup", "start --force", "stop\nstart"] {
        assert!(requested("main", action).is_err());
    }
}

#[test]
fn existing_manual_project_blocks_creation_and_stop_cannot_target_it() {
    let path = std::env::temp_dir().join(random_id().unwrap());
    let cli = Fake::default();
    for action in [Action::Check, Action::Start] {
        cli.queue(0, "engine");
        cli.queue(0, "manual");
        assert_eq!(operate(&cli, &path, action).unwrap_err(), OCCUPIED);
        assert!(!path.exists());
    }
    cli.queue(0, "engine");
    assert_eq!(
        operate(&cli, &path, Action::Stop).unwrap().status,
        Status::Stopped
    );
    assert!(cli
        .commands()
        .iter()
        .all(|cmd| cmd.starts_with("info ") || cmd.starts_with("ps ")));
}

#[test]
fn the_latest_address_must_belong_to_the_current_tunnel_start() {
    let cli = Fake::default();
    let start = chrono::Utc::now().to_rfc3339();
    cli.queue(0, &start);
    cli.queue(
        0,
        &format!("| https://previous.trycloudflare.com |\n|  {EXAMPLE}  |"),
    );
    let tunnel = fixture(true, true).tunnel.unwrap();
    assert_eq!(tunnel_address(&cli, &tunnel).unwrap(), EXAMPLE);
    assert!(cli.commands()[1].ends_with(&format!("--since {start} {}", tunnel.id)));
    for invalid in [
        "http://example.trycloudflare.com",
        "https://trycloudflare.com",
        "https://example.trycloudflare.com.invalid",
        "https://name@example.trycloudflare.com",
        "https://a.b.trycloudflare.com",
        "https://example.trycloudflare.com/?next=elsewhere",
    ] {
        assert_eq!(find_address(invalid), None);
    }
}

#[test]
fn bootstrap_is_bound_to_the_current_relay_url_code_and_expiry() {
    let cli = Fake::default();
    let inventory = fixture(false, false);
    let relay = inventory.relay.as_ref().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    let valid = now + READY_WINDOW.as_millis() as i64;
    let code = "MEOW-123456";
    let link = format!("{EXAMPLE}/p/{code}");
    let payload = |target: &str, expiry: i64| {
        serde_json::json!({
            "link": target, "code": code, "expiresAt": expiry, "hostCommand": "unused"
        })
        .to_string()
    };
    cli.queue(0, "");
    cli.queue(0, "");
    cli.queue(0, &payload(&link, valid));
    let result = start(&cli, &inventory, |cli, relay, _| {
        first_invite(cli, relay, EXAMPLE)
    })
    .unwrap();
    assert_eq!(result.status, Status::Started);
    assert_eq!(result.link.as_ref(), Some(&link));
    assert_eq!(
        cli.commands()[2],
        format!(
            "exec {} herdr-pocket-relay setup --json --server {EXAMPLE}",
            relay.id
        )
    );
    for malformed in [
        payload(&link, now),
        payload("https://pocket.example.com/p/MEOW-123456", valid),
        payload(&format!("{EXAMPLE}/p/MEOW-777777"), valid),
        String::from("broken"),
    ] {
        cli.queue(0, &malformed);
        assert_eq!(first_invite(&cli, relay, EXAMPLE).unwrap_err(), LINK_ERROR);
    }
    cli.queue(3, r#"{"setUp":true,"devices":1}"#);
    assert_eq!(first_invite(&cli, relay, EXAMPLE).unwrap_err(), ALREADY);
    assert!(cli
        .commands()
        .iter()
        .all(|cmd| !cmd.contains(code) && !cmd.contains("--new")));
}

#[test]
fn failed_start_closes_only_new_resources_and_stops_the_tunnel_first() {
    for (relay, tunnel) in [(false, false), (false, true), (true, false), (true, true)] {
        let cli = Fake::default();
        let state = fixture(relay, tunnel);
        let a = &state.relay.as_ref().unwrap().id;
        let b = &state.tunnel.as_ref().unwrap().id;
        let mut expected = Vec::new();
        for (command, active, id) in [
            ("start", relay, a),
            ("start", tunnel, b),
            ("stop", tunnel, b),
            ("stop", relay, a),
        ] {
            if !active {
                cli.queue(0, "");
                expected.push(format!("{command} {id}"));
            }
        }
        assert_eq!(
            start(&cli, &state, |_, _, _| Err(NETWORK)).unwrap_err(),
            NETWORK
        );
        assert_eq!(cli.commands(), expected);
    }
}

#[test]
fn timeout_during_tunnel_start_still_attempts_stop_and_reports_failed_cleanup() {
    let cli = Fake::default();
    let state = fixture(false, false);
    cli.queue(0, "");
    cli.replies.borrow_mut().push_back(Err(UNAVAILABLE));
    cli.queue(1, "failure");
    cli.queue(0, "");
    assert_eq!(
        start(&cli, &state, |_, _, _| panic!("not ready")).unwrap_err(),
        CLEANUP
    );
    assert_eq!(
        cli.commands()[2],
        format!("stop {}", state.tunnel.unwrap().id)
    );
    assert_eq!(
        cli.commands()[3],
        format!("stop {}", state.relay.unwrap().id)
    );
}
