// RSP/1 macOS input helper — persistent low-latency injection engine.
// Spawned by lib/input.mjs as a compiled binary (helper:'exe', exePath:this file built):
//   swiftc -O input-helper-darwin.swift -o RspInputHost.darwin \
//     -framework AppKit -framework ApplicationServices -framework IOKit
//
// Speaks the EXACT same newline-delimited JSON protocol as the Windows helper
// (lib/input-helper.ps1), so lib/input.mjs's pump is reused unchanged:
//   first stdout line: {"kind":"hello","width":..,"height":..,"vx":..,"vy":..,"vw":..,"vh":..}
//   stdin  request : {"id":N,"cmd":"mouse|key|text|ping|screen|power|batch", ...}
//   stdout response: {"id":N,"ok":true,"us":<exec microseconds>}
//   batch/screen additionally emit a summary/hello line BEFORE the ack line.
//
// Platform mapping (vs Windows SendInput):
//   injection: CoreGraphics CGEvent posted to .cghidEventTap (needs Accessibility TCC).
//   geometry:  NSScreen.main.frame (logical points) replaces GetSystemMetrics.
//   power:     IOPMAssertionCreateWithName replaces SetThreadExecutionState.
//   text:      CGEvent.keyboardSetUnicodeString per UTF-16 code unit (KEYEVENTF_UNICODE analog).
//
// Single main screen, logical coordinates with top-left origin (matches the Windows
// agent's "单主屏逻辑坐标"). Multi-monitor virtual desktop is a documented future item.
// Zero dependencies beyond macOS system frameworks.

import Foundation
import AppKit
import ApplicationServices
import IOKit

// ---- DOM KeyboardEvent.code -> macOS virtual keycode (Carbon HIToolbox/Events.h) ----
let VK: [String: UInt16] = [
  "KeyA":0x00,"KeyS":0x01,"KeyD":0x02,"KeyF":0x03,"KeyH":0x04,"KeyG":0x05,"KeyZ":0x06,
  "KeyX":0x07,"KeyC":0x08,"KeyV":0x09,"KeyB":0x0B,"KeyQ":0x0C,"KeyW":0x0D,"KeyE":0x0E,
  "KeyR":0x0F,"KeyY":0x10,"KeyT":0x11,"KeyO":0x1F,"KeyU":0x20,"KeyI":0x22,"KeyP":0x23,
  "KeyL":0x25,"KeyJ":0x26,"KeyK":0x28,"KeyN":0x2D,"KeyM":0x2E,
  "Digit1":0x12,"Digit2":0x13,"Digit3":0x14,"Digit4":0x15,"Digit5":0x17,"Digit6":0x16,
  "Digit7":0x1A,"Digit8":0x1C,"Digit9":0x19,"Digit0":0x1D,
  "Minus":0x1B,"Equal":0x18,"BracketLeft":0x21,"BracketRight":0x1E,"Backslash":0x2A,
  "Semicolon":0x29,"Quote":0x27,"Comma":0x2B,"Period":0x2F,"Slash":0x2C,"Backquote":0x32,
  "Enter":0x24,"Tab":0x30,"Space":0x31,"Backspace":0x33,"Escape":0x35,"CapsLock":0x39,
  "Delete":0x75,"Insert":0x72,"Home":0x73,"End":0x77,"PageUp":0x74,"PageDown":0x79,
  "ArrowLeft":0x7B,"ArrowUp":0x7E,"ArrowRight":0x7C,"ArrowDown":0x7D,
  "ShiftLeft":0x38,"ShiftRight":0x3C,"ControlLeft":0x3B,"ControlRight":0x3E,
  "AltLeft":0x3A,"AltRight":0x3D,"MetaLeft":0x37,"MetaRight":0x36,
  "F1":0x7A,"F2":0x78,"F3":0x63,"F4":0x76,"F5":0x60,"F6":0x61,"F7":0x62,"F8":0x64,
  "F9":0x65,"F10":0x6D,"F11":0x67,"F12":0x6F,"F13":0x69,"F14":0x6B,"F15":0x71,
  "F16":0x6A,"F17":0x40,"F18":0x4F,"F19":0x50,"F20":0x5A,
  "Numpad0":0x52,"Numpad1":0x53,"Numpad2":0x54,"Numpad3":0x55,"Numpad4":0x56,
  "Numpad5":0x57,"Numpad6":0x58,"Numpad7":0x59,"Numpad8":0x5B,"Numpad9":0x5C,
  "NumpadDivide":0x4B,"NumpadMultiply":0x43,"NumpadSubtract":0x4E,"NumpadAdd":0x45,
  "NumpadEnter":0x4C,"NumpadDecimal":0x41,"NumpadEqual":0x51,"NumpadClear":0x47,
]

