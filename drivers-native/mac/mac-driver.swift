import Cocoa
import ApplicationServices
import CoreGraphics
import CoreML
import Speech
import Vision
import ScreenCaptureKit
import EventKit

// Intovo v3 High-Precision Semantic + Zero-Flicker Vision Native Driver (macOS)
// Capabilities:
// 1. Stateful @u1..@uN AXUIElement handle cache with per-app IPC timeout isolation (0.35s) & deep container piercing
// 2. Menu bar, context menu (AXMenu), sheet & dialog inspection + AXShowMenu / AXConfirm / AXPress / AXSetValue
// 3. Zero-flicker native display screenshot excluding Intovo process (ScreenCaptureKit) + Apple Vision OCR
// 4. Safe full-keyboard combo mapping (never silently defaults unknown keys to Enter!) + modifier-aware clicks/drags
// 5. Coordinate-to-AX hit-testing (element-at) for pre-click safety guard & elastic window-relative macro replay

let parentProcessPid: pid_t = getppid()

struct IndexedElement {
    let refId: String
    let appName: String
    let role: String
    let label: String
    let value: String
    let x: Int
    let y: Int
    let w: Int
    let h: Int
    let axElement: AXUIElement
}

// Daemon-level stateful cache so @uN references stay bound to the exact element inspected by the agent
var cachedElementsByRef: [String: IndexedElement] = [:]
var cachedElementsList: [IndexedElement] = []

func isSelfApp(_ app: NSRunningApplication) -> Bool {
    if app.processIdentifier == parentProcessPid || app.processIdentifier == ProcessInfo.processInfo.processIdentifier {
        return true
    }
    let name = (app.localizedName ?? "").lowercased()
    let bid = (app.bundleIdentifier ?? "").lowercased()
    if name.contains("intovo") || name.contains("petpilot") || bid.contains("petpilot") {
        return true
    }
    if name == "electron" && bid == "com.github.electron" && app.processIdentifier == parentProcessPid {
        return true
    }
    return false
}

func currentMouseTopLeft() -> CGPoint {
    if let ev = CGEvent(source: nil) { return ev.location }
    let h = NSScreen.screens.first?.frame.height ?? 1080
    let nsLoc = NSEvent.mouseLocation
    return CGPoint(x: nsLoc.x, y: h - nsLoc.y)
}

func parseModifierFlags(_ raw: String) -> (flags: CGEventFlags, keyCodes: [CGKeyCode]) {
    if raw.isEmpty { return ([], []) }
    var flags: CGEventFlags = []
    var codes: [CGKeyCode] = []
    for part in raw.lowercased().split(separator: "+").map({ String($0).trimmingCharacters(in: .whitespaces) }) {
        switch part {
        case "cmd", "command", "meta", "super":
            if !flags.contains(.maskCommand) {
                flags.insert(.maskCommand)
                codes.append(55)
            }
        case "ctrl", "control":
            if !flags.contains(.maskControl) {
                flags.insert(.maskControl)
                codes.append(59)
            }
        case "alt", "opt", "option":
            if !flags.contains(.maskAlternate) {
                flags.insert(.maskAlternate)
                codes.append(58)
            }
        case "shift":
            if !flags.contains(.maskShift) {
                flags.insert(.maskShift)
                codes.append(56)
            }
        default:
            break
        }
    }
    return (flags, codes)
}

func postModifierFlags(_ modCodes: [CGKeyCode], flags: CGEventFlags, down: Bool) {
    guard !modCodes.isEmpty else { return }
    var runningFlags: CGEventFlags = down ? [] : flags
    let ordered = down ? modCodes : modCodes.reversed()
    for code in ordered {
        let singleFlag: CGEventFlags
        switch code {
        case 55: singleFlag = .maskCommand
        case 59: singleFlag = .maskControl
        case 58: singleFlag = .maskAlternate
        case 56: singleFlag = .maskShift
        default: singleFlag = []
        }
        if down {
            runningFlags.insert(singleFlag)
        } else {
            runningFlags.remove(singleFlag)
        }
        if let ev = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) {
            ev.type = .flagsChanged
            ev.flags = runningFlags
            ev.post(tap: .cghidEventTap)
        }
    }
}

func moveMouse(to pt: CGPoint) {
    if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        ev.post(tap: .cghidEventTap)
    }
}

func clickMouse(at pt: CGPoint, button: String, count: Int, modifiersRaw: String = "") {
    moveMouse(to: pt)
    usleep(18_000)
    let (flags, modCodes) = parseModifierFlags(modifiersRaw)
    if !modCodes.isEmpty {
        postModifierFlags(modCodes, flags: flags, down: true)
        usleep(10_000)
    }

    let downType: CGEventType
    let upType: CGEventType
    let cgBtn: CGMouseButton
    switch button {
    case "right":
        downType = .rightMouseDown
        upType = .rightMouseUp
        cgBtn = .right
    case "middle":
        downType = .otherMouseDown
        upType = .otherMouseUp
        cgBtn = .center
    default:
        downType = .leftMouseDown
        upType = .leftMouseUp
        cgBtn = .left
    }

    for c in 1...max(1, count) {
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
           let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) {
            down.flags = flags
            up.flags = flags
            down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            down.post(tap: .cghidEventTap)
            usleep(22_000)
            up.post(tap: .cghidEventTap)
            if c < count { usleep(32_000) }
        }
    }

    if !modCodes.isEmpty {
        usleep(10_000)
        postModifierFlags(modCodes, flags: flags, down: false)
    }
}

func dragMouse(along points: [CGPoint], durationMs: Int, modifiersRaw: String = "") {
    guard let start = points.first, let end = points.last, points.count >= 2 else { return }
    moveMouse(to: start)
    usleep(25_000)
    let (flags, modCodes) = parseModifierFlags(modifiersRaw)
    if !modCodes.isEmpty {
        postModifierFlags(modCodes, flags: flags, down: true)
        usleep(10_000)
    }
    guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) else {
        if !modCodes.isEmpty { postModifierFlags(modCodes, flags: flags, down: false) }
        return
    }
    down.flags = flags
    down.post(tap: .cghidEventTap)
    defer {
        up.flags = flags
        up.post(tap: .cghidEventTap)
        if !modCodes.isEmpty { postModifierFlags(modCodes, flags: flags, down: false) }
    }

    let segmentMs = Double(durationMs) / Double(points.count - 1)
    let steps = max(1, Int(ceil(segmentMs / 16)))
    let interval = useconds_t(segmentMs * 1000 / Double(steps))
    for index in 1..<points.count {
        let from = points[index - 1]
        let to = points[index]
        for step in 1...steps {
            usleep(interval)
            let t = CGFloat(step) / CGFloat(steps)
            let position = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            if let event = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: position, mouseButton: .left) {
                event.flags = flags
                event.post(tap: .cghidEventTap)
            }
        }
    }
}

func scrollAt(pt: CGPoint, deltaY: Int32, deltaX: Int32 = 0) {
    moveMouse(to: pt)
    usleep(15_000)
    if deltaX != 0 {
        if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) {
            ev.location = pt
            ev.post(tap: .cghidEventTap)
        }
    } else if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: deltaY, wheel2: 0, wheel3: 0) {
        ev.location = pt
        ev.post(tap: .cghidEventTap)
    }
}

func typeUnicodeText(_ text: String) {
    let utf16 = Array(text.utf16)
    var idx = 0
    while idx < utf16.count {
        let end = min(utf16.count, idx + 16)
        var slice = Array(utf16[idx..<end])
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            down.post(tap: .cghidEventTap)
            usleep(6_000)
            up.post(tap: .cghidEventTap)
            usleep(6_000)
        }
        idx = end
    }
}

let keyMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
    "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
    "6": 22, "5": 23, "=": 24, "equal": 24, "plus": 24, "9": 25, "7": 26, "-": 27, "minus": 27,
    "8": 28, "0": 29, "]": 30, "bracketright": 30, "o": 31, "u": 32, "[": 33, "bracketleft": 33,
    "i": 34, "p": 35, "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39, "quote": 39,
    "k": 40, ";": 41, "semicolon": 41, "\\": 42, "backslash": 42, ",": 43, "comma": 43,
    "/": 44, "slash": 44, "n": 45, "m": 46, ".": 47, "period": 47, "tab": 48,
    "space": 49, "spacebar": 49, "`": 50, "grave": 50, "backquote": 50,
    "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
    "forwarddelete": 117, "del": 117,
    "home": 115, "end": 119, "pageup": 116, "pgup": 116, "pagedown": 121, "pgdn": 121,
    "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
    "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
]

@discardableResult
func pressKeyCombo(_ combo: String) -> (ok: Bool, error: String?) {
    let rawParts = combo.lowercased()
        .split(separator: "+")
        .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }

    if rawParts.isEmpty {
        return (false, "empty key combo")
    }

    var flags: CGEventFlags = []
    var modCodes: [CGKeyCode] = []
    var mainKey: CGKeyCode? = nil
    var unknownTokens: [String] = []

    for p in rawParts {
        switch p {
        case "cmd", "command", "meta", "super", "win":
            if !flags.contains(.maskCommand) { flags.insert(.maskCommand); modCodes.append(55) }
        case "ctrl", "control":
            if !flags.contains(.maskControl) { flags.insert(.maskControl); modCodes.append(59) }
        case "alt", "opt", "option":
            if !flags.contains(.maskAlternate) { flags.insert(.maskAlternate); modCodes.append(58) }
        case "shift":
            if !flags.contains(.maskShift) { flags.insert(.maskShift); modCodes.append(56) }
        default:
            if let code = keyMap[p] {
                mainKey = code
            } else {
                unknownTokens.append(p)
            }
        }
    }

    // NEVER silently default unknown keys to Enter (36)!
    if !unknownTokens.isEmpty {
        return (false, "unsupported key token: \(unknownTokens.joined(separator: ", "))")
    }

    guard let resolvedKey = mainKey else {
        // Modifier-only tap (e.g. "shift" or "cmd")
        if !modCodes.isEmpty {
            postModifierFlags(modCodes, flags: flags, down: true)
            usleep(25_000)
            postModifierFlags(modCodes, flags: flags, down: false)
            return (true, nil)
        }
        return (false, "no key specified")
    }

    if !modCodes.isEmpty {
        postModifierFlags(modCodes, flags: flags, down: true)
        usleep(10_000)
    }

    if let down = CGEvent(keyboardEventSource: nil, virtualKey: resolvedKey, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: resolvedKey, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(18_000)
        up.post(tap: .cghidEventTap)
    }

    if !modCodes.isEmpty {
        usleep(10_000)
        postModifierFlags(modCodes, flags: flags, down: false)
    }

    return (true, nil)
}

func desktopUnionBounds() -> CGRect {
    let screens = NSScreen.screens
    guard !screens.isEmpty else { return CGRect(x: -4000, y: -4000, width: 12000, height: 8000) }
    let primaryH = screens.first?.frame.height ?? 1080
    var unionRect = CGRect.null
    for s in screens {
        // Convert Cocoa bottom-left screen frame into Quartz top-left coordinates
        let topY = primaryH - s.frame.origin.y - s.frame.height
        let qRect = CGRect(x: s.frame.origin.x, y: topY, width: s.frame.width, height: s.frame.height)
        unionRect = unionRect.union(qRect)
    }
    return unionRect.insetBy(dx: -80, dy: -80)
}

