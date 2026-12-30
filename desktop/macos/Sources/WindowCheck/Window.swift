import ApplicationServices
import Foundation

enum ProbeError: Error, Equatable {
    case ax(AXError)
    case invalidAttribute(String)
}

enum WindowResult: Equatable {
    case ready(String)
    case minimized
    case missing
}

func attribute(_ element: AXUIElement, _ key: String) throws -> AnyObject? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, key as CFString, &value)
    switch result {
    case .success: return value
    case .noValue, .attributeUnsupported: return nil
    default: throw ProbeError.ax(result)
    }
}

private func elements(_ value: AnyObject, key: String) throws -> [AXUIElement] {
    guard let list = value as? [AnyObject] else { throw ProbeError.invalidAttribute(key) }
    return try list.map {
        guard CFGetTypeID($0) == AXUIElementGetTypeID() else { throw ProbeError.invalidAttribute(key) }
        return $0 as! AXUIElement
    }
}

func findWindow(_ app: AXUIElement, read: (AXUIElement, String) throws -> AnyObject?) throws -> WindowResult {
    // AXWindows can succeed with an empty list while the main window lives on
    // another Space. The direct references still work without activating it.
    for key in [kAXWindowsAttribute, kAXMainWindowAttribute, kAXFocusedWindowAttribute] {
        guard let value = try read(app, key) else { continue }
        let list = key == kAXWindowsAttribute ? value : [value] as NSArray
        for window in try elements(list, key: key) {
            guard try read(window, kAXRoleAttribute) as? String == kAXWindowRole,
                  try read(window, kAXTitleAttribute) as? String == "Domo" else { continue }
            // The host and a restored panel may share the title. NSH exposes
            // the sidebar IDs as direct children, even when labels are folded.
            guard let children = try read(window, kAXChildrenAttribute) else { continue }
            var missing: Set = ["nav:chat", "nav:tasks", "nav:agents"]
            for child in try elements(children, key: kAXChildrenAttribute) {
                if let id = try read(child, kAXIdentifierAttribute) as? String {
                    missing.remove(id)
                    if missing.isEmpty { break }
                }
            }
            guard missing.isEmpty else { continue }
            if try read(window, kAXMinimizedAttribute) as? Bool == true { return .minimized }
            return .ready(key)
        }
    }
    return .missing
}
