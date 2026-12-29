//! Developer-only Metal visual and interaction checks on the Hub checkout.
//! Coordinates exercise GPUI hit-testing. Agent requests never use coordinates.
use super::*;
use gpui::{
    AsyncWindowContext, Keystroke, MouseButton, MouseDownEvent, MouseUpEvent, PlatformInput,
    WeakEntity,
};

async fn settle(view: &WeakEntity<Grove>, cx: &mut AsyncWindowContext) {
    for _ in 0..200 {
        cx.background_executor()
            .timer(Duration::from_millis(30))
            .await;
        let ready = view
            .read_with(cx, |v, _| {
                assert!(v.error.is_none(), "Grove failed: {:?}", v.error);
                assert!(
                    v.state.pairing.is_none(),
                    "Do not record pending invitations"
                );
                !(v.pending || v.draft_dirty || v.search_dirty)
            })
            .unwrap();
        if ready {
            cx.update(|w, cx| w.draw(cx).clear(cx)).unwrap();
            return;
        }
    }
    panic!("Timed out waiting for Grove");
}

fn click(cx: &mut AsyncWindowContext, x: f32, y: f32) {
    let position = point(px(x), px(y));
    let button = MouseButton::Left;
    cx.update(|w, cx| {
        w.simulate_mouse_move(position, cx);
        w.dispatch_event(
            PlatformInput::MouseDown(MouseDownEvent {
                position,
                button,
                click_count: 1,
                first_mouse: false,
                modifiers: Default::default(),
            }),
            cx,
        );
        w.draw(cx).clear(cx);
        w.dispatch_event(
            PlatformInput::MouseUp(MouseUpEvent {
                position,
                button,
                click_count: 1,
                modifiers: Default::default(),
            }),
            cx,
        );
    })
    .unwrap();
}

fn type_keys(cx: &mut AsyncWindowContext, keys: &'static str) {
    for key in keys.split(' ') {
        cx.update(|w, cx| {
            let keystroke = Keystroke::parse(key).unwrap();
            w.dispatch_keystroke(keystroke.clone(), cx);
            if matches!(key, "enter" | "space") {
                w.dispatch_event(PlatformInput::KeyUp(gpui::KeyUpEvent { keystroke }), cx);
            }
            w.draw(cx).clear(cx);
        })
        .unwrap();
    }
}

async fn exercise(view: &WeakEntity<Grove>, cx: &mut AsyncWindowContext) {
    // smoke.sh creates a disposable, private home and selects main.
    assert!(
        std::env::var("GROVE_HOME")
            .unwrap()
            .contains("/grove-ui-test.")
    );
    view.read_with(cx, |v, _| {
        assert_eq!(v.state.branch, "main");
        assert!(v.state.issues.is_empty() && v.state.tab == "code");
    })
    .unwrap();

    type_keys(cx, "cmd-f r e a d m e enter");
    settle(view, cx).await;
    view.read_with(cx, |v, _| assert_eq!(v.state.query, "readme"))
        .unwrap();
    click(cx, 135., 257.);
    settle(view, cx).await;
    view.read_with(cx, |v, _| assert_eq!(v.state.path, "README.md"))
        .unwrap();
    click(cx, 1125., 214.);
    settle(view, cx).await;
    view.read_with(cx, |v, _| assert_eq!(v.state.dialog, "edit"))
        .unwrap();
    type_keys(cx, "g r o v e enter cmd-s");
    settle(view, cx).await;
    view.read_with(cx, |v, _| {
        assert!(v.state.edited);
        assert!(v.state.content.as_deref().unwrap().starts_with("grove\n"));
    })
    .unwrap();
    click(cx, 165., 87.);
    settle(view, cx).await;
    view.read_with(cx, |v, _| assert_eq!(v.state.tab, "issues"))
        .unwrap();
    click(cx, 1120., 155.);
    settle(view, cx).await;
    view.read_with(cx, |v, _| assert_eq!(v.state.dialog, "new_issue"))
        .unwrap();
    type_keys(cx, "s m o k e enter t e s t cmd-enter");
    settle(view, cx).await;
    view.read_with(cx, |v, _| {
        assert_eq!(v.state.issues[0].title, "smoke");
        assert_eq!(v.state.issues[0].body, "test");
        assert_eq!(v.state.selected, v.state.issues[0].id);
    })
    .unwrap();
    eprintln!("Grove GPUI mouse, text input, keyboard shortcuts and private save passed");
}

