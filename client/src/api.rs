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

/// Hands a change to the UI thread (`AppHandle::update` in the window).
pub type Update = Arc<dyn Fn(Box<dyn FnOnce(&mut Ui, &mut Tx) + Send>) + Send + Sync>;

pub trait Api: Send + Sync {
    /// Fire and forget: a failure comes back through whatever the implementation reports errors to.
    fn post(&self, req: Request);

    /// Opens a local file (an artifact) in its default app.
    fn open_path(&self, path: &str);

    /// Shows a local file in Finder without opening it (a link in a message).
    fn reveal_path(&self, path: &str);

    /// A request whose answer matters (the settings endpoints): `reply` runs on the UI thread with it.
    fn call(&self, method: &'static str, path: &str, body: Option<Value>, reply: Reply);
}

/// Posts nowhere: scenes and headless snapshots, which have no daemon.
pub struct NoApi;

impl Api for NoApi {
    fn post(&self, _: Request) {}
    fn open_path(&self, _: &str) {}
    fn reveal_path(&self, _: &str) {}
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

    fn call(&self, method: &'static str, path: &str, body: Option<Value>, reply: Reply) {
        let (sock, path, update) = (self.sock.clone(), path.to_owned(), self.update.clone());
        std::thread::spawn(move || {
            // The body may hold a key's value: it goes on the wire and nowhere else, errors included.
            let answer = http::json(&sock, method, &path, body.as_ref()).map_err(|e| format!("{method} {path}: {e}"));
            update(Box::new(move |ui, tx| reply(ui, answer, tx)));
        });
    }
}
