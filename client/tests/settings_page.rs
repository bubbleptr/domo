//! The Settings dialog against a recorded domod: General, Computer, and Vault categories, how it opens
//! over the page and goes away, what Save sends, where refusals show, and that a key's value only ever leaves
//! in its own request.

mod common;

use common::{click, press, runtime_themed, texts};
use domo::protocol::{ServerEvent, StateSnapshot, TaskPulse, TaskStatus};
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
fn settings_dialog_only_exposes_general_computer_and_vault() {
    let (rt, _) = opened_at(Category::General);
    for cat in ["general", "computer", "vault"] {
        assert!(rt.find(&format!("settings-cat:{cat}")).is_some(), "missing {cat}");
    }
    for removed in ["repositories", "permissions"] {
        assert!(rt.find(&format!("settings-cat:{removed}")).is_none(), "unexpected {removed}");
    }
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
fn save_sends_the_whole_draft_and_shows_refusals_under_their_fields() {
    let (mut rt, api) = opened_at(Category::Computer);
    assert!(rt.find("settings-save").is_none(), "nothing changed, nothing to save");

    rt.update(|s, _| s.settings.field(FieldRef::WorkspacesDir).replace_text("/Users/me/elsewhere"));
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let mut expected = settings_fixture()["config"].clone();
    expected["workspacesDir"] = json!("/Users/me/elsewhere");
    assert_eq!(body, Some(expected), "everything domod sent, with the one edit");

    api.answer(
        &mut rt,
        Ok((400, json!({ "errors": [
            { "path": "workspacesDir", "message": "must be outside ~/.domo" },
            { "path": "rollover.maxTokens", "message": "not editable here" },
            { "path": "coders", "message": "between 1 and 8" }
        ] }))),
    );
    let shown = texts(&rt);
    assert!(rt.find("error:workspacesDir").is_some(), "the message sits under the workspaces field");
    assert!(shown.iter().any(|t| t == "must be outside ~/.domo"));
    assert!(shown.iter().any(|t| t == "rollover.maxTokens: not editable here"), "a path no field shows goes in the banner");
    assert!(shown.iter().any(|t| t == "1 field needs attention on Agents."), "one that is on the other surface is pointed at");
}

#[test]
fn the_experimental_mcp_switch_is_off_by_default_and_saves_with_the_draft() {
    let (mut rt, api) = opened_at(Category::Computer);
    assert!(rt.find("mcp-switch").is_some(), "the switch sits on Computer");
    assert!(rt.find("settings-save").is_none(), "off is what domod sent");

    click(&mut rt, "mcp-switch");
    click(&mut rt, "settings-save");
    let (method, path, body) = api.calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!((method.as_str(), path.as_str()), ("PUT", "/settings"));
    let mut expected = settings_fixture()["config"].clone();
    expected["experimental"] = json!({ "mcp": true });
    assert_eq!(body, Some(expected), "everything domod sent, with the switch on");
}

#[test]
fn the_workspaces_folder_round_trips_and_its_refusal_shows_on_the_field() {
    let (mut rt, api) = opened_at(Category::Computer);
    assert!(texts(&rt).iter().any(|t| t.contains("domo/") && t.contains("agents/<slug>-<hash>/")));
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

/// A restart here can only report a failed launch. Each report counts one actual attempt.
fn manage_domod(rt: &mut Runtime<Ui>) -> std::sync::mpsc::Receiver<String> {
    let (report, attempts) = std::sync::mpsc::channel();
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().to_owned();
    rt.update(move |s, _| {
        s.daemon = Some(domo::ui::Daemon {
            managed: Some(domo::domod::Managed { root: home.clone(), bun: home.join("missing-bun") }),
            sock: home.join("domo.sock"),
            home,
            report: std::sync::Arc::new(move |message| {
                assert!(domo::domod::log_path(directory.path()).is_file());
                let _ = report.send(message);
            }),
        });
    });
    common::settle(rt);
    attempts
}

#[test]
fn the_managed_card_puts_restart_first_and_restarts_immediately_when_idle() {
    let (mut rt, _) = opened_at(Category::Computer);
    assert!(rt.find("restart-domod").is_none());
    common::assert_button(&rt, "open-log", "Open log", true);

    let attempts = manage_domod(&mut rt);
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks: vec![] }));
    let (restart_x, restart_y) = rt.find("restart-domod").unwrap();
    let (log_x, log_y) = rt.find("open-log").unwrap();
    assert!(restart_x < log_x);
    assert_eq!(restart_y, log_y);
    click(&mut rt, "restart-domod");
    assert!(texts(&rt).iter().any(|t| t == "Restarting domod…"));
    assert!(attempts.recv_timeout(std::time::Duration::from_secs(5)).unwrap().contains("starting domod"));
}

