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
            w.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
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
    if let Some(filename) = std::env::var_os("GROVE_CAPTURE") {
        cx.spawn_in(w, async move |view, cx| {
            settle(&view, cx).await;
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
