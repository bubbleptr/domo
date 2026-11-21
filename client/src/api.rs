//! The window's writes to domod. Behind a trait so the headless test records them instead of opening a socket.

use std::path::PathBuf;
use std::sync::Arc;

use rune::Tx;
use serde_json::Value;

use crate::http;
use crate::protocol::Request;
use crate::ui::Ui;

/// What a request that wants its answer gets back: the status and the JSON body, or why there was none.
pub type Answer = Result<(u16, Value), String>;

/// Runs on the UI thread with the answer.
pub type Reply = Box<dyn FnOnce(&mut Ui, Answer, &mut Tx) + Send>;

/// Runs on the UI thread with the bytes of a download, or why there are none.
pub type Fetched = Box<dyn FnOnce(&mut Ui, Result<Vec<u8>, String>, &mut Tx) + Send>;

/// Hands a change to the UI thread (`AppHandle::update` in the window).
pub type Update = Arc<dyn Fn(Box<dyn FnOnce(&mut Ui, &mut Tx) + Send>) + Send + Sync>;

/// The largest file domod takes (`POST /uploads`); a bigger one isn't sent.
pub const MAX_UPLOAD_BYTES: u64 = 20 * 1024 * 1024;

/// A file to attach: pasted bytes, or a file dropped from Finder (read off the UI thread).
pub enum Upload {
    Bytes { name: String, bytes: Vec<u8> },
    File(PathBuf),
}

impl Upload {
    pub fn name(&self) -> String {
        match self {
            Upload::Bytes { name, .. } => name.clone(),
            Upload::File(path) => path.file_name().map_or_else(|| "file".into(), |n| n.to_string_lossy().into_owned()),
        }
    }

    /// The bytes to send, refused here when domod would refuse them; a dropped file is measured before it is read.
    fn bytes(self) -> Result<Vec<u8>, String> {
        let too_big = || format!("files are limited to {} MB", MAX_UPLOAD_BYTES / 1024 / 1024);
        match self {
            Upload::Bytes { bytes, .. } if bytes.len() as u64 > MAX_UPLOAD_BYTES => Err(too_big()),
            Upload::Bytes { bytes, .. } => Ok(bytes),
            Upload::File(path) => {
                if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > MAX_UPLOAD_BYTES {
                    return Err(too_big());
                }
                std::fs::read(&path).map_err(|e| e.to_string())
            }
        }
    }
}

pub trait Api: Send + Sync {
    /// Fire and forget: a failure comes back through whatever the implementation reports errors to.
    fn post(&self, req: Request);

    /// Posts a request and delivers domod's answer (status + JSON body, or transport error) on the UI thread.
    fn post_with(&self, req: Request, reply: Reply);

    /// Opens a local file (an artifact) in its default app.
    fn open_path(&self, path: &str);

    /// Shows a local file in Finder without opening it (a link in a message).
    fn reveal_path(&self, path: &str);

    /// The bytes at a path of domod's (an attachment's `GET /uploads/:id`); `reply` runs on the UI thread with them.
    fn download(&self, path: &str, reply: Fetched);

    /// Opens an image the user attached in the default viewer: fetched from domod into a temporary file named by its
    /// id and the image type's extension, so nothing but an image viewer can take it.
    fn open_upload(&self, id: &str, extension: &'static str);

    /// Sends a file to `POST /uploads`; `reply` runs on the UI thread with domod's answer.
    fn upload(&self, file: Upload, reply: Reply);

    /// A request whose answer matters (the settings endpoints): `reply` runs on the UI thread with it.
    fn call(&self, method: &'static str, path: &str, body: Option<Value>, reply: Reply);
}

/// Posts nowhere: scenes and headless snapshots, which have no daemon.
pub struct NoApi;

impl Api for NoApi {
    fn post(&self, _: Request) {}
    fn post_with(&self, _: Request, _: Reply) {}
    fn open_path(&self, _: &str) {}
    fn reveal_path(&self, _: &str) {}
    fn upload(&self, _: Upload, _: Reply) {}
    fn download(&self, _: &str, _: Fetched) {}
    fn open_upload(&self, _: &str, _: &'static str) {}
    fn call(&self, _: &'static str, _: &str, _: Option<Value>, _: Reply) {}
}

type OnError = Arc<dyn Fn(String) + Send + Sync>;

/// Posts each request on its own short-lived connection, off the UI thread.
pub struct SocketApi {
    sock: PathBuf,
    on_error: OnError,
    update: Update,
}

impl SocketApi {
    pub fn new(sock: PathBuf, on_error: impl Fn(String) + Send + Sync + 'static, update: Update) -> Self {
        SocketApi { sock, on_error: Arc::new(on_error), update }
    }
}

impl Api for SocketApi {
    fn post(&self, req: Request) {
        let (sock, on_error) = (self.sock.clone(), self.on_error.clone());
        std::thread::spawn(move || {
            let path = req.path();
            let body = req.body().to_string();
            match http::request(&sock, "POST", &path, Some(body.as_bytes())) {
                Ok((status, _)) if status < 300 => {}
                Ok((status, body)) => {
                    let reason = serde_json::from_slice::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|v| v["error"].as_str().map(str::to_owned))
                        .unwrap_or_else(|| format!("HTTP {status}"));
                    on_error(format!("{path}: {reason}"));
                }
                Err(e) => on_error(format!("{path}: {e}")),
            }
        });
    }

    fn post_with(&self, req: Request, reply: Reply) {
        let (sock, update) = (self.sock.clone(), self.update.clone());
        std::thread::spawn(move || {
            let path = req.path();
            let body = req.body().to_string();
            let answer = match http::request(&sock, "POST", &path, Some(body.as_bytes())) {
                Ok((status, body)) => Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null))),
                Err(e) => Err(format!("{path}: {e}")),
            };
            update(Box::new(move |ui, tx| reply(ui, answer, tx)));
        });
    }

