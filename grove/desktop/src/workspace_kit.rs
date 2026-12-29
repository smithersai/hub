use super::*;
use crate::{
    core::{Entry, Storage},
    gallery::Gallery,
};

fn sample_storage() -> Workspace {
    Workspace {
        storage: Some(Storage {
            status: "ready".into(),
            reason: None,
            scope: "local_branch_views".into(),
            basis: "logical_content".into(),
            views: Some(2),
            used_bytes: Some(11),
            saved_bytes: Some(11),
            baseline_bytes: Some(22),
            shared_bytes: Some(11),
            private_bytes: Some(0),
            edit_bytes: Some(0),
        }),
        ..Default::default()
    }
}

pub(crate) fn progress(fraction: f32) -> Div {
    div()
        .flex_1()
        .h(px(6.))
        .rounded_full()
        .overflow_hidden()
        .bg(rgb(HOVER))
        .child(
            div()
                .h_full()
                .w(gpui::relative(fraction.clamp(0., 1.)))
                .rounded_full()
                .bg(rgb(ACCENT)),
        )
}

impl Grove {
    pub(crate) fn gallery_workspace(
        &self,
        g: &Gallery,
        _w: &Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let body = col().gap(px(18.)).pb(px(24.));
        if g.page == 5 {
            let changes = g.on("tab:changes");
            let inside = g.on("folder");
            let mut tabs = row()
                .gap(px(20.))
                .px(px(16.))
                .border_b_1()
                .border_color(rgb(BORDER));
            for (id, label, active) in [
                ("tab:files", "Files", !changes),
                ("tab:changes", "Changes", changes),
            ] {
                tabs = tabs.child(
                    control(id, label, demo(id), cx)
                        .h(px(42.))
                        .border_b_2()
                        .border_color(if active {
                            rgb(ACCENT)
                        } else {
                            gpui::rgba(0x00000000)
                        })
                        .text_color(rgb(if active { ACCENT } else { MUTED }))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .hover(|s| s.text_color(rgb(ACCENT)))
                        .child(label.to_owned()),
                );
            }
            let mut tree = panel().child(tabs).child(
                bar()
                    .child(badge("main"))
                    .child(strong(if inside && !changes {
                        "Field guide / notes"
                    } else {
                        "Field guide"
                    }))
                    .child(space())
                    .child(note("Sample repository")),
            );
            if changes {
                tree = tree.child(blank(
                    "file",
                    "No pending changes",
                    "Files you edit will appear here.",
                ));
            } else {
                let entries = if inside {
                    [
                        ("..", "dir", "Back to Field guide", "folder"),
                        ("cedar.md", "file", "Add identification notes", "cedar"),
                    ]
                } else {
                    [
                        ("notes", "dir", "Organize field observations", "folder"),
                        ("README.md", "file", "Introduce the field guide", "readme"),
                    ]
                };
                for (i, (name, kind, message, key)) in entries.into_iter().enumerate() {
                    let entry = Entry {
                        name: name.into(),
                        kind: kind.into(),
                        message: Some(message.into()),
                        size: Some(if inside { 384 } else { 1280 }),
                        created: None,
                    };
                    tree = tree.child(Self::file_row(i, &entry, demo(key), cx));
                    if kind == "file" && g.on(key) {
                        tree = tree.child(col().p(px(18.)).gap(px(6.)).bg(rgb(WASH))
                            .child(heading(if inside { "Western red cedar" } else { "Field guide" }))
                            .child(note(if inside { "Look for flat sprays of leaves and long strips of reddish bark." } else { "A collection of observations from the coastal forest." })));
                    }
                }
            }
            return body.child(tree).child(note(
                "Open a folder or select a file to preview its contents.",
            ));
        }
        let recovered = g.on("retry");
        let complete = g.on("complete");
        let feedback = panel()
            .child(
                bar()
                    .child(strong("File preview"))
                    .child(space())
                    .child(button(
                        "retry",
                        if recovered { "Show error" } else { "Retry" },
                        "",
                        demo("retry"),
                        false,
                        cx,
                    )),
            )
            .when(!recovered && !g.on("quiet"), |e| {
                e.child(self.alert_with_action("preview_failed", demo("quiet"), cx))
            })
            .when(recovered, |e| {
                e.child(
                    row()
                        .p(px(15.))
                        .child(badge("Ready"))
                        .child(note("Preview restored.")),
                )
            })
            .child(
                row()
                    .p(px(15.))
                    .gap(px(14.))
                    .child(note(if complete {
                        "File loading progress · 3 of 3 (100%)"
                    } else {
                        "File loading progress · 2 of 3 (67%)"
                    }))
                    .child(progress(if complete { 1. } else { 2. / 3. }))
                    .child(button(
                        "complete",
                        if complete { "Restart" } else { "Finish" },
                        "",
                        demo("complete"),
                        false,
                        cx,
                    )),
            );
        let mut sample = sample_storage();
        let (label, next) = if g.on("size:zero") {
            let s = sample.storage.as_mut().unwrap();
            s.used_bytes = Some(0);
            s.saved_bytes = Some(0);
            s.baseline_bytes = Some(0);
            s.shared_bytes = Some(0);
            ("Sample · zero bytes", "size:unavailable")
        } else if g.on("size:unavailable") {
            sample.storage = None;
            ("Sample · unavailable", "size:ready")
        } else {
            ("Sample · ready", "size:zero")
        };
        let storage = panel()
            .child(
                bar()
                    .child(strong("Local storage"))
                    .child(space())
                    .child(note(label))
                    .child(button(
                        "cycle-sizes",
                        "Cycle sizes",
                        "",
                        demo(next),
                        false,
                        cx,
                    )),
            )
            .child(
                row()
                    .bg(rgb(FOREST))
                    .px(px(10.))
                    .py(px(5.))
                    .child(storage_control(&sample, false, demo("meter"), cx)),
            )
            .when(g.on("meter"), |e| {
                e.child(div().p(px(16.)).child(storage_details(&sample)))
            });
        body.child(feedback)
            .child(storage)
            .child(panel().child(blank(
                "folder",
                "No files yet",
                "Your files will appear here when you add them to this folder.",
            )))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn illustrative_storage_totals() {
        let mut sample = super::sample_storage();
        assert_eq!(
            super::super::storage_values(&sample),
            Some([2, 11, 11, 22, 11, 0, 0])
        );
        sample.storage.as_mut().unwrap().baseline_bytes = Some(23);
        assert_eq!(super::super::storage_values(&sample), None);
    }
}