let eventSource = CGEventSource(stateID: .hidSystemState)
var acceptedEvents: Int64 = 0
var powerAssertion: IOPMAssertionID = 0

func post(_ event: CGEvent?) {
  guard let e = event else { return }
  e.post(tap: .cghidEventTap)
  acceptedEvents += 1
}

// ---- geometry (logical points, single main screen, top-left origin) ----
func hello() -> String {
  var w = 1920, h = 1080
  if let s = NSScreen.main {
    w = Int(s.frame.width); h = Int(s.frame.height)
  }
  return "{\"kind\":\"hello\",\"width\":\(w),\"height\":\(h),\"vx\":0,\"vy\":0,\"vw\":\(w),\"vh\":\(h)}"
}

// ---- mouse ----
func mouseButtonTypes(_ button: String) -> (down: CGEventType, up: CGEventType, btn: CGMouseButton, number: Int64) {
  switch button {
  case "right":  return (.rightMouseDown, .rightMouseUp, .right, 1)
  case "middle": return (.otherMouseDown, .otherMouseUp, .center, 2)
  default:       return (.leftMouseDown, .leftMouseUp, .left, 0)
  }
}
func mouseMove(_ x: Double, _ y: Double) {
  post(CGEvent(mouseEventSource: eventSource, mouseType: .mouseMoved,
               mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
}
func mouse(_ action: String, _ x: Double, _ y: Double, _ button: String, _ dx: Double, _ dy: Double) {
  if action == "scroll" {
    if x.isFinite && y.isFinite { mouseMove(x, y) }
    // wheel1 = vertical (dy>0 scrolls up, matching RSP/Windows); wheel2 = horizontal.
    post(CGEvent(scrollWheelEvent2Source: eventSource, units: .pixel, wheelCount: 2,
                 wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0))
    return
  }
  if action == "move" { mouseMove(x, y); return }
  let t = mouseButtonTypes(button)
  let point = CGPoint(x: x, y: y)
  func buttonEvent(_ type: CGEventType) -> CGEvent? {
    let e = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: point, mouseButton: t.btn)
    if t.number != 0 { e?.setIntegerValueField(.mouseEventButtonNumber, value: t.number) }
    return e
  }
  switch action {
  case "down":  mouseMove(x, y); post(buttonEvent(t.down))
  case "up":    post(buttonEvent(t.up)) // never move on release (matches Windows)
  case "click": mouseMove(x, y); post(buttonEvent(t.down)); post(buttonEvent(t.up))
  default: break
  }
}

// ---- key ----
func keyCode(_ code: String, _ down: Bool) {
  guard let vk = VK[code] else { return }
  post(CGEvent(keyboardEventSource: eventSource, virtualKey: vk, keyDown: down))
}

// ---- text (Unicode injection per UTF-16 code unit) ----
func text(_ s: String) {
  if s.isEmpty { return }
  for unit in s.utf16 {
    var u = unit
    let down = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: true)
    down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
    post(down)
    let up = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: false)
    up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
    post(up)
  }
}

// ---- power (prevent display/idle sleep while a viewer is connected) ----
func power(_ mode: String) {
  if mode == "awake" {
    if powerAssertion == 0 {
      IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
                                  IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                  "RSP agent active" as CFString, &powerAssertion)
    }
  } else {
    if powerAssertion != 0 { IOPMAssertionRelease(powerAssertion); powerAssertion = 0 }
  }
}

// ---- JSON helpers ----
func num(_ o: [String: Any], _ k: String, _ def: Double) -> Double {
  if let v = o[k] as? NSNumber { return v.doubleValue }
  if let v = o[k] as? Double { return v }
  if let v = o[k] as? Int { return Double(v) }
  return def
}
func str(_ o: [String: Any], _ k: String) -> String { (o[k] as? String) ?? "" }
func esc(_ s: String) -> String {
  s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
}

