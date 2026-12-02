import Cocoa
import ApplicationServices
import CoreGraphics
import Speech

// PetPilot v2 Semantic Native Driver (macOS)
// Key capability: Inspects ANY target app by name/PID (excluding PetPilot/Electron), builds @u1..@uN semantic ref tree,
// and executes native AXPress / AXSetValue directly WITHOUT hijacking the physical mouse or taking screenshots!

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

func currentMouseTopLeft() -> CGPoint {
    if let ev = CGEvent(source: nil) { return ev.location }
    let h = NSScreen.screens.first?.frame.height ?? 1080
    let nsLoc = NSEvent.mouseLocation
    return CGPoint(x: nsLoc.x, y: h - nsLoc.y)
}

func moveMouse(to pt: CGPoint) {
    if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        ev.post(tap: .cghidEventTap)
    }
}

func clickMouse(at pt: CGPoint, button: String, count: Int) {
    moveMouse(to: pt)
    usleep(20_000)
    let isRight = (button == "right")
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let cgBtn: CGMouseButton = isRight ? .right : .left

    for c in 1...max(1, count) {
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
           let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            down.post(tap: .cghidEventTap)
            usleep(20_000)
            up.post(tap: .cghidEventTap)
            if c < count { usleep(30_000) }
        }
    }
}

func dragMouse(from p1: CGPoint, to p2: CGPoint) {
    moveMouse(to: p1)
    usleep(25_000)
    guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left) else { return }
    down.post(tap: .cghidEventTap)
    for i in 1...12 {
        let t = CGFloat(i) / 12.0
        let cur = CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t)
        if let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left) {
            drag.post(tap: .cghidEventTap)
        }
        usleep(10_000)
    }
    if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left) {
        up.post(tap: .cghidEventTap)
    }
}

func scrollAt(pt: CGPoint, deltaY: Int32) {
    moveMouse(to: pt)
    usleep(15_000)
    if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: deltaY, wheel2: 0, wheel3: 0) {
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
    "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
    "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39,
    "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48,
    "space": 49, "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
    "left": 123, "right": 124, "down": 125, "up": 126
]

func pressKeyCombo(_ combo: String) {
    let parts = combo.lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    var mainKey: CGKeyCode = 36
    for p in parts {
        switch p {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: if let code = keyMap[p] { mainKey = code }
        }
    }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: mainKey, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: mainKey, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(18_000)
        up.post(tap: .cghidEventTap)
    }
}

// Find target NSRunningApplication (automatically skips Electron / PetPilot so we NEVER inspect ourselves!)
func resolveTargetApps(appQuery: String) -> [NSRunningApplication] {
    let allGuiApps = NSWorkspace.shared.runningApplications.filter { app in
        guard app.activationPolicy == .regular else { return false }
        let name = (app.localizedName ?? "").lowercased()
        let bid = (app.bundleIdentifier ?? "").lowercased()
        if name == "electron" || name.contains("petpilot") || bid.contains("petpilot") {
            return false
        }
        return true
    }

    let q = appQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !q.isEmpty && q != "auto" {
        let matched = allGuiApps.filter { app in
            let n = (app.localizedName ?? "").lowercased()
            let b = (app.bundleIdentifier ?? "").lowercased()
            let exe = (app.executableURL?.lastPathComponent ?? "").lowercased()
            return n.contains(q) || q.contains(n) || b.contains(q) || exe.contains(q)
        }
        if !matched.isEmpty { return matched }
    }

    // Prefer active external app, otherwise return top regular apps
    if let active = allGuiApps.first(where: { $0.isActive }) {
        return [active]
    }
    return Array(allGuiApps.prefix(3))
}

