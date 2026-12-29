mod assets;
#[cfg(feature = "capture")]
mod capture;
mod core;
mod discussions;
mod input;
mod repository;
mod theme;
mod views;

use crate::{
    core::{Request, Update, Workspace},
    input::{Field, InputEvent},
};
use gpui::{
    App, Bounds, ClipboardItem, Context, Entity, FocusHandle, Focusable, KeyDownEvent,
    PathPromptOptions, QuitMode, ScrollHandle, Task, TitlebarOptions, UniformListScrollHandle,
    Window, WindowBounds, WindowOptions, point, prelude::*, px, size,
};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::mpsc::Sender,
    time::{Duration, Instant},
};

struct Grove {
    repo: String,
    cli: String,
    state: Workspace,
    connection: Option<Sender<Request>>,
    generation: u64,
    pending: bool,
    writing_input: bool,
    error: Option<String>,
    focus: FocusHandle,
    search: Entity<Field>,
    title: Entity<Field>,
    body: Entity<Field>,
    search_dirty: bool,
    draft_dirty: bool,
    queued: Option<Value>,
    debounce: Option<Task<()>>,
    scroll_timer: Option<Task<()>>,
    page: ScrollHandle,
    list: UniformListScrollHandle,
    files: Vec<usize>,
    trace: bool,
}

impl Grove {
    fn new(repo: Option<String>, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        w.focus(&focus, cx);
        let search = cx.new(|cx| Field::new("Search this directory", false, cx));
        let title = cx.new(|cx| Field::new("Issue title", false, cx));
        let body = cx.new(|cx| Field::new("Write a comment…", true, cx));
        for input in [&search, &title, &body] {
            cx.subscribe_in(input, w, |s, field, e: &InputEvent, w, cx| match e {
                InputEvent::Edit => {
                    if *field == s.search {
                        s.search_dirty = true;
                        s.filter(cx);
                    } else {
                        s.draft_dirty = true;
                    }
                    s.schedule(cx);
                    cx.notify();
                }
                InputEvent::Submit if *field == s.search => s.flush(w, cx),
                InputEvent::Submit if *field == s.title => w.focus(&s.body.focus_handle(cx), cx),
                InputEvent::Submit => s.submit(w, cx),
            })
            .detach();
        }
        let mut view = Self {
            repo: String::new(),
            cli: views::cli_command(),
            state: Workspace::default(),
            connection: None,
            generation: 0,
            pending: false,
            writing_input: false,
            error: None,
            focus,
            search,
            title,
            body,
            search_dirty: false,
            draft_dirty: false,
            queued: None,
            debounce: None,
            scroll_timer: None,
            page: ScrollHandle::new(),
            list: UniformListScrollHandle::new(),
            files: Vec::new(),
            trace: std::env::var_os("GROVE_TRACE").is_some(),
        };
        if let Some(path) = repo {
            view.open(path, w, cx);
        }
        #[cfg(feature = "capture")]
        capture::start(w, cx);
        view
    }

    fn open(&mut self, repo: String, w: &mut Window, cx: &mut Context<Self>) {
        self.generation += 1;
        let generation = self.generation;
        self.repo = repo;
        self.pending = true;
        self.writing_input = false;
        self.error = None;
        self.state = Workspace::default();
        self.search_dirty = false;
        self.draft_dirty = false;
        self.queued = None;
        self.scroll_timer = None;
        self.debounce = None;
        self.page = ScrollHandle::new();
        self.list = UniformListScrollHandle::new();
        w.focus(&self.focus, cx);
        let (tx, updates) = core::connect(self.repo.clone());
        self.connection = Some(tx);
        cx.spawn_in(w, async move |view, cx| {
            while let Ok(update) = updates.recv().await {
                if !view
                    .update_in(cx, |view, w, cx| {
                        if generation != view.generation {
                            return false;
                        }
                        view.receive(update, w, cx);
                        true
                    })
                    .unwrap_or(false)
                {
                    break;
                }
            }
        })
        .detach();
        cx.notify();
    }

