//! The Agents page: Domo, editable named teammates (with optional descriptions and per-teammate harnesses),
//! and shared Codex connection settings. Each teammate exposes a domain-agnostic inbox (`idle`, 0–1 `running`,
//! any `queued`).

mod common;

use common::{click, press, runtime_themed, texts};
use domo::protocol::{CoderRuntime, ServerEvent, TaskStatus, TaskView};
use domo::settings::FieldRef;
use domo::ui::{Page, Ui};
use rune::Key;
use serde_json::{Value, json};

fn settings_fixture() -> Value {
    serde_json::from_str(domo::SETTINGS_FIXTURE).unwrap()
}

fn pi_status(status: &str) -> Value {
    json!({
        "status": status,
        "detail": "pi exited with 2",
        "models": ["anthropic/claude-sonnet-5-5", "deepseek/deepseek-flash", "radius/balanced"],
        "defaultModel": "anthropic/claude-sonnet-5-5"
    })
}

/// Chat, then Agents in the sidebar, then domod's replies to `GET /settings` and `GET /pi`.
fn opened() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    assert_eq!(rt.state.page, Page::Agents);
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.as_str(), c.1.as_str())), Some(("GET", "/settings")));
    api.answer(&mut rt, Ok((200, settings_fixture())));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.as_str(), c.1.as_str())), Some(("GET", "/pi")));
    api.answer(&mut rt, Ok((200, pi_status("ready"))));
    (rt, api)
}

/// The text shown inside the element keyed `key`.
fn texts_in(rt: &rune::Runtime<Ui>, key: &str) -> Vec<String> {
    let at = format!("{key}/");
    rt.elements().into_iter().filter(|e| e.path.contains(&at)).filter_map(|e| e.text).collect()
}

fn tm_id(rt: &rune::Runtime<Ui>, index: usize) -> u64 {
    rt.state.settings.draft.as_ref().unwrap().teammates[index].id
}

#[test]
fn agents_holds_domo_and_teammates_but_no_verifier_classifier_or_keys() {
    let (mut rt, _) = opened();
    for key in ["role:domo", "role:teammates", "add-teammate"] {
        assert!(rt.find(key).is_some(), "{key}");
    }
    assert!(rt.find("role:verifier").is_none());
    assert!(rt.find("slot:verifier").is_none());
    assert!(rt.find("role:classifier").is_none());
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates.len(), 2);
    assert!(rt.find(&format!("teammate:{}", tm_id(&rt, 0))).is_some());
    assert!(rt.find(&format!("teammate:{}", tm_id(&rt, 1))).is_some());
    assert!(!rt.elements().iter().any(|e| e.path.contains("key-value") || e.path.contains("keyEnv")), "keys belong elsewhere");

    rt.update(|s, _| s.theme = domo::design::ThemePreset::WarmPaper);
    common::settle(&mut rt);
    let atelier = texts_in(&rt, "agents-atelier");
    assert!(atelier.iter().any(|t| t == "The Atelier"));
    assert!(atelier.iter().any(|t| t.contains("persistent workspace")));
    assert!(!atelier.iter().any(|t| t.to_ascii_lowercase().contains("verifier")));
}

#[test]
fn each_agent_slot_shows_idle_running_or_queued_only() {
    let (mut rt, _) = opened();
    // Fixture has completed (coder-1) and awaiting_user (coder-2): non-active states keep agent inboxes Idle.
    assert!(texts_in(&rt, "slot:coder-1").iter().any(|t| t == "Idle"), "{:?}", texts_in(&rt, "slot:coder-1"));
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t == "Idle"), "{:?}", texts_in(&rt, "slot:coder-2"));

    let mut tasks: Vec<TaskView> = rt.state.model.tasks.clone();
    tasks[0].status = TaskStatus::Active;
    tasks[0].pulse = Some(serde_json::from_value(json!({
        "runs": 1, "runStartedAt": 0.0, "doing": "Editing src/lib.rs", "lastError": null, "runningOn": "coder-1"
    })).unwrap());

    let extra: Vec<TaskView> = serde_json::from_value(json!([
        {
            "id": "task:qpin01", "title": "Fix migration order", "status": "queued",
            "worker": "coder-1", "createdAt": 1.0, "updatedAt": 1.0,
            "pulse": { "runs": 0, "runStartedAt": null, "doing": null, "lastError": null, "queuedOn": "coder-1" }
        },
        {
            "id": "task:qfree1", "title": "Unassigned docs tweak", "status": "queued",
            "worker": null, "createdAt": 1.0, "updatedAt": 1.0
        }
    ]))
    .unwrap();
    tasks.extend(extra);
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks }));
    common::settle(&mut rt);

    let c1 = texts_in(&rt, "slot:coder-1");
    assert!(c1.iter().any(|t| t == "Add feature file"), "{c1:?}");
    assert!(c1.iter().any(|t| t == "running"), "{c1:?}");
    assert!(c1.iter().any(|t| t.contains("Editing src/lib.rs")), "{c1:?}");
    assert!(c1.iter().any(|t| t == "Fix migration order"), "{c1:?}");
    assert!(c1.iter().any(|t| t == "queued"), "{c1:?}");

    let c2 = texts_in(&rt, "slot:coder-2");
    assert!(c2.iter().any(|t| t == "Idle"), "{c2:?}");

    assert!(texts_in(&rt, "pool-queued").iter().any(|t| t == "Unassigned docs tweak"));
}

