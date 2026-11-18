use std::sync::Arc;

use domo::api::SocketApi;
use domo::link::Link;
use domo::ui::Ui;

fn main() {
    let sock = domo::socket_path();
    let mut app = rune::App::new(domo::spec()).on_focus(|s: &mut Ui, focused, _| {
        if let Some(link) = &s.link {
            link.set_focused(focused);
        }
    });
    // Headless renders (`--snap`, `--tree`, scripts) draw scenes; only a window talks to domod.
    if !rune::tooling::is_headless() {
        let handle = app.handle();
        app = app.init(move || {
            let errors = handle.clone();
            let api = SocketApi::new(sock.clone(), move |e| errors.update(move |s: &mut Ui, _| s.error = Some(e)));
            let mut ui = Ui::new(Arc::new(api), sock.display().to_string());
            ui.link = Some(Link::spawn(sock, handle));
            ui
        });
    }
    app.run();
}
