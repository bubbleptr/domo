//! The Agents page: who does the work. It edits the same draft as Settings, saves from its own header, and shows
//! which open task each coder of the pool is serving.

mod common;

use common::{click, press, runtime_themed, texts};
use domo::protocol::{ServerEvent, TaskView};
use domo::ui::{Page, Ui};
use rune::Key;
use serde_json::{Value, json};

fn settings_fixture() -> Value {
    serde_json::from_str(domo::SETTINGS_FIXTURE).unwrap()
}

/// Chat, then Agents in the sidebar, then domod's reply to the GET it makes.
fn opened() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    assert_eq!(rt.state.page, Page::Agents);
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.as_str(), c.1.as_str())), Some(("GET", "/settings")));
    api.answer(&mut rt, Ok((200, settings_fixture())));
    (rt, api)
}

/// The text shown inside the element keyed `key`.
fn texts_in(rt: &rune::Runtime<Ui>, key: &str) -> Vec<String> {
    let at = format!("{key}/");
    rt.elements().into_iter().filter(|e| e.path.contains(&at)).filter_map(|e| e.text).collect()
}

#[test]
fn agents_holds_each_role_s_model_but_no_key_fields_and_not_the_classifier() {
    let (rt, _) = opened();
    for role in ["role:domo", "role:coder", "role:verifier"] {
        assert!(rt.find(role).is_some(), "{role}");
    }
    assert!(rt.find("role:classifier").is_none());
    assert!(!rt.elements().iter().any(|e| e.path.contains("key-value") || e.path.contains("keyEnv")), "keys belong elsewhere");
}

#[test]
fn each_coder_slot_shows_the_open_tasks_assigned_to_it_or_idle() {
    let (mut rt, _) = opened();
    assert!(texts_in(&rt, "slot:coder-1").iter().any(|t| t == "Add feature file"), "{:?}", texts_in(&rt, "slot:coder-1"));
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t == "Clean build"));

    // The first merges and the second starts a run: coder-1 is free, coder-2 says what it is doing.
    let mut tasks: Vec<TaskView> = rt.state.model.tasks.clone();
    tasks[0].status = domo::protocol::TaskStatus::Merged;
    tasks[1].pulse.as_mut().unwrap().doing = Some("Editing src/build.rs".into());
    tasks[1].pulse.as_mut().unwrap().run_started_at = Some(0.0);
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks }));
    common::settle(&mut rt);
    assert!(texts_in(&rt, "slot:coder-1").iter().any(|t| t == "Idle"));
    assert!(!texts(&rt).iter().any(|t| t == "Add feature file"), "a merged task holds no slot");
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t.contains("Editing src/build.rs")));
}

#[test]
fn a_task_on_a_coder_past_the_pool_size_still_shows() {
    let (mut rt, _) = opened();
    let mut tasks: Vec<TaskView> = rt.state.model.tasks.clone();
    tasks[1].worker = Some("coder-4".into());
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks }));
    common::settle(&mut rt);
    assert!(texts_in(&rt, "slot:coder-4").iter().any(|t| t == "Clean build"), "domod still runs the pool it started with");
}

#[test]
fn a_hand_edited_pool_far_past_eight_lists_at_most_eight_idle_slots() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    let mut view = settings_fixture();
    view["config"]["coders"] = json!(1_000_000);
    api.answer(&mut rt, Ok((200, view)));
    let slots = rt.elements().into_iter().filter(|e| e.path.ends_with("slot:coder-9") || e.path.contains("slot:coder-9/")).count();
    assert_eq!(slots, 0);
    assert!(rt.find("slot:coder-8").is_some());
}

#[test]
fn the_agents_header_saves_the_shared_draft() {
    let (mut rt, api) = opened();
    click(&mut rt, "agents-save");
    assert_eq!(api.calls.lock().unwrap().len(), 1, "nothing changed, nothing to save");

    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let mut expected = settings_fixture()["config"].clone();
    expected["coders"] = json!(3);
    assert_eq!(body, Some(expected));

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "coders", "message": "between 1 and 8" }] }))));
    assert!(rt.find("error:coders").is_some(), "the refusal sits under the concurrency picker");
}

