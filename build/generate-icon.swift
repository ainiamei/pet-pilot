import Cocoa

func renderIcon(size: Int) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!

    NSGraphicsContext.saveGraphicsState()
    let g = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = g
    let ctx = g.cgContext
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let s = CGFloat(size)
    let pad = s * 0.088
    let cardRect = NSRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
    let radius = cardRect.width * 0.225

    // 1. macOS Squircle Background with Deep Indigo -> Cyan-Blue Gradient
    let bgPath = NSBezierPath(roundedRect: cardRect, xRadius: radius, yRadius: radius)
    let bgGrad = NSGradient(colors: [
        NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.22, alpha: 1.0),
        NSColor(calibratedRed: 0.11, green: 0.24, blue: 0.52, alpha: 1.0),
        NSColor(calibratedRed: 0.08, green: 0.58, blue: 0.78, alpha: 1.0)
    ])!
    bgGrad.draw(in: bgPath, angle: 55)

    // Subtle radial aurora glow behind mascot
    ctx.saveGState()
    bgPath.addClip()
    let glowColors = [
        NSColor(calibratedRed: 0.22, green: 0.86, blue: 0.98, alpha: 0.42).cgColor,
        NSColor(calibratedRed: 0.22, green: 0.86, blue: 0.98, alpha: 0.0).cgColor
    ] as CFArray
    let glowGrad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: glowColors, locations: [0.0, 1.0])!
    ctx.drawRadialGradient(
        glowGrad,
        startCenter: CGPoint(x: s * 0.5, y: s * 0.56),
        startRadius: 0,
        endCenter: CGPoint(x: s * 0.5, y: s * 0.56),
        endRadius: s * 0.38,
        options: []
    )

    // Glassy inner rim highlight
    NSColor(calibratedWhite: 1.0, alpha: 0.24).setStroke()
    bgPath.lineWidth = max(1.5, s * 0.012)
    bgPath.stroke()

    let cx = s * 0.5
    let cy = s * 0.53

    // 2. Stylized Spirit Cat Ears (Left & Right)
    func drawEar(sign: CGFloat) {
        let earOuter = NSBezierPath()
        earOuter.move(to: NSPoint(x: cx + sign * s * 0.09, y: cy + s * 0.12))
        earOuter.line(to: NSPoint(x: cx + sign * s * 0.25, y: cy + s * 0.29))
        earOuter.line(to: NSPoint(x: cx + sign * s * 0.27, y: cy + s * 0.04))
        earOuter.close()
        NSColor(calibratedRed: 0.96, green: 0.98, blue: 1.0, alpha: 1.0).setFill()
        earOuter.fill()

        let earInner = NSBezierPath()
        earInner.move(to: NSPoint(x: cx + sign * s * 0.13, y: cy + s * 0.12))
        earInner.line(to: NSPoint(x: cx + sign * s * 0.23, y: cy + s * 0.24))
        earInner.line(to: NSPoint(x: cx + sign * s * 0.24, y: cy + s * 0.07))
        earInner.close()
        NSColor(calibratedRed: 1.0, green: 0.48, blue: 0.64, alpha: 1.0).setFill()
        earInner.fill()
    }
    drawEar(sign: -1)
    drawEar(sign: 1)

    // 3. Rounded Cat Head
    let headW = s * 0.54
    let headH = s * 0.44
    let headRect = NSRect(x: cx - headW / 2, y: cy - headH * 0.48, width: headW, height: headH)
    let headPath = NSBezierPath(roundedRect: headRect, xRadius: headH * 0.46, yRadius: headH * 0.46)
    let headGrad = NSGradient(
        starting: NSColor(calibratedRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0),
        ending: NSColor(calibratedRed: 0.88, green: 0.94, blue: 1.0, alpha: 1.0)
    )!
    headGrad.draw(in: headPath, angle: -90)

    // 4. Cyber Visor Face Mask
    let visorW = s * 0.42
    let visorH = s * 0.22
    let visorRect = NSRect(x: cx - visorW / 2, y: cy - s * 0.07, width: visorW, height: visorH)
    let visorPath = NSBezierPath(roundedRect: visorRect, xRadius: visorH * 0.48, yRadius: visorH * 0.48)
    NSColor(calibratedRed: 0.07, green: 0.13, blue: 0.26, alpha: 1.0).setFill()
    visorPath.fill()

    // Glowing Neon Cyan Eyes inside Visor
    for sign: CGFloat in [-1, 1] {
        let eyeW = s * 0.072
        let eyeH = s * 0.092
        let ex = cx + sign * s * 0.105 - eyeW / 2
        let ey = cy - s * 0.005
        let eyePath = NSBezierPath(ovalIn: NSRect(x: ex, y: ey, width: eyeW, height: eyeH))
        NSColor(calibratedRed: 0.22, green: 0.92, blue: 1.0, alpha: 1.0).setFill()
        eyePath.fill()

        let spec = NSBezierPath(ovalIn: NSRect(x: ex + eyeW * 0.24, y: ey + eyeH * 0.52, width: eyeW * 0.34, height: eyeW * 0.34))
        NSColor.white.setFill()
        spec.fill()
    }

    // Cute Coral Nose
    let nose = NSBezierPath()
    nose.move(to: NSPoint(x: cx - s * 0.024, y: cy - s * 0.025))
    nose.line(to: NSPoint(x: cx + s * 0.024, y: cy - s * 0.025))
    nose.line(to: NSPoint(x: cx, y: cy - s * 0.052))
    nose.close()
    NSColor(calibratedRed: 1.0, green: 0.46, blue: 0.62, alpha: 1.0).setFill()
    nose.fill()

    // 5. Golden-Cyan Glowing Spirit Paw Badge at Bottom-Right
    let px = s * 0.69
    let py = s * 0.27
    let badgeR = s * 0.145
    let badgeRect = NSRect(x: px - badgeR, y: py - badgeR, width: badgeR * 2, height: badgeR * 2)
    let badgePath = NSBezierPath(ovalIn: badgeRect)
    let badgeGrad = NSGradient(
        starting: NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.22, alpha: 1.0),
        ending: NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.18, alpha: 1.0)
    )!
    badgeGrad.draw(in: badgePath, angle: -45)
    NSColor(calibratedWhite: 1.0, alpha: 0.9).setStroke()
    badgePath.lineWidth = max(1.2, s * 0.015)
    badgePath.stroke()

    // White Paw Pad + 4 Toe Beans inside Badge
    NSColor.white.setFill()
    let mainPad = NSBezierPath(ovalIn: NSRect(x: px - s * 0.052, y: py - s * 0.062, width: s * 0.104, height: s * 0.082))
    mainPad.fill()
    let toes: [(CGFloat, CGFloat)] = [(-0.062, 0.022), (-0.022, 0.055), (0.022, 0.055), (0.062, 0.022)]
    for (tx, ty) in toes {
        let bean = NSBezierPath(ovalIn: NSRect(x: px + s * tx - s * 0.019, y: py + s * ty - s * 0.024, width: s * 0.038, height: s * 0.048))
        bean.fill()
    }

    ctx.restoreGState()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

let fm = FileManager.default
let buildDir = URL(fileURLWithPath: "build")
try? fm.createDirectory(at: buildDir, withIntermediateDirectories: true)

// Write master 1024x1024 PNG
let png1024 = renderIcon(size: 1024)
try! png1024.write(to: buildDir.appendingPathComponent("icon.png"))

// Generate complete Apple .iconset for iconutil -> icon.icns
let iconsetDir = buildDir.appendingPathComponent("icon.iconset")
try? fm.removeItem(at: iconsetDir)
try! fm.createDirectory(at: iconsetDir, withIntermediateDirectories: true)

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024)
]

for (filename, px) in specs {
    try! renderIcon(size: px).write(to: iconsetDir.appendingPathComponent(filename))
}
print("Generated build/icon.png and build/icon.iconset successfully.")