    fn open_path(&self, path: &str) {
        let (path, on_error) = (path.to_owned(), self.on_error.clone());
        std::thread::spawn(move || match std::process::Command::new("/usr/bin/open").arg(&path).status() {
            Ok(status) if status.success() => {}
            Ok(_) => on_error(format!("couldn't open {path}")),
            Err(e) => on_error(format!("open {path}: {e}")),
        });
    }

    fn reveal_path(&self, path: &str) {
        let (path, on_error) = (path.to_owned(), self.on_error.clone());
        std::thread::spawn(move || {
            if !std::path::Path::new(&path).exists() {
                return on_error(format!("{path} doesn't exist"));
            }
            match std::process::Command::new("/usr/bin/open").arg("-R").arg(&path).status() {
                Ok(status) if status.success() => {}
                Ok(_) => on_error(format!("couldn't reveal {path}")),
                Err(e) => on_error(format!("open -R {path}: {e}")),
            }
        });
    }

    fn download(&self, path: &str, reply: Fetched) {
        let (sock, path, update) = (self.sock.clone(), path.to_owned(), self.update.clone());
        std::thread::spawn(move || {
            let bytes = fetch(&sock, &path);
            update(Box::new(move |ui, tx| reply(ui, bytes, tx)));
        });
    }

    fn open_upload(&self, id: &str, extension: &'static str) {
        let (sock, id, on_error) = (self.sock.clone(), id.to_owned(), self.on_error.clone());
        std::thread::spawn(move || {
            let opened = fetch(&sock, &format!("/uploads/{id}")).and_then(|bytes| {
                let dir = std::env::temp_dir().join("domo-attachments");
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let file = dir.join(format!("{id}.{extension}"));
                std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
                match std::process::Command::new("/usr/bin/open").arg(&file).status() {
                    Ok(status) if status.success() => Ok(()),
                    Ok(_) => Err("open failed".to_owned()),
                    Err(e) => Err(e.to_string()),
                }
            });
            if let Err(e) = opened {
                on_error(format!("couldn't open the attachment: {e}"));
            }
        });
    }

    fn upload(&self, file: Upload, reply: Reply) {
        let (sock, update) = (self.sock.clone(), self.update.clone());
        std::thread::spawn(move || {
            let path = format!("/uploads?name={}", http::query_escape(&file.name()));
            let answer = file.bytes().and_then(|bytes| {
                let (status, body) = http::request_bytes(&sock, "POST", &path, "application/octet-stream", &bytes).map_err(|e| e.to_string())?;
                Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
            });
            update(Box::new(move |ui, tx| reply(ui, answer, tx)));
        });
    }

    fn call(&self, method: &'static str, path: &str, body: Option<Value>, reply: Reply) {
        let (sock, path, update) = (self.sock.clone(), path.to_owned(), self.update.clone());
        std::thread::spawn(move || {
            // The body may hold a key's value: it goes on the wire and nowhere else, errors included.
            let answer = http::json(&sock, method, &path, body.as_ref()).map_err(|e| format!("{method} {path}: {e}"));
            update(Box::new(move |ui, tx| reply(ui, answer, tx)));
        });
    }
}

/// `GET path`'s body when domod answers 200.
fn fetch(sock: &std::path::Path, path: &str) -> Result<Vec<u8>, String> {
    match http::request(sock, "GET", path, None) {
        Ok((200, bytes)) => Ok(bytes),
        Ok((status, _)) => Err(format!("GET {path}: HTTP {status}")),
        Err(e) => Err(format!("GET {path}: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_over_domod_s_cap_is_refused_here_whether_pasted_or_dropped() {
        let too_big = (MAX_UPLOAD_BYTES + 1) as usize;
        let pasted = Upload::Bytes { name: "Pasted image.png".into(), bytes: vec![0; too_big] };
        assert!(pasted.bytes().unwrap_err().contains("20 MB"));
        let path = std::env::temp_dir().join(format!("domo-upload-cap-{}.bin", std::process::id()));
        std::fs::File::create(&path).unwrap().set_len(MAX_UPLOAD_BYTES + 1).unwrap();
        let dropped = Upload::File(path.clone());
        assert!(dropped.bytes().unwrap_err().contains("20 MB"));
        std::fs::remove_file(path).unwrap();
        assert_eq!(Upload::Bytes { name: "a".into(), bytes: vec![1, 2] }.bytes(), Ok(vec![1, 2]));
    }
}
