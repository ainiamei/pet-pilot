import Cocoa

final class HoverArea: NSView {
    var onEnter: (() -> Void)?
    override func updateTrackingAreas() {
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
        super.updateTrackingAreas()
    }
    override func mouseEntered(with event: NSEvent) { onEnter?() }
}

final class PageScroll: NSScrollView {
    override func scrollWheel(with event: NSEvent) {
        guard event.scrollingDeltaY != 0, let document = documentView else { return }
        let page = contentView.bounds.height
        let next = contentView.bounds.minY + (event.scrollingDeltaY < 0 ? page : -page)
        contentView.scroll(to: NSPoint(x: 0, y: min(max(0, next), document.bounds.height - page)))
        reflectScrolledClipView(contentView)
    }
}

final class TopDownView: NSView { override var isFlipped: Bool { true } }

final class Fixture: NSObject, NSApplicationDelegate {
    let output = URL(fileURLWithPath: CommandLine.arguments[1])
    let display = NSTextField(string: "Original")
    let legal = NSTextField(string: "Preserve this")
    var clicks = 0
    var menuClicks = 0
    var window: NSWindow!
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 120, y: 180, width: 610, height: 310), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Pilot desktop fixture"
        display.setAccessibilityLabel("Display name")
        legal.setAccessibilityLabel("Legal name")
        display.frame = NSRect(x: 24, y: 165, width: 320, height: 26)
        legal.frame = NSRect(x: 24, y: 120, width: 320, height: 26)
        let button = NSButton(title: "Confirm fixture", target: self, action: #selector(confirm))
        button.frame = NSRect(x: 24, y: 55, width: 170, height: 32)
        let check = NSButton(checkboxWithTitle: "Fixture option", target: nil, action: nil)
        check.frame = NSRect(x: 24, y: 88, width: 170, height: 26)
        let hover = HoverArea(frame: NSRect(x: 24, y: 248, width: 126, height: 34))
        let trigger = NSTextField(labelWithString: "Hover menu fixture")
        trigger.frame = NSRect(x: 4, y: 6, width: 118, height: 22)
        hover.addSubview(trigger)
        let child = NSButton(title: "Choose hover child", target: self, action: #selector(chooseChild))
        child.frame = NSRect(x: 156, y: 248, width: 160, height: 34)
        child.isHidden = true
        hover.onEnter = { child.isHidden = false }
        let scroll = PageScroll(frame: NSRect(x: 365, y: 32, width: 215, height: 236))
        let document = TopDownView(frame: NSRect(x: 0, y: 0, width: 194, height: 1180))
        for row in 0..<25 {
            let title = row == 20 ? "Find row twenty" : "Fixture row \(row)"
            let rowButton = NSButton(title: title, target: nil, action: nil)
            rowButton.frame = NSRect(x: 10, y: 7 + row * 47, width: 174, height: 38)
            document.addSubview(rowButton)
        }
        scroll.hasVerticalScroller = true
        scroll.documentView = document
        for view in [display, legal, button, check, hover, child, scroll] as [NSView] { window.contentView?.addSubview(view) }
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

    @objc func chooseChild() { menuClicks += 1; persist() }

    func persist() {
        let current = display.currentEditor()?.string ?? display.stringValue
        let other = legal.currentEditor()?.string ?? legal.stringValue
        if let bytes = try? JSONSerialization.data(withJSONObject: ["display": current, "legal": other, "clicks": clicks, "menuClicks": menuClicks]) {
            try? bytes.write(to: output, options: .atomic)
        }
    }
}

let delegate = Fixture()
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
