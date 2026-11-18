//! The Settings page against a recorded domod: what it loads, what Save sends, where refusals show, and that a
//! key's value only ever leaves in its own request.

mod common;

use common::{click, press, runtime_themed, texts};
use domo::settings::FieldRef;
use domo::ui::{Page, Ui};
use rune::Key;
use serde_json::{Value, json};

fn settings_fixture() -> Value {
    serde_json::from_str(domo::SETTINGS_FIXTURE).unwrap()
}

/// Chat, then the Settings row in the sidebar, then domod's reply to the GET it makes.
fn opened() -> (rune::Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-settings");
    assert_eq!(rt.state.page, Page::Settings);
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.as_str(), c.1.as_str())), Some(("GET", "/settings")));
    assert!(texts(&rt).iter().any(|t| t == "Loading settings…"));
    api.answer(&mut rt, Ok((200, settings_fixture())));
    (rt, api)
}

#[test]
fn save_sends_the_whole_draft_and_shows_refusals_under_their_fields() {
    let (mut rt, api) = opened();
    click(&mut rt, "settings-save");
    assert_eq!(api.calls.lock().unwrap().len(), 1, "nothing changed, nothing to save");

    let site = rt.state.settings.draft.as_ref().unwrap().repos[1].id;
    rt.update(|s, _| s.settings.field(FieldRef::RepoBase(site)).replace_text("trunk"));
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let mut expected = settings_fixture()["config"].clone();
    expected["repos"]["site"]["base"] = json!("trunk");
    assert_eq!(body, Some(expected), "everything domod sent, with the one edit");

    // While the request is out, the user renames the repo; the error still lands on the field it named.
    rt.update(|s, _| s.settings.field(FieldRef::RepoName(site)).replace_text("website"));
    common::settle(&mut rt);
    api.answer(
        &mut rt,
        Ok((400, json!({ "errors": [
            { "path": "repos.site.base", "message": "no branch trunk in this repo" },
            { "path": "rollover.maxTokens", "message": "not editable here" }
        ] }))),
    );
    let shown = texts(&rt);
    assert!(rt.find(&format!("error:repo:{site}:base")).is_some(), "the message sits under the base branch field");
    assert!(shown.iter().any(|t| t == "no branch trunk in this repo"));
    assert!(shown.iter().any(|t| t == "rollover.maxTokens: not editable here"), "a path no field shows goes in the banner");
}

#[test]
fn a_saved_draft_becomes_the_baseline_and_says_how_to_apply_it() {
    let (mut rt, api) = opened();
    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(!rt.state.settings.dirty(), "Save is off again");
    assert!(texts(&rt).iter().any(|t| t == "Saved. Restart domod to apply."), "this window doesn't manage domod");
}

#[test]
fn a_key_leaves_only_in_its_own_request_and_the_field_is_cleared() {
    let (mut rt, api) = opened();
    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
    let secret = "sk-ant-test-0123456789";
    let field = rt.elements().into_iter().find(|e| e.path.contains("key-value:0") && e.role == "textbox").expect("the key field");
    click(&mut rt, &field.path);
    press(&mut rt, Key::Text(secret.into()));
    assert!(!texts(&rt).iter().any(|t| t.contains(secret)), "a secure field never shows its value");

    click(&mut rt, "save-key:0");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings/keys"));
    assert_eq!(body, Some(json!({ "name": "ANTHROPIC_API_KEY", "value": secret })));
    assert_eq!(rt.state.settings.key_values[&0].text, "", "cleared as it was sent, not when domod answers");
    let config = serde_json::to_string(&rt.state.settings.draft.as_ref().unwrap().to_config()).unwrap();
    assert!(!config.contains(secret), "the value is no part of the config Save would send");

    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved. Restart domod to apply."));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| c.1.clone()).as_deref(), Some("/settings"), "statuses refresh");
}

#[test]
fn settings_that_fail_to_load_say_why_and_offer_a_retry() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-settings");
    api.answer(&mut rt, Ok((404, json!({ "error": "not found" }))));
    assert!(texts(&rt).iter().any(|t| t == "Couldn't load settings: not found"));
    click(&mut rt, "settings-retry");
    assert_eq!(api.calls.lock().unwrap().len(), 2);
}

