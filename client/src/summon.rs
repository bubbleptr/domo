//! The shortcut that summons the window from any app with the composer ready, and hides it again when pressed in
//! Domo (spec §5.2). Rune registers it with the desktop (Carbon on macOS: no Accessibility permission).

use rune::{AppHandle, Shortcut, ShortcutError, ShortcutId, Tx};
use rune_kit::{ShortcutRecorderState, shortcut_error_message};

use crate::prefs;
use crate::ui::{Page, Ui};

pub struct Summon {
    pub enabled: bool,
    pub recorder: ShortcutRecorderState,
    /// Why the shortcut couldn't be registered (another app holds it, say), until a change succeeds.
    pub problem: Option<String>,
    /// Whether the window has keyboard focus (`App::on_focus`).
    pub focused: bool,
    /// The running app's; none headless, where nothing is registered.
    handle: Option<AppHandle<Ui>>,
    registration: Option<ShortcutId>,
}

impl Summon {
    pub fn new(set: prefs::Summon) -> Summon {
        Summon { enabled: set.enabled, recorder: ShortcutRecorderState::new(set.shortcut), problem: None, focused: false, handle: None, registration: None }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Press {
    Show,
    Hide,
}

impl Ui {
    /// The shortcut was pressed: a focused window hides, any other comes forward on Chat with the composer focused.
    /// None while the recorder captures a chord, which may be this one (the desktop takes it first).
    pub fn summon_pressed(&mut self) -> Option<Press> {
        if self.summon.recorder.is_recording() {
            return None;
        }
        let press = if self.summon.focused {
            // A hidden window's blur may come late or not at all; the next press must still show it.
            self.summon.focused = false;
            Press::Hide
        } else {
            self.page = Page::Chat;
            self.close_settings();
            self.composer.focused = true;
            Press::Show
        };
        if let Some(handle) = &self.summon.handle {
            match press {
                Press::Show => handle.open(),
                Press::Hide => handle.hide(),
            }
        }
        Some(press)
    }

    /// Takes the running app's handle and registers the shortcut as set. A refusal shows in Settings → General.
    pub fn start_summon(&mut self, handle: AppHandle<Ui>) {
        self.summon.handle = Some(handle);
        if !self.summon.enabled {
            return;
        }
        let chord = self.summon.recorder.shortcut().cloned();
        if let Err(e) = self.register_summon(chord.as_ref()) {
            self.summon.recorder.mark_unregistered();
            self.summon.problem = Some(shortcut_error_message(&e, chord.as_ref()));
        }
    }

    /// The recorder's `on_change`: the new chord (or none) takes over at once and is kept.
    pub fn change_summon(&mut self, next: Option<&Shortcut>) -> Result<(), ShortcutError> {
        self.register_summon(next)?;
        self.summon.problem = None;
        self.save_summon(next.cloned());
        Ok(())
    }

    /// The switch: off gives the chord up (and keeps it for turning back on).
    pub fn toggle_summon(&mut self) {
        let on = !self.summon.enabled;
        let chord = self.summon.recorder.shortcut().cloned();
        match self.register_summon(chord.as_ref().filter(|_| on)) {
            Ok(()) => {
                self.summon.enabled = on;
                self.summon.problem = None;
                self.save_summon(chord);
            }
            Err(e) => self.summon.problem = Some(shortcut_error_message(&e, chord.as_ref())),
        }
    }

    /// Registers `next` before releasing the current registration, so a refused chord leaves the old one working.
    fn register_summon(&mut self, next: Option<&Shortcut>) -> Result<(), ShortcutError> {
        let Some(handle) = &self.summon.handle else { return Ok(()) };
        let new = next
            .map(|chord| {
                handle.register_shortcut(chord.clone(), |s: &mut Ui, _: &mut Tx| {
                    s.summon_pressed();
                })
            })
            .transpose()?;
        if let Some(old) = self.summon.registration
            && let Err(e) = handle.unregister_shortcut(old)
        {
            if let Some(new) = new {
                handle.unregister_shortcut(new)?;
            }
            return Err(e);
        }
        self.summon.registration = new;
        Ok(())
    }

    fn save_summon(&mut self, shortcut: Option<Shortcut>) {
        let set = prefs::Summon { enabled: self.summon.enabled, shortcut };
        if let Err(e) = prefs::save_summon(&mut self.prefs, &set) {
            self.error = Some(e.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ui() -> Ui {
        Ui::new(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into())
    }

    #[test]
    fn pressing_from_another_app_lands_on_the_composer_and_pressing_again_hides() {
        let mut s = ui();
        s.page = Page::Agents;
        s.open_settings();
        assert_eq!(s.summon_pressed(), Some(Press::Show));
        assert_eq!(s.page, Page::Chat, "the composer is on Chat");
        assert_eq!(s.settings_open, None, "not under the Settings dialog");
        assert!(s.composer.focused);

        // The window came forward and took focus; the next press puts it away.
        s.summon.focused = true;
        assert_eq!(s.summon_pressed(), Some(Press::Hide));
        // No blur arrived for the hidden window: the press after still brings it back.
        assert_eq!(s.summon_pressed(), Some(Press::Show));
    }

    #[test]
    fn pressing_the_chord_while_recording_a_new_one_leaves_the_window_be() {
        let mut s = ui();
        s.page = Page::Agents;
        s.summon.focused = true;
        s.summon.recorder.begin();
        assert_eq!(s.summon_pressed(), None, "the desktop takes the chord before the recorder can");
        assert_eq!(s.page, Page::Agents);
    }

    #[test]
    fn the_switch_and_a_new_chord_are_kept_for_next_launch() {
        let mut s = ui();
        let default = s.summon.recorder.shortcut().cloned();
        s.toggle_summon();
        assert_eq!(prefs::summon(&s.prefs), prefs::Summon { enabled: false, shortcut: default }, "off keeps the chord for turning back on");

        let mut s = ui();
        let chord: Shortcut = "ctrl+shift+k".parse().unwrap();
        s.change_summon(Some(&chord)).unwrap();
        assert_eq!(prefs::summon(&s.prefs), prefs::Summon { enabled: true, shortcut: Some(chord) });
    }
}