#[test]
fn a_task_on_an_orphan_worker_still_shows() {
    let (mut rt, _) = opened();
    let mut tasks: Vec<TaskView> = rt.state.model.tasks.clone();
    tasks[1].status = TaskStatus::Active;
    tasks[1].worker = Some("legacy-worker".into());
    tasks[1].pulse.as_mut().unwrap().running_on = Some("legacy-worker".into());
    tasks[1].pulse.as_mut().unwrap().run_started_at = Some(0.0);
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks }));
    common::settle(&mut rt);
    assert!(texts_in(&rt, "slot:legacy-worker").iter().any(|t| t == "Clean build"), "domod still runs the roster it started with");
}

#[test]
fn slots_show_before_settings_load() {
    let (mut rt, _) = runtime_themed(|s| {
        s.load_fixture();
        let mut tasks = s.model.tasks.clone();
        tasks[1].status = TaskStatus::Active;
        tasks[1].pulse.as_mut().unwrap().running_on = Some("coder-2".into());
        tasks[1].pulse.as_mut().unwrap().run_started_at = Some(0.0);
        s.apply(ServerEvent::Tasks { tasks });
    }, false);
    click(&mut rt, "page-agents");
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t == "Clean build"), "tasks come from /state, not /settings");
}

#[test]
fn adding_removing_and_editing_teammates_with_descriptions_saves_from_header() {
    let (mut rt, api) = opened();
    let initial_calls = api.calls.lock().unwrap().len();
    click(&mut rt, "agents-save");
    assert_eq!(api.calls.lock().unwrap().len(), initial_calls, "nothing changed, nothing to save");

    let id1 = tm_id(&rt, 0);
    // Existing saved teammate has locked name, shows its workspace path, and opens it directly.
    assert!(
        !rt.elements().iter().any(|e| e.role == "textbox" && e.path.contains(&format!("teammate:{id1}:name"))),
        "saved teammate name is locked read-only"
    );
    assert!(rt.find(&format!("teammate:{id1}:workspace")).is_some());
    click(&mut rt, &format!("open-teammate-workspace:{id1}"));
    assert_eq!(api.opened.lock().unwrap().as_slice(), ["/Users/me/.domo-workspaces/agents/coder-1"]);

    click(&mut rt, "add-teammate");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates.len(), 3);
    let id3 = tm_id(&rt, 2);
    assert!(
        rt.elements().iter().any(|e| e.role == "textbox" && e.path.contains(&format!("teammate:{id3}:name"))),
        "newly added teammate has an editable name field"
    );
    assert!(rt.find(&format!("open-teammate-workspace:{id3}")).is_none(), "unsaved teammate has no workspace folder yet");

    rt.update(move |s, _| {
        // Attempted edit on locked teammate 1 stays ignored; description stays editable.
        s.settings.field(FieldRef::TeammateName(id1)).replace_text("renamed");
        s.settings.field(FieldRef::TeammateDescription(id1)).replace_text("Backend & SQLite");
    });
    common::settle(&mut rt);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].name.text, "coder-1");
    assert!(rt.find("slot:coder-1").is_some());

    // Duplicate and invalid names caught locally on the new teammate before sending.
    rt.update(move |s, _| s.settings.field(FieldRef::TeammateName(id3)).replace_text("CODER-1"));
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    assert_eq!(api.calls.lock().unwrap().len(), initial_calls, "local validation blocks duplicate save");
    assert!(rt.find(&format!("error:teammate:{id3}:name")).is_some());

    rt.update(move |s, _| {
        s.settings.errors.clear();
        s.settings.field(FieldRef::TeammateName(id3)).replace_text("bad/name");
    });
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    assert_eq!(api.calls.lock().unwrap().len(), initial_calls, "local validation blocks slash in name");
    assert!(rt.find(&format!("error:teammate:{id3}:name")).is_some());

    // Chinese + space name is valid and saves cleanly.
    rt.update(move |s, _| {
        s.settings.field(FieldRef::TeammateName(id3)).replace_text("前端 助手");
        s.settings.errors.clear();
    });
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let body = body.unwrap();
    assert_eq!(body["coders"], 3);
    assert_eq!(body["teammates"][0]["name"], "coder-1");
    assert_eq!(body["teammates"][0]["description"], "Backend & SQLite");
    assert_eq!(body["teammates"][2]["name"], "前端 助手");

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "teammates.0.description", "message": "too long" }] }))));
    assert!(rt.find(&format!("error:teammate:{id1}:description")).is_some());

    // Successful save locks the new teammate immediately and accepts domod's generated workspace on reload.
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(rt.state.settings.draft.as_ref().unwrap().teammates.iter().all(|t| t.locked));
    let mut reloaded = settings_fixture();
    reloaded["config"]["coders"] = json!(3);
    reloaded["config"]["teammates"].as_array_mut().unwrap().push(json!({
        "name": "前端 助手",
        "workspace": "agent-12345678",
        "runtime": "pi",
        "pi": { "model": "anthropic/claude-sonnet-5-5" }
    }));
    api.answer(&mut rt, Ok((200, reloaded)));
    let id1 = tm_id(&rt, 0);
    let id2 = tm_id(&rt, 1);
    let id3 = tm_id(&rt, 2);
    assert_eq!(
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(&format!("teammate:{id3}:workspace")))
            .and_then(|e| e.text)
            .as_deref(),
        Some("agents/agent-12345678")
    );
    common::scroll_to(&mut rt, &format!("open-teammate-workspace:{id3}"));
    click(&mut rt, &format!("open-teammate-workspace:{id3}"));
    assert_eq!(
        api.opened.lock().unwrap().last().map(String::as_str),
        Some("/Users/me/.domo-workspaces/agents/agent-12345678")
    );

    // Remove teammate 3 and test min/max bounds.
    common::scroll_to(&mut rt, &format!("remove-teammate:{id3}"));
    click(&mut rt, &format!("remove-teammate:{id3}"));
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates.len(), 2);
    click(&mut rt, &format!("remove-teammate:{id2}"));
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates.len(), 1);
    assert!(rt.find(&format!("remove-teammate:{id1}")).is_none(), "last teammate cannot be removed");

    common::scroll_to(&mut rt, "add-teammate");
    for _ in 0..8 {
        click(&mut rt, "add-teammate");
    }
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates.len(), domo::settings::MAX_TEAMMATES);
}

