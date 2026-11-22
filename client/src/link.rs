//! The background thread that keeps the window in step with domod: `GET /events`, then `GET /state`, then every
//! event through `AppHandle::update`. On any failure it marks the daemon unreachable and retries with backoff; a
//! focus change shuts the stream down so it reconnects with the new `focused` flag.

use std::io::Read;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rune::AppHandle;
use rune_mac::notify::{self, Notification};

use crate::http::{self, SseSplitter};
use crate::protocol::{ServerEvent, StateSnapshot};
use crate::ui::{Conn, Ui};

pub struct Link {
    focused: AtomicBool,
    /// Set when a focus change shut the stream on purpose: the read error that follows isn't an outage.
    reconnect: AtomicBool,
    stream: Mutex<Option<UnixStream>>,
}

impl Link {
    pub fn spawn(sock: PathBuf, handle: AppHandle<Ui>) -> Arc<Link> {
        let link = Arc::new(Link { focused: AtomicBool::new(true), reconnect: AtomicBool::new(false), stream: Mutex::new(None) });
        let worker = link.clone();
        std::thread::Builder::new().name("domod-events".into()).spawn(move || worker.run(&sock, &handle)).expect("spawn events thread");
        link
    }

    /// Reconnects with `?focused=1` dropped or added, so domod knows whether to raise system notifications.
    pub fn set_focused(&self, focused: bool) {
        if self.focused.swap(focused, Ordering::SeqCst) != focused {
            self.reconnect.store(true, Ordering::SeqCst);
            if let Some(stream) = self.stream.lock().unwrap().as_ref() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }

    fn run(&self, sock: &Path, handle: &AppHandle<Ui>) {
        const FIRST: Duration = Duration::from_millis(500);
        let mut delay = FIRST;
        loop {
            let mut up = false;
            let result = self.session(sock, handle, &mut up);
            if up {
                delay = FIRST;
            }
            if self.reconnect.swap(false, Ordering::SeqCst) {
                continue;
            }
            match result {
                // domod ended the stream cleanly; reconnect at once (a daemon going away fails the next attempt).
                Ok(()) => {}
                Err(e) => {
                    eprintln!("domo: {}: {e}", sock.display());
                    handle.update(|s, _| s.conn = Conn::Down);
                    std::thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(5));
                }
            }
        }
    }

    fn session(&self, sock: &Path, handle: &AppHandle<Ui>, up: &mut bool) -> std::io::Result<()> {
        let focused = self.focused.load(Ordering::SeqCst);
        // Subscribe first, then fetch the snapshot: events in between wait in the socket and merge by seq.
        let (stream, mut body) = http::open_events(sock, focused)?;
        *self.stream.lock().unwrap() = Some(stream);
        let (status, bytes) = http::request(sock, "GET", "/state", None)?;
        if status != 200 {
            return Err(std::io::Error::other(format!("GET /state: {status}")));
        }
        let snapshot: StateSnapshot = serde_json::from_slice(&bytes).map_err(std::io::Error::other)?;
        handle.update(move |s, _| {
            s.load(snapshot);
            s.conn = Conn::Up;
        });
        *up = true;
        let mut sse = SseSplitter::default();
        let mut buf = [0u8; 8192];
        loop {
            let n = body.read(&mut buf)?;
            if n == 0 {
                return Ok(());
            }
            for data in sse.push(&buf[..n]) {
                match serde_json::from_str::<ServerEvent>(&data) {
                    // AppKit says whether the app is in front only on the main thread.
                    Ok(ServerEvent::Notify { id, title, body }) => handle.update(move |_, _| post(id, &title, &body)),
                    // Server commits land at once; `receive` asks for motion for the few that move the chat.
                    Ok(ev) => handle.update(move |s, tx| s.receive(ev, tx)),
                    Err(e) => eprintln!("domo: skipped an event that didn't decode ({e}): {data}"),
                }
            }
        }
    }
}

/// Posts a system notification as Domo.app (Notification Center shows its name and icon); the first one asks for
/// permission. A window that came forward since domod sent it skips it, and a build run outside the bundle can't post.
/// Posted under domod's id, a second window of the app replaces the first one's banner instead of adding its own.
fn post(id: Option<String>, title: &str, body: &str) {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    if notify::app_focused() {
        return;
    }
    let id = id.unwrap_or_else(|| format!("domo-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    notify::post(&Notification::new(id, title).body(body));
}
