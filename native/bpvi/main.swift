// bpvi: background window capture, OCR and input for one macOS window (e.g. a Citrix Viewer session).
// It never focuses the window and never moves the real mouse pointer:
//   capture -> ScreenCaptureKit (works for covered windows), input -> CGEvent.postToPid.
// All coordinates are window points: (0,0) is the top-left corner of the target window.
//
// Usage: bpvi <command> [--key value ...]      one-shot, prints one JSON object
//        bpvi serve                            reads one JSON command per line on stdin, answers one JSON line each
import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

// MARK: - JSON helpers

func emit(_ obj: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

struct Fail: Error { let msg: String }

func num(_ v: Any?) -> Double? {
    if let d = v as? Double { return d }
    if let i = v as? Int { return Double(i) }
    if let s = v as? String { return Double(s) }
    return nil
}

func str(_ v: Any?) -> String? {
    if let s = v as? String { return s }
    if let d = v as? Double { return d == d.rounded() ? String(Int(d)) : String(d) }
    if let i = v as? Int { return String(i) }
    return nil
}

func flag(_ v: Any?) -> Bool {
    if let b = v as? Bool { return b }
    if let s = v as? String { return s == "true" || s == "1" || s == "" }
    return false
}

// MARK: - Windows

struct Win {
    let id: CGWindowID
    let pid: pid_t
    let owner: String
    let title: String
    let frame: CGRect  // global points, top-left origin
}

func listWindows() -> [Win] {
    let opts: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let infos = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [Win] = []
    for w in infos {
        guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
              let id = w[kCGWindowNumber as String] as? Int,
              let pid = w[kCGWindowOwnerPID as String] as? Int,
              let b = w[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: b as CFDictionary) else { continue }
        if frame.width < 80 || frame.height < 60 { continue }
        out.append(Win(id: CGWindowID(id), pid: pid_t(pid),
                       owner: w[kCGWindowOwnerName as String] as? String ?? "",
                       title: w[kCGWindowName as String] as? String ?? "", frame: frame))
    }
    return out
}

func resolveWindow(_ a: [String: Any]) throws -> Win {
    let wins = listWindows()
    if let id = num(a["wid"]) {
        if let w = wins.first(where: { $0.id == CGWindowID(id) }) { return w }
        throw Fail(msg: "window \(Int(id)) not found")
    }
    if let t = str(a["title"]) {
        let owner = str(a["owner"])
        let hits = wins.filter { $0.title.contains(t) && (owner == nil || $0.owner.contains(owner!)) }
        if let w = hits.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) { return w }
        throw Fail(msg: "no window whose title contains '\(t)'")
    }
    throw Fail(msg: "give --wid or --title")
}

// MARK: - Capture

final class Box<T>: @unchecked Sendable { var value: T?; init() {} }

func runAsync<T>(_ body: @escaping @Sendable () async throws -> T) throws -> T {
    let sem = DispatchSemaphore(value: 0)
    let res = Box<Result<T, Error>>()
    Task.detached {
        do { res.value = .success(try await body()) } catch { res.value = .failure(error) }
        sem.signal()
    }
    sem.wait()
    return try res.value!.get()
}

final class Capturer: @unchecked Sendable {
    private var cache: [CGWindowID: SCWindow] = [:]

    func scWindow(_ id: CGWindowID) async throws -> SCWindow {
        if let w = cache[id] { return w }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        for w in content.windows { cache[w.windowID] = w }
        guard let w = cache[id] else { throw Fail(msg: "window \(id) is not capturable (screen recording permission?)") }
        return w
    }

    /// Returns the window image and its pixels-per-point factor.
    /// `scale` multiplies the display's native pixel density (1 = native pixels, 0.5 = half).
    func image(_ win: Win, scale: Double) throws -> (CGImage, Double) {
        let id = win.id
        return try runAsync {
            let scw = try await self.scWindow(id)
            let filter = SCContentFilter(desktopIndependentWindow: scw)
            let cfg = SCStreamConfiguration()
            let ppp = Double(filter.pointPixelScale) * scale
            cfg.width = Int(Double(scw.frame.width) * ppp)
            cfg.height = Int(Double(scw.frame.height) * ppp)
            cfg.showsCursor = false
            cfg.ignoreShadowsSingleWindow = true
            cfg.captureResolution = .best
            let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            return (img, Double(img.width) / Double(scw.frame.width))
        }
    }
}

