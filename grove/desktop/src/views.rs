use super::*;
use crate::theme::*;
use gpui::{Div, FontWeight, ObjectFit, Role, StyledImage, WindowControlArea, div, img, rgb, rgba};

pub(crate) fn forest(height: f32) -> Div {
    div()
        .w_full()
        .h(px(height))
        .flex_none()
        .rounded(px(8.))
        .bg(rgb(TEAL))
        .overflow_hidden()
        .child(
            img("forest.webp")
                .size_full()
                .rounded(px(8.))
                .object_fit(ObjectFit::Cover),
        )
}

fn logo() -> Div {
    row()
        .flex_none()
        .gap(px(5.))
        .child(icon("sprout", 28., CREAM))
        .child(
            div()
                .font_family(SERIF)
                .italic()
                .text_size(px(26.))
                .line_height(px(32.))
                .child("Grove"),
        )
}

fn problem(message: &str) -> String {
    match message {
        "stale_version" => {
            "The workspace changed. Check the latest version before trying again.".into()
        }
        "stale_head" | "stale_selection" => {
            "The file changed. Review the current version before saving.".into()
        }
        "project_not_found" | "invalid_repo" | "not_a_repository" | "not_a_git_repository" => {
            "Choose the root folder of an existing Git repository.".into()
        }
        "not_text" => "This file cannot be opened as text.".into(),
        "home_must_be_private" => "The Grove data folder must belong to you and be private.".into(),
        "invalid_issue" => "Give the issue a title and try again.".into(),
        _ => message.replace('_', " "),
    }
}

