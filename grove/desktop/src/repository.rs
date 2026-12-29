use super::*;
use crate::{theme::*, views::forest};
use gpui::{Div, FontWeight, div, rgb, uniform_list};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn age(seconds: i64) -> String {
    if seconds <= 0 {
        return String::new();
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let elapsed = now.saturating_sub(seconds);
    for (n, unit) in [
        (31536000, "year"),
        (2592000, "month"),
        (86400, "day"),
        (3600, "hour"),
        (60, "minute"),
    ] {
        if elapsed >= n {
            let amount = elapsed / n;
            return format!("{amount} {unit}{} ago", if amount == 1 { "" } else { "s" });
        }
    }
    "just now".into()
}

fn bytes(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.)
    } else {
        format!("{:.1} MB", n as f64 / 1048576.)
    }
}

fn short(head: &str) -> String {
    head.chars().take(7).collect()
}
fn join(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_owned()
    } else {
        format!("{base}/{name}")
    }
}

fn plain(line: &str) -> String {
    // Remove Markdown link targets, including image URLs. The preview never
    // fetches a resource or executes markup from a repository.
    let mut out = String::new();
    let mut rest = line;
    while let Some((prefix, tail)) = rest.split_once('[') {
        let Some((label, target)) = tail.split_once("](") else {
            break;
        };
        let Some((_, after)) = target.split_once(')') else {
            break;
        };
        out.push_str(prefix.strip_suffix('!').unwrap_or(prefix));
        out.push_str(label);
        rest = after;
    }
    out.push_str(rest);
    out.replace("**", "").replace('`', "")
}

fn readme(text: &str, cx: &mut Context<Grove>) -> Div {
    let mut preview = col().p(px(25.)).gap(px(10.)).line_height(px(23.));
    let mut code = false;
    let mut paragraph = String::new();
    for line in text.lines().take(125).chain(std::iter::once("")) {
        let t = line.trim();
        let bullet = t.starts_with("- ") || t.starts_with("* ");
        if !code && !t.is_empty() && !t.starts_with(['#', '>', '`', '|', '<']) && !bullet {
            if !paragraph.is_empty() {
                paragraph.push(' ');
            }
            paragraph.push_str(t);
            continue;
        }
        if !paragraph.is_empty() {
            preview = preview.child(div().child(plain(&paragraph)));
            paragraph.clear();
        }
        if t.starts_with("```") {
            code = !code;
            continue;
        }
        if t.starts_with("<pre") {
            code = true;
            continue;
        }
        if t.starts_with("</pre>") {
            code = false;
            continue;
        }
        if t.is_empty() || t.starts_with('<') && !code {
            continue;
        }
        let item = if code || t.starts_with('|') {
            div()
                .font_family(MONO)
                .text_size(px(12.))
                .bg(rgb(WASH))
                .px(px(9.))
                .py(px(3.))
                .child(line.to_owned())
        } else if t.starts_with('#') {
            let major = t.starts_with("# ");
            div()
                .text_size(px(if major { 27. } else { 20. }))
                .line_height(px(34.))
                .font_weight(FontWeight::SEMIBOLD)
                .border_b_1()
                .border_color(rgb(BORDER))
                .pb(px(7.))
                .child(plain(t.trim_start_matches('#').trim()))
        } else if bullet {
            row()
                .items_start()
                .child("•")
                .child(div().flex_1().child(plain(&t[2..])))
        } else if let Some(quote) = t.strip_prefix('>') {
            note(plain(quote.trim()))
                .pl(px(12.))
                .border_l_2()
                .border_color(rgb(ACCENT))
        } else {
            div().child(plain(t))
        };
        preview = preview.child(item);
    }
    if text.lines().nth(125).is_some() {
        preview = preview.child(note(
            "Preview of the first 125 lines. Open the file for the full README.",
        ));
    }
    panel()
        .mt(px(20.))
        .child(
            bar()
                .child(icon("book", 17., MUTED))
                .child(strong("README"))
                .child(space())
                .child(button(
                    "copy-readme",
                    "Copy",
                    "copy",
                    json!({"action":"copy_readme"}),
                    false,
                    cx,
                )),
        )
        .child(preview)
}

impl Grove {
    pub fn virtual_tree(&self) -> bool {
        self.state.tab == "code" && self.state.content.is_none() && self.files.len() > 80
    }