    fn choose(&self, w: &mut Window, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Open repository".into()),
        });
        cx.spawn_in(w, async move |view, cx| {
            let result = picked.await;
            let _ = view.update_in(cx, |view, w, cx| match result {
                Ok(Ok(Some(paths))) if !paths.is_empty() => match paths[0].to_str() {
                    Some(path) => view.open(path.to_string(), w, cx),
                    None => view.fail("Choose a repository with a UTF-8 path.", cx),
                },
                Ok(Err(e)) => view.fail(e.to_string(), cx),
                _ => {}
            });
        })
        .detach();
    }

    fn fail(&mut self, error: impl Into<String>, cx: &mut Context<Self>) {
        self.error = Some(error.into());
        cx.notify();
    }

    fn filter(&mut self, cx: &Context<Self>) {
        let q = self.search.read(cx).text.to_lowercase();
        self.files = self
            .state
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| q.is_empty() || e.name.to_lowercase().contains(&q))
            .map(|(i, _)| i)
            .collect();
        self.files
            .sort_by_key(|&i| self.state.entries[i].kind != "dir");
    }

    fn receive(&mut self, update: Update, w: &mut Window, cx: &mut Context<Self>) {
        let action = update.action.as_str();
        if !matches!(action, "poll" | "sync_tick") {
            self.pending = false;
            self.writing_input = false;
        }
        let next = match update.result {
            Ok(next) => next,
            Err(error) => {
                if matches!(action, "draft" | "edit" | "issue" | "chat" | "comment") {
                    self.draft_dirty = true;
                }
                if action == "search" {
                    self.search_dirty = true;
                }
                self.queued = None;
                self.fail(error, cx);
                return;
            }
        };
        let old = &self.state;
        let navigated = (
            old.tab.as_str(),
            old.path.as_str(),
            old.branch.as_str(),
            old.selected,
        ) != (
            next.tab.as_str(),
            next.path.as_str(),
            next.branch.as_str(),
            next.selected,
        );
        let new_dialog = next.dialog != old.dialog;
        if navigated || new_dialog {
            self.draft_dirty = false;
            self.search_dirty = false;
            self.scroll_timer = None;
            self.debounce = None;
            w.focus(&self.focus, cx);
        }
        if navigated
            || (next.scroll != old.scroll && action != "scroll" && self.scroll_timer.is_none())
        {
            let offset = point(px(0.), px(-(next.scroll.max(0) as f32)));
            self.page.set_offset(offset);
            self.list.0.borrow().base_handle.set_offset(offset);
        }
        if !self.search_dirty {
            self.search.update(cx, |v, cx| v.load(&next.query, w, cx));
        }
        if !self.draft_dirty {
            self.title.update(cx, |v, cx| v.load(&next.title, w, cx));
            self.body.update(cx, |v, cx| {
                v.hint = match next.dialog.as_str() {
                    "edit" => "File contents",
                    "new_issue" => "Describe the issue…",
                    _ if next.tab == "chat" => "Write a message…",
                    _ => "Write a comment…",
                };
                v.load(&next.body, w, cx);
            });
        }
        if new_dialog {
            match next.dialog.as_str() {
                "new_issue" => w.focus(&self.title.focus_handle(cx), cx),
                "edit" => w.focus(&self.body.focus_handle(cx), cx),
                _ => {}
            }
        }
        if old.repo != next.repo {
            w.set_window_title(&format!("{} — Grove", next.repo));
        }
        self.state = next;
        self.filter(cx);
        if self.trace && action != "poll" {
            let started = update.started;
            let name = update.action.clone();
            let worker_ms = started.elapsed().as_secs_f64() * 1000.;
            eprintln!("Grove {name} response_ms={worker_ms:.2}");
            w.on_next_frame(move |_, _| {
                eprintln!(
                    "Grove {name} response_ms={worker_ms:.2} next_frame_ms={:.2}",
                    started.elapsed().as_secs_f64() * 1000.
                );
            });
        }
        if !self.pending && !matches!(action, "state" | "poll") {
            self.flush(w, cx);
        }
        cx.notify();
    }

    fn schedule(&mut self, cx: &mut Context<Self>) {
        self.debounce = Some(cx.spawn(async move |view, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(180))
                .await;
            let _ = view.update_in(cx, |s, w, cx| s.flush(w, cx));
        }));
    }

    fn flush(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        if let Some(action) = self.queued.take() {
            self.invoke(action, w, cx);
        } else if self.search_dirty {
            self.search_dirty = false;
            self.send(
                json!({"action":"search","query":self.search.read(cx).text}),
                cx,
            );
        } else if self.draft_dirty {
            self.draft_dirty = false;
            self.send(json!({"action":"draft","title":self.title.read(cx).text,"body":self.body.read(cx).text}),cx);
        }
    }

    fn scrolled(&mut self, cx: &mut Context<Self>) {
        self.scroll_timer = Some(cx.spawn(async move |view, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(220))
                .await;
            let _ = view.update(cx, |s, cx| {
                s.scroll_timer = None;
                if s.pending || !s.state.dialog.is_empty() {
                    return;
                }
                let y = if s.virtual_tree()
                    || (s.state.tab == "code" && s.state.content.is_some())
                    || s.state.tab == "changes"
                {
                    s.list.0.borrow().base_handle.offset().y
                } else {
                    s.page.offset().y
                };
                let offset = (-f32::from(y)).max(0.).round() as i64;
                if s.state.scroll != offset {
                    s.send(json!({"action":"scroll","scroll":offset}), cx);
                }
            });
        }));
    }

    fn send(&mut self, mut data: Value, cx: &mut Context<Self>) {
        if !self.state.repo.is_empty() {
            data["expected_version"] = self.state.version.into();
        }
        self.writing_input = matches!(data["action"].as_str(), Some("draft" | "scroll" | "search"));
        let request = Request {
            data,
            started: Instant::now(),
        };
        if let Some(tx) = &self.connection
            && tx.send(request).is_ok()
        {
            self.pending = true;
            self.error = None;
            cx.notify();
        } else {
            self.fail("The workspace closed. Open the repository again.", cx);
        }
    }

    fn invoke(&mut self, data: Value, w: &mut Window, cx: &mut Context<Self>) {
        match data["action"].as_str().unwrap_or_default() {
            "choose" => self.choose(w, cx),
            "dismiss" => {
                self.error = None;
                cx.notify();
            }
            "copy_source" => {
                if let Some(text) = &self.state.content {
                    cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                }
            }
            "copy_readme" => {
                if let Some(text) = &self.state.readme {
                    cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                }
            }
            "copy" => {
                if let Some(text) = data["text"].as_str() {
                    cx.write_to_clipboard(ClipboardItem::new_string(text.into()));
                }
            }
            "submit" => self.submit(w, cx),
            "retry" => self.open(self.repo.clone(), w, cx),
            _ if self.pending => {
                // Serialize follow-up gestures behind debounced input writes.
                if self.writing_input && self.queued.is_none() {
                    self.queued = Some(data);
                }
            }
            _ => self.send(data, cx),
        }
    }
    fn submit(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.pending && (!self.writing_input || self.queued.is_some()) {
            return;
        }
        let state = &self.state;
        let body = &self.body.read(cx).text;
        let request = match state.dialog.as_str() {
            "new_issue" => json!({"action":"issue","title":self.title.read(cx).text,"body":body}),
            "edit" => json!({"action":"edit","path":state.path,"head":state.head,"body":body}),
            "" if state.tab == "chat" => json!({"action":"chat","body":body}),
            "" if state.tab == "issues" && state.selected > 0 => {
                json!({"action":"comment","selected":state.selected,"body":body})
            }
            _ => return,
        };
        self.draft_dirty = false;
        self.invoke(request, w, cx);
    }
    fn keys(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let k = &event.keystroke;
        match (k.modifiers.platform, k.key.as_str()) {
            (true, "q" | "w") => w.remove_window(),
            (true, "o") => self.choose(w, cx),
            (true, "r") if self.connection.is_some() => {
                self.invoke(json!({"action":"refresh"}), w, cx)
            }
            (true, "f")
                if self.state.tab == "code"
                    && self.state.content.is_none()
                    && self.state.dialog.is_empty() =>
            {
                w.focus(&self.search.focus_handle(cx), cx)
            }
            (true, "s") if self.state.dialog == "edit" => self.submit(w, cx),
            (false, "escape") if !self.state.dialog.is_empty() => self.invoke(dialog(""), w, cx),
            (false, "escape") => w.focus(&self.focus, cx),
            (false, "tab") if k.modifiers.shift => w.focus_prev(cx),
            (false, "tab") => w.focus_next(cx),
            _ => return,
        }
        cx.stop_propagation();
    }
}