// Find target NSRunningApplication (automatically skips Intovo so we NEVER inspect ourselves!)
func resolveTargetApps(appQuery: String) -> [NSRunningApplication] {
    let allGuiApps = NSWorkspace.shared.runningApplications.filter { app in
        guard app.activationPolicy == .regular || app.activationPolicy == .accessory else { return false }
        if isSelfApp(app) { return false }
        let name = (app.localizedName ?? "").lowercased()
        if name == "electron" && app.processIdentifier == parentProcessPid { return false }
        return app.activationPolicy == .regular || (!appQuery.isEmpty && appQuery.lowercased() != "auto")
    }

    let q = appQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !q.isEmpty && q != "auto" {
        let matched = allGuiApps.filter { app in
            let n = (app.localizedName ?? "").lowercased()
            let b = (app.bundleIdentifier ?? "").lowercased()
            let exe = (app.executableURL?.lastPathComponent ?? "").lowercased()
            return n.contains(q) || (!n.isEmpty && q.contains(n)) || b.contains(q) || exe.contains(q)
        }
        if !matched.isEmpty { return matched }
    }

    let regularApps = allGuiApps.filter { $0.activationPolicy == .regular }
    if let active = regularApps.first(where: { $0.isActive }) {
        return [active]
    }
    return Array(regularApps.prefix(3))
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success {
        if let s = ref as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let n = ref as? NSNumber { return n.stringValue }
    }
    return ""
}

func axFrame(_ el: AXUIElement) -> (pt: CGPoint, sz: CGSize) {
    var pt = CGPoint.zero
    var sz = CGSize.zero
    var posRef: CFTypeRef?
    var szRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
       let pv = posRef, CFGetTypeID(pv) == AXValueGetTypeID() {
        AXValueGetValue(pv as! AXValue, .cgPoint, &pt)
    }
    if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &szRef) == .success,
       let sv = szRef, CFGetTypeID(sv) == AXValueGetTypeID() {
        AXValueGetValue(sv as! AXValue, .cgSize, &sz)
    }
    return (pt, sz)
}

func collectIndexedElements(appQuery: String, updateCache: Bool = true) -> [IndexedElement] {
    guard AXIsProcessTrusted() else { return [] }
    let apps = resolveTargetApps(appQuery: appQuery)
    var collected: [IndexedElement] = []
    var seenKeys = Set<String>()
    var counter = 1
    let validScreenBounds = desktopUnionBounds()

    let usefulRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXCheckBox",
        "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXLink",
        "AXTab", "AXComboBox", "AXStaticText", "AXRow", "AXCell", "AXSlider",
        "AXIncrementor", "AXDisclosureTriangle", "AXColorWell", "AXSegmentedControl", "AXHeading"
    ]

    let containerRoles: Set<String> = [
        "AXGroup", "AXSplitGroup", "AXScrollArea", "AXLayoutArea", "AXWebArea",
        "AXList", "AXOutline", "AXTable", "AXToolbar", "AXTabGroup", "AXSheet", "AXDialog", "AXWindow"
    ]

    for app in apps {
        let appName = app.localizedName ?? "App"
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        // Crucial: prevent any hung/busy app from stalling mac-driver for 6s per attribute!
        AXUIElementSetMessagingTimeout(axApp, 0.35)

        func walk(_ el: AXUIElement, rawDepth: Int, semanticDepth: Int, clipBounds: CGRect?) {
            if rawDepth > 28 || semanticDepth > 14 || collected.count >= 130 { return }
            let role = axString(el, kAXRoleAttribute)
            if role.isEmpty { return }

            let (pt, sz) = axFrame(el)
            let elRect = CGRect(x: pt.x, y: pt.y, width: sz.width, height: sz.height)

            if usefulRoles.contains(role) {
                let title = axString(el, kAXTitleAttribute)
                let desc = axString(el, kAXDescriptionAttribute)
                let val = axString(el, kAXValueAttribute)
                let placeholder = axString(el, kAXPlaceholderValueAttribute)
                let help = axString(el, kAXHelpAttribute)

                let label = [title, desc, placeholder, help].first { !$0.isEmpty } ?? ""
                let isInput = role.contains("Text") || role.contains("Search") || role.contains("Combo")
                let hasMeaning = !label.isEmpty || !val.isEmpty || isInput

                if sz.width >= 4 && sz.height >= 4 && hasMeaning && validScreenBounds.intersects(elRect) {
                    let inClip = clipBounds == nil || clipBounds!.insetBy(dx: -12, dy: -12).intersects(elRect)
                    if inClip && (role != "AXStaticText" || (!val.isEmpty || !label.isEmpty)) {
                        let cx = Int(round(pt.x + sz.width * 0.5))
                        let cy = Int(round(pt.y + sz.height * 0.5))
                        let dedupKey = "\(app.processIdentifier)|\(role)|\(label)|\(cx/3)|\(cy/3)"
                        if !seenKeys.contains(dedupKey) {
                            seenKeys.insert(dedupKey)
                            let refId = "u\(counter)"
                            counter += 1
                            collected.append(IndexedElement(
                                refId: refId,
                                appName: appName,
                                role: role.replacingOccurrences(of: "AX", with: ""),
                                label: String(label.prefix(90)),
                                value: String(val.prefix(140)),
                                x: cx,
                                y: cy,
                                w: Int(round(sz.width)),
                                h: Int(round(sz.height)),
                                axElement: el
                            ))
                        }
                    }
                }
            }

            let nextClip: CGRect?
            if role == "AXScrollArea" && sz.width > 10 && sz.height > 10 {
                nextClip = clipBounds != nil ? clipBounds!.intersection(elRect) : elRect
            } else {
                nextClip = clipBounds
            }

            let nextSemantic = containerRoles.contains(role) ? semanticDepth : (semanticDepth + 1)

            // Also inspectAXSheets / Modal dialogs attached to windows
            if role == "AXWindow" {
                var sheetsRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, "AXSheets" as CFString, &sheetsRef) == .success,
                   let sheets = sheetsRef as? [AXUIElement] {
                    for sh in sheets.prefix(3) {
                        walk(sh, rawDepth: rawDepth + 1, semanticDepth: semanticDepth, clipBounds: nil)
                    }
                }
            }

            var childrenRef: CFTypeRef?
            let childAttr = (role == "AXTable" || role == "AXOutline" || role == "AXList")
                ? kAXVisibleChildrenAttribute
                : kAXChildrenAttribute
            var gotChildren = AXUIElementCopyAttributeValue(el, childAttr as CFString, &childrenRef)
            if gotChildren != .success && childAttr != kAXChildrenAttribute {
                gotChildren = AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef)
            }
            if gotChildren == .success, let children = childrenRef as? [AXUIElement] {
                for child in children.prefix(110) {
                    if collected.count >= 130 { break }
                    walk(child, rawDepth: rawDepth + 1, semanticDepth: nextSemantic, clipBounds: nextClip)
                }
            }
        }

        // 1. Inspect any open pop-up/context menus or expanded menu bar menus first!
        var menuBarRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
           let mb = menuBarRef {
            let menuBarEl = mb as! AXUIElement
            var mbItemsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(menuBarEl, kAXChildrenAttribute as CFString, &mbItemsRef) == .success,
               let mbItems = mbItemsRef as? [AXUIElement] {
                for item in mbItems.prefix(20) {
                    // Only walk into expanded menus (whose AXMenu child has nonzero size on screen)
                    var subRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &subRef) == .success,
                       let subs = subRef as? [AXUIElement] {
                        for sub in subs {
                            let (_, msz) = axFrame(sub)
                            if msz.width > 10 && msz.height > 10 {
                                walk(sub, rawDepth: 0, semanticDepth: 0, clipBounds: nil)
                            }
                        }
                    }
                }
            }
        }

        // Check top-level app children for floating context menus (AXMenu)
        var appChildrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXChildrenAttribute as CFString, &appChildrenRef) == .success,
           let appChildren = appChildrenRef as? [AXUIElement] {
            for ch in appChildren where axString(ch, kAXRoleAttribute) == "AXMenu" {
                let (_, msz) = axFrame(ch)
                if msz.width > 10 && msz.height > 10 {
                    walk(ch, rawDepth: 0, semanticDepth: 0, clipBounds: nil)
                }
            }
        }

        // 2. Focused window first, then remaining windows
        var orderedWindows: [AXUIElement] = []
        var focWinRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focWinRef) == .success,
           let fw = focWinRef {
            orderedWindows.append(fw as! AXUIElement)
        }
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement] {
            for w in wins where !orderedWindows.contains(where: { CFEqual($0, w) }) {
                orderedWindows.append(w)
            }
        }

        if !orderedWindows.isEmpty {
            for w in orderedWindows.prefix(4) {
                let (wpt, wsz) = axFrame(w)
                let winClip = (wsz.width > 20 && wsz.height > 20)
                    ? CGRect(x: wpt.x, y: wpt.y, width: wsz.width, height: wsz.height)
                    : nil
                walk(w, rawDepth: 0, semanticDepth: 0, clipBounds: winClip)
            }
        } else {
            walk(axApp, rawDepth: 0, semanticDepth: 0, clipBounds: nil)
        }
    }

    if updateCache {
        cachedElementsList = collected
        cachedElementsByRef.removeAll(keepingCapacity: true)
        for item in collected {
            cachedElementsByRef[item.refId.lowercased()] = item
        }
    }

    return collected
}

func inspectElementAtPoint(x: Double, y: Double) -> [String: Any] {
    guard AXIsProcessTrusted() else {
        return ["ok": false, "trusted": false]
    }
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.3)
    var hitRef: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(system, Float(x), Float(y), &hitRef)
    guard err == .success, let hit = hitRef else {
        return ["ok": false, "trusted": true]
    }

    var pid: pid_t = 0
    AXUIElementGetPid(hit, &pid)
    let app = NSRunningApplication(processIdentifier: pid)
    if let app = app, isSelfApp(app) {
        return ["ok": false, "trusted": true, "isSelf": true]
    }
    let appName = app?.localizedName ?? ""

    // Walk up 1..3 levels if hit element is an unlabeled child or StaticText inside a Button/MenuItem/Link
    var bestEl = hit
    var cur: AXUIElement = hit
    for _ in 0..<3 {
        let role = axString(cur, kAXRoleAttribute)
        if ["AXButton", "AXMenuItem", "AXLink", "AXPopUpButton", "AXCheckBox", "AXTab"].contains(role) {
            bestEl = cur
            break
        }
        var parentRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parentRef) == .success,
           let p = parentRef {
            cur = p as! AXUIElement
        } else {
            break
        }
    }

    let role = axString(bestEl, kAXRoleAttribute).replacingOccurrences(of: "AX", with: "")
    let title = axString(bestEl, kAXTitleAttribute)
    let desc = axString(bestEl, kAXDescriptionAttribute)
    let val = axString(bestEl, kAXValueAttribute)
    let hitTitle = axString(hit, kAXTitleAttribute)
    let hitVal = axString(hit, kAXValueAttribute)
    let label = [title, desc, hitTitle, hitVal, val].first { !$0.isEmpty } ?? ""
    let (pt, sz) = axFrame(bestEl)

    return [
        "ok": true,
        "trusted": true,
        "app": appName,
        "role": role,
        "label": String(label.prefix(120)),
        "value": String(val.prefix(120)),
        "x": Int(round(pt.x + sz.width * 0.5)),
        "y": Int(round(pt.y + sz.height * 0.5)),
        "w": Int(round(sz.width)),
        "h": Int(round(sz.height))
    ]
}

