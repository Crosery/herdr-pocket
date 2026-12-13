//! Match hostd agentPty.ts without touching the bare-shell warm pool.
/// Catch INT only in the interactive owner. Ignoring it would also disable
/// Ctrl+C in the child, while uncaught INT can abort dash's final exec.
pub fn wrap_interactive(
    argv: Vec<String>,
    windows: bool,
    shell: &str,
) -> Result<Vec<String>, String> {
    let mut launch = wrap(argv, windows, shell)?;
    if !windows && !launch.is_empty() {
        launch[2].insert_str(0, "trap ':' INT; ");
    }
    Ok(launch)
}

pub fn wrap(argv: Vec<String>, windows: bool, shell: &str) -> Result<Vec<String>, String> {
    let Some(program) = argv.first() else {
        return Ok(argv);
    };
    if windows {
        // Local fast create only sends a single launcher id. Other commands
        // (tasks or resume arguments) go through the host's validated path.
        if argv.len() != 1
            || !program.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !program
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return Err("Windows 本地启动只接受程序名".into());
        }
        let owner = shell
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            owner.as_str(),
            "powershell.exe" | "pwsh.exe" | "powershell" | "pwsh"
        ) {
            return Ok(vec![shell.into(), "-NoLogo".into(), "-NoExit".into(), "-Command".into(),
                format!("& (Get-Command -CommandType Application -Name '{}' -ErrorAction Stop | Select-Object -First 1).Source", program)]);
        }
        let cmd = if owner == "cmd.exe" { shell } else { "cmd.exe" };
        return Ok(vec![
            cmd.into(),
            "/D".into(),
            "/V:OFF".into(),
            "/K".into(),
            program.clone(),
        ]);
    }
    let name = shell.rsplit('/').next().unwrap_or("");
    let owner = if shell.starts_with('/')
        && matches!(
            name,
            "bash" | "zsh" | "sh" | "dash" | "fish" | "nu" | "pwsh"
        ) {
        shell
    } else {
        "/bin/sh"
    };
    let mut launch = vec![
        "/bin/sh".into(),
        "-ic".into(),
        r#"command "$@"; exec "$0" -i"#.into(),
        owner.into(),
    ];
    launch.extend(argv);
    Ok(launch)
}
