import Cocoa

final class Fixture: NSObject, NSApplicationDelegate {
    let output = URL(fileURLWithPath: CommandLine.arguments[1])
    let display = NSTextField(string: "Original")
    let legal = NSTextField(string: "Preserve this")
    var clicks = 0
    var window: NSWindow!
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 120, y: 180, width: 420, height: 240), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Pilot desktop fixture"
        display.setAccessibilityLabel("Display name")
        legal.setAccessibilityLabel("Legal name")
        display.frame = NSRect(x: 24, y: 165, width: 320, height: 26)
        legal.frame = NSRect(x: 24, y: 120, width: 320, height: 26)
        let button = NSButton(title: "Confirm fixture", target: self, action: #selector(confirm))
        button.frame = NSRect(x: 24, y: 55, width: 170, height: 32)
        let check = NSButton(checkboxWithTitle: "Fixture option", target: nil, action: nil)
        check.frame = NSRect(x: 24, y: 88, width: 170, height: 26)
        for view in [display, legal, button, check] as [NSView] { window.contentView?.addSubview(view) }
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.persist() }
        persist()
    }

    @objc func confirm() {
        clicks += 1
        window.title = "Pilot desktop fixture RT-42"
        persist()
    }

    func persist() {
        let current = display.currentEditor()?.string ?? display.stringValue
        let other = legal.currentEditor()?.string ?? legal.stringValue
        if let bytes = try? JSONSerialization.data(withJSONObject: ["display": current, "legal": other, "clicks": clicks]) {
            try? bytes.write(to: output, options: .atomic)
        }
    }
}

let delegate = Fixture()
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