#[test]
fn teammate_added_while_save_is_in_flight_stays_unlocked_after_200_ok() {
    let (mut rt, api) = opened();
    let id1 = tm_id(&rt, 0);
    rt.update(move |s, _| {
        s.settings.field(FieldRef::TeammateDescription(id1)).replace_text("Updated desc");
    });
    common::settle(&mut rt);

    // Start PUT /settings, then add and edit a brand-new teammate before the response arrives.
    click(&mut rt, "agents-save");
    click(&mut rt, "add-teammate");
    let new_id = tm_id(&rt, 2);
    rt.update(move |s, _| {
        s.settings.field(FieldRef::TeammateName(new_id)).replace_text("新加队友");
    });
    common::settle(&mut rt);

    // PUT succeeds (200 OK), then follow-up GET /settings arrives while the draft still has the unsaved teammate.
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    let mut after_save = settings_fixture();
    after_save["config"]["teammates"][0]["description"] = json!("Updated desc");
    api.answer(&mut rt, Ok((200, after_save)));

    let draft = rt.state.settings.draft.as_ref().unwrap();
    assert!(draft.teammates[0].locked);
    assert!(draft.teammates[1].locked);
    assert!(!draft.teammates[2].locked, "teammate added mid-save was never saved and must stay editable");
    assert_eq!(draft.teammates[2].name.text, "新加队友");
    assert!(
        rt.elements().into_iter().any(|e| e.role == "textbox" && e.path.contains(&format!("teammate:{new_id}:name"))),
        "name input stays editable for unsubmitted teammate"
    );
}

#[test]
fn picking_a_provider_through_its_select_moves_the_model_and_key_variable_with_it() {
    let (mut rt, _) = opened();
    // Domo's provider select.
    click(&mut rt, "provider-0-trigger");
    let option = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("openai")).expect("the open list");
    click(&mut rt, &option.path);
    let r = &rt.state.settings.draft.as_ref().unwrap().roles[0];
    assert_eq!((r.provider.as_str(), r.model_id.as_str(), r.key_env.text.as_str()), ("openai", "gpt-5.2", "OPENAI_API_KEY"));
    assert_eq!(rt.state.open_select, None, "choosing closes the list");
    assert!(rt.state.settings.dirty());

    // Kitchen Pi teammate has no per-teammate Provider select; it configures local Pi Model and Thinking directly.
    let id1 = tm_id(&rt, 0);
    assert!(rt.find(&format!("teammate-provider-{id1}-trigger")).is_none());
    click(&mut rt, &format!("teammate-pi-thinking-{id1}-trigger"));
    let high = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("high")).expect("thinking option");
    click(&mut rt, &high.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].pi_thinking.as_deref(), Some("high"));
}

