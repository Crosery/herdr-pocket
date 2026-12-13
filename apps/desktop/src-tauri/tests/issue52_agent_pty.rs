//! Direct local launches must have the same lifetime as hostd-created agent PTYs.
#[path = "../src/agent_pty.rs"]
mod agent_pty;

#[test]
fn local_agents_preserve_positionals_and_return_to_the_selected_shell() {
    for shell in ["/bin/bash", "/bin/zsh", "/usr/bin/fish"] {
        let input = vec![
            "codex".to_owned(),
            "resume".to_owned(),
            "a ' $HOME ; b".to_owned(),
        ];
        let launch = agent_pty::wrap(input.clone(), false, shell).unwrap();
        assert_eq!(
            &launch[..4],
            &["/bin/sh", "-ic", "command \"$@\"; exec \"$0\" -i", shell]
        );
        assert_eq!(&launch[4..], &input);
    }
    assert!(agent_pty::wrap(Vec::new(), false, "/bin/sh")
        .unwrap()
        .is_empty());
}

#[test]
fn local_windows_launchers_only_accept_single_program_ids() {
    let args = agent_pty::wrap(vec!["agy".into()], true, "pwsh.exe").unwrap();
    assert_eq!(args[0], "pwsh.exe");
    assert!(args.iter().any(|v| v == "-NoExit"));
    assert!(args.last().unwrap().contains("'agy'"));
    let cmd = agent_pty::wrap(vec!["claude".into()], true, "cmd.exe").unwrap();
    assert_eq!(cmd, ["cmd.exe", "/D", "/V:OFF", "/K", "claude"]);
    for bad in ["a&b", "a`b", "a%PATH%", "a b", "c;d", "$(x)", "-noexit"] {
        assert!(agent_pty::wrap(vec![bad.into()], true, "cmd.exe").is_err());
    }
}
