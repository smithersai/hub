use super::*;
use crate::{repository::age, theme::*, views::shell_arg};
use gpui::{Div, ListHorizontalSizingBehavior, div, rgb, uniform_list};

fn message(author: &str, body: &str, created: i64) -> Div {
    panel()
        .child(
            bar()
                .child(avatar(author))
                .child(strong(author))
                .child(note(age(created))),
        )
        .child(
            div()
                .p(px(17.))
                .line_height(px(22.))
                .child(body.to_string()),
        )
}

fn status(value: &str) -> Div {
    badge(value)
        .when(matches!(value, "failed" | "error"), |e| {
            e.bg(rgb(0x4b3029)).text_color(rgb(DANGER))
        })
        .when(matches!(value, "running" | "waiting"), |e| {
            e.bg(rgb(0x463c24)).text_color(rgb(GOLD))
        })
}

impl Grove {
    fn compose(&self, label: &str, w: &Window, cx: &mut Context<Self>) -> Div {
        col()
            .gap(px(11.))
            .child(field(
                &self.body,
                if self.state.tab == "chat" && w.viewport_size().height < px(640.) {
                    70.
                } else {
                    100.
                },
                w,
                cx,
            ))
            .child(row().child(note("⌘↵ to send")).child(space()).child(button(
                "send",
                label,
                "",
                json!({"action":"submit"}),
                true,
                cx,
            )))
    }

    pub fn issues(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let s = &self.state;
        if let Some(issue) = s.issues.iter().find(|i| i.id == s.selected) {
            let mut page = col()
                .gap(px(16.))
                .child(
                    row().child(
                        control(
                            "issues-back",
                            "Back to issues",
                            json!({"action":"select","selected":0}),
                            cx,
                        )
                        .text_color(rgb(ACCENT))
                        .hover(|s| s.underline())
                        .child(icon("back", 16., ACCENT))
                        .child("Issues"),
                    ),
                )
                .child(
                    row()
                        .child(heading(&issue.title))
                        .child(note(format!("#{}", issue.id)))
                        .child(space())
                        .child(badge(if issue.open { "Open" } else { "Closed" }))
                        .child(button(
                            "toggle",
                            if issue.open {
                                "Close issue"
                            } else {
                                "Reopen issue"
                            },
                            "issues",
                            json!({"action":"toggle","selected":issue.id}),
                            false,
                            cx,
                        )),
                )
                .child(message(
                    &issue.author,
                    if issue.body.is_empty() {
                        "No description provided."
                    } else {
                        &issue.body
                    },
                    issue.created,
                ));
            for comment in &issue.comments {
                page = page.child(message(&comment.author, &comment.body, comment.created));
            }
            return page
                .child(strong("Add a comment"))
                .child(self.compose("Comment", w, cx));
        }
        let count = s.issues.iter().filter(|i| i.open).count();
        let mut list = panel().child(
            bar()
                .child(icon("issues", 17., ACCENT))
                .child(strong(format!("{count} Open")))
                .child(note(format!("{} Closed", s.issues.len() - count))),
        );
        if s.issues.is_empty() {
            list = list.child(blank(
                "issues",
                "No issues yet",
                "Open an issue to discuss a bug or plan a change.",
            ));
        }
        for issue in &s.issues {
            list = list.child(
                control(
                    format!("issue-{}", issue.id),
                    &issue.title,
                    json!({"action":"select","selected":issue.id}),
                    cx,
                )
                .gap(px(13.))
                .px(px(17.))
                .py(px(13.))
                .border_b_1()
                .border_color(rgb(BORDER))
                .hover(|s| s.bg(rgb(WASH)))
                .child(if issue.open {
                    icon("issues", 17., ACCENT)
                } else {
                    icon("check", 17., MUTED)
                })
                .child(
                    col()
                        .flex_1()
                        .gap(px(4.))
                        .child(strong(&issue.title).text_size(px(16.)))
                        .child(note(format!(
                            "#{} opened {} by {}",
                            issue.id,
                            age(issue.created),
                            issue.author
                        ))),
                )
                .when(!issue.open, |e| e.child(note("Closed")))
                .child(icon("chat", 15., MUTED))
                .child(note(issue.comments.len().to_string())),
            );
        }
        col()
            .gap(px(17.))
            .child(row().child(heading("Issues")).child(space()).child(button(
                "new-issue",
                "New issue",
                "plus",
                dialog("new_issue"),
                true,
                cx,
            )))
            .child(list)
    }

    pub fn chat(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let mut page = col().gap(px(17.)).child(heading("Repository chat"));
        if self.state.chat.is_empty() {
            page = page.child(
                panel().child(
                    blank(
                        "chat",
                        "Start a conversation",
                        "Messages stay with this repository and are visible to connected agents.",
                    )
                    .when(w.viewport_size().height < px(640.), |e| e.py(px(4.))),
                ),
            );
        }
        for m in &self.state.chat {
            page = page.child(message(&m.author, &m.body, m.created));
        }
        page.child(self.compose("Send message", w, cx))
    }