#[test]
fn a_long_model_list_is_searched_and_the_full_id_is_chosen() {
    let (mut rt, _api) = opened();
    let long = "~anthropic/claude-sonnet-5-5:thinking-extended";
    let pi_long = "radius/claude-opus-5-5:thinking-extended";
    rt.update(|s, _| {
        let p = s.settings.providers.iter_mut().find(|p| p.id == "anthropic").unwrap();
        p.models.extend((0..300).map(|n| format!("~anthropic/claude-filler-{n}")));
        p.models.push(long.into());
        if let domo::settings::PiCheck::Done(pi) = &mut s.settings.pi {
            pi.models.extend((0..300).map(|n| format!("radius/filler-{n}")));
            pi.models.push(pi_long.into());
        }
    });
    common::settle(&mut rt);

    // On Domo:
    click(&mut rt, "model-0-trigger");
    press(&mut rt, Key::Text("thinking-ext".into()));
    let shown = texts(&rt);
    assert!(shown.iter().any(|t| t == long), "the one match is listed under its whole id");
    assert!(!shown.iter().any(|t| t.starts_with("~anthropic/claude-filler")), "the rest are filtered out");
    press(&mut rt, Key::Enter);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().roles[0].model_id, long);

    // On a Pi teammate (searching GET /pi local models):
    let id1 = tm_id(&rt, 0);
    click(&mut rt, &format!("teammate-pi-model-{id1}-trigger"));
    press(&mut rt, Key::Text("thinking-ext".into()));
    press(&mut rt, Key::Enter);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].pi_model.as_deref(), Some(pi_long));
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

    rt.update(|s, _| s.page = Page::Tasks);
    rt.update(|s, _| s.load(setup_snapshot(Some("No config at /home/.domo/config.json"))));
    assert_eq!(rt.state.page, Page::Tasks);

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

// Per-teammate harnesses (Pi + Codex side by side) and shared Codex connection.

fn codex_status(status: &str) -> Value {
    json!({ "status": status, "detail": "codex exited with 2", "plan": "plus", "models": ["gpt-5.5-codex", "gpt-5.5"], "defaultModel": "gpt-5.5-codex" })
}

/// Agents open on Pi teammates, then the second teammate switched to Codex: `GET /codex` is left unanswered.
fn with_codex_teammate() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>, u64, u64) {
    let (mut rt, api) = opened();
    let id1 = tm_id(&rt, 0);
    let id2 = tm_id(&rt, 1);
    click(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.clone(), c.1.clone())), Some(("GET".into(), "/codex".into())));
    (rt, api, id1, id2)
}

#[test]
fn switching_one_teammate_to_codex_keeps_others_on_pi_and_shows_shared_codex_connection() {
    let (rt, _) = opened();
    assert!(rt.find(&format!("teammate-pi-model-{}-trigger", tm_id(&rt, 0))).is_some());
    assert!(rt.find("pi-shared").is_some());
    assert!(rt.find("codex-shared").is_none());

    let (mut rt, api, id1, id2) = with_codex_teammate();
    let d = rt.state.settings.draft.as_ref().unwrap();
    assert_eq!(d.teammates[0].runtime, CoderRuntime::Pi);
    assert_eq!(d.teammates[1].runtime, CoderRuntime::Codex);
    assert!(rt.find(&format!("teammate-pi-model-{id1}-trigger")).is_some(), "Pi teammate keeps Pi model picker");
    assert!(rt.find(&format!("teammate-pi-thinking-{id1}-trigger")).is_some(), "Pi teammate keeps Pi thinking picker");
    assert!(rt.find(&format!("teammate-pi-model-{id2}-trigger")).is_none(), "Codex teammate hides Pi pickers");
    assert!(rt.find(&format!("teammate-codex-model-{id2}-trigger")).is_some());
    assert!(rt.find(&format!("teammate-codex-effort-{id2}-trigger")).is_some());
    assert!(rt.find("provider-0-trigger").is_some(), "domo keeps its own");
    assert!(rt.find("codex-shared").is_some());
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Checking…"));

    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Ready · plus"), "{:?}", texts_in(&rt, "codex-status"));

    for (status, label, hint) in [
        ("not_logged_in", "Not logged in", "codex login"),
        ("not_found", "Not found", "Install the Codex CLI"),
        ("error", "Error", "codex exited with 2"),
    ] {
        click(&mut rt, &format!("teammate-runtime:{id2}/segment0"));
        assert!(rt.find("codex-shared").is_none(), "shared Codex panel hides when no teammate uses Codex");
        click(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
        let mut reply = codex_status(status);
        if status != "error" {
            reply["detail"] = Value::Null;
        }
        api.answer(&mut rt, Ok((200, reply)));
        let shown = texts_in(&rt, "codex-status");
        assert!(shown.iter().any(|t| t == label), "{status}: {shown:?}");
        assert!(shown.iter().any(|t| t.contains(hint)), "{status}: {shown:?}");
    }
}

#[test]
fn a_domod_without_codex_shows_no_status() {
    let (mut rt, api, _, _) = with_codex_teammate();
    api.answer(&mut rt, Ok((404, json!({ "error": "not found" }))));
    assert!(rt.find("codex-status").is_none());
}

#[test]
fn agents_shown_with_codex_saved_checks_it_once_settings_say_so() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    let mut view = settings_fixture();
    view["config"]["teammates"][1]["runtime"] = json!("codex");
    view["config"]["teammates"][1].as_object_mut().unwrap().remove("pi");
    view["config"]["teammates"][1].as_object_mut().unwrap().remove("model");
    api.answer(&mut rt, Ok((200, view)));
    let paths: Vec<String> = api.calls.lock().unwrap().iter().map(|c| c.1.clone()).collect();
    assert!(paths.contains(&"/pi".to_owned()), "{paths:?}");
    assert!(paths.contains(&"/codex".to_owned()), "{paths:?}");
}

