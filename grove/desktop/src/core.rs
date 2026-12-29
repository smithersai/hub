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
pub struct Workspace {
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
        loop {
            let Request { mut data, started } = if refresh {
                refresh = false;
                Request {
                    data: json!({"action":"state"}),
                    started: Instant::now(),
                }
            } else {
                match rx.recv_timeout(Duration::from_millis(550)) {
                    Ok(request) => request,
                    Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        let Some(v) = version else { continue };
                        Request {
                            data: json!({"action":"poll","version":v}),
                            started: Instant::now(),
                        }
                    }
                }
            };
            let action = data["action"].as_str().unwrap().to_owned();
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
                    Ok(workspace)
                }
                Ok(None) if action == "poll" => continue,
                Ok(None) => Err("No workspace was returned.".into()),
                Err(error) => {
                    // Re-read after a rejected write. Never replay the mutation.
                    refresh = action != "state" && action != "poll";
                    if !refresh {
                        version = None;
                    }
                    Err(error)
                }
            };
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
