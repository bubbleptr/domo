//! The Settings dialog against a recorded domod: how it opens over the page and goes away, what it loads, what
//! Save sends, where refusals show, and that a key's value only ever leaves in its own request.

mod common;

use common::{click, press, runtime_themed, texts};
use domo::settings::{Category, FieldRef};
use domo::ui::{Page, Ui};
use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

fn settings_fixture() -> Value {
    serde_json::from_str(domo::SETTINGS_FIXTURE).unwrap()
}

/// Chat, then the Settings button at the sidebar's foot, then domod's reply to the GET it makes, then a category.
fn opened_at(category: Category) -> (Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-settings");
    assert_eq!(rt.state.settings_open, Some(Category::General));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| (c.0.as_str(), c.1.as_str())), Some(("GET", "/settings")));
    api.answer(&mut rt, Ok((200, settings_fixture())));
    click(&mut rt, &format!("settings-cat:{}", category.id()));
    assert_eq!(rt.state.settings_open, Some(category));
    (rt, api)
}

fn cmd(c: char) -> KeyEvent {
    KeyEvent { key: Key::Command(c), mods: Mods { cmd: true, ..Mods::default() } }
}

fn textbox(rt: &Runtime<Ui>, key: &str) -> String {
    rt.elements().into_iter().find(|e| e.path.contains(key) && e.role == "textbox").unwrap_or_else(|| panic!("no field in {key}")).path
}

#[test]
fn command_comma_opens_settings_over_the_page_and_escape_or_close_puts_it_away() {
    let (mut rt, _) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "composer");
    rt.key(cmd(','));
    common::settle(&mut rt);
    assert!(rt.state.settings_open.is_some(), "from a focused composer too");
    assert!(rt.find("settings-dialog").is_some());
    assert_eq!(rt.state.page, Page::Chat, "the page stays underneath");
    press(&mut rt, Key::Escape);
    assert_eq!(rt.state.settings_open, None);

    click(&mut rt, "page-tasks");
    click(&mut rt, "page-settings");
    assert_eq!(rt.state.page, Page::Tasks);
    click(&mut rt, "settings-close");
    assert_eq!(rt.state.settings_open, None);
    assert!(rt.find("settings-dialog").is_none());

    click(&mut rt, "page-settings");
    rt.pointer_down(4.0, 4.0);
    rt.pointer_up(4.0, 4.0);
    common::settle(&mut rt);
    assert_eq!(rt.state.settings_open, None, "a click on the dimmed page closes it");
}

#[test]
fn a_select_in_the_dialog_opens_above_it_and_escape_closes_only_the_select() {
    let (mut rt, _) = opened_at(Category::Permissions);
    click(&mut rt, "classifier-switch");
    click(&mut rt, "provider-3-trigger");
    let elements = rt.elements();
    let at = |key: &str| elements.iter().position(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("no {key}"));
    let panel = elements[at("settings-dialog")].rect;
    let inside = |r: [f32; 4]| r[0] >= panel[0] && r[0] + r[2] <= panel[0] + panel[2] && r[1] >= panel[1] && r[1] + r[3] <= panel[1] + panel[3];
    let option = elements.iter().position(|e| e.role == "option" && e.label.as_deref() == Some("google")).expect("the open list");
    assert!(option > at("settings-dialog"), "the list is drawn after the dialog, so above it");
    assert!(inside(elements[option].rect), "this option lies over the panel: a click on it must reach it");
    let path = elements[option].path.clone();

    press(&mut rt, Key::Escape);
    assert!(rt.state.settings_open.is_some(), "Escape closed the list, not the dialog");
    assert_eq!(rt.state.open_select, None);

    click(&mut rt, "model-3-trigger");
    assert!(rt.state.model_pickers[3].is_open());
    press(&mut rt, Key::Escape);
    assert!(rt.state.settings_open.is_some() && !rt.state.model_pickers[3].is_open(), "so does the model's list");

    click(&mut rt, "provider-3-trigger");
    let path = rt.elements().into_iter().find(|e| e.role == "option" && e.label.as_deref() == Some("google")).map_or(path, |e| e.path);
    click(&mut rt, &path);
    assert_eq!(rt.state.settings.draft.as_ref().unwrap().roles[3].provider, "google");
    assert!(rt.state.settings_open.is_some());
}