#[test]
fn the_codex_model_s_default_entry_leaves_it_unset() {
    let (mut rt, api, _, id2) = with_codex_teammate();
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    let pick = |rt: &mut rune::Runtime<Ui>, label: &str| {
        click(rt, &format!("teammate-codex-model-{id2}-trigger"));
        let option = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some(label)).expect("the open list");
        click(rt, &option.path);
    };
    pick(&mut rt, "gpt-5.5");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[1].codex_model.as_deref(), Some("gpt-5.5"));
    pick(&mut rt, "Default (gpt-5.5-codex)");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[1].codex_model, None);
}

#[test]
fn the_codex_reasoning_effort_is_picked_per_teammate_and_saved() {
    let (mut rt, api, _, id2) = with_codex_teammate();
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    click(&mut rt, &format!("teammate-codex-effort-{id2}-trigger"));
    let options: Vec<String> = rt.elements().into_iter().filter(|e| e.role == "option").filter_map(|e| e.label).collect();
    assert_eq!(options, ["low", "medium", "high", "xhigh", "max"]);
    let max = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("max")).unwrap();
    click(&mut rt, &max.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[1].codex_effort, "max");

    click(&mut rt, "agents-save");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(path, "/settings");
    assert_eq!(body.unwrap()["teammates"][1]["codex"]["effort"], "max");
    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "teammates.1.codex.effort", "message": "low, medium, high, xhigh, max" }] }))));
    assert!(rt.find(&format!("error:teammate:{id2}:codex.effort")).is_some(), "the refusal sits under the teammate's effort");
}

#[test]
fn an_old_domod_s_codex_settings_read_as_high_effort() {
    let mut view = settings_fixture();
    view["config"]["codex"].as_object_mut().unwrap().remove("effort");
    let old: domo::protocol::SettingsView = serde_json::from_value(view).unwrap();
    assert_eq!(old.config.codex.effort, "high");
}

#[test]
fn the_save_carries_teammates_and_codex_and_an_api_key_shows_its_vault_status() {
    let mut view = settings_fixture();
    view["config"]["codex"]["apiKeyEnv"] = json!("CODEX_OPENAI_KEY");
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    api.answer(&mut rt, Ok((200, view.clone())));
    api.answer(&mut rt, Ok((200, pi_status("ready"))));
    let id2 = tm_id(&rt, 1);
    click(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    assert!(rt.find("codex-key").is_none(), "ChatGPT login needs no key");
    common::scroll_to(&mut rt, "codex-auth/segment1");
    click(&mut rt, "codex-auth/segment1");
    let key = texts_in(&rt, "codex-key");
    assert!(key.iter().any(|t| t == "CODEX_OPENAI_KEY"), "{key:?}");
    assert!(!key.iter().any(|t| ["Missing", "Saved", "From environment"].contains(&t.as_str())), "domod hasn't said yet: {key:?}");
    common::scroll_to(&mut rt, "codex-open-vault");
    click(&mut rt, "codex-open-vault");
    assert_eq!(rt.state.settings_open, Some(domo::settings::Category::Vault));
    assert!(rt.find("vault:CODEX_OPENAI_KEY").is_some(), "the Vault lists it to be set");
    api.answer(&mut rt, Ok((200, view)));
    assert!(rt.state.settings.has_codex(), "a refresh keeps the unsaved switch");
    rt.update(|s, _| s.close_settings());
    common::settle(&mut rt);

    click(&mut rt, "agents-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let body = body.unwrap();
    assert_eq!(body["teammates"][0]["runtime"], "pi");
    assert_eq!(body["teammates"][1]["runtime"], "codex");
    assert_eq!(body["codex"], json!({ "auth": "apiKey", "apiKeyEnv": "CODEX_OPENAI_KEY", "effort": "high" }));

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "teammates.1.codex.model", "message": "unknown model" }] }))));
    assert!(rt.find(&format!("error:teammate:{id2}:codex.model")).is_some(), "the refusal sits under the teammate's Codex model");

    // Accepted: Agents reloads, and domod now reports the key.
    rt.update(|s, _| s.settings.errors.clear());
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "restartRequired": false }))));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.clone(), c.1.clone())), Some(("GET".into(), "/settings".into())));
    let mut saved = settings_fixture();
    saved["config"]["teammates"][1]["runtime"] = json!("codex");
    saved["config"]["teammates"][1].as_object_mut().unwrap().remove("model");
    saved["config"]["codex"] = json!({ "auth": "apiKey", "apiKeyEnv": "CODEX_OPENAI_KEY", "effort": "high" });
    saved["keys"]["CODEX_OPENAI_KEY"] = json!("environment");
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    api.answer(&mut rt, Ok((200, saved)));
    assert!(texts_in(&rt, "codex-key").iter().any(|t| t == "From environment"));
}