    fn toolbar(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let s = &self.state;
        let mut tools = row().gap(px(12.)).mb(px(15.)).child(
            control("branch-picker", "Switch branches", dialog("branch"), cx)
                .px(px(12.))
                .h(px(35.))
                .max_w(px(246.))
                .rounded(px(7.))
                .bg(rgb(WASH))
                .border_1()
                .border_color(rgb(BORDER))
                .hover(|s| s.bg(rgb(HOVER)))
                .child(icon("branch", 16., MUTED))
                .child(strong(if s.branch.is_empty() {
                    "Detached HEAD"
                } else {
                    &s.branch
                }))
                .child(icon("down", 13., MUTED)),
        );
        if s.path.is_empty() {
            let count = s.branches.len();
            tools = tools.child(
                control("all-branches", "Browse branches", dialog("branch"), cx)
                    .text_color(rgb(MUTED))
                    .hover(|s| s.text_color(rgb(ACCENT)))
                    .child(format!(
                        "{count} {}",
                        if count == 1 { "branch" } else { "branches" }
                    )),
            );
        } else {
            tools = tools.child(
                control("root", &s.repo, path(""), cx)
                    .text_color(rgb(ACCENT))
                    .hover(|s| s.underline())
                    .child(strong(&s.repo)),
            );
            let mut prefix = String::new();
            let mut parts = s.path.split('/').peekable();
            while let Some(part) = parts.next() {
                prefix = join(&prefix, part);
                if parts.clone().count() > 2 {
                    continue;
                }
                tools = tools.child(note("/"));
                if parts.peek().is_none() {
                    tools = tools.child(strong(part));
                } else {
                    tools = tools.child(
                        control(format!("path-{prefix}"), part, path(&prefix), cx)
                            .max_w(px(130.))
                            .text_color(rgb(ACCENT))
                            .hover(|s| s.underline())
                            .child(strong(part)),
                    );
                }
            }
        }
        tools = tools.child(space());
        if s.content.is_none() {
            tools = tools.child(
                row()
                    .w(px(217.))
                    .flex_none()
                    .h(px(35.))
                    .px(px(10.))
                    .bg(rgb(WHITE))
                    .border_1()
                    .border_color(rgb(if self.search.focus_handle(cx).is_focused(w) {
                        ACCENT
                    } else {
                        BORDER
                    }))
                    .rounded(px(7.))
                    .child(icon("search", 15., MUTED))
                    .child(
                        div()
                            .flex_1()
                            .h(px(21.))
                            .text_size(px(13.))
                            .child(self.search.clone()),
                    )
                    .child(note("⌘F").text_size(px(11.))),
            );
        }
        tools
    }

    fn last_commit(&self, cx: &mut Context<Self>) -> Div {
        let s = &self.state;
        if s.head.is_empty() {
            return bar().child(note("No commits yet"));
        }
        bar()
            .min_h(px(51.))
            .gap(px(10.))
            .child(avatar(&s.author))
            .child(strong(&s.author).max_w(px(145.)))
            .child(
                div()
                    .flex_1()
                    .truncate()
                    .child(s.message.lines().next().unwrap_or_default().to_owned()),
            )
            .child(
                note(short(&s.head))
                    .font_family(MONO)
                    .text_size(px(12.))
                    .flex_none(),
            )
            .child(note(age(s.created)).flex_none())
            .child(
                control("history", "View commit history", dialog("history"), cx)
                    .flex_none()
                    .pl(px(7.))
                    .hover(|s| s.text_color(rgb(ACCENT)))
                    .child(icon("history", 16., MUTED))
                    .child(strong("History").text_size(px(13.))),
            )
    }

    fn entry(&self, index: usize, cx: &mut Context<Self>) -> impl IntoElement {
        let item = &self.state.entries[self.files[index]];
        let destination = join(&self.state.path, &item.name);
        Self::file_row(index, item, path(&destination), cx)
    }

