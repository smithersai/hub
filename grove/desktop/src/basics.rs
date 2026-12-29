use super::*;
use crate::{gallery::Gallery, theme::*, views::forest};
use gpui::*;

const SYMBOLS: &[&str] = &[
    "sprout", "branch", "changes", "code", "issues", "chat", "runs", "history", "file", "folder",
    "book", "search", "copy", "check", "close", "down", "open", "edit", "agent", "device",
    "refresh", "plus", "back",
];

impl Grove {
    pub(crate) fn canopy(width: f32) -> Div {
        let size = (width * 0.09).clamp(36., 68.);
        div()
            .relative()
            .w_full()
            .h(px(184.))
            .flex_none()
            .rounded(px(24.))
            .overflow_hidden()
            .child(forest(184.))
            .child(
                col()
                    .absolute()
                    .inset_0()
                    .justify_center()
                    .px(px(if width < 600. { 18. } else { 32. }))
                    .gap(px(5.))
                    .bg(rgba(0x04252288))
                    .text_color(rgb(CREAM))
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(12.))
                            .text_color(rgb(GOLD))
                            .mb(px(4.))
                            .child("GROVE UI"),
                    )
                    .child(
                        div()
                            .font_family(SERIF)
                            .italic()
                            .text_size(px(size))
                            .line_height(px(size * 1.1))
                            .child("Components"),
                    )
                    .child(
                        div()
                            .max_w(px(550.))
                            .text_size(px(14.))
                            .line_height(px(20.))
                            .child(
                                "Try the controls with sample data. Reopen the gallery to reset.",
                            ),
                    ),
            )
    }
}

fn section(title: &'static str) -> Div {
    col().flex_none().gap(px(12.)).child(heading(title))
}

fn swatches(colors: &[(&str, u32)], foreground: u32) -> Div {
    row()
        .flex_wrap()
        .gap(px(5.))
        .children(colors.iter().map(|&(name, color)| {
            col()
                .flex_1()
                .min_w(px(70.))
                .h(px(82.))
                .justify_center()
                .px(px(7.))
                .rounded(px(8.))
                .bg(rgb(color))
                .text_color(rgb(foreground))
                .border_1()
                .border_color(rgb(if foreground == INK { BORDER } else { color }))
                .child(
                    div()
                        .font_family(SERIF)
                        .text_size(px(21.))
                        .line_height(px(26.))
                        .child("Aa"),
                )
                .child(
                    strong(name)
                        .text_color(rgb(foreground))
                        .text_size(px(12.))
                        .line_height(px(18.)),
                )
                .child(
                    div()
                        .font_family(MONO)
                        .text_size(px(11.))
                        .line_height(px(16.))
                        .child(format!("#{color:06X}")),
                )
        }))
}

fn symbols(query: &str) -> Div {
    let matches: Vec<_> = SYMBOLS
        .iter()
        .copied()
        .filter(|name| name.contains(query))
        .collect();
    if matches.is_empty() {
        return note("No matching icons. Try branch or file.");
    }
    row().flex_wrap().children(matches.into_iter().map(|name| {
        col()
            .w(px(68.))
            .h(px(58.))
            .items_center()
            .justify_center()
            .gap(px(5.))
            .child(icon(name, 20., CREAM))
            .child(note(name).text_size(px(12.)))
    }))
}

pub(crate) fn icon_action(
    id: impl Into<ElementId>,
    label: &str,
    symbol: &'static str,
    selected: bool,
    action: Value,
    cx: &mut Context<Grove>,
) -> Stateful<Div> {
    let (bg, fg) = if selected {
        (ACCENT, FOREST)
    } else {
        (WASH, INK)
    };
    control(id, label, action, cx)
        .size(px(34.))
        .flex_none()
        .justify_center()
        .rounded(px(8.))
        .bg(rgb(bg))
        .hover(move |s| s.bg(rgb(if selected { GOLD } else { HOVER })))
        .child(icon(symbol, 17., fg))
}

