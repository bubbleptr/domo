//! The window's own preferences, kept on this Mac rather than in domod's config: the sidebar's width and whether it
//! shows, the shortcut that summons the window from any app, and which Return sends a message. A `rune::prefs` file,
//! `~/Library/Application Support/dev.domo.app/prefs.json`.

use rune::Shortcut;
use rune::prefs::Prefs;
use rune_kit::shell::PaneState;
use serde::{Deserialize, Serialize};

/// Domo.app's bundle id (`scripts/build-app.sh`).
pub const APP_ID: &str = "dev.domo.app";

/// ⌃⌥⌘D: three modifiers keep it clear of the input-source switches (⌃Space, ⌃⌥Space), launchers on ⌥Space and
/// ⌘Space, and the Dock's ⌥⌘D.
pub const DEFAULT_SUMMON: &str = "ctrl+alt+super+d";

const SIDEBAR: &str = "sidebar";
const SUMMON: &str = "summon";
const SEND_KEY: &str = "sendKey";
const THEME: &str = "theme";
const TASKS_VIEW: &str = "tasksView";
const DISMISSED: &str = "dismissedTasks";

/// How the Tasks page lays its tasks out: four lifecycle columns, or one list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TasksView {
    #[default]
    Board,
    List,
}

pub fn tasks_view(prefs: &Prefs) -> TasksView {
    prefs.get(TASKS_VIEW).unwrap_or_default()
}

/// Failed task alerts dismissed from Inbox.
pub fn dismissed(prefs: &Prefs) -> std::collections::HashSet<String> {
    prefs.get(DISMISSED).unwrap_or_default()
}

pub fn theme(prefs: &Prefs) -> crate::design::ThemePreset {
    prefs.get(THEME).unwrap_or_default()
}

/// What sends the composer's message: Return (Shift+Return breaks the line), or ⌘Return (Return breaks it).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SendKey {
    #[default]
    Enter,
    CommandEnter,
}

