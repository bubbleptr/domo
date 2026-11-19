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

// Codex as the coder's runtime (#14).

fn codex_status(status: &str) -> Value {
    json!({ "status": status, "detail": "codex exited with 2", "plan": "plus", "models": ["gpt-5.5-codex", "gpt-5.5"], "defaultModel": "gpt-5.5-codex" })
}

/// Agents open on Pi, then the coder switched to Codex: the GET /codex it makes is left unanswered.
fn on_codex() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = opened();
    click(&mut rt, "coder-runtime/segment1");
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.clone(), c.1.clone())), Some(("GET".into(), "/codex".into())));
    (rt, api)
}

#[test]
fn picking_codex_swaps_the_coder_s_pickers_for_its_status() {
    let (rt, _) = opened();
    assert!(rt.find("provider-1-trigger").is_some() && rt.find("model-1-trigger").is_some(), "Pi keeps its pickers");
    assert!(rt.find("codex-status").is_none());

    let (mut rt, api) = on_codex();
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().coder_runtime, domo::protocol::CoderRuntime::Codex);
    assert!(rt.find("provider-1-trigger").is_none() && rt.find("model-1-trigger").is_none());
    assert!(rt.find("provider-0-trigger").is_some(), "domo keeps its own");
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Checking…"));

    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Ready · plus"), "{:?}", texts_in(&rt, "codex-status"));

    for (status, label, hint) in [
        ("not_logged_in", "Not logged in", "codex login"),
        ("not_found", "Not found", "Install the Codex CLI"),
        ("error", "Error", "codex exited with 2"),
    ] {
        // Picking Pi and Codex again checks again.
        click(&mut rt, "coder-runtime/segment0");
        click(&mut rt, "coder-runtime/segment1");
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
    let (mut rt, api) = on_codex();
    api.answer(&mut rt, Ok((404, json!({ "error": "not found" }))));
    assert!(rt.find("codex-status").is_none());
}

#[test]
fn agents_shown_with_codex_saved_checks_it_once_settings_say_so() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    let mut view = settings_fixture();
    view["config"]["coderRuntime"] = json!("codex");
    api.answer(&mut rt, Ok((200, view)));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| c.1.clone()), Some("/codex".into()));
}

#[test]
fn the_codex_model_s_default_entry_leaves_it_unset() {
    let (mut rt, api) = on_codex();
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    let pick = |rt: &mut rune::Runtime<Ui>, label: &str| {
        click(rt, "codex-model-trigger");
        let option = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some(label)).expect("the open list");
        click(rt, &option.path);
    };
    pick(&mut rt, "gpt-5.5");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().codex.model.as_deref(), Some("gpt-5.5"));
    pick(&mut rt, "Default (gpt-5.5-codex)");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().codex.model, None);
}

#[test]
fn the_codex_reasoning_effort_is_picked_beside_the_model_and_saved() {
    let (mut rt, api) = on_codex();
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    click(&mut rt, "codex-effort-trigger");
    let options: Vec<String> = rt.elements().into_iter().filter(|e| e.role == "option").filter_map(|e| e.label).collect();
    assert_eq!(options, ["low", "medium", "high", "xhigh", "max"]);
    let max = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("max")).unwrap();
    click(&mut rt, &max.path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().codex.effort, "max");

    click(&mut rt, "agents-save");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(path, "/settings");
    assert_eq!(body.unwrap()["codex"]["effort"], "max");
    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "codex.effort", "message": "low, medium, high, xhigh, max" }] }))));
    assert!(rt.find("error:codex.effort").is_some(), "the refusal sits under the effort");
}

#[test]
fn an_old_domod_s_codex_settings_read_as_high_effort() {
    let mut view = settings_fixture();
    view["config"]["codex"].as_object_mut().unwrap().remove("effort");
    let old: domo::protocol::SettingsView = serde_json::from_value(view).unwrap();
    assert_eq!(old.config.codex.effort, "high");
}

