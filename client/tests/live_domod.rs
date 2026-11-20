//! The client's socket code against a real domod (scripted models), run by scripts/client-live-test.sh.
//! Skipped unless DOMO_LIVE_SOCK names the socket.

use std::io::Read;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use domo::http::{SseSplitter, open_events, request};
use domo::protocol::{Attachment, FeedKind, FeedPage, Request, ServerEvent, StateSnapshot};

#[test]
fn every_server_event_from_a_real_domod_decodes_and_requests_round_trip() {
    let Ok(sock) = std::env::var("DOMO_LIVE_SOCK") else {
        eprintln!("DOMO_LIVE_SOCK not set; skipped");
        return;
    };
    let sock = PathBuf::from(sock);
    let (status, body) = request(&sock, "GET", "/state", None).unwrap();
    assert_eq!(status, 200);
    let _: StateSnapshot = serde_json::from_slice(&body).unwrap();

    let (_stream, mut events) = open_events(&sock, true).unwrap();
    let (status, _) = request(&sock, "POST", "/send", Some(br#"{"text":"clean the build"}"#)).unwrap();
    assert_eq!(status, 202);

    let mut split = SseSplitter::default();
    let mut seen: Vec<ServerEvent> = Vec::new();
    let mut answered = false;
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline {
        let n = events.read(&mut buf).unwrap();
        assert!(n > 0, "the event stream closed");
        for data in split.push(&buf[..n]) {
            let e: ServerEvent = serde_json::from_str(&data).unwrap_or_else(|err| panic!("{err}: {data}"));
            if let ServerEvent::Feed { item } = &e
                && item.kind == FeedKind::Decision && !answered {
                    let decision_id = item.data["id"].as_str().unwrap().to_string();
                    let answer = r#"{"outcome":"deny","text":"not now"}"#;
                    let (status, _) = request(&sock, "POST", &format!("/decisions/{decision_id}"), Some(answer.as_bytes())).unwrap();
                    assert_eq!(status, 200);
                    answered = true;
                }
            seen.push(e);
        }
        let kinds = |k: FeedKind| seen.iter().any(|e| matches!(e, ServerEvent::Feed { item } if item.kind == k));
        let has = |f: fn(&ServerEvent) -> bool| seen.iter().any(f);
        if kinds(FeedKind::User)
            && kinds(FeedKind::Domo)
            && kinds(FeedKind::Decision)
            && has(|e| matches!(e, ServerEvent::Typing { .. }))
            && has(|e| matches!(e, ServerEvent::Tasks { tasks } if tasks.iter().any(|t| t.pulse.is_some())))
            && has(|e| matches!(e, ServerEvent::Activity { label: Some(_) }))
            && has(|e| matches!(e, ServerEvent::Resolved { .. }))
        {
            // History pages decode too, and end where the feed began.
            let newest: FeedPage = serde_json::from_slice(&request(&sock, "GET", "/feed?limit=2", None).unwrap().1).unwrap();
            let before = newest.feed[0].seq;
            let (status, body) = request(&sock, "GET", &format!("/feed?before={before}&limit=200"), None).unwrap();
            assert_eq!(status, 200);
            let older: FeedPage = serde_json::from_slice(&body).unwrap();
            assert!(!older.more && older.feed.iter().all(|i| i.seq < before));

            // A file goes up on its own, then with a message by id, and comes back on that message.
            let (status, body) = domo::http::request_bytes(&sock, "POST", "/uploads?name=shot%201.png", "application/octet-stream", b"\x89PNG").unwrap();
            assert_eq!(status, 201);
            let shot: Attachment = serde_json::from_slice(&body).unwrap();
            assert_eq!((shot.name.as_str(), shot.size), ("shot 1.png", 4));
            let send = Request::Send { text: String::new(), attachments: vec![shot.id.clone()] };
            let (status, _) = request(&sock, "POST", &send.path(), Some(send.body().to_string().as_bytes())).unwrap();
            assert_eq!(status, 202);
            let state: StateSnapshot = serde_json::from_slice(&request(&sock, "GET", "/state", None).unwrap().1).unwrap();
            assert!(state.feed.iter().any(|i| i.attachments == [shot.clone()]));
            let (status, bytes) = request(&sock, "GET", &format!("/uploads/{}", shot.id), None).unwrap();
            assert_eq!((status, bytes.as_slice()), (200, &b"\x89PNG"[..]));
            return;
        }
    }
    panic!("not every event kind arrived: {seen:#?}");
}

mod common;

/// The Settings dialog against a real domod (scripted models, temp home): what it loads decodes, Save writes
/// config.json and keeps what the page doesn't edit, a refusal lands under its field, and a key goes to the env
/// file (0600) and never onto the screen.
#[test]
fn settings_round_trip_through_a_real_domod() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, mpsc};

    use domo::api::SocketApi;
    use domo::settings::{FieldRef, Load};
    use domo::ui::Ui;
    use rune::{Env, Key, Runtime};

    let (Ok(sock), Ok(home)) = (std::env::var("DOMO_LIVE_SOCK"), std::env::var("DOMO_LIVE_HOME")) else {
        eprintln!("DOMO_LIVE_SOCK / DOMO_LIVE_HOME not set; skipped");
        return;
    };
    let home = PathBuf::from(home);
    type Job = Box<dyn FnOnce(&mut Ui, &mut rune::Tx) + Send>;
    let (tx, rx) = mpsc::channel::<Job>();
    let tx = std::sync::Mutex::new(tx);
    let api = SocketApi::new(PathBuf::from(&sock), |e| panic!("{e}"), Arc::new(move |job| tx.lock().unwrap().send(job).unwrap()));
    let mut rt = Runtime::new(Ui::new(Arc::new(api), sock.clone()), domo::shell::view, domo::SIZE, Env::new(false, common::SCALE));
    let pump = |rt: &mut Runtime<Ui>, done: &dyn Fn(&Ui) -> bool, what: &str| {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done(&rt.state) {
            assert!(Instant::now() < deadline, "timed out waiting for {what}: banner {:?} errors {:?} saving {}", rt.state.settings.banner, rt.state.settings.errors, rt.state.settings.saving);
            if let Ok(job) = rx.recv_timeout(Duration::from_millis(50)) {
                rt.update(move |s, tx| job(s, tx));
            }
            common::settle(rt);
        }
    };
    let config = || serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(home.join("config.json")).unwrap()).unwrap();

    let (sans, mono) = domo::spec().families;
    rt.text.set_families(sans, mono);
    common::settle(&mut rt);
    common::click(&mut rt, "page-settings");
    pump(&mut rt, &|s| s.settings.load == Load::Ready, "settings to load");
    common::click(&mut rt, "settings-cat:repositories");
    let app = rt.state.settings.draft.as_ref().unwrap().repos.iter().find(|r| r.name.text == "app").expect("the app repo").id;

    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    common::click(&mut rt, "settings-save");
    pump(&mut rt, &|s| s.settings.notice.is_some(), "the save");
    assert_eq!(config()["coders"], 3);
    assert_eq!(config()["teammates"].as_array().unwrap().len(), 3);
    assert_eq!(config()["rollover"]["maxMessages"], 50, "fields the page doesn't edit stay");
    assert!(!rt.state.settings.dirty());

    rt.update(move |s, _| s.settings.field(FieldRef::RepoBase(app)).replace_text("no-such-branch"));
    common::settle(&mut rt);
    common::click(&mut rt, "settings-save");
    pump(&mut rt, &|s| !s.settings.saving, "the refusal");
    assert!(rt.find(&format!("error:repo:{app}:base")).is_some(), "domod's refusal sits under the base field");
    assert_eq!(config()["repos"]["app"]["base"], "main", "a refused save writes nothing");

    // Back to what domod has, then a new workspaces folder, which domod refuses while its task is open.
    rt.update(move |s, _| s.settings.field(FieldRef::RepoBase(app)).replace_text("main"));
    let elsewhere = home.with_file_name("live-workspaces").display().to_string();
    let typed = elsewhere.clone();
    rt.update(move |s, _| s.settings.field(FieldRef::WorkspacesDir).replace_text(&typed));
    common::settle(&mut rt);
    common::click(&mut rt, "settings-cat:computer");
    common::click(&mut rt, "settings-save");
    pump(&mut rt, &|s| !s.settings.saving, "the workspaces refusal");
    assert!(rt.find("error:workspacesDir").is_some(), "under the field: {:?}", rt.state.settings.errors);
    assert_ne!(config()["workspacesDir"], elsewhere.as_str());

    let secret = "sk-live-test-0123456789";
    common::click(&mut rt, "settings-cat:vault");
    let field = rt.elements().into_iter().find(|e| e.path.contains("vault-value:DEEPSEEK_API_KEY") && e.role == "textbox").expect("the key field");
    common::click(&mut rt, &field.path);
    common::press(&mut rt, Key::Text(secret.into()));
    common::click(&mut rt, "vault-save:DEEPSEEK_API_KEY");
    pump(&mut rt, &|s| s.settings.keys.get("DEEPSEEK_API_KEY").is_some_and(|k| format!("{k:?}") == "Saved"), "the key to be saved");
    let env = home.join("env");
    assert_eq!(std::fs::read_to_string(&env).unwrap(), format!("DEEPSEEK_API_KEY={secret}\n"));
    assert_eq!(std::fs::metadata(&env).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(!common::texts(&rt).iter().any(|t| t.contains(secret)), "the value never shows");
}