pub fn pick() -> Option<std::path::PathBuf> {
    std::env::var_os("GROVE_CAPTURE")?;
    let path = std::path::PathBuf::from(std::env::var_os("GROVE_PICK")?);
    assert!(path.is_absolute() && path.is_dir());
    Some(path)
}

pub fn start(w: &Window, cx: &mut Context<Grove>) {
    let gallery = std::env::var("GROVE_GALLERY_SMOKE").as_deref() == Ok("1");
    let filename = std::env::var_os("GROVE_CAPTURE");
    if filename.is_some() {
        cx.spawn_in(w, async move |view, cx| {
            settle(&view, cx).await;
            if gallery {
                view.read_with(cx, |v, _| {
                    assert!(v.gallery.is_some() && v.connection.is_none())
                })
                .unwrap();
                for page in 0..7 {
                    const PAGE_KEYS: [&str; 9] = [
                        "cmd-1", "cmd-2", "cmd-3", "cmd-4", "cmd-5", "cmd-6", "cmd-7", "cmd-8",
                        "cmd-9",
                    ];
                    type_keys(cx, PAGE_KEYS[page as usize]);
                    view.update_in(cx, |v, w, cx| {
                        assert_eq!(v.gallery.as_ref().unwrap().page, page);
                        v.invoke(demo("dialog"), w, cx);
                        assert!(v.gallery.as_ref().unwrap().on("dialog"));
                    })
                    .unwrap();
                    settle(&view, cx).await;
                    type_keys(cx, "escape");
                    settle(&view, cx).await;
                    view.read_with(cx, |v, _| {
                        let g = v.gallery.as_ref().unwrap();
                        assert_eq!(g.last, "dismiss");
                        assert!(!g.on("dialog") && !v.pending && v.connection.is_none());
                    })
                    .unwrap();
                }
                let width = cx
                    .update(|w, _| f32::from(w.viewport_size().width))
                    .unwrap();
                if width < 950. {
                    click(cx, 8. + (width - 16.) * 2.5 / 7., 86.);
                } else {
                    click(cx, 92., 200.);
                }
                settle(&view, cx).await;
                view.update_in(cx, |v, w, cx| {
                    assert_eq!(v.gallery.as_ref().unwrap().page, 2);
                    w.focus(&v.search.focus_handle(cx), cx);
                })
                .unwrap();
                type_keys(cx, "s e a r c h");
                settle(&view, cx).await;
                view.read_with(cx, |v, cx| {
                    assert_eq!(v.search.read(cx).text.trim(), "search");
                    assert!(!v.search_dirty && !v.pending);
                })
                .unwrap();
                type_keys(cx, "escape");
                // Find an activatable choice without assuming its tab index.
                assert!(
                    (1..=24).any(|steps| {
                        type_keys(cx, "cmd-4");
                        for _ in 0..steps {
                            type_keys(cx, "shift-tab");
                        }
                        type_keys(cx, "enter");
                        view.read_with(cx, |v, _| {
                            let g = v.gallery.as_ref().unwrap();
                            g.page == 3
                                && matches!(
                                    &*g.last,
                                    "folders"
                                        | "extensions"
                                        | "dates"
                                        | "radio:compact"
                                        | "radio:regular"
                                        | "radio:roomy"
                                        | "menu:name"
                                        | "menu:date"
                                        | "menu:kind"
                                )
                                && g.on(&g.last)
                        })
                        .unwrap()
                    }),
                    "No choice activated by keyboard"
                );
                type_keys(cx, "cmd-4");
                view.update_in(cx, |v, w, cx| {
                    let before = v.gallery.as_ref().unwrap().on("extensions");
                    for (key, active) in [
                        ("extensions", !before),
                        ("extensions", before),
                        ("radio:compact", true),
                        ("radio:roomy", true),
                        ("menu", true),
                        ("menu:name", true),
                        ("menu:date", true),
                    ] {
                        v.invoke(demo(key), w, cx);
                        let g = v.gallery.as_ref().unwrap();
                        assert_eq!(g.last, key);
                        assert_eq!(g.on(key), active);
                    }
                    let g = v.gallery.as_ref().unwrap();
                    assert!(!g.on("radio:compact") && g.on("radio:roomy"));
                    assert!(!g.on("menu:name") && g.on("menu:date"));
                    v.invoke(demo("menu:name+"), w, cx);
                    let g = v.gallery.as_ref().unwrap();
                    assert!(g.sort_open());
                    assert_eq!(g.sort_index(), 0);
                })
                .unwrap();
                type_keys(cx, "down enter");
                settle(&view, cx).await;
                view.read_with(cx, |v, _| {
                    let g = v.gallery.as_ref().unwrap();
                    assert!(!g.sort_open() && g.on("menu:date"));
                    assert_eq!(g.last, "menu:date");
                })
                .unwrap();
                type_keys(cx, "escape cmd-7");
                for key in [
                    "retry",
                    "complete",
                    "meter",
                    "size:zero",
                    "size:unavailable",
                    "size:ready",
                ] {
                    view.update_in(cx, |v, w, cx| v.invoke(demo(key), w, cx))
                        .unwrap();
                    settle(&view, cx).await;
                    view.read_with(cx, |v, _| {
                        let g = v.gallery.as_ref().unwrap();
                        assert_eq!(g.page, 6);
                        assert_eq!(g.last, key);
                        assert!(g.on(key) && !v.pending && v.connection.is_none());
                    })
                    .unwrap();
                }
            } else {
                if std::env::var_os("GROVE_COMPACT").is_some() {
                    cx.update(|w, _| assert_eq!(w.viewport_size(), size(px(760.), px(530.))))
                        .unwrap();
                }
                if let Some(path) = pick() {
                    assert_eq!(std::env::args_os().count(), 1);
                    view.read_with(cx, |v, _| assert!(v.connection.is_none()))
                        .unwrap();
                    if std::env::var_os("GROVE_MOUSE_PICK").is_some() {
                        let bounds = cx.update(|w, _| w.bounds().size).unwrap();
                        let width = f32::from(bounds.width);
                        let height = f32::from(bounds.height);
                        let title = (width * 0.062).clamp(45., 82.) * 1.08;
                        // The header and bottom padding cancel. Center the action between the text blocks.
                        let above = title + 18. + 24. + 26.;
                        let below = 14. + 20.;
                        click(cx, width * 0.5, (height + above - below) * 0.5);
                    } else {
                        if std::env::var_os("GROVE_CAPTURE").is_some()
                            && std::env::var("GROVE_RECOVERY").as_deref() == Ok("1")
                        {
                            let bad = path.join("grove");
                            assert!(bad.is_dir(), "Missing recovery fixture");
                            cx.update(|w, cx| {
                                view.upgrade().unwrap().update(cx, |v, cx| {
                                    v.open(bad.to_string_lossy().into_owned(), w, cx);
                                });
                            })
                            .unwrap();
                            for _ in 0..200 {
                                cx.background_executor()
                                    .timer(Duration::from_millis(30))
                                    .await;
                                if view
                                    .read_with(cx, |v, _| !v.pending && v.error.is_some())
                                    .unwrap()
                                {
                                    break;
                                }
                            }
                            cx.update(|w, cx| w.draw(cx).clear(cx)).unwrap();
                            view.read_with(cx, |v, _| {
                                assert!(
                                    !v.pending && v.error.as_deref() == Some("project_not_found"),
                                    "Expected project_not_found"
                                );
                                assert!(
                                    v.connection.is_some()
                                        && v.state.repo.is_empty()
                                        && v.state.tab.is_empty()
                                        && v.state.pairing.is_none(),
                                    "Unexpected workspace after failed open"
                                );
                            })
                            .unwrap();
                        }
                        type_keys(cx, "cmd-o");
                    }
                    settle(&view, cx).await;
                    view.read_with(cx, |v, _| {
                        assert_eq!(Path::new(&v.repo), path.as_path());
                        assert!(v.connection.is_some() && !v.state.tab.is_empty());
                    })
                    .unwrap();
                }
                if std::env::var_os("GROVE_METER").is_some() {
                    type_keys(cx, "cmd-shift-u");
                    settle(&view, cx).await;
                    view.read_with(cx, |v, _| assert_eq!(v.state.dialog, "storage"))
                        .unwrap();
                }
                if std::env::var_os("GROVE_SMOKE").is_some() {
                    exercise(&view, cx).await;
                }
            }
            let Some(filename) = filename else {
                cx.update(|_, cx| cx.quit()).unwrap();
                return;
            };
            // The bundled forest decodes asynchronously on a cold launch.
            cx.background_executor()
                .timer(Duration::from_millis(2350))
                .await;
            settle(&view, cx).await;
            cx.update(|w, cx| {
                let start = Instant::now();
                w.draw(cx).clear(cx);
                eprintln!(
                    "Grove offscreen_draw_ms={:.2}",
                    start.elapsed().as_secs_f64() * 1000.
                );
                w.render_to_image()
                    .expect("Render the current Metal scene")
                    .save(filename)
                    .expect("Save the scene");
                cx.quit();
            })
            .expect("Capture window was closed");
        })
        .detach();
    }
}
