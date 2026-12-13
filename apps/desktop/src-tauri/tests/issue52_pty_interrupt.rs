#[path = "../src/agent_pty.rs"]
mod agent_pty;

#[test]
fn interactive_owner_handles_sigint_without_ignoring_it_in_the_agent() {
    let args = vec!["codex".to_owned()];
    let launch = agent_pty::wrap_interactive(args.clone(), false, "/bin/bash").unwrap();
    assert_eq!(launch[2], r#"trap ':' INT; command "$@"; exec "$0" -i"#);
    assert_eq!(&launch[3..], &["/bin/bash", "codex"]);
    assert_eq!(
        agent_pty::wrap_interactive(args.clone(), true, "cmd.exe").unwrap(),
        agent_pty::wrap(args, true, "cmd.exe").unwrap()
    );
    assert!(agent_pty::wrap_interactive(vec![], false, "/bin/bash")
        .unwrap()
        .is_empty());
}
