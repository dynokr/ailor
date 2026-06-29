// Long-running coprocess. Multi-op JSONL protocol over stdin/stdout, plus
// fire-and-forget push events for app/window/clipboard changes that the
// recorder can't observe directly from Node.
//
// Request shapes:
//   {"op":"ax_at","id":"...","x":<num>,"y":<num>}
//   {"op":"focus","id":"..."}
//
// Response shapes:
//   {"id":"...","ok":true,"role":"...","subrole":"...","title":"...","value":"...","placeholder":"...","is_secure":false}
//   {"id":"...","ok":false,"error":"no_element"|"no_focused"|"timeout"|"bad_request"}
//
// Push shapes:
//   {"push":"app_activated","app":"Chrome","bundle_id":"com.google.Chrome"}
//   {"push":"window_changed","app":"Chrome","window":"Title - Chrome"}
//   {"push":"clipboard_changed","change_count":42,"length":128,"preview":"..."}
//
// Notes:
//   - macOS AX coordinates: top-left origin, same as uiohook-napi screen coords.
//   - Per-attribute messaging timeout is 80ms — single misbehaving app can't
//     stall the whole pipeline; worst-case request ≈ 5 attrs × 80ms.
//   - Window and clipboard pollers run on the main RunLoop alongside the
//     NSWorkspace observer. Stdout writes are serialised via writeQueue so
//     concurrent push events don't interleave.

import Foundation
import ApplicationServices
import AppKit

let writeQueue = DispatchQueue(label: "ailor.ax-helper.write")

func writeMessage(_ obj: [String: Any]) {
    writeQueue.sync {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let s = String(data: data, encoding: .utf8) else { return }
        FileHandle.standardOutput.write(Data((s + "\n").utf8))
    }
}

func attrString(_ el: AXUIElement, _ name: String) -> String {
    var value: AnyObject?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success else { return "" }
    if let s = value as? String { return s }
    if let n = value as? NSNumber { return n.stringValue }
    if let bool = value as? Bool { return bool ? "true" : "false" }
    return ""
}

func summarizeElement(_ el: AXUIElement) -> [String: Any] {
    let role = attrString(el, kAXRoleAttribute as String)
    let subrole = attrString(el, kAXSubroleAttribute as String)
    let title = attrString(el, kAXTitleAttribute as String)
    let valueRaw = attrString(el, kAXValueAttribute as String)
    let placeholder = attrString(el, kAXPlaceholderValueAttribute as String)
    let value = String(valueRaw.prefix(200))
    let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
    return [
        "role": role,
        "subrole": subrole,
        "title": title,
        "value": value,
        "placeholder": placeholder,
        "is_secure": isSecure,
    ]
}

func axErrorString(_ result: AXError) -> String {
    // Distinguish permission denial (kAXErrorAPIDisabled) from "AX worked, no
    // element here" — recorder's health check needs to know the difference
    // between "helper alive but unusable" and "helper alive and ready".
    switch result {
    case .apiDisabled: return "ax_permission_denied"
    case .cannotComplete: return "ax_cannot_complete"
    case .invalidUIElement: return "ax_invalid_element"
    default: return "ax_error_\(result.rawValue)"
    }
}

func handleAxAt(id: String, x: Float, y: Float) {
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, 0.08)
    var element: AXUIElement?
    let result = AXUIElementCopyElementAtPosition(systemWide, x, y, &element)
    if result == .success && element != nil {
        var resp: [String: Any] = ["id": id, "ok": true]
        for (k, v) in summarizeElement(element!) { resp[k] = v }
        writeMessage(resp)
        return
    }
    if result == .success {
        writeMessage(["id": id, "ok": false, "error": "no_element"])
    } else {
        writeMessage(["id": id, "ok": false, "error": axErrorString(result)])
    }
}

func handleFocus(id: String) {
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, 0.08)
    var focusedApp: AnyObject?
    let r1 = AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &focusedApp)
    if r1 != .success {
        let err = r1 == .noValue ? "no_focused_app" : axErrorString(r1)
        writeMessage(["id": id, "ok": false, "error": err])
        return
    }
    let app = focusedApp as! AXUIElement
    var focused: AnyObject?
    let r2 = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focused)
    if r2 != .success {
        let err = r2 == .noValue ? "no_focused" : axErrorString(r2)
        writeMessage(["id": id, "ok": false, "error": err])
        return
    }
    let el = focused as! AXUIElement
    var resp: [String: Any] = ["id": id, "ok": true]
    for (k, v) in summarizeElement(el) { resp[k] = v }
    writeMessage(resp)
}

func handleCapabilityCheck(id: String) {
    // AXIsProcessTrusted returns true iff our PID has been granted
    // Accessibility access. This is the authoritative health probe — a
    // focus query returning "no element" can mean "user has nothing
    // focused" OR "we have no permission to look", which is exactly the
    // ambiguity Codex flagged.
    let trusted = AXIsProcessTrusted()
    if trusted {
        writeMessage(["id": id, "ok": true, "trusted": true])
    } else {
        writeMessage(["id": id, "ok": false, "error": "ax_permission_denied"])
    }
}

