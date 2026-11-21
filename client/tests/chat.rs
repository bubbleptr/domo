//! The chat stream headless: domo's Markdown (code blocks with a copy button, lists, links), the multi-line composer,
//! and the window of recent items with Load earlier at its top.

mod common;

use std::path::PathBuf;

use common::{SCALE, click, press, render, runtime_themed, runtime_with, settle, texts};
use domo::protocol::Request;
use domo::ui::Ui;
use rune::render::write_png;
use rune::{Key, KeyEvent, Mods, Runtime};

fn snap(rt: &mut Runtime<Ui>, name: &str) {
    let (w, h, px) = render(rt);
    write_png(&PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name), w, h, &px).unwrap();
}

#[test]
fn domo_s_markdown_shows_code_lists_and_links_without_their_markers() {
    let (mut rt, api) = runtime_with(domo::markdown_chat);
    snap(&mut rt, "chat-markdown.png");
    let shown = texts(&rt);
    let has = |s: &str| shown.iter().any(|t| t.contains(s));
    for s in ["Traceback (most recent call last):", "KeyError: 'seq'", "feed.recent(limit)", "Check the cap", "Then the cursor", "nested step"] {
        assert!(has(s), "shows {s:?} in {shown:?}");
    }
    for raw in ["```", "- Check", "**", "[the docs]"] {
        assert!(!shown.iter().any(|t| t.contains(raw) && !t.contains("Traceback")), "no raw {raw:?} outside the user's own text");
    }
    let user = rt.elements().into_iter().find(|e| e.text.as_deref().is_some_and(|t| t.contains("Traceback"))).expect("the traceback");
    assert!(user.text.unwrap().contains("\n  File \"daemon/feed.py\", line 12, in recent\n"), "the user's lines stay as typed");

    // The code block's copy button puts exactly the fence's source on the clipboard.
    let reply = rt.state.model.feed.last().unwrap().seq;
    click(&mut rt, &format!("copy:{reply}:0"));
    assert_eq!(rt.copy_request.take().as_deref(), Some("def recent(limit=50):\n    return feed.recent(limit)"));

    // A web link opens in the browser; a local file is revealed; neither asks domod anything.
    click(&mut rt, "https://example.com/docs");
    assert_eq!(rt.take_url_requests(), ["https://example.com/docs"]);
    click(&mut rt, "/Users/me/code/app/daemon/feed.py");
    assert_eq!(*api.revealed.lock().unwrap(), ["/Users/me/code/app/daemon/feed.py"]);
    assert!(api.wire().is_empty());
}

#[test]
fn an_unterminated_fence_in_domo_s_typing_is_already_a_code_block() {
    let (rt, _) = runtime_with(|s| {
        s.load_fixture();
        s.apply(domo::protocol::ServerEvent::Typing { delta: "Run this:\n\n```sh\nbun test daemon".into() });
    });
    let code = rt.elements().into_iter().filter(|e| e.role == "code").count();
    assert_eq!(code, 1, "the open fence draws as code");
    assert!(texts(&rt).iter().any(|t| t == "bun test daemon"));
}

fn shift_enter(rt: &mut Runtime<Ui>) {
    rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
    settle(rt);
}

#[test]
fn shift_enter_starts_a_line_and_enter_sends_every_line() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("first line".into()));
    shift_enter(&mut rt);
    press(&mut rt, Key::Text("second line".into()));
    assert!(api.wire().is_empty(), "Shift+Enter sends nothing");
    press(&mut rt, Key::Enter);
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: "first line\nsecond line".into(), attachments: vec![] }]);
    assert_eq!(rt.state.composer.text, "");
}

#[test]
fn a_pasted_traceback_keeps_its_lines_and_indentation() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    let traceback = "Traceback (most recent call last):\n  File \"a.py\", line 3, in <module>\n    main()\nKeyError: 'seq'";
    rt.paste(traceback);
    settle(&mut rt);
    press(&mut rt, Key::Enter);
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: traceback.into(), attachments: vec![] }]);
}

#[test]
fn the_composer_grows_with_its_lines_then_scrolls() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let height = |rt: &Runtime<Ui>| rt.presented("composer-box").expect("the composer").0[3];
    let one = height(&rt);
    click(&mut rt, "composer");
    rt.paste("1\n2\n3");
    settle(&mut rt);
    let three = height(&rt);
    assert!(three > one + 20.0, "three lines are taller than one: {one} → {three}");
    rt.paste("\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20");
    settle(&mut rt);
    let many = height(&rt);
    assert!(many < domo::SIZE.1 / 3.0, "twenty lines stop growing well short of the window: {many}");
    snap(&mut rt, "chat-composer-tall.png");
}

/// The caret was white whatever the theme, so on the light composer it vanished.
#[test]
fn the_composer_caret_shows_on_the_light_theme() {
    let (mut rt, _) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "composer");
    rt.frame(0.0);
    let [x, y, _, h] = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("composer")).and_then(|e| e.caret)
        .expect("the focused composer reports its caret");
    let (w, _, px) = render(&mut rt);
    let (pixels, _) = px.as_chunks::<4>();
    let at = |x: f32, y: f32| pixels[(y * SCALE) as usize * w as usize + (x * SCALE) as usize];
    let bar = at(x + 12.0, y + h / 2.0);
    let ink = (0..(h * SCALE) as usize).map(|i| at(x, y + i as f32 / SCALE))
        .map(|p| (0..3).map(|c| p[c].abs_diff(bar[c]) as u32).sum::<u32>()).max().unwrap();
    snap(&mut rt, "chat-composer-caret-light.png");
    assert!(ink > 200, "the caret stands out from the bar {bar:?}: {ink}");
}

