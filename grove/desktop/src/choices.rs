use crate::{
    Grove,
    gallery::{Gallery, demo},
    theme::*,
};
use gpui::{Context, Div, Render, Role, Window, div, prelude::*, px, rgb, rgba};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Choice {
    Checkbox,
    Radio,
    Switch,
}

pub(crate) fn choice(
    id: &'static str,
    label: &str,
    kind: Choice,
    on: bool,
    action: Option<Value>,
    cx: &mut Context<Grove>,
) -> Div {
    use Choice::*;
    let disabled = action.is_none();
    let role = match kind {
        Checkbox => Role::CheckBox,
        Radio => Role::RadioButton,
        Switch => Role::Switch,
    };
    let name = format!(
        "{label}, {}{}",
        if on { "on" } else { "off" },
        if disabled { ", unavailable" } else { "" }
    );
    let target = match action {
        Some(a) => control(id, name, a, cx).hover(|s| s.bg(rgb(WASH))),
        None => row().id(id).aria_label(name).opacity(0.55),
    };
    let mark = match kind {
        Switch => row()
            .w(px(35.))
            .h(px(21.))
            .p(px(3.))
            .rounded_full()
            .bg(rgb(if on { ACCENT } else { BORDER }))
            .when(on, |e| e.justify_end())
            .child(
                div()
                    .size(px(15.))
                    .rounded_full()
                    .bg(rgb(if on { FOREST } else { CREAM })),
            ),
        _ => row()
            .size(px(18.))
            .justify_center()
            .rounded(px(if kind == Radio { 9. } else { 5. }))
            .border_1()
            .border_color(rgb(if on { ACCENT } else { MUTED }))
            .bg(rgb(if on { ACCENT } else { WHITE }))
            .text_color(rgb(FOREST))
            .font_weight(gpui::FontWeight::BOLD)
            .when(on, |e| {
                if kind == Radio {
                    e.child(div().size(px(8.)).rounded_full().bg(rgb(FOREST)))
                } else {
                    e.child("✓")
                }
            }),
    };
    div().child(
        target
            .role(role)
            .when(kind == Radio, |e| e.aria_selected(on))
            .w_full()
            .min_h(px(38.))
            .px(px(9.))
            .rounded(px(7.))
            .child(mark.flex_none())
            .child(label.to_owned())
            .when(disabled, |e| e.child(space()).child(note("Unavailable"))),
    )
}

pub(crate) fn disclosure(
    id: &'static str,
    label: &str,
    open: bool,
    action: Value,
    body: Div,
    cx: &mut Context<Grove>,
) -> Div {
    col()
        .child(
            control(id, label, action, cx)
                .aria_expanded(open)
                .w_full()
                .h(px(39.))
                .rounded(px(7.))
                .px(px(10.))
                .bg(rgb(WASH))
                .hover(|s| s.bg(rgb(HOVER)))
                .child(strong(label))
                .child(space())
                .child(if open { "▴" } else { "▾" }),
        )
        .when(open, |e| e.child(body))
}

pub(crate) fn selector(
    id: &'static str,
    current: &str,
    open: bool,
    toggle: Value,
    items: impl IntoIterator<Item = (&'static str, &'static str, Value)>,
    cx: &mut Context<Grove>,
) -> Div {
    let mut menu = panel().p(px(4.));
    for (key, label, a) in items {
        menu = menu.child(choice(
            key,
            label,
            Choice::Radio,
            label == current,
            Some(a),
            cx,
        ));
    }
    let summary = if id == "sort" {
        format!("Sort by {current}")
    } else {
        current.to_owned()
    };
    disclosure(id, &summary, open, toggle, menu, cx)
}

pub(crate) fn tooltip(text: &str) -> Div {
    div()
        .px(px(11.))
        .py(px(7.))
        .rounded(px(7.))
        .bg(rgb(FOREST))
        .text_color(rgb(CREAM))
        .text_size(px(13.))
        .child(text.to_owned())
}
pub(crate) struct Hint(pub &'static str);
impl Render for Hint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        tooltip(self.0)
    }
}

pub(crate) fn popover(
    id: &'static str,
    title: &str,
    body: Div,
    close: Value,
    cx: &mut Context<Grove>,
) -> Div {
    panel()
        .w(px(285.))
        .shadow_xl()
        .occlude()
        .child(
            bar().child(strong(title)).child(space()).child(
                control(id, "Close", close, cx)
                    .size(px(27.))
                    .justify_center()
                    .rounded(px(6.))
                    .hover(|s| s.bg(rgb(HOVER)))
                    .child(icon("close", 16., MUTED)),
            ),
        )
        .child(body.p(px(15.)))
}