impl Grove {
    pub(crate) fn gallery_basics(&self, g: &Gallery, w: &Window, cx: &mut Context<Self>) -> Div {
        let page = col()
            .w_full()
            .flex_none()
            .gap(px(26.))
            .text_color(rgb(INK))
            .text_size(px(14.))
            .line_height(px(21.));
        match g.page {
            0 => page
                .child(
                    section("Color and contrast")
                        .gap(px(8.))
                        .child(swatches(
                            &[
                                ("Pond", PAPER),
                                ("Forest", FOREST),
                                ("Panel", WHITE),
                                ("Pine", PINE),
                                ("Teal", TEAL),
                                ("Wash", WASH),
                                ("Hover", HOVER),
                                ("Border", BORDER),
                                ("Bark", BARK),
                            ],
                            CREAM,
                        ))
                        .child(swatches(
                            &[
                                ("Text", INK),
                                ("Cream", CREAM),
                                ("Muted", MUTED),
                                ("Accent", ACCENT),
                                ("Gold", GOLD),
                                ("Danger", DANGER),
                            ],
                            FOREST,
                        )),
                )
                .child(
                    section("Type hierarchy")
                        .child(
                            row()
                                .flex_wrap()
                                .child(
                                    div()
                                        .font_family(SERIF)
                                        .text_size(px(25.))
                                        .line_height(px(32.))
                                        .child("Field notes"),
                                )
                                .child(space())
                                .child(note("Newsreader · 25 / 32")),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .child("New growth along the woodland path")
                                .child(space())
                                .child(note("Body · 14 / 21")),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .child(note("Updated just now"))
                                .child(space())
                                .child(note("Caption · 13 / 19")),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .child(
                                    div()
                                        .font_family(MONO)
                                        .text_size(px(13.))
                                        .child("src/views.rs"),
                                )
                                .child(space())
                                .child(note("Menlo · 13 / 21")),
                        ),
                )
                .child(section("Icons").child(symbols(""))),
            1 => {
                let reviewing = g.on("review");
                let approved = g.on("approved");
                let source = g.on("tab:code");
                let history = g.on("tab:history");
                page.child(
                    section("Primary and secondary")
                        .child(
                            row()
                                .flex_wrap()
                                .pl(px(14.))
                                .gap(px(18.))
                                .child(leaf_action(
                                    "review-toggle",
                                    if reviewing {
                                        "End review"
                                    } else {
                                        "Start review"
                                    },
                                    None,
                                    demo("review"),
                                    cx,
                                ))
                                .child(if reviewing {
                                    button(
                                        "review-approve",
                                        if approved { "Undo approval" } else { "Approve" },
                                        "check",
                                        demo("approved"),
                                        false,
                                        cx,
                                    )
                                } else {
                                    row()
                                        .id("review-disabled")
                                        .role(Role::Button)
                                        .aria_label("Approve, unavailable until review starts")
                                        .h(px(33.))
                                        .px(px(12.))
                                        .rounded(px(7.))
                                        .bg(rgb(WASH))
                                        .text_color(rgb(MUTED))
                                        .text_size(px(13.))
                                        .child(icon("check", 16., MUTED))
                                        .child("Approve")
                                }),
                        )
                        .child(note(if !reviewing {
                            "Start a review to enable approval."
                        } else if approved {
                            "Approved in this example."
                        } else {
                            "Review in progress."
                        })),
                )
                .child(
                    section("Icon actions").child(
                        row()
                            .flex_wrap()
                            .child(icon_action(
                                "review-files",
                                "Show files",
                                "folder",
                                !source && !history,
                                demo("tab:files"),
                                cx,
                            ))
                            .child(icon_action(
                                "review-code",
                                "Show source",
                                "code",
                                source,
                                demo("tab:code"),
                                cx,
                            ))
                            .child(icon_action(
                                "review-history",
                                "Show history",
                                "history",
                                history,
                                demo("tab:history"),
                                cx,
                            ))
                            .child(strong(if source {
                                "Source"
                            } else if history {
                                "History"
                            } else {
                                "Files"
                            })),
                    ),
                )
            }
            _ => {
                let query = self.search.read(cx).text.trim().to_lowercase();
                let title = self.title.read(cx).text.trim();
                let count = title.chars().count();
                let valid = (3..=48).contains(&count);
                let length = self.body.read(cx).text.chars().count();
                page.child(
                    section("Find an icon")
                        .child(field(&self.search, 36., w, cx))
                        .child(symbols(&query)),
                )
                .child(
                    section("Title")
                        .child(
                            field(&self.title, 36., w, cx)
                                .when(!valid && count > 0, |e| e.border_color(rgb(DANGER))),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .child(
                                    note(if count == 0 {
                                        "Use 3–48 characters."
                                    } else if count < 3 {
                                        "Add a few more characters."
                                    } else if !valid {
                                        "Shorten the title."
                                    } else {
                                        "Title looks good."
                                    })
                                    .text_color(rgb(
                                        if count == 0 {
                                            MUTED
                                        } else if valid {
                                            ACCENT
                                        } else {
                                            DANGER
                                        },
                                    )),
                                )
                                .child(space())
                                .child(note(format!("{count} / 48"))),
                        ),
                )
                .child(
                    section("Notes")
                        .child(field(&self.body, 114., w, cx))
                        .child(note(format!("Optional · {length} characters"))),
                )
            }
        }
    }
}