fn two_bubbles(s: &mut Ui) {
    let item = |seq: u64, kind: &str, body: &str| serde_json::json!({ "seq": seq, "at": 0, "kind": kind, "body": body, "data": null, "origin": null, "resolved": false });
    let feed = [item(1, "user", "what did the build say"), item(2, "domo", "the build passed on main")];
    s.load(serde_json::from_value(serde_json::json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
    s.conn = domo::ui::Conn::Up;
}

#[test]
fn chat_replaces_the_title_with_a_draggable_connection_capsule() {
    use domo::ui::Conn;

    let (mut rt, _) = runtime_with(two_bubbles);
    assert!(rt.find("title").is_none());
    assert!(rt.find("chat-capsule-name").is_some());
    let rect = |rt: &Runtime<Ui>, key: &str| rt.presented(key).expect(key).0;
    let [left, top, width, _] = rect(&rt, "viewport");
    let (x, y) = rt.find("chat-capsule").unwrap();
    assert!((x - (left + width / 2.0)).abs() < 1.0);
    assert!(top < 12.0 && (8.0..=12.0).contains(&rect(&rt, "chat-capsule")[1]));
    rt.pointer_down(x, y);
    assert_eq!(rt.take_titlebar_action(), Some(rune::TitlebarAction::Drag));
    rt.pointer_up(x, y);

    rt.set_viewport(domo::MIN_SIZE, SCALE);
    for (conn, label) in [(Conn::Up, "Domo, connected"), (Conn::Connecting, "Domo, connecting"), (Conn::Down, "Domo, disconnected")] {
        rt.update(move |s, _| s.conn = conn);
        settle(&mut rt);
        let capsule = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("chat-capsule")).unwrap();
        assert_eq!(capsule.label.as_deref(), Some(label));
        assert!(rt.find("chat-capsule-name").is_none());
        let toggle = rect(&rt, "sidebar-toggle");
        assert!(toggle[0] + toggle[2] < capsule.rect[0]);
    }

    for (key, title) in [("page-inbox", "Inbox"), ("page-tasks", "Tasks"), ("page-schedules", "Schedules"), ("page-agents", "Agents")] {
        click(&mut rt, key);
        let toolbar = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("toolbar")).unwrap();
        assert_eq!(toolbar.label.as_deref(), Some(title));
        assert!(rt.find("chat-capsule").is_none());
    }
}

#[test]
fn chat_paints_only_the_two_header_blurs_in_each_theme() {
    use rune::render::KIND_BACKDROP_BLUR;

    for dark in [true, false] {
        for scene in [Ui::load_fixture, domo::paper_chat] {
            let (rt, _) = runtime_themed(scene, dark);
            let sigmas: Vec<_> = rt.instances.iter().filter(|i| i.params[1] == KIND_BACKDROP_BLUR)
                .map(|i| i.params[0] / SCALE).collect();
            assert_eq!(sigmas, [2.0, 8.0]);
            assert!(sigmas.len() < rune::MAX_BACKDROP_BLURS);
        }
    }
}

const EDGE_LINE: &str = "至于具体怎么连过去的，这属于我内部的实现，就不展开了。";

fn edge_chat(s: &mut Ui) {
    domo::markdown_chat(s);
    let body = format!(
        "区别主要在影响范围：\n\n- **我的电脑**：一台云上的 Linux 机器，是我自己的工作环境，随便折腾不影响你，装工具、下大文件、跑脚本都优先放这儿。\n\n\
        - **你的电脑**：命令真的在你 Mac 上跑，能碰到你的文件、登录状态和账号，所以会先过安全审查，有风险的要你批准。只有确实需要你本机的东西时我才在那边执行。\n\n{EDGE_LINE}"
    );
    s.apply(serde_json::from_value(serde_json::json!({
        "type": "feed", "item": { "seq": 8, "at": 0, "kind": "domo", "body": body }
    })).unwrap());
}

#[derive(Clone, Copy, Debug)]
struct ComposerCase {
    multiline: bool,
    attachment: bool,
    error: bool,
}

impl ComposerCase {
    fn all() -> impl Iterator<Item = Self> {
        [false, true].into_iter().flat_map(|multiline| [false, true].into_iter().flat_map(move |attachment| {
            [false, true].map(|error| Self { multiline, attachment, error })
        }))
    }

    fn apply(self, rt: &mut Runtime<Ui>) {
        rt.update(move |s, _| {
            s.composer.clear();
            if self.multiline { s.composer.insert("1\n2\n3\n4\n5\n6\n7\n8"); }
            s.staging.files.clear();
            if self.attachment { s.staging.start("build.log"); }
            s.error = self.error.then(|| "Upload pending".into());
        });
    }
}

/// Find at least four glyph-ink pixels in the reference paragraph within 1pt of the edge.
fn last_ink_row(crossing: &[u8], background: &[u8], width: usize, edge: usize, line: [f32; 4]) -> Option<usize> {
    let (ink, _) = crossing.as_chunks::<4>();
    let (bare, _) = background.as_chunks::<4>();
    let left = (line[0] * SCALE).ceil() as usize;
    let right = ((line[0] + line[2].min(180.0)) * SCALE).floor() as usize;
    (edge - SCALE as usize..edge).rev().find(|&row| {
        let range = row * width + left..row * width + right;
        ink[range.clone()].iter().zip(&bare[range]).filter(|(a, b)| a[1].abs_diff(b[1]) >= 32).count() >= 4
    })
}