func collectIndexedElements(appQuery: String) -> [IndexedElement] {
    guard AXIsProcessTrusted() else { return [] }
    let apps = resolveTargetApps(appQuery: appQuery)
    var collected: [IndexedElement] = []
    var counter = 1

    let usefulRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXCheckBox",
        "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXLink",
        "AXTab", "AXComboBox", "AXStaticText", "AXRow", "AXCell"
    ]

    for app in apps {
        let appName = app.localizedName ?? "App"
        let axApp = AXUIElementCreateApplication(app.processIdentifier)

        func axStr(_ el: AXUIElement, _ attr: String) -> String {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success {
                if let s = ref as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
                if let n = ref as? NSNumber { return n.stringValue }
            }
            return ""
        }

        func walk(_ el: AXUIElement, depth: Int) {
            if depth > 9 || collected.count >= 90 { return }
            let role = axStr(el, kAXRoleAttribute)

            if usefulRoles.contains(role) {
                let title = axStr(el, kAXTitleAttribute)
                let desc = axStr(el, kAXDescriptionAttribute)
                let val = axStr(el, kAXValueAttribute)
                let placeholder = axStr(el, kAXPlaceholderValueAttribute)

                let label = [title, desc, placeholder].first { !$0.isEmpty } ?? ""
                var pt = CGPoint.zero
                var sz = CGSize.zero
                var posRef: CFTypeRef?
                var szRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success, let pv = posRef {
                    AXValueGetValue(pv as! AXValue, .cgPoint, &pt)
                }
                if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &szRef) == .success, let sv = szRef {
                    AXValueGetValue(sv as! AXValue, .cgSize, &sz)
                }

                let isInput = role.contains("Text") || role.contains("Search") || role.contains("Combo")
                let hasMeaning = !label.isEmpty || !val.isEmpty || isInput
                // Skip giant container static texts; keep readable values/displays & interactive controls
                if sz.width >= 4 && sz.height >= 4 && hasMeaning {
                    if role != "AXStaticText" || (!val.isEmpty || !label.isEmpty) {
                        let refId = "u\(counter)"
                        counter += 1
                        collected.append(IndexedElement(
                            refId: refId,
                            appName: appName,
                            role: role.replacingOccurrences(of: "AX", with: ""),
                            label: String(label.prefix(80)),
                            value: String(val.prefix(120)),
                            x: Int(round(pt.x + sz.width * 0.5)),
                            y: Int(round(pt.y + sz.height * 0.5)),
                            w: Int(round(sz.width)),
                            h: Int(round(sz.height)),
                            axElement: el
                        ))
                    }
                }
            }

            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children.prefix(50) {
                    walk(child, depth: depth + 1)
                }
            }
        }

        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement], !wins.isEmpty {
            for w in wins.prefix(3) {
                walk(w, depth: 0)
            }
        } else {
            walk(axApp, depth: 0)
        }
    }

    return collected
}

func jsonString(_ obj: [String: Any], fallback: String = "{}") -> String {
    if let d = try? JSONSerialization.data(withJSONObject: obj),
       let s = String(data: d, encoding: .utf8) {
        return s
    }
    return fallback
}

