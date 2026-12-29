use super::*;
use crate::theme::*;
use gpui::{Div, FontWeight, ObjectFit, Role, StyledImage, WindowControlArea, div, img, rgb, rgba};

#[path = "workspace_kit.rs"]
mod workspace_kit;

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

pub(crate) fn logo() -> Div {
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

fn compact_bytes(n: u64) -> String {
    if n < 1000 {
        return format!("{n} B");
    }
    let mut value = n as f64;
    let mut unit = "B";
    for next in ["kB", "MB", "GB", "TB", "PB", "EB"] {
        if value < 999.95 {
            break;
        }
        value /= 1000.;
        unit = next;
    }
    let number = format!("{value:.1}");
    format!("{} {unit}", number.trim_end_matches(".0"))
}

fn exact_bytes(n: u64) -> String {
    let mut digits = n.to_string();
    for i in (1..digits.len()).rev().skip(2).step_by(3) {
        digits.insert(i, ',');
    }
    format!("{digits} byte{}", if n == 1 { "" } else { "s" })
}

fn storage_values(state: &Workspace) -> Option<[u64; 7]> {
    let s = state.storage.as_ref()?;
    if s.status != "ready" || s.scope != "local_branch_views" || s.basis != "logical_content" {
        return None;
    }
    let values = [
        s.views?,
        s.used_bytes?,
        s.saved_bytes?,
        s.baseline_bytes?,
        s.shared_bytes?,
        s.private_bytes?,
        s.edit_bytes?,
    ];
    let [_, used, saved, baseline, shared, private, _] = values;
    (used.checked_add(saved)? == baseline && shared.checked_add(private)? == used).then_some(values)
}

pub(crate) fn storage_control(
    state: &Workspace,
    narrow: bool,
    action: Value,
    cx: &mut Context<Grove>,
) -> gpui::Stateful<Div> {
    let (scope, amounts, label, fraction) = match storage_values(state) {
        Some([views, used, saved, baseline, ..]) => {
            let count = format!("{views} view{}", if views == 1 { "" } else { "s" });
            (
                format!("Local files · {count}"),
                format!(
                    "{} used · {} saved",
                    compact_bytes(used),
                    compact_bytes(saved)
                ),
                format!(
                    "File content on this Mac, local branch files, {count}, {} used, {} saved. Show details",
                    exact_bytes(used),
                    exact_bytes(saved)
                ),
                (baseline > 0).then(|| used as f32 / baseline as f32),
            )
        }
        None => (
            "Local files".to_string(),
            "Size unavailable".to_string(),
            "Local branch file sizes unavailable. Show details".to_string(),
            None,
        ),
    };
    let body = if narrow { col() } else { row().gap(px(15.)) };
    control("storage", label, action, cx)
        .flex_none()
        .h(px(49.))
        .px(px(7.))
        .gap(px(6.))
        .rounded(px(7.))
        .hover(|s| s.bg(rgb(HOVER)))
        .text_color(rgb(CREAM))
        .text_size(px(12.))
        .line_height(px(17.))
        .child(
            body.child(div().text_color(rgb(MUTED)).child(scope)).child(
                div()
                    .relative()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(amounts)
                    .when_some(fraction, |e, f| {
                        e.child(
                            div()
                                .absolute()
                                .left_0()
                                .right_0()
                                .bottom(px(-4.))
                                .h(px(3.))
                                .rounded_full()
                                .overflow_hidden()
                                .bg(rgb(0x74b77c))
                                .child(div().h_full().w(gpui::relative(f)).bg(rgb(GOLD))),
                        )
                    }),
            ),
        )
        .child("⌄")
}

pub(crate) fn storage_details(state: &Workspace) -> Div {
    let mut sheet = col().gap(px(7.)).text_size(px(14.));
    if let Some([views, used, saved, baseline, shared, private, edits]) = storage_values(state) {
        sheet = sheet.child(strong(format!("{views} local view{}", if views == 1 { "" } else { "s" })).text_color(rgb(ACCENT))).child(note("Includes each local branch and the selected detached checkout, if any. Matching content counts once."));
        let mut table = col();
        for (name, n, indent, color) in [
            ("Independent full copies", baseline, false, None),
            ("Content used", used, false, Some(GOLD)),
            ("Shared across views", shared, true, None),
            ("Private to one view", private, true, None),
            ("Saved by sharing", saved, false, Some(0x74b77c)),
            ("Edit text (included above)", edits, false, None),
        ] {
            table = table.child(
                row()
                    .h(px(25.))
                    .flex_none()
                    .when(indent, |e| e.pl(px(20.)).text_color(rgb(MUTED)))
                    .when_some(color, |e, c| {
                        e.font_weight(FontWeight::SEMIBOLD)
                            .child(div().size(px(8.)).rounded_full().bg(rgb(c)))
                    })
                    .child(name)
                    .child(space())
                    .child(
                        div()
                            .font_family(MONO)
                            .text_size(px(13.))
                            .child(exact_bytes(n)),
                    ),
            );
        }
        sheet = sheet.child(table).child(note("Edits replace file content and may also count as private content. Logical savings equal the size of independent full copies minus content used. Disk use is not measured."));
    } else {
        sheet = sheet
            .child(strong("Content sizes unavailable"))
            .child(note("Disk use is not measured."));
        sheet = sheet.child(note(match state.storage.as_ref().and_then(|s| s.reason.as_deref()) {
            Some("limit") => "The scan reached its limit. Try a smaller checkout.",
            Some("incomplete") => "The scan didn’t finish. Reopen the workspace to try again.",
            Some("missing") => "A Git object is missing locally. Restore it from a complete repository copy.",
            Some("stale_edits") => "Saved edits are out of date. Export them first, then compare them with the current files and resolve conflicts.",
            _ => "Reopen the workspace to check file sizes again.",
        }));
    }
    sheet
}

#[cfg(test)]
mod storage_tests {
    use super::*;
    fn measured(patch: serde_json::Value) -> Option<[u64; 7]> {
        let mut data = serde_json::json!({"status":"ready","scope":"local_branch_views","basis":"logical_content","views":0,"used_bytes":0,"saved_bytes":0,"baseline_bytes":0,"shared_bytes":0,"private_bytes":0,"edit_bytes":0});
        data.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        storage_values(&Workspace {
            storage: Some(serde_json::from_value(data).unwrap()),
            ..Default::default()
        })
    }
    #[test]
    fn ready_zero() {
        assert_eq!(measured(serde_json::json!({})), Some([0; 7]));
    }
    #[test]
    fn unavailable_sizes() {
        use serde_json::json;
        assert_eq!(storage_values(&Workspace::default()), None);
        for patch in [
            json!({"status":"unknown"}),
            json!({"status":"incomplete"}),
            json!({"edit_bytes":null}),
            json!({"scope":"remote"}),
            json!({"basis":"disk"}),
        ] {
            assert_eq!(measured(patch), None);
        }
    }
    #[test]
    fn inconsistent_sizes() {
        use serde_json::json;
        for patch in [
            json!({"baseline_bytes":1}),
            json!({"shared_bytes":1}),
            json!({"used_bytes":u64::MAX,"private_bytes":u64::MAX,"saved_bytes":1}),
            json!({"shared_bytes":u64::MAX,"private_bytes":1}),
        ] {
            assert_eq!(measured(patch), None);
        }
    }
    #[test]
    fn compact_sizes() {
        for (n, expected) in [
            (0, "0 B"),
            (11, "11 B"),
            (999, "999 B"),
            (1000, "1 kB"),
            (1500, "1.5 kB"),
            (999999, "1 MB"),
            (u64::MAX, "18.4 EB"),
        ] {
            assert_eq!(compact_bytes(n), expected);
        }
    }
    #[test]
    fn exact_sizes() {
        assert_eq!(exact_bytes(0), "0 bytes");
        assert_eq!(exact_bytes(1), "1 byte");
        assert_eq!(exact_bytes(1234567), "1,234,567 bytes");
        assert_eq!(exact_bytes(u64::MAX), "18,446,744,073,709,551,615 bytes");
    }
}

pub(super) struct WelcomeArt {
    image: std::sync::Arc<gpui::RenderImage>,
    aspect: f32,
}

impl WelcomeArt {
    pub(super) fn load() -> Option<Self> {
        let bytes = gpui::AssetSource::load(&crate::assets::Artwork, "forest.webp").ok()??;
        let mut pixels = image::load_from_memory_with_format(&bytes, image::ImageFormat::WebP)
            .ok()?
            .into_rgba8();
        let (width, height) = pixels.dimensions();
        let sx = 2. / width as f32;
        let sy = 2. / height as f32;
        // Bake the elliptical scrim and GPUI's BGRA conversion into one pass.
        let xs: Vec<f32> = (0..width)
            .map(|x| {
                let dx = (x as f32 + 0.5) * sx - 1.;
                dx * dx
            })
            .collect();
        let data: &mut [u8] = pixels.as_mut();
        for (y, row) in data.chunks_exact_mut(width as usize * 4).enumerate() {
            let dy = (y as f32 + 0.5) * sy - 1.;
            let yy = dy * dy;
            for (p, xx) in row.chunks_exact_mut(4).zip(xs.iter().copied()) {
                let radius = ((xx + yy) * 0.5).sqrt();
                let t = ((radius - 0.14) / 0.66).clamp(0., 1.);
                let a = 0.90 - 0.45 * t;
                let mix = |v: u8, ink: f32| (v as f32 * (1. - a) + ink * a + 0.5) as u8;
                let (r, g, b) = (p[0], p[1], p[2]);
                p[0] = mix(b, 33. + t);
                p[1] = mix(g, 29. + 3. * t);
                p[2] = mix(r, 4. + t);
            }
        }
        Some(Self {
            image: std::sync::Arc::new(gpui::RenderImage::new(vec![image::Frame::new(pixels)])),
            aspect: width as f32 / height as f32,
        })
    }
}

fn problem(message: &str) -> String {
    match message {
        "folder_picker_failed" => "Grove couldn’t open the folder picker. Try choosing a folder again.",
        "folder_path_invalid" => "Choose a repository with a UTF-8 path.",
        "preview_failed" => "The file preview could not be loaded. Try again.",
        "storage_unavailable" => "Grove encountered a local database error. Try again in a moment.",
        "storage_full" => "The disk or local database is full. Check free space and database limits.",
        "storage_read_only" => "The local database is read-only. Check write access to the Grove data folder.",
        "storage_open_failed" => "Grove couldn’t open its local database. Check that the data folder is accessible.",
        "storage_io" => "Grove couldn’t read or write local data. Check the drive’s connection and health.",
        "corrupt_object" => "Some stored content appears damaged. Check it against a trusted copy.",
        "busy" => "The workspace is busy or Git timed out. Wait a moment and try again.",
        "home_must_be_private" => "The Grove data folder must belong to you and be private. Check its owner and permissions.",
        "invalid_home" => "Grove can’t use its data folder. Check the folder location and permissions.",
        "FileNotFound" => "A required file or folder may have moved. Check its location.",
        "project_not_found" => "This folder isn’t an existing Git root. Choose the repository’s top-level Git folder.",
        "draft_blocked" => "Navigation is blocked to protect your unsaved draft. Save or submit it before leaving.",
        "action_pending" => "Wait for the current action to finish, then try again.",
        "AccessDenied" => "Access was denied. Check your file and folder permissions.",
        "invalid_repo" | "not_a_repository" | "not_a_git_repository" | "not_repo" => "Grove couldn’t find a Git repository here. Choose the root folder of an existing Git repository.",
        "not_worktree" => "There’s no Git working tree here. Choose a checked-out repository.",
        "not_git_root" => "This folder isn’t the Git root. Choose the repository’s top-level folder.",
        "git_failed" => "Git couldn’t complete the operation. Check the repository’s status and try again.",
        "object_not_found" => "A repository object is missing. Check the selected revision and restore missing content from a trusted copy.",
        "object_too_large" => "The edit or preview is too large. Keep edit text within 1 MiB or open large files in an external viewer.",
        "push_too_large" => "These edits exceed Grove’s size limit. Keep a private copy before trying a smaller edit.",
        "edits_stale" => "Saved edits are out of date. Compare them with the current files before continuing.",
        "stale_version" => "The workspace changed. Check the latest version before trying again.",
        "stale_head" => "The checked-out revision changed. Review the current version before saving.",
        "stale_selection" => "The selection changed. Check the selected view and file before saving.",
        "not_text" => "This file cannot be opened as text. Use a viewer for this file type.",
        "invalid_issue" => "Give the issue a title and try again.",
        "Choose a repository with a UTF-8 path." | "The workspace closed. Open the repository again." => message,
        "Grove could not allocate a response." => "Grove could not allocate a response. Check available memory and try again.",
        _ => "Grove couldn’t complete that action. Try again in a moment.",
    }.into()
}

#[cfg(test)]
mod problem_tests {
    use super::problem;

    #[test]
    fn unknown_errors_never_expose_details() {
        let fallback = problem("unknown_error");
        for raw in [
            "storage_full: /Users/private/secret.db",
            "Could not read the workspace (token=SECRET).",
            "AccessDenied (os error 13) /private/repo",
            "Choose a repository with a UTF-8 path. SECRET",
        ] {
            assert_eq!(problem(raw), fallback);
        }
        assert!(fallback.contains("Try again"));
    }

    #[test]
    fn recovery_matches_the_failure() {
        for (code, hint) in [
            ("storage_unavailable", "local database error"),
            ("storage_full", "free space"),
            ("storage_read_only", "write access"),
            ("storage_open_failed", "data folder"),
            ("storage_io", "drive"),
            ("corrupt_object", "trusted copy"),
            ("busy", "Git timed out"),
            ("FileNotFound", "moved"),
            ("project_not_found", "top-level Git folder"),
            ("object_not_found", "trusted copy"),
            ("object_too_large", "1 MiB"),
            ("draft_blocked", "unsaved draft"),
            ("action_pending", "finish"),
            ("object_too_large", "viewer"),
            ("push_too_large", "smaller edit"),
            ("edits_stale", "Compare"),
            ("stale_selection", "selected view"),
        ] {
            assert!(problem(code).contains(hint), "{code}");
        }
        assert!(!problem("storage_unavailable").contains("full"));
    }

    #[test]
    fn safe_static_messages_survive() {
        for message in [
            "Choose a repository with a UTF-8 path.",
            "The workspace closed. Open the repository again.",
        ] {
            assert_eq!(problem(message), message);
        }
    }
}

impl Grove {
    fn header(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let state = &self.state;
        let narrow = w.bounds().size.width < px(1120.);
        let loaded = !state.repo.is_empty();
        let header = row()
            .flex_none()
            .h(px(63.))
            .pl(px(94.))
            .pr(px(if narrow { 12. } else { 22. }))
            .gap(px(if narrow { 7. } else { 12. }))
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
                            .when(!narrow, |e| {
                                e.child(div().min_w_0().truncate().child(state.owner.clone()))
                                    .child(div().text_color(rgb(0x97b29e)).child("/"))
                            })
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
            .when(!loaded, |e| {
                e.child(
                    div()
                        .text_size(px(13.))
                        .text_color(rgb(0xcfe2c5))
                        .child("No project open"),
                )
            })
            .child(space())
            .when(loaded, |e| {
                e.child(storage_control(state, narrow, dialog("storage"), cx))
            })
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
                    control("choose", "Choose a folder", json!({"action":"choose"}), cx)
                        .h(px(34.))
                        .px(px(8.))
                        .rounded(px(6.))
                        .hover(|s| s.bg(rgb(0x285449)))
                        .child(icon("open", 18., CREAM))
                        .when(!narrow, |e| e.child("Choose a folder")),
                )
                .child(
                    crate::theme::leaf_face(
                        control("connect", "Manage agent connection", dialog("connect"), cx),
                        false,
                        cx,
                    )
                    .flex_none()
                    .h(px(34.))
                    .px(px(14.))
                    .whitespace_nowrap()
                    .text_color(rgb(FOREST))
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
                        .text_color(rgb(if current { ACCENT } else { MUTED }))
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

    fn welcome(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        let bounds = w.bounds().size;
        let width = f32::from(bounds.width);
        let height = f32::from(bounds.height);
        let title_size = (width * 0.062).clamp(45., 82.);
        let mut page = col()
            .size_full()
            .relative()
            .overflow_hidden()
            .text_color(rgb(CREAM));
        if !self.pending {
            self.welcome_art.get_or_init(WelcomeArt::load);
        }
        if let Some(Some(art)) = self.welcome_art.get() {
            let image_height = height.max(width / art.aspect);
            let image_width = image_height * art.aspect;
            page = page.child(
                img(art.image.clone())
                    .absolute()
                    .left(px((width - image_width) * 0.5))
                    .top(px((height - image_height) * 0.56))
                    .w(px(image_width))
                    .h(px(image_height))
                    .object_fit(ObjectFit::Cover),
            );
        }
        page = page.child(
            row()
                .w_full()
                .h(px(64.))
                .flex_none()
                .pl(px(94.))
                .pr(px(24.))
                .bg(rgba(0x082e2bd9))
                .window_control_area(WindowControlArea::Drag)
                .child(logo())
                .child(space())
                .when(!self.pending && self.repo.is_empty(), |e| {
                    e.child(
                        row()
                            .gap(px(8.))
                            .text_size(px(13.))
                            .text_color(rgb(0xe4ebd7))
                            .child("Local files")
                            .child(div().text_color(rgb(0xb8d1c4)).child("·  No project open")),
                    )
                })
                .when(!self.pending && !self.repo.is_empty(), |e| {
                    e.child(
                        control("retry", "Retry", json!({"action":"retry"}), cx)
                            .h(px(32.))
                            .px(px(10.))
                            .rounded(px(7.))
                            .text_size(px(13.))
                            .text_color(rgb(CREAM))
                            .hover(|s| s.bg(rgba(0xfff6ce18)))
                            .child(icon("refresh", 15., CREAM))
                            .child("Retry"),
                    )
                }),
        );
        if self.state.dialog.is_empty()
            && let Some(err) = self.error.as_deref()
        {
            page = page.child(self.alert(err, cx));
        }
        if self.pending && self.welcome_art.get().is_none() {
            return page.bg(rgb(PAPER)).child(
                col()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .pb(px(64.))
                    .text_color(rgb(INK))
                    .child("Opening repository…"),
            );
        }
        let mut actions = row().h(px(54.)).flex_none().justify_center();
        if self.pending {
            actions = actions.child(
                div()
                    .text_size(px(15.))
                    .text_color(rgb(0xe4ebd7))
                    .child("Opening repository…"),
            );
        } else {
            actions = actions.child(crate::theme::leaf_action(
                "choose",
                "Choose a folder",
                Some("⌘O"),
                json!({"action":"choose"}),
                cx,
            ));
        }
        page.child(
            col()
                .relative()
                .flex_1()
                .min_h_0()
                .items_center()
                .justify_center()
                .px(px(32.))
                .pb(px(64.))
                .child(
                    div()
                        .font_family(SERIF)
                        .italic()
                        .text_center()
                        .text_size(px(title_size))
                        .line_height(px(title_size * 1.08))
                        .text_color(rgb(0xfff6ce))
                        .mb(px(18.))
                        .child("Your workspace"),
                )
                .child(
                    div()
                        .max_w(px(560.))
                        .text_center()
                        .text_size(px(16.))
                        .line_height(px(24.))
                        .text_color(rgb(0xe4ebd7))
                        .mb(px(26.))
                        .child("Choose the root folder of a Git repository."),
                )
                .child(actions)
                .child(
                    div()
                        .mt(px(14.))
                        .text_center()
                        .text_size(px(13.))
                        .line_height(px(20.))
                        .text_color(rgb(0xd0dfd3))
                        .child("Work offline. Saved changes stay private on this Mac."),
                ),
        )
    }

    fn alert(&self, error: &str, cx: &mut Context<Self>) -> Div {
        self.alert_with_action(error, json!({"action":"dismiss"}), cx)
    }

    pub(crate) fn alert_with_action(
        &self,
        error: &str,
        dismiss: Value,
        cx: &mut Context<Self>,
    ) -> Div {
        row()
            .px(px(16.))
            .py(px(9.))
            .bg(rgb(0x4b3029))
            .text_color(rgb(DANGER))
            .child({
                let mut message = problem(error);
                if self.rejected_draft {
                    message.push_str(" Copy your unsaved text before pressing ⌘R to reload. Reloading discards it.");
                }
                div().flex_1().min_w(px(0.)).id("workspace-alert").role(gpui::Role::Alert).aria_label(message.clone()).child(message)
            })
            .child(
                control(
                    "dismiss",
                    "Dismiss message",
                    dismiss,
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
            "storage" => { width = 590.; ("File content on this Mac", storage_details(state)) }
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
            .when(name == "storage", |e| {
                e.bg(rgb(WHITE)).rounded(px(14.)).overflow_hidden()
            })
            .w(px(width))
            .max_h(w.bounds().size.height - px(85.))
            .shadow_xl()
            .child(
                bar()
                    .when(name == "storage", |e| e.bg(rgb(WASH)))
                    .px(px(20.))
                    .py(px(13.))
                    .child(if name == "storage" {
                        div()
                            .min_w_0()
                            .truncate()
                            .font_family(SERIF)
                            .italic()
                            .text_size(px(25.))
                            .line_height(px(30.))
                            .text_color(rgb(CREAM))
                            .child("File content on this Mac")
                    } else {
                        heading(label)
                    })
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
        crate::choices::dialog_scrim().child(modal)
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
            .on_key_down(cx.listener(Self::keys));
        if self.gallery.is_some() {
            return root.child(self.gallery_page(w, cx));
        }
        if self.state.repo.is_empty() {
            return root.bg(rgb(0x041d21)).child(self.welcome(w, cx));
        }
        self.welcome_art.take();
        root = root
            .child(
                gpui::img("forest.webp")
                    .absolute()
                    .inset_0()
                    .size_full()
                    .object_fit(gpui::ObjectFit::Cover),
            )
            .child(div().absolute().inset_0().bg(rgba(0x042522dd)))
            .child(self.header(w, cx));
        if !modal && let Some(err) = self.error.as_deref() {
            root = root.child(self.alert(err, cx));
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