impl Grove {
    fn header(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let state = &self.state;
        let narrow = w.bounds().size.width < px(930.);
        let loaded = !state.repo.is_empty();
        let header = row()
            .flex_none()
            .h(px(63.))
            .pl(px(94.))
            .pr(px(26.))
            .gap(px(17.))
            .bg(rgb(FOREST))
            .text_color(rgb(CREAM))
            .window_control_area(WindowControlArea::Drag)
            .child(logo())
            .when(loaded, |e| {
                e.child(div().h(px(21.)).w(px(1.)).bg(rgb(0x456559)))
                    .child(
                        row()
                            .text_size(px(15.))
                            .gap(px(9.))
                            .child(div().min_w_0().truncate().child(state.owner.clone()))
                            .child(div().text_color(rgb(0x97b29e)).child("/"))
                            .child(strong(&state.repo)),
                    )
                    .when(!narrow, |e| {
                        e.child(
                            row()
                                .flex_none()
                                .text_color(rgb(0xd1e1c8))
                                .text_size(px(12.))
                                .gap(px(5.))
                                .child(icon("device", 15., 0xd1e1c8))
                                .child("Local"),
                        )
                    })
            })
            .child(space())
            .when(self.pending && !self.writing_input && loaded, |e| {
                e.child(
                    div()
                        .text_color(rgb(0xcfe2c5))
                        .text_size(px(12.))
                        .child("Updating…"),
                )
            })
            .when(loaded, |e| {
                e.child(
                    control(
                        "choose",
                        "Open another repository",
                        json!({"action":"choose"}),
                        cx,
                    )
                    .h(px(34.))
                    .px(px(8.))
                    .rounded(px(6.))
                    .hover(|s| s.bg(rgb(0x285449)))
                    .child(icon("open", 18., CREAM))
                    .when(!narrow, |e| e.child("Open repository")),
                )
                .child(
                    control("connect", "Manage agent connection", dialog("connect"), cx)
                        .flex_none()
                        .h(px(34.))
                        .px(px(14.))
                        .rounded(px(8.))
                        .bg(rgb(CREAM))
                        .text_color(rgb(FOREST))
                        .hover(|s| s.bg(rgb(0xe6f1b7)))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(icon("agent", 17., FOREST))
                        .child(if state.agents.is_empty() {
                            "Connect agent".to_string()
                        } else {
                            format!("Agents · {}", state.agents.len())
                        }),
                )
            });
        col().flex_none().child(header).when(loaded, |e| {
            let mut tabs = row()
                .h(px(49.))
                .px(px(30.))
                .gap(px(10.))
                .border_b_1()
                .border_color(rgb(BORDER))
                .bg(rgb(WHITE));
            for (name, label) in [
                ("code", "Code"),
                ("issues", "Issues"),
                ("changes", "Changes"),
                ("runs", "Runs"),
                ("chat", "Chat"),
            ] {
                let current = name == state.tab;
                let count = state.issues.iter().filter(|i| i.open).count();
                tabs = tabs.child(
                    control(name, label, tab(name), cx)
                        .relative()
                        .h_full()
                        .px(px(12.))
                        .hover(|s| s.bg(rgb(WASH)))
                        .text_color(rgb(if current { FOREST } else { MUTED }))
                        .font_weight(if current {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .child(icon(name, 17., if current { ACCENT } else { MUTED }))
                        .child(label)
                        .when(name == "issues" && count > 0, |e| {
                            e.child(badge(count.to_string()))
                        })
                        .when(current, |e| {
                            e.child(
                                div()
                                    .absolute()
                                    .bottom_0()
                                    .left_0()
                                    .right_0()
                                    .h(px(3.))
                                    .rounded_t_md()
                                    .bg(rgb(ACCENT)),
                            )
                        }),
                );
            }
            e.child(
                tabs.child(space()).child(
                    control(
                        "refresh",
                        "Refresh repository",
                        json!({"action":"refresh"}),
                        cx,
                    )
                    .size(px(32.))
                    .rounded(px(6.))
                    .justify_center()
                    .hover(|s| s.bg(rgb(HOVER)))
                    .child(icon("refresh", 16., MUTED)),
                ),
            )
        })
    }

    fn welcome(&self, cx: &mut Context<Self>) -> Div {
        col().flex_1().justify_center().items_center().child(panel().w(px(460.)).shadow_sm()
            .child(forest(172.))
            .child(col().p(px(28.)).gap(px(13.))
                .child(div().font_family(SERIF).text_size(px(29.)).line_height(px(36.)).child(
                    if self.pending { "Opening repository…" } else { "Open a local repository" }))
                .child(note("Choose an existing Git folder on this Mac. Read branches and make private edits while offline."))
                .when(!self.pending,|e| e.child(row().mt(px(8.))
                    .child(button("choose","Open repository","open",json!({"action":"choose"}),true,cx))
                    .when(!self.repo.is_empty(), |e| e.child(button("retry","Retry","refresh",json!({"action":"retry"}),false,cx)))
                    .child(space()).child(note("⌘O"))))))
    }

    fn alert(&self, error: &str, cx: &mut Context<Self>) -> Div {
        row()
            .px(px(16.))
            .py(px(9.))
            .bg(rgb(0xffeee6))
            .text_color(rgb(DANGER))
            .child(div().flex_1().child(problem(error)))
            .child(
                control(
                    "dismiss",
                    "Dismiss message",
                    json!({"action":"dismiss"}),
                    cx,
                )
                .size(px(24.))
                .justify_center()
                .child(icon("close", 16., DANGER)),
            )
    }

    fn connection(&self, cx: &mut Context<Self>) -> Div {
        let mut body = col().gap(px(15.)).child(
            row()
                .child(icon("folder", 17., ACCENT))
                .child(strong(&self.state.repo)),
        );
        for agent in &self.state.agents {
            body = body.child(
                row()
                    .child(avatar(&agent.name))
                    .child(
                        col()
                            .flex_1()
                            .child(strong(&agent.name))
                            .child(note(format!("{}  ·  {}", agent.location, agent.branch))),
                    )
                    .child(button(
                        format!("revoke-{}", agent.id),
                        "Disconnect",
                        "",
                        json!({"action":"revoke","id":agent.id}),
                        false,
                        cx,
                    )),
            );
        }
        if let Some(invite) = &self.state.pairing {
            let command = format!(
                "{} connect --repo {} --code {} --name NAME",
                self.cli,
                shell_arg(&self.repo),
                shell_arg(&invite.code)
            );
            body = body.child(note("Give this command to the local agent you want to connect. Replace NAME with its name. The invitation lasts three minutes."))
                .child(col().p(px(12.)).gap(px(10.)).bg(rgb(WASH)).rounded(px(7.))
                    .child(div().font_family(MONO).text_size(px(12.)).child(command.clone()))
                    .child(row().child(button("copy-invite","Copy command","copy",json!({"action":"copy","text":command}),false,cx))))
                .child(row().justify_center().child(strong(&invite.code).font_family(MONO).text_size(px(23.)).line_height(px(32.))));
            if invite.name.is_empty() {
                body = body.child(note("Waiting for the agent to request approval…"));
            } else {
                body = body.child(strong(format!("Approve {}?",invite.name)))
                    .child(note("Confirm the code matches the one shown by this agent. Approval shares this repository’s files, discussions and workspace controls, including private edits."))
                    .child(button("approve","Approve matching code","check",json!({"action":"approve","code":invite.code}),true,cx));
            }
            body.child(
                row()
                    .child(button(
                        "cancel-invite",
                        "Cancel invitation",
                        "",
                        json!({"action":"cancel_pair"}),
                        false,
                        cx,
                    ))
                    .child(button(
                        "replace-invite",
                        "Replace invitation",
                        "refresh",
                        json!({"action":"pair"}),
                        false,
                        cx,
                    )),
            )
        } else {
            body.child(note("Connect a local agent to this repository. It can follow your view, navigate files, edit private copies and take part in discussions once you approve it."))
                .child(row().child(button("pair","Create invitation","agent",json!({"action":"pair"}),true,cx)))
        }
    }

    fn modal(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let state = &self.state;
        let name = state.dialog.as_str();
        let mut width = 502.;
        let (label,contents) = match name {
            "branch" => ("Switch branches", self.branches(cx)),
            "connect" => ("Connect agent", self.connection(cx)),
            "history" => { width = 675.; ("Commits",self.history(cx)) }
            "new_issue" => { width = 622.; ("New issue", col().gap(px(13.))
                .child(strong("Title")).child(field(&self.title,37.,w,cx))
                .child(strong("Description")).child(field(&self.body,154.,w,cx))
                .child(row().child(note("⌘↵ to submit")).child(space())
                    .child(button("create","Create issue","",json!({"action":"submit"}),true,cx)))) }
            "edit" => {
                width = (f32::from(w.bounds().size.width)-105.).min(940.);
                ("Edit private copy", col().gap(px(12.)).child(strong(&state.path))
                    .child(field(&self.body,(f32::from(w.bounds().size.height)-330.).clamp(150.,535.),w,cx).font_family(MONO).text_size(px(13.)))
                    .child(row().child(note("The working tree and branch stay unchanged."))
                        .child(space()).child(button("save","Save private edit","check",json!({"action":"submit"}),true,cx))))
            }
            "discard" => ("Discard private edit?",col().gap(px(15.)).child(strong(&state.path))
                .child(note("The saved private version of this file will be removed. This cannot be undone."))
                .child(row().child(space()).child(button("keep","Keep edit","",dialog(""),false,cx))
                    .child(button("discard","Discard edit","",json!({"action":"discard","path":state.path}),false,cx).text_color(rgb(DANGER))))),
            _ if name.starts_with("run-") => {width = 680.; ("Run details",self.run_details(name,cx))}
            _ => ("Workspace",note("This dialog is unavailable in this version of Grove.")),
        };
        let modal = panel()
            .w(px(width))
            .max_h(w.bounds().size.height - px(85.))
            .shadow_xl()
            .child(
                bar()
                    .px(px(20.))
                    .py(px(13.))
                    .child(heading(label))
                    .child(space())
                    .child(
                        control("close", "Close dialog", dialog(""), cx)
                            .size(px(28.))
                            .justify_center()
                            .rounded(px(6.))
                            .hover(|s| s.bg(rgb(HOVER)))
                            .child(icon("close", 18., MUTED)),
                    ),
            )
            .when_some(self.error.as_deref(), |e, err| e.child(self.alert(err, cx)))
            .child(
                div()
                    .id("modal-content")
                    .overflow_y_scroll()
                    .min_h_0()
                    .p(px(20.))
                    .child(contents),
            );
        div()
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgba(0x09282166))
            .occlude()
            .child(modal)
    }
}

pub(crate) fn cli_command() -> String {
    let Some(exe) = std::env::current_exe().ok() else {
        return "grove".into();
    };
    let Some(contents) = exe.parent().and_then(Path::parent) else {
        return "grove".into();
    };
    if contents.file_name().is_some_and(|p| p == "Contents") {
        let cli = contents.join("Helpers/grove");
        if let Some(path) = cli.to_str() {
            return shell_arg(path);
        }
    }
    "grove".into()
}

pub(crate) fn shell_arg(input: &str) -> String {
    format!("'{}'", input.replace('\'', "'\\''"))
}

impl Render for Grove {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let modal = !self.state.dialog.is_empty();
        let mut root = col()
            .id("grove")
            .role(Role::Application)
            .aria_label("Grove")
            .track_focus(&self.focus)
            .size_full()
            .relative()
            .bg(rgb(PAPER))
            .text_color(rgb(INK))
            .font_family(".SystemUIFont")
            .text_size(px(14.))
            .line_height(px(20.))
            .on_key_down(cx.listener(Self::keys))
            .child(self.header(w, cx));
        if !modal && let Some(err) = self.error.as_deref() {
            root = root.child(self.alert(err, cx));
        }
        if self.state.repo.is_empty() {
            return root.child(self.welcome(cx));
        }
        let body = match self.state.tab.as_str() {
            "issues" => self.issues(w, cx),
            "changes" => self.changes(w, cx),
            "chat" => self.chat(w, cx),
            "runs" => self.runs(cx),
            _ => self.repository(w, cx),
        };
        root = root.child(
            div()
                .id("workspace")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&self.page)
                .on_scroll(cx.listener(|s, _, _, cx| s.scrolled(cx)))
                .child(
                    col().w_full().items_center().child(
                        div()
                            .w_full()
                            .max_w(px(1330.))
                            .px(px(if w.bounds().size.width < px(920.) {
                                22.
                            } else {
                                42.
                            }))
                            .pt(px(26.))
                            .pb(px(45.))
                            .child(body),
                    ),
                ),
        );
        if modal {
            root = root.child(self.modal(w, cx));
        }
        root
    }
}
