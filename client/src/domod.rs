//! Starting and restarting domod from the app bundle. Only an app that knows where domod lives manages it:
//! `--domod-root` and `--bun`, or `DOMO_ROOT` and `DOMO_BUN` baked in at build time (`scripts/build-app.sh`), so a
//! launch from Finder or the Dock, which passes no arguments, manages it too. A plain `cargo run` only connects. domod runs in its own process group, so closing the app
//! leaves it (and the kitchen) running.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::http;

/// Where domod's code and runtime are: what the app needs to start it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Managed {
    pub root: PathBuf,
    pub bun: PathBuf,
}

/// `DOMO_ROOT` and `DOMO_BUN` as they were when this binary was built, when both were set and non-empty.
pub const BAKED: Option<(&str, &str)> = match (option_env!("DOMO_ROOT"), option_env!("DOMO_BUN")) {
    (Some(root), Some(bun)) if !root.is_empty() && !bun.is_empty() => Some((root, bun)),
    _ => None,
};

/// Where domod lives: `--domod-root <repo root> --bun <path>` when both are given (they win, for testing),
/// else the `baked` build-time values ([`BAKED`]), else nothing and the app doesn't manage domod.
pub fn managed(args: &[String], baked: Option<(&str, &str)>) -> Option<Managed> {
    let value = |flag: &str| args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).filter(|v| !v.starts_with("--"));
    match (value("--domod-root"), value("--bun")) {
        (Some(root), Some(bun)) => Some(Managed { root: root.into(), bun: bun.into() }),
        _ => baked.map(|(root, bun)| Managed { root: root.into(), bun: bun.into() }),
    }
}

/// `$DOMO_HOME`, or `~/.domo`.
pub fn home_from(domo_home: Option<OsString>, user_home: Option<OsString>) -> PathBuf {
    domo_home.map(PathBuf::from).unwrap_or_else(|| PathBuf::from(user_home.unwrap_or_default()).join(".domo"))
}

pub fn home() -> PathBuf {
    home_from(std::env::var_os("DOMO_HOME"), std::env::var_os("HOME"))
}

pub fn log_path(home: &Path) -> PathBuf {
    home.join("domod.log")
}

pub fn pid_path(home: &Path) -> PathBuf {
    home.join("domod.pid")
}

/// How domod is started, as data, so it can be checked without starting anything.
#[derive(Debug, PartialEq, Eq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
    pub log: PathBuf,
}