let capturer = Capturer()

func parseRect(_ v: Any?) -> CGRect? {
    guard let s = str(v) else { return nil }
    let p = s.split(separator: ",").compactMap { Double($0) }
    return p.count == 4 ? CGRect(x: p[0], y: p[1], width: p[2], height: p[3]) : nil
}

func crop(_ img: CGImage, _ rect: CGRect?, scale: Double) -> CGImage {
    guard let r = rect else { return img }
    let px = CGRect(x: r.minX * scale, y: r.minY * scale, width: r.width * scale, height: r.height * scale)
        .intersection(CGRect(x: 0, y: 0, width: img.width, height: img.height))
    return img.cropping(to: px) ?? img
}

func writePNG(_ img: CGImage, _ path: String) throws {
    let rep = NSBitmapImageRep(cgImage: img)
    guard let data = rep.representation(using: .png, properties: [:]) else { throw Fail(msg: "png encode failed") }
    try data.write(to: URL(fileURLWithPath: path))
}

/// Cheap perceptual fingerprint: 32x18 grayscale thumbnail. Used to wait until the screen stops changing.
func fingerprint(_ img: CGImage) -> [UInt8] {
    let w = 48, h = 27
    var buf = [UInt8](repeating: 0, count: w * h)
    let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                        space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    ctx.interpolationQuality = .low
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return buf
}

func distance(_ a: [UInt8], _ b: [UInt8]) -> Double {
    guard a.count == b.count, !a.isEmpty else { return 1 }
    var changed = 0
    for i in 0..<a.count where abs(Int(a[i]) - Int(b[i])) > 6 { changed += 1 }
    return Double(changed) / Double(a.count)
}

// MARK: - OCR

struct Word { let text: String; let rect: CGRect; let conf: Float }

func ocrTile(_ img: CGImage, origin: CGPoint, scale: Double, fast: Bool, langs: [String]) throws -> [Word] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = fast ? .fast : .accurate
    req.recognitionLanguages = langs
    req.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
    let W = Double(img.width), H = Double(img.height)
    var out: [Word] = []
    for obs in req.results ?? [] {
        guard let c = obs.topCandidates(1).first else { continue }
        let b = obs.boundingBox  // normalised, bottom-left origin
        let r = CGRect(x: origin.x + b.minX * W / scale, y: origin.y + (1 - b.maxY) * H / scale,
                       width: b.width * W / scale, height: b.height * H / scale)
        out.append(Word(text: c.string, rect: r, conf: c.confidence))
    }
    return out
}

/// Vision shrinks large images, which loses small UI text. Split into overlapping tiles and recognise them in parallel.
/// `offset` is the window-point position of the image's top-left corner; `scale` is pixels per point.
func ocr(_ img: CGImage, offset: CGPoint, scale: Double, fast: Bool, langs: [String],
         tileW: Int = 1400, tileH: Int = 900, overlap: Int = 90) throws -> [Word] {
    var tiles: [CGRect] = []
    var y = 0
    while y < img.height {
        var x = 0
        let h = min(tileH, img.height - y)
        while x < img.width {
            let w = min(tileW, img.width - x)
            tiles.append(CGRect(x: x, y: y, width: w, height: h))
            if x + w >= img.width { break }
            x += tileW - overlap
        }
        if y + h >= img.height { break }
        y += tileH - overlap
    }
    let lock = NSLock()
    var all: [Word] = []
    var firstError: Error?
    DispatchQueue.concurrentPerform(iterations: tiles.count) { i in
        let t = tiles[i]
        guard let sub = img.cropping(to: t) else { return }
        do {
            let origin = CGPoint(x: offset.x + Double(t.minX) / scale, y: offset.y + Double(t.minY) / scale)
            let ws = try ocrTile(sub, origin: origin, scale: scale, fast: fast, langs: langs)
            // Drop words cut by an inner tile edge; the neighbouring tile sees them whole.
            let m = 3.0 / scale
            let kept = ws.filter { w in
                let px = CGRect(x: (w.rect.minX - origin.x) * scale, y: (w.rect.minY - origin.y) * scale,
                                width: w.rect.width * scale, height: w.rect.height * scale)
                let cutL = t.minX > 0 && px.minX < m, cutT = t.minY > 0 && px.minY < m
                let cutR = Int(t.maxX) < img.width && px.maxX > Double(t.width) - m
                let cutB = Int(t.maxY) < img.height && px.maxY > Double(t.height) - m
                return !(cutL || cutT || cutR || cutB)
            }
            lock.lock(); all.append(contentsOf: kept); lock.unlock()
        } catch { lock.lock(); firstError = error; lock.unlock() }
    }
    if let e = firstError { throw e }
    // Remove duplicates from overlaps: same text, heavily intersecting boxes.
    var out: [Word] = []
    for w in all.sorted(by: { $0.rect.width > $1.rect.width }) {
        let dup = out.contains { o in
            let i = o.rect.intersection(w.rect)
            return !i.isNull && i.width * i.height > 0.5 * w.rect.width * w.rect.height
        }
        if !dup { out.append(w) }
    }
    return out.sorted { abs($0.rect.minY - $1.rect.minY) > 6 ? $0.rect.minY < $1.rect.minY : $0.rect.minX < $1.rect.minX }
}