fn dialog(name: &str) -> Value {
    json!({"action":"dialog","dialog":name})
}
fn tab(name: &str) -> Value {
    json!({"action":"tab","tab":name})
}
fn path(name: &str) -> Value {
    json!({"action":"open","path":name})
}

fn main() {
    let mut args = std::env::args().skip(1);
    let repo = match (args.next().as_deref(), args.next(), args.next()) {
        (None, None, None) => None,
        (Some("--repo"), Some(p), None) if Path::new(&p).is_absolute() => Some(p),
        _ => {
            eprintln!("Usage: grove-desktop [--repo /absolute/path]");
            std::process::exit(2)
        }
    };
    gpui_platform::application()
        .with_assets(assets::Artwork)
        .with_quit_mode(QuitMode::LastWindowClosed)
        .run(move |cx: &mut App| {
            let bounds = Bounds::centered(None, size(px(1220.), px(810.)), cx);
            let options = WindowOptions {
                #[cfg(feature = "capture")]
                show: std::env::var_os("GROVE_CAPTURE").is_none(),
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(760.), px(530.))),
                titlebar: Some(TitlebarOptions {
                    title: Some("Grove".into()),
                    appears_transparent: true,
                    traffic_light_position: Some(point(px(18.), px(25.))),
                }),
                ..Default::default()
            };
            cx.open_window(options, move |w, cx| cx.new(|cx| Grove::new(repo, w, cx)))
                .detach_and_log_err(cx);
            if !cfg!(feature = "capture") || std::env::var_os("GROVE_CAPTURE").is_none() {
                cx.activate(true);
            }
        });
}