// ---- dispatch one event; returns an optional extra stdout line (batch/screen) ----
func dispatch(_ ev: [String: Any], _ moveIntervalMs: Int = 0) throws -> String? {
  let cmd = str(ev, "cmd")
  switch cmd {
  case "mouse":
    let action = str(ev, "action")
    var btn = str(ev, "button"); if btn.isEmpty { btn = "left" }
    if action == "scroll" {
      mouse(action, num(ev, "x", .nan), num(ev, "y", .nan), btn, num(ev, "dx", 0), num(ev, "dy", 0))
    } else {
      mouse(action, num(ev, "x", 0), num(ev, "y", 0), btn, 0, 0)
    }
  case "key":
    keyCode(str(ev, "code"), str(ev, "action") == "down")
  case "text":
    text(str(ev, "text"))
  case "screen":
    return hello() // re-emit hello so geometry refresh lands
  case "power":
    power(str(ev, "mode"))
  case "ping":
    break
  case "batch":
    guard let list = ev["events"] as? [[String: Any]] else { throw NSError(domain: "rsp", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing batch events"]) }
    if list.count < 1 || list.count > 64 { throw NSError(domain: "rsp", code: 2, userInfo: [NSLocalizedDescriptionKey: "bad batch size"]) }
    let interval = Int(num(ev, "moveIntervalMs", 0))
    if interval < 0 || interval > 100 { throw NSError(domain: "rsp", code: 3, userInfo: [NSLocalizedDescriptionKey: "bad batch move interval"]) }
    for item in list {
      let c = str(item, "cmd")
      if c == "batch" || c == "quality" { throw NSError(domain: "rsp", code: 4, userInfo: [NSLocalizedDescriptionKey: "bad batch item"]) }
    }
    var processed = 0
    let before = acceptedEvents
    for item in list {
      _ = try dispatch(item, interval)
      processed += 1
      if str(item, "cmd") == "mouse" && str(item, "action") == "move" && interval > 0 {
        usleep(UInt32(interval) * 1000)
      }
    }
    return "{\"kind\":\"batch\",\"processed\":\(processed),\"acceptedInputs\":\(acceptedEvents - before)}"
  default:
    throw NSError(domain: "rsp", code: 5, userInfo: [NSLocalizedDescriptionKey: "unknown cmd"])
  }
  return nil
}

// ---- handle one stdin line -> stdout (extra line + ack, mirroring the Windows helper) ----
func handle(_ line: String) -> String {
  var id: Int64 = -1
  var ok = true
  var extra: String? = nil
  var error: String? = nil
  let t0 = DispatchTime.now().uptimeNanoseconds
  do {
    guard let data = line.data(using: .utf8),
          let ev = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NSError(domain: "rsp", code: 6, userInfo: [NSLocalizedDescriptionKey: "bad json"])
    }
    if let idv = ev["id"] as? NSNumber { id = idv.int64Value }
    else if let idv = ev["id"] as? Int64 { id = idv }
    else if let idv = ev["id"] as? Int { id = Int64(idv) }
    extra = try dispatch(ev)
  } catch let e as NSError {
    ok = false; error = e.localizedDescription
  } catch {
    ok = false; error = "\(error)"
  }
  let us = Int64((DispatchTime.now().uptimeNanoseconds - t0) / 1000)
  let idField = id < 0 ? "null" : String(id)
  var ack = "{\"id\":\(idField),\"ok\":\(ok ? "true" : "false"),\"us\":\(us)"
  if let ex = extra, ex.hasPrefix("{\"kind\":\"batch\"") { ack += ",\"batch\":\(ex)" }
  if let er = error { ack += ",\"error\":\"\(esc(er))\"" }
  ack += "}"
  if let ex = extra { return ex + "\n" + ack }
  return ack
}

func emit(_ s: String) {
  FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
}

// ---- main pump ----
emit(hello())
while let line = readLine(strippingNewline: true) {
  if line.isEmpty { continue }
  emit(handle(line))
}
