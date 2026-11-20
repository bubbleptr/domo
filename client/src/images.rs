//! The images in the chat and tasks: artifact screenshots read from their local files, and the user's
//! attachments fetched from domod by id (`GET /uploads/:id`). They decode on Rune's image worker as they arrive,
//! so the view only reads what is ready.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rune::image::Image;
use rune::{ImageCache, Waker};

use crate::model::Model;
use crate::protocol::{Attachment, DecisionEvidence};

const EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// Whether an artifact's path names an image the card shows inline.
pub fn is_image(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

/// The extension of an image type the chat shows as a thumbnail; none for any other type.
pub fn image_extension(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

#[derive(Default)]
pub struct Images {
    waker: Option<Waker>,
    cache: Option<ImageCache>,
    by_path: HashMap<String, Image>,
    /// Attachments' images by upload id, and the ids asked of domod that haven't arrived (or never will).
    uploads: HashMap<String, Image>,
    asked: HashSet<String>,
}

impl Images {
    /// The window's waker, so a decode that finishes redraws it. Images asked for before it arrives (a scene)
    /// keep the cache they started in.
    pub fn set_waker(&mut self, waker: Waker) {
        self.waker = Some(waker);
    }

    pub fn get(&self, path: &str) -> Option<&Image> {
        self.by_path.get(path)
    }

    /// Starts decoding every image artifact from feed items, tasks, and open decision cards not decoding yet.
    pub fn sync(&mut self, model: &Model) {
        let decision_artifacts = model
            .open_decisions()
            .into_iter()
            .chain(model.feed.iter().filter(|item| !item.resolved))
            .filter_map(|item| item.decision())
            .flat_map(|card| match card.evidence {
                DecisionEvidence::Generic { artifacts, .. } => artifacts,
                DecisionEvidence::Call { .. } | DecisionEvidence::Other => Vec::new(),
            });
        let feed_artifacts = model.feed.iter().flat_map(|item| item.artifacts.iter().cloned());
        let task_artifacts = model.tasks.iter().flat_map(|tv| tv.artifacts.iter().cloned());

        let paths: Vec<String> = decision_artifacts
            .chain(feed_artifacts)
            .chain(task_artifacts)
            .map(|a| a.path)
            .filter(|p| is_image(p) && !self.by_path.contains_key(p))
            .collect();
        for path in paths {
            if self.by_path.contains_key(&path) {
                continue;
            }
            // The size only applies to SVG, which isn't an artifact type; raster files decode at their own size.
            let image = self.cache().file(&path, 220.0, 2.0);
            self.by_path.insert(path, image);
        }
    }

    pub fn upload(&self, id: &str) -> Option<&Image> {
        self.uploads.get(id)
    }

    /// The image attachments not asked of domod yet, now counted as asked: the caller fetches them.
    pub fn to_fetch<'a>(&mut self, attachments: impl IntoIterator<Item = &'a Attachment>) -> Vec<String> {
        attachments
            .into_iter()
            .filter(|a| image_extension(&a.mime).is_some())
            .filter(|a| self.asked.insert(a.id.clone()))
            .map(|a| a.id.clone())
            .collect()
    }

    /// An attachment's bytes, from domod; they start decoding.
    pub fn fetched(&mut self, id: &str, bytes: Vec<u8>) {
        self.asked.insert(id.to_owned());
        let image = self.cache().load(bytes);
        self.uploads.insert(id.to_owned(), image);
    }

    /// A fetch that didn't get the bytes: the next `to_fetch` asks again.
    pub fn failed(&mut self, id: &str) {
        self.asked.remove(id);
    }

    fn cache(&mut self) -> &ImageCache {
        let waker = self.waker.clone();
        self.cache.get_or_insert_with(|| ImageCache::new(waker.unwrap_or_else(|| Arc::new(|| {}))))
    }

    /// Blocks until every tracked image has decoded or failed: for headless scenes and tests.
    pub fn wait(&self) {
        for image in self.by_path.values().chain(self.uploads.values()) {
            let _ = image.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::StateSnapshot;

    #[test]
    fn image_artifacts_are_known_by_extension_in_any_case() {
        for path in ["/a/shot.png", "/a/SHOT.PNG", "/a/b.jpg", "/a/b.JPEG", "/a/c.gif", "/a/d.webp"] {
            assert!(is_image(path), "{path}");
        }
        for path in ["/a/checks.log", "/a/report.html", "/a/png", "/a/shot.png.txt", ""] {
            assert!(!is_image(path), "{path}");
        }
    }

    #[test]
    fn sync_tracks_images_from_feed_tasks_and_open_decisions() {
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
        let shot = fixtures.join("shot.png").display().to_string();
        let snap: StateSnapshot = serde_json::from_value(serde_json::json!({
            "feed": [
                {
                    "seq": 1, "at": 0, "kind": "domo", "body": "Done", "data": null, "origin": null, "resolved": false,
                    "artifacts": [
                        { "label": "shot.png", "path": shot },
                        { "label": "checks.log", "path": "/tmp/checks.log" }
                    ]
                },
                {
                    "seq": 2, "at": 0, "kind": "decision", "body": "Check?", "resolved": false,
                    "data": {
                        "id": "custom:1", "kind": "custom", "tag": "Question", "tone": "active",
                        "subject": "Check", "agent": "coder-1", "offers": {}, "chatSettles": true,
                        "evidence": {
                            "kind": "generic",
                            "artifacts": [{ "label": "dec.webp", "path": "/tmp/dec.webp" }]
                        }
                    }
                }
            ],
            "tasks": [
                {
                    "id": "task:1", "title": "T", "status": "completed",
                    "artifacts": [{ "label": "task.jpg", "path": "/tmp/task.jpg" }]
                }
            ],
            "typing": ""
        }))
        .unwrap();
        let model = Model::from_snapshot(snap);
        let mut images = Images::default();
        images.sync(&model);
        images.wait();
        assert!(images.get(&shot).and_then(|i| i.size()).is_some());
        assert!(images.get("/tmp/dec.webp").is_some());
        assert!(images.get("/tmp/task.jpg").is_some());
        assert!(images.get("/tmp/checks.log").is_none());
    }
}