#[test]
fn an_empty_codex_model_or_bin_reads_as_unset() {
    let mut view = settings_fixture();
    view["config"]["codex"] = json!({ "model": "", "auth": "chatgpt", "apiKeyEnv": "OPENAI_API_KEY", "bin": null });
    let mut s = domo::settings::Settings::default();
    s.loaded(serde_json::from_value(view).unwrap());
    let codex = &s.draft.as_ref().unwrap().codex;
    assert_eq!((codex.model.as_deref(), codex.bin.as_deref()), (None, None));
    assert!(!s.dirty());
}

#[test]
fn an_old_domod_s_settings_load_as_pi_and_a_codex_bin_survives_a_save() {
    let mut view = settings_fixture();
    let config = view["config"].as_object_mut().unwrap();
    config.remove("coderRuntime");
    config.remove("codex");
    config.remove("teammates");
    let old: domo::protocol::SettingsView = serde_json::from_value(view).unwrap();
    assert_eq!(old.config.coder_runtime, CoderRuntime::Pi);
    assert_eq!(old.config.codex.api_key_env, "OPENAI_API_KEY");

    let mut view = settings_fixture();
    view["config"]["codex"]["bin"] = json!("/opt/codex/bin/codex");
    let mut s = domo::settings::Settings::default();
    s.loaded(serde_json::from_value(view).unwrap());
    assert_eq!(s.draft.as_ref().unwrap().to_config().codex.bin.as_deref(), Some("/opt/codex/bin/codex"));
}

#[test]
fn domod_s_own_reason_replaces_the_generic_hint() {
    let (mut rt, api, _, id2) = with_codex_teammate();
    let mut reply = codex_status("not_logged_in");
    reply["detail"] = json!("OPENAI_API_KEY is not set");
    api.answer(&mut rt, Ok((200, reply)));
    let shown = texts_in(&rt, "codex-status");
    assert!(shown.iter().any(|t| t.contains("OPENAI_API_KEY is not set")), "{shown:?}");
    assert!(!shown.iter().any(|t| t.contains("codex login")), "{shown:?}");

    click(&mut rt, &format!("teammate-runtime:{id2}/segment0"));
    click(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
    let mut reply = codex_status("not_found");
    reply["detail"] = json!("env: node: No such file or directory");
    api.answer(&mut rt, Ok((200, reply)));
    let shown = texts_in(&rt, "codex-status");
    assert!(shown.iter().any(|t| t.contains("node: No such file")), "{shown:?}");
    assert!(!shown.iter().any(|t| t.contains("Install the Codex CLI")), "{shown:?}");
}

fn codex_calls(api: &common::Recorder) -> usize {
    api.calls.lock().unwrap().iter().filter(|c| c.1 == "/codex").count()
}

/// Codex checked and ready, its view the fixture's with teammate 2 on Codex and an API key.
fn on_codex_saved() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>, Value) {
    let mut view = settings_fixture();
    view["config"]["teammates"][1]["runtime"] = json!("codex");
    view["config"]["teammates"][1].as_object_mut().unwrap().remove("pi");
    view["config"]["teammates"][1].as_object_mut().unwrap().remove("model");
    view["config"]["codex"] = json!({ "auth": "apiKey", "apiKeyEnv": "OPENAI_API_KEY" });
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    api.answer(&mut rt, Ok((200, view.clone())));
    api.answer(&mut rt, Ok((200, pi_status("ready"))));
    api.answer(&mut rt, Ok((200, codex_status("not_logged_in"))));
    (rt, api, view)
}

#[test]
fn a_save_that_changes_codex_checks_it_again_and_one_that_doesn_t_leaves_it() {
    let (mut rt, api, view) = on_codex_saved();
    // Both GET /settings -> GET /pi + GET /codex have completed.
    let _ = codex_calls(&api);
    assert_eq!(codex_calls(&api), 1);

    // Changing a teammate's description has nothing to do with Codex auth/bin.
    let id1 = tm_id(&rt, 0);
    rt.update(move |s, _| {
        s.settings.field(FieldRef::TeammateDescription(id1)).replace_text("Docs");
    });
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "restartRequired": false }))));
    let mut saved = view.clone();
    saved["config"]["teammates"][0]["description"] = json!("Docs");
    api.answer(&mut rt, Ok((200, saved.clone())));
    assert_eq!(codex_calls(&api), 1, "an unrelated save doesn't ask again");

    // Signing in another way does.
    common::scroll_to(&mut rt, "codex-auth/segment0");
    click(&mut rt, "codex-auth/segment0");
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "restartRequired": false }))));
    assert_eq!(codex_calls(&api), 2, "{:?}", api.calls.lock().unwrap());
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Checking…"), "the old answer is stale");
}

