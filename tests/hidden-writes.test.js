// A script that changes a node in a roundabout way must be run, not answered as a read.
// Run: node tests/hidden-writes.test.js
// Every form is first executed on a recording node, so the list itself is checked: a "write" must
// really change the node, a "read" must not. Then the read guard is asked, as on the second read in a row.
const { classifyScript, mayWrite, mayEditLayers } = require("../figma/lib/classify.js");
const guards = require("../figma/lib/guards.js");

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(extra).slice(0, 300) : "")); }
}

const N = `const n = figma.getNodeById("1:2"); `;
const F = `const f = figma.getNodeById("1:1"); `;
const WRITES = {
  "n[key] = v": N + `const key = "opacity"; n[key] = 0.5`,
  "n[key] in a loop over children": F + `const X = "x"; for (const r of f.children) { r[X] = 10; }`,
  "n[\"fills\"] = v": N + `n["fills"] = []`,
  "n[`x`] = v": N + "n[`x`] = 5",
  "nested key": N + `const map = { a: ["x"] }; n[map["a"][0]] = 1`,
  "key over two lines": N + `n[\n  "opac" +\n  "ity"\n] = 0.1`,
  "n[key] += v": N + `const k = "x"; n[k] += 4`,
  "n[key]++": N + `const k = "x"; n[k]++`,
  "++n[key]": N + `const k = "x"; ++n[k]`,
  "n.x **= 2": N + `n.x **= 2`,
  "n.name ||= v": N + `n.name = ""; n.name ||= "a"`.replace(`n.name = ""; `, `n.visible &&= false; `),
  "n[key] ??= v": N + `const k = "maxWidth"; n[k] ??= 100`,
  "Object.assign(n, {...})": N + `Object.assign(n, { x: 1, y: 2 })`,
  "Object.assign(n, patch) over children": F + `const patch = { opacity: 1 }; f.children.forEach(c => Object.assign(c, patch))`,
  "Object.assign over two lines": N + `Object\n  .assign(\n    n,\n    { x: 1 })`,
  "const { assign } = Object": N + `const { assign } = Object; assign(n, { x: 3 })`,
  "const put = Object.assign": N + `const put = Object.assign; put(n, { x: 3 })`,
  "Reflect.set": N + `Reflect.set(n, "x", 7)`,
  "object pattern as the target": N + `({ a: n.x, b: n.y } = { a: 1, b: 2 })`,
  "list pattern as the target": F + `const [a, b] = f.children; [a.x, b.x] = [b.x, a.x + 1]`,
  "pattern with a computed key": N + `const k = "x"; [n[k]] = [3]`,
  "for (n.x of list)": N + `for (n.x of [1, 2]) {}`,
  "alias of a node": N + `const t = n; const k = "y"; t[k] = 5`,
  "alias picked by a condition": N + `const k = "y"; const t = n.x > 100 ? {} : n; t[k] = 5`,
  "alias from a list": F + `const list = f.children.filter(c => c.visible); const k = "y"; list[0][k] = 5`,
  "a node kept in an object": N + `const ctx = { n }; const k = "y"; ctx.n[k] = 5`,
  "a node kept in a map by id": F + `const by = {}; for (const c of f.children) by[c.id] = c; const k = "x"; by["1:3"][k] = 5`,
  "a node put into a nested map": F + `const out = { by: {} }; for (const c of f.children) out.by[c.id] = c; const k = "x"; out.by["1:3"][k] = 5`,
  "nodes pushed into lists of a map": F + `const by = {}; f.children.forEach(c => { (by[c.type] = by[c.type] || []).push(c); }); const k = "x"; by.RECTANGLE[0][k] = 5`,
  "a node put in by a function": F + `const by = {}; const keep = (m, c) => { m[c.id] = c; }; f.children.forEach(c => keep(by, c)); const k = "x"; by["1:3"][k] = 5`,
  "the biggest one by reduce": F + `const k = "x"; const top = f.children.reduce((a, c) => a && a.x > c.x ? a : c, null); top[k] = 5`,
  "page.flowStartingPoints": `const page = figma.currentPage; page.flowStartingPoints = []`,
  "own function (node, key, value)": N + `function put(node, key, value) { node[key] = value; } put(n, "x", 4)`,
  "own arrow function": N + `const put = (node, key, value) => { node[key] = value; }; put(n, "x", 4)`,
  "own function passed to forEach": F + `const k = "x"; function paint(c) { c[k] = 1; } f.children.forEach(paint)`,
  "method of an own object": N + `const kit = { put(node, k) { node[k] = 2; } }; kit.put(n, "x")`,
  "Object.entries(patch)": N + `Object.entries({ x: 1, y: 2 }).forEach(([k, v]) => { n[k] = v; })`,
  "a name that is a map elsewhere": F + `const count = (list) => { const c = {}; list.forEach(i => { c[i] = 1; }); return c; }; const k = "x"; for (const c of f.children) c[k] = 3; count([1])`,
  "n[\"remove\"]()": N + `n["remove"]()`,
  "n[method]()": N + `const m = "remove"; n[m]()`,
  "n.remove?.()": N + `n.remove?.()`,
  "n?.resize?.(1, 1)": N + `n?.resize?.(1, 1)`,
  "n.resize.call(n, 1, 1)": N + `n.resize.call(n, 1, 1)`,
  "const f = n.resize.bind(n)": N + `const go = n.resize.bind(n); go(2, 2)`,
  "a rarer property": N + `n.exportSettings = []`,
  "a grid property": N + `n.gridRowSpan = 2`,
  "a call that is not in the short list": N + `n.lockAspectRatio()`,
  "write inside a template literal": N + "const s = `${n[\"x\"] = 5}`",
  "write after a regular expression": N + `const re = /["'\`]/; const k = "x"; if (re.test("a") === false) n[k] = 5`,
  "for (n of list), n declared before": F + `const k = "x"; let c; for (c of f.children) c[k] = 1`,
  "[n] = list, n declared before": F + `let c; [c] = f.children; Object.assign(c, { x: 1 })`,
  "({ a: n } = map), n declared before": N + `const k = "x"; let c; ({ a: c } = { a: n }); c[k] = 1`,
  "a node put in by Object.assign": N + `const box = {}; Object.assign(box, { target: n }); const k = "x"; box.target[k] = 1`,
  "a node put in by Object.defineProperty": N + `const box = {}; Object.defineProperty(box, "target", { value: n }); const k = "x"; box.target[k] = 1`,
  "reduce that hands the node on": F + `const k = "x"; f.children.reduce((prev, cur) => { if (prev) prev[k] = 1; return cur; }, null)`,
  "Object?.[\"assign\"]": N + `Object?.["assign"](n, { x: 1 })`,
  "assignment in the other branch": N + `const k = "x"; let b; const t = n.visible ? n : b = {}; t[k] = 1`,
  "write between two regular expressions": N + `if (!n) { return; } /'/.test(n.name); const k = "x"; n[k] = 1; /'/.test(n.name)`,
  "write next to a map being filled": F + `const out = {}; const k = "x"; for (const c of f.children) { out[c.id] = c.name; c[k] = 0; }`
};
const READS = {
  "map by id": F + `const out = {}; for (const c of f.children) out[c.id] = c.width; return out`,
  "map with nested objects": F + `const out = {}; for (const c of f.children) { out[c.id] = {}; out[c.id][c.type] = c.name; } return out`,
  "map with lists": F + `const by = {}; f.children.forEach(c => { (by[c.type] = by[c.type] || []).push(c.id); }); return by`,
  "counter": F + `const n = {}; for (const c of f.children) n[c.type] = (n[c.type] || 0) + 1; return n`,
  "counter with ++": F + `const n = {}; for (const c of f.children) { n[c.type] ??= 0; n[c.type]++; } return n`,
  "reduce into {}": F + `return f.children.reduce((acc, c) => { acc[c.id] = c.x; return acc; }, {})`,
  "reduce with a function (acc, c)": F + `return f.children.reduce(function (acc, c) { acc[c.type] = 1; return acc; }, {})`,
  "list by index": F + `const list = []; f.children.forEach((c, i) => { list[i] = c.name; }); return list`,
  "new Array": F + `const list = new Array(2); f.children.forEach((c, i) => { list[i] = c.name; }); return list`,
  "Object.assign({}, ...)": N + `return Object.assign({}, { x: n.x })`,
  "Object.assign(out, ...)": N + `const out = {}; Object.assign(out, { x: n.x }); return out`,
  "walk(node, out)": F + `function walk(node, out) { out[node.id] = node.name; (node.children || []).forEach(k => walk(k, out)); return out; } return walk(f, {})`,
  "walk with a default": F + `const walk = (node, out = {}) => { out[node.id] = node.name; for (const k of node.children || []) walk(k, out); return out; }; return walk(f)`,
  "Object.fromEntries": F + `const m = Object.fromEntries(f.children.map(c => [c.id, c.x])); m["sum"] = 1; return m`,
  "copy of a list": F + `const xs = f.children.map(c => c.x); xs[0] = 0; return xs`,
  "spread copy": N + `const p = { ...{ a: n.x } }; const k = "b"; p[k] = n.y; return p`,
  "let without a value": N + `let out; out = {}; out["a"] = n.x; return out`,
  "comparisons": N + `const k = "x"; return n[k] === 3 || n["y"] == 4 || n[k] >= 2 || n[k] != 1`,
  "arrow functions": F + `return f.children.map(c => c["name"])`,
  "destructuring a node": N + `const { x, y, name } = n; return { x, y, name }`,
  "destructuring with defaults": N + `const { x = 0, children = [] } = n; return [x, children.length]`,
  "loop variables": F + `let sum = 0; for (let i = 0; i < f.children.length; i++) sum += f.children[i].x; return sum`,
  "swap in a list": F + `const a = f.children.map(c => c.x); [a[0], a[1]] = [a[1], a[0]]; return a`,
  "a write in a string": N + `return n.name + 'n["x"] = 1'`,
  "a write in a comment": N + `// Object.assign(n, { x: 1 })\nreturn n.x`,
  "a method asked about": N + `return typeof n["resize"] === "function"`,
  "a table of functions": F + `const by = { FRAME: c => c.name, TEXT: c => c.id }; return f.children.map(c => (by[c.type] || (() => 0))(c))`,
  "a table of functions called at once": F + `const by = { RECTANGLE: c => c.name }; return f.children.map(c => by[c.type](c))`,
  "notes in bridge.state": F + `bridge.state.sizes = {}; for (const c of f.children) bridge.state.sizes[c.id] = c.width; return 1`,
  "notes in bridge.state, kept": F + `bridge.state.sizes = bridge.state.sizes || {}; for (const c of f.children) bridge.state.sizes[c.id] = c.width; return 1`,
  "const { currentPage } = figma": `const { currentPage } = figma; return currentPage.children.length`,
  "Map": F + `const m = new Map(); for (const c of f.children) m.set(c.id, c.name); return [...m]`,
  "map of maps declared at once": F + `const out = { by: {}, last: {} }; for (const c of f.children) { out.by[c.type] = out.by[c.type] || {}; out.by[c.type][c.name] = (out.by[c.type][c.name] || 0) + 1; } return out`,
  "own counter function": F + `const add = (m, k) => m[k] = (m[k] || 0) + 1; const types = {}, names = {}; for (const c of f.children) { add(types, c.type); add(names, c.name); } return { types, names }`,
  "reduce with a comma": F + `const sort = m => Object.entries(m); return sort(f.children.reduce((m, c) => (m[c.id] = 1, m), {}))`,
  "a mark on an entry of its own": F + `const e = f.children.map(c => ({ id: c.id })); for (const r of e) r.total = 1; return e`,
  "a note that may be kept": F + `const again = true; bridge.state.sizes = again ? {} : bridge.state.sizes; for (const c of f.children) bridge.state.sizes[c.id] = c.width; return 1`,
  "two notes made of each other": `bridge.state.a = bridge.state.b || {}; bridge.state.b = bridge.state.a || {}; bridge.state.a[figma.currentPage.id] = 1; return figma.currentPage.x`,
  "a regular expression after a block": F + `const out = []; for (const c of f.children) { if (!c.visible) { continue; } /^\\d+/.test(c.name) || out.push(c.id); } return out`,
  "division after an object": N + `const o = { a: n.x }; return { a: 1 }.a / 2 + o.a / 2`,
  "Object.assign into an own map": N + `const out = { a: {} }; Object.assign(out, { x: n.x }); out.a[n.id] = n.y; return out`,
  "division and regular expressions": N + `return [n.width / 2, /[a-z]=1/.test(n.name), n.x / n.y / 2]`
};