func wordJSON(_ w: Word) -> [String: Any] {
    ["text": w.text, "x": Int(w.rect.minX.rounded()), "y": Int(w.rect.minY.rounded()),
     "w": Int(w.rect.width.rounded()), "h": Int(w.rect.height.rounded()),
     "cx": Int(w.rect.midX.rounded()), "cy": Int(w.rect.midY.rounded()), "conf": Double(w.conf)]
}

func norm(_ s: String) -> String {
    s.lowercased().filter { !$0.isWhitespace && !"·.:,()[]{}*|_-".contains($0) }
}

func matchWords(_ words: [Word], _ needle: String, exact: Bool) -> [Word] {
    let n = norm(needle)
    let hits = words.filter { exact ? norm($0.text) == n : norm($0.text).contains(n) }
    // Prefer the tightest text (a button label rather than a sentence containing the word).
    return hits.sorted { $0.text.count < $1.text.count }
}

// MARK: - Input (background, per process)

let src = CGEventSource(stateID: .combinedSessionState)

func postMouse(_ type: CGEventType, _ p: CGPoint, _ pid: pid_t, button: CGMouseButton = .left, clicks: Int64 = 1) {
    guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
    e.setIntegerValueField(.mouseEventClickState, value: clicks)
    e.postToPid(pid)
}

// When this process may not post events (no Accessibility grant) but Hammerspoon is installed and trusted,
// events are posted through Hammerspoon's `hs` command line instead. Same semantics: per-process, no focus change.
let hsPath: String? = ["/opt/homebrew/bin/hs", "/usr/local/bin/hs"].first { FileManager.default.isExecutableFile(atPath: $0) }
let inputBackend: String = {
    if let forced = ProcessInfo.processInfo.environment["BPVI_INPUT"] { return forced }
    if CGPreflightPostEventAccess() { return "native" }
    return hsPath != nil ? "hs" : "native"
}()

func runHS(_ lua: String) throws {
    guard let hs = hsPath else { throw Fail(msg: "no permission to post events; grant Accessibility or install Hammerspoon") }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: hs)
    p.arguments = ["-q", "-t", "8", "-c", lua]
    let pipe = Pipe()
    p.standardOutput = pipe; p.standardError = pipe
    try p.run()
    let killer = DispatchWorkItem { if p.isRunning { p.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: killer)
    p.waitUntilExit()
    killer.cancel()
    if p.terminationStatus != 0 {
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        throw Fail(msg: "hammerspoon input failed: \(out.prefix(200))")
    }
}

func luaQuote(_ s: String) -> String {
    var o = "\""
    for u in s.utf8 {
        switch u {
        case 34: o += "\\\""
        case 92: o += "\\\\"
        case 10: o += "\\n"
        case 13: o += "\\r"
        default: o += u < 32 || u > 126 ? String(format: "\\%03d", u) : String(UnicodeScalar(u))
        }
    }
    return o + "\""
}

func hsPrelude(_ win: Win) -> String {
    "local app=hs.application.applicationForPID(\(win.pid)); local E=hs.eventtap.event; local T=E.types; local function z(us) hs.timer.usleep(us) end; "
}