#[test]
fn crossing_text_reaches_the_last_point_above_the_pill_and_never_paints_below_it() {
    use domo::design::ThemePreset::{Monochrome, WarmPaper};
    use rune::render::KIND_GLYPH;

    for theme in [WarmPaper, Monochrome] {
        for dark in [false, true] {
            for size in [domo::MIN_SIZE, (1100.0, 560.0)] {
                let (mut rt, _) = runtime_themed(edge_chat, dark);
                rt.set_viewport(size, SCALE);
                rt.update(move |s, _| s.theme = theme);
                let pixels = ((size.0 * SCALE) as u32, (size.1 * SCALE) as u32);
                let mut draw = common::frame_renderer(pixels);
                let stride = pixels.0 as usize * 4;
                for case in ComposerCase::all() {
                    case.apply(&mut rt);
                    settle(&mut rt);
                    rt.update(|_, tx| tx.scroll_to_bottom_instant("viewport"));
                    settle(&mut rt);
                    let bottom = draw(&mut rt.text.atlas, &rt.instances);
                    let edge = rt.presented("composer-box").unwrap().0[1];
                    let line = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(EDGE_LINE)).expect("reference paragraph");
                    // Let the pill cover the bottom of the first line, as in the reference.
                    let offset = line.scrolled[1] + line.rect[1] + 14.0 - edge;
                    rt.update(move |_, tx| tx.scroll_to_y("viewport", offset));
                    settle(&mut rt);
                    let cut_line = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(EDGE_LINE)).unwrap();
                    assert!(cut_line.rect[1] < edge && edge < cut_line.rect[1] + cut_line.rect[3]);
                    let crossing = draw(&mut rt.text.atlas, &rt.instances);
                    let row = (edge * SCALE).ceil() as usize;
                    let boundary = row * stride;
                    assert!(bottom[..boundary] != crossing[..boundary], "the feed must actually move");
                    assert!(bottom[boundary..] == crossing[boundary..], "history leaked through {theme:?} dark={dark} {size:?} {case:?}");

                    // Render this exact frame without glyphs. Only text can change a pixel
                    // between these two images, including where it crosses the bubble's shadow.
                    let without_glyphs: Vec<_> = rt.instances.iter().copied().filter(|i| i.params[1] != KIND_GLYPH).collect();
                    let background = draw(&mut rt.text.atlas, &without_glyphs);
                    let ink_row = last_ink_row(&crossing, &background, pixels.0 as usize, row, cut_line.rect)
                        .unwrap_or_else(|| panic!("missing glyph ink at {edge}pt: {theme:?} dark={dark} {size:?} {case:?}"));
                    let ink_y = ink_row as f32 / SCALE;
                    assert!((0.0..=1.0).contains(&(edge - ink_y)), "ink={ink_y}, composer={edge}");

                    if theme == Monochrome && !dark && size.0 == 1100.0 && !case.multiline && case.attachment == case.error {
                        let name = if case.attachment { "chat-input-edge-accessories.png" } else { "chat-input-edge.png" };
                        write_png(&PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name), pixels.0, pixels.1, &crossing).unwrap();
                        println!("{name}: scroll={offset}pt, last glyph row={ink_y}pt, composer top={edge}pt");
                    }
                }
            }
        }
    }
}

#[test]
fn feed_clip_tracks_the_input_edge_on_every_frame() {
    use domo::design::ThemePreset::{Monochrome, WarmPaper};

    for size in [domo::MIN_SIZE, (1100.0, 560.0)] {
        for (theme, dark) in [(Monochrome, true), (WarmPaper, true), (Monochrome, false), (WarmPaper, false)] {
            let (mut rt, _) = runtime_themed(edge_chat, dark);
            rt.set_viewport(size, SCALE);
            rt.update(move |s, _| s.theme = theme);
            settle(&mut rt);
            // Also shrink from the tallest composer back to a single empty line.
            for case in ComposerCase::all().chain(ComposerCase::all().take(1)) {
                case.apply(&mut rt);
                rt.update(move |_, tx| tx.scroll_to("viewport", 0.0, if case.error { 100.0 } else { 240.0 }));
                for frame in 0..90 {
                    rt.frame(1.0 / 60.0);
                    let stream = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("stream")).unwrap();
                    let clip = stream.visible[1] + stream.visible[3];
                    let edge = rt.presented("composer-box").unwrap().0[1];
                    assert!((clip - edge).abs() <= 1.0, "{theme:?} {size:?} {case:?} frame {frame}: stream ends at {clip}, pill at {edge}");
                }
            }
        }
    }
}

/// Drags across the text element showing `content` from its first to its last glyph, then copies.
fn drag_copy(rt: &mut Runtime<Ui>, content: &str) -> Option<String> {
    let [x, y, w, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(content))
        .unwrap_or_else(|| panic!("no text {content:?}")).target;
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.pointer_down(x + 1.0, y + h / 2.0);
    rt.pointer_move(x + w - 1.0, y + h / 2.0);
    rt.pointer_up(x + w - 1.0, y + h / 2.0);
    settle(rt);
    rt.key(KeyEvent { key: Key::Command('c'), mods: Mods { cmd: true, ..Mods::default() } });
    settle(rt);
    clipboard.text().map(|t| t.to_string())
}