// A node that records every change; its methods too.
function recorder() {
  const log = [];
  const node = (id, extra) => {
    const at = Object.assign({ id, type: "RECTANGLE", name: "N" + id, x: 3, y: 4, width: 10, height: 10, opacity: 1, visible: true, maxWidth: null, parent: {} }, extra);
    for (const m of ["remove", "resize", "lockAspectRatio"]) at[m] = function () { log.push(id + "." + m); };
    return new Proxy(at, {
      set(t, k, v) { log.push(id + "." + String(k)); t[k] = v; return true; },
      defineProperty(t, k, d) { return Reflect.defineProperty(t, k, d); }
    });
  };
  const kids = [node("1:3"), node("1:4")];
  const f = node("1:1", { type: "FRAME", children: kids });
  const all = { "1:1": f, "1:2": node("1:2"), "1:3": kids[0], "1:4": kids[1] };
  return { log, figma: { getNodeById: (id) => all[id], currentPage: f }, bridge: { state: {} } };
}
function changes(code) {
  const r = recorder();
  new Function("figma", "bridge", code)(r.figma, r.bridge);
  return r.log.length;
}
// The answer of the guard on the second read in a row.
function blocked(code) {
  guards.READ_STATE.streak = 1; guards.READ_STATE.lastIds = ["1:1"];
  const hit = guards.readGuard(code);
  guards.resetReadStreak();
  return !!hit;
}