func click(_ win: Win, x: Double, y: Double, double: Bool, right: Bool) throws {
    let p = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y)
    if inputBackend == "hs" {
        let (d, u) = right ? ("rightMouseDown", "rightMouseUp") : ("leftMouseDown", "leftMouseUp")
        var lua = hsPrelude(win) + "local pt={x=\(p.x),y=\(p.y)}; E.newMouseEvent(T.mouseMoved,pt):post(app); z(60000); "
        lua += "E.newMouseEvent(T.\(d),pt):post(app); z(40000); E.newMouseEvent(T.\(u),pt):post(app); "
        if double {
            lua += "z(70000); local e1=E.newMouseEvent(T.\(d),pt); e1:setProperty(hs.eventtap.event.properties.mouseEventClickState,2); e1:post(app); z(40000); "
            lua += "local e2=E.newMouseEvent(T.\(u),pt); e2:setProperty(hs.eventtap.event.properties.mouseEventClickState,2); e2:post(app); "
        }
        try runHS(lua)
        return
    }
    let (down, up, btn): (CGEventType, CGEventType, CGMouseButton) =
        right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
    postMouse(.mouseMoved, p, win.pid)
    usleep(60_000)
    postMouse(down, p, win.pid, button: btn, clicks: 1); usleep(40_000)
    postMouse(up, p, win.pid, button: btn, clicks: 1)
    if double {
        usleep(70_000)
        postMouse(down, p, win.pid, button: btn, clicks: 2); usleep(40_000)
        postMouse(up, p, win.pid, button: btn, clicks: 2)
    }
}

func scroll(_ win: Win, x: Double, y: Double, dy: Int32) throws {
    let p = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y)
    if inputBackend == "hs" {
        try runHS(hsPrelude(win) + "local pt={x=\(p.x),y=\(p.y)}; E.newMouseEvent(T.mouseMoved,pt):post(app); z(40000); local s=E.newScrollEvent({0,\(dy)},{},'line'); s:location(pt); s:post(app)")
        return
    }
    postMouse(.mouseMoved, p, win.pid); usleep(40_000)
    if let e = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0) {
        e.location = p
        e.postToPid(win.pid)
    }
}

let keyCodes: [String: CGKeyCode] = [
    "enter": 36, "return": 36, "tab": 48, "space": 49, "esc": 53, "escape": 53, "backspace": 51, "delete": 117,
    "up": 126, "down": 125, "left": 123, "right": 124, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
    "f11": 103, "f12": 111,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26,
    "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
]

/// "ctrl+a", "enter", "alt+f4". `ctrl` is the Windows Ctrl inside a remote session.
func pressKey(_ win: Win, _ combo: String) throws {
    var flags: CGEventFlags = []
    var key: CGKeyCode?
    for part in combo.lowercased().split(separator: "+").map(String.init) {
        switch part {
        case "ctrl", "control": flags.insert(.maskControl)
        case "shift": flags.insert(.maskShift)
        case "alt", "option": flags.insert(.maskAlternate)
        case "cmd", "win": flags.insert(.maskCommand)
        default:
            guard let k = keyCodes[part] else { throw Fail(msg: "unknown key '\(part)'") }
            key = k
        }
    }
    guard let k = key else { throw Fail(msg: "no key in '\(combo)'") }
    if inputBackend == "hs" {
        var mods: [String] = []
        if flags.contains(.maskControl) { mods.append("'ctrl'") }
        if flags.contains(.maskShift) { mods.append("'shift'") }
        if flags.contains(.maskAlternate) { mods.append("'alt'") }
        if flags.contains(.maskCommand) { mods.append("'cmd'") }
        let m = "{" + mods.joined(separator: ",") + "}"
        try runHS(hsPrelude(win) + "local d=E.newKeyEvent(\(m),'a',true); d:setKeyCode(\(k)); d:post(app); z(25000); local u=E.newKeyEvent(\(m),'a',false); u:setKeyCode(\(k)); u:post(app)")
        return
    }
    for down in [true, false] {
        guard let e = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: down) else { continue }
        e.flags = flags
        e.postToPid(win.pid)
        usleep(25_000)
    }
}