#[test]
fn a_scheduled_restart_waits_for_the_last_task_in_an_event_or_snapshot() {
    for snapshot in [false, true] {
        let (mut rt, _) = opened_at(Category::Computer);
        let attempts = manage_domod(&mut rt);
        assert!(rt.state.model.tasks_running());
        click(&mut rt, "restart-domod");
        common::assert_button(&rt, "restart-domod", "Restart", false);
        assert!(texts(&rt).iter().any(|t| t.contains("will restart automatically when they finish")));
        click(&mut rt, "restart-domod");
        if snapshot {
            click(&mut rt, "restart-scheduled/top/close");
        }
        press(&mut rt, Key::Escape);

        let mut state: StateSnapshot = serde_json::from_str(domo::ui::FIXTURE).unwrap();
        state.tasks.truncate(1);
        state.tasks[0].status = TaskStatus::InReview;
        // submit_for_review publishes the card before the worker finishes its run.
        for pulse in [
            Some(TaskPulse { queued_on: Some("coder-1".into()), ..Default::default() }),
            Some(TaskPulse { run_started_at: Some(10.0), ..Default::default() }),
            Some(TaskPulse { running_on: Some("coder-1".into()), ..Default::default() }),
            None,
        ] {
            let busy = pulse.is_some();
            state.tasks[0].pulse = Some(pulse.unwrap_or_default());
            if snapshot {
                let state = state.clone();
                rt.update(move |s, _| s.load(state));
            } else {
                let tasks = state.tasks.clone();
                rt.update(move |s, tx| s.receive(ServerEvent::Tasks { tasks }, tx));
            }
            if busy {
                assert!(rt.state.settings.restart_scheduled);
                assert!(attempts.try_recv().is_err());
            }
        }
        assert!(!rt.state.settings.restart_scheduled);
        common::settle(&mut rt);
        assert!(texts(&rt).iter().any(|t| t == "Restarting domod…"));
        assert!(rt.find("restart-scheduled").is_none());
        rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks: vec![] }));
        drop(rt);
        assert_eq!(attempts.iter().count(), 1);
    }
}

#[test]
fn the_scheduled_restart_toast_persists_and_can_cancel_without_a_settings_write() {
    let (mut rt, _) = opened_at(Category::Computer);
    let attempts = manage_domod(&mut rt);
    click(&mut rt, "restart-domod");
    press(&mut rt, Key::Escape);
    rt.update(|s, tx| { s.poll_notice_at(now_ms() + 60_000.0, tx); });
    common::settle(&mut rt);
    let toast = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("restart-scheduled")).unwrap();
    assert!(toast.path.contains("toast-region/"));
    assert_eq!((toast.role, toast.label.as_deref()), ("status", Some("Restart scheduled")));
    assert!(texts(&rt).iter().any(|t| t.contains("will restart automatically when they finish")));
    click(&mut rt, "cancel-toast-restart");
    assert!(!rt.state.settings.restart_scheduled);
    assert!(rt.find("restart-scheduled").is_none());
    click(&mut rt, "page-settings");
    common::assert_button(&rt, "restart-domod", "Restart", true);
    assert!(rt.find("cancel-card-restart").is_none());
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks: vec![] }));
    drop(rt);
    assert_eq!(attempts.iter().count(), 0);
}

#[test]
fn restarting_from_the_down_toast_consumes_a_scheduled_restart_immediately() {
    let (mut rt, _) = opened_at(Category::Computer);
    let attempts = manage_domod(&mut rt);
    click(&mut rt, "restart-domod");
    press(&mut rt, Key::Escape);
    rt.update(|s, _| s.conn = domo::ui::Conn::Down);
    common::settle(&mut rt);
    click(&mut rt, "restart-domod");
    assert!(rt.state.model.tasks_running());
    assert!(!rt.state.settings.restart_scheduled);
    assert!(attempts.recv_timeout(std::time::Duration::from_secs(5)).is_ok());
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
    rt.update(|s, _| s.settings.choose_provider(0, "google"));
    common::settle(&mut rt);
    assert_eq!(label(&rt, "vault-status:GEMINI_API_KEY").as_deref(), Some("Missing"));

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
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved") && texts(&rt).iter().any(|t| t == "Restart domod to apply."));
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
    click(&mut rt, "settings-cat:computer");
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
fn errors_below_the_fold_are_announced_at_the_top() {
    let (mut rt, api) = opened_at(Category::Computer);
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "workspacesDir", "message": "must be outside ~/.domo" }] }))));
    assert!(texts(&rt).iter().any(|t| t == "1 field needs attention below."));
    click(&mut rt, "settings-cat:general");
    assert!(texts(&rt).iter().any(|t| t == "1 field needs attention in Computer."), "from another category");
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
    let (mut rt, api) = opened_at(Category::Computer);
    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(!rt.state.settings.dirty());
    assert!(rt.find("settings-save").is_none(), "nothing left to save");
    assert!(texts(&rt).iter().any(|t| t == "Saved") && texts(&rt).iter().any(|t| t == "Restart domod to apply."), "this window doesn't manage domod");
}