#[test]
fn a_drag_across_either_bubble_selects_its_text_to_copy() {
    let (mut rt, _) = runtime_with(two_bubbles);
    assert_eq!(drag_copy(&mut rt, "what did the build say").as_deref(), Some("what did the build say"));
    assert_eq!(drag_copy(&mut rt, "the build passed on main").as_deref(), Some("the build passed on main"));
}

const NOTICE: &str = r#"Review "https://github.com/bubbleptr/domo/pull/65". See **docs** at <https://example.com>."#;

fn notice_chat(s: &mut Ui) {
    let feed = serde_json::json!([{ "seq": 1, "kind": "notice", "body": NOTICE }]);
    s.load(serde_json::from_value(serde_json::json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
    s.sidebar = s.sidebar.collapsed();
    s.conn = domo::ui::Conn::Up;
}

#[test]
fn quoted_and_bracketed_notice_urls_open_in_the_browser() {
    let (mut rt, _) = runtime_with(notice_chat);
    let urls = ["https://github.com/bubbleptr/domo/pull/65", "https://example.com"];
    for url in urls {
        let link = rt.elements().into_iter().find(|e| e.key.as_deref() == Some(url)).expect(url);
        assert_eq!(link.role, "link");
        assert_eq!(link.label.as_deref(), Some(url));
        click(&mut rt, url);
    }
    assert_eq!(rt.take_url_requests(), urls);
}

#[test]
fn dragging_across_a_notice_copies_the_literal_text_including_its_link() {
    let (mut rt, _) = runtime_with(notice_chat);
    assert_eq!(drag_copy(&mut rt, NOTICE).as_deref(), Some(NOTICE));
    assert!(rt.take_url_requests().is_empty());
}

#[test]
fn a_long_notice_url_wraps_within_a_narrow_feed() {
    let (mut rt, _) = runtime_with(notice_chat);
    let body = format!("Review https://example.com/{} now", "a".repeat(200));
    rt.update(|s, _| s.model.feed[0].body = body.clone());
    rt.set_viewport((360.0, domo::SIZE.1), SCALE);
    settle(&mut rt);
    let [left, _, width, _] = rt.presented("item:1").expect("notice row").0;
    let [x, _, w, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(&body)).expect("notice text").target;
    assert!(x >= left - 1.0 && x + w <= (left + width).min(360.0) + 1.0, "text {x} + {w} inside row {left} + {width}");
    assert!(h > 40.0, "the URL wraps onto several lines: {h}");
}

/// The composer's selection highlight was white at 20 %, so selecting on the light theme looked like nothing happened.
#[test]
fn select_all_in_the_composer_shows_on_the_light_theme() {
    let (mut rt, _) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("select me please".into()));
    let caret = |rt: &Runtime<Ui>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("composer")).and_then(|e| e.caret).unwrap();
    let [end, y, _, _] = caret(&rt);
    let [start, ..] = { rt.key(KeyEvent { key: Key::Home, mods: Mods::default() }); settle(&mut rt); caret(&rt) };
    rt.key(KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ..Mods::default() } });
    settle(&mut rt);
    assert_eq!(rt.state.composer.selected(), "select me please");
    // One render per test: a second draws without glyphs. The line box's top edge sits above every glyph,
    // so there only the highlight differs from the bar beside it.
    let (width, _, px) = render(&mut rt);
    let at = |x: f32| { let i = (((y + 1.0) * SCALE) as usize * width as usize + (x * SCALE) as usize) * 4; [px[i], px[i + 1], px[i + 2]] };
    let bar = at(end + 40.0);
    let lit = (start as usize + 2..end as usize - 2).filter(|&x| (0..3).map(|c| at(x as f32)[c].abs_diff(bar[c]) as u32).sum::<u32>() > 30).count();
    snap(&mut rt, "chat-composer-selected-light.png");
    assert!(lit as f32 > 0.9 * (end - start - 4.0), "the highlight spans the text: {lit} of {} points differ from the bar {bar:?}", end - start - 4.0);
}

fn message(seq: u64) -> serde_json::Value {
    let kind = if seq.is_multiple_of(2) { "user" } else { "domo" };
    serde_json::json!({ "seq": seq, "at": 0, "kind": kind, "body": format!("message {seq}"), "data": null, "origin": null, "resolved": false })
}