/// `<bun> <root>/daemon/src/main.ts` in `root`, with a PATH that finds bun and git outside the user's shell.
/// `DOMO_HOME` is passed on only when it is set, so domod picks the same home the app does.
pub fn launch(m: &Managed, home: &Path, domo_home: Option<OsString>) -> Launch {
    let bun_dir = m.bun.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
    let path = format!("{bun_dir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    let mut env = vec![(OsString::from("PATH"), OsString::from(path))];
    if let Some(h) = domo_home {
        env.push(("DOMO_HOME".into(), h));
    }
    Launch {
        program: m.bun.clone(),
        args: vec![m.root.join("daemon/src/main.ts").into_os_string()],
        cwd: m.root.clone(),
        env,
        log: log_path(home),
    }
}

/// Starts domod detached from the app: stdin closed, output appended to the log, its own process group.
pub fn spawn(l: &Launch) -> std::io::Result<u32> {
    use std::os::unix::process::CommandExt;
    if let Some(dir) = l.log.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let log = OpenOptions::new().create(true).append(true).open(&l.log)?;
    let child = Command::new(&l.program)
        .args(&l.args)
        .current_dir(&l.cwd)
        .envs(l.env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()?;
    Ok(child.id())
}

/// Whether a domod answers `GET /state` on the socket.
pub fn answers(sock: &Path) -> bool {
    matches!(http::request(sock, "GET", "/state", None), Ok((200, _)))
}

/// Starts domod unless one already answers. Returns whether it started one.
pub fn ensure(m: &Managed, sock: &Path, home: &Path) -> std::io::Result<bool> {
    if answers(sock) {
        return Ok(false);
    }
    spawn(&launch(m, home, std::env::var_os("DOMO_HOME")))?;
    Ok(true)
}

/// The pid domod wrote, if the file holds one.
pub fn parse_pid(contents: &str) -> Option<i32> {
    contents.trim().parse().ok().filter(|&pid| pid > 1)
}

/// SIGTERMs the running domod (by its pid file), waits up to 5 s for the socket to go quiet, then starts a new one.
/// Blocks; call it off the UI thread.
pub fn restart(m: &Managed, sock: &Path, home: &Path) -> Result<(), String> {
    if let Some(pid) = std::fs::read_to_string(pid_path(home)).ok().as_deref().and_then(parse_pid) {
        let status = Command::new("/bin/kill").args(["-TERM", &pid.to_string()]).status().map_err(|e| format!("kill: {e}"))?;
        if !status.success() {
            eprintln!("domo: domod pid {pid} was not running");
        }
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while answers(sock) {
        if Instant::now() >= deadline {
            return Err("domod is still answering 5 s after SIGTERM; not starting a second one".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    spawn(&launch(m, home, std::env::var_os("DOMO_HOME"))).map(|_| ()).map_err(|e| format!("starting domod: {e}"))
}

/// Opens the log in the default app for `.log` files (Console).
pub fn open_log(home: &Path) -> Result<(), String> {
    let log = log_path(home);
    if !log.exists() {
        return Err(format!("no domod log yet at {}", log.display()));
    }
    Command::new("/usr/bin/open").arg(&log).spawn().map(|_| ()).map_err(|e| format!("open: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn arguments_win_over_baked_values_which_win_over_nothing() {
        let given = args(&["--domod-root", "/src/domo", "--bun", "/opt/homebrew/bin/bun"]);
        let baked = Some(("/baked/domo", "/baked/bun"));
        let from_args = Some(Managed { root: "/src/domo".into(), bun: "/opt/homebrew/bin/bun".into() });
        let from_build = Some(Managed { root: "/baked/domo".into(), bun: "/baked/bun".into() });

        assert_eq!(managed(&given, None), from_args);
        assert_eq!(managed(&given, baked), from_args, "arguments win, for testing");
        assert_eq!(managed(&args(&[]), baked), from_build, "a Finder launch has no arguments");
        assert_eq!(managed(&args(&["--domod-root", "/src/domo"]), baked), from_build, "half the arguments don't count");
        assert_eq!(managed(&args(&[]), None), None, "cargo run only connects");
        assert_eq!(managed(&args(&["--domod-root", "/src/domo"]), None), None);
        assert_eq!(managed(&args(&["--bun", "/bin/bun", "--domod-root"]), None), None, "a flag without its value");
        assert_eq!(managed(&args(&["--domod-root", "--bun", "/bin/bun"]), None), None, "a flag swallowed as a value");
    }

    #[test]
    fn domod_starts_from_the_repo_with_bun_and_git_on_path_and_logs_to_its_home() {
        let m = Managed { root: "/src/domo".into(), bun: "/Users/me/.bun/bin/bun".into() };
        let l = launch(&m, Path::new("/Users/me/.domo"), None);
        assert_eq!(l.program, PathBuf::from("/Users/me/.bun/bin/bun"));
        assert_eq!(l.args, [OsString::from("/src/domo/daemon/src/main.ts")]);
        assert_eq!(l.cwd, PathBuf::from("/src/domo"));
        assert_eq!(l.log, PathBuf::from("/Users/me/.domo/domod.log"));
        let path = l.env.iter().find(|(k, _)| k == "PATH").unwrap().1.to_str().unwrap().to_owned();
        assert!(path.starts_with("/Users/me/.bun/bin:"), "bun's own dir first: {path}");
        assert!(path.split(':').any(|d| d == "/usr/bin"), "git is reachable: {path}");
        assert!(l.env.iter().all(|(k, _)| k != "DOMO_HOME"), "no DOMO_HOME invented when unset");

        let l = launch(&m, Path::new("/tmp/h"), Some("/tmp/h".into()));
        assert!(l.env.contains(&("DOMO_HOME".into(), "/tmp/h".into())));
        assert_eq!(l.log, PathBuf::from("/tmp/h/domod.log"));
    }

    #[test]
    fn home_follows_domo_home_else_the_user_home() {
        assert_eq!(home_from(Some("/tmp/h".into()), Some("/Users/me".into())), PathBuf::from("/tmp/h"));
        assert_eq!(home_from(None, Some("/Users/me".into())), PathBuf::from("/Users/me/.domo"));
    }

    #[test]
    fn a_pid_file_names_a_real_process_or_nothing() {
        assert_eq!(parse_pid("4242\n"), Some(4242));
        assert_eq!(parse_pid(""), None);
        assert_eq!(parse_pid("garbage"), None);
        // kill -TERM 0 or -1 would signal a whole group or every process the user owns.
        assert_eq!(parse_pid("0"), None);
        assert_eq!(parse_pid("-1"), None);
    }
}
