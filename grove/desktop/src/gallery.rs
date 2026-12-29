use super::*;
use crate::theme::*;
use gpui::{Div, FontWeight, WindowControlArea, div, rgb, rgba};

#[derive(Default)]
pub(crate) struct Gallery {
    pub page: usize,
    pub flags: std::collections::HashSet<String>,
    pub last: String,
}

pub(crate) fn demo(key: &str) -> Value {
    json!({"action":"example","key":key})
}

impl Gallery {
    pub fn on(&self, key: &str) -> bool {
        self.flags.contains(key)
    }
    pub const SORT: [(&'static str, &'static str, &'static str); 3] = [
        ("menu:name", "Name", "cursor:name"),
        ("menu:date", "Date modified", "cursor:date"),
        ("menu:kind", "Kind", "cursor:kind"),
    ];
    pub fn sort_open(&self) -> bool {
        self.page == 3 && Self::SORT.iter().any(|(k, _, _)| self.on(&format!("{k}+")))
    }
    pub fn sort_index(&self) -> usize {
        Self::SORT
            .iter()
            .position(|(_, _, c)| self.on(c))
            .or_else(|| {
                Self::SORT
                    .iter()
                    .position(|(k, _, _)| self.on(k) || self.on(&format!("{k}+")))
            })
            .unwrap_or(0)
    }
    pub fn menu_key(&self, key: &str) -> Option<&'static str> {
        if !self.sort_open() {
            return None;
        }
        let i = self.sort_index();
        let n = Self::SORT.len();
        let next = match key {
            "up" => (i + n - 1) % n,
            "down" => (i + 1) % n,
            "home" => 0,
            "end" => n - 1,
            "enter" | "return" => return Some(Self::SORT[i].0),
            "escape" => return Some("dismiss"),
            _ => return None,
        };
        Some(Self::SORT[next].2)
    }
    pub fn act(&mut self, key: &str) {
        if self.page == 4 && self.on("dialog") && !matches!(key, "dialog" | "dismiss" | "captions")
        {
            return;
        }
        if matches!(key, "retry" | "recovered") {
            self.flags.remove("quiet");
        }
        if key == "dismiss" || key.starts_with("menu:") || key.starts_with("cursor:") {
            self.flags.retain(|s| !s.starts_with("cursor:"));
        }
        self.last = key.to_owned();
        if let Some(p) = key
            .strip_prefix("page:")
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|p| *p < 7)
        {
            self.page = p;
            self.flags.clear();
            self.last.clear();
        } else if key == "dismiss" {
            let selection = self
                .flags
                .iter()
                .find(|s| s.starts_with("menu:"))
                .map(|s| s.trim_end_matches('+').to_owned());
            self.flags.retain(|s| {
                ![
                    "menu", "popover", "dialog", "modal", "tooltip", "overlay", "selector",
                ]
                .iter()
                .any(|p| s.starts_with(*p))
            });
            self.flags.extend(selection);
        } else if let Some(prefix) = ["radio:", "menu:", "tab:", "size:"]
            .into_iter()
            .find(|p| key.starts_with(*p))
        {
            self.flags.retain(|s| !s.starts_with(prefix));
            self.flags.insert(key.into());
        } else if !self.flags.remove(key) {
            self.flags.insert(key.into());
        }
    }
}