// Fast on-device Apple Vision OCR (maps Vision bottom-left [0..1] coords to screen top-left logical coords!)
func performVisionOCR(cgImage: CGImage, displayBounds: CGRect, maxItems: Int = 90, useCPU: Bool = false, quickDigits: Bool = false) -> [[String: Any]] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = quickDigits ? .fast : .accurate
    req.recognitionLanguages = quickDigits ? ["en-US"] : ["zh-Hans", "zh-Hant", "en-US"]
    req.usesLanguageCorrection = !quickDigits
    if useCPU, #available(macOS 14.0, *), let stages = try? req.supportedComputeStageDevices {
        for (stage, devices) in stages {
            if let cpu = devices.first(where: { if case .cpu = $0 { return true }; return false }) {
                req.setComputeDevice(cpu, for: stage)
            }
        }
    }

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return []
    }

    guard let observations = req.results else { return [] }
    var items: [[String: Any]] = []
    items.reserveCapacity(min(maxItems, observations.count))

    for obs in observations {
        if items.count >= maxItems { break }
        guard let top = obs.topCandidates(1).first, top.confidence >= 0.35 else { continue }
        let txt = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if txt.isEmpty { continue }

        let bb = obs.boundingBox // Origin is BOTTOM-LEFT in Vision!
        let cxNorm = bb.origin.x + bb.size.width * 0.5
        let cyNorm = 1.0 - (bb.origin.y + bb.size.height * 0.5)

        let lx = Int(round(displayBounds.origin.x + cxNorm * displayBounds.size.width))
        let ly = Int(round(displayBounds.origin.y + cyNorm * displayBounds.size.height))
        let lw = max(6, Int(round(bb.size.width * displayBounds.size.width)))
        let lh = max(6, Int(round(bb.size.height * displayBounds.size.height)))

        items.append([
            "text": String(txt.prefix(80)),
            "confidence": Double(round(top.confidence * 100) / 100),
            "x": lx,
            "y": ly,
            "w": lw,
            "h": lh
        ])
    }
    return items
}

@available(macOS 14.0, *)
func captureCleanDisplaySC(displayId: UInt32, maxWidth: Int, outPath: String?, withOcr: Bool) -> [String: Any] {
    guard CGPreflightScreenCaptureAccess() else {
        return ["ok": false, "error": "screen_recording_denied"]
    }

    final class CaptureBox: @unchecked Sendable {
        var cgImage: CGImage?
        var bounds: CGRect = .zero
        var errMsg: String?
        let finished = DispatchSemaphore(value: 0)
    }
    let box = CaptureBox()

    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, err in
        guard let content = content else {
            box.errMsg = err?.localizedDescription ?? "shareable_content_unavailable"
            box.finished.signal()
            return
        }
        guard let targetDisp = content.displays.first(where: { $0.displayID == displayId }) else {
            box.errMsg = "display_not_found"
            box.finished.signal()
            return
        }

        let dispFrame = targetDisp.frame
        box.bounds = dispFrame

        let excludedApps = content.applications.filter { app in
            if app.processID == parentProcessPid || app.processID == ProcessInfo.processInfo.processIdentifier {
                return true
            }
            let bid = app.bundleIdentifier.lowercased()
            let name = app.applicationName.lowercased()
            return bid.contains("petpilot") || name.contains("intovo") || name.contains("petpilot")
        }

        let filter = SCContentFilter(display: targetDisp, excludingApplications: excludedApps, exceptingWindows: [])
        let cfg = SCStreamConfiguration()
        let aspect = Double( max(1, targetDisp.height) ) / Double( max(1, targetDisp.width) )
        let targetW = max(640, min(maxWidth, targetDisp.width * 2))
        let targetH = max(360, Int(round(Double(targetW) * aspect)))
        cfg.width = targetW
        cfg.height = targetH
        cfg.showsCursor = false

        SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { img, capErr in
            box.cgImage = img
            if let capErr = capErr {
                box.errMsg = capErr.localizedDescription
            }
            box.finished.signal()
        }
    }

    let deadline = Date().addingTimeInterval(3.5)
    while box.finished.wait(timeout: .now()) != .success {
        if Date() >= deadline { return ["ok": false, "error": "capture_timeout"] }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }

    guard let img = box.cgImage else {
        return ["ok": false, "error": box.errMsg ?? "capture_timeout"]
    }
    let bitmap = NSBitmapImageRep(cgImage: img)
    guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.82]) else {
        return ["ok": false, "error": "encode_jpeg_failed"]
    }

    let ocrItems = withOcr ? performVisionOCR(cgImage: img, displayBounds: box.bounds) : []
    var result: [String: Any] = [
        "ok": true,
        "width": img.width,
        "height": img.height,
        "displayBounds": [
            "x": Int(round(box.bounds.origin.x)),
            "y": Int(round(box.bounds.origin.y)),
            "width": Int(round(box.bounds.size.width)),
            "height": Int(round(box.bounds.size.height))
        ],
        "ocr": ocrItems
    ]
    if let outPath = outPath {
        do {
            try jpeg.write(to: URL(fileURLWithPath: outPath), options: .atomic)
        } catch {
            return ["ok": false, "error": "write_jpeg_failed"]
        }
    } else {
        result["jpegBase64"] = jpeg.base64EncodedString()
    }
    return result
}

func jsonString(_ obj: [String: Any], fallback: String = "{}") -> String {
    if let d = try? JSONSerialization.data(withJSONObject: obj),
       let s = String(data: d, encoding: .utf8) {
        return s
    }
    return fallback
}

struct MacroWindow: Codable, Equatable {
    let id: String
    let title: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int

    func contains(_ point: CGPoint) -> Bool {
        CGRect(x: x, y: y, width: width, height: height).contains(point)
    }

    // Elastic app-level match: allows window moves, resizes, and dynamic unread-count title suffixes!
    func matchesApp(_ recorded: MacroWindow) -> Bool {
        id == recorded.id && width > 40 && height > 40
    }
}

struct MacroInput: Codable {
    let kind: String
    let window: MacroWindow
    let at: Double
    var x: Int?
    var y: Int?
    var x2: Int?
    var y2: Int?
    var key: UInt16?
    var flags: UInt64?
    var count: Int?
    var dx: Int32?
    var dy: Int32?
    var text: String?
    var semanticAnchor: MacroAnchor?
}

struct MacroAnchor: Codable {
    let role: String?
    let label: String?
    let textTemplate: String?
}

func frontmostApplication() -> NSRunningApplication? {
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.3)
    var focused: CFTypeRef?
    if AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &focused) == .success,
       let focused = focused {
        var pid: pid_t = 0
        if AXUIElementGetPid(focused as! AXUIElement, &pid) == .success,
           let app = NSRunningApplication(processIdentifier: pid) {
            return app
        }
    }
    return NSWorkspace.shared.frontmostApplication
}

func focusedWindow(for app: NSRunningApplication) -> AXUIElement? {
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(axApp, 0.25)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &value) == .success,
          let value else { return nil }
    return (value as! AXUIElement)
}

func windowIdentity(_ window: AXUIElement, for app: NSRunningApplication) -> String {
    return "\(app.processIdentifier):\(CFHash(window))"
}

func exactBackgroundApp(_ name: String) -> NSRunningApplication? {
    let candidates = resolveTargetApps(appQuery: name).filter { app in
        app.localizedName?.caseInsensitiveCompare(name) == .orderedSame || app.bundleIdentifier?.caseInsensitiveCompare(name) == .orderedSame
    }
    return candidates.count == 1 ? candidates[0] : nil
}

func backgroundWindow(for app: NSRunningApplication) -> AXUIElement? {
    if let focused = focusedWindow(for: app) { return focused }
    let element = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(element, 0.25)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXMainWindowAttribute as CFString, &value) == .success,
          let value else { return nil }
    return (value as! AXUIElement)
}

func belongsToWindow(_ element: AXUIElement, _ window: AXUIElement, _ app: NSRunningApplication) -> Bool {
    var pid: pid_t = 0
    var value: CFTypeRef?
    guard AXUIElementGetPid(element, &pid) == .success, pid == app.processIdentifier else { return false }
    if CFEqual(element, window) { return true }
    return AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &value) == .success &&
        value.map { CFEqual($0, window) } == true
}

func visibleWindow(at point: CGPoint? = nil, includeFloating: Bool = false) -> (window: MacroWindow, number: CGWindowID)? {
    let front = point == nil ? frontmostApplication() : nil
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return nil }

    for win in windows {
        guard let layer = win[kCGWindowLayer as String] as? Int, layer == 0 || (includeFloating && (1..<20).contains(layer)),
              let number = win[kCGWindowNumber as String] as? CGWindowID,
              let pid = win[kCGWindowOwnerPID as String] as? Int32,
              let bounds = win[kCGWindowBounds as String] as? [String: CGFloat],
              let x = bounds["X"], let y = bounds["Y"],
              let w = bounds["Width"], let h = bounds["Height"], w > 20, h > 20 else { continue }
        let owner: NSRunningApplication?
        if let point = point {
            if !CGRect(x: x, y: y, width: w, height: h).contains(point) { continue }
            owner = NSRunningApplication(processIdentifier: pid)
        } else {
            if pid != front?.processIdentifier { continue }
            owner = front
        }
        guard let app = owner, !isSelfApp(app), let id = app.bundleIdentifier else { return nil }
        return (MacroWindow(id: id, title: (win[kCGWindowName as String] as? String) ?? "",
                            x: Int(x), y: Int(y), width: Int(w), height: Int(h)), number)
    }
    return nil
}

func macroWindow(at point: CGPoint? = nil) -> MacroWindow? {
    return visibleWindow(at: point)?.window
}

// WeChat's self-drawn search field exposes focus through its green outline.
func weChatSearchField(_ image: CGImage, window: MacroWindow) -> CGRect? {
    let bitmap = NSBitmapImageRep(cgImage: image)
    let scaleX = Double(image.width) / Double(window.width)
    let scaleY = Double(image.height) / Double(window.height)
    let minX = Int(45 * scaleX)
    let maxX = min(image.width, Int(min(Double(window.width) * 0.49, 450) * scaleX))
    let minY = Int(8 * scaleY)
    let maxY = min(image.height, Int(76 * scaleY))
    guard minX < maxX, minY < maxY else { return nil }
    var outline: [(y: Int, left: Int, right: Int)] = []
    for y in minY..<maxY {
        var start = minX
        var longest = (left: minX, right: minX)
        for x in minX..<maxX {
            let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)
            guard let color, color.greenComponent > 0.43, color.greenComponent - color.redComponent > 0.24,
                  color.greenComponent - color.blueComponent > 0.17 else { start = x + 1; continue }
            if x - start > longest.right - longest.left { longest = (start, x) }
        }
        if longest.right - longest.left > Int(70 * scaleX) { outline.append((y, longest.left, longest.right)) }
    }
    for edge in outline {
        if let other = outline.first(where: { other in
            let separation = Double(other.y - edge.y) / scaleY
            return separation >= 20 && separation <= 43 &&
                abs(other.left - edge.left) < Int(10 * scaleX) && abs(other.right - edge.right) < Int(10 * scaleX)
        }) {
            let x = edge.left + Int(22 * scaleX)
            let right = edge.right - Int(24 * scaleX)
            let y = edge.y + Int(3 * scaleY)
            let bottom = other.y - Int(3 * scaleY)
            return CGRect(x: x, y: y, width: max(right - x, 1), height: max(bottom - y, 1))
        }
    }
    return nil
}

