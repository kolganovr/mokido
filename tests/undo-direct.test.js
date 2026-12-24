// Rollback must put back what a script changed with plain assignments and node methods, without
// bridge.snapshot. Run: node tests/undo-direct.test.js
// Each case runs a real script through the unmodified plugin (EXECUTE), then ROLLBACK "last", and
// compares the whole layer tree with the one before the script.
const { session, tree, diff, mixedText } = require("./helpers/strict-figma.js");

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(extra).slice(0, 400) : "")); }
}

const paint = (r) => [{ type: "SOLID", color: { r, g: 0, b: 0 } }];
const get = (n) => `figma.getNodeById("${n.id}")`;
const ROW = { layoutMode: "HORIZONTAL", primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "FIXED" };

const CASES = {
  "x and y, with = and +=": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10, y: 20 });
    return `const n = ${get(a)}; n.x = 300; n.y += 40`;
  },
  "fills in a loop over children": (s) => {
    const f = s.add("FRAME", { name: "List" });
    for (let i = 0; i < 3; i++) s.add("RECTANGLE", { name: "R" + i, fills: paint(i / 4) }, f);
    return `for (const c of ${get(f)}.children) c.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]`;
  },
  "characters and the auto width": (s) => {
    const t = s.add("TEXT", { name: "Title", characters: "Hello", width: 40 });
    return `const t = await figma.getNodeByIdAsync("${t.id}"); await figma.loadFontAsync(t.fontName); t.characters = "A longer title"`;
  },
  "font name and size of a text": (s) => {
    const t = s.add("TEXT", { name: "Title", characters: "Hello", width: 40 });
    return `const t = ${get(t)}; await figma.loadFontAsync({ family: "Inter", style: "Bold" }); t.fontName = { family: "Inter", style: "Bold" }; t.fontSize = 32`;
  },
  "a text with two sizes gets one": (s) => {
    const t = s.add("TEXT", { name: "Price", characters: "250 USD", width: 56 });
    mixedText(s.stub, t, [{ start: 0, end: 3, fontSize: 24 }, { start: 3, end: 7, fontSize: 14 }]);
    return `const t = ${get(t)}; t.setRangeFontSize(0, 7, 18)`;
  },
  "name and visibility": (s) => {
    const a = s.add("FRAME", { name: "Old" });
    return `const n = ${get(a)}; n.name = "New"; n.visible = false`;
  },
  "strokes, effects, padding, spacing, alignment": (s) => {
    const a = s.add("FRAME", { name: "Card", strokes: paint(0.5), strokeWeight: 1, effects: [], paddingLeft: 8, itemSpacing: 4, primaryAxisAlignItems: "MIN", ...ROW });
    return `const n = ${get(a)}; n.strokes = []; n.strokeWeight = 3; n.effects = [{ type: "LAYER_BLUR", radius: 4 }]; n.paddingLeft = 24; n.itemSpacing = 16; n.primaryAxisAlignItems = "CENTER"`;
  },
  "resize of a frame that hugs": (s) => {
    const a = s.add("FRAME", { name: "Card", width: 240, height: 80, layoutMode: "HORIZONTAL", primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO", layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG" });
    let sizing = "HUG"; // back to HUG: Figma sizes the frame by its content again
    Object.defineProperty(a, "layoutSizingHorizontal", { enumerable: true, get: () => sizing, set(v) { sizing = v; if (v === "HUG") { a.width = 240; a.height = 80; } } });
    return `const n = ${get(a)}; n.resize(500, 300)`;
  },
  "Auto Layout switched on: the layers return to their places": (s) => {
    const f = s.add("FRAME", { name: "Free", width: 400 });
    s.add("RECTANGLE", { name: "A", x: 200, y: 30 }, f);
    s.add("RECTANGLE", { name: "B", x: 20, y: 60 }, f);
    return `const f = ${get(f)}; f.layoutMode = "HORIZONTAL"`;
  },
  "a layer edited before its frame gets Auto Layout": (s) => {
    const f = s.add("FRAME", { name: "Free", width: 400 });
    const a = s.add("RECTANGLE", { name: "A", x: 200, y: 30, opacity: 1 }, f);
    return `const a = ${get(a)}; a.opacity = 0.5; a.parent.layoutMode = "HORIZONTAL"`;
  },
  "bridge.setPosition": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10, y: 20 });
    return `bridge.setPosition(${get(a)}, 200, 300)`;
  },
  "resizeWithoutConstraints leaves the layers inside alone": (s) => {
    const f = s.add("FRAME", { name: "Free", width: 400, height: 300 });
    s.add("RECTANGLE", { name: "Pinned right", x: 300, y: 10, constraints: { horizontal: "MAX", vertical: "MIN" } }, f);
    return `const f = ${get(f)}; f.x = 5; f.resizeWithoutConstraints(800, 600)`;
  },
  "a text style with a font nobody loaded": (s) => {
    const t = s.add("TEXT", { name: "Title", characters: "Hello", width: 40 });
    const need = () => { if (!s.stub.state.fontLoads.includes(font.family + "/" + font.style)) throw new Error("unloaded font " + font.family); };
    let font = { family: "Inter", style: "Regular" }, size = 14;
    Object.defineProperty(t, "fontName", { enumerable: true, configurable: true, get: () => font, set(v) { need(); font = v; } });
    Object.defineProperty(t, "fontSize", { enumerable: true, configurable: true, get: () => size, set(v) { need(); size = v; } });
    s.stub.setMethod(t, "setTextStyleIdAsync", async () => { font = { family: "Montserrat", style: "Bold" }; size = 32; });
    return `await ${get(t)}.setTextStyleIdAsync("S:1")`;
  },
  "appendChild of an old layer": (s) => {
    const from = s.add("FRAME", { name: "From" });
    const [a] = ["A", "B", "C"].map((name, i) => s.add("RECTANGLE", { name, x: i * 20 }, from));
    const to = s.add("FRAME", { name: "To", x: 900 });
    return `const to = ${get(to)}; to.appendChild(${get(a)})`;
  },
  "insertChild: a new order": (s) => {
    const f = s.add("FRAME", { name: "List" });
    const kids = ["A", "B", "C"].map((name, i) => s.add("RECTANGLE", { name, x: i * 20 }, f));
    return `const f = ${get(f)}; f.insertChild(0, ${get(kids[2])})`;
  },
  "insertChild: a middle layer goes first": (s) => {
    const f = s.add("FRAME", { name: "List" });
    const kids = ["A", "B", "C"].map((name, i) => s.add("RECTANGLE", { name, x: i * 20 }, f));
    return `const f = ${get(f)}; f.insertChild(0, ${get(kids[1])})`;
  },
  "a page sorted by name": (s) => {
    ["D", "B", "E", "A", "C"].forEach((name) => s.add("FRAME", { name }));
    return `const page = figma.currentPage; [...page.children].sort((a, b) => a.name < b.name ? -1 : 1).forEach((f, i) => page.insertChild(i, f))`;
  },
  "a new frame around old layers": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10 });
    const b = s.add("FRAME", { name: "B", x: 300 });
    return `const box = figma.createFrame(); box.name = "Box"; for (const n of [${get(a)}, ${get(b)}]) { box.appendChild(n); n.x = 0; }`;
  },
  "setProperties of an instance": (s) => {
    const inst = s.add("INSTANCE", { name: "Button", componentProperties: { State: { type: "VARIANT", value: "Default" }, "Label#1:0": { type: "TEXT", value: "Save" } } });
    return `const i = ${get(inst)}; i.setProperties({ State: "Hover", "Label#1:0": "Cancel" })`;
  },
  "swapComponent": (s) => {
    const one = s.add("COMPONENT", { name: "One" }), two = s.add("COMPONENT", { name: "Two" });
    const inst = s.add("INSTANCE", { name: "Icon", mainComponent: one, main: one.id });
    s.stub.setMethod(inst, "swapComponent", (c) => { inst.mainComponent = c; inst.main = c.id; });
    return `const i = ${get(inst)}; i.swapComponent(${get(two)})`;
  },
  "a text and its color inside an instance": (s) => {
    const inst = s.add("INSTANCE", { name: "Button", componentProperties: {} });
    const t = s.add("TEXT", { name: "Label", characters: "Save", width: 32, fills: paint(0) }, inst);
    return `const t = ${get(t)}; await figma.loadFontAsync(t.fontName); t.characters = "Cancel"; t.fills = []`;
  },
  "edits made inside a bridge.define module": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10 });
    return `bridge.define("kit", "module.exports = { move(n) { n.x = 500; } }"); bridge.require("kit").move(${get(a)})`;
  },
  "a script that failed halfway": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10, opacity: 1 });
    return `const n = ${get(a)}; n.x = 99; n.opacity = 0.5; /*fails*/ throw new Error("halfway")`;
  }
};