impl Grove {
    pub(crate) fn gallery_page(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let g = self.gallery.as_ref().unwrap();
        if g.page == 4 && g.on("dialog") {
            return col()
                .relative()
                .size_full()
                .bg(rgb(FOREST))
                .child(self.gallery_dialog(g, cx));
        }
        let labels = [
            "Foundations",
            "Actions",
            "Fields",
            "Choices",
            "Layers",
            "Workspace",
            "Feedback",
        ];
        let width = f32::from(w.viewport_size().width);
        let compact = width < 950.;
        let symbols = [
            "sprout", "check", "edit", "branch", "copy", "folder", "chat",
        ];
        let mast = row()
            .flex_none()
            .h(px(64.))
            .pl(px(100.))
            .pr(px(28.))
            .gap(px(10.))
            .bg(rgb(FOREST))
            .border_b_1()
            .border_color(rgba(0x59795766))
            .text_color(rgb(CREAM))
            .window_control_area(WindowControlArea::Drag)
            .child(icon("sprout", 27., ACCENT))
            .child(
                div()
                    .font_family(SERIF)
                    .italic()
                    .text_size(px(30.))
                    .child("Grove"),
            )
            .child(space())
            .child(note(format!("{:02} / 07", g.page + 1)).text_color(rgb(GOLD)));
        let mut nav = if compact {
            row().h(px(44.)).px(px(8.)).gap(px(2.))
        } else {
            col()
                .w(px(185.))
                .pt(px(24.))
                .px(px(12.))
                .gap(px(6.))
                .border_r_1()
                .border_color(rgba(0x59795755))
        }
        .flex_none()
        .bg(rgb(FOREST));
        for (i, label) in labels.iter().copied().enumerate() {
            let active = i == g.page;
            nav = nav.child(
                control(("section", i), label, demo(&format!("page:{i}")), cx)
                    .role(gpui::Role::Tab)
                    .aria_selected(active)
                    .aria_description("Press Enter to open this section")
                    .h(px(40.))
                    .rounded(px(20.))
                    .gap(px(11.))
                    .text_size(px(if width < 750. { 12. } else { 13. }))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(if active { CREAM } else { MUTED }))
                    .when(compact, |e| e.flex_1().min_w_0().justify_center())
                    .when(!compact, |e| {
                        e.flex_none().w_full().px(px(14.)).child(
                            div()
                                .font_family(MONO)
                                .text_size(px(12.))
                                .text_color(rgb(if active { GOLD } else { MUTED }))
                                .child(format!("{:02}", i + 1)),
                        )
                    })
                    .when(active, |e| {
                        e.bg(rgb(PINE)).border_1().border_color(rgba(0xf3d68b77))
                    })
                    .hover(|s| s.bg(rgb(HOVER)))
                    .active(|s| s.bg(rgb(TEAL)))
                    .when(width >= 620., |e| e.child(label))
                    .when(width < 620., |e| {
                        e.child(icon(symbols[i], 18., if active { GOLD } else { MUTED }))
                    }),
            );
        }
        let body = match g.page {
            0..=2 => self.gallery_basics(g, w, cx),
            3..=4 => self.gallery_choices(g, w, cx),
            _ => self.gallery_workspace(g, w, cx),
        };
        let content = col()
            .id(("gallery-scroll", g.page))
            .flex_1()
            .min_w_0()
            .min_h_0()
            .items_center()
            .overflow_y_scroll()
            .child(
                col()
                    .flex_none()
                    .w_full()
                    .max_w(px(914.))
                    .px(px(if compact { 20. } else { 32. }))
                    .pt(px(22.))
                    .pb(px(44.))
                    .gap(px(18.))
                    .when(!compact || g.page == 0, |e| e.child(Self::canopy(width)))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(10.))
                            .child(icon(symbols[g.page], 21., GOLD))
                            .child(
                                div()
                                    .font_family(SERIF)
                                    .italic()
                                    .text_size(px(33.))
                                    .line_height(px(41.))
                                    .text_color(rgb(CREAM))
                                    .child(labels[g.page]),
                            )
                            .child(space())
                            .child(note("Tab to move · Enter to select · Esc to dismiss")),
                    )
                    .child(body),
            );
        col()
            .size_full()
            .bg(rgb(PAPER))
            .text_color(rgb(INK))
            .child(mast)
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .when(compact, |e| e.flex_col())
                    .child(nav)
                    .child(content),
            )
    }
}

#[test]
fn gallery_state() {
    let mut g = Gallery::default();
    for key in ["switch", "radio:a", "radio:b", "popover", "dismiss"] {
        g.act(key);
    }
    assert!(g.on("switch") && g.on("radio:b") && !g.on("radio:a") && !g.on("popover"));
    g.act("page:6");
    assert_eq!(g.page, 6);
    assert!(g.flags.is_empty());
}

#[test]
fn gallery_dismiss_and_retry() {
    let mut g = Gallery::default();
    for key in ["page:3", "menu:date", "menu:date+", "dismiss"] {
        g.act(key);
    }
    assert!(g.on("menu:date") && !g.on("menu:date+"));
    g.act("dismiss");
    assert!(g.on("menu:date"));
    for key in ["page:4", "dialog", "page:2", "preview", "captions"] {
        g.act(key);
    }
    assert_eq!(g.page, 4);
    assert!(g.on("dialog") && g.on("captions") && !g.on("preview"));
    g.act("dismiss");
    assert!(!g.on("dialog") && g.on("captions"));
    g.act("page:6");
    g.act("quiet");
    assert!(g.on("quiet"));
    g.act("retry");
    assert!(g.on("retry") && !g.on("quiet"));
    g.act("retry");
    assert!(!g.on("retry") && !g.on("quiet"));
}

#[cfg(test)]
#[test]
fn gallery_sort_keyboard() {
    let mut g = Gallery::default();
    g.act("page:3");
    assert_eq!(g.menu_key("down"), None);
    g.act("menu:name+");
    assert_eq!(g.menu_key("tab"), None);
    for (key, index) in [("up", 2), ("down", 0), ("end", 2), ("home", 0), ("down", 1)] {
        g.act(g.menu_key(key).unwrap());
        assert_eq!(g.sort_index(), index);
        assert!(g.sort_open());
    }
    g.act(g.menu_key("return").unwrap());
    assert!(g.on("menu:date") && !g.sort_open());
    g.act("menu:date+");
    g.act(g.menu_key("down").unwrap());
    g.act(g.menu_key("escape").unwrap());
    assert!(g.on("menu:date") && !g.sort_open());
    assert_eq!(g.sort_index(), 1);
    g.act("menu:date+");
    g.act(g.menu_key("home").unwrap());
    g.act(g.menu_key("enter").unwrap());
    assert!(g.on("menu:name"));
}
