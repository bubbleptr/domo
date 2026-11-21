mod common;

use std::path::Path;

use common::{SCALE, render, runtime_themed, runtime_with, settle};
use domo::design::{ThemePreset, layout, space};
use domo::ui::{Conn, Page, Ui};
use rune::Runtime;
use serde_json::json;

const TOKEN: &str = "crossing_text_reaches_the_last_point_above_the_pill_and_never_paints_below";
const IMAGES: [(&str, f32, f32); 2] = [("panorama.png", 1536.0, 192.0), ("portrait.png", 96.0, 576.0)];

fn fixture(s: &mut Ui) {
    let files = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let artifacts: Vec<_> = IMAGES
        .iter()
        .map(|(name, _, _)| json!({"label": name, "path": files.join(name)}))
        .collect();
    s.load(serde_json::from_value(json!({
        "tasks": [{"id": "overflow", "title": "Compare screenshots", "status": "in_review", "summary": TOKEN, "artifacts": artifacts}],
        "feed": [{"seq": 1, "kind": "domo", "body": "", "artifacts": artifacts}],
        "typing": ""
    })).unwrap());
    s.conn = Conn::Up;
    s.page = Page::Tasks;
    s.unfolded.insert("expand:overflow".into());
}

fn rect(rt: &Runtime<Ui>, key: &str) -> [f32; 4] {
    rt.presented(key).unwrap_or_else(|| panic!("missing {key}")).0
}

fn assert_complete_image(frame: &[u8], stride: u32, [x, y, w, h]: [f32; 4]) {
    // Each fixture has a different stripe along each source edge. Losing even one
    // side to a clip or a cover crop changes a sample inside the thumbnail.
    for (u, v, color) in [
        (0.04, 0.5, [23, 115, 115]),
        (0.96, 0.5, [130, 64, 158]),
        (0.5, 0.04, [184, 104, 40]),
        (0.5, 0.96, [56, 64, 78]),
    ] {
        let (px, py) = (((x + u * w) * SCALE) as usize, ((y + v * h) * SCALE) as usize);
        let i = (py * stride as usize + px) * 4;
        assert!(
            frame[i..i + 3].iter().zip(color).all(|(a, b)| a.abs_diff(b) <= 2),
            "missing image edge at ({px},{py}): {:?}, expected {color:?}",
            &frame[i..i + 3]
        );
    }
}

#[test]
fn task_images_fit_the_content_rect_and_preserve_all_four_edges() {
    for dark in [false, true] {
        for preset in [ThemePreset::Monochrome, ThemePreset::WarmPaper] {
            for range in [0..2, 0..1, 1..2] {
                let images = &IMAGES[range.clone()];
                let (mut rt, _) = runtime_themed(fixture, dark);
                rt.update(|s, _| {
                    s.theme = preset;
                    let task = &mut s.model.tasks[0];
                    task.artifacts = task.artifacts[range].to_vec();
                });
                for size in [(1100.0, 560.0), domo::MIN_SIZE, (480.0, 480.0)] {
                    rt.set_viewport(size, SCALE);
                    settle(&mut rt);
                    let [cx, cy, cw, ch] = rect(&rt, "task:overflow");
                    let board = rt.find("tasks-board").is_some();
                    assert_eq!(board, size.0 == 1100.0);
                    let pad = if board { space::MD } else { space::LG };
                    let (width, height, frame) = render(&mut rt);
                    if images.len() == 2 && board && !dark && preset == ThemePreset::Monochrome {
                        rune::render::write_png(
                            &Path::new(env!("CARGO_TARGET_TMPDIR")).join("task-overflow.png"),
                            width,
                            height,
                            &frame,
                        )
                        .unwrap();
                    }
                    let mut previous_bottom = cy + space::MD;
                    for (i, (_, w, h)) in images.iter().enumerate() {
                        let image @ [x, y, iw, ih] = rect(&rt, &format!("artifact:overflow:{i}"));
                        assert!(
                            x >= cx + pad
                                && x + iw <= cx + cw - pad + 0.01
                                && y >= previous_bottom
                                && y + ih <= cy + ch - space::MD + 0.01,
                            "{size:?}: image {i} {image:?} outside card {cx},{cy} {cw}x{ch}, inset {pad}"
                        );
                        let expected = (cw - 2.0 * pad).min(w / SCALE).min(layout::THUMB_MAX_H * w / h);
                        assert!(
                            (iw - expected).abs() < 1.0 && (ih - expected * h / w).abs() < 1.0,
                            "expected width {expected}, got {iw}x{ih}"
                        );
                        assert_complete_image(&frame, width, image);
                        previous_bottom = y + ih;
                    }
                }
            }
        }
    }
}

#[test]
fn long_task_token_wraps_within_the_content_width() {
    let (mut rt, _) = runtime_with(fixture);
    for size in [(1100.0, 560.0), domo::MIN_SIZE, (480.0, 480.0)] {
        rt.set_viewport(size, SCALE);
        settle(&mut rt);
        let [cx, _, cw, _] = rect(&rt, "task:overflow");
        let pad = if rt.find("tasks-board").is_some() {
            space::MD
        } else {
            space::LG
        };
        let [x, _, width, h] = rt
            .elements()
            .into_iter()
            .find(|e| e.text.as_deref() == Some(TOKEN))
            .unwrap()
            .rect;
        assert!(
            h > 20.0 && x >= cx + pad && x + width <= cx + cw - pad + 0.01,
            "{size:?}: token at {x}, {width}x{h}"
        );
    }
}

#[test]
fn chat_artifacts_fit_an_image_only_bubble_on_resize() {
    let (mut rt, _) = runtime_with(fixture);
    rt.update(|s, _| s.page = Page::Chat);
    for size in [(1100.0, 560.0), domo::MIN_SIZE, (480.0, 480.0)] {
        rt.set_viewport(size, SCALE);
        settle(&mut rt);
        let elements = rt.elements();
        let row = elements
            .iter()
            .position(|el| el.key.as_deref() == Some("item:1"))
            .unwrap();
        let [bx, _, bw, _] = elements.iter().find(|el| el.parent == Some(row)).unwrap().rect;
        let [x, _, w, h] = rect(&rt, "artifact:msg:1:0");
        let [rx, _, rw, _] = elements[row].rect;
        assert!(
            bx >= rx && bx + bw <= rx + rw + 0.01,
            "bubble {bx} + {bw}, row {rx} + {rw}"
        );
        assert!(
            x >= bx + space::MD && x + w <= bx + bw - space::MD + 0.01 && w > 100.0 && (w / 8.0 - h).abs() < 1.0,
            "{size:?}: panorama {w}x{h} at {x}, bubble {bw} at {bx}"
        );
    }
}

#[test]
fn chat_body_token_wraps_above_artifacts() {
    let (mut rt, _) = runtime_with(fixture);
    rt.update(|s, _| {
        s.page = Page::Chat;
        s.model.feed[0].body = TOKEN.to_owned();
    });
    rt.set_viewport((480.0, 480.0), SCALE);
    settle(&mut rt);
    let els = rt.elements();
    let row = els.iter().position(|el| el.key.as_deref() == Some("item:1")).unwrap();
    let bubble = els.iter().find(|el| el.parent == Some(row)).unwrap().rect;
    let body = els
        .iter()
        .find(|el| el.text.as_deref().is_some_and(|t| t.contains(TOKEN)))
        .unwrap()
        .rect;
    assert!(
        body[3] > 32.0 && body[2] <= bubble[2] - 2.0 * space::MD + 0.1,
        "row {:?}, bubble {bubble:?}, body {body:?}",
        els[row].rect
    );
}