#[test]
fn saving_codex_s_key_in_the_vault_checks_it_again_and_another_key_doesn_t() {
    let (mut rt, api, view) = on_codex_saved();
    rt.update(|s, _| s.open_settings_at(domo::settings::Category::Vault));
    common::settle(&mut rt);
    api.answer(&mut rt, Ok((200, view.clone())));
    for (name, checks) in [("ANTHROPIC_API_KEY", 1), ("OPENAI_API_KEY", 2)] {
        rt.update(move |s, _| {
            s.settings.key_value(name).replace_text("sk-1");
            s.save_key(name);
        });
        common::settle(&mut rt);
        api.answer(&mut rt, Ok((200, json!({ "restartRequired": false }))));
        assert_eq!(codex_calls(&api), checks, "after saving {name}");
        if checks == 2 {
            api.answer(&mut rt, Ok((200, json!({ "status": "ready", "models": [], "defaultModel": null }))));
        }
        api.answer(&mut rt, Ok((200, view.clone())));
    }
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Ready"), "{:?}", texts_in(&rt, "codex-status"));
}

#[test]
fn pi_connection_status_states_and_local_model_and_thinking_round_trip() {
    let (mut rt, api) = opened();
    let id1 = tm_id(&rt, 0);
    assert!(texts_in(&rt, "pi-status").iter().any(|t| t == "Ready"));
    assert!(texts_in(&rt, "pi-status").iter().any(|t| t.contains("anthropic/claude-sonnet-5-5")));

    // Pick a local Pi model from GET /pi, then reset to Default (...).
    click(&mut rt, &format!("teammate-pi-model-{id1}-trigger"));
    press(&mut rt, Key::Text("radius".into()));
    press(&mut rt, Key::Enter);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].pi_model.as_deref(), Some("radius/balanced"));

    click(&mut rt, &format!("teammate-pi-model-{id1}-trigger"));
    let default_opt = rt
        .elements()
        .into_iter()
        .find(|e| e.role == "option" && e.label.as_deref() == Some("Default (anthropic/claude-sonnet-5-5)"))
        .expect("default option");
    click(&mut rt, &default_opt.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].pi_model, None);

    // Pick a Pi thinking level, save, and verify error routing.
    click(&mut rt, &format!("teammate-pi-thinking-{id1}-trigger"));
    let opts: Vec<String> = rt.elements().into_iter().filter(|e| e.role == "option").filter_map(|e| e.label).collect();
    assert_eq!(opts, ["Default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    let high = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("high")).unwrap();
    click(&mut rt, &high.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().teammates[0].pi_thinking.as_deref(), Some("high"));

    click(&mut rt, "agents-save");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(path, "/settings");
    let body = body.unwrap();
    assert_eq!(body["teammates"][0]["pi"], json!({ "thinking": "high" }));
    assert!(body["teammates"][0].get("model").is_none());

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "teammates.0.pi.thinking", "message": "invalid thinking" }] }))));
    assert!(rt.find(&format!("error:teammate:{id1}:pi.thinking")).is_some());

    // Switching all teammates to Codex hides pi-shared; switching back probes /pi again and handles not_found / error / 404.
    let id2 = tm_id(&rt, 1);
    click(&mut rt, &format!("teammate-runtime:{id1}/segment1"));
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    common::scroll_to(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
    click(&mut rt, &format!("teammate-runtime:{id2}/segment1"));
    assert!(rt.find("pi-shared").is_none());

    common::scroll_to(&mut rt, &format!("teammate-runtime:{id1}/segment0"));
    for (status, label, hint) in [
        ("not_found", "Not found", "Install the pi CLI"),
        ("error", "Error", "pi exited with 2"),
    ] {
        click(&mut rt, &format!("teammate-runtime:{id1}/segment0"));
        let mut reply = pi_status(status);
        if status != "error" {
            reply["detail"] = Value::Null;
        }
        api.answer(&mut rt, Ok((200, reply)));
        let shown = texts_in(&rt, "pi-status");
        assert!(shown.iter().any(|t| t == label), "{status}: {shown:?}");
        assert!(shown.iter().any(|t| t.contains(hint)), "{status}: {shown:?}");
        click(&mut rt, &format!("teammate-runtime:{id1}/segment1"));
    }

    click(&mut rt, &format!("teammate-runtime:{id1}/segment0"));
    api.answer(&mut rt, Ok((404, json!({ "error": "not found" }))));
    assert!(rt.find("pi-status").is_none());
}