/// A long-running window: 260 messages, seq 1001 to 1260, more than the chat draws, with older history on domod.
fn long_history(s: &mut Ui) {
    let feed: Vec<serde_json::Value> = (1001..=1260).map(message).collect();
    s.load(serde_json::from_value(serde_json::json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
    s.conn = domo::ui::Conn::Up;
}

#[test]
fn last_message_clears_the_dock_as_the_composer_grows() {
    let (mut rt, _) = runtime_with(long_history);
    rt.set_viewport(domo::MIN_SIZE, SCALE);
    settle(&mut rt);
    let rect = |rt: &Runtime<Ui>, key: &str| rt.presented(key).expect(key).0;
    for multiline in [false, true] {
        if multiline {
            click(&mut rt, "composer");
            rt.paste("1\n2\n3\n4\n5\n6\n7\n8");
            rt.update(|s, _| {
                s.staging.start("build.log");
                s.error = Some("Upload pending".into());
            });
            settle(&mut rt);
        }
        let dock = rect(&rt, "chat-dock");
        let viewport = rect(&rt, "viewport");
        assert!((viewport[1] + viewport[3] - dock[1]).abs() < 1.0);
        assert_eq!(dock[1], rect(&rt, "composer-box")[1]);
        let last = rect(&rt, "item:1260");
        assert!(last[1] >= viewport[1] && last[1] + last[3] <= dock[1], "{last:?} above {dock:?}");
        assert!((last[1] + last[3] - dock[1]).abs() <= 1.0, "no trailing spacer after {last:?}");
    }
    let bar = rect(&rt, "composer-box");
    let last = rect(&rt, "item:1260");
    // Reveal older history until the last row lies inside the input's vertical bounds.
    let offset = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("item:1260")).unwrap().scrolled[1];
    rt.update(move |_, tx| tx.scroll_to_y("viewport", offset - (bar[1] - last[1] + last[3] / 2.0)));
    settle(&mut rt);
    let last = rect(&rt, "item:1260");
    assert!(last[1] >= bar[1] && last[1] < bar[1] + bar[3]);
    assert_eq!(rect(&rt, "composer-box"), bar);
}

fn page(from: u64, to: u64, more: bool) -> serde_json::Value {
    serde_json::json!({ "feed": (from..=to).map(message).collect::<Vec<_>>(), "more": more })
}

fn feed_calls(api: &common::Recorder) -> Vec<String> {
    api.history.lock().unwrap().clone()
}

/// Wheels the stream back as far as it goes.
fn scroll_to_top(rt: &mut Runtime<Ui>) {
    for _ in 0..200 {
        rt.wheel(600.0, 400.0, 400.0);
        rt.frame(1.0 / 60.0);
    }
    settle(rt);
}

fn drawn(rt: &Runtime<Ui>, seq: u64) -> bool {
    rt.find(&format!("item:{seq}")).is_some()
}

fn top(rt: &Runtime<Ui>, seq: u64) -> f32 {
    rt.presented(&format!("item:{seq}")).unwrap_or_else(|| panic!("item:{seq} is drawn")).0[1]
}

#[test]
fn the_chat_draws_the_newest_two_hundred_and_scrolling_back_stops_there() {
    let (mut rt, api) = runtime_with(long_history);
    assert!(drawn(&rt, 1260) && drawn(&rt, 1061), "the newest 200 are drawn");
    assert!(!drawn(&rt, 1060), "nothing older than them is");
    scroll_to_top(&mut rt);
    assert!(rt.presented("load-earlier").is_some_and(|(r, _)| r[1] >= 0.0), "Load earlier waits at the top");
    let label = rt.elements().iter().find(|e| e.key.as_deref() == Some("load-earlier")).and_then(|e| e.label.clone());
    assert_eq!(label.as_deref(), Some("Load earlier"));
    assert!(feed_calls(&api).is_empty(), "scrolling alone asks domod for nothing");
    snap(&mut rt, "chat-load-earlier.png");
}

#[test]
fn load_earlier_shows_the_batch_above_then_fetches_older_history_keeping_the_view_still() {
    let (mut rt, api) = runtime_with(long_history);
    scroll_to_top(&mut rt);

    // The window already holds 60 more: the first press shows 50 of them without asking domod.
    let before = top(&rt, 1061);
    click(&mut rt, "load-earlier");
    assert!(drawn(&rt, 1011) && !drawn(&rt, 1010), "the next 50 are drawn");
    assert!((top(&rt, 1061) - before).abs() < 1.0, "what was on screen stays put: {before} → {}", top(&rt, 1061));
    assert!(feed_calls(&api).is_empty());

    scroll_to_top(&mut rt);
    click(&mut rt, "load-earlier");
    assert!(drawn(&rt, 1001), "the last ten held here");
    assert!(feed_calls(&api).is_empty());

    // Nothing more is held: the next press fetches the page before the oldest, once however often it is pressed.
    scroll_to_top(&mut rt);
    click(&mut rt, "load-earlier");
    click(&mut rt, "load-earlier");
    assert_eq!(feed_calls(&api), ["GET /feed?before=1001&limit=50"]);

    let before = top(&rt, 1001);
    api.answer_history(&mut rt, Ok((200, page(951, 1000, false))));
    assert!(drawn(&rt, 951), "the fetched page is drawn");
    assert!((top(&rt, 1001) - before).abs() < 1.0, "what was on screen stays put: {before} → {}", top(&rt, 1001));
    scroll_to_top(&mut rt);
    assert!(rt.find("load-earlier").is_none(), "domod has nothing older and the window holds nothing hidden");
}

#[test]
fn a_new_message_never_takes_away_the_history_just_loaded() {
    let (mut rt, _) = runtime_with(long_history);
    scroll_to_top(&mut rt);
    click(&mut rt, "load-earlier");
    rt.update(|s, _| s.apply(serde_json::from_value(serde_json::json!({ "type": "feed", "item": message(1261) })).unwrap()));
    settle(&mut rt);
    assert!(drawn(&rt, 1011), "the oldest loaded is still drawn while domo talks");
}

#[test]
fn a_short_chat_has_nothing_earlier_to_load() {
    let (mut rt, api) = runtime_with(|s| {
        let feed: Vec<serde_json::Value> = (1..=30).map(message).collect();
        s.load(serde_json::from_value(serde_json::json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
        s.conn = domo::ui::Conn::Up;
    });
    scroll_to_top(&mut rt);
    assert!(drawn(&rt, 1));
    assert!(rt.find("load-earlier").is_none(), "a snapshot under 200 is the whole history");
    assert!(feed_calls(&api).is_empty());
}

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

fn uploaded(id: &str, name: &str, mime: &str) -> serde_json::Value {
    serde_json::json!({ "id": id, "name": name, "mime": mime, "size": 1 })
}

#[test]
fn a_pasted_screenshot_and_a_dropped_log_go_with_the_next_message() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    let log = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("build.log");
    std::fs::write(&log, "error: build/ is stale\n").unwrap();
    click(&mut rt, "composer");
    let png = std::fs::read(fixtures().join("shot.png")).unwrap();
    rt.paste_content(rune::ClipboardContent::default().with_image(rune::ClipboardImage::from_png(png).unwrap()));
    settle(&mut rt);
    rt.drop_files(vec![log.clone()], Some((600.0, 400.0)));
    settle(&mut rt);
    assert_eq!(*api.uploads.lock().unwrap(), ["Pasted image.png", "build.log"]);
    assert_eq!(rt.state.composer.text, "", "a pasted image isn't text");
    assert!(rt.find("staged:1").is_some() && rt.find("staged:2").is_some(), "a chip for each");

    press(&mut rt, Key::Text("the stream is cut off".into()));
    press(&mut rt, Key::Enter);
    assert!(api.posts.lock().unwrap().is_empty(), "Send waits for the uploads");
    assert_eq!(rt.state.composer.text, "the stream is cut off", "and keeps the text");

    api.answer(&mut rt, Ok((201, uploaded("a1", "Pasted image.png", "image/png"))));
    api.answer(&mut rt, Ok((201, uploaded("b2", "build.log", "text/plain"))));
    assert_eq!(*api.downloads.lock().unwrap(), ["/uploads/a1"], "the screenshot's thumbnail comes from domod, by id");
    snap(&mut rt, "chat-staged.png");
    press(&mut rt, Key::Enter);
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: "the stream is cut off".into(), attachments: vec!["a1".into(), "b2".into()] }]);
    assert!(rt.find("staged:1").is_none(), "sent files leave the composer");
}

