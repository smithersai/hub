use crate::{Grove, input::Field};
use gpui::{
    Context, Div, ElementId, Entity, Focusable, FontWeight, Role, Stateful, Svg, Window, div,
    prelude::*, px, rgb, svg,
};
use gpui::{ObjectFit, RenderImage, img};
use serde_json::Value;
use std::sync::{Arc, OnceLock};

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
static LEAF: OnceLock<Option<Arc<RenderImage>>> = OnceLock::new();
static TWIG: OnceLock<Option<Arc<RenderImage>>> = OnceLock::new();

pub fn leaf_face(button: Stateful<Div>, large: bool, cx: &mut Context<Grove>) -> Stateful<Div> {
    let leaf = LEAF.get_or_init(|| {
        cx.svg_renderer()
            .render_single_frame(include_bytes!("../assets/leaf.svg"), 2.)
            .ok()
    });
    let (x, y, lift) = if large { (10., 11., 2.) } else { (2., 2., 1.) };
    let button = button
        .relative()
        .group("grove-leaf")
        .rounded_full()
        .text_color(rgb(0x14372b))
        .focus_visible(|s| s.border(px(0.)).underline())
        .active(|s| s.opacity(0.92));
    let Some(leaf) = leaf else {
        return button.bg(rgb(CREAM)).hover(|s| s.bg(rgb(0xffefb3)));
    };
    button
        .child(
            div()
                .absolute()
                .left(px(-x))
                .right(px(-x))
                .top(px(-y))
                .bottom(px(-y))
                .group_hover("grove-leaf", move |s| {
                    s.top(px(-y - lift)).bottom(px(-y + lift))
                })
                .child(img(leaf.clone()).size_full().object_fit(ObjectFit::Fill)),
        )
        .when(large, |button| {
            let twig = TWIG.get_or_init(|| {
                cx.svg_renderer()
                    .render_single_frame(include_bytes!("../assets/twig.svg"), 2.)
                    .ok()
            });
            button.when_some(twig.clone(), |button, twig| {
                button.child(
                    div()
                        .absolute()
                        .left(px(-21.))
                        .top(px(-10.))
                        .size(px(62.))
                        .group_hover("grove-leaf", |s| s.left(px(-23.)).top(px(-13.)))
                        .child(img(twig).size_full().object_fit(ObjectFit::Fill)),
                )
            })
        })
}

pub fn leaf_action(
    id: &'static str,
    label: &str,
    shortcut: Option<&str>,
    action: Value,
    cx: &mut Context<Grove>,
) -> Stateful<Div> {
    let button = control(id, label, action, cx);
    leaf_face(button, true, cx)
        .w(px(220.))
        .h(px(54.))
        .flex_none()
        .justify_center()
        .pl(px(38.))
        .pr(px(27.))
        .gap(px(12.))
        .text_size(px(17.))
        .line_height(px(23.))
        .font_weight(FontWeight::SEMIBOLD)
        .whitespace_nowrap()
        .child(div().relative().flex_none().child(label.to_owned()))
        .when_some(shortcut, |e, key| {
            e.child(
                div()
                    .relative()
                    .flex_none()
                    .text_size(px(14.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(0x306439))
                    .child(key.to_owned()),
            )
        })
}

pub fn button(
    id: impl Into<ElementId>,
    label: &str,
    symbol: &'static str,
    action: Value,
    primary: bool,
    cx: &mut Context<Grove>,
) -> Stateful<Div> {
    let button = control(id, label, action, cx)
        .h(px(33.))
        .flex_none()
        .justify_center()
        .px(px(12.))
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap();
    let button = if primary {
        leaf_face(button, false, cx)
            .px(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
    } else {
        button
            .rounded_full()
            .border_1()
            .border_color(rgb(0xb7c8b3))
            .bg(rgb(WHITE))
            .text_color(rgb(INK))
            .hover(|s| s.bg(rgb(HOVER)).border_color(rgb(0xb59a56)))
    };
    button
        .when(!symbol.is_empty(), |e| {
            e.child(icon(symbol, 16., if primary { 0x306439 } else { ACCENT }))
        })
        .child(div().relative().child(label.to_owned()))
}
pub fn field(input: &Entity<Field>, height: f32, w: &Window, cx: &Context<Grove>) -> Div {
    let focused = input.focus_handle(cx).is_focused(w);
    row()
        .w_full()
        .h(px(height))
        .px(px(if focused { 9. } else { 10. }))
        .py(px(if focused { 5. } else { 6. }))
        .bg(rgb(WHITE))
        .text_color(rgb(INK))
        .rounded(px(9.))
        .border_1()
        .border_color(rgb(0x98ada0))
        .when(!focused, |e| e.hover(|s| s.border_color(rgb(0x648775))))
        .when(focused, |e| {
            e.border_2().border_color(rgb(ACCENT)).bg(rgb(0xfffdf0))
        })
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