let ran = 0, seen = 0;
for (const [name, code] of Object.entries(WRITES)) {
  let n = 0, err = "";
  try { n = changes(code); } catch (e) { err = e.message; }
  if (!n) { check("write form changes a node: " + name, false, err || "nothing changed"); continue; }
  const ok = !blocked(code) && classifyScript(code) === "write" && mayWrite(code);
  if (ok) ran++;
  check("runs: " + name, ok, classifyScript(code) + ", mayWrite " + mayWrite(code));
}
for (const [name, code] of Object.entries(READS)) {
  let n = -1, err = "";
  try { n = changes(code); } catch (e) { err = e.message; }
  if (n !== 0) { check("read form changes nothing: " + name, false, err || n + " changes"); continue; }
  const ok = classifyScript(code) !== "write";
  if (ok) seen++;
  check("a read: " + name, ok, classifyScript(code));
}
console.log(`writes that run: ${ran} of ${Object.keys(WRITES).length}; reads seen as reads: ${seen} of ${Object.keys(READS).length}`);

for (const code of ['const setText = bridge.setText; await setText(n, "New")', "let go; go = bridge.shift; await go(n, 1, 2)", "await Promise.all(list.map(bridge.setText))"]) {
  check("a bridge call under another name is run: " + code, classifyScript(N + code) === "write" && mayWrite(N + code));
}
check("...a reading call is not a write", classifyScript(N + "const look = bridge.inspect; return look(n.x)") !== "write");
for (const [code, layers] of [
  ["figma.currentPage.selection = [n]; figma.viewport.scrollAndZoomIntoView([n])", false],
  ["figma.viewport.zoom = 0.5", false],
  ["await figma.setCurrentPageAsync(p)", false],
  ['await bridge.store.set("a", 1)', false],
  ["figma.currentPage.selection = [n]; n.x = 5", true],
  ['figma.viewport.zoom = 1; const k = "x"; n[k] = 5', true],
  ["figma.currentPage.selection[0].remove()", true],
  ["figma.currentPage.selection = [figma.createFrame()]", true]
]) check((layers ? "edits a layer: " : "edits no layer: ") + code, mayWrite(N + code) && mayEditLayers(N + code) === layers);

{ // Doubt means "run it".
  const odd = N + `n.#x = 1`;
  check("a source that cannot be read is run", classifyScript(odd) === "write");
  const t0 = Date.now();
  classifyScript(F + "const out = {};\n" + `for (const c of f.children) { out[c.id] = { a: c.x, b: [c.y, "s"] }; }\n`.repeat(2000) + "return out");
  check("a 150 KB script is read in under 1.5 s", Date.now() - t0 < 1500, Date.now() - t0 + " ms");
}

console.log("\n" + passes + " checks passed, " + failures + " failed");
console.log(failures ? "FAILURES" : "ALL PASS");
process.exit(failures ? 1 : 0);