#[test]
fn slots_show_before_settings_load() {
    let (mut rt, _) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t == "Clean build"), "tasks come from /state, not /settings");
}

#[test]
fn picking_a_provider_through_its_select_moves_the_model_and_key_variable_with_it() {
    let (mut rt, _) = opened();
    click(&mut rt, "provider-0-trigger");
    let option = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("openai")).expect("the open list");
    click(&mut rt, &option.path);
    let r = &rt.state.settings.draft.as_ref().unwrap().roles[0];
    assert_eq!((r.provider.as_str(), r.model_id.as_str(), r.key_env.text.as_str()), ("openai", "gpt-5.2", "OPENAI_API_KEY"));
    assert_eq!(rt.state.open_select, None, "choosing closes the list");
    assert!(rt.state.settings.dirty());
}

#[test]
fn a_long_model_list_is_searched_and_the_full_id_is_chosen() {
    let (mut rt, _api) = opened();
    let long = "~anthropic/claude-sonnet-5-5:thinking-extended";
    rt.update(|s, _| {
        let p = s.settings.providers.iter_mut().find(|p| p.id == "anthropic").unwrap();
        p.models.extend((0..300).map(|n| format!("~anthropic/claude-filler-{n}")));
        p.models.push(long.into());
    });
    common::settle(&mut rt);
    click(&mut rt, "model-0-trigger");
    press(&mut rt, Key::Text("thinking-ext".into()));
    let shown = texts(&rt);
    assert!(shown.iter().any(|t| t == long), "the one match is listed under its whole id");
    assert!(!shown.iter().any(|t| t.starts_with("~anthropic/claude-filler")), "the rest are filtered out");
    press(&mut rt, Key::Enter);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().roles[0].model_id, long);
}

fn setup_snapshot(reason: Option<&str>) -> domo::protocol::StateSnapshot {
    let mut v = json!({ "feed": [], "tasks": [], "typing": "" });
    if let Some(r) = reason {
        v["setupRequired"] = json!(r);
    }
    serde_json::from_value(v).unwrap()
}

#[test]
fn a_domod_in_setup_mode_opens_agents_and_a_whole_one_returns_to_chat() {
    let (mut rt, api) = runtime_themed(|s| s.conn = domo::ui::Conn::Up, false);
    assert_eq!(rt.state.page, Page::Chat);

    rt.update(|s, _| s.load(setup_snapshot(Some("No config at /home/.domo/config.json"))));
    common::settle(&mut rt);
    assert_eq!(rt.state.page, Page::Agents, "straight to the page that can fix it");
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.clone(), c.1.clone())), Some(("GET".into(), "/settings".into())));
    api.answer(&mut rt, Ok((200, settings_fixture())));
    assert!(texts(&rt).iter().any(|t| t.contains("No config at /home/.domo/config.json")), "the banner says why");

    // A reconnect to the same setup-mode domod leaves the user where they are.
    rt.update(|s, _| s.page = Page::Tasks);
    rt.update(|s, _| s.load(setup_snapshot(Some("No config at /home/.domo/config.json"))));
    assert_eq!(rt.state.page, Page::Tasks);

    // domod restarted with models: back to the stream.
    rt.update(|s, _| s.load(setup_snapshot(None)));
    common::settle(&mut rt);
    assert_eq!(rt.state.page, Page::Chat);
    rt.update(|s, _| s.load(setup_snapshot(None)));
    rt.update(|s, _| s.page = Page::Agents);
    rt.update(|s, _| s.load(setup_snapshot(None)));
    assert_eq!(rt.state.page, Page::Agents, "only the change out of setup moves the page");
}

#[test]
fn first_run_points_from_agents_to_the_vault_for_keys() {
    let (mut rt, api) = runtime_themed(|s| s.conn = domo::ui::Conn::Up, false);
    rt.update(|s, _| s.load(setup_snapshot(Some("No config at /home/.domo/config.json"))));
    common::settle(&mut rt);
    api.answer(&mut rt, Ok((200, settings_fixture())));
    click(&mut rt, "setup-keys");
    assert_eq!(rt.state.settings_open, Some(domo::settings::Category::Vault));
    assert_eq!(rt.state.page, Page::Agents, "the dialog opens over Agents");
}