/// Types text as Unicode key events, so the remote keyboard layout and IME state do not matter.
func typeText(_ win: Win, _ text: String, chunk: Int = 16) throws {
    if inputBackend == "hs" {
        // One event pair per character keeps remote sessions from dropping composed text.
        try runHS(hsPrelude(win) + "local s=\(luaQuote(text)); for _,c in utf8.codes(s) do local ch=utf8.char(c); local d=E.newKeyEvent({},'a',true); d:setUnicodeString(ch); d:post(app); z(9000); local u=E.newKeyEvent({},'a',false); u:setUnicodeString(ch); u:post(app); z(9000) end")
        return
    }
    let units = Array(text.utf16)
    var i = 0
    while i < units.count {
        var end = min(i + chunk, units.count)
        // Do not split a surrogate pair.
        if end < units.count, UTF16.isLeadSurrogate(units[end - 1]) { end -= 1 }
        let part = Array(units[i..<end])
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
            e.flags = []
            part.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: part.count, unicodeString: $0.baseAddress) }
            e.postToPid(win.pid)
            usleep(12_000)
        }
        i = end
    }
}

// MARK: - Commands

func waitStable(_ win: Win, rect: CGRect?, timeoutMs: Double, quietMs: Double, scale: Double = 0.5) throws -> (Bool, Int) {
    let start = Date()
    func grab() throws -> [UInt8] { let (i, p) = try capturer.image(win, scale: scale); return fingerprint(crop(i, rect, scale: p)) }
    var last = try grab()
    var quietSince = Date()
    while Date().timeIntervalSince(start) * 1000 < timeoutMs {
        usleep(90_000)
        let cur = try grab()
        if distance(cur, last) > 0.002 { quietSince = Date(); last = cur }
        else if Date().timeIntervalSince(quietSince) * 1000 >= quietMs {
            return (true, Int(Date().timeIntervalSince(start) * 1000))
        }
    }
    return (false, Int(Date().timeIntervalSince(start) * 1000))
}