#[test]
fn a_file_alone_is_a_message_and_a_removed_one_stays_behind() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    let log = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("alone.log");
    std::fs::write(&log, "x").unwrap();
    rt.drop_files(vec![log.clone(), fixtures().join("shot.png")], Some((600.0, 400.0)));
    settle(&mut rt);
    api.answer(&mut rt, Ok((201, uploaded("a1", "alone.log", "text/plain"))));
    click(&mut rt, "unstage:2");
    api.answer(&mut rt, Ok((201, uploaded("b2", "shot.png", "image/png"))));
    click(&mut rt, "send");
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: String::new(), attachments: vec!["a1".into()] }]);
}

#[test]
fn a_users_screenshot_shows_on_their_bubble_and_opens_and_a_log_shows_by_name() {
    let (mut rt, api) = runtime_with(domo::attachments_chat);
    snap(&mut rt, "chat-attachments.png");
    let user = rt.state.model.feed.iter().rev().find(|f| f.kind == domo::protocol::FeedKind::User).unwrap().seq;
    let (thumb, _) = rt.presented(&format!("attachment:{user}:0")).expect("the screenshot is drawn");
    assert!(thumb[3] > 60.0 && thumb[3] <= 220.0, "a thumbnail: {thumb:?}");
    assert!((thumb[2] / thumb[3] - 800.0 / 520.0).abs() < 0.03, "keeps its shape: {thumb:?}");
    assert!(texts(&rt).iter().any(|t| t == "build.log"), "a file shows by name");
    click(&mut rt, &format!("attachment:{user}:0"));
    click(&mut rt, &format!("attachment:{user}:1"));
    assert_eq!(*api.opened_uploads.lock().unwrap(), ["5f0c1a2b3c4d5e6f.png"], "an image opens by id; another file only shows its name");
    assert!(api.revealed.lock().unwrap().is_empty() && api.opened.lock().unwrap().is_empty());
}

#[test]
fn a_late_answer_for_a_removed_file_never_lands_on_a_file_staged_after_a_send() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    let png = std::fs::read(fixtures().join("shot.png")).unwrap();
    let paste = |rt: &mut Runtime<Ui>| {
        rt.paste_content(rune::ClipboardContent::default().with_image(rune::ClipboardImage::from_png(png.clone()).unwrap()));
        settle(rt);
    };
    click(&mut rt, "composer");
    paste(&mut rt);
    click(&mut rt, "unstage:1");
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("never mind the picture".into()));
    press(&mut rt, Key::Enter);
    assert_eq!(api.posts.lock().unwrap().len(), 1, "sent without the picture");
    click(&mut rt, "composer");
    paste(&mut rt);
    assert_eq!(api.uploads.lock().unwrap().len(), 2);

    // The removed file's upload answers only now.
    api.answer(&mut rt, Ok((201, uploaded("aaaa", "Pasted image.png", "image/png"))));
    assert_eq!(rt.state.staging.ready(), None, "the new file is still uploading");
    api.answer(&mut rt, Ok((201, uploaded("bbbb", "Pasted image.png", "image/png"))));
    assert_eq!(rt.state.staging.ready(), Some(vec!["bbbb".to_owned()]));
}

