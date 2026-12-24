// bridge.shift / bridge.setPosition on Auto Layout children. Run: node tests/shift-layout.test.js
// In Figma the parent places such a child: an assignment to its x / y does nothing and throws
// nothing, so the macro used to answer "moved" about a layer that stayed where it was.
const { createFigmaStub, loadPlugin } = require("./helpers/figma-stub.js");

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(extra).slice(0, 400) : "")); }
}

async function scene(code) {
  const stub = createFigmaStub();
  const onmessage = loadPlugin(stub, { timerScale: 0.001 });
  const add = (props, parent) => {
    const n = stub.add("FRAME", props, parent);
    for (const k of ["x", "y"]) { // like Figma: ignored for a child that Auto Layout places
      let v = n[k];
      Object.defineProperty(n, k, {
        enumerable: true, get: () => v,
        set(next) { if (!(n.parent.layoutMode && n.parent.layoutMode !== "NONE" && n.layoutPositioning !== "ABSOLUTE")) v = next; }
      });
    }
    return n;
  };
  const row = add({ name: "Row", layoutMode: "HORIZONTAL" });
  const n = {
    row,
    kid: add({ name: "Kid", x: 10, y: 10, layoutPositioning: "AUTO" }, row),
    badge: add({ name: "Badge", x: 10, y: 10, layoutPositioning: "ABSOLUTE" }, row),
    free: add({ name: "Free", x: 10, y: 10 })
  };
  await onmessage({ type: "EXECUTE", id: "t", startTime: 0, code: code(n) });
  return Object.assign(n, { res: stub.state.posted.find((m) => m.type === "RESULT" && m.id === "t") });
}
const at = (n) => n.x + "," + n.y;

(async () => {
  let honest = 0;
  const one = (name, good, extra) => { if (good) honest++; check(name, good, extra); };
  const refused = (s) => !s.res.success && /Auto Layout/.test(s.res.error) && /"Kid"/.test(s.res.error) && /ABSOLUTE/.test(s.res.error);

  let s = await scene((n) => `return bridge.shift("${n.kid.id}", { dx: 5 })`);
  one("shift: a child placed by Auto Layout is refused by name, with the remedy", refused(s), JSON.stringify(s.res.error || s.res.result));
  s = await scene((n) => `bridge.setPosition(figma.getNodeById("${n.kid.id}"), 50, 60); return "moved"`);
  one("setPosition: the same", refused(s), JSON.stringify(s.res.error || s.res.result));
  s = await scene((n) => `return bridge.shift(["${n.free.id}", "${n.kid.id}"], { dx: 5 })`);
  one("shift: one such layer in the list, and none is moved", refused(s) && at(s.free) === "10,10", at(s.free) + " " + JSON.stringify(s.res.error || s.res.result));
  s = await scene((n) => `return bridge.shift("${n.badge.id}", { dx: 5 })`);
  one("shift: an ABSOLUTE child moves", s.res.success && at(s.badge) === "15,10", s.res.error);
  s = await scene((n) => `bridge.shift("${n.row.id}", { dx: 5 }); bridge.setPosition(figma.getNodeById("${n.free.id}"), 1, 2)`);
  one("the Auto Layout frame itself and a free layer move", s.res.success && at(s.row) === "5,0" && at(s.free) === "1,2", s.res.error);
  s = await scene((n) => `bridge.shift("${n.kid.id}", {}); bridge.setPosition(figma.getNodeById("${n.kid.id}"), 10, 10)`);
  one("a move to the same place is not an error", s.res.success, s.res.error);

  console.log("honest: " + honest + " of 6");
  console.log("\n" + passes + " checks passed, " + failures + " failed");
  console.log(failures ? "FAILURES" : "ALL PASS");
  process.exit(failures ? 1 : 0);
})();