func handleCommand(_ line: String) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    let id = (obj["id"] as? String) ?? ""
    let op = (obj["op"] as? String) ?? ""
    switch op {
    case "ax_at":
        guard let x = (obj["x"] as? NSNumber)?.floatValue,
              let y = (obj["y"] as? NSNumber)?.floatValue
        else {
            writeMessage(["id": id, "ok": false, "error": "bad_request"])
            return
        }
        handleAxAt(id: id, x: x, y: y)
    case "focus":
        handleFocus(id: id)
    case "ax_capability_check":
        handleCapabilityCheck(id: id)
    default:
        writeMessage(["id": id, "ok": false, "error": "unknown_op"])
    }
}

// Track the moment of the last frontmost change. The clipboard observer
// uses it to mark pushes as source-uncertain when a copy could plausibly
// have come from an app the user just left.
var lastActivationAt = Date()

// ── App activation push (event-driven) ──────────────────────────────────
NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification,
    object: nil,
    queue: nil
) { notification in
    guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    lastActivationAt = Date()
    let name = app.localizedName ?? "unknown"
    let bundle = app.bundleIdentifier ?? ""
    writeMessage(["push": "app_activated", "app": name, "bundle_id": bundle])
}

if let front = NSWorkspace.shared.frontmostApplication {
    let name = front.localizedName ?? "unknown"
    let bundle = front.bundleIdentifier ?? ""
    writeMessage(["push": "app_activated", "app": name, "bundle_id": bundle])
}

// ── Window-title polling push ───────────────────────────────────────────
// AX has no first-class notification for "frontmost window title changed"
// across apps from another process, so poll. 200ms granularity gives near-
// realtime per-event window attribution. Cost: ~2 AX calls per tick on a
// well-behaved app, each capped at 50ms.
var lastWindowApp = ""
var lastWindowTitle = ""
Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, 0.05)
    var focusedAppObj: AnyObject?
    guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &focusedAppObj) == .success
    else { return }
    let app = focusedAppObj as! AXUIElement
    var pidVal: pid_t = 0
    AXUIElementGetPid(app, &pidVal)
    let running = NSRunningApplication(processIdentifier: pidVal)
    let appName = running?.localizedName ?? ""
    let bundleId = running?.bundleIdentifier ?? ""
    var focusedWinObj: AnyObject?
    let winResult = AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focusedWinObj)
    var title = ""
    if winResult == .success, let win = focusedWinObj {
        var titleObj: AnyObject?
        if AXUIElementCopyAttributeValue(win as! AXUIElement, kAXTitleAttribute as CFString, &titleObj) == .success {
            title = (titleObj as? String) ?? ""
        }
    }
    if appName != lastWindowApp || title != lastWindowTitle {
        lastWindowApp = appName
        lastWindowTitle = title
        writeMessage([
            "push": "window_changed",
            "app": appName,
            "bundle_id": bundleId,
            "window": title,
        ])
    }
}

// ── Clipboard polling push ──────────────────────────────────────────────
// Use NSPasteboard.changeCount as the monotonic change signal — robust
// against equal-length / equal-prefix replacements that a hash-based dedupe
// would miss. Initialise to the current count so the existing clipboard at
// session start is NOT emitted as a change.
//
// Polling is at 100ms so the frontmost-at-detection snapshot is close to
// frontmost-at-change. We attach the snapshot to the push so the recorder
// can make redaction decisions based on the app that was frontmost when
// WE saw the change — not whatever the recorder's cache holds at receipt
// time, which can have shifted between detection and IPC delivery.
// Within this window, the polling tick can't distinguish "user copied THEN
// switched apps" from "user copied AFTER switching". Treat the source as
// uncertain so the recorder defaults to redacting the preview.
let CLIPBOARD_SOURCE_UNCERTAIN_WINDOW_MS: TimeInterval = 0.5

var lastChangeCount = NSPasteboard.general.changeCount
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    let pb = NSPasteboard.general
    let cc = pb.changeCount
    guard cc != lastChangeCount else { return }
    lastChangeCount = cc
    let raw = pb.string(forType: .string) ?? ""
    let preview = String(raw.prefix(200))
    let snapApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? "unknown"
    let snapBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    let timeSinceActivation = Date().timeIntervalSince(lastActivationAt)
    let sourceUncertain = timeSinceActivation < CLIPBOARD_SOURCE_UNCERTAIN_WINDOW_MS
    writeMessage([
        "push": "clipboard_changed",
        "change_count": cc,
        "length": raw.count,
        "preview": preview,
        "app_at_change": snapApp,
        "bundle_id_at_change": snapBundle,
        "source_uncertain": sourceUncertain,
    ])
}

// Read stdin off the main thread so the run loop is free for observers.
DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
        handleCommand(line)
    }
    exit(0)
}

RunLoop.main.run()