func handleCommand(_ cArgs: [String]) -> String {
    let cmd = cArgs.first ?? "help"

    switch cmd {
    case "permissions":
        let ax = AXIsProcessTrusted()
        let scr = CGPreflightScreenCaptureAccess()
        return "{\"accessibility\":\(ax),\"screenRecording\":\(scr)}"

    case "request-permissions":
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        _ = CGRequestScreenCaptureAccess()
        return "{\"requested\":true}"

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
            let mode = cArgs.count >= 4 ? cArgs[3] : "left"
            clickMouse(at: CGPoint(x: x, y: y), button: mode == "right" ? "right" : "left", count: mode == "double" ? 2 : 1)
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "drag":
        if cArgs.count >= 5,
           let x1 = Double(cArgs[1]), let y1 = Double(cArgs[2]),
           let x2 = Double(cArgs[3]), let y2 = Double(cArgs[4]) {
            dragMouse(from: CGPoint(x: x1, y: y1), to: CGPoint(x: x2, y: y2))
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "scroll":
        if cArgs.count >= 4, let x = Double(cArgs[1]), let y = Double(cArgs[2]), let dy = Int32(cArgs[3]) {
            scrollAt(pt: CGPoint(x: x, y: y), deltaY: dy)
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
            pressKeyCombo(cArgs[1])
            return "{\"ok\":true}"
        }
        return "{\"ok\":false}"

    case "ax-tree":
        let appQuery = cArgs.count >= 2 ? cArgs[1] : "auto"
        guard AXIsProcessTrusted() else {
            return "{\"trusted\":false,\"elements\":[]}"
        }
        let items = collectIndexedElements(appQuery: appQuery)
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
        return jsonString(["trusted": true, "elements": serialized], fallback: "{\"trusted\":true,\"elements\":[]}")

    case "ax-act":
        guard AXIsProcessTrusted(), cArgs.count >= 4 else {
            return "{\"ok\":false,\"error\":\"untrusted or invalid args\"}"
        }
        let appQuery = cArgs[1]
        let selector = cArgs[2].replacingOccurrences(of: "@", with: "").lowercased()
        let actKind = cArgs[3]
        let items = collectIndexedElements(appQuery: appQuery)

        let target = items.first(where: { $0.refId.lowercased() == selector })
            ?? items.first(where: { $0.label.lowercased() == selector && $0.role != "StaticText" })
            ?? items.first(where: { $0.label.lowercased().contains(selector) && $0.role != "StaticText" })

        guard let matched = target else {
            return "{\"ok\":false,\"error\":\"element not found\"}"
        }

        if actKind == "set-value-b64", cArgs.count >= 5,
           let data = Data(base64Encoded: cArgs[4]),
           let valStr = String(data: data, encoding: .utf8) {
            _ = AXUIElementSetAttributeValue(matched.axElement, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let res = AXUIElementSetAttributeValue(matched.axElement, kAXValueAttribute as CFString, valStr as CFTypeRef)
            if res == .success {
                return jsonString(["ok": true, "method": "AXSetValue", "label": matched.label])
            } else {
                clickMouse(at: CGPoint(x: matched.x, y: matched.y), button: "left", count: 1)
                usleep(40_000)
                typeUnicodeText(valStr)
                return jsonString(["ok": true, "method": "ClickAndTypeFallback", "label": matched.label])
            }
        } else {
            let pressRes = AXUIElementPerformAction(matched.axElement, kAXPressAction as CFString)
            if pressRes == .success {
                return jsonString(["ok": true, "method": "AXPress", "label": matched.label, "x": matched.x, "y": matched.y])
            } else {
                clickMouse(at: CGPoint(x: matched.x, y: matched.y), button: "left", count: 1)
                return jsonString(["ok": true, "method": "CoordinateFallback", "label": matched.label, "x": matched.x, "y": matched.y])
            }
        }

    case "observe-context":
        let mousePt = currentMouseTopLeft()
        let mouseDown = NSEvent.pressedMouseButtons != 0
        guard let front = NSWorkspace.shared.frontmostApplication else {
            return "{\"trusted\":false,\"isSelf\":true}"
        }
        let appName = front.localizedName ?? ""
        let bid = (front.bundleIdentifier ?? "").lowercased()
        let lowerName = appName.lowercased()
        if lowerName == "electron" || lowerName.contains("petpilot") || bid.contains("petpilot") {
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
        var focusedRole = ""
        var focusedLabel = ""
        var selectedText = ""
        let trusted = AXIsProcessTrusted()

        if trusted {
            let axApp = AXUIElementCreateApplication(front.processIdentifier)
            func axStrVal(_ el: AXUIElement, _ attr: String) -> String {
                var ref: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success {
                    if let s = ref as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
                }
                return ""
            }
            var winRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winRef) == .success, let w = winRef {
                winTitle = axStrVal(w as! AXUIElement, kAXTitleAttribute)
            }
            var focRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focRef) == .success, let f = focRef {
                let fel = f as! AXUIElement
                focusedRole = axStrVal(fel, kAXRoleAttribute).replacingOccurrences(of: "AX", with: "")
                let t = axStrVal(fel, kAXTitleAttribute)
                let desc = axStrVal(fel, kAXDescriptionAttribute)
                let val = axStrVal(fel, kAXValueAttribute)
                focusedLabel = [t, desc, String(val.prefix(60))].first { !$0.isEmpty } ?? ""
                selectedText = String(axStrVal(fel, kAXSelectedTextAttribute).prefix(1600))
            }
        }

        return jsonString([
            "trusted": trusted,
            "isSelf": false,
            "appName": appName,
            "windowTitle": String(winTitle.prefix(120)),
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
    // Persistent zero-spawn JSON-RPC stdio daemon mode (<1ms latency, ~0% idle CPU!)
    while let line = readLine(strippingNewline: true) {
        if line.isEmpty { continue }
        autoreleasepool {
            guard let data = line.data(using: .utf8),
                  let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let reqId = req["id"] else {
                return
            }
            let reqArgs = (req["args"] as? [String]) ?? []
            let rawResult = handleCommand(reqArgs)
            let resp = jsonString(["id": reqId, "raw": rawResult])
            print(resp)
            fflush(stdout)
        }
    }
} else {
    print(handleCommand(cliArgs))
}
