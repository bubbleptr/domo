use std::sync::Arc;

use domo::api::SocketApi;
use domo::domod;
use domo::link::Link;
use domo::ui::{Daemon, Ui};
use rune::prefs::Prefs;
use rune::{MenuItem, Tx};

const FRAME: &str = "main";

fn main() {
    rune_mac::launch();
    let sock = domo::socket_path();
    let home = domod::home();
    // From `--domod-root`/`--bun` or the build (scripts/build-app.sh): the app starts domod when none answers.
    let managed = domod::managed(rune::tooling::extra_args(), domod::BAKED);
    // A frame remembered from the narrower one-column window would squeeze the sidebar; keep at least the minimum.
    let size = rune_mac::saved_size(FRAME).map_or(domo::SIZE, |(w, h)| (w.max(domo::MIN_SIZE.0), h.max(domo::MIN_SIZE.1)));
    let spec = rune::AppSpec {
        size,
        poll: Some(poll),
        ..domo::spec()
    };
    let mut app = rune::App::new(spec)
        .chrome(domo::WINDOW_CHROME)
        .compositor(domo::fx::DomoCompositor::new())
        .on_focus(|s: &mut Ui, focused, _| {
            s.summon.focused = focused;
            if let Some(link) = &s.link {
                link.set_focused(focused);
            }
        })
        .menu_item(MenuItem::new("Open domod log", open_log).menu("Domod"));
    if managed.is_some() {
        app = app.menu_item(MenuItem::new("Restart domod", restart).menu("Domod"));
    }
    // Headless renders (`--snap`, `--tree`, scripts) draw scenes; only a window talks to domod.
    if !rune::tooling::is_headless() {
        let handle = app.handle();
        app = app.init(move || {
            let errors = handle.clone();
            let report: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |e| errors.update(move |s: &mut Ui, _| s.error = Some(e)));
            if let Some(m) = managed.clone() {
                let (sock, home, report) = (sock.clone(), home.clone(), report.clone());
                // Probing the socket can take a moment; the events thread connects once domod is up.
                std::thread::spawn(move || {
                    if let Err(e) = domod::ensure(&m, &sock, &home) {
                        report(format!("starting domod: {e}"));
                    }
                });
            }
            let api_report = report.clone();
            let updates = handle.clone();
            let update: domo::api::Update = Arc::new(move |f| updates.update(move |s: &mut Ui, tx| f(s, tx)));
            let api = SocketApi::new(sock.clone(), move |e| api_report(e), update);
            let mut ui = Ui::with_prefs(Arc::new(api), sock.display().to_string(), Prefs::open(domo::prefs::APP_ID));
            ui.daemon = Some(Daemon { managed, sock: sock.clone(), home, report });
            ui.link = Some(Link::spawn(sock, handle));
            ui
        });
        // A click on a notification comes from any thread; the window comes forward on the main one.
        let clicks = app.handle();
        rune_mac::notify::on_click(move |_| {
            clicks.update(|s: &mut Ui, _| {
                s.notification_clicked();
                rune_mac::notify::bring_to_front();
            })
        });
        // Registering needs the running app; a queued update runs once it is.
        let summon = app.handle();
        app.handle().update(move |s: &mut Ui, _| s.start_summon(summon));
    }
    app.run();
}

/// Has AppKit save the window frame and restore it next launch, once the window exists, and keeps the sidebar.
fn poll(s: &mut Ui, clock: f64, tx: &mut Tx) -> bool {
    if !s.frame_remembered {
        s.frame_remembered = rune_mac::remember_frame(FRAME);
    }
    s.remember_sidebar();
    let thought = s.poll_thinking();
    // Scenes' scripted domod events (none in a window talking to domod).
    let demo = s.poll_demo(clock, tx);
    s.poll_schedules(tx) | s.poll_notice(tx) | thought | demo
}

fn open_log(s: &mut Ui, _: &mut Tx) {
    if let Some(d) = &s.daemon
        && let Err(e) = domod::open_log(&d.home)
    {
        s.error = Some(e);
    }
}

fn restart(s: &mut Ui, _: &mut Tx) {
    s.restart_domod();
}