#[test]
fn a_thumbnail_that_failed_to_load_is_fetched_again_after_a_reconnect_not_before() {
    let snapshot = || -> domo::protocol::StateSnapshot {
        serde_json::from_value(serde_json::json!({ "feed": [{
            "seq": 1, "at": 0, "kind": "user", "body": "look", "data": null, "origin": null, "resolved": false,
            "attachments": [{ "id": "5f0c1a2b3c4d5e6f", "name": "shot.png", "mime": "image/png", "size": 1 }]
        }], "tasks": [], "typing": "" }))
        .unwrap()
    };
    let (mut rt, api) = runtime_with(|s| s.conn = domo::ui::Conn::Up);
    rt.update(move |s, _| s.load(snapshot()));
    settle(&mut rt);
    assert_eq!(*api.downloads.lock().unwrap(), ["/uploads/5f0c1a2b3c4d5e6f"]);
    api.answer_download(&mut rt, Err("connection refused".into()));
    settle(&mut rt);
    assert_eq!(api.downloads.lock().unwrap().len(), 1, "no retry while nothing new arrives");

    // domod is back: the link reloads the snapshot.
    rt.update(move |s, _| s.load(snapshot()));
    settle(&mut rt);
    assert_eq!(api.downloads.lock().unwrap().len(), 2);
    let png = std::fs::read(fixtures().join("shot.png")).unwrap();
    api.answer_download(&mut rt, Ok(png));
    rt.state.images.wait();
    rt.update(|_, _| {}); // what the decode's waker does in the window
    settle(&mut rt);
    assert!(rt.presented("attachment:1:0").is_some_and(|(r, _)| r[3] > 60.0), "the thumbnail shows");
}

#[test]
fn the_plus_button_attaches_a_chosen_file_and_a_cancel_attaches_nothing() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    let log = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("picked.log");
    std::fs::write(&log, "x").unwrap();
    click(&mut rt, "attach");
    settle(&mut rt);
    rt.resolve_file_dialog(None).expect("+ opens a file dialog");
    settle(&mut rt);
    assert!(api.uploads.lock().unwrap().is_empty(), "a cancelled dialog attaches nothing");

    click(&mut rt, "attach");
    settle(&mut rt);
    rt.resolve_file_dialog(Some(log)).unwrap();
    settle(&mut rt);
    assert_eq!(*api.uploads.lock().unwrap(), ["picked.log"]);
    assert!(rt.find("staged:1").is_some());
}

#[test]
fn while_domod_is_down_a_toast_says_so_on_every_page_and_offers_a_restart_when_the_app_runs_it() {
    let (rt, _) = runtime_with(domo::ui::Ui::load_fixture);
    assert!(rt.find("domod-down").is_none(), "nothing while domod is up");
    assert!(rt.find("status").is_none(), "no bar over the chat");

    for (page, dialog) in [(domo::ui::Page::Chat, false), (domo::ui::Page::Tasks, false), (domo::ui::Page::Agents, false), (domo::ui::Page::Chat, true)] {
        let (mut rt, _) = runtime_with(|s| {
            s.load_fixture();
            s.conn = domo::ui::Conn::Down;
        });
        rt.state.page = page;
        if dialog {
            rt.state.settings_open = Some(domo::settings::Category::General);
        }
        common::settle(&mut rt);
        let sock = rt.state.sock.clone();
        assert!(rt.find("domod-down").is_some(), "{page:?}: the toast");
        assert!(texts(&rt).iter().any(|t| t.contains(&sock)), "{page:?}: names the socket");
        assert!(rt.find("status").is_none(), "{page:?}: no bar");
        assert!(!restart_shown(&rt), "{page:?}: no restart when the app doesn't run domod");
    }

    let (rt, _) = runtime_with(|s| {
        s.load_fixture();
        s.conn = domo::ui::Conn::Down;
        s.daemon = Some(domo::ui::Daemon {
            managed: Some(domo::domod::Managed { root: "/nowhere".into(), bun: "/nowhere/bun".into() }),
            sock: "/tmp/domo-test.sock".into(),
            home: "/tmp".into(),
            report: std::sync::Arc::new(|_| {}),
        });
    });
    assert!(restart_shown(&rt), "the app runs domod, so it can restart it");
}

fn restart_shown(rt: &Runtime<Ui>) -> bool {
    rt.elements().iter().any(|e| e.label.as_deref() == Some("Restart domod"))
}

#[test]
fn with_command_return_to_send_return_starts_a_new_line() {
    let (mut rt, api) = runtime_with(|s| {
        s.load_fixture();
        s.set_send_key(domo::prefs::SendKey::CommandEnter);
    });
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("first".into()));
    press(&mut rt, Key::Enter);
    press(&mut rt, Key::Text("second".into()));
    assert!(api.wire().is_empty(), "Return sent nothing");
    assert_eq!(rt.state.composer.text, "first\nsecond");

    rt.key(KeyEvent { key: Key::Enter, mods: Mods { cmd: true, ..Mods::default() } });
    settle(&mut rt);
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: "first\nsecond".into(), attachments: vec![] }]);
    assert_eq!(rt.state.composer.text, "");
}

fn codex_approval(seq: u64, tool: &str, args: serde_json::Value) -> domo::protocol::ServerEvent {
    let item = serde_json::json!({
        "seq": seq, "at": 1794992400000u64, "kind": "decision", "body": format!("Clean build: {tool}"), "resolved": false,
        "data": {
            "id": format!("call:c{seq}"), "kind": "call", "tag": "Approval", "tone": "attention",
            "subject": "Clean build", "agent": "codex-1", "repo": "app", "subtitle": "app · codex-1",
            "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
            "evidence": { "kind": "call", "callKind": "harness", "tool": tool, "args": args }
        }
    });
    domo::protocol::ServerEvent::Feed { item: serde_json::from_value(item).unwrap() }
}

