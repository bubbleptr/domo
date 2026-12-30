import ApplicationServices
import XCTest
@testable import WindowCheck

final class WindowCheckTests: XCTestCase {
    // Synthetic handles only. Tests never query another process or require AX access.
    private let app = AXUIElementCreateApplication(getpid())
    private let main = AXUIElementCreateSystemWide()
    private let panel = AXUIElementCreateApplication(1)
    private let controls = [2, 3, 4].map { AXUIElementCreateApplication(pid_t($0)) }

    private func contents(_ element: AXUIElement, _ key: String) -> AnyObject? {
        if element == main || element == panel {
            if key == kAXRoleAttribute { return "AXWindow" as NSString }
            if key == kAXTitleAttribute { return "Domo" as NSString }
            if key == kAXChildrenAttribute && element == main { return controls as NSArray }
        }
        if key == kAXIdentifierAttribute, let i = controls.firstIndex(of: element) {
            return ["nav:chat", "nav:tasks", "nav:agents"][i] as NSString
        }
        return nil
    }

    func testOtherSpaceKeepsMainWindowWhenEnumerationSucceedsButIsEmpty() throws {
        let result = try findWindow(app) { element, key in
            if key == kAXWindowsAttribute { return [] as NSArray }
            if key == kAXMainWindowAttribute { return self.main }
            return self.contents(element, key)
        }
        XCTAssertEqual(result, .ready(kAXMainWindowAttribute))
    }

    func testMinimizedSameTitledPanelCannotMaskTheFocusedWindow() throws {
        let result = try findWindow(app) { element, key in
            if key == kAXWindowsAttribute { return [self.panel] as NSArray }
            if element == self.panel && key == kAXMinimizedAttribute { return true as NSNumber }
            if key == kAXFocusedWindowAttribute { return self.main }
            return self.contents(element, key)
        }
        XCTAssertEqual(result, .ready(kAXFocusedWindowAttribute))
    }

    func testClosedResidentHasNoWindowToInspect() throws {
        let result = try findWindow(app) { _, key in
            if key == kAXWindowsAttribute { return [] as NSArray }
            return nil
        }
        XCTAssertEqual(result, .missing)
    }

    func testMinimizedWindowDoesNotPassAsReady() throws {
        let result = try findWindow(app) { element, key in
            if key == kAXWindowsAttribute { return [self.main] as NSArray }
            if key == kAXMinimizedAttribute { return true as NSNumber }
            return self.contents(element, key)
        }
        XCTAssertEqual(result, .minimized)
    }

    func testPermissionFailureIsNotAnEmptyWindowList() {
        XCTAssertThrowsError(try findWindow(app) { _, _ in throw ProbeError.ax(.apiDisabled) }) {
            XCTAssertEqual($0 as? ProbeError, .ax(.apiDisabled))
        }
    }

    func testMalformedWindowListDoesNotLookLikeAClosedWindow() {
        XCTAssertThrowsError(try findWindow(app) { _, _ in ["invalid"] as NSArray }) {
            XCTAssertEqual($0 as? ProbeError, .invalidAttribute(kAXWindowsAttribute))
        }
    }
}
