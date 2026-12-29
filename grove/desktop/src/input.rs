//! GPUI text services for search, issue forms and the private file editor.
//! Byte offsets stay inside the buffer, UTF-16 offsets cross the IME boundary.
use gpui::{
    App, Bounds, ClipboardItem, Context, CursorStyle, ElementInputHandler, EntityInputHandler,
    EventEmitter, FocusHandle, Focusable, KeyDownEvent, MouseButton, Pixels, Point, Role,
    ShapedLine, TextAlign, TextRun, UTF16Selection, Window, canvas, div, fill, point, prelude::*,
    px, rgb, size,
};
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

use crate::theme::*;

const LINE: f32 = 21.;
pub enum InputEvent {
    Edit,
    Submit,
}

pub struct Field {
    pub text: String,
    pub hint: &'static str,
    multiline: bool,
    focus: FocusHandle,
    anchor: usize,
    cursor: usize,
    mark: Option<Range<usize>>,
    dragging: bool,
    scroll: Point<Pixels>,
    reveal: bool,
    // Keep only visible lines for hit-testing, even for a large file.
    layout: Vec<(usize, Point<Pixels>, ShapedLine)>,
}

impl EventEmitter<InputEvent> for Field {}
impl Focusable for Field {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

fn byte_at(text: &str, units: usize) -> usize {
    let mut count = 0;
    for (index, ch) in text.char_indices() {
        if count >= units {
            return index;
        }
        count += ch.len_utf16();
    }
    text.len()
}

impl Field {
    pub fn new(hint: &'static str, multiline: bool, cx: &mut Context<Self>) -> Self {
        Self {
            text: String::new(),
            hint,
            multiline,
            focus: cx.focus_handle().tab_stop(true),
            anchor: 0,
            cursor: 0,
            mark: None,
            dragging: false,
            scroll: point(px(0.), px(0.)),
            reveal: false,
            layout: Vec::new(),
        }
    }
    pub fn load(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        if text == self.text {
            return;
        }
        self.text = text.to_owned();
        self.mark = None;
        self.scroll = point(px(0.), px(0.));
        self.layout.clear();
        let start = if self.multiline { 0 } else { text.len() };
        self.select(start, false, window, cx);
        window.notify_text_input_changed(&self.focus);
    }
    fn range(&self) -> Range<usize> {
        self.anchor.min(self.cursor)..self.anchor.max(self.cursor)
    }
    fn bytes(&self, r: Range<usize>) -> Range<usize> {
        byte_at(&self.text, r.start)..byte_at(&self.text, r.end.max(r.start))
    }
    fn units(&self, r: Range<usize>) -> Range<usize> {
        self.text[..r.start].encode_utf16().count()..self.text[..r.end].encode_utf16().count()
    }
    fn select(&mut self, position: usize, extend: bool, w: &Window, cx: &mut Context<Self>) {
        if !extend {
            self.anchor = position;
        }
        self.cursor = position;
        self.reveal = true;
        w.notify_text_selection_changed(&self.focus);
        cx.notify();
    }
    fn replace(&mut self, range: Range<usize>, text: &str, w: &Window, cx: &mut Context<Self>) {
        let clean;
        let text = if self.multiline {
            text
        } else {
            clean = text.replace(['\n', '\r'], " ");
            &clean
        };
        let end = range.start + text.len();
        self.text.replace_range(range, text);
        self.layout.clear();
        self.mark = None;
        self.select(end, false, w, cx);
        w.notify_text_input_changed(&self.focus);
    }
    fn hit(&self, p: Point<Pixels>) -> usize {
        let Some((start, origin, line)) = self
            .layout
            .iter()
            .find(|(_, o, _)| p.y < o.y + px(LINE))
            .or(self.layout.last())
        else {
            return 0;
        };
        (start + line.closest_index_for_x(p.x - origin.x)).min(self.text.len())
    }
    fn keys(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let k = &event.keystroke;
        let (cmd, shift) = (k.modifiers.platform, k.modifiers.shift);
        if self.mark.is_some() {
            return;
        }
        let cursor = self.cursor;
        let range = self.range();
        let start = self.text[..cursor].rfind('\n').map_or(0, |i| i + 1);
        let end = self.text[cursor..]
            .find('\n')
            .map_or(self.text.len(), |i| i + cursor);
        let prev = || {
            self.text[..cursor]
                .grapheme_indices(true)
                .next_back()
                .map_or(0, |(i, _)| i)
        };
        let next = || {
            self.text[cursor..]
                .graphemes(true)
                .next()
                .map_or(cursor, |s| cursor + s.len())
        };
        match k.key.as_str() {
            "a" if cmd => {
                self.anchor = 0;
                self.select(self.text.len(), true, w, cx);
            }
            "c" | "x" if cmd => {
                if !range.is_empty() {
                    cx.write_to_clipboard(ClipboardItem::new_string(self.text[range].to_owned()));
                    if k.key == "x" {
                        self.replace_text_in_range(None, "", w, cx);
                    }
                }
            }
            "v" if cmd => {
                if let Some(item) = cx.read_from_clipboard() {
                    self.paste(item, w, cx);
                }
            }
            "backspace" | "delete" => {
                if range.is_empty() {
                    self.anchor = match (k.key.as_str(), cmd) {
                        ("backspace", true) => start,
                        ("backspace", false) => prev(),
                        (_, true) => end,
                        _ => next(),
                    };
                }
                self.replace_text_in_range(None, "", w, cx);
            }
            "left" | "right" | "home" | "end" | "up" | "down" => {
                let pos = match k.key.as_str() {
                    "home" => start,
                    "end" => end,
                    "left" if cmd => start,
                    "right" if cmd => end,
                    "left" if !shift && !range.is_empty() => range.start,
                    "right" if !shift && !range.is_empty() => range.end,
                    "left" => prev(),
                    "right" => next(),
                    "up" if cmd || start == 0 => 0,
                    "down" if cmd || end == self.text.len() => self.text.len(),
                    _ => {
                        let (a, b) = if k.key == "up" {
                            (
                                self.text[..start - 1].rfind('\n').map_or(0, |i| i + 1),
                                start - 1,
                            )
                        } else {
                            (
                                end + 1,
                                self.text[end + 1..]
                                    .find('\n')
                                    .map_or(self.text.len(), |i| end + 1 + i),
                            )
                        };
                        let col = self.text[start..cursor].graphemes(true).count();
                        self.text[a..b]
                            .grapheme_indices(true)
                            .nth(col)
                            .map_or(b, |(i, _)| a + i)
                    }
                };
                self.select(pos, shift, w, cx);
            }
            "enter" if cmd || !self.multiline => cx.emit(InputEvent::Submit),
            "enter" => self.replace_text_in_range(None, "\n", w, cx),
            _ => return,
        }
        cx.stop_propagation();
    }
    fn draw(&mut self, bounds: Bounds<Pixels>, w: &mut Window, cx: &mut Context<Self>) {
        let text = if self.text.is_empty() {
            self.hint
        } else {
            &self.text
        };
        let color = if self.text.is_empty() { MUTED } else { INK };
        let style = w.text_style();
        let line_height = px(LINE);
        let caret_line = self.text[..self.cursor]
            .bytes()
            .filter(|c| *c == b'\n')
            .count();
        let rows = text.split('\n').count();
        if self.reveal {
            let top = line_height * (caret_line as f32);
            self.scroll.y = self
                .scroll
                .y
                .min(top)
                .max(top + line_height - bounds.size.height);
        }
        self.scroll.y = self
            .scroll
            .y
            .min(line_height * (rows as f32) - bounds.size.height)
            .max(px(0.));
        let mut index = 0;
        self.layout.clear();
        let mut max_width = bounds.size.width;
        for (row, line) in text.split('\n').enumerate() {
            let start = index;
            index += line.len() + 1;
            let y = bounds.top() + line_height * row as f32 - self.scroll.y;
            if y + line_height < bounds.top() {
                continue;
            }
            if y >= bounds.bottom() {
                break;
            }
            let run = TextRun {
                len: line.len(),
                font: style.font(),
                color: rgb(color).into(),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let shaped = w.text_system().shape_line(
                line.to_owned().into(),
                style.font_size.to_pixels(w.rem_size()),
                &[run],
                None,
            );
            max_width = max_width.max(shaped.width + px(3.));
            if row == caret_line && self.reveal {
                let x = shaped.x_for_index(self.cursor.saturating_sub(start));
                self.scroll.x = self.scroll.x.min(x).max(x + px(2.) - bounds.size.width);
            }
            self.layout.push((start, point(bounds.left(), y), shaped));
        }
        self.scroll.x = self.scroll.x.min(max_width - bounds.size.width).max(px(0.));
        self.reveal = false;
        let selected = self.range();
        for (start, origin, line) in &mut self.layout {
            origin.x -= self.scroll.x;
            let end = *start + line.text.len();
            let x = |index: usize| {
                origin.x + line.x_for_index(index.saturating_sub(*start).min(line.text.len()))
            };
            if !selected.is_empty() && selected.start <= end && selected.end > *start {
                w.paint_quad(fill(
                    Bounds::from_corners(
                        point(x(selected.start), origin.y),
                        point(x(selected.end) + px(1.), origin.y + line_height),
                    ),
                    rgb(0xc5e8da),
                ));
            }
            if let Some(mark) = &self.mark
                && mark.start <= end
                && mark.end > *start
            {
                w.paint_quad(fill(
                    Bounds::from_corners(
                        point(x(mark.start), origin.y + line_height - px(1.)),
                        point(x(mark.end), origin.y + line_height),
                    ),
                    rgb(ACCENT),
                ));
            }
            if self.focus.is_focused(w)
                && selected.is_empty()
                && (*start..=end).contains(&self.cursor)
            {
                w.paint_quad(fill(
                    Bounds::new(point(x(self.cursor), origin.y), size(px(1.5), line_height)),
                    rgb(ACCENT),
                ));
            }
            let _ = line.paint(*origin, line_height, TextAlign::Left, None, w, cx);
        }
    }
}

impl Render for Field {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let field = cx.entity();
        let focus = self.focus.clone();
        div()
            .id("text-input")
            .track_focus(&focus)
            .role(Role::TextInput)
            .aria_label(self.hint)
            .size_full()
            .overflow_hidden()
            .cursor(CursorStyle::IBeam)
            .on_key_down(cx.listener(Self::keys))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|s, e: &gpui::MouseDownEvent, w, cx| {
                    w.focus(&s.focus, cx);
                    s.dragging = true;
                    s.select(s.hit(e.position), e.modifiers.shift, w, cx);
                }),
            )
            .on_mouse_move(cx.listener(|s, e: &gpui::MouseMoveEvent, w, cx| {
                if s.dragging {
                    s.select(s.hit(e.position), true, w, cx);
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|s, _, _, _| s.dragging = false),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|s, _, _, _| s.dragging = false),
            )
            .on_scroll(cx.listener(|s, e: &gpui::ScrollEvent, _, cx| {
                if s.multiline {
                    s.scroll -= e.delta.pixel_delta(px(LINE));
                    cx.stop_propagation();
                    cx.notify();
                }
            }))
            .child(
                canvas(
                    |_, _, _| (),
                    move |b, _, w, cx| {
                        w.handle_input(&focus, ElementInputHandler::new(b, field.clone()), cx);
                        field.update(cx, |s, cx| s.draw(b, w, cx));
                    },
                )
                .size_full(),
            )
    }
}