(async () => {
  let whole = 0;
  for (const [name, build] of Object.entries(CASES)) {
    const s = await session();
    const code = build(s);
    const before = tree(s.page);
    const ran = await s.run(code);
    const changed = diff(before, tree(s.page), "page").length > 0;
    const undone = await s.undo();
    const left = diff(before, tree(s.page), "page");
    const good = (ran.success || code.includes("/*fails*/")) && changed && undone.success && left.length === 0;
    if (good) whole++;
    check(name, good, !undone.success ? undone.error : !changed ? "the script changed nothing " + ran.error : (ran.error || "") + left.join("; "));
    if (good) check("  ...and nothing is reported as lost", !undone.result.incomplete, JSON.stringify(undone.result.incomplete));
  }
  console.log("whole again: " + whole + " of " + Object.keys(CASES).length);

  { // "last" is the last write, not the one before it.
    const s = await session();
    const a = s.add("FRAME", { name: "A", x: 10 });
    await s.run(`figma.createFrame().name = "Earlier work"`);
    await s.run(`const n = ${get(a)}; n.x = 500`);
    await s.undo();
    check("undo after a direct edit leaves the earlier work alone", a.x === 10 && s.page.children.some((n) => n.name === "Earlier work"), a.x + " " + s.page.children.map((n) => n.name));
  }
  { // The reply to the agent does not grow with the number of layers.
    const s = await session();
    const f = s.add("FRAME", { name: "List" });
    for (let i = 0; i < 300; i++) s.add("RECTANGLE", { name: "R" + i }, f);
    const res = await s.run(`for (const c of ${get(f)}.children) c.x = 7; return 1`);
    check("300 edited layers: a checkpoint id, no list of ids", !!res.checkpointId && res.modified.length === 0, JSON.stringify(res).slice(0, 200));
    const undone = await s.undo();
    check("...undone, and the reply lists at most 100 of them", f.children.every((c) => c.x === 0) && undone.success && undone.result.restored.length === 100 && undone.result.restored_total === 300, JSON.stringify(undone).slice(0, 200));
  }
  { // The agent has to learn that a failed script left edits behind, and how to undo them.
    const s = await session();
    const a = s.add("FRAME", { name: "A", x: 10 });
    const res = await s.run(`const n = ${get(a)}; n.x = 99; throw new Error("halfway")`);
    check("a script that failed after plain edits: the reply has the checkpoint id", !res.success && !!res.checkpointId, JSON.stringify(res).slice(0, 300));
    const { errorDetails } = require("../figma/lib/jobs.js");
    check("...and the server passes it on", !!errorDetails(res).checkpoint_id, JSON.stringify(errorDetails(res)));
    const clean = await s.run('throw new Error("nothing done")');
    check("...but not when nothing was changed", !clean.success && !clean.checkpointId, JSON.stringify(clean).slice(0, 300));
  }
  { // A layer the script made and then edited is removed, not missing.
    const s = await session();
    const a = s.add("FRAME", { name: "A", x: 10 });
    await s.run(`const box = figma.createSection(); bridge.moveInto([${get(a)}], box); bridge.fitSection(box)`);
    const undone = await s.undo();
    check("a section made and fitted by one script: removed, nothing missing", undone.success && undone.result.removed.length === 1 && undone.result.missing.length === 0, JSON.stringify(undone).slice(0, 300));
  }
  { // Too much to remember is said, never silently dropped.
    const s = await session();
    const f = s.add("FRAME", { name: "List" });
    for (let i = 0; i < 2100; i++) s.add("RECTANGLE", { name: "R" + i }, f);
    await s.run(`for (const c of ${get(f)}.children) c.x = 7`);
    const undone = await s.undo();
    check("over 2000 layers: the rest is counted in not_tracked", undone.success && undone.result.not_tracked === 100 && f.children.filter((c) => c.x === 0).length === 2000, JSON.stringify(undone).slice(-200));
  }
  { // Plain objects, styles and reads are not layers.
    const s = await session();
    const a = s.add("FRAME", { name: "A", x: 10 });
    const res = await s.run(`const p = { id: "1", type: "x" }; p.x = 1; p.name = "q"; return p.x + ${get(a)}.x`);
    check("plain objects work and journal nothing", res.success && res.result === 11 && !res.checkpointId, JSON.stringify(res).slice(0, 200));
    const bare = await s.run("const o = Object.create(null); o.x = 2; return o.x");
    check("an object without a prototype works too", bare.success && bare.result === 2 && !bare.checkpointId, JSON.stringify(bare).slice(0, 200));
    const asked = await s.run(`const n = ${get(a)}; return typeof n.resize === "function" && !!n.setProperties === false`);
    check("asking whether a method exists is a read", asked.success && !asked.checkpointId, JSON.stringify(asked).slice(0, 200));
    const bad = await s.run(`const n = null;\n  n.x = 1`);
    check("an assignment to null: a clear error on the right line", !bad.success && bad.code === "UNDEFINED_VALUE" && bad.line === 2 && !/Symbol|\$_/.test(bad.error), bad.error);
    const col = await s.run(`const n = ${get(a)}; n.x = 1; n.y = 2; n.oops.z()`);
    check("...and the column is the one in the script", col.column === `const n = ${get(a)}; n.x = 1; n.y = 2; n.oops.z()`.indexOf("z()") + 1, col.column);
  }

  console.log("\n" + passes + " checks passed, " + failures + " failed");
  console.log(failures ? "FAILURES" : "ALL PASS");
  process.exit(failures ? 1 : 0);
})();
