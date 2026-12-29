use crate::{Grove, input::Field};
use gpui::{
    Context, Div, ElementId, Entity, Focusable, FontWeight, Role, Stateful, Svg, Window, div,
    prelude::*, px, rgb, svg,
};
use gpui::{ObjectFit, RenderImage, img};
use serde_json::Value;
use std::sync::{Arc, OnceLock};

pub const CREAM: u32 = 0xfff9df;
pub const FOREST: u32 = 0x062c27;
pub const PINE: u32 = 0x133f33;
pub const TEAL: u32 = 0x0b493b;
pub const INK: u32 = 0xfff9df;
pub const MUTED: u32 = 0xc4d9bc;
pub const ACCENT: u32 = 0xcbef99;
pub const PAPER: u32 = 0x042522;
pub const WHITE: u32 = 0x092f2a;
pub const BORDER: u32 = 0x597957;
pub const WASH: u32 = 0x103d32;
pub const HOVER: u32 = 0x285540;
pub const DANGER: u32 = 0xffb79d;
pub const GOLD: u32 = 0xf3d68b;
pub const BARK: u32 = 0x563a24;
pub const MONO: &str = "Menlo";
pub static SERIF_FALLBACK: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Clone, Copy)]
pub struct Serif(&'static str);

pub const SERIF: Serif = Serif("Newsreader 16pt");

impl From<Serif> for gpui::SharedString {
    fn from(family: Serif) -> Self {
        if SERIF_FALLBACK.load(std::sync::atomic::Ordering::Relaxed) {
            "Georgia".into()
        } else {
            family.0.into()
        }
    }
}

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
        .relative()
        .bg(rgb(WHITE))
        .text_color(rgb(CREAM))
        .rounded(px(11.))
        .rounded_tl(px(19.))
        .rounded_br(px(19.))
        .border_1()
        .border_color(rgb(BORDER))
        .overflow_hidden()
        .child(
            div()
                .absolute()
                .top(px(0.))
                .left(px(16.))
                .right(px(12.))
                .h(px(1.))
                .bg(rgb(HOVER)),
        )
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
        .focus_visible(|s| {
            s.shadow(vec![gpui::BoxShadow {
                color: rgb(GOLD).into(),
                offset: gpui::point(px(0.), px(0.)),
                blur_radius: px(0.),
                spread_radius: px(2.),
                inset: false,
            }])
        })
        .active(|s| s.opacity(0.82))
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
    let (x, y) = if large { (10., 11.) } else { (2., 2.) };
    let button = button
        .relative()
        .group("grove-leaf")
        .rounded_full()
        .text_color(rgb(FOREST))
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
                .group_hover("grove-leaf", |s| s.opacity(0.91))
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
                        .group_hover("grove-leaf", |s| s.opacity(0.91))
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
                    .text_color(rgb(FOREST))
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
            .rounded(px(9.))
            .rounded_tl(px(16.))
            .rounded_br(px(16.))
            .border_1()
            .border_color(rgb(BORDER))
            .bg(rgb(PINE))
            .text_color(rgb(CREAM))
            .hover(|s| s.bg(rgb(HOVER)).border_color(rgb(ACCENT)))
            .active(|s| s.bg(rgb(FOREST)))
    };
    button
        .when(!symbol.is_empty(), |e| {
            e.child(icon(symbol, 16., if primary { FOREST } else { ACCENT }))
        })
        .child(div().relative().child(label.to_owned()))
}
pub fn field(input: &Entity<Field>, height: f32, w: &Window, cx: &Context<Grove>) -> Div {
    let focused = input.focus_handle(cx).is_focused(w);
    row()
        .w_full()
        .h(px(height))
        .relative()
        .px(px(10.))
        .py(px(6.))
        .bg(rgb(PAPER))
        .text_color(rgb(CREAM))
        .rounded(px(9.))
        .rounded_tl(px(13.))
        .rounded_br(px(13.))
        .border_1()
        .border_color(rgb(BORDER))
        .when(!focused, |e| e.hover(|s| s.border_color(rgb(ACCENT))))
        .when(focused, |e| e.border_color(rgb(GOLD)))
        .child(
            div()
                .absolute()
                .bottom(px(0.))
                .left(px(10.))
                .right(px(12.))
                .h(px(1.))
                .bg(rgb(PINE)),
        )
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
        .bg(rgb(ACCENT))
        .text_color(rgb(FOREST))
        .text_size(px(12.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(initial)
}
