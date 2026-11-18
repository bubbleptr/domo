//! Files on their way into the next message: pasted or dropped, uploaded to domod (`POST /uploads`) at once, sent by
//! id with the text. The view shows each one as a chip; Send waits until every upload is in.

use crate::protocol::Attachment;

/// A file the composer holds, by a local id the view keys its chip with.
#[derive(Clone, Debug, PartialEq)]
pub struct Staged {
    pub local: u64,
    pub name: String,
    /// `None` while it uploads.
    pub uploaded: Option<Attachment>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Staging {
    next: u64,
    pub files: Vec<Staged>,
}

impl Staging {
    /// A file starts uploading; its chip shows at once.
    pub fn start(&mut self, name: &str) -> u64 {
        self.next += 1;
        self.files.push(Staged { local: self.next, name: name.to_owned(), uploaded: None });
        self.next
    }

    /// domod's answer to an upload. A failure takes the chip away and comes back as the line to show; an answer for a
    /// chip removed meanwhile changes nothing.
    pub fn finish(&mut self, local: u64, result: Result<Attachment, String>) -> Option<String> {
        let i = self.files.iter().position(|f| f.local == local)?;
        match result {
            Ok(a) => {
                self.files[i].uploaded = Some(a);
                None
            }
            Err(e) => Some(format!("Couldn't attach {}: {e}", self.files.remove(i).name)),
        }
    }

    pub fn remove(&mut self, local: u64) {
        self.files.retain(|f| f.local != local);
    }

    /// The ids to send with the message, or `None` while an upload is still on its way.
    pub fn ready(&self) -> Option<Vec<String>> {
        self.files.iter().map(|f| f.uploaded.as_ref().map(|a| a.id.clone())).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachment(id: &str, name: &str) -> Attachment {
        Attachment { id: id.into(), name: name.into(), mime: "image/png".into(), size: 3, path: format!("/u/{id}/{name}") }
    }

    #[test]
    fn a_message_goes_with_every_file_once_each_upload_is_in() {
        let mut s = Staging::default();
        assert_eq!(s.ready(), Some(vec![]), "nothing staged, nothing to wait for");
        let shot = s.start("shot.png");
        let log = s.start("build.log");
        assert_ne!(shot, log);
        assert_eq!(s.files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["shot.png", "build.log"]);
        assert_eq!(s.finish(log, Ok(attachment("b", "build.log"))), None);
        assert_eq!(s.ready(), None, "the screenshot is still uploading");
        s.finish(shot, Ok(attachment("a", "shot.png")));
        assert_eq!(s.ready(), Some(vec!["a".to_owned(), "b".to_owned()]), "in the order they were added");
    }

    #[test]
    fn a_failed_upload_leaves_with_its_reason_and_a_removed_chip_stays_gone() {
        let mut s = Staging::default();
        let big = s.start("huge.mov");
        let shot = s.start("shot.png");
        assert_eq!(s.finish(big, Err("files are limited to 20 MB".into())).as_deref(), Some("Couldn't attach huge.mov: files are limited to 20 MB"));
        s.remove(shot);
        assert_eq!(s.finish(shot, Ok(attachment("a", "shot.png"))), None);
        assert!(s.files.is_empty());
        assert_eq!(s.ready(), Some(vec![]));
    }
}
