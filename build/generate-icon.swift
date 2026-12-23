import Cocoa

func renderIcon(size: Int, menuTemplate: Bool = false) -> Data {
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

    // Use a 100-unit, top-left origin for all sizes. The menu bar needs
    // only the silhouette so macOS can tint it against any wallpaper.
    let scale = CGFloat(size) / 100
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: scale, y: -scale)
    if menuTemplate {
        ctx.translateBy(x: -22, y: -22)
        ctx.scaleBy(x: 1.44, y: 1.44)
    } else {
        let inset: CGFloat = size <= 32 ? 4 : 8
        let tile = NSBezierPath(roundedRect: NSRect(x: inset, y: inset, width: 100 - 2 * inset, height: 100 - 2 * inset),
                                xRadius: 19, yRadius: 19)
        let blue = NSGradient(colors: [
            NSColor(srgbRed: 0.035, green: 0.046, blue: 0.60, alpha: 1),
            NSColor(srgbRed: 0.047, green: 0.11, blue: 0.91, alpha: 1),
            NSColor(srgbRed: 0.02, green: 0.33, blue: 1, alpha: 1)
        ])!
        blue.draw(in: tile, angle: 53)
    }

    let small = size <= 32
    let dot = NSBezierPath(ovalIn: NSRect(x: 32, y: small ? 20 : 22, width: 16, height: 16))
    let mint = NSColor(srgbRed: 0.09, green: 0.95, blue: 0.82, alpha: 1)
    (menuTemplate ? NSColor.black : mint).setFill()
    dot.fill()

    // The stem of the italic i turns into a single rising stroke.
    let stroke = NSBezierPath()
    stroke.move(to: NSPoint(x: 25, y: 47))
    stroke.curve(to: NSPoint(x: 39, y: 41), controlPoint1: NSPoint(x: 29, y: 43), controlPoint2: NSPoint(x: 34, y: 41))
    stroke.curve(to: NSPoint(x: 43, y: 49), controlPoint1: NSPoint(x: 44, y: 41), controlPoint2: NSPoint(x: 46, y: 44))
    stroke.curve(to: NSPoint(x: 39, y: 65), controlPoint1: NSPoint(x: 39, y: 56), controlPoint2: NSPoint(x: 31, y: 65))
    stroke.curve(to: NSPoint(x: 74, y: 48), controlPoint1: NSPoint(x: 49, y: 65), controlPoint2: NSPoint(x: 66, y: 48))
    stroke.curve(to: NSPoint(x: 73, y: 56), controlPoint1: NSPoint(x: 80, y: 48), controlPoint2: NSPoint(x: 78, y: 52))
    stroke.curve(to: NSPoint(x: 35, y: 78), controlPoint1: NSPoint(x: 62, y: 65), controlPoint2: NSPoint(x: 46, y: 78))
    stroke.curve(to: NSPoint(x: 23, y: 69), controlPoint1: NSPoint(x: 28, y: 78), controlPoint2: NSPoint(x: 24, y: 74))
    stroke.curve(to: NSPoint(x: 29, y: 50), controlPoint1: NSPoint(x: 22, y: 63), controlPoint2: NSPoint(x: 26, y: 56))
    stroke.curve(to: NSPoint(x: 25, y: 48), controlPoint1: NSPoint(x: 31, y: 46), controlPoint2: NSPoint(x: 29, y: 46))
    stroke.curve(to: NSPoint(x: 25, y: 47), controlPoint1: NSPoint(x: 24, y: 48.5), controlPoint2: NSPoint(x: 24, y: 48))
    stroke.close()
    (menuTemplate ? NSColor.black : NSColor.white).setFill()
    stroke.fill()
    if !small && !menuTemplate {
        ctx.saveGState()
        stroke.addClip()
        let fold = NSBezierPath()
        fold.move(to: NSPoint(x: 22, y: 67))
        fold.curve(to: NSPoint(x: 74, y: 54), controlPoint1: NSPoint(x: 29, y: 83), controlPoint2: NSPoint(x: 62, y: 61))
        fold.line(to: NSPoint(x: 74, y: 80))
        fold.line(to: NSPoint(x: 22, y: 80))
        fold.close()
        NSGradient(starting: NSColor.white.withAlphaComponent(0),
                   ending: NSColor(srgbRed: 0.48, green: 0.82, blue: 1, alpha: 1))!.draw(in: fold, angle: 90)
        ctx.restoreGState()
    }
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

let fm = FileManager.default
let buildDir = URL(fileURLWithPath: "build")
try? fm.createDirectory(at: buildDir, withIntermediateDirectories: true)

// Write master 1024x1024 PNG
let png1024 = renderIcon(size: 1024)
try! png1024.write(to: buildDir.appendingPathComponent("icon.png"))

let rendererDir = URL(fileURLWithPath: "src/renderer/public")
try renderIcon(size: 80).write(to: rendererDir.appendingPathComponent("intovo.png"))
try renderIcon(size: 16, menuTemplate: true).write(to: buildDir.appendingPathComponent("trayTemplate.png"))
try renderIcon(size: 32, menuTemplate: true).write(to: buildDir.appendingPathComponent("trayTemplate@2x.png"))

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
