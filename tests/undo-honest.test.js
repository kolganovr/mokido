// Undo must not write into a layer what was never in it, take back another step than the last one,
// or call a layer restored while a variable is still bound to it. Run: node tests/undo-honest.test.js
const { session, tree, diff } = require("./helpers/strict-figma.js");

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(extra).slice(0, 400) : "")); }
}
const get = (n) => `figma.getNodeById(${JSON.stringify(n.id)})`;

function withVariables(s, node, bound) {
  node.boundVariables = bound || {};
  s.stub.figma.variables.getVariableById = (id) => ({ id });
  s.stub.setMethod(node, "setBoundVariable", (field, v) => {
    const next = Object.assign({}, node.boundVariables);
    if (v) next[field] = { type: "VARIABLE_ALIAS", id: v.id }; else delete next[field];
    node.boundVariables = next;
  });
  return node;
}

(async () => {
  { // A report row { id, type, parent, ... } looks like a layer, and undo used to write it into the real one.
    const s = await session();
    const a = s.add("RECTANGLE", { name: "Card", x: 3, y: 4 });
    const first = await s.run(`${get(a)}.x = 50`);
    const read = await s.run(`const n = ${get(a)}; const row = { id: n.id, type: n.type, parent: n.parent.id, x: 7, name: "row" }; row.name = "other"; return row`);
    check("a report row is not journaled as a layer", first.success && read.success && !read.checkpointId, JSON.stringify(read).slice(0, 300));
    const undone = await s.undo();
    check("...and undo takes back the real edit, the name stays", undone.success && a.name === "Card" && a.x === 3, a.name + " " + a.x);
  }
  for (const [name, bound, script] of [
    ["bound to a variable of the same value", {}, `n.setBoundVariable("opacity", { id: "V:1" })`],
    ["bound and edited", {}, `n.x = 9; n.setBoundVariable("opacity", { id: "V:1" })`],
    ["another variable", { opacity: { type: "VARIABLE_ALIAS", id: "V:0" } }, `n.setBoundVariable("opacity", { id: "V:1" })`],
    ["one more field", { opacity: { type: "VARIABLE_ALIAS", id: "V:0" } }, `n.setBoundVariable("itemSpacing", { id: "V:1" })`],
    ["unbound", { opacity: { type: "VARIABLE_ALIAS", id: "V:0" } }, `n.setBoundVariable("opacity", null)`]
  ]) {
    const s = await session();
    const a = withVariables(s, s.add("FRAME", { name: "Card", x: 3, opacity: 1 }), bound);
    const before = tree(s.page);
    const ran = await s.run(`const n = ${get(a)}; ${script}`);
    const changed = diff(before, tree(s.page), "page").length > 0;
    const undone = await s.undo();
    const left = diff(before, tree(s.page), "page");
    check("undo of a variable binding: " + name, ran.success && changed && undone.success && !left.length && !undone.result.incomplete, ran.error || left.join("; ") || JSON.stringify(undone));
  }
  { // A field that refuses to let go is named.
    const s = await session();
    const a = withVariables(s, s.add("FRAME", { name: "Card", opacity: 1 }));
    await s.run(`${get(a)}.setBoundVariable("opacity", { id: "V:1" })`);
    s.stub.setMethod(a, "setBoundVariable", () => { throw new Error("no"); });
    const undone = await s.undo();
    check("a binding that stays is reported as not restored", undone.success && !!undone.result.incomplete && undone.result.incomplete[0].properties.includes("boundVariables"), JSON.stringify(undone.result));
  }

  const setup = async () => {
    const s = await session();
    const a = s.add("RECTANGLE", { name: "A", x: 3, y: 4 });
    const b = s.add("RECTANGLE", { name: "B", x: 300, y: 4 });
    const first = await s.run(`${get(a)}.x = 50`);
    return { s, a, b, first };
  };
  for (const [name, script] of [
    ["n[key] = value", (a) => `const k = "y"; ${get(a)}[k] = 99`],
    ["Object.assign(n, ...)", (a) => `Object.assign(${get(a)}, { y: 99 })`],
    ["a deleted layer", (a, b) => `${get(b)}.remove()`]
  ]) {
    const { s, a, b, first } = await setup();
    const second = await s.run(script(a, b), { writes: true });
    const undone = await s.undo();
    check("the last write is not in the journal, \"last\" does not undo the one before: " + name,
      second.success && !second.checkpointId && !undone.success && a.x === 50, JSON.stringify(undone));
    check("...the answer names the checkpoint that can be undone", String(undone.error).includes(first.checkpointId) && /Ctrl\+Z/.test(undone.error), undone.error);
    const byId = await s.undo(first.checkpointId);
    check("...and undoing it by id works", byId.success && a.x === 3, JSON.stringify(byId));
  }
  { // The gap is behind a newer checkpoint: that one is undone, the next "last" stops.
    const { s, a } = await setup();
    await s.run(`const k = "y"; ${get(a)}[k] = 99`, { writes: true });
    await s.run(`${get(a)}.x = 70`, { writes: true });
    const one = await s.undo();
    const at = a.x;
    const two = await s.undo();
    check("undo goes back to the gap and stops there", one.success && at === 50 && !two.success && a.x === 50, at + " " + a.x + " " + JSON.stringify(two));
  }
  for (const [name, script, opts] of [
    ["a script that only selects", (a) => `figma.currentPage.selection = [${get(a)}]`, { writes: true, layers: false }],
    ["a read", (a) => `return ${get(a)}.x`, { writes: false }],
    ["a script that failed before it changed anything", () => `throw new Error("early")`, { writes: true }],
    ["a script that journals by itself", (a) => `const cp = bridge.checkpoint("own"); ${get(a)}.x = 60; cp.commit()`, { writes: true }]
  ]) {
    const { s, a } = await setup();
    await s.run(script(a), opts);
    const undone = await s.undo();
    check("\"last\" still works after " + name, undone.success && a.x !== 60, JSON.stringify(undone) + " " + a.x);
  }
  { // Selecting a layer that sits at 0,0 over another one is no reason to move it: the journal would not know.
    for (const [name, opts, moves] of [["selects", { writes: true, layers: false }, false], ["writes", { writes: true }, true]]) {
      const s = await session();
      const a = s.add("FRAME", { name: "A", x: 0, y: 0, width: 100, height: 100 });
      const b = s.add("FRAME", { name: "B", x: 500, y: 0, width: 100, height: 100 });
      await s.run(`${get(b)}.x = 600`, { writes: true });
      await s.run(`figma.currentPage.selection = [${get(a)}]`, opts);
      check("a script that only " + name + (moves ? " still gets its layer placed" : " leaves the layer where it is"), moves ? a.x !== 0 || a.y !== 0 : a.x === 0 && a.y === 0, a.x + "," + a.y);
    }
  }
  { // It failed after an edit the journal cannot see: nobody knows that, so the undo of the write before it has to say so.
    const { s, a, b } = await setup();
    const failed = await s.run(`const k = "y"; ${get(b)}[k] = 99; throw new Error("late")`, { writes: true });
    const undone = await s.undo();
    check("undo past a failed script says the script may have left edits", !failed.success && undone.success && a.x === 3 && b.y === 99 &&
      /failed/.test(undone.result.note || ""), JSON.stringify(undone));
    await s.run(`${get(a)}.x = 70`, { writes: true });
    const later = await s.undo();
    check("...and only that undo", later.success && a.x === 3 && !later.result.note, JSON.stringify(later));
  }
  { // bridge.rollback in a script, twice in a row.
    const { s, a } = await setup();
    await s.run(`${get(a)}.x = 70`, { writes: true });
    const one = await s.run(`return bridge.rollback("last")`, { writes: true });
    const two = await s.run(`return bridge.rollback("last")`, { writes: true });
    check("two bridge.rollback(\"last\") in a row undo two writes", one.success && two.success && a.x === 3, a.x + " " + JSON.stringify(two));
  }

  console.log("\n" + passes + " checks passed, " + failures + " failed");
  console.log(failures ? "FAILURES" : "ALL PASS");
  process.exit(failures ? 1 : 0);
})();
