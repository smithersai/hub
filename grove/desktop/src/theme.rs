use crate::{Grove, input::Field};
use gpui::{
    Context, Div, ElementId, Entity, Focusable, FontWeight, Role, Stateful, Svg, Window, div,
    prelude::*, px, rgb, svg,
};
use serde_json::Value;

pub const CREAM: u32 = 0xfff9df;
pub const FOREST: u32 = 0x103933;
pub const PINE: u32 = 0x0d312a;
pub const TEAL: u32 = 0x073e4b;
pub const INK: u32 = 0x1a332e;
pub const MUTED: u32 = 0x5a7069;
pub const ACCENT: u32 = 0x17664d;
pub const PAPER: u32 = 0xfafaf5;
pub const WHITE: u32 = 0xfffffc;
pub const BORDER: u32 = 0xd7ded4;
pub const WASH: u32 = 0xf1f5ed;
pub const HOVER: u32 = 0xe6efe4;
pub const DANGER: u32 = 0x9b3729;
pub const MONO: &str = "Menlo";
pub const SERIF: &str = "Georgia";

pub fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0().gap(px(8.))
}
pub fn col() -> Div {
    div().flex().flex_col().min_w_0()
}
pub fn space() -> Div {
    div().flex_1()
}
pub fn icon(name: &'static str, size: f32, color: u32) -> Svg {
    svg()
        .path(name)
        .size(px(size))
        .flex_none()
        .text_color(rgb(color))
}
pub fn strong(label: impl Into<String>) -> Div {
    div()
        .min_w_0()
        .truncate()
        .font_weight(FontWeight::SEMIBOLD)
        .child(label.into())
}
pub fn note(label: impl Into<String>) -> Div {
    div()
        .min_w_0()
        .text_size(px(13.))
        .line_height(px(19.))
        .text_color(rgb(MUTED))
        .child(label.into())
}
pub fn badge(label: impl Into<String>) -> Div {
    row()
        .flex_none()
        .px(px(8.))
        .h(px(21.))
        .rounded_full()
        .bg(rgb(HOVER))
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(ACCENT))
        .child(label.into())
}
pub fn heading(label: impl Into<String>) -> Div {
    strong(label).text_size(px(20.)).line_height(px(28.))
}
pub fn panel() -> Div {
    col()
        .flex_none()
        .bg(rgb(WHITE))
        .rounded(px(10.))
        .border_1()
        .border_color(rgb(BORDER))
        .overflow_hidden()
}
pub fn bar() -> Div {
    row()
        .flex_none()
        .min_h(px(45.))
        .px(px(15.))
        .py(px(8.))
        .bg(rgb(WASH))
        .border_b_1()
        .border_color(rgb(BORDER))
}
pub fn blank(symbol: &'static str, title: &str, body: &str) -> Div {
    col()
        .items_center()
        .justify_center()
        .py(px(50.))
        .px(px(30.))
        .gap(px(9.))
        .child(icon(symbol, 28., ACCENT))
        .child(heading(title))
        .child(note(body).text_center().max_w(px(390.)))
}

pub fn control(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    action: Value,
    cx: &mut Context<Grove>,
) -> Stateful<Div> {
    row()
        .id(id)
        .role(Role::Button)
        .aria_label(label.into())
        .focusable()
        .tab_stop(true)
        .cursor_pointer()
        .focus_visible(|s| s.border_2().border_color(rgb(0x53b39a)))
        .active(|s| s.opacity(0.7))
        .on_click(cx.listener(move |view, _, w, cx| view.invoke(action.clone(), w, cx)))
}
pub fn button(
    id: impl Into<ElementId>,
    label: &str,
    symbol: &'static str,
    action: Value,
    primary: bool,
    cx: &mut Context<Grove>,
) -> Stateful<Div> {
    let (bg, fg, line, hover) = if primary {
        (ACCENT, CREAM, FOREST, 0x11533e)
    } else {
        (WHITE, INK, BORDER, HOVER)
    };
    control(id, label, action, cx)
        .h(px(33.))
        .flex_none()
        .justify_center()
        .px(px(12.))
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(line))
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .bg(rgb(bg))
        .text_color(rgb(fg))
        .hover(move |s| s.bg(rgb(hover)))
        .when(!symbol.is_empty(), |e| e.child(icon(symbol, 16., fg)))
        .child(label.to_owned())
}
pub fn field(input: &Entity<Field>, height: f32, w: &Window, cx: &Context<Grove>) -> Div {
    let focused = input.focus_handle(cx).is_focused(w);
    row()
        .w_full()
        .h(px(height))
        .px(px(10.))
        .py(px(6.))
        .bg(rgb(WHITE))
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(if focused { ACCENT } else { BORDER }))
        .child(input.clone())
}
pub fn avatar(name: &str) -> Div {
    let initial = name
        .chars()
        .next()
        .unwrap_or('?')
        .to_uppercase()
        .to_string();
    row()
        .size(px(23.))
        .flex_none()
        .rounded_full()
        .justify_center()
        .bg(rgb(0xd6e6cb))
        .text_color(rgb(FOREST))
        .text_size(px(12.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(initial)
}