pub(crate) fn dialog_scrim() -> Div {
    div()
        .absolute()
        .inset_0()
        .flex()
        .items_center()
        .justify_center()
        .bg(rgba(0x031b19aa))
        .occlude()
}
pub(crate) fn dialog_layer(title: &str, body: Div, close: Value, cx: &mut Context<Grove>) -> Div {
    dialog_scrim().child(
        div()
            .id("choice-dialog")
            .role(Role::Dialog)
            .aria_label(title.to_owned())
            .child(popover("choice-close", title, body, close, cx).w(px(365.))),
    )
}

impl Grove {
    pub(crate) fn gallery_choices(&self, g: &Gallery, _w: &Window, cx: &mut Context<Self>) -> Div {
        use Choice::*;
        if g.page == 3 {
            let group = |title: &str| {
                panel().flex_1().p(px(17.)).gap(px(5.)).child(
                    heading(title)
                        .font_family(SERIF)
                        .text_color(rgb(CREAM))
                        .mb(px(7.)),
                )
            };
            let mut prefs = group("File list");
            for (key, label, kind, initial) in [
                ("folders", "Folders first", Switch, true),
                ("extensions", "Show extensions", Switch, false),
                ("dates", "Show dates", Checkbox, true),
                ("hidden", "Hidden files", Checkbox, false),
            ] {
                prefs = prefs.child(choice(
                    key,
                    label,
                    kind,
                    initial != g.on(key),
                    (key != "hidden").then(|| demo(key)),
                    cx,
                ));
            }
            let mut layout = group("Row spacing");
            for (key, label) in [
                ("radio:compact", "Compact"),
                ("radio:regular", "Regular"),
                ("radio:roomy", "Roomy"),
            ] {
                let selected = if key == "radio:regular" {
                    !g.on("radio:compact") && !g.on("radio:roomy")
                } else {
                    g.on(key)
                };
                layout = layout.child(choice(key, label, Radio, selected, Some(demo(key)), cx));
            }
            let items = Gallery::SORT;
            let (key, label, _) = items[g.sort_index()];
            let expanded = format!("{key}+");
            let open = g.sort_open();
            layout = layout.child(selector(
                "sort",
                label,
                open,
                demo(if open { key } else { &expanded }),
                items.into_iter().map(|(k, l, _)| (k, l, demo(k))),
                cx,
            ));
            return col()
                .gap(px(14.))
                .child(row().items_start().gap(px(14.)).child(prefs).child(layout))
                .child(disclosure(
                    "details",
                    "About these preferences",
                    g.on("details"),
                    demo("details"),
                    note("These choices only affect this example. Leaving this page resets them.")
                        .p(px(12.)),
                    cx,
                ));
        }
        let line = |title: &str, description: &str| {
            row()
                .h(px(108.))
                .px(px(23.))
                .border_b_1()
                .border_color(rgb(BORDER))
                .child(
                    col()
                        .gap(px(4.))
                        .child(heading(title).font_family(SERIF).text_color(rgb(CREAM)))
                        .child(note(description)),
                )
                .child(space())
        };
        const HELP: &str = "Keep this item within reach";
        panel()
            .relative()
            .child(
                line("Tooltip", "Hover for a hint or click to pin it.")
                    .when(g.on("tooltip"), |e| e.child(tooltip(HELP)))
                    .child(
                        button(
                            "hint",
                            if g.on("tooltip") { "Unpin" } else { "Pin" },
                            "",
                            demo("tooltip"),
                            false,
                            cx,
                        )
                        .aria_description(HELP)
                        .tooltip(|_, cx| cx.new(|_| Hint(HELP)).into()),
                    ),
            )
            .child(
                line("Dialog", "Bring one decision into focus.").child(button(
                    "show-dialog",
                    "Open dialog",
                    "",
                    demo("dialog"),
                    true,
                    cx,
                )),
            )
            .child(
                line("Popover", "Adjust a setting without leaving the list.").child(
                    button(
                        "show-popover",
                        "View options",
                        "",
                        demo("popover"),
                        false,
                        cx,
                    )
                    .aria_expanded(g.on("popover")),
                ),
            )
            .when(g.on("popover"), |e| {
                e.child(
                    popover(
                        "hide-popover",
                        "View options",
                        choice(
                            "preview",
                            "Show previews",
                            Switch,
                            !g.on("preview"),
                            Some(demo("preview")),
                            cx,
                        ),
                        demo("popover"),
                        cx,
                    )
                    .absolute()
                    .right(px(23.))
                    .bottom(px(78.)),
                )
            })
    }

    pub(crate) fn gallery_dialog(&self, g: &Gallery, cx: &mut Context<Self>) -> Div {
        dialog_layer(
            "Reading view",
            col()
                .gap(px(15.))
                .child(note("Choose how much detail to show while reading."))
                .child(choice(
                    "captions",
                    "Show captions",
                    Choice::Checkbox,
                    !g.on("captions"),
                    Some(demo("captions")),
                    cx,
                ))
                .child(row().child(space()).child(button(
                    "done",
                    "Done",
                    "",
                    demo("dismiss"),
                    true,
                    cx,
                ))),
            demo("dialog"),
            cx,
        )
    }
}
