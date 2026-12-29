//! Owned, typed snapshots from the Zig core. Only the worker calls the ABI.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
pub struct Commit {
    pub head: String,
    pub message: String,
    pub author: String,
    pub created: i64,
}

#[derive(Deserialize)]
pub struct Entry {
    pub name: String,
    pub kind: String,
    pub size: Option<u64>,
    pub message: Option<String>,
    pub created: Option<i64>,
}

#[derive(Deserialize)]
pub struct Message {
    pub author: String,
    pub body: String,
    pub created: i64,
}

#[derive(Deserialize)]
pub struct Issue {
    pub id: i64,
    pub title: String,
    pub body: String,
    pub author: String,
    pub created: i64,
    pub open: bool,
    pub comments: Vec<Message>,
}

#[derive(Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub location: String,
    pub branch: String,
}

#[derive(Deserialize)]
pub struct Invitation {
    pub code: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct Run {
    pub id: i64,
    pub command: String,
    pub status: String,
    pub location: String,
    pub branch: String,
    pub log: String,
    pub exit_code: Option<i64>,
    pub created: i64,
    pub has_changes: bool,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Storage {
    pub status: String,
    pub reason: Option<String>,
    pub scope: String,
    pub basis: String,
    pub views: Option<u64>,
    pub used_bytes: Option<u64>,
    pub saved_bytes: Option<u64>,
    pub baseline_bytes: Option<u64>,
    pub shared_bytes: Option<u64>,
    pub private_bytes: Option<u64>,
    pub edit_bytes: Option<u64>,
}

#[derive(Default, Deserialize)]
pub struct Workspace {
    #[serde(default)]
    pub storage: Option<Storage>,
    pub version: i64,
    pub owner: String,
    pub repo: String,
    pub branch: String,
    pub branches: Vec<String>,
    pub head: String,
    pub message: String,
    pub author: String,
    pub created: i64,
    pub history: Vec<Commit>,
    pub tab: String,
    pub path: String,
    pub entries: Vec<Entry>,
    #[serde(default)]
    pub kind: String,
    pub content: Option<String>,
    #[serde(skip)]
    pub lines: Vec<std::ops::Range<usize>>,
    #[serde(skip)]
    pub widest_line: Option<usize>,
    pub readme: Option<String>,
    pub edited: bool,
    pub diff: String,
    #[serde(default)]
    pub diff_source: String,
    pub issues: Vec<Issue>,
    pub selected: i64,
    pub chat: Vec<Message>,
    pub agents: Vec<Agent>,
    pub pairing: Option<Invitation>,
    pub runs: Vec<Run>,
    pub sync: String,
    pub sync_message: Option<String>,
    pub query: String,
    pub scroll: i64,
    pub dialog: String,
    pub title: String,
    pub body: String,
}

#[derive(Deserialize)]
struct Envelope {
    ok: bool,
    error: Option<String>,
    data: Option<Workspace>,
}

unsafe extern "C" {
    fn grove_dispatch(request: *const c_char) -> *mut c_char;
    fn grove_free(response: *mut c_char);
}

fn dispatch(request: &Value) -> Result<Option<Workspace>, String> {
    let payload = CString::new(request.to_string()).map_err(|e| e.to_string())?;
    // SAFETY: the JSON C string lives through the synchronous call. The core
    // transfers a single NUL-terminated allocation, or null on allocation failure.
    let raw = unsafe { grove_dispatch(payload.as_ptr()) };
    if raw.is_null() {
        return Err("Grove could not allocate a response.".into());
    }
    // SAFETY: deserialize into owned Rust data and free on both decode paths.
    let decoded = unsafe { serde_json::from_slice::<Envelope>(CStr::from_ptr(raw).to_bytes()) };
    unsafe { grove_free(raw) };
    let reply = decoded.map_err(|e| format!("Could not read the workspace ({e})."))?;
    if reply.ok {
        Ok(reply.data)
    } else {
        Err(reply
            .error
            .unwrap_or_else(|| "The operation failed.".into()))
    }
}

pub struct Request {
    pub data: Value,
    pub started: Instant,
}

pub struct Update {
    pub action: String,
    pub result: Result<Workspace, String>,
    pub started: Instant,
}

fn poll_plan(failures: u8) -> (Duration, Option<&'static str>) {
    match failures {
        0 => (Duration::from_millis(550), Some("poll")),
        1..=5 => (Duration::from_secs(2 << (failures - 1)), Some("state")),
        _ => (Duration::from_secs(30), None),
    }
}

pub fn connect(repo: String) -> (Sender<Request>, async_channel::Receiver<Update>) {
    let (tx, rx) = mpsc::channel::<Request>();
    let (out, updates) = async_channel::bounded(4);
    let (sync, changes) = mpsc::channel::<Option<String>>();
    let sync_repo = repo.clone();
    let sync_out = out.clone();
    std::thread::spawn(move || {
        let mut target = None;
        loop {
            let event = if target.is_none() {
                changes.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else {
                changes.recv_timeout(Duration::from_secs(30))
            };
            match event {
                Ok(branch) => target = branch,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if let Some(branch) = &target {
                let started = Instant::now();
                if let Err(error) =
                    dispatch(&json!({"action":"sync_tick","repo":sync_repo,"branch":branch}))
                {
                    if sync_out
                        .send_blocking(Update {
                            action: "sync_tick".into(),
                            result: Err(error),
                            started,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        let mut enabled_branch = None;
        let mut version = None;
        let mut refresh = true;
        let mut failures = 0u8;
        loop {
            let (delay, read) = poll_plan(failures);
            let mut timed = false;
            let Request { mut data, started } = if refresh {
                refresh = false;
                Request {
                    data: json!({"action":"state"}),
                    started: Instant::now(),
                }
            } else {
                match rx.recv_timeout(delay) {
                    Ok(request) => request,
                    Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        let (Some(v), Some(method)) = (version, read) else {
                            continue;
                        };
                        timed = true;
                        Request {
                            data: if method == "poll" {
                                json!({"action":"poll","version":v})
                            } else {
                                json!({"action":"state"})
                            },
                            started: Instant::now(),
                        }
                    }
                }
            };
            let action = if timed {
                "poll"
            } else {
                data["action"].as_str().unwrap()
            }
            .to_owned();
            if action == "reload" {
                data = json!({"action":"state"});
            }
            data["repo"] = Value::String(repo.clone());
            let result = match dispatch(&data) {
                Ok(Some(mut workspace)) => {
                    let target = (workspace.sync != "off"
                        && !workspace.sync.is_empty()
                        && !workspace.branch.is_empty())
                    .then(|| workspace.branch.clone());
                    if target != enabled_branch {
                        enabled_branch = target.clone();
                        let _ = sync.send(target);
                    }
                    let source = if workspace.tab == "changes" {
                        &workspace.diff
                    } else {
                        workspace.content.as_deref().unwrap_or_default()
                    };
                    let mut offset = 0;
                    workspace.lines = source
                        .split_inclusive('\n')
                        .map(|line| {
                            let start = offset;
                            offset += line.len();
                            start..start + line.trim_end_matches(['\r', '\n']).len()
                        })
                        .collect();
                    workspace.widest_line = workspace
                        .lines
                        .iter()
                        .enumerate()
                        .max_by_key(|(_, line)| line.len())
                        .map(|(i, _)| i);
                    version = Some(workspace.version);
                    failures = 0;
                    Ok(workspace)
                }
                Ok(None) if data["action"] == "poll" => continue,
                Ok(None) => Err("No workspace was returned.".into()),
                Err(error) => Err(error),
            };
            if result.is_err() {
                refresh = !matches!(action.as_str(), "state" | "poll" | "reload");
                if !refresh && version.is_some() {
                    failures = failures.saturating_add(1);
                }
            }
            if out
                .send_blocking(Update {
                    action,
                    result,
                    started,
                })
                .is_err()
            {
                break;
            }
        }
    });
    (tx, updates)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        env, fs,
        os::unix::fs::DirBuilderExt,
        path::PathBuf,
        process::Command,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn failed_polls_force_bounded_full_reads() {
        assert_eq!(poll_plan(0).1, Some("poll"));
        for n in 1..=5 {
            assert_eq!(poll_plan(n).1, Some("state"));
            assert!(poll_plan(n).0 > poll_plan(n - 1).0);
        }
        assert_eq!(poll_plan(6).1, None);
        assert_eq!(poll_plan(u8::MAX).1, None);
    }

    const CHILD: &str = "GROVE_WORKER_TEST_REPO";
    const FILE: &str = "雪.txt";
    const ORIGINAL: &str = "abc\r\n🦀\r\n\r\né";
    const PRIVATE: &str = "私の案\r\nok\r\n";
    const DIRTY: &str = "owner's uncommitted work\n";

    fn run_isolated() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("grove-worker-{}-{nonce}", std::process::id()));
        let home = root.join("private");
        let repo = root.join("local project");
        let mut dirs = fs::DirBuilder::new();
        dirs.mode(0o700).create(&root).unwrap();

        let name = concat!(module_path!(), "::worker_recovers_after_stale_edit");
        let mut child = Command::new(env::current_exe().unwrap());
        for (key, _) in env::vars_os() {
            let name = key.to_string_lossy();
            if name.starts_with("GIT_") || name.starts_with("GROVE_") {
                child.env_remove(key);
            }
        }
        let result = child
            .args(["--exact", name.split_once("::").unwrap().1, "--nocapture"])
            .env(CHILD, &repo)
            .env("HOME", &root)
            .env("GROVE_HOME", &home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "")
            .output();
        let disk = fs::read(repo.join(FILE));
        fs::remove_dir_all(&root).unwrap();
        let output = result.unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(
            disk.expect("inner test did not create its fixture"),
            DIRTY.as_bytes()
        );
    }

    #[test]
    fn worker_recovers_after_stale_edit() {
        let Some(repo) = env::var_os(CHILD) else {
            return run_isolated();
        };
        let repo = PathBuf::from(repo);
        let root = repo.parent().unwrap();
        assert_eq!(root, fs::canonicalize(root).unwrap());
        assert_eq!(
            root.parent().unwrap(),
            env::temp_dir().canonicalize().unwrap()
        );
        assert!(
            root.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("grove-worker-")
        );
        assert_eq!(root, PathBuf::from(env::var_os("HOME").unwrap()));
        assert_eq!(repo, root.join("local project"));
        let home = root.join("private");
        assert_eq!(home, PathBuf::from(env::var_os("GROVE_HOME").unwrap()));
        fs::DirBuilder::new().mode(0o700).create(&home).unwrap();
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .current_dir(&repo)
                .args([
                    "-c",
                    "user.name=Tester",
                    "-c",
                    "user.email=test@example.invalid",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?} failed with {output:?}"
            );
            String::from_utf8(output.stdout)
                .unwrap()
                .trim_end()
                .to_owned()
        };
        git(&["init", "-q", "-b", "main", "--template="]);
        fs::write(repo.join(FILE), ORIGINAL).unwrap();
        git(&["add", "--", FILE]);
        git(&["commit", "-qm", "Unicode fixture"]);
        let head = git(&["rev-parse", "HEAD"]);
        fs::write(repo.join(FILE), DIRTY).unwrap();
        let status = git(&["status", "--porcelain", "-z"]);

        let (tx, updates) = connect(repo.to_str().unwrap().to_owned());
        let (forward, inbox) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            while let Ok(update) = updates.recv_blocking() {
                if forward.send(update).is_err() {
                    break;
                }
            }
        });
        let next = |action: &str| {
            let update = inbox
                .recv_timeout(Duration::from_secs(20))
                .unwrap_or_else(|e| panic!("waiting for {action} failed with {e}"));
            assert_eq!(update.action, action);
            update
        };
        let request = |data: Value| {
            let action = data["action"].as_str().unwrap().to_owned();
            let started = Instant::now();
            tx.send(Request { data, started }).unwrap();
            let update = next(&action);
            assert_eq!(update.started, started);
            update.result
        };

        let initial = next("state").result.unwrap();
        assert_eq!(initial.branch, "main");
        assert_eq!(initial.head, head);
        assert_eq!(initial.sync, "off");

        let opened = request(json!({"action":"open", "path":FILE})).unwrap();
        assert_eq!(opened.path, FILE);
        assert_eq!(opened.content.as_deref(), Some(ORIGINAL));
        assert!(!opened.edited);
        assert_eq!(opened.lines, [0..3, 5..9, 11..11, 13..15]);
        assert_eq!(opened.widest_line, Some(1));

        let edit = |body: &str| {
            json!({
                "action":"edit", "path":FILE, "head":opened.head,
                "body":body, "expected_version":opened.version
            })
        };
        let saved = request(edit(PRIVATE)).unwrap();
        assert!(saved.edited);
        assert_eq!(saved.content.as_deref(), Some(PRIVATE));
        assert_eq!(saved.version, opened.version + 1);
        assert_eq!(saved.lines, [0..9, 11..13]);
        assert_eq!(saved.widest_line, Some(0));

        let rejected = request(edit("stale overwrite\n"));
        assert_eq!(rejected.err().as_deref(), Some("stale_version"));

        // The worker must deliver recovery without another request.
        let restored = next("state").result.unwrap();
        assert_eq!(restored.version, saved.version);
        assert_eq!(restored.path, FILE);
        assert!(restored.edited);
        assert_eq!(restored.content.as_deref(), Some(PRIVATE));
        assert_eq!(restored.lines, saved.lines);

        let held = root.join("held-private");
        assert!(!held.try_exists().unwrap());
        fs::rename(&home, &held).unwrap();
        drop(fs::File::create_new(&home).unwrap());
        let poll = inbox.recv_timeout(Duration::from_secs(20));
        fs::remove_file(&home).unwrap();
        fs::rename(&held, &home).unwrap();
        let poll = poll.unwrap();
        assert_eq!(poll.action, "poll");
        assert!(poll.result.is_err());
        // Timed full reads also report poll.
        let recovered = next("poll").result.unwrap();
        assert_eq!(recovered.version, saved.version);
        assert_eq!(recovered.path, FILE);
        assert!(recovered.edited);
        assert_eq!(recovered.content.as_deref(), Some(PRIVATE));

        let changes = request(json!({
            "action":"tab", "tab":"changes", "expected_version":restored.version
        }))
        .unwrap();
        assert_eq!(changes.diff_source, "private");
        assert!(
            changes
                .lines
                .iter()
                .any(|r| &changes.diff[r.clone()] == "+私の案")
        );
        assert_eq!(fs::read(repo.join(FILE)).unwrap(), DIRTY.as_bytes());
        assert_eq!(git(&["rev-parse", "HEAD"]), head);
        assert_eq!(git(&["status", "--porcelain", "-z"]), status);
    }
}