#[test]
fn a_change_domod_applied_at_once_says_saved_and_asks_for_no_restart() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "Saved"));
    assert!(rt.find("restart-now").is_none());
    // The save's reload of what domod now has.
    api.answer(&mut rt, Ok((200, settings_fixture())));

    save_anthropic_key(&mut rt);
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(texts(&rt).iter().any(|t| t == "ANTHROPIC_API_KEY saved"));
}

#[test]
fn the_card_can_cancel_after_toast_dismissal_and_restore_the_settings_reminder() {
    let (mut rt, api) = opened_at(Category::Computer);
    let attempts = manage_domod(&mut rt);
    assert!(rt.state.model.tasks_running(), "the fixture has work in flight");
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(texts(&rt).iter().any(|t| t == "Restart domod to apply; the running tasks stop with it."));
    click(&mut rt, "restart-domod");
    assert!(rt.find("restart-now").is_none());
    click(&mut rt, "restart-scheduled/top/close");
    assert!(rt.find("restart-scheduled").is_none());
    assert!(rt.find("settings-notice").is_none());
    assert!(texts(&rt).iter().any(|t| t.contains("will restart automatically when they finish")));
    assert!(rt.state.settings.restart_scheduled);
    click(&mut rt, "cancel-card-restart");
    assert!(!rt.state.settings.restart_scheduled);
    assert!(rt.state.settings.restart_pending);
    assert!(rt.find("restart-now").is_some());
    assert!(texts(&rt).iter().any(|t| t == "Restart domod to apply; the running tasks stop with it."));
    common::assert_button(&rt, "restart-domod", "Restart", true);
    assert!(rt.find("cancel-card-restart").is_none());
    click(&mut rt, "restart-domod");
    assert!(rt.find("restart-scheduled").is_some(), "a new request shows its toast again");
    click(&mut rt, "cancel-card-restart");
    rt.update(|s, _| s.apply(ServerEvent::Tasks { tasks: vec![] }));
    drop(rt);
    assert_eq!(attempts.iter().count(), 0);
}

#[test]
fn a_restart_still_owed_stays_offered_after_a_change_that_applied_at_once() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    assert!(rt.state.settings.restart_pending);
    // The save's reload of what domod now has.
    api.answer(&mut rt, Ok((200, settings_fixture())));

    save_anthropic_key(&mut rt);
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(rt.state.settings.restart_pending, "the coder count still waits for domod to restart");
    assert!(texts(&rt).iter().any(|t| t.starts_with("Restart domod to apply")));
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
fn text_fields_take_typing_alike_on_every_preset() {
    for preset in [domo::design::ThemePreset::Monochrome, domo::design::ThemePreset::Aqua] {
        let (mut rt, _) = opened_at(Category::Computer);
        rt.update(move |s, _| s.theme = preset);
        common::settle(&mut rt);
        let field = textbox(&rt, "workspacesDir");
        let theme = domo::design::Theme::for_preset(false, preset);
        // Aqua's field is the reference's white well; other presets keep their base surface.
        let well = if preset == domo::design::ThemePreset::Aqua { rune::Color::WHITE } else { theme.kit.c.bg_base };
        let box_fill = rt.elements().into_iter().find(|e| e.path == field).map(|e| e.fill);
        assert_eq!(box_fill, Some(well), "{preset:?}");
        click(&mut rt, &field);
        press(&mut rt, Key::Command('a'));
        press(&mut rt, Key::Text("/Users/me/elsewhere".into()));
        assert_eq!(rt.state.settings.get(FieldRef::WorkspacesDir).text, "/Users/me/elsewhere", "{preset:?}");
    }
}

const PRESETS: [domo::design::ThemePreset; 2] = [domo::design::ThemePreset::Monochrome, domo::design::ThemePreset::Aqua];

fn themed_at(category: Category, preset: domo::design::ThemePreset) -> (Runtime<Ui>, std::sync::Arc<common::Recorder>) {
    let (mut rt, api) = opened_at(category);
    rt.update(move |s, _| s.theme = preset);
    common::settle(&mut rt);
    (rt, api)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as f64
}