    pub fn runs(&self, cx: &mut Context<Self>) -> Div {
        let mut list = panel().child(
            bar()
                .child(icon("runs", 17., MUTED))
                .child(strong("Runs"))
                .child(space())
                .child(note("Started by CLI or API")),
        );
        if self.state.runs.is_empty() {
            list = list.child(blank(
                "runs",
                "No runs yet",
                "Start a sandbox job with the Grove CLI or API. Results and logs will appear here.",
            ));
        }
        for run in &self.state.runs {
            list = list.child(
                control(
                    format!("run-{}", run.id),
                    &run.command,
                    dialog(&format!("run-{}", run.id)),
                    cx,
                )
                .gap(px(13.))
                .px(px(17.))
                .py(px(13.))
                .border_b_1()
                .border_color(rgb(BORDER))
                .hover(|s| s.bg(rgb(WASH)))
                .child(status(&run.status))
                .child(
                    col()
                        .flex_1()
                        .gap(px(4.))
                        .child(strong(&run.command).font_family(MONO))
                        .child(note(format!(
                            "#{} · {} · {}",
                            run.id, run.branch, run.location
                        ))),
                )
                .child(note(age(run.created / 1000))),
            );
        }
        list
    }
    pub fn run_details(&self, name: &str, cx: &mut Context<Self>) -> Div {
        let Some(run) = self
            .state
            .runs
            .iter()
            .find(|r| name == format!("run-{}", r.id))
        else {
            return blank("runs", "Run unavailable", "Refresh to see the latest runs.");
        };
        let mut view = col()
            .gap(px(13.))
            .child(
                row()
                    .child(status(&run.status))
                    .child(strong(format!("#{}", run.id)))
                    .child(note(format!("{} · {}", run.branch, run.location)))
                    .when_some(run.exit_code, |e, c| e.child(note(format!("Exit {c}")))),
            )
            .child(div().font_family(MONO).child(run.command.clone()))
            .child(
                div()
                    .rounded(px(7.))
                    .p(px(14.))
                    .bg(rgb(PINE))
                    .text_color(rgb(CREAM))
                    .font_family(MONO)
                    .text_size(px(12.))
                    .child(if run.log.is_empty() {
                        "No output".into()
                    } else {
                        run.log.clone()
                    }),
            )
            .child(row().child(button(
                "copy-log",
                "Copy log",
                "copy",
                json!({"action":"copy","text":run.log}),
                false,
                cx,
            )));
        if run.has_changes {
            view = view
                .child(note("Retrieve the changes from this run using the CLI."))
                .child(div().font_family(MONO).child(format!(
                    "{} run_changes --repo {} --id {}",
                    self.cli,
                    shell_arg(&self.repo),
                    run.id
                )));
        }
        view
    }
    pub fn changes(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let s = &self.state;
        let top = bar()
            .child(icon("changes", 17., ACCENT))
            .child(strong(match s.diff_source.as_str() {
                "commit" => "Latest commit",
                "private" => "Private edits",
                _ => "Changes",
            }))
            .child(badge(&s.branch))
            .child(space())
            .child(button(
                "return-code",
                "Back to code",
                "back",
                tab("code"),
                false,
                cx,
            ));
        let mut result = panel().child(top);
        if s.diff.is_empty() {
            result = result.child(blank(
                "check",
                "No changes to show",
                "There is no diff for the selected branch.",
            ));
        } else {
            result = result.child(self.source(&s.diff, w, cx));
        }
        col()
            .gap(px(11.))
            .child(result)
            .when(s.diff_source == "private", |e| {
                e.child(note("Export private changes with the Grove CLI."))
                    .child(div().font_family(MONO).text_size(px(12.)).child(format!(
                        "{} export --repo {}",
                        self.cli,
                        shell_arg(&self.repo)
                    )))
            })
    }

    pub fn source(&self, text: &str, w: &Window, cx: &mut Context<Self>) -> Div {
        if text.is_empty() {
            return div().p(px(18.)).child(note("Empty file"));
        }
        let n = self.state.lines.len();
        let height = ((n as f32) * 22.)
            .min(f32::from(w.bounds().size.height) - 285.)
            .max(24.);
        let list = uniform_list(
            "source",
            n,
            cx.processor(|s, range: std::ops::Range<usize>, w, _| {
                let width = w.bounds().size.width.min(px(1330.));
                let margin = if width < px(920.) { 46. } else { 86. };
                let diff = s.state.tab == "changes";
                let src = if diff {
                    &s.state.diff
                } else {
                    s.state.content.as_deref().unwrap_or_default()
                };
                range
                    .map(|i| {
                        let line = &src[s.state.lines[i].clone()];
                        let shade = if !diff {
                            WHITE
                        } else if line.starts_with("@@") {
                            0x163f46
                        } else if line.starts_with('+') {
                            0x194b32
                        } else if line.starts_with('-') {
                            0x4b3029
                        } else {
                            WHITE
                        };
                        row()
                            .h(px(22.))
                            .min_w(width - px(margin))
                            .bg(rgb(shade))
                            .font_family(MONO)
                            .text_size(px(13.))
                            .child(
                                div()
                                    .w(px(47.))
                                    .flex_none()
                                    .pr(px(9.))
                                    .text_right()
                                    .text_color(rgb(MUTED))
                                    .text_size(px(12.))
                                    .child((i + 1).to_string()),
                            )
                            .child(div().whitespace_nowrap().child(line.replace('\t', "    ")))
                    })
                    .collect::<Vec<_>>()
            }),
        )
        .track_scroll(&self.list)
        .h(px(height))
        .w_full()
        .with_width_from_item(self.state.widest_line)
        .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained);
        div().py(px(10.)).child(list)
    }
}
