// The Figma stub, made stricter after the Plugin API, and a session that runs scripts through the
// unmodified plugin (EXECUTE, ROLLBACK). For the tests that compare the layer tree before and after.
//   - resize() turns a hugging axis into FIXED, and an auto-resizing text into a fixed-width one;
//   - x / y of a layer inside an INSTANCE cannot be set, not even to the same value;
//   - x / y of an Auto Layout child: the assignment is ignored, the parent places the child;
//   - resize() of a frame without Auto Layout moves children with a MAX constraint;
//   - a layer that leaves an Auto Layout parent loses FILL;
//   - characters = drops the styles of the ranges.
const { createFigmaStub, loadPlugin } = require("./figma-stub.js");

const isAL = (n) => !!n && !!n.layoutMode && n.layoutMode !== "NONE";
const inFlow = (n) => isAL(n.parent) && n.layoutPositioning !== "ABSOLUTE";
const inInstance = (n) => { for (let p = n.parent; p; p = p.parent) if (p.type === "INSTANCE") return true; return false; };

const layOut = Symbol("place an Auto Layout child");

function strict(stub, node) {
  node[layOut] = {};
  for (const k of ["x", "y"]) {
    let v = node[k];
    node[layOut][k] = (next) => { v = next; };
    Object.defineProperty(node, k, {
      enumerable: true, configurable: true, get: () => v,
      set(next) {
        if (inInstance(node)) throw new Error("in set_" + k + ": This property cannot be overridden in an instance");
        if (!inFlow(node)) v = next;
      }
    });
  }
  Object.defineProperty(node, "absoluteTransform", {
    configurable: true,
    get() { let x = 0, y = 0; for (let p = node; p && p.type !== "PAGE"; p = p.parent) { x += p.x; y += p.y; } return [[1, 0, x], [0, 1, y]]; }
  });
  const size = (w, h, constraints) => {
    const dw = w - node.width, dh = h - node.height;
    node.width = w; node.height = h;
    for (const k of ["layoutSizingHorizontal", "layoutSizingVertical"]) if (node[k] === "HUG" || node[k] === "FILL") node[k] = "FIXED";
    if (isAL(node)) { node.primaryAxisSizingMode = "FIXED"; node.counterAxisSizingMode = "FIXED"; }
    if (node.type === "TEXT" && node.textAutoResize === "WIDTH_AND_HEIGHT") node.textAutoResize = "HEIGHT";
    if (constraints && !isAL(node) && node.type !== "SECTION") {
      for (const c of node.children || []) {
        if (c.constraints.horizontal === "MAX") c.x += dw;
        if (c.constraints.vertical === "MAX") c.y += dh;
      }
    }
  };
  stub.setMethod(node, "resize", (w, h) => size(w, h, true));
  stub.setMethod(node, "resizeWithoutConstraints", (w, h) => size(w, h, false));
  if (node.children) {
    const put = (c, at) => {
      if (at > node.children.length) throw new Error("in insertChild: index out of range");
      const from = c.parent;
      if (from) from.children = from.children.filter((x) => x !== c);
      c.parent = node;
      node.children.splice(at, 0, c);
      if (from !== node && !isAL(node)) for (const k of ["layoutSizingHorizontal", "layoutSizingVertical"]) if (c[k] === "FILL") c[k] = "FIXED";
      if (node.layoutMode === "HORIZONTAL") {
        let x = 0;
        for (const kid of node.children.filter((k) => k[layOut] && inFlow(k))) { kid[layOut].x(x); kid[layOut].y(0); x += kid.width; }
      }
    };
    stub.setMethod(node, "appendChild", (c) => put(c, node.children.length - (c.parent === node ? 1 : 0)));
    stub.setMethod(node, "insertChild", (i, c) => put(c, i));
  }
  if ("layoutMode" in node && node.children) {
    let mode = node.layoutMode;
    Object.defineProperty(node, "layoutMode", {
      enumerable: true, configurable: true, get: () => mode,
      set(v) {
        mode = v;
        if (v !== "HORIZONTAL") return; // switched off: the children stay where Auto Layout put them
        let x = 0;
        for (const kid of node.children.filter((k) => k[layOut] && inFlow(k))) { kid[layOut].x(x); kid[layOut].y(0); x += kid.width; }
      }
    });
  }
  if (node.type === "TEXT") {
    let chars = node.characters;
    Object.defineProperty(node, "characters", {
      enumerable: true, configurable: true, get: () => chars,
      set(v) {
        chars = v;
        if (node.ranges) node.ranges = v.length ? [{ start: 0, end: v.length, fontSize: node.ranges[0].fontSize }] : [];
        if (node.textAutoResize === "WIDTH_AND_HEIGHT") node.width = v.length * 8;
      }
    });
  }
  return node;
}

// A text whose ranges differ in fontSize.
function mixedText(stub, node, ranges) {
  node.ranges = ranges;
  Object.defineProperty(node, "fontSize", {
    enumerable: false, configurable: true,
    get: () => new Set(node.ranges.map((r) => r.fontSize)).size > 1 ? stub.mixed : node.ranges[0].fontSize
  });
  stub.setMethod(node, "getStyledTextSegments", () => node.ranges.map((r) => Object.assign({ characters: node.characters.slice(r.start, r.end) }, r)));
  stub.setMethod(node, "getRangeFontName", () => node.fontName);
  stub.setMethod(node, "setRangeFontSize", (start, end, v) => {
    const at = Array.from({ length: node.characters.length }, (_, i) => i >= start && i < end ? v : node.ranges.find((r) => i >= r.start && i < r.end).fontSize);
    node.ranges = [];
    at.forEach((s, i) => { const last = node.ranges[node.ranges.length - 1]; if (last && last.fontSize === s) last.end = i + 1; else node.ranges.push({ start: i, end: i + 1, fontSize: s }); });
  });
}

const HIDDEN = new Set(["parent", "children", "mainComponent", "removed", "selection"]);
function tree(n) {
  const out = {};
  for (const k of Object.keys(n)) {
    if (HIDDEN.has(k) || typeof n[k] === "function") continue;
    out[k] = typeof n[k] === "symbol" ? "[mixed]" : n[k];
  }
  if (n.children) out.children = n.children.map(tree);
  return JSON.parse(JSON.stringify(out));
}
function diff(a, b, at) {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return [at + ": " + JSON.stringify(a) + " became " + JSON.stringify(b)];
  if (Array.isArray(a) && at.endsWith("children") && a.map((x) => x.id).join() !== b.map((x) => x.id).join()) {
    return [at + ": [" + a.map((x) => x.name) + "] became [" + b.map((x) => x.name) + "]"];
  }
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], (a.name || at) + "." + k));
}

async function session() {
  const stub = createFigmaStub();
  const onmessage = loadPlugin(stub, { timerScale: 0.001 });
  const page = strict(stub, stub.figma.currentPage);
  let seq = 0;
  const call = async (msg) => {
    const id = "t" + (++seq);
    await onmessage(Object.assign({ id, startTime: 0 }, msg));
    return stub.state.posted.find((m) => m.type === "RESULT" && m.id === id);
  };
  return {
    stub, page,
    add: (type, props, parent) => strict(stub, stub.add(type, props, parent || page)),
    run: (code, opts) => call(Object.assign({ type: "EXECUTE", code, description: "case" }, opts)),
    undo: (id) => call({ type: "ROLLBACK", checkpoint_id: id || "last" })
  };
}

module.exports = { session, tree, diff, mixedText };