#[test]
fn what_a_write_did_reports_in_a_toast_that_closes() {
    for preset in PRESETS {
        let (mut rt, api) = themed_at(Category::Computer, preset);
        rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Tasks { tasks: vec![] }));
        rt.update(|s, _| s.add_teammate());
        common::settle(&mut rt);
        click(&mut rt, "settings-save");
        api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
        let toast = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("settings-notice")).expect("a toast says what the save did");
        assert_eq!((toast.role, toast.label.as_deref()), ("status", Some("Saved")), "{preset:?}");
        assert!(texts(&rt).iter().any(|t| t == "Restart domod to apply."), "{preset:?}");
        assert!(rt.find("settings-banner").is_none(), "{preset:?}: the dialog keeps no line for it");
        click(&mut rt, "settings-notice/top/close");
        assert!(rt.state.settings.notice.is_none(), "{preset:?}");
        assert!(rt.find("settings-notice").is_none(), "{preset:?}");

        // A refusal no field shows is a toast of its own.
        api.answer(&mut rt, Ok((200, settings_fixture())));
        rt.update(|s, _| s.add_teammate());
        common::settle(&mut rt);
        click(&mut rt, "settings-save");
        api.answer(&mut rt, Ok((400, json!({ "errors": [{ "path": "rollover.maxTokens", "message": "not editable here" }] }))));
        let toast = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("settings-error")).expect("an error toast");
        assert_eq!((toast.role, toast.label.as_deref()), ("status", Some("Couldn't save")), "{preset:?}");
        assert!(texts(&rt).iter().any(|t| t == "rollover.maxTokens: not editable here"), "{preset:?}");
        click(&mut rt, "settings-error/top/close");
        assert!(rt.state.settings.banner.is_empty(), "{preset:?}");
    }
}

#[test]
fn a_plain_saved_toast_leaves_by_itself_and_a_restart_reminder_stays() {
    let (mut rt, api) = opened_at(Category::Vault);
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": false }))));
    assert!(rt.state.settings.notice.is_some());
    rt.update(|s, tx| {
        s.poll_notice_at(now_ms() + 1_000.0, tx);
    });
    assert!(rt.state.settings.notice.is_some(), "not before its time");
    let later = now_ms() + 10_000.0;
    rt.update(move |s, tx| {
        s.poll_notice_at(later, tx);
    });
    assert!(rt.state.settings.notice.is_none(), "a plain Saved goes on its own");

    api.answer(&mut rt, Ok((200, settings_fixture())));
    rt.update(|s, _| s.add_teammate());
    common::settle(&mut rt);
    click(&mut rt, "settings-save");
    api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
    let later = now_ms() + 10_000.0;
    rt.update(move |s, tx| {
        s.poll_notice_at(later, tx);
    });
    assert!(rt.state.settings.notice.is_some(), "what still needs doing stays until it's closed");
}

#[test]
fn restart_now_in_the_toast_restarts_and_the_toast_then_leaves_on_every_preset() {
    for preset in PRESETS {
        let (mut rt, api) = themed_at(Category::Computer, preset);
        let _attempts = manage_domod(&mut rt);
        rt.update(|s, _| s.add_teammate());
        common::settle(&mut rt);
        click(&mut rt, "settings-save");
        api.answer(&mut rt, Ok((200, json!({ "ok": true, "restartRequired": true }))));
        assert!(rt.state.settings.restart_pending, "{preset:?}: the fixture's running tasks hold the restart");
        assert!(rt.state.settings.notice_until.is_none(), "{preset:?}: owed, so it stays");
        let button = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("restart-now")).expect("Restart now");
        assert!(button.path.contains("toast-region/settings-notice/actions/"), "{preset:?}: in the toast, at {}", button.path);
        click(&mut rt, &button.path);
        assert_eq!(rt.state.settings.notice.as_ref().and_then(|n| n.detail.as_deref()), Some("Restarting domod…"), "{preset:?}");
        assert!(rt.state.settings.notice_until.is_some(), "{preset:?}: nothing left to do, so it goes by itself");
        assert!(rt.find("restart-now").is_none(), "{preset:?}: offered once");
    }
}

/// Under every preset Settings is the same window: a `dialog` named Settings, its title shown once, Save and Close in
/// its header.
#[test]
fn the_settings_window_keeps_its_parts_on_every_preset() {
    for preset in PRESETS {
        let (mut rt, _) = themed_at(Category::Computer, preset);
        rt.update(|s, _| s.add_teammate());
        common::settle(&mut rt);
        let dialog = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("settings-dialog")).expect("the window");
        assert_eq!((dialog.role, dialog.label.as_deref()), ("dialog", Some("Settings")), "{preset:?}");
        let titles: Vec<_> = rt.elements().into_iter().filter(|e| e.path.contains("settings-header/") && e.key.as_deref() == Some("title")).collect();
        assert_eq!(titles.len(), 1, "{preset:?}: one title");
        assert_eq!(titles[0].text.as_deref(), Some("Settings"), "{preset:?}");
        for key in ["settings-save", "settings-close"] {
            assert!(rt.elements().iter().any(|e| e.path.contains("settings-header/") && e.key.as_deref() == Some(key)), "{preset:?}: {key}");
        }
    }
}