func focusedSearchValue(for bundleId: String) -> String? {
    guard let front = frontmostApplication(), front.bundleIdentifier == bundleId else { return nil }
    let application = AXUIElementCreateApplication(front.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.2)
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(application, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let focused else { return nil }
    let element = focused as! AXUIElement
    let role = axString(element, kAXRoleAttribute)
    let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
        .map { axString(element, $0).lowercased() }
    let isSearch = role == "AXSearchField" || axString(element, kAXSubroleAttribute) == "AXSearchField"
    let labelledSearch = ["AXTextField", "AXTextArea", "AXComboBox"].contains(role) && names.contains {
        $0.contains("搜索") || $0.contains("搜尋") || $0.contains("查找") || $0.contains("跳转") || $0.contains("search")
    }
    guard isSearch || labelledSearch else { return nil }
    return axString(element, kAXValueAttribute)
}

@available(macOS 14.0, *)
func readWindowText(application: String, floating: Bool = false) -> [String: Any] {
    guard AXIsProcessTrusted(), CGPreflightScreenCaptureAccess() else {
        return [
            "ok": false,
            "error": "desktop_permissions_required",
            "accessibility": AXIsProcessTrusted(),
            "screenRecording": CGPreflightScreenCaptureAccess()
        ]
    }
    guard let primary = visibleWindow(), primary.window.id == application,
          let target = visibleWindow(includeFloating: floating), target.window.id == application,
          !floating || target.number != primary.number else {
        return ["ok": false, "error": "window_not_active"]
    }
    let window = target.window
    let bounds = CGRect(x: window.x, y: window.y, width: window.width, height: window.height)
    var seenLabels = Set<String>()
    let axBlocks: [[String: Any]] = collectIndexedElements(appQuery: application, updateCache: false).compactMap { item in
        let point = CGPoint(x: item.x, y: item.y)
        let text = item.label.isEmpty ? item.value : item.label
        guard bounds.contains(point), !text.isEmpty, ["StaticText", "Heading", "Button", "Row"].contains(item.role),
              let hit = visibleWindow(at: point, includeFloating: true), hit.number == target.number,
              seenLabels.insert("\(item.x):\(item.y):\(text)").inserted else { return nil }
        return ["text": text, "x": item.x, "y": item.y, "w": item.w, "h": item.h, "confidence": Double(1)]
    }

    func result(_ blocks: [[String: Any]], searchFocused: Bool = false, searchValue: String = "") -> [String: Any] {
        return ["ok": true, "windowId": target.number, "primaryWindowId": primary.number, "x": window.x, "y": window.y,
                "width": window.width, "height": window.height, "blocks": blocks,
                "searchFocused": searchFocused, "searchValue": searchValue]
    }
    if floating, !axBlocks.isEmpty { return result(axBlocks) }

    final class Capture: @unchecked Sendable {
        var image: CGImage?
        let finished = DispatchSemaphore(value: 0)
    }
    let capture = Capture()
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in
        guard let selected = content?.windows.first(where: { $0.windowID == target.number }) else {
            capture.finished.signal()
            return
        }
        let filter = SCContentFilter(desktopIndependentWindow: selected)
        let configuration = SCStreamConfiguration()
        configuration.width = min(2400, target.window.width * 2)
        configuration.height = max(1, configuration.width * target.window.height / target.window.width)
        configuration.showsCursor = false
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) { image, _ in
            capture.image = image
            capture.finished.signal()
        }
    }
    let deadline = Date().addingTimeInterval(3.5)
    while capture.finished.wait(timeout: .now()) != .success {
        if Date() >= deadline { return ["ok": false, "error": "capture_timeout"] }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    guard let image = capture.image else { return ["ok": false, "error": "capture_failed"] }
    let recognized = performVisionOCR(cgImage: image, displayBounds: bounds, maxItems: 160)
    let blocks = axBlocks + recognized.filter { block in
        guard let text = block["text"] as? String, let y = block["y"] as? Int, let x = block["x"] as? Int else { return false }
        return !axBlocks.contains { other in
            guard other["text"] as? String == text, let otherY = other["y"] as? Int,
                  let otherX = other["x"] as? Int, let width = other["w"] as? Int else { return false }
            return abs(y - otherY) < 9 && abs(x - otherX) <= max(12, width / 2)
        }
    }
    guard let current = visibleWindow(includeFloating: floating), current.number == target.number, current.window == window else {
        return ["ok": false, "error": "window_changed"]
    }
    let weChat = application == "com.tencent.xinWeChat" && !floating
    let isSelfDrawnIM = ["com.tencent.xinWeChat", "com.tencent.WeWorkMac", "com.electron.lark", "com.bytedance.lark", "com.larksuite.larkApp", "com.alibaba.DingTalkMac"].contains(application) && !floating
    let field = weChat ? weChatSearchField(image, window: window) : nil
    let axSearchValue = !floating ? focusedSearchValue(for: application) : nil
    let scaleX = Double(image.width) / Double(window.width)
    let scaleY = Double(image.height) / Double(window.height)

    // WeChat 4.x / WeCom / Feishu / DingTalk & Dark Mode do not draw a bright green #07C160 border around the search box;
    // detect active search overlay via top-left/modal "取消"/"Cancel" button or inline search category headers!
    let searchSectionTerms: Set<String> = ["联系人", "通讯录", "群聊", "群组", "聊天记录", "最近搜索", "搜索指定内容", "最佳匹配", "最匹配", "搜一搜", "网络搜索", "综合", "云文档"]
    let hasSearchCancelOrOverlay = isSelfDrawnIM && blocks.contains { b in
        guard let txt = (b["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              let bx = b["x"] as? Int, let by = b["y"] as? Int else { return false }
        let inSearchZone = bx < window.x + min(680, Int(Double(window.width) * 0.72))
        if inSearchZone && by < window.y + 110 && (txt == "取消" || txt == "cancel" || txt == "esc") { return true }
        if inSearchZone && by > window.y + 56 && by < window.y + 380 && searchSectionTerms.contains(txt) { return true }
        return false
    }

    let search = isSelfDrawnIM ? field ?? CGRect(x: 68 * scaleX, y: 12 * scaleY, width: 220 * scaleX, height: 46 * scaleY) : nil
    let rawCroppedSearch = axSearchValue ?? search.flatMap { image.cropping(to: $0.integral) }.map { crop in
        performVisionOCR(cgImage: crop, displayBounds: CGRect(x: 0, y: 0, width: crop.width, height: crop.height), maxItems: 5)
            .compactMap { $0["text"] as? String }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !["搜索", "搜尋", "search", "取消", "cancel", "×", "✕", "x"].contains($0.lowercased()) }
            .joined(separator: " ")
    } ?? ""
    let cleanedSearchValue = rawCroppedSearch
        .replacingOccurrences(of: "取消", with: "")
        .replacingOccurrences(of: "×", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)

    return result(
        blocks,
        searchFocused: field != nil || axSearchValue != nil || hasSearchCancelOrOverlay,
        searchValue: cleanedSearchValue
    )
}

let macroModifierFlags: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
let macroNavigationKeys: Set<UInt16> = [36, 48, 51, 53, 76, 114, 115, 116, 117, 119, 121, 123, 124, 125, 126]
let macroFunctionKeys: Set<UInt16> = [96, 97, 98, 99, 100, 101, 103, 105, 106, 107, 109, 111, 118, 120, 122]
let macroShortcutKeys = Set(keyMap.values)

func macroTextTarget(in front: NSRunningApplication) -> MacroAnchor? {
    guard AXIsProcessTrusted(), !isSelfApp(front) else { return nil }
    let app = AXUIElementCreateApplication(front.processIdentifier)
    AXUIElementSetMessagingTimeout(app, 0.2)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .success,
          let value else { return nil }
    let element = value as! AXUIElement
    let role = axString(element, kAXRoleAttribute)
    let subrole = axString(element, kAXSubroleAttribute)
    guard ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role),
          !subrole.localizedCaseInsensitiveContains("secure") else { return nil }
    let label = [axString(element, kAXTitleAttribute), axString(element, kAXDescriptionAttribute),
                 axString(element, kAXPlaceholderValueAttribute)].first { !$0.isEmpty }
    return MacroAnchor(role: role.replacingOccurrences(of: "AX", with: ""), label: label, textTemplate: nil)
}

func macroText(_ event: CGEvent, key: UInt16, modifiers: CGEventFlags) -> String? {
    if key == 9 && modifiers == .maskCommand { return NSPasteboard.general.string(forType: .string) }
    guard modifiers.intersection([.maskCommand, .maskControl, .maskAlternate]).isEmpty else { return nil }
    var characters = [UniChar](repeating: 0, count: 8)
    var length = 0
    event.keyboardGetUnicodeString(maxStringLength: characters.count, actualStringLength: &length, unicodeString: &characters)
    let text = String(decoding: characters.prefix(length), as: UTF16.self)
    return !text.isEmpty && !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) ? text : nil
}

func macroKeyAllowed(_ key: UInt16, flags: CGEventFlags) -> Bool {
    let shortcut = !flags.intersection([.maskCommand, .maskControl]).isEmpty
    return macroNavigationKeys.contains(key) || macroFunctionKeys.contains(key) ||
           (shortcut && macroShortcutKeys.contains(key))
}

