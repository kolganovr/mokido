// A script must not be able to cut the bridge off from its own plugin window: code written for
// an ordinary plugin sets figma.ui.onmessage, calls figma.showUI or ends with figma.closePlugin().
// Run: node tests/window-guard.test.js
const { createFigmaStub, loadPlugin } = require("./helpers/figma-stub.js");

let failures = 0;
let passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + extra : "")); }
}

function open() {
  const stub = createFigmaStub({});
  const own = loadPlugin(stub, {});
  let seq = 0;
  return {
    stub, own,
    // Goes through whatever handler is installed now, like a message from the window.
    async exec(code) {
      const id = "g" + (++seq);
      if (stub.state.windowLost || typeof stub.figma.ui.onmessage !== "function") return null;
      await stub.figma.ui.onmessage({ type: "EXECUTE", id, code });
      return stub.state.posted.find(m => m.type === "RESULT" && m.id === id) || null;
    }
  };
}

async function main() {
  const cases = [
    ["ui.onmessage", "figma.ui.onmessage = () => {}; return 7;", /figma\.ui\.onmessage/],
    ["ui.onmessage = null", "figma.ui.onmessage = null; return 7;", /figma\.ui\.onmessage/],
    ["ui.onmessage inside a module", "await bridge.define('m', 'figma.ui.onmessage = () => {}; module.exports = { v: 7 };'); return (await bridge.require('m')).v;", /figma\.ui\.onmessage/],
    ["ui.close", "figma.ui.close(); return 7;", /figma\.ui\.close/],
    ["showUI", "figma.showUI('<p>mine</p>', { width: 10, height: 10 }); return 7;", /figma\.showUI/],
    ["closePlugin", "figma.closePlugin('done'); return 7;", /figma\.closePlugin/]
  ];
  for (const [name, code, mention] of cases) {
    const p = open();
    const first = await p.exec(code);
    check(name + ": the script itself succeeds", !!first && first.success === true && first.result === 7, JSON.stringify(first));
    const next = await p.exec("return 1;");
    check(name + ": the next call is answered", !!next && next.success === true && next.result === 1, "window: " + p.stub.state.windowLost);
    const notes = ((first && first.warnings) || []).filter(w => mention.test(w));
    check(name + ": the reply says it was ignored, once", notes.length === 1, JSON.stringify(first && first.warnings));
    check(name + ": the warning does not leak into the next reply", !!next && !(next.warnings || []).length, JSON.stringify(next && next.warnings));
  }

  // The parameter `figma` is guarded; a script that reaches the global object is repaired after the call.
  const raw = open();
  const g = globalThis.__guardTest = raw.stub.figma;
  await raw.exec("globalThis.__guardTest.ui.onmessage = () => {}; return 1;");
  check("a handler replaced past the guard is put back", g.ui.onmessage === raw.own);
  await raw.exec("globalThis.__guardTest.ui.onmessage = () => {}; throw new Error('x');");
  check("also when the script throws", g.ui.onmessage === raw.own);
  delete globalThis.__guardTest;

  // What scripts may do with the window keeps working.
  const ok = open();
  const r = await ok.exec("figma.ui.postMessage({ type: 'LOG', text: 'hi' }); figma.ui.resize(300, 200); for (let i = 0; i < 3; i++) figma.closePlugin(); return typeof figma.ui.onmessage;");
  check("postMessage and resize pass through", !!r && r.success === true && ok.stub.state.posted.some(m => m.type === "LOG" && m.text === "hi") && ok.stub.state.resizes.length === 1, JSON.stringify(r));
  check("a repeated call is reported once", !!r && (r.warnings || []).length === 1, JSON.stringify(r && r.warnings));

  const bad = open();
  const f = await bad.exec("figma.closePlugin(); throw new Error('boom');");
  check("a failed script still leaves the bridge connected", !!f && f.success === false && !bad.stub.state.windowLost, JSON.stringify(f));

  console.log(passes + " checks passed");
  console.log(failures === 0 ? "ALL PASS" : failures + " FAILURES");
  process.exitCode = failures ? 1 : 0;
}
main().catch(e => { console.log("  FAIL crashed -> " + (e && e.stack || e)); process.exit(1); });