#[test]
fn the_save_carries_the_runtime_and_codex_and_an_api_key_shows_its_vault_status() {
    // A variable domod hasn't reported on, as before API-key sign-in is saved.
    let mut view = settings_fixture();
    view["config"]["codex"]["apiKeyEnv"] = json!("CODEX_OPENAI_KEY");
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    api.answer(&mut rt, Ok((200, view.clone())));
    click(&mut rt, "coder-runtime/segment1");
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    assert!(rt.find("codex-key").is_none(), "ChatGPT login needs no key");
    click(&mut rt, "codex-auth/segment1");
    let key = texts_in(&rt, "codex-key");
    assert!(key.iter().any(|t| t == "CODEX_OPENAI_KEY"), "{key:?}");
    assert!(!key.iter().any(|t| ["Missing", "Saved", "From environment"].contains(&t.as_str())), "domod hasn't said yet: {key:?}");
    click(&mut rt, "codex-open-vault");
    assert_eq!(rt.state.settings_open, Some(domo::settings::Category::Vault));
    assert!(rt.find("vault:CODEX_OPENAI_KEY").is_some(), "the Vault lists it to be set");
    api.answer(&mut rt, Ok((200, view)));
    assert!(rt.state.settings.on_codex(), "a refresh keeps the unsaved switch");
    rt.update(|s, _| s.close_settings());
    common::settle(&mut rt);

    click(&mut rt, "agents-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let body = body.unwrap();
    assert_eq!(body["coderRuntime"], "codex");
    assert_eq!(body["codex"], json!({ "auth": "apiKey", "apiKeyEnv": "CODEX_OPENAI_KEY", "effort": "high" }));

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "codex.model", "message": "unknown model" }] }))));
    assert!(rt.find("error:codex.model").is_some(), "the refusal sits under the Codex model");

    // Accepted: Agents reloads, and domod now reports the key.
    rt.update(|s, _| s.settings.errors.clear());
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "restartRequired": false }))));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.clone(), c.1.clone())), Some(("GET".into(), "/settings".into())));
    let mut saved = settings_fixture();
    saved["config"]["coderRuntime"] = json!("codex");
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
    let old: domo::protocol::SettingsView = serde_json::from_value(view).unwrap();
    assert_eq!(old.config.coder_runtime, domo::protocol::CoderRuntime::Pi);
    assert_eq!(old.config.codex.api_key_env, "OPENAI_API_KEY");

    let mut view = settings_fixture();
    view["config"]["codex"]["bin"] = json!("/opt/codex/bin/codex");
    let mut s = domo::settings::Settings::default();
    s.loaded(serde_json::from_value(view).unwrap());
    assert_eq!(s.draft.as_ref().unwrap().to_config().codex.bin.as_deref(), Some("/opt/codex/bin/codex"));
}

#[test]
fn under_codex_the_pool_lists_codex_slots_and_a_task_still_on_a_pi_coder() {
    let (mut rt, api) = on_codex();
    api.answer(&mut rt, Ok((200, codex_status("ready"))));
    assert!(texts_in(&rt, "slot:codex-1").iter().any(|t| t == "Idle"));
    assert!(texts_in(&rt, "slot:codex-2").iter().any(|t| t == "Idle"));
    assert!(texts_in(&rt, "slot:coder-2").iter().any(|t| t == "Clean build"), "tasks stay on the worker they started on");

    let mut tasks: Vec<TaskView> = rt.state.model.tasks.clone();
    tasks[0].worker = Some("codex-1".into());
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks }));
    common::settle(&mut rt);
    assert!(texts_in(&rt, "slot:codex-1").iter().any(|t| t == "Add feature file"));
    assert!(rt.find("slot:coder-1").is_none(), "an idle Pi coder isn't listed under Codex");
}

#[test]
fn domod_s_own_reason_replaces_the_generic_hint() {
    let (mut rt, api) = on_codex();
    let mut reply = codex_status("not_logged_in");
    reply["detail"] = json!("OPENAI_API_KEY is not set");
    api.answer(&mut rt, Ok((200, reply)));
    let shown = texts_in(&rt, "codex-status");
    assert!(shown.iter().any(|t| t.contains("OPENAI_API_KEY is not set")), "{shown:?}");
    assert!(!shown.iter().any(|t| t.contains("codex login")), "{shown:?}");

    click(&mut rt, "coder-runtime/segment0");
    click(&mut rt, "coder-runtime/segment1");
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

/// Codex checked and ready, its view the fixture's with the coder on Codex and an API key.
fn on_codex_saved() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>, Value) {
    let mut view = settings_fixture();
    view["config"]["coderRuntime"] = json!("codex");
    view["config"]["codex"] = json!({ "auth": "apiKey", "apiKeyEnv": "OPENAI_API_KEY" });
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-agents");
    api.answer(&mut rt, Ok((200, view.clone())));
    api.answer(&mut rt, Ok((200, codex_status("not_logged_in"))));
    (rt, api, view)
}

#[test]
fn a_save_that_changes_codex_checks_it_again_and_one_that_doesn_t_leaves_it() {
    let (mut rt, api, view) = on_codex_saved();
    assert_eq!(codex_calls(&api), 1);

    // The pool size has nothing to do with Codex.
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "agents-save");
    api.answer(&mut rt, Ok((200, json!({ "restartRequired": true }))));
    let mut saved = view.clone();
    saved["config"]["coders"] = json!(3);
    api.answer(&mut rt, Ok((200, saved.clone())));
    assert_eq!(codex_calls(&api), 1, "an unrelated save doesn't ask again");

    // Signing in another way does.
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
        // The reload the key save makes.
        api.answer(&mut rt, Ok((200, view.clone())));
    }
    assert!(texts_in(&rt, "codex-status").iter().any(|t| t == "Ready"), "{:?}", texts_in(&rt, "codex-status"));
}
