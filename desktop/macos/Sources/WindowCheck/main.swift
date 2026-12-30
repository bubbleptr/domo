import AppKit
import ApplicationServices

func fail(_ message: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

guard CommandLine.arguments.count == 2 else { fail("Usage: WindowCheck /path/to/Domo.app", code: 2) }
let target = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
guard let bundle = Bundle(url: target), let id = bundle.bundleIdentifier,
      let executable = bundle.executableURL?.resolvingSymlinksInPath(),
      bundle.url(forResource: "bundle", withExtension: "nshc", subdirectory: "nsh") != nil else {
    fail("Expected an NSH app bundle.", code: 2)
}
guard AXIsProcessTrusted() else { fail("Accessibility access unavailable. Window state unknown.", code: 2) }
// Set the default for this process so child elements have the same timeout.
guard AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1) == .success else {
    fail("Cannot set Accessibility timeout.", code: 2)
}

let deadline = ProcessInfo.processInfo.systemUptime + 10
var reason = "No running instance at the specified path."
var code: Int32 = 1
var selected: NSRunningApplication?
repeat {
    // Launch Services may publish the PID after open returns. Once selected,
    // never follow a replacement process or a staging copy with the same ID.
    if selected == nil {
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: id).filter {
            $0.bundleURL?.resolvingSymlinksInPath().path == target.path &&
            $0.executableURL?.resolvingSymlinksInPath().path == executable.path
        }
        guard running.count <= 1 else { fail("Multiple running instances at that path.", code: 2) }
        selected = running.first
    }
    if let app = selected {
        if app.isTerminated { fail("The selected process exited.") }
        if app.isHidden { fail("The application is hidden.") }
        let process = AXUIElementCreateApplication(app.processIdentifier)
        do {
            switch try findWindow(process, read: attribute) {
            case .ready(let source):
                print("Domo window ready (pid=\(app.processIdentifier), source=\(source)).")
                exit(0)
            case .minimized: fail("The Domo window is minimized.")
            case .missing:
                reason = "Accessibility did not expose a Domo window with Chat, Tasks and Agents."
                code = 1
            }
        } catch ProbeError.ax(let error) {
            reason = "Accessibility error \(error.rawValue). Window state unknown."
            code = 2
            if error != .cannotComplete && error != .invalidUIElement { fail(reason, code: code) }
        } catch {
            fail("Invalid Accessibility response: \(error).", code: 2)
        }
    }
    // Pump AppKit to refresh NSRunningApplication's cached state.
    RunLoop.current.run(until: Date().addingTimeInterval(0.15))
} while ProcessInfo.processInfo.systemUptime < deadline
fail(reason, code: code)
