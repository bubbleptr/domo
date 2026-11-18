//! The client's socket code against a real domod (scripted models), run by scripts/client-live-test.sh.
//! Skipped unless DOMO_LIVE_SOCK names the socket.

use std::io::Read;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use domo::http::{SseSplitter, open_events, request};
use domo::protocol::{FeedKind, ServerEvent, StateSnapshot};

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
            if let ServerEvent::Feed { item } = &e {
                if item.kind == FeedKind::Approval && !answered {
                    let call_id = item.data["callId"].as_str().unwrap().to_string();
                    let answer = format!(r#"{{"callId":"{call_id}","verdict":"deny","text":"not now"}}"#);
                    let (status, _) = request(&sock, "POST", "/answer", Some(answer.as_bytes())).unwrap();
                    assert_eq!(status, 200);
                    answered = true;
                }
            }
            seen.push(e);
        }
        let kinds = |k: FeedKind| seen.iter().any(|e| matches!(e, ServerEvent::Feed { item } if item.kind == k));
        let has = |f: fn(&ServerEvent) -> bool| seen.iter().any(f);
        if kinds(FeedKind::User)
            && kinds(FeedKind::Domo)
            && kinds(FeedKind::Approval)
            && has(|e| matches!(e, ServerEvent::Typing { .. }))
            && has(|e| matches!(e, ServerEvent::Tasks { tasks } if !tasks.is_empty()))
            && has(|e| matches!(e, ServerEvent::Resolved { .. }))
        {
            return;
        }
    }
    panic!("not every event kind arrived: {seen:#?}");
}