#[test]
fn the_summon_shortcut_stays_in_reach_while_domod_is_down() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-settings");
    assert!(rt.find("summon-shortcut").is_some(), "shown while settings load");
    api.answer(&mut rt, Err("domod isn't running".into()));
    assert!(rt.find("settings-retry").is_some());
    assert!(rt.find("summon-shortcut").is_some(), "the recorder");
    click(&mut rt, "summon-switch");
    assert!(!rt.state.summon.enabled, "the switch turns it off without domod");
}

#[test]
fn typing_into_a_repo_name_keeps_focus_across_keystrokes() {
    let (mut rt, _) = opened();
    let app = rt.state.settings.draft.as_ref().unwrap().repos[0].id;
    // The repos sit below the fold at the default size: scroll there as a person would.
    let field = |rt: &rune::Runtime<Ui>| {
        rt.elements().into_iter().find(|e| e.path.contains(&format!("repo:{app}:name")) && e.role == "textbox").unwrap()
    };
    for _ in 0..40 {
        if (120.0..600.0).contains(&field(&rt).rect[1]) {
            break;
        }
        rt.wheel(600.0, 400.0, -40.0);
        common::settle(&mut rt);
    }
    let field = field(&rt);
    click(&mut rt, &field.path);
    press(&mut rt, Key::End);
    press(&mut rt, Key::Text("-".into()));
    press(&mut rt, Key::Text("2".into()));
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().repos[0].name.text, "app-2", "the second key lands in the same field");

    common::scroll_to(&mut rt, "add-repo");
    click(&mut rt, "add-repo");
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().repos.len(), 3);
}

#[test]
fn errors_below_the_fold_are_announced_at_the_top() {
    let (mut rt, api) = opened();
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "repos.app.path", "message": "an absolute path to a git checkout" }] }))));
    assert!(texts(&rt).iter().any(|t| t == "1 field needs attention below."));
}

#[test]
fn remove_sends_an_empty_value_for_a_saved_key() {
    let (mut rt, api) = opened();
    click(&mut rt, "remove-key:0");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((path.as_str(), body), ("/settings/keys", Some(json!({ "name": "ANTHROPIC_API_KEY", "value": "" }))));
}

#[test]
fn a_change_domod_applied_at_once_says_saved_and_asks_for_no_restart() {
    let (mut rt, api) = opened();
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "Saved."));
    assert!(rt.find("restart-now").is_none());

    let field = rt.elements().into_iter().find(|e| e.path.contains("key-value:0") && e.role == "textbox").unwrap();
    click(&mut rt, &field.path);
    press(&mut rt, Key::Text("sk-1".into()));
    click(&mut rt, "save-key:0");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved."));
}

#[test]
fn a_restart_while_tasks_run_waits_for_the_user() {
    let (mut rt, api) = opened();
    assert!(rt.state.model.tasks_running(), "the fixture has work in flight");
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(texts(&rt).iter().any(|t| t == "Saved. Restart domod to apply; the running tasks stop with it."));
}

#[test]
fn a_restart_still_owed_stays_offered_after_a_change_that_applied_at_once() {
    let (mut rt, api) = opened();
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(rt.state.settings.restart_pending);

    let field = rt.elements().into_iter().find(|e| e.path.contains("key-value:0") && e.role == "textbox").unwrap();
    click(&mut rt, &field.path);
    press(&mut rt, Key::Text("sk-1".into()));
    click(&mut rt, "save-key:0");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(rt.state.settings.restart_pending, "the coder count still waits for domod to restart");
    assert!(texts(&rt).iter().any(|t| t.starts_with("ANTHROPIC_API_KEY saved. Restart domod to apply")));
}

#[test]
fn the_summon_shortcut_takes_typing_from_a_settings_field_to_the_composer() {
    let (mut rt, _) = opened();
    let field = rt.elements().into_iter().find(|e| e.path.contains("key-value:0") && e.role == "textbox").unwrap();
    click(&mut rt, &field.path);
    rt.update(|s, _| {
        s.summon_pressed();
    });
    common::settle(&mut rt);
    press(&mut rt, Key::Text("hi".into()));
    assert_eq!(rt.state.page, Page::Chat);
    assert_eq!(rt.state.composer.text, "hi");
    assert!(rt.state.settings.key_values.get(&0).is_none_or(|e| e.text.is_empty()), "the key field got none of it");
}
