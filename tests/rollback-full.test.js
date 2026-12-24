// Rollback must put back everything a bridge macro changed. Run: node tests/rollback-full.test.js
// Each case runs a real script through the unmodified plugin (EXECUTE), then ROLLBACK, and
// compares the whole layer tree with the one before the script.
// The stub follows the Plugin API more strictly than usual: see helpers/strict-figma.js.
const { session, tree, diff, mixedText } = require("./helpers/strict-figma.js");

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(extra).slice(0, 400) : "")); }
}

const HUG = { layoutMode: "HORIZONTAL", primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO", layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG" };
const CASES = {
  "shift: a hugging Auto Layout frame keeps hugging": (s) => {
    const f = s.add("FRAME", { name: "Card", x: 10, y: 20, width: 240, height: 80, ...HUG });
    return `bridge.shift("${f.id}", { dx: 50 })`;
  },
  "shift: a text keeps its auto width": (s) => {
    const t = s.add("TEXT", { name: "Title", characters: "Hello", width: 40 });
    return `bridge.shift("${t.id}", { dy: 30 })`;
  },
  "setText: the old text and its auto width": (s) => {
    const t = s.add("TEXT", { name: "Title", characters: "Hello", width: 40 });
    return `await bridge.setText("${t.id}", "A much longer title")`;
  },
  "setText: a text inside an instance": (s) => {
    const inst = s.add("INSTANCE", { name: "Button", componentProperties: {} });
    s.add("TEXT", { name: "Label", characters: "Save", width: 32 }, inst);
    return `await bridge.setText("${inst.id}", { Label: "Cancel" })`;
  },
  "setText: the sizes inside one text": (s) => {
    const t = s.add("TEXT", { name: "Price", characters: "250 USD", width: 56 });
    mixedText(s.stub, t, [{ start: 0, end: 3, fontSize: 24 }, { start: 3, end: 7, fontSize: 14 }]);
    return `await bridge.setText("${t.id}", "1990 EUR")`;
  },
  "setProps: the component properties": (s) => {
    const inst = s.add("INSTANCE", { name: "Button", componentProperties: {
      State: { type: "VARIANT", value: "Default" }, "Label#1:0": { type: "TEXT", value: "Save" }, "Icon#1:1": { type: "BOOLEAN", value: true } } });
    return `bridge.setProps("${inst.id}", { State: "Hover", Label: "Cancel", Icon: false })`;
  },
  "moveInto: the old parent, order and place": (s) => {
    const from = s.add("FRAME", { name: "From", x: 100, y: 100, width: 400, height: 400 });
    const [a, b, c] = ["A", "B", "C"].map((name, i) => s.add("RECTANGLE", { name, x: 10 + i * 20, y: 5 }, from));
    const to = s.add("FRAME", { name: "To", x: 900, y: 0 });
    return `bridge.moveInto(["${a.id}", "${b.id}"], "${to.id}", { layout: "row" })`;
  },
  "moveInto: a section made by the same script goes, the layers stay": (s) => {
    const a = s.add("FRAME", { name: "A", x: 10, y: 10 });
    const b = s.add("FRAME", { name: "B", x: 300, y: 10 });
    return `const box = figma.createSection(); bridge.moveInto(["${a.id}", "${b.id}"], box); bridge.fitSection(box)`;
  },
  "moveInto: a FILL child returns to its Auto Layout parent": (s) => {
    const row = s.add("FRAME", { name: "Row", width: 400, layoutMode: "HORIZONTAL", primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "FIXED" });
    const a = s.add("FRAME", { name: "A", x: 0, width: 200, layoutSizingHorizontal: "FILL", layoutSizingVertical: "FIXED", layoutPositioning: "AUTO" }, row);
    s.add("FRAME", { name: "B", x: 200, width: 200, layoutSizingHorizontal: "FILL", layoutSizingVertical: "FIXED", layoutPositioning: "AUTO" }, row);
    const to = s.add("FRAME", { name: "To", x: 900 });
    return `bridge.moveInto("${a.id}", "${to.id}")`;
  },
  "fitSection: the size of a section and its layers": (s) => {
    const box = s.add("SECTION", { name: "Section", x: 0, y: 0, width: 2000, height: 1500 });
    s.add("FRAME", { name: "A", x: 300, y: 400 }, box);
    return `bridge.fitSection("${box.id}", { padding: 40 })`;
  },
  "fitSection: a layer pinned to the right edge of a frame": (s) => {
    const box = s.add("FRAME", { name: "Frame", x: 0, y: 0, width: 800, height: 600 });
    s.add("RECTANGLE", { name: "Pinned", x: 600, y: 50, constraints: { horizontal: "MAX", vertical: "MIN" } }, box);
    return `bridge.fitSection("${box.id}", { padding: 40 })`;
  },
  "setReaction: the old reactions": (s) => {
    const a = s.add("FRAME", { name: "A", reactions: [] });
    const b = s.add("FRAME", { name: "B", reactions: [], x: 300 });
    return `await bridge.setReaction("${a.id}", { to: "${b.id}" })`;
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
    const good = ran.success && changed && undone.success && left.length === 0;
    if (good) whole++;
    check(name, good, !ran.success ? ran.error : !undone.success ? undone.error : !changed ? "the script changed nothing" : left.join("; "));
    if (good) check("  ...and nothing is reported as lost", !undone.result.incomplete, JSON.stringify(undone.result.incomplete));
  }
  console.log("whole again: " + whole + " of " + Object.keys(CASES).length);

  { // What cannot be put back is named.
    const s = await session();
    const from = s.add("FRAME", { name: "From" });
    const a = s.add("RECTANGLE", { name: "A", x: 5 }, from);
    const to = s.add("FRAME", { name: "To", x: 900 });
    await s.run(`bridge.moveInto("${a.id}", "${to.id}"); figma.getNodeById("${from.id}").remove()`);
    const res = await s.undo();
    const lost = res.success && (res.result.incomplete || []).find((x) => x.id === a.id);
    check("a layer whose old parent is deleted is reported as incomplete", !!lost && lost.properties.includes("parent"), JSON.stringify(res.result || res.error));
  }

  console.log("\n" + passes + " checks passed, " + failures + " failed");
  console.log(failures ? "FAILURES" : "ALL PASS");
  process.exit(failures ? 1 : 0);
})();