#[test]
fn save_sends_the_whole_draft_and_shows_refusals_under_their_fields() {
    let (mut rt, api) = opened_at(Category::Repositories);
    assert!(rt.find("settings-save").is_none(), "nothing changed, nothing to save");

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
            { "path": "rollover.maxTokens", "message": "not editable here" },
            { "path": "coders", "message": "between 1 and 8" }
        ] }))),
    );
    let shown = texts(&rt);
    assert!(rt.find(&format!("error:repo:{site}:base")).is_some(), "the message sits under the base branch field");
    assert!(shown.iter().any(|t| t == "no branch trunk in this repo"));
    assert!(shown.iter().any(|t| t == "rollover.maxTokens: not editable here"), "a path no field shows goes in the banner");
    assert!(shown.iter().any(|t| t == "1 field needs attention on Agents."), "one that is on the other surface is pointed at");
}

#[test]
fn the_workspaces_folder_round_trips_and_its_refusal_shows_on_the_field() {
    let (mut rt, api) = opened_at(Category::Computer);
    let field = textbox(&rt, "workspacesDir");
    click(&mut rt, &field);
    press(&mut rt, Key::Command('a'));
    press(&mut rt, Key::Text("/Users/me/elsewhere".into()));
    click(&mut rt, "settings-save");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(path, "/settings");
    assert_eq!(body.unwrap()["workspacesDir"], "/Users/me/elsewhere");

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "workspacesDir", "message": "can't change while tasks are open" }] }))));
    assert!(rt.find("error:workspacesDir").is_some());
    assert!(texts(&rt).iter().any(|t| t == "can't change while tasks are open"));

    click(&mut rt, "open-workspaces");
    assert_eq!(api.opened.lock().unwrap().last().map(String::as_str), Some("/Users/me/elsewhere"));
    click(&mut rt, "open-log");
    assert!(api.opened.lock().unwrap().last().is_some_and(|p| p.ends_with("domod.log")));
}

#[test]
fn an_emptied_workspaces_folder_is_caught_before_anything_is_sent() {
    let (mut rt, api) = opened_at(Category::Computer);
    rt.update(|s, _| s.settings.field(FieldRef::WorkspacesDir).replace_text(" "));
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    assert_eq!(api.calls.lock().unwrap().len(), 1, "only the GET");
    assert!(rt.find("error:workspacesDir").is_some());
}

#[test]
fn the_vault_lists_every_key_with_its_status_and_never_a_value() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
    let label = |rt: &Runtime<Ui>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label);
    assert_eq!(label(&rt, "vault-status:ANTHROPIC_API_KEY").as_deref(), Some("Saved"));
    assert_eq!(label(&rt, "vault-status:OPENAI_API_KEY").as_deref(), Some("Missing"));

    // A role pointed at a provider whose key domod hasn't seen lists that key too.
    rt.update(|s, _| s.settings.choose_provider(2, "google"));
    common::settle(&mut rt);
    assert_eq!(label(&rt, "vault-status:GOOGLE_API_KEY").as_deref(), Some("Missing"));

    let secret = "sk-ant-test-0123456789";
    let field = textbox(&rt, "vault-value:ANTHROPIC_API_KEY");
    click(&mut rt, &field);
    press(&mut rt, Key::Text(secret.into()));
    assert!(!texts(&rt).iter().any(|t| t.contains(secret)), "a secure field never shows its value");
    click(&mut rt, "vault-save:ANTHROPIC_API_KEY");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings/keys"));
    assert_eq!(body, Some(json!({ "name": "ANTHROPIC_API_KEY", "value": secret })));
    assert!(rt.state.settings.key_values.get("ANTHROPIC_API_KEY").is_none_or(|e| e.text.is_empty()), "cleared as it was sent");
    let config = serde_json::to_string(&rt.state.settings.draft.as_ref().unwrap().to_config()).unwrap();
    assert!(!config.contains(secret), "the value is no part of the config Save would send");

    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved. Restart domod to apply."));
    assert_eq!(api.calls.lock().unwrap().last().map(|c| c.1.clone()).as_deref(), Some("/settings"), "statuses refresh");
    api.answer(&mut rt, Ok((200, settings_fixture())));

    click(&mut rt, "vault-remove:ANTHROPIC_API_KEY");
    let (_, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((path.as_str(), body), ("/settings/keys", Some(json!({ "name": "ANTHROPIC_API_KEY", "value": "" }))));
    assert!(rt.find("vault-remove:OPENAI_API_KEY").is_none(), "only a saved key can be removed");
}

#[test]
fn settings_that_fail_to_load_say_why_and_offer_a_retry() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    click(&mut rt, "page-settings");
    api.answer(&mut rt, Ok((404, json!({ "error": "not found" }))));
    click(&mut rt, "settings-cat:repositories");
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
    assert!(rt.find("summon-shortcut").is_some(), "the recorder");
    click(&mut rt, "summon-switch");
    assert!(!rt.state.summon.enabled, "the switch turns it off without domod");
}