final class MacroCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var loop: CFRunLoop?
    private var tap: CFMachPort?
    private var events: [MacroInput] = []
    private var mouseDown: MacroInput?
    private var recording = false
    private var incomplete = false
    private var applicationId: String?

    func start(applicationId: String?) -> Bool {
        lock.lock()
        let running = loop != nil
        lock.unlock()
        if running { return false }
        let ready = DispatchSemaphore(value: 0)
        Thread.detachNewThread { [self] in
            let types: [CGEventType] = [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
                                        .otherMouseDown, .scrollWheel, .keyDown]
            let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
            let capture = Unmanaged.passUnretained(self).toOpaque()
            guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                                options: .listenOnly, eventsOfInterest: mask,
                                                callback: { _, type, event, ptr in
                if let ptr = ptr {
                    Unmanaged<MacroCapture>.fromOpaque(ptr).takeUnretainedValue().record(type, event)
                }
                return Unmanaged.passUnretained(event)
            }, userInfo: capture),
            let source = CFMachPortCreateRunLoopSource(nil, port, 0) else {
                ready.signal()
                return
            }
            let threadLoop = CFRunLoopGetCurrent()!
            CFRunLoopAddSource(threadLoop, source, .commonModes)
            lock.lock()
            events.removeAll()
            incomplete = false
            mouseDown = nil
            self.applicationId = applicationId
            tap = port
            loop = threadLoop
            recording = true
            lock.unlock()
            ready.signal()
            CFRunLoopRun()
            CFMachPortInvalidate(port)
            lock.lock()
            tap = nil
            loop = nil
            lock.unlock()
        }
        ready.wait()
        lock.lock()
        defer { lock.unlock() }
        return recording
    }

    private func record(_ type: CGEventType, _ event: CGEvent) {
        lock.lock()
        defer { lock.unlock() }
        guard recording else { return }
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            incomplete = true
            if let tap = tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        if events.count >= 250 {
            incomplete = true
            return
        }
        let time = Double(event.timestamp) / 1_000_000
        let modifiers = event.flags.intersection(macroModifierFlags)
        if type == .keyDown {
            guard let front = frontmostApplication(), let window = macroWindow(), window.id == front.bundleIdentifier,
                  applicationId == nil || window.id == applicationId else { return }
            if applicationId != nil {
                let targetPID = event.getIntegerValueField(.eventTargetUnixProcessID)
                guard targetPID == 0 || targetPID == Int64(front.processIdentifier) else { return }
            }
            let key = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
            if key == 15 && modifiers == .maskAlternate { return }
            if (key == 9 && modifiers == .maskCommand) || !macroKeyAllowed(key, flags: modifiers) {
                if let target = macroTextTarget(in: front), let text = macroText(event, key: key, modifiers: modifiers), !text.isEmpty {
                    events.append(MacroInput(kind: "text", window: window, at: time, text: String(text.prefix(4000)), semanticAnchor: target))
                    return
                }
            }
            guard macroKeyAllowed(key, flags: modifiers) else {
                incomplete = true
                return
            }
            if key == 9 && modifiers == .maskCommand { incomplete = true; return }
            events.append(MacroInput(kind: "key", window: window, at: time, key: key, flags: modifiers.rawValue))
            return
        }
        let point = event.location
        if type == .leftMouseUp || type == .rightMouseUp {
            guard var down = mouseDown else { return }
            mouseDown = nil
            let moved = abs(point.x - CGFloat(down.x!)) > 4 || abs(point.y - CGFloat(down.y!)) > 4
            if moved {
                guard type == .leftMouseUp, down.window.contains(point), down.flags == 0 else {
                    incomplete = true
                    return
                }
                down = MacroInput(kind: "drag", window: down.window, at: down.at,
                                  x: down.x, y: down.y, x2: Int(point.x), y2: Int(point.y))
            }
            events.append(down)
            return
        }
        guard let window = macroWindow(at: point), applicationId == nil || window.id == applicationId else { return }
        if type == .scrollWheel {
            let dx = Int32(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2))
            let dy = Int32(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1))
            if dx != 0 || dy != 0 {
                if let previous = events.last, previous.kind == "scroll", previous.window == window,
                   previous.flags == modifiers.rawValue, time - previous.at < 30,
                   previous.x == Int(point.x), previous.y == Int(point.y) {
                    events[events.count - 1].dx = (previous.dx ?? 0) + dx
                    events[events.count - 1].dy = (previous.dy ?? 0) + dy
                } else {
                    events.append(MacroInput(kind: "scroll", window: window, at: time,
                                             x: Int(point.x), y: Int(point.y), flags: modifiers.rawValue, dx: dx, dy: dy))
                }
            }
        } else if type == .leftMouseDown || type == .rightMouseDown {
            let target = inspectElementAtPoint(x: point.x, y: point.y)
            let role = target["role"] as? String
            let label = target["label"] as? String
            let anchor = (target["ok"] as? Bool == true && role?.isEmpty == false && label?.isEmpty == false)
                ? MacroAnchor(role: role, label: label, textTemplate: nil) : nil
            mouseDown = MacroInput(kind: type == .leftMouseDown ? "left" : "right", window: window, at: time,
                                   x: Int(point.x), y: Int(point.y), flags: modifiers.rawValue,
                                   count: Int(event.getIntegerValueField(.mouseEventClickState)), semanticAnchor: anchor)
        } else {
            incomplete = true
        }
    }

    func stop() -> String {
        lock.lock()
        defer { lock.unlock() }
        guard recording else { return "{\"ok\":false,\"error\":\"录制已停止\"}" }
        recording = false
        if let runningLoop = loop { CFRunLoopStop(runningLoop) }
        let actions = (try? JSONEncoder().encode(events)).flatMap {
            try? JSONSerialization.jsonObject(with: $0)
        } ?? []
        let result = jsonString(["ok": true, "steps": actions, "incomplete": incomplete || mouseDown != nil])
        events.removeAll()
        mouseDown = nil
        applicationId = nil
        return result
    }
}

let macroCapture = MacroCapture()

func projectRecordedPoint(px: Int, py: Int, recorded: MacroWindow, live: MacroWindow) -> CGPoint {
    let rw = Double(max(1, recorded.width))
    let rh = Double(max(1, recorded.height))
    let nx = Double(px - recorded.x) / rw
    let ny = Double(py - recorded.y) / rh
    let lx = Double(live.x) + nx * Double(live.width)
    let ly = Double(live.y) + ny * Double(live.height)
    return CGPoint(x: round(lx), y: round(ly))
}

func runMacroStep(_ step: MacroInput) -> String {
    guard AXIsProcessTrusted() else { return "{\"ok\":false,\"error\":\"需要辅助功能权限\"}" }
    guard let window = macroWindow(), window.matchesApp(step.window) else {
        return "{\"ok\":false,\"code\":\"target_changed\",\"error\":\"目标应用窗口尚未置于前台\"}"
    }
    let flags = CGEventFlags(rawValue: step.flags ?? 0).intersection(macroModifierFlags)
    if step.kind == "text", let text = step.text, text.count <= 4000 {
        guard let front = frontmostApplication(), window.id == front.bundleIdentifier,
              let target = macroTextTarget(in: front), window.title == step.window.title,
              step.semanticAnchor?.role == nil || step.semanticAnchor?.role == target.role,
              step.semanticAnchor?.label == nil || step.semanticAnchor?.label == target.label else {
            return "{\"ok\":false,\"code\":\"target_changed\",\"error\":\"录制文本输入框没有焦点\"}"
        }
        typeUnicodeText(text)
        return "{\"ok\":true}"
    }
    if step.kind == "key", let key = step.key, macroKeyAllowed(key, flags: flags),
       let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(14_000)
        up.post(tap: .cghidEventTap)
        return "{\"ok\":true}"
    }
    guard let x = step.x, let y = step.y else { return "{\"ok\":false,\"error\":\"无效的宏动作\"}" }
    let point = projectRecordedPoint(px: x, py: y, recorded: step.window, live: window)
    guard let hit = macroWindow(at: point), hit.id == window.id else {
        return "{\"ok\":false,\"error\":\"目标坐标已被其他窗口遮挡\"}"
    }
    if let anchor = step.semanticAnchor, let role = anchor.role, let label = anchor.label {
        let target = inspectElementAtPoint(x: point.x, y: point.y)
        guard hit.title == window.title, target["ok"] as? Bool == true,
              target["role"] as? String == role, target["label"] as? String == label else {
            return "{\"ok\":false,\"code\":\"target_changed\",\"error\":\"原控件已变化\"}"
        }
    }
    switch step.kind {
    case "left", "right":
        let right = step.kind == "right"
        let button: CGMouseButton = right ? .right : .left
        moveMouse(to: point)
        usleep(12_000)
        guard let down = CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseDown : .leftMouseDown,
                                 mouseCursorPosition: point, mouseButton: button),
              let up = CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseUp : .leftMouseUp,
                               mouseCursorPosition: point, mouseButton: button) else {
            return "{\"ok\":false}"
        }
        for event in [down, up] {
            event.flags = flags
            event.setIntegerValueField(.mouseEventClickState, value: Int64(min(3, max(1, step.count ?? 1))))
            event.post(tap: .cghidEventTap)
            usleep(15_000)
        }
    case "scroll":
        guard let dx = step.dx, let dy = step.dy,
              let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
            return "{\"ok\":false}"
        }
        moveMouse(to: point)
        event.location = point
        event.flags = flags
        event.post(tap: .cghidEventTap)
    case "drag":
        guard let x2 = step.x2, let y2 = step.y2 else {
            return "{\"ok\":false,\"error\":\"无效的拖拽终点\"}"
        }
        let endPt = projectRecordedPoint(px: x2, py: y2, recorded: step.window, live: window)
        guard window.contains(endPt) else {
            return "{\"ok\":false,\"error\":\"拖动终点不在目标窗口内\"}"
        }
        dragMouse(along: [point, endPt], durationMs: 210)
    default:
        return "{\"ok\":false,\"error\":\"无效的宏动作\"}"
    }
    return "{\"ok\":true}"
}

