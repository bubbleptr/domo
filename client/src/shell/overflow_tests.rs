use super::*;
use crate::api::NoApi;
use rune::render::cpu_boot::{self, Scene, Target};
use rune::{Env, Runtime};
use std::sync::Arc;

fn isolated_card(s: &Ui, cx: &mut Cx<Ui>) -> El {
    let theme = Theme::for_preset(cx.system_dark(), s.theme);
    let task = &s.model.tasks[0];
    let card = match s.tasks_view {
        TasksView::Board => board_card(s, task, &theme, cx.env().scale, 0.0),
        TasksView::List => task_card(s, task, &theme, cx.env().scale, 0.0),
    };
    col().padding(40.0).child(card.w(188.0))
}

fn pixels<S: 'static>(rt: &Runtime<S>) -> Vec<u8> {
    let size = (
        (rt.viewport.0 * rt.env.scale) as u32,
        (rt.viewport.1 * rt.env.scale) as u32,
    );
    let mut pixels = vec![0; (size.0 * size.1 * 4) as usize];
    let scene = Scene::new(&rt.instances, &rt.text.atlas, &rt.images, size, [0.0; 4]);
    cpu_boot::paint(&scene, &mut Target::new(&mut pixels, size.0, size.1), 1).unwrap();
    pixels
}

#[test]
fn task_card_paints_zero_pixels_outside_its_rect() {
    let viewport = (640.0, 480.0);
    let scale = 2.0;
    for dark in [false, true] {
        let mut s = Ui::new(Arc::new(NoApi), String::new());
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/panorama.png");
        let tasks = serde_json::from_value(serde_json::json!([{
            "id": "ink", "status": "in_review", "title": "Review",
            "summary": "crossing_text_reaches_the_last_point_above_the_pill_and_never_paints_below",
            "artifacts": [{ "path": path, "label": "Panorama" }]
        }]))
        .unwrap();
        s.apply(crate::protocol::ServerEvent::Tasks { tasks });
        s.images.wait();
        s.unfolded.insert("expand:ink".into());
        let mut rt = Runtime::new(s, isolated_card, viewport, Env::new(dark, scale));
        for preset in [ThemePreset::Monochrome, ThemePreset::WarmPaper] {
            for view in [TasksView::List, TasksView::Board] {
                rt.update(|s, _| {
                    s.theme = preset;
                    s.tasks_view = view;
                });
                for _ in 0..60 {
                    rt.frame(1.0 / 60.0);
                }
                let [x, y, w, h] = rt.presented("task:ink").unwrap().0;
                assert!(x > 0.0 && y > 0.0 && x + w < viewport.0 && y + h < viewport.1);

                // Preserve the antialiased border, including its fractional edge pixels.
                let mut blank = Runtime::new(
                    (preset, w, h),
                    |&(preset, w, h), cx| {
                        let t = Theme::for_preset(cx.system_dark(), preset);
                        col()
                            .padding(40.0)
                            .child(design::surface_card(&t).clip_rounded(t.kit.radius.lg).size(w, h))
                    },
                    viewport,
                    Env::new(dark, scale),
                );
                blank.frame(0.0);
                let (actual, reference) = (pixels(&rt), pixels(&blank));
                let token = rt.state.model.tasks[0].summary.as_deref().unwrap();
                let summary = rt
                    .elements()
                    .into_iter()
                    .find(|e| e.text.as_deref() == Some(token))
                    .unwrap();
                let [_, sy, _, sh] = summary.rect;
                let line_height = Theme::for_preset(dark, preset).kit.ty.small.line_height;
                let lines = (sh / line_height).round() as usize;
                let mut line_bounds = vec![(f32::INFINITY, f32::NEG_INFINITY); lines];
                let pad = if view == TasksView::Board { space::MD } else { space::LG };
                let mut inside = 0;
                let mut outside = 0;
                let stride = (viewport.0 * scale) as usize;
                for (i, (a, b)) in actual.as_chunks::<4>().0.iter().zip(reference.as_chunks::<4>().0).enumerate() {
                    if a == b {
                        continue;
                    }
                    let px = (i % stride) as f32 + 0.5;
                    let py = (i / stride) as f32 + 0.5;
                    if py >= sy * scale && py < (sy + sh) * scale {
                        let (first, last) = &mut line_bounds[((py / scale - sy) / line_height) as usize];
                        *first = first.min(px);
                        *last = last.max(px);
                    }
                    if px >= x * scale && px < (x + w) * scale && py >= y * scale && py < (y + h) * scale {
                        inside += 1;
                    } else {
                        outside += 1;
                    }
                }
                assert!(inside > 0, "the card content must be visible");
                assert_eq!(outside, 0, "{preset:?}, dark={dark}, {view:?}");
                assert!(lines > 1, "long token should span multiple lines: {sh}");
                for (first, last) in line_bounds {
                    assert!(
                        first <= last && last - first + 1.0 <= (w - 2.0 * pad) * scale,
                        "wrapped line ink {first}..{last}, content width {}",
                        (w - 2.0 * pad) * scale
                    );
                }
            }
        }
    }
}