#[test]
fn typing_into_a_repo_name_keeps_focus_across_keystrokes() {
    let (mut rt, _) = opened_at(Category::Repositories);
    let app = rt.state.settings.draft.as_ref().unwrap().repos[0].id;
    let field = textbox(&rt, &format!("repo:{app}:name"));
    click(&mut rt, &field);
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
    let (mut rt, api) = opened_at(Category::Repositories);
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "repos.app.path", "message": "an absolute path to a git checkout" }] }))));
    assert!(texts(&rt).iter().any(|t| t == "1 field needs attention below."));
    click(&mut rt, "settings-cat:general");
    assert!(texts(&rt).iter().any(|t| t == "1 field needs attention in Repositories."), "from another category");
}

/// Saves a new value for the Anthropic key from the Vault.
fn save_anthropic_key(rt: &mut Runtime<Ui>) {
    let field = textbox(rt, "vault-value:ANTHROPIC_API_KEY");
    click(rt, &field);
    press(rt, Key::Text("sk-1".into()));
    click(rt, "vault-save:ANTHROPIC_API_KEY");
}

#[test]
fn a_saved_draft_becomes_the_baseline_and_says_how_to_apply_it() {
    let (mut rt, api) = opened_at(Category::Repositories);
    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(!rt.state.settings.dirty());
    assert!(rt.find("settings-save").is_none(), "nothing left to save");
    assert!(texts(&rt).iter().any(|t| t == "Saved. Restart domod to apply."), "this window doesn't manage domod");
}

#[test]
fn a_change_domod_applied_at_once_says_saved_and_asks_for_no_restart() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "Saved."));
    assert!(rt.find("restart-now").is_none());
    // The save's reload of what domod now has.
    api.answer(&mut rt, Ok((200, settings_fixture())));

    save_anthropic_key(&mut rt);
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved."));
}

#[test]
fn a_restart_while_tasks_run_waits_for_the_user() {
    let (mut rt, api) = opened_at(Category::Repositories);
    assert!(rt.state.model.tasks_running(), "the fixture has work in flight");
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(texts(&rt).iter().any(|t| t == "Saved. Restart domod to apply; the running tasks stop with it."));
}

#[test]
fn a_restart_still_owed_stays_offered_after_a_change_that_applied_at_once() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.settings.draft.as_mut().unwrap().coders = 3);
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(rt.state.settings.restart_pending);
    // The save's reload of what domod now has.
    api.answer(&mut rt, Ok((200, settings_fixture())));

    save_anthropic_key(&mut rt);
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(rt.state.settings.restart_pending, "the coder count still waits for domod to restart");
    assert!(texts(&rt).iter().any(|t| t.starts_with("ANTHROPIC_API_KEY saved. Restart domod to apply")));
}

#[test]
fn the_summon_shortcut_takes_typing_from_a_settings_field_to_the_composer() {
    let (mut rt, _) = opened_at(Category::Vault);
    let field = textbox(&rt, "vault-value:ANTHROPIC_API_KEY");
    click(&mut rt, &field);
    rt.update(|s, _| {
        s.summon_pressed();
    });
    common::settle(&mut rt);
    press(&mut rt, Key::Text("hi".into()));
    assert_eq!(rt.state.page, Page::Chat);
    assert_eq!(rt.state.settings_open, None, "the dialog goes, or it would keep the keys");
    assert_eq!(rt.state.composer.text, "hi");
    assert!(rt.state.settings.key_values.get("ANTHROPIC_API_KEY").is_none_or(|e| e.text.is_empty()), "the key field got none of it");
}

#[test]
fn switching_repo_delivery_to_github_pr_marks_draft_dirty_and_saves_pr_mode() {
    let (mut rt, api) = opened_at(Category::Repositories);
    let site = rt.state.settings.draft.as_ref().unwrap().repos[1].id;
    common::scroll_to(&mut rt, &format!("repo-delivery:{site}"));
    click(&mut rt, &format!("repo-delivery:{site}/segment1"));
    assert!(rt.state.settings.dirty());

    click(&mut rt, "settings-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    assert_eq!(body.unwrap()["repos"]["site"]["delivery"], "pr");

    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "repos.site.delivery", "message": "local or pr" }] }))));
    assert!(rt.find(&format!("error:repo:{site}:delivery")).is_some());
}