func handleCommand(_ cArgs: [String]) -> String {
    let cmd = cArgs.first ?? "help"

    switch cmd {
    case "permissions":
        let ax = AXIsProcessTrusted()
        let scr = CGPreflightScreenCaptureAccess()
        return jsonString(["accessibility": ax, "screenRecording": scr, "inputMonitoring": CGPreflightListenEventAccess()])

    case "request-permissions":
        switch cArgs.dropFirst().first {
        case "accessibility":
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        case "screen-recording":
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        case "input-monitoring":
            if !CGPreflightListenEventAccess() { _ = CGRequestListenEventAccess() }
        default:
            return "{\"requested\":false}"
        }
        return "{\"requested\":true}"

    case "window-text":
        if (2...3).contains(cArgs.count), #available(macOS 14.0, *) {
            return jsonString(readWindowText(application: cArgs[1], floating: cArgs.count == 3 && cArgs[2] == "floating"))
        }
        return "{\"ok\":false,\"error\":\"window_text_unavailable\"}"

    case "clipboard-version":
        return jsonString(["version": NSPasteboard.general.changeCount])

    case "clipboard-write-files":
        guard cArgs.count == 3, let originalVersion = Int(cArgs[2]),
              let data = cArgs[1].data(using: .utf8),
              let paths = try? JSONDecoder().decode([String].self, from: data),
              !paths.isEmpty else {
            return "{\"ok\":false,\"error\":\"invalid_file_paths\"}"
        }
        let urls = paths.compactMap { p -> NSURL? in
            var isDir: ObjCBool = false
            return FileManager.default.fileExists(atPath: p, isDirectory: &isDir) ? NSURL(fileURLWithPath: p) : nil
        }
        guard urls.count == paths.count else {
            return "{\"ok\":false,\"error\":\"files_not_found\"}"
        }
        let pb = NSPasteboard.general
        guard pb.changeCount == originalVersion else {
            return "{\"ok\":false,\"error\":\"clipboard_changed\"}"
        }
        pb.clearContents()
        let wrote = pb.writeObjects(urls)
        return jsonString(["ok": wrote, "count": urls.count, "version": pb.changeCount])

    case "window-input":
        guard AXIsProcessTrusted(), cArgs.count >= 5, let number = CGWindowID(cArgs[2]),
              let target = visibleWindow(), target.window.id == cArgs[1] else {
            return "{\"ok\":false,\"error\":\"window_changed\"}"
        }
        if cArgs[3] == "key", target.number == number,
           ["cmd+f", "cmd+k", "cmd+v", "cmd+a", "ctrl+g", "cmd+shift+a", "space", "cmd+right", "cmd+left", "escape", "enter", "return", "cmd+enter"].contains(cArgs[4]) {
            let combo = cArgs[4] == "return" ? "enter" : cArgs[4]
            return jsonString(["ok": pressKeyCombo(combo).ok])
        }
        if cArgs[3] == "click", cArgs.count == 6, let x = Double(cArgs[4]), let y = Double(cArgs[5]),
           x.isFinite, y.isFinite, let hit = visibleWindow(at: CGPoint(x: x, y: y), includeFloating: true),
           hit.number == number, hit.window.id == cArgs[1] {
            clickMouse(at: CGPoint(x: x, y: y), button: "left", count: 1)
            return "{\"ok\":true}"
        }
        let paste = cArgs[3] == "verified-paste"
        if target.number == number, #available(macOS 14.0, *),
           (paste && cArgs.count == 7) || (["verified-enter", "verified-click"].contains(cArgs[3]) && (5...6).contains(cArgs.count)) {
            struct Anchor: Decodable { let text: String; let x: Int; let y: Int }
            struct Draft: Decodable {
                let left, right, top, bottom: Double
                let texts: [String]
            }
            let click = cArgs[3] == "verified-click"
            let decoder = JSONDecoder()
            guard let anchors = try? decoder.decode([Anchor].self, from: Data(cArgs[4].utf8)),
                  ((click ? 2 : 1)...32).contains(anchors.count), let last = anchors.last else {
                return "{\"ok\":false,\"error\":\"missing_window_evidence\"}"
            }
            let observation = readWindowText(application: cArgs[1])
            guard observation["windowId"] as? CGWindowID == number,
                  observation["searchFocused"] as? Bool == false,
                  let blocks = observation["blocks"] as? [[String: Any]] else {
                return "{\"ok\":false,\"error\":\"window_evidence_changed\"}"
            }
            // The original lines can remain visible after an extra line is added.
            // Compare all text in the editor, then require a unique location for every anchor.
            if cArgs.count >= 6 {
                guard let draft = try? decoder.decode(Draft.self, from: Data(cArgs[5].utf8)),
                      draft.left < draft.right, draft.top < draft.bottom, paste || !draft.texts.isEmpty else {
                    return "{\"ok\":false,\"error\":\"missing_window_evidence\"}"
                }
                let current: [String] = blocks.compactMap { block in
                    guard let x = block["x"] as? Int, let y = block["y"] as? Int,
                          (draft.left..<draft.right).contains(Double(x)),
                          (draft.top..<draft.bottom).contains(Double(y)) else { return nil }
                    return block["text"] as? String
                }
                guard current.sorted() == draft.texts.sorted() else {
                    return "{\"ok\":false,\"error\":\"window_evidence_changed\"}"
                }
            }
            var used = Set<Int>()
            for anchor in anchors {
                let hits = blocks.indices.filter { index in
                    let block = blocks[index]
                    guard let text = block["text"] as? String, let x = block["x"] as? Int, let y = block["y"] as? Int,
                          let confidence = block["confidence"] as? Double,
                          confidence >= (click ? 0.85 : 0.72) else { return false }
                    return text == anchor.text && abs(Double(x) - Double(anchor.x)) <= 6 &&
                        abs(Double(y) - Double(anchor.y)) <= 6
                }
                guard hits.count == 1, let hit = hits.first, used.insert(hit).inserted else {
                    return "{\"ok\":false,\"error\":\"window_evidence_changed\"}"
                }
            }
            guard visibleWindow()?.number == number else {
                return "{\"ok\":false,\"error\":\"window_changed\"}"
            }
            if paste {
                struct Payload: Decodable { let filePath: String?; let text: String? }
                guard let payload = try? decoder.decode(Payload.self, from: Data(cArgs[6].utf8)) else {
                    return "{\"ok\":false,\"error\":\"missing_clipboard_evidence\"}"
                }
                let board = NSPasteboard.general
                let version = board.changeCount
                let matches: Bool
                if let file = payload.filePath, payload.text == nil {
                    let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]
                    matches = urls?.count == 1 && urls?.first?.path == file
                } else if let text = payload.text, payload.filePath == nil {
                    matches = !text.isEmpty && board.string(forType: .string) == text && board.availableType(from: [.fileURL]) == nil
                } else {
                    matches = false
                }
                guard matches, board.pasteboardItems?.count == 1, board.changeCount == version,
                      visibleWindow()?.number == number else {
                    return "{\"ok\":false,\"error\":\"paste_target_changed\"}"
                }
                return jsonString(["ok": pressKeyCombo("cmd+v").ok])
            }
            if !click { return jsonString(["ok": pressKeyCombo("enter").ok]) }
            let point = CGPoint(x: last.x, y: last.y)
            guard visibleWindow(at: point, includeFloating: true)?.number == number else {
                return "{\"ok\":false,\"error\":\"window_evidence_changed\"}"
            }
            clickMouse(at: point, button: "left", count: 1)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false,\"error\":\"window_point_not_available\"}"

    case "macro-start":
        return macroCapture.start(applicationId: cArgs.count == 2 ? cArgs[1] : nil) ? "{\"ok\":true}" :
            "{\"ok\":false,\"error\":\"无法读取桌面输入，请检查输入监控权限\"}"

    case "macro-stop":
        return macroCapture.stop()

    case "macro-current":
        guard let window = macroWindow(), let data = try? JSONEncoder().encode(window),
              let object = try? JSONSerialization.jsonObject(with: data) else { return "{\"ok\":false}" }
        return jsonString(["ok": true, "window": object])

    case "macro-focus":
        guard cArgs.count == 2, let target = NSRunningApplication.runningApplications(withBundleIdentifier: cArgs[1]).first
        else { return "{\"ok\":false,\"error\":\"目标应用尚未打开\"}" }
        if !target.isActive { _ = target.activate(options: []) }
        return "{\"ok\":true}"

    case "macro-step":
        guard cArgs.count == 2, let step = try? JSONDecoder().decode(MacroInput.self, from: Data(cArgs[1].utf8)) else {
            return "{\"ok\":false,\"error\":\"无效的宏记录\"}"
        }
        return runMacroStep(step)

    case "personal-agenda":
        guard cArgs.count == 2, let input = Data(base64Encoded: cArgs[1]),
              let request = try? JSONSerialization.jsonObject(with: input) as? [String: Any] else {
            return jsonString(["ok": false, "error": "无效的日程指令"])
        }
        return runPersonalAgenda(request)

    case "ping":
        return "{\"ok\":true}"

    case "mouse-pos":
        let pt = currentMouseTopLeft()
        return String(format: "{\"x\":%.1f,\"y\":%.1f}", pt.x, pt.y)

    case "move":
        if cArgs.count >= 3, let x = Double(cArgs[1]), let y = Double(cArgs[2]) {
            moveMouse(to: CGPoint(x: x, y: y))
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "click":
        if cArgs.count >= 3, let x = Double(cArgs[1]), let y = Double(cArgs[2]) {
            let mode = cArgs.count >= 4 ? cArgs[3].lowercased() : "left"
            let mods = cArgs.count >= 5 ? cArgs[4] : ""
            let btn: String
            let cnt: Int
            switch mode {
            case "right": btn = "right"; cnt = 1
            case "middle": btn = "middle"; cnt = 1
            case "double": btn = "left"; cnt = 2
            case "triple": btn = "left"; cnt = 3
            default: btn = "left"; cnt = 1
            }
            clickMouse(at: CGPoint(x: x, y: y), button: btn, count: cnt, modifiersRaw: mods)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "drag":
        if cArgs.count >= 5,
           let x1 = Double(cArgs[1]), let y1 = Double(cArgs[2]),
           let x2 = Double(cArgs[3]), let y2 = Double(cArgs[4]) {
            let mods = cArgs.count >= 6 ? cArgs[5] : ""
            dragMouse(along: [CGPoint(x: x1, y: y1), CGPoint(x: x2, y: y2)], durationMs: 210, modifiersRaw: mods)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "drag-path":
        guard cArgs.count >= 3, let data = cArgs[1].data(using: .utf8),
              let pairs = try? JSONDecoder().decode([[Int32]].self, from: data),
              (2...8).contains(pairs.count), pairs.allSatisfy({ $0.count == 2 }),
              let duration = Int(cArgs[2]), (80...1600).contains(duration) else {
            return "{\"ok\":false,\"error\":\"invalid drag path\"}"
        }
        let mods = cArgs.count >= 4 ? cArgs[3] : ""
        dragMouse(along: pairs.map { CGPoint(x: Int($0[0]), y: Int($0[1])) }, durationMs: duration, modifiersRaw: mods)
        return "{\"ok\":true}"

    case "scroll":
        if cArgs.count >= 4, let x = Double(cArgs[1]), let y = Double(cArgs[2]), let dy = Int32(cArgs[3]) {
            let dx = (cArgs.count >= 5 ? Int32(cArgs[4]) : nil) ?? 0
            scrollAt(pt: CGPoint(x: x, y: y), deltaY: dy, deltaX: dx)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "type-b64":
        if cArgs.count >= 2, let data = Data(base64Encoded: cArgs[1]), let str = String(data: data, encoding: .utf8) {
            typeUnicodeText(str)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "key":
        if cArgs.count >= 2 {
            let res = pressKeyCombo(cArgs[1])
            if res.ok {
                return "{\"ok\":true}"
            } else {
                return jsonString(["ok": false, "error": res.error ?? "key failed"])
            }
        }
        return "{\"ok\":false}"

    case "element-at":
        if cArgs.count >= 3, let x = Double(cArgs[1]), let y = Double(cArgs[2]) {
            return jsonString(inspectElementAtPoint(x: x, y: y))
        }
        return "{\"ok\":false}"

    case "capture-memory":
        if cArgs.count >= 4, let dispId = UInt32(cArgs[1]), let maxW = Int(cArgs[2]) {
            if #available(macOS 14.0, *) {
                return jsonString(captureCleanDisplaySC(displayId: dispId, maxWidth: maxW, outPath: nil, withOcr: cArgs[3] == "1"))
            }
            return "{\"ok\":false,\"error\":\"requires_macos_14\"}"
        }
        return "{\"ok\":false,\"error\":\"invalid_args\"}"

    case "capture-clean":
        if cArgs.count >= 4,
           let dispId = UInt32(cArgs[1]),
           let maxW = Int(cArgs[2]) {
            let outPath = cArgs[3]
            let withOcr = cArgs.count >= 5 && cArgs[4] == "1"
            if #available(macOS 14.0, *) {
                return jsonString(captureCleanDisplaySC(displayId: dispId, maxWidth: maxW, outPath: outPath, withOcr: withOcr))
            } else {
                return "{\"ok\":false,\"error\":\"requires_macos_14\"}"
            }
        }
        return "{\"ok\":false,\"error\":\"invalid_args\"}"

    case "ocr-file":
        if cArgs.count >= 6,
           let dx = Double(cArgs[2]),
           let dy = Double(cArgs[3]),
           let dw = Double(cArgs[4]),
           let dh = Double(cArgs[5]) {
            let imgPath = cArgs[1]
            guard let nsImg = NSImage(contentsOfFile: imgPath),
                  let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                return "{\"ok\":false,\"ocr\":[]}"
            }
            let bounds = CGRect(x: dx, y: dy, width: dw, height: dh)
            let mode = cArgs.dropFirst(6).first
            let ocr = performVisionOCR(cgImage: cgImg, displayBounds: bounds,
                                       useCPU: mode == "cpu" || mode == "digits", quickDigits: mode == "digits")
            return jsonString(["ok": true, "ocr": ocr])
        }
        return "{\"ok\":false,\"ocr\":[]}"

    case "ax-background-press":
        guard AXIsProcessTrusted(), cArgs.count == 5, let app = exactBackgroundApp(cArgs[1]),
              let window = backgroundWindow(for: app), windowIdentity(window, for: app) == cArgs[2],
              let item = cachedElementsByRef[cArgs[3]], belongsToWindow(item.axElement, window, app),
              let bytes = Data(base64Encoded: cArgs[4]), let expected = String(data: bytes, encoding: .utf8),
              item.label == expected else { return "{\"ok\":false}" }
        let live = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute]
            .map { axString(item.axElement, $0) }.first { !$0.isEmpty }
        guard let live, live == expected else { return "{\"ok\":false}" }
        return jsonString(["ok": AXUIElementPerformAction(item.axElement, kAXPressAction as CFString) == .success])

    case "ax-background-tree", "ax-tree":
        let appQuery = cArgs.count >= 2 ? cArgs[1] : "auto"
        guard AXIsProcessTrusted() else {
            return "{\"trusted\":false,\"elements\":[]}"
        }
        let backgroundApp = cmd == "ax-background-tree" ? exactBackgroundApp(appQuery) : nil
        let window = backgroundApp.flatMap { backgroundWindow(for: $0) }
        if cmd == "ax-background-tree", window == nil { return "{\"trusted\":false,\"elements\":[]}" }
        let items = collectIndexedElements(appQuery: appQuery, updateCache: true).filter { item in
            guard let backgroundApp, let window else { return true }
            return belongsToWindow(item.axElement, window, backgroundApp)
        }
        let serialized: [[String: Any]] = items.map { it in
            [
                "ref": it.refId,
                "app": it.appName,
                "role": it.role,
                "label": it.label,
                "value": it.value,
                "x": it.x,
                "y": it.y,
                "w": it.w,
                "h": it.h
            ]
        }
        var result: [String: Any] = ["trusted": true, "elements": serialized]
        if let backgroundApp, let window {
            result["windowId"] = windowIdentity(window, for: backgroundApp)
            result["windowTitle"] = axString(window, kAXTitleAttribute)
        }
        return jsonString(result, fallback: "{\"trusted\":true,\"elements\":[]}")

    case "ax-act":
        guard AXIsProcessTrusted(), cArgs.count >= 4 else {
            return "{\"ok\":false,\"error\":\"untrusted or invalid args\"}"
        }
        let appQuery = cArgs[1]
        let selector = cArgs[2].replacingOccurrences(of: "@", with: "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let actKind = cArgs[3]

        if actKind == "target-verified" {
            guard cArgs.count >= 5, let data = Data(base64Encoded: cArgs[4]),
                  let target = (try? JSONSerialization.jsonObject(with: data)) as? [String: String],
                  let cached = cachedElementsByRef[selector], let front = frontmostApplication(), !isSelfApp(front),
                  cached.appName == front.localizedName, cached.appName.caseInsensitiveCompare(appQuery) == .orderedSame,
                  let window = focusedWindow(for: front), windowIdentity(window, for: front) == target["windowId"] else {
                return "{\"ok\":false,\"error\":\"target window changed\"}"
            }
            let el = cached.axElement
            var pid: pid_t = 0
            var enabled: CFTypeRef?
            let role = axString(el, kAXRoleAttribute).replacingOccurrences(of: "AX", with: "")
            let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute]
                .map { axString(el, $0) }.first { !$0.isEmpty }
            guard AXUIElementGetPid(el, &pid) == .success, pid == front.processIdentifier,
                  AXUIElementCopyAttributeValue(el, kAXEnabledAttribute as CFString, &enabled) != .success || (enabled as? Bool) != false,
                  role == target["role"], label == target["label"], label != nil else {
                return "{\"ok\":false,\"error\":\"target changed or disabled\"}"
            }
            switch target["kind"] {
            case "set_value":
                guard let value = target["value"], role == "TextField" || role == "TextArea" || role == "ComboBox",
                      AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFTypeRef) == .success else {
                    return "{\"ok\":false,\"error\":\"value pattern unavailable\"}"
                }
                return jsonString(["ok": true, "method": "AXSetValue"])
            case "focus":
                return jsonString(["ok": AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success, "method": "AXFocus"])
            case "right_click":
                return jsonString(["ok": AXUIElementPerformAction(el, kAXShowMenuAction as CFString) == .success, "method": "AXShowMenu"])
            default: return "{\"ok\":false,\"error\":\"unsupported action\"}"
            }
        }

        if actKind == "press-verified" {
            guard cArgs.count >= 5, let cached = cachedElementsByRef[selector],
                  let data = Data(base64Encoded: cArgs[4]), let expected = String(data: data, encoding: .utf8),
                  let front = frontmostApplication(), !isSelfApp(front),
                  cached.appName == front.localizedName,
                  cached.appName.caseInsensitiveCompare(appQuery) == .orderedSame else {
                return "{\"ok\":false,\"error\":\"target unavailable\"}"
            }
            if cArgs.count >= 6 {
                guard let window = focusedWindow(for: front), windowIdentity(window, for: front) == cArgs[5] else {
                    return "{\"ok\":false,\"error\":\"window changed\"}"
                }
            }
            var pid: pid_t = 0
            guard AXUIElementGetPid(cached.axElement, &pid) == .success, pid == front.processIdentifier else {
                return "{\"ok\":false,\"error\":\"target changed\"}"
            }
            let el = cached.axElement
            var enabled: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXEnabledAttribute as CFString, &enabled) == .success,
               let value = enabled as? Bool, !value {
                return "{\"ok\":false,\"error\":\"target disabled\"}"
            }
            let evidence = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute, kAXValueAttribute]
                .map { axString(el, $0) }.first { !$0.isEmpty }
            guard evidence == expected, AXUIElementPerformAction(el, kAXPressAction as CFString) == .success else {
                return "{\"ok\":false,\"error\":\"target changed or is not actionable\"}"
            }
            return jsonString(["ok": true, "method": "AXPress"])
        }

        // 1. Check stateful cache first so @uN never drifts due to transient UI mutations!
        var matched: IndexedElement? = nil
        if let cached = cachedElementsByRef[selector] {
            let liveRole = axString(cached.axElement, kAXRoleAttribute)
            let appMatches = (appQuery.isEmpty || appQuery.lowercased() == "auto" ||
                              cached.appName.lowercased().contains(appQuery.lowercased()) ||
                              appQuery.lowercased().contains(cached.appName.lowercased()))
            if !liveRole.isEmpty && appMatches {
                // Refresh live coordinates in case window scrolled slightly
                let (lpt, lsz) = axFrame(cached.axElement)
                let lx = lsz.width >= 2 ? Int(round(lpt.x + lsz.width * 0.5)) : cached.x
                let ly = lsz.height >= 2 ? Int(round(lpt.y + lsz.height * 0.5)) : cached.y
                matched = IndexedElement(
                    refId: cached.refId,
                    appName: cached.appName,
                    role: cached.role,
                    label: cached.label,
                    value: cached.value,
                    x: lx,
                    y: ly,
                    w: lsz.width >= 2 ? Int(round(lsz.width)) : cached.w,
                    h: lsz.height >= 2 ? Int(round(lsz.height)) : cached.h,
                    axElement: cached.axElement
                )
            }
        }

        // 2. Fallback to fresh semantic scan by ref or label if not in cache
        if matched == nil {
            let items = collectIndexedElements(appQuery: appQuery, updateCache: true)
            matched = items.first(where: { $0.refId.lowercased() == selector })
                ?? items.first(where: { $0.label.lowercased() == selector && $0.role != "StaticText" })
                ?? items.first(where: { !$0.label.isEmpty && $0.label.lowercased().contains(selector) && $0.role != "StaticText" })
        }

        guard let target = matched else {
            return "{\"ok\":false,\"error\":\"element not found\"}"
        }

        switch actKind {
        case "set-value-b64":
            guard cArgs.count >= 5,
                  let data = Data(base64Encoded: cArgs[4]),
                  let valStr = String(data: data, encoding: .utf8) else {
                return "{\"ok\":false,\"error\":\"invalid base64 value\"}"
            }
            _ = AXUIElementSetAttributeValue(target.axElement, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let res = AXUIElementSetAttributeValue(target.axElement, kAXValueAttribute as CFString, valStr as CFTypeRef)
            if res == .success {
                _ = AXUIElementPerformAction(target.axElement, kAXConfirmAction as CFString)
                return jsonString(["ok": true, "method": "AXSetValue", "label": target.label, "x": target.x, "y": target.y])
            } else {
                clickMouse(at: CGPoint(x: target.x, y: target.y), button: "left", count: 1)
                usleep(35_000)
                _ = pressKeyCombo("cmd+a")
                usleep(20_000)
                _ = pressKeyCombo("backspace")
                usleep(20_000)
                typeUnicodeText(valStr)
                return jsonString(["ok": true, "method": "SelectAllAndTypeFallback", "label": target.label, "x": target.x, "y": target.y])
            }

        case "right-click", "show-menu":
            let menuRes = AXUIElementPerformAction(target.axElement, kAXShowMenuAction as CFString)
            if menuRes == .success {
                return jsonString(["ok": true, "method": "AXShowMenu", "label": target.label, "x": target.x, "y": target.y])
            } else {
                clickMouse(at: CGPoint(x: target.x, y: target.y), button: "right", count: 1)
                return jsonString(["ok": true, "method": "RightClickFallback", "label": target.label, "x": target.x, "y": target.y])
            }

        case "focus":
            let focRes = AXUIElementSetAttributeValue(target.axElement, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if focRes == .success {
                return jsonString(["ok": true, "method": "AXFocus", "label": target.label, "x": target.x, "y": target.y])
            } else {
                clickMouse(at: CGPoint(x: target.x, y: target.y), button: "left", count: 1)
                return jsonString(["ok": true, "method": "ClickFocusFallback", "label": target.label, "x": target.x, "y": target.y])
            }

        default:
            let pressRes = AXUIElementPerformAction(target.axElement, kAXPressAction as CFString)
            if pressRes == .success {
                return jsonString(["ok": true, "method": "AXPress", "label": target.label, "x": target.x, "y": target.y])
            }
            let confirmRes = AXUIElementPerformAction(target.axElement, kAXConfirmAction as CFString)
            if confirmRes == .success {
                return jsonString(["ok": true, "method": "AXConfirm", "label": target.label, "x": target.x, "y": target.y])
            }
            clickMouse(at: CGPoint(x: target.x, y: target.y), button: "left", count: 1)
            return jsonString(["ok": true, "method": "CoordinateFallback", "label": target.label, "x": target.x, "y": target.y])
        }

    case "observe-context":
        let mousePt = currentMouseTopLeft()
        let mouseDown = NSEvent.pressedMouseButtons != 0
        guard let front = frontmostApplication() else {
            return "{\"trusted\":false,\"isSelf\":true}"
        }
        let appName = front.localizedName ?? ""
        if isSelfApp(front) {
            return jsonString([
                "trusted": AXIsProcessTrusted(),
                "isSelf": true,
                "appName": appName,
                "mouseDown": mouseDown,
                "mouseX": Int(round(mousePt.x)),
                "mouseY": Int(round(mousePt.y))
            ])
        }

        var winTitle = ""
        var windowId = ""
        var modalRole = ""
        var focusedId = ""
        var focusedRole = ""
        var focusedLabel = ""
        var selectedText = ""
        let trusted = AXIsProcessTrusted()

        if trusted {
            let axApp = AXUIElementCreateApplication(front.processIdentifier)
            AXUIElementSetMessagingTimeout(axApp, 0.25)
            if let window = focusedWindow(for: front) {
                winTitle = axString(window, kAXTitleAttribute)
                windowId = windowIdentity(window, for: front)
                let role = axString(window, kAXRoleAttribute)
                let subrole = axString(window, kAXSubroleAttribute)
                if ["AXSheet", "AXDialog", "AXSystemDialog"].contains(role) { modalRole = role }
                else if ["AXSheet", "AXDialog", "AXSystemDialog"].contains(subrole) { modalRole = subrole }
            }
            var focRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focRef) == .success, let f = focRef {
                let fel = f as! AXUIElement
                var ancestor = fel
                for _ in 0..<10 where modalRole.isEmpty {
                    let role = axString(ancestor, kAXRoleAttribute)
                    if ["AXSheet", "AXDialog", "AXSystemDialog"].contains(role) { modalRole = role; break }
                    if role == "AXWindow" { break }
                    var parent: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(ancestor, kAXParentAttribute as CFString, &parent) == .success,
                          let parent = parent else { break }
                    ancestor = parent as! AXUIElement
                }
                focusedId = String(CFHash(fel))
                focusedRole = axString(fel, kAXRoleAttribute).replacingOccurrences(of: "AX", with: "")
                let t = axString(fel, kAXTitleAttribute)
                let desc = axString(fel, kAXDescriptionAttribute)
                let val = axString(fel, kAXValueAttribute)
                focusedLabel = [t, desc, axString(fel, kAXPlaceholderValueAttribute), String(val.prefix(60))].first { !$0.isEmpty } ?? ""
                selectedText = String(axString(fel, kAXSelectedTextAttribute).prefix(1600))
            }
        }

        return jsonString([
            "trusted": trusted,
            "isSelf": false,
            "appName": appName,
            "windowTitle": String(winTitle.prefix(120)),
            "windowId": windowId,
            "modalRole": modalRole,
            "focusedId": focusedId,
            "focusedRole": focusedRole,
            "focusedLabel": String(focusedLabel.prefix(90)),
            "selectedText": selectedText,
            "mouseDown": mouseDown,
            "mouseX": Int(round(mousePt.x)),
            "mouseY": Int(round(mousePt.y))
        ])

    case "transcribe-wav":
        guard cArgs.count >= 2 else {
            return "{\"ok\":false,\"error\":\"missing wav path\"}"
        }
        let wavPath = cArgs[1]
        let url = URL(fileURLWithPath: wavPath)
        guard FileManager.default.fileExists(atPath: wavPath) else {
            return "{\"ok\":false,\"error\":\"wav file not found\"}"
        }

        var authStatus = SFSpeechRecognizer.authorizationStatus()
        if authStatus == .notDetermined {
            let authSem = DispatchSemaphore(value: 0)
            SFSpeechRecognizer.requestAuthorization { st in
                authStatus = st
                authSem.signal()
            }
            _ = authSem.wait(timeout: .now() + 6.0)
        }

        guard authStatus == .authorized else {
            return "{\"ok\":false,\"error\":\"请在系统设置 -> 隐私与安全性 -> 语音识别 中允许授权\"}"
        }

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            return "{\"ok\":false,\"error\":\"系统原生语音识别引擎暂不可用\"}"
        }

        let req = SFSpeechURLRecognitionRequest(url: url)
        req.shouldReportPartialResults = false
        if recognizer.supportsOnDeviceRecognition {
            req.requiresOnDeviceRecognition = true
        }

        var finalTranscript = ""
        var errMsg = ""
        var finished = false

        let task = recognizer.recognitionTask(with: req) { result, error in
            if let r = result, r.isFinal {
                finalTranscript = r.bestTranscription.formattedString
                finished = true
            } else if let e = error {
                if finalTranscript.isEmpty {
                    errMsg = e.localizedDescription
                }
                finished = true
            }
        }

        let deadline = Date().addingTimeInterval(9.0)
        while !finished && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        task.cancel()

        let outObj: [String: Any] = finalTranscript.isEmpty
            ? ["ok": false, "error": errMsg.isEmpty ? "未识别到清晰语音内容" : errMsg]
            : ["ok": true, "text": finalTranscript, "engine": recognizer.supportsOnDeviceRecognition ? "macos_on_device_speech" : "macos_speech"]
        return jsonString(outObj)

    default:
        return "{\"error\":\"unknown command\"}"
    }
}