pub fn send_key(prefs: &Prefs) -> SendKey {
    prefs.get(SEND_KEY).unwrap_or_default()
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sidebar {
    pub open: bool,
    pub width: f32,
}

impl Sidebar {
    pub fn of(pane: &PaneState) -> Sidebar {
        Sidebar { open: pane.is_open(), width: pane.width() }
    }
}

/// The sidebar as it was left, else open at its default width.
pub fn sidebar(prefs: &Prefs) -> PaneState {
    let pane = PaneState::new(200.0).range(160.0, 320.0);
    match prefs.get::<Sidebar>(SIDEBAR) {
        Some(Sidebar { open: true, width }) => pane.with_width(width),
        Some(Sidebar { open: false, width }) => pane.with_width(width).collapsed(),
        None => pane,
    }
}

pub fn save_sidebar(prefs: &mut Prefs, sidebar: Sidebar) -> Result<(), rune::prefs::PrefsError> {
    prefs.set(SIDEBAR, &sidebar)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Summon {
    pub enabled: bool,
    /// None once the user cleared it in the recorder.
    pub shortcut: Option<Shortcut>,
}

/// The summon shortcut as set, else on at the default.
pub fn summon(prefs: &Prefs) -> Summon {
    let default = || DEFAULT_SUMMON.parse().ok();
    match prefs.get::<Stored>(SUMMON) {
        Some(s) => Summon { enabled: s.enabled, shortcut: s.shortcut.and_then(|chord| chord.parse().ok().or_else(default)) },
        None => Summon { enabled: true, shortcut: default() },
    }
}

pub fn save_summon(prefs: &mut Prefs, summon: &Summon) -> Result<(), rune::prefs::PrefsError> {
    prefs.set(SUMMON, &Stored { enabled: summon.enabled, shortcut: summon.shortcut.as_ref().map(Shortcut::to_string) })
}

/// The chord as its canonical name (`ctrl+alt+super+d`), not the keycaps of the layout it was recorded on.
#[derive(Serialize, Deserialize)]
struct Stored {
    enabled: bool,
    shortcut: Option<String>,
}

impl crate::ui::Ui {
    pub fn set_send_key(&mut self, key: SendKey) {
        self.send_key = key;
        if let Err(e) = self.prefs.set(SEND_KEY, &key) {
            self.error = Some(e.to_string());
        }
    }

    pub fn set_tasks_view(&mut self, view: TasksView) {
        self.tasks_view = view;
        if let Err(e) = self.prefs.set(TASKS_VIEW, &view) {
            self.error = Some(e.to_string());
        }
    }

    /// Dismisses a failed task alert from Inbox, for good.
    pub fn dismiss_task(&mut self, id: &str) {
        self.dismissed.insert(id.to_owned());
        if let Err(e) = self.prefs.set(DISMISSED, &self.dismissed) {
            self.error = Some(e.to_string());
        }
    }

    pub fn set_theme(&mut self, preset: crate::design::ThemePreset) {
        self.theme = preset;
        if let Err(e) = self.prefs.set(THEME, &preset) {
            self.error = Some(e.to_string());
        }
    }

    /// Saves the sidebar once it settles after a change, so a drag writes once, as it ends. From `poll`.
    pub fn remember_sidebar(&mut self) {
        let now = Sidebar::of(&self.sidebar);
        if self.sidebar.is_resizing() || now == self.saved_sidebar {
            return;
        }
        self.saved_sidebar = now;
        if let Err(e) = save_sidebar(&mut self.prefs, now) {
            self.error = Some(e.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A prefs file of its own under the temp dir, gone when the test ends.
    struct File(std::path::PathBuf);
    impl File {
        fn new(name: &str) -> File {
            let dir = std::env::temp_dir().join(format!("domo-prefs-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            File(dir)
        }
        fn path(&self) -> std::path::PathBuf {
            self.0.join("prefs.json")
        }
        fn write(&self, json: &str) {
            std::fs::create_dir_all(&self.0).unwrap();
            std::fs::write(self.path(), json).unwrap();
        }
    }
    impl Drop for File {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_collapsed_resized_sidebar_survives_a_relaunch() {
        let file = File::new("sidebar");
        let mut pane = sidebar(&Prefs::at(file.path()));
        pane.set_width(250.0);
        pane.toggle();
        save_sidebar(&mut Prefs::at(file.path()), Sidebar::of(&pane)).unwrap();

        let again = sidebar(&Prefs::at(file.path()));
        assert!(!again.is_open());
        assert_eq!(again.width(), 250.0);
        assert_eq!(again.default_width(), sidebar(&Prefs::memory()).default_width(), "double-clicking the edge still resets to the default");
    }

    #[test]
    fn the_window_saves_its_sidebar_when_it_changes() {
        let file = File::new("window");
        let mut ui = crate::ui::Ui::with_prefs(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into(), Prefs::at(file.path()));
        ui.remember_sidebar();
        assert!(!file.path().exists(), "nothing changed, nothing written");
        ui.sidebar.toggle();
        ui.remember_sidebar();
        assert!(!sidebar(&Prefs::at(file.path())).is_open());
    }

    #[test]
    fn a_missing_odd_or_corrupt_sidebar_pref_opens_the_default_and_widths_stay_in_range() {
        let fresh = sidebar(&Prefs::memory());
        assert!(fresh.is_open());

        let file = File::new("sidebar-odd");
        file.write(r#"{ "sidebar": "wide" }"#);
        assert_eq!(Sidebar::of(&sidebar(&Prefs::at(file.path()))), Sidebar::of(&fresh), "another version's value");
        file.write("{ not json");
        assert_eq!(Sidebar::of(&sidebar(&Prefs::at(file.path()))), Sidebar::of(&fresh), "a corrupt file");

        file.write(r#"{ "sidebar": { "open": true, "width": 5000 } }"#);
        assert_eq!(sidebar(&Prefs::at(file.path())).width(), fresh.max_width());
        file.write(r#"{ "sidebar": { "open": true, "width": 3 } }"#);
        assert_eq!(sidebar(&Prefs::at(file.path())).width(), fresh.min_width());
    }

    #[test]
    fn the_summon_shortcut_defaults_on_and_round_trips_off_cleared_or_rebound() {
        let default = summon(&Prefs::memory());
        assert!(default.enabled);
        assert_eq!(default.shortcut, Some(DEFAULT_SUMMON.parse().unwrap()));

        let file = File::new("summon");
        for set in [
            Summon { enabled: false, shortcut: Some("ctrl+shift+k".parse().unwrap()) },
            Summon { enabled: true, shortcut: None },
        ] {
            save_summon(&mut Prefs::at(file.path()), &set).unwrap();
            assert_eq!(summon(&Prefs::at(file.path())), set);
        }
    }

    #[test]
    fn the_send_key_survives_a_relaunch_and_an_unknown_one_means_return() {
        let file = File::new("send-key");
        let mut ui = crate::ui::Ui::with_prefs(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into(), Prefs::at(file.path()));
        assert_eq!(ui.send_key, SendKey::Enter);
        ui.set_send_key(SendKey::CommandEnter);
        assert_eq!(send_key(&Prefs::at(file.path())), SendKey::CommandEnter);
        file.write(r#"{ "sendKey": "shiftEnter" }"#);
        assert_eq!(send_key(&Prefs::at(file.path())), SendKey::Enter);
    }

    #[test]
    fn an_unreadable_summon_pref_falls_back_to_the_default_chord() {
        let file = File::new("summon-odd");
        file.write(r#"{ "summon": { "enabled": false, "shortcut": "hyper+nonsense" } }"#);
        let s = summon(&Prefs::at(file.path()));
        assert_eq!(s, Summon { enabled: false, shortcut: Some(DEFAULT_SUMMON.parse().unwrap()) }, "the switch is kept, the chord isn't");
        file.write(r#"{ "summon": 7 }"#);
        assert_eq!(summon(&Prefs::at(file.path())), summon(&Prefs::memory()));
    }

    #[test]
    fn the_theme_preset_survives_a_relaunch_and_legacy_or_unknown_values_use_default() {
        use crate::design::ThemePreset;
        let file = File::new("theme");
        let mut ui = crate::ui::Ui::with_prefs(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into(), Prefs::at(file.path()));
        assert_eq!(ui.theme, ThemePreset::Default);
        ui.set_theme(ThemePreset::PixelGlow);
        assert_eq!(theme(&Prefs::at(file.path())), ThemePreset::PixelGlow);
        ui.set_theme(ThemePreset::Aqua);
        assert_eq!(theme(&Prefs::at(file.path())), ThemePreset::Aqua);
        ui.set_theme(ThemePreset::Default);
        assert_eq!(Prefs::at(file.path()).get::<String>(THEME).as_deref(), Some("default"));
        for old in ["monochrome", "warmPaper"] {
            file.write(&format!(r#"{{ "theme": "{old}" }}"#));
            assert_eq!(Prefs::at(file.path()).get::<ThemePreset>(THEME), Some(ThemePreset::Default));
        }
        for unknown in ["swiss", "neonCyber"] {
            file.write(&format!(r#"{{ "theme": "{unknown}" }}"#));
            assert_eq!(theme(&Prefs::at(file.path())), ThemePreset::Default);
        }
    }
}