impl EntityInputHandler for Field {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        actual: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let bytes = self.bytes(range);
        *actual = Some(self.units(bytes.clone()));
        Some(self.text[bytes].to_string())
    }
    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.text.encode_utf16().count())
    }
    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.units(self.range()),
            reversed: self.anchor > self.cursor,
        })
    }
    fn set_selected_text_range(
        &mut self,
        range: Range<usize>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let bytes = self.bytes(range);
        self.anchor = bytes.start;
        self.select(bytes.end, true, w, cx);
    }
    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.mark.clone().map(|r| self.units(r))
    }
    fn unmark_text(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.mark = None;
        w.notify_text_input_changed(&self.focus);
        cx.emit(InputEvent::Edit);
        cx.notify();
    }
    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let bytes = range
            .map(|r| self.bytes(r))
            .or_else(|| self.mark.clone())
            .unwrap_or_else(|| self.range());
        self.replace(bytes, text, w, cx);
        cx.emit(InputEvent::Edit);
    }
    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let bytes = range
            .map(|r| self.bytes(r))
            .or_else(|| self.mark.clone())
            .unwrap_or_else(|| self.range());
        let start = bytes.start;
        self.replace(bytes, text, w, cx);
        if text.is_empty() {
            cx.emit(InputEvent::Edit);
            return;
        }
        self.mark = Some(start..self.cursor);
        if let Some(r) = selected {
            self.anchor = start + byte_at(text, r.start);
            self.cursor = start + byte_at(text, r.end);
        }
    }
    fn character_index_for_point(
        &mut self,
        p: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.text[..self.hit(p)].encode_utf16().count())
    }
    fn bounds_for_range(
        &mut self,
        r: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let bytes = self.bytes(r);
        let (start, origin, line) = self
            .layout
            .iter()
            .rev()
            .find(|(i, _, _)| *i <= bytes.start)?;
        let x = |i: usize| origin.x + line.x_for_index((i - start).min(line.text.len()));
        Some(Bounds::from_corners(
            point(x(bytes.start), origin.y),
            point(x(bytes.end), origin.y + px(LINE)),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_offsets_stay_on_character_boundaries() {
        let input = "a🌱ø";
        assert_eq!(
            [0, 1, 2, 3, 4, 5].map(|n| byte_at(input, n)),
            [0, 1, 5, 5, 7, 7]
        );
    }
}