func handle(_ cmd: String, _ a: [String: Any]) throws -> [String: Any] {
    let t0 = Date()
    func done(_ extra: [String: Any]) -> [String: Any] {
        var r = extra
        r["ok"] = true
        r["ms"] = Int(Date().timeIntervalSince(t0) * 1000)
        return r
    }
    let scale = num(a["scale"]) ?? 1.0
    let langs = (str(a["langs"]) ?? "ko-KR,en-US").split(separator: ",").map(String.init)

    switch cmd {
    case "doctor":
        return done(["screenRecording": CGPreflightScreenCaptureAccess(), "postEvents": CGPreflightPostEventAccess(),
                     "accessibility": AXIsProcessTrusted(), "inputBackend": inputBackend,
                     "hammerspoon": hsPath ?? ""])
    case "request-access":
        return done(["screenRecording": CGRequestScreenCaptureAccess(), "postEvents": CGRequestPostEventAccess()])
    case "windows":
        let f = str(a["title"])
        let ws = listWindows().filter { f == nil || $0.title.contains(f!) || $0.owner.contains(f!) }
        return done(["windows": ws.map { ["wid": Int($0.id), "pid": Int($0.pid), "owner": $0.owner, "title": $0.title,
                                           "x": Int($0.frame.minX), "y": Int($0.frame.minY),
                                           "w": Int($0.frame.width), "h": Int($0.frame.height)] as [String: Any] }])
    default: break
    }

    let win = try resolveWindow(a)
    let rect = parseRect(a["rect"])
    let base: [String: Any] = ["wid": Int(win.id), "pid": Int(win.pid)]

    switch cmd {
    case "shot":
        guard let out = str(a["out"]) else { throw Fail(msg: "--out required") }
        let (full, ppp) = try capturer.image(win, scale: scale)
        let img = crop(full, rect, scale: ppp)
        try writePNG(img, out)
        return done(base.merging(["out": out, "width": img.width, "height": img.height, "pixelsPerPoint": ppp]) { $1 })

    case "ocr", "find", "click-text", "wait-text":
        let needle = str(a["text"])
        let exact = flag(a["exact"])
        let timeout = num(a["timeout"]) ?? (cmd == "wait-text" ? 15000 : 0)
        let start = Date()
        var words: [Word] = []
        var hits: [Word] = []
        repeat {
            let (full, ppp) = try capturer.image(win, scale: scale)
            let img = crop(full, rect, scale: ppp)
            if cmd == "ocr", let out = str(a["out"]) { try writePNG(img, out) }
            words = try ocr(img, offset: rect?.origin ?? .zero, scale: ppp, fast: flag(a["fast"]), langs: langs)
            if let n = needle { hits = matchWords(words, n, exact: exact) }
            if cmd == "ocr" || !hits.isEmpty { break }
            usleep(150_000)
        } while Date().timeIntervalSince(start) * 1000 < timeout

        if cmd == "ocr" {
            return done(base.merging(["words": words.map(wordJSON)]) { $1 })
        }
        guard let n = needle else { throw Fail(msg: "--text required") }
        if hits.isEmpty { return ["ok": false, "error": "text '\(n)' not found", "ms": Int(Date().timeIntervalSince(t0) * 1000)] }
        let idx = Int(num(a["index"]) ?? 0)
        let h = hits[min(idx, hits.count - 1)]
        if cmd == "click-text" {
            try click(win, x: h.rect.midX + (num(a["dx"]) ?? 0), y: h.rect.midY + (num(a["dy"]) ?? 0),
                  double: flag(a["double"]), right: flag(a["right"]))
        }
        return done(base.merging(["hit": wordJSON(h), "count": hits.count, "hits": hits.prefix(8).map(wordJSON)]) { $1 })

    case "click":
        guard let x = num(a["x"]), let y = num(a["y"]) else { throw Fail(msg: "--x --y required") }
        try click(win, x: x, y: y, double: flag(a["double"]), right: flag(a["right"]))
        return done(base)

    case "scroll":
        guard let x = num(a["x"]), let y = num(a["y"]) else { throw Fail(msg: "--x --y required") }
        try scroll(win, x: x, y: y, dy: Int32(num(a["dy"]) ?? -3))
        return done(base)

    case "type":
        guard let t = str(a["text"]) else { throw Fail(msg: "--text required") }
        try typeText(win, t)
        return done(base)

    case "key":
        guard let k = str(a["key"]) else { throw Fail(msg: "--key required") }
        for combo in k.split(separator: " ") { try pressKey(win, String(combo)); usleep(30_000) }
        return done(base)

    case "wait-stable":
        let (stable, waited) = try waitStable(win, rect: rect, timeoutMs: num(a["timeout"]) ?? 10000,
                                              quietMs: num(a["quiet"]) ?? 350)
        return done(base.merging(["stable": stable, "waited": waited]) { $1 })

    default:
        throw Fail(msg: "unknown command '\(cmd)'")
    }
}

// MARK: - Entry

func parseArgs(_ args: [String]) -> [String: Any] {
    var a: [String: Any] = [:]
    var i = 0
    while i < args.count {
        let k = args[i]
        if k.hasPrefix("--") {
            let name = String(k.dropFirst(2))
            if i + 1 < args.count, !args[i + 1].hasPrefix("--") { a[name] = args[i + 1]; i += 2 }
            else { a[name] = true; i += 1 }
        } else { i += 1 }
    }
    return a
}

func run(_ cmd: String, _ a: [String: Any]) -> [String: Any] {
    do { return try handle(cmd, a) }
    catch let f as Fail { return ["ok": false, "error": f.msg] }
    catch { return ["ok": false, "error": "\(error)"] }
}

let argv = Array(CommandLine.arguments.dropFirst())
guard let cmd = argv.first else {
    emit(["ok": false, "error": "usage: bpvi <doctor|windows|shot|ocr|find|click|click-text|wait-text|wait-stable|type|key|scroll|serve> [--key value]"])
    exit(2)
}

_ = NSApplication.shared  // needed for ScreenCaptureKit in a command-line process

if cmd == "serve" {
    DispatchQueue.global().async {
        while let line = readLine() {
            guard let data = line.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let c = obj["cmd"] as? String else {
                emit(["ok": false, "error": "bad json line"]); continue
            }
            var r = run(c, obj)
            if let id = obj["id"] { r["id"] = id }
            emit(r)
        }
        exit(0)
    }
    RunLoop.main.run()
} else {
    DispatchQueue.global().async {
        let r = run(cmd, parseArgs(Array(argv.dropFirst())))
        emit(r)
        exit((r["ok"] as? Bool) == true ? 0 : 1)
    }
    RunLoop.main.run()
}