#[test]
fn domo_thinking_and_optional_classifier_round_trip_and_clear() {
    let (mut rt, api) = opened();
    assert!(rt.find("domo-classifier").is_some());
    assert!(rt.find("role:classifier").is_none());
    assert!(rt.find("provider-2-trigger").is_none());

    // Pick Domo thinking level, verify options, and test error placement.
    click(&mut rt, "domo-thinking-trigger");
    let opts: Vec<String> = rt.elements().into_iter().filter(|e| e.role == "option").filter_map(|e| e.label).collect();
    assert_eq!(opts, ["Default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    let high = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("high")).unwrap();
    click(&mut rt, &high.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().roles[0].thinking.as_deref(), Some("high"));

    // Enable optional bash safety classifier, switch it to Google, and verify Vault picks up GEMINI_API_KEY.
    click(&mut rt, "classifier-switch");
    assert!(rt.find("provider-2-trigger").is_some());
    assert!(rt.find("model-2-trigger").is_some());
    click(&mut rt, "provider-2-trigger");
    let google = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("google")).unwrap();
    click(&mut rt, &google.path);
    assert!(rt.state.settings.vault().iter().any(|(k, _)| k == "GEMINI_API_KEY"));

    click(&mut rt, "agents-save");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(path, "/settings");
    let body = body.unwrap();
    assert_eq!(body["models"]["domo"]["thinking"], "high");
    assert_eq!(body["models"]["classifier"]["provider"], "google");
    assert_eq!(body["models"]["classifier"]["modelId"], "gemini-3-pro");

    // Validation errors land on role:0:thinking and role:2:model.
    api.answer(
        &mut rt,
        Ok((400, json!({ "errors": [
            { "path": "models.domo.thinking", "message": "invalid thinking" },
            { "path": "models.classifier.modelId", "message": "unknown model" }
        ] }))),
    );
    assert!(rt.find("error:role:0:thinking").is_some());
    assert!(rt.find("error:role:2:model").is_some());

    // Save succeeds, then toggling classifier off sends explicit `classifier: null` to clear it on domod.
    rt.update(|s, _| s.settings.errors.clear());
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    let mut reloaded = settings_fixture();
    reloaded["config"]["models"]["domo"]["thinking"] = json!("high");
    reloaded["config"]["models"]["classifier"] = json!({
        "provider": "google",
        "modelId": "gemini-3-pro",
        "apiKeyEnv": "GEMINI_API_KEY"
    });
    api.answer(&mut rt, Ok((200, reloaded)));

    // Reset Domo thinking to Default and turn classifier off.
    click(&mut rt, "domo-thinking-trigger");
    let default_opt = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("Default")).unwrap();
    click(&mut rt, &default_opt.path);
    click(&mut rt, "classifier-switch");
    assert!(rt.find("provider-2-trigger").is_none());

    click(&mut rt, "agents-save");
    let (_, _, clear_body) = api.calls.lock().unwrap().last().cloned().unwrap();
    let clear_body = clear_body.unwrap();
    assert!(clear_body["models"]["domo"].get("thinking").is_none());
    assert_eq!(clear_body["models"]["classifier"], Value::Null);
}

#[test]
fn a_select_opens_chooses_and_closes_alike_on_every_preset() {
    for preset in [domo::design::ThemePreset::Monochrome, domo::design::ThemePreset::Aqua] {
        let (mut rt, _) = opened();
        rt.update(move |s, _| s.theme = preset);
        common::settle(&mut rt);
        let el = |rt: &rune::Runtime<Ui>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key));
        let trigger = el(&rt, "provider-0-trigger").expect("trigger");
        assert_eq!((trigger.role, trigger.label.as_deref(), trigger.focusable), ("combobox", Some("Provider"), true), "{preset:?}");
        // Aqua's popup button ends in the reference's gel arrow box.
        let arrows = rt.elements().into_iter().any(|e| e.key.as_deref() == Some("arrows") && e.path.contains("provider-0-trigger"));
        assert_eq!(arrows, preset == domo::design::ThemePreset::Aqua, "{preset:?}");

        // Escape closes the list and gives focus back to the trigger.
        click(&mut rt, "provider-0-trigger");
        assert_eq!(rt.state.open_select.as_deref(), Some("provider-0"), "{preset:?}");
        let options: Vec<String> = rt.elements().into_iter().filter(|e| e.role == "option").filter_map(|e| e.label).collect();
        assert!(options.len() > 1 && options.iter().any(|o| o == "openai"), "{preset:?}: {options:?}");
        press(&mut rt, Key::Escape);
        assert_eq!(rt.state.open_select, None, "{preset:?}");
        assert!(el(&rt, "provider-0-trigger").unwrap().focused, "{preset:?}: focus returns to the trigger");

        // A press outside closes it.
        click(&mut rt, "provider-0-trigger");
        click(&mut rt, "provider-0-scrim");
        assert_eq!(rt.state.open_select, None, "{preset:?}");

        // The keyboard walks the list from the chosen option and Return picks.
        let before = rt.state.settings.draft.as_ref().unwrap().roles[0].provider.clone();
        click(&mut rt, "provider-0-trigger");
        let focused = |rt: &rune::Runtime<Ui>| rt.elements().into_iter().find(|e| e.focused && e.role == "option").and_then(|e| e.label);
        for _ in 0..4 {
            press(&mut rt, Key::Down);
            if focused(&rt).is_some_and(|l| l != before) {
                break;
            }
        }
        let picked = focused(&rt).expect("an option has focus");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.open_select, None, "{preset:?}: choosing closes the list");
        assert_eq!(rt.state.settings.draft.as_ref().unwrap().roles[0].provider, picked, "{preset:?}");
    }
}