let cliArgs = Array(CommandLine.arguments.dropFirst())
if cliArgs.first == "daemon" {
    // Keep AppKit notifications on the main run loop while the reader blocks on stdin.
    let keepAlive = Port()
    RunLoop.main.add(keepAlive, forMode: .default)
    Thread.detachNewThread {
        while let line = readLine(strippingNewline: true) {
            if line.isEmpty { continue }
            DispatchQueue.main.sync {
                autoreleasepool {
                    guard let data = line.data(using: .utf8),
                          let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let id = request["id"] else { return }
                    let rawArgs = (request["args"] as? [Any]) ?? []
                    let args = rawArgs.map { "\($0)" }
                    print(jsonString(["id": id, "raw": handleCommand(args)]))
                    fflush(stdout)
                }
            }
        }
        DispatchQueue.main.async { CFRunLoopStop(CFRunLoopGetMain()) }
    }
    CFRunLoopRun()
} else {
    print(handleCommand(cliArgs))
}

func runPersonalAgenda(_ request: [String: Any]) -> String {
    let store = EKEventStore()
    let action = request["action"] as? String ?? "list"
    let ask = request["ask"] as? Bool ?? false
    let iso = ISO8601DateFormatter()
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    func date(_ key: String) -> Date? {
        guard let value = request[key] as? String else { return nil }
        return withFraction.date(from: value) ?? iso.date(from: value)
    }
    func allowed(_ entity: EKEntityType) -> Bool {
        let status = EKEventStore.authorizationStatus(for: entity)
        if #available(macOS 14, *) {
            if status == .fullAccess { return true }
        } else if status == .authorized { return true }
        guard ask, status == .notDetermined else { return false }
        let semaphore = DispatchSemaphore(value: 0)
        let callback: (Bool, Error?) -> Void = { _, _ in semaphore.signal() }
        if #available(macOS 14, *) {
            if entity == .event {
                store.requestFullAccessToEvents(completion: callback)
            } else {
                store.requestFullAccessToReminders(completion: callback)
            }
        } else {
            store.requestAccess(to: entity, completion: callback)
        }
        guard semaphore.wait(timeout: .now() + 50) == .success else { return false }
        store.reset()
        if #available(macOS 14, *) { return EKEventStore.authorizationStatus(for: entity) == .fullAccess }
        return EKEventStore.authorizationStatus(for: entity) == .authorized
    }
    let title = (request["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    do {
        switch action {
        case "event":
            guard !title.isEmpty, let start = date("start"), let end = date("end"), end > start else {
                return jsonString(["ok": false, "error": "请提供标题和带时区的开始、结束时间。"])
            }
            guard allowed(.event), let calendar = store.defaultCalendarForNewEvents else {
                return jsonString(["ok": false, "error": "日历权限未开启或没有可写的默认日历。"])
            }
            let event = EKEvent(eventStore: store)
            event.calendar = calendar
            event.title = title
            event.startDate = start
            event.endDate = end
            try store.save(event, span: .thisEvent, commit: true)
            guard let id = event.eventIdentifier, store.event(withIdentifier: id)?.title == title else {
                return jsonString(["ok": false, "error": "事件保存后未能读回，请在日历中核对。"])
            }
            return jsonString(["ok": true, "id": id, "title": title])
        case "reminder":
            guard !title.isEmpty else { return jsonString(["ok": false, "error": "请提供提醒标题。"]) }
            guard allowed(.reminder), let calendar = store.defaultCalendarForNewReminders() else {
                return jsonString(["ok": false, "error": "提醒事项权限未开启或没有可写的默认列表。"])
            }
            let reminder = EKReminder(eventStore: store)
            reminder.calendar = calendar
            reminder.title = title
            if let due = date("due") {
                reminder.dueDateComponents = Calendar.current.dateComponents([.calendar, .timeZone, .year, .month, .day, .hour, .minute], from: due)
            }
            try store.save(reminder, commit: true)
            let id = reminder.calendarItemIdentifier
            guard store.calendarItem(withIdentifier: id)?.title == title else {
                return jsonString(["ok": false, "error": "提醒保存后未能读回，请在提醒事项中核对。"])
            }
            return jsonString(["ok": true, "id": id, "title": title])
        case "list":
            let from = date("start") ?? Calendar.current.startOfDay(for: Date())
            let until = date("end") ?? Calendar.current.date(byAdding: .day, value: 1, to: from)!
            var result: [String: Any] = ["ok": true]
            var errors: [String] = []
            if request["calendar"] as? Bool == true {
                if allowed(.event) {
                    let predicate = store.predicateForEvents(withStart: from, end: until, calendars: nil)
                    result["events"] = store.events(matching: predicate).sorted { $0.startDate < $1.startDate }.prefix(30).map {
                        ["id": ($0.eventIdentifier ?? "") + "@" + iso.string(from: $0.occurrenceDate ?? $0.startDate),
                         "title": $0.title ?? "", "start": iso.string(from: $0.startDate),
                         "end": iso.string(from: $0.endDate), "calendar": $0.calendar.title]
                    }
                } else { errors.append("日历读取权限未开启。") }
            }
            if request["reminders"] as? Bool == true {
                if allowed(.reminder) {
                    let predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: until, calendars: nil)
                    let lock = NSLock()
                    let semaphore = DispatchSemaphore(value: 0)
                    var fetched: [EKReminder]?
                    let completion = store.fetchReminders(matching: predicate) { items in
                        lock.lock()
                        fetched = items
                        lock.unlock()
                        semaphore.signal()
                    }
                    if semaphore.wait(timeout: .now() + 6) == .success {
                        lock.lock()
                        let items = fetched ?? []
                        lock.unlock()
                        result["reminders"] = items.sorted {
                            ($0.dueDateComponents?.date ?? .distantFuture) < ($1.dueDateComponents?.date ?? .distantFuture)
                        }.prefix(30).map { item -> [String: Any] in
                            var value = ["title": item.title ?? "", "list": item.calendar.title]
                            if let due = item.dueDateComponents?.date { value["due"] = iso.string(from: due) }
                            return value
                        }
                    } else {
                        store.cancelFetchRequest(completion)
                        errors.append("提醒事项读取超时。")
                    }
                } else { errors.append("提醒事项读取权限未开启。") }
            }
            result["errors"] = errors
            return jsonString(result)
        default:
            return jsonString(["ok": false, "error": "未知的日程操作。"])
        }
    } catch {
        return jsonString(["ok": false, "error": error.localizedDescription])
    }
}
