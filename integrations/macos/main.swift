import AppKit

let app = NSApplication.shared
let bridge = BridgeMenu()
let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
item.button?.image = NSImage(systemSymbolName: "waveform.path.ecg", accessibilityDescription: "Gemini Web Bridge")
item.button?.toolTip = "Gemini Web Bridge"
item.menu = bridge.menu
app.run()