    pub(crate) fn file_row(
        index: usize,
        item: &crate::core::Entry,
        action: serde_json::Value,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let folder = item.kind == "dir";
        control(("entry", index), &item.name, action, cx)
            .h(px(37.))
            .w_full()
            .px(px(15.))
            .gap(px(11.))
            .when(index != 0, |e| e.border_t_1().border_color(rgb(WASH)))
            .hover(|s| s.bg(rgb(WASH)).text_color(rgb(ACCENT)))
            .child(if folder {
                icon("folder", 17., ACCENT)
            } else {
                icon("file", 17., MUTED)
            })
            .child(
                div()
                    .w(gpui::relative(0.30))
                    .min_w_0()
                    .truncate()
                    .child(item.name.clone()),
            )
            .child(
                note(item.message.as_deref().unwrap_or_default())
                    .flex_1()
                    .truncate(),
            )
            .child(
                note(if let Some(created) = item.created {
                    age(created)
                } else {
                    match item.kind.as_str() {
                        "dir" => String::new(),
                        "link" => "Symbolic link".into(),
                        _ => item.size.map(bytes).unwrap_or_default(),
                    }
                })
                .text_right()
                .w(px(105.))
                .flex_none(),
            )
    }

    fn tree(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let mut tree = panel().child(self.last_commit(cx));
        if !self.state.path.is_empty() {
            let parent = self.state.path.rsplit_once('/').map_or("", |(p, _)| p);
            tree = tree.child(
                control("parent", "Parent directory", path(parent), cx)
                    .h(px(37.))
                    .px(px(15.))
                    .border_b_1()
                    .border_color(rgb(BORDER))
                    .hover(|s| s.bg(rgb(WASH)))
                    .child(icon("back", 16., MUTED))
                    .child(".."),
            );
        }
        if self.files.is_empty() {
            let empty = if self.search.read(cx).text.is_empty() {
                blank(
                    "folder",
                    "No entries",
                    "This directory has no files to display.",
                )
            } else {
                blank(
                    "search",
                    "No matching files",
                    "Search for another name in this directory.",
                )
            };
            return tree.child(empty);
        }
        if self.virtual_tree() {
            let list = uniform_list(
                "tree",
                self.files.len(),
                cx.processor(|s, range: std::ops::Range<usize>, _, cx| {
                    range
                        .map(|i| s.entry(i, cx).into_any_element())
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(&self.list)
            .h(w.bounds().size.height - px(290.))
            .w_full();
            tree.child(list)
        } else {
            for i in 0..self.files.len() {
                tree = tree.child(self.entry(i, cx));
            }
            tree
        }
    }

    fn about(&self, cx: &mut Context<Self>) -> Div {
        let s = &self.state;
        let count = s.issues.iter().filter(|issue| issue.open).count();
        let about = s
            .readme
            .as_deref()
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .find(|line| line.len() > 25 && line.starts_with(|c: char| c.is_alphabetic()))
            .map(plain);
        let mut info = col()
            .w(px(263.))
            .flex_none()
            .gap(px(14.))
            .child(row().h(px(35.)).child(strong("About").text_size(px(17.))))
            .child(div().rounded(px(9.)).overflow_hidden().child(forest(106.)));
        if let Some(text) = about {
            let summary = if text.chars().count() > 200 {
                format!("{}…", text.chars().take(195).collect::<String>())
            } else {
                text
            };
            info = info.child(div().line_height(px(21.)).child(summary));
        }
        let folder = std::env::var("HOME")
            .ok()
            .and_then(|home| self.repo.strip_prefix(&home).map(|p| format!("~{p}")))
            .unwrap_or_else(|| self.repo.clone());
        info = info
            .child(
                row()
                    .child(icon("device", 16., MUTED))
                    .child(note(folder).truncate().flex_1()),
            )
            .child(
                row()
                    .child(icon("branch", 16., MUTED))
                    .child(note(format!("Sync · {}", s.sync))),
            )
            .when_some(
                s.sync_message
                    .as_deref()
                    .filter(|m| !m.is_empty() && s.sync != "off"),
                |e, m| {
                    e.child(
                        note(m).when(matches!(s.sync.as_str(), "error" | "conflict"), |e| {
                            e.text_color(rgb(DANGER))
                        }),
                    )
                },
            )
            .child(
                control("about-issues", "Open issues", tab("issues"), cx)
                    .hover(|s| s.text_color(rgb(ACCENT)))
                    .child(icon("issues", 16., MUTED))
                    .child(format!(
                        "{count} open {}",
                        if count == 1 { "issue" } else { "issues" }
                    )),
            )
            .child(
                row()
                    .mt(px(4.))
                    .pt(px(18.))
                    .border_t_1()
                    .border_color(rgb(BORDER))
                    .child(strong("Agents").text_size(px(16.)))
                    .child(badge(s.agents.len().to_string())),
            );
        if s.agents.is_empty() {
            info = info.child(note("No agents connected to this repository."));
        }
        for agent in &s.agents {
            info = info.child(
                row().child(avatar(&agent.name)).child(
                    col()
                        .child(strong(&agent.name))
                        .child(note(format!("{} · {}", agent.location, agent.branch))),
                ),
            );
        }
        info
    }

    fn file(&self, text: &str, w: &Window, cx: &mut Context<Self>) -> Div {
        let mut top = bar().child(icon("file", 16., MUTED)).child(note(format!(
            "{} lines  ·  {}",
            text.lines().count(),
            bytes(text.len() as u64)
        )));
        if self.state.edited {
            top = top.child(badge("Private edit"));
        }
        top = top.child(space()).child(button(
            "copy-source",
            "Copy",
            "copy",
            json!({"action":"copy_source"}),
            false,
            cx,
        ));
        if self.state.edited {
            top = top.child(button(
                "discard-edit",
                "Discard",
                "",
                dialog("discard"),
                false,
                cx,
            ));
        }
        if self.state.kind != "link" && !self.state.branch.is_empty() {
            top = top.child(button("edit", "Edit", "edit", dialog("edit"), true, cx));
        }
        panel().child(top).child(self.source(text, w, cx))
    }

    pub fn repository(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let mut main = col().flex_1().child(self.toolbar(w, cx));
        if let Some(text) = self.state.content.as_deref() {
            main = main.child(self.file(text, w, cx));
        } else if matches!(self.state.kind.as_str(), "file" | "link") {
            main = main.child(panel().child(blank(
                "file",
                "No text preview",
                "Binary files and files over 1 MB cannot be displayed as text.",
            )));
        } else {
            main = main.child(self.tree(w, cx));
            if let Some(md) = &self.state.readme
                && !md.is_empty()
                && self.search.read(cx).text.is_empty()
            {
                main = main.child(readme(md, cx));
            }
        }
        let aside = w.bounds().size.width >= px(970.) && self.state.path.is_empty();
        row()
            .items_start()
            .gap(px(32.))
            .child(main)
            .when(aside, |e| e.child(self.about(cx)))
    }

    pub fn branches(&self, cx: &mut Context<Self>) -> Div {
        let mut list = col()
            .gap(px(3.))
            .child(note("Browse another branch without changing your working tree.").mb(px(8.)));
        for branch in &self.state.branches {
            let current = branch == &self.state.branch;
            list = list.child(
                control(
                    format!("branch-{branch}"),
                    branch,
                    json!({"action":"branch","branch":branch}),
                    cx,
                )
                .px(px(10.))
                .h(px(36.))
                .rounded(px(6.))
                .hover(|s| s.bg(rgb(HOVER)))
                .when(current, |e| e.bg(rgb(PINE)).text_color(rgb(ACCENT)))
                .child(icon("branch", 15., if current { ACCENT } else { MUTED }))
                .child(strong(branch))
                .child(space())
                .when(current, |e| e.child(icon("check", 17., ACCENT))),
            );
        }
        list
    }
    pub fn history(&self, _: &mut Context<Self>) -> Div {
        let mut list = col().gap(px(8.)).child(
            row()
                .child(icon("branch", 15., MUTED))
                .child(strong(&self.state.branch)),
        );
        for c in &self.state.history {
            list = list.child(
                row()
                    .py(px(10.))
                    .border_t_1()
                    .border_color(rgb(BORDER))
                    .child(avatar(&c.author))
                    .child(
                        col()
                            .flex_1()
                            .child(strong(c.message.lines().next().unwrap_or_default()))
                            .child(note(format!("{} · {}", c.author, age(c.created)))),
                    )
                    .child(note(short(&c.head)).font_family(MONO)),
            );
        }
        list
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_does_not_expand_links() {
        assert_eq!(
            plain("**Read** [docs](file:///local) with `help`"),
            "Read docs with help"
        );
        assert_eq!(plain("![test](https://example.invalid/badge)"), "test");
    }
    #[test]
    fn repository_paths_stay_relative() {
        assert_eq!(join("", "README.md"), "README.md");
        assert_eq!(join("src/lib", "file name.rs"), "src/lib/file name.rs");
    }
}
