//! The image artifacts of receipt cards: which artifacts are images, and their decoded pixels. Files decode on
//! Rune's image worker as receipts arrive, so the view only reads what is ready.

use std::collections::HashMap;
use std::sync::Arc;

use rune::image::Image;
use rune::{ImageCache, Waker};

use crate::model::Model;

const EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// Whether an artifact's path names an image the card shows inline.
pub fn is_image(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

#[derive(Default)]
pub struct Images {
    waker: Option<Waker>,
    cache: Option<ImageCache>,
    by_path: HashMap<String, Image>,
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

    /// Starts decoding every image of an open receipt card that isn't decoding yet.
    pub fn sync(&mut self, model: &Model) {
        let paths: Vec<String> = model
            .feed
            .iter()
            .filter(|item| !item.resolved)
            .filter_map(|item| item.receipt())
            .flat_map(|card| card.receipt.artifacts)
            .map(|a| a.path)
            .filter(|p| is_image(p) && !self.by_path.contains_key(p))
            .collect();
        for path in paths {
            let waker = self.waker.clone();
            let cache = self.cache.get_or_insert_with(|| ImageCache::new(waker.unwrap_or_else(|| Arc::new(|| {}))));
            // The size only applies to SVG, which isn't an artifact type; raster files decode at their own size.
            let image = cache.file(&path, 220.0, 2.0);
            self.by_path.insert(path, image);
        }
    }

    /// Blocks until every tracked image has decoded or failed: for headless scenes and tests.
    pub fn wait(&self) {
        for image in self.by_path.values() {
            let _ = image.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_artifacts_are_known_by_extension_in_any_case() {
        for path in ["/a/shot.png", "/a/SHOT.PNG", "/a/b.jpg", "/a/b.JPEG", "/a/c.gif", "/a/d.webp"] {
            assert!(is_image(path), "{path}");
        }
        for path in ["/a/checks.log", "/a/report.html", "/a/png", "/a/shot.png.txt", ""] {
            assert!(!is_image(path), "{path}");
        }
    }
}
