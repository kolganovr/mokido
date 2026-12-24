// The plugin window holds the WebSocket: a script that replaces its message handler, opens
// another window or closes the plugin would cut the bridge off, and every later call would hang
// until the user reopens the plugin. Code written for an ordinary plugin does exactly that, so
// scripts get a `figma` where these calls do nothing and leave a note for the reply's `warnings`.
function noteBlocked(what) {
  if (!activeCheckpoint) return;
  activeCheckpoint.blocked.add(`${what} was ignored: the Mokido window keeps the connection to your agent. Leave it out, scripts need no window or closePlugin here.`);
}

function guardWindow(override) {
  const real = figma.ui;
  // Own properties over the real object: its methods need the real `this`.
  const ui = Object.create(real);
  for (const name of ["postMessage", "resize", "reposition", "show", "hide", "on", "once", "off"]) {
    if (typeof real[name] === "function") {
      Object.defineProperty(ui, name, { value: real[name].bind(real), writable: true, enumerable: true, configurable: true });
    }
  }
  Object.defineProperty(ui, "close", { value() { noteBlocked("figma.ui.close()"); }, enumerable: true });
  Object.defineProperty(ui, "onmessage", {
    get() { return undefined; },
    set() { noteBlocked("figma.ui.onmessage = ..."); },
    enumerable: true
  });
  override("ui", ui);
  override("showUI", () => { noteBlocked("figma.showUI()"); });
  override("closePlugin", () => { noteBlocked("figma.closePlugin()"); });
}

// For a script that got past the guard (the global `figma`, not the parameter).
function restoreMessageHandler() {
  try { figma.ui.onmessage = onBridgeMessage; } catch (e) {}
}