#[test]
fn a_codex_approval_lists_the_permissions_it_asks_for_and_a_patch_its_files() {
    let (rt, _) = runtime_with(|s| {
        s.load_fixture();
        s.apply(codex_approval(10, "bash", serde_json::json!({
            "command": "bun install",
            "cwd": "/w/app",
            "permissions": { "network": { "enabled": true }, "fileSystem": {
                "write": ["/x"], "read": ["/y"],
                "entries": [{ "path": { "type": "path", "path": "/x" }, "access": "write" }]
            } }
        })));
        // Without `write`/`read`, the entries say what is asked for.
        s.apply(codex_approval(12, "bash", serde_json::json!({
            "command": "make",
            "permissions": { "fileSystem": { "entries": [{ "path": { "type": "path", "path": "/z" }, "access": "deny" }] } }
        })));
        s.apply(codex_approval(11, "patch", serde_json::json!({
            "paths": ["src/a.rs", "src/b.rs", "src/old.rs"], "moves": [{ "from": "src/old.rs", "to": "src/new.rs" }], "sha256": "abc123"
        })));
    });
    let shown = texts(&rt);
    for line in ["bun install", "+ network", "+ write /x", "+ read /y", "in /w/app", "+ deny /z", "src/a.rs", "src/b.rs", "src/old.rs → src/new.rs"] {
        assert!(shown.iter().any(|t| t == line), "shows {line:?}");
    }
    assert_eq!(shown.iter().filter(|t| *t == "+ write /x").count(), 1, "an entry repeating `write` isn't listed again");
    assert!(!shown.iter().any(|t| t == "src/old.rs"), "a moved file shows once, as its move");
    assert!(!shown.iter().any(|t| t.contains("sha256") || t.contains("\"permissions\"") || t.contains("\"type\"")), "no raw JSON");
}

fn said(seq: u64, kind: &str) -> serde_json::Value {
    serde_json::json!({ "seq": seq, "at": 0, "kind": kind, "body": format!("message {seq}"), "data": null, "origin": null, "resolved": false })
}

/// domo, domo, user: the two replies from domo form one run.
fn a_run_of_replies(s: &mut Ui) {
    let feed = vec![said(1, "domo"), said(2, "domo"), said(3, "user")];
    s.load(serde_json::from_value(serde_json::json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
    s.conn = domo::ui::Conn::Up;
}

/// Consecutive bubbles from one sender sit close, and the corners where they meet on the sender's side tighten,
/// so the run reads as one turn; a change of sender keeps the full gap and round corners.
#[test]
fn consecutive_bubbles_from_one_sender_join_at_the_seam() {
    let (mut rt, _) = runtime_with(a_run_of_replies);
    let rect = |rt: &Runtime<Ui>, seq: u64| rt.presented(&format!("item:{seq}")).unwrap_or_else(|| panic!("item:{seq} is drawn")).0;
    let [left, y1, width, h1] = rect(&rt, 1);
    let [_, y2, _, h2] = rect(&rt, 2);
    let [_, y3, _, _] = rect(&rt, 3);
    let joined = y2 - (y1 + h1);
    let apart = y3 - (y2 + h2);
    assert!(joined < apart, "the run sits closer ({joined}) than a change of sender ({apart})");

    let (w, _, px) = render(&mut rt);
    let at = |x: f32, y: f32| { let i = ((y * SCALE) as usize * w as usize + (x * SCALE) as usize) * 4; [px[i], px[i + 1], px[i + 2]] };
    let differs = |a: [u8; 3], b: [u8; 3]| (0..3).map(|c| a[c].abs_diff(b[c]) as u32).sum::<u32>() > 6;
    let page = at(left + width - 2.0, y1 + h1 - 2.0);
    let fill = at(left + 30.0, y1 + h1 / 2.0);
    assert!(differs(fill, page), "the bubble shows against the page");
    // 2 pt in from the seam corner: inside a tight corner, outside a round one.
    assert!(differs(at(left + 2.0, y1 + h1 - 2.0), page), "the seam corner of the first reply is tight");
    assert!(differs(at(left + 2.0, y2 + 2.0), page), "the seam corner of the second reply is tight");
    assert!(!differs(at(left + 2.0, y1 + 2.0), page), "the run's outer corner stays round");
    snap(&mut rt, "chat-bubble-run.png");
}

#[test]
fn a_domo_reply_renders_inline_image_and_file_artifacts_and_opens_them_on_click() {
    let (mut rt, api) = runtime_with(domo::with_artifacts);
    let msg_seq = rt.state.model.feed.iter().find(|i| i.kind == domo::protocol::FeedKind::Domo).unwrap().seq;
    let shot_key = format!("artifact:msg:{msg_seq}:0");
    let log_key = format!("artifact:msg:{msg_seq}:2");

    let (shot, _) = rt.presented(&shot_key).expect("domo artifact thumbnail is drawn");
    assert!(shot[3] > 60.0 && shot[3] <= 220.0, "thumbnail height: {shot:?}");
    let shown = texts(&rt);
    assert!(shown.iter().any(|t| t == "ui: shot.png"), "{shown:?}");
    assert!(shown.iter().any(|t| t == "checks.log"), "{shown:?}");
    assert!(shown.iter().any(|t| t == "image unavailable"), "{shown:?}");

    click(&mut rt, &shot_key);
    click(&mut rt, &log_key);
    assert_eq!(
        *api.opened.lock().unwrap(),
        [
            fixtures().join("shot.png").display().to_string(),
            fixtures().join("checks.log").display().to_string(),
        ]
    );
    snap(&mut rt, "chat-domo-artifacts.png");
}
