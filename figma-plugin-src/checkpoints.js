
// --- Checkpoint Journal state ----------------------------------------------
const CHECKPOINTS = [];   // in-memory only — cleared on plugin reload, see api.info().checkpoints
const CHECKPOINTS_MAX = 50; // bound memory on a long-running session
const SNAPSHOTS_MAX = 5000; // layers remembered over all checkpoints: the oldest checkpoints go first
const EDITS_MAX = 2000;     // layers remembered on their own per checkpoint, see trackEdit()
const EDITS_MAX_MS = 6000;  // and the time that may take: about 3 ms per layer in live Figma
const RESTORED_IDS_MAX = 100;
let activeCheckpoint = null;
let checkpointSeq = 0;
let rollbackSeq = 0;        // how many rollbacks ran
let journalGap = null;      // { seq, label } of the newest write that left nothing in the journal
let failedGap = null;       // the same for a script that failed: it may have changed something, or nothing

function beginCheckpoint(label) {
  checkpointSeq += 1;
  const cp = {
    id: "cp_" + Date.now().toString(36) + "_" + checkpointSeq,
    seq: checkpointSeq,
    rollbacks: rollbackSeq,
    label: label || "Unlabeled action",
    createdAt: Date.now(),
    created: [],     // node ids, in creation order
    modified: [],    // [{ id, ...snapshotted props }]
    blocked: new Set(), // window calls of the script that were ignored, see window-guard.js
    committed: false,
    rolledBack: false
  };
  CHECKPOINTS.push(cp);
  if (CHECKPOINTS.length > CHECKPOINTS_MAX) CHECKPOINTS.shift();
  activeCheckpoint = cp;
  return {
    id: cp.id,
    blocked: cp.blocked,
    // For a write that went through: if neither its checkpoint, nor one it opened itself, nor a
    // rollback tells about it, "last" must not pass over it to an older write.
    noteGap(failed) {
      if (cp.rollbacks !== rollbackSeq || CHECKPOINTS.some(c => c.seq >= cp.seq)) return;
      const gap = { seq: cp.seq, label: cp.label };
      if (failed) failedGap = gap;
      else journalGap = gap;
    },
    commit() {
      cp.committed = true;
      if (activeCheckpoint === cp) activeCheckpoint = null;
      // A read journals nothing: drop it, so reads neither push real write
      // checkpoints out of the 50-slot ring nor become rollback "last".
      if (cp.created.length === 0 && cp.modified.length === 0) {
        const at = CHECKPOINTS.indexOf(cp);
        if (at !== -1) CHECKPOINTS.splice(at, 1);
        return { checkpoint_id: null, created: [], modified: [] };
      }
      let total = CHECKPOINTS.reduce((n, c) => n + c.modified.length, 0);
      while (total > SNAPSHOTS_MAX && CHECKPOINTS.length > 1 && CHECKPOINTS[0] !== cp) total -= CHECKPOINTS.shift().modified.length;
      // `modified` is what the reply lists: layers snapshotted on purpose, not every edited one.
      const modified = cp.modified.filter(m => !m.auto).map(m => m.id);
      return { checkpoint_id: cp.id, created: cp.created.slice(), modified, edited: cp.modified.length, overlays: (cp.overlays || []).slice() };
    }
  };
}

// For a write that never opens a checkpoint.
function noteUnjournaledWrite(label) {
  checkpointSeq += 1;
  journalGap = { seq: checkpointSeq, label };
}

// The checkpoint a rollback means. "last" = the newest one still to be undone.
function findCheckpoint(id) {
  return id === "last" ? CHECKPOINTS.slice().reverse().find(c => c.committed && !c.rolledBack) : CHECKPOINTS.find(c => c.id === id);
}

const SIZING_KEYS = [
  "layoutPositioning", "primaryAxisSizingMode", "counterAxisSizingMode",
  "layoutSizingHorizontal", "layoutSizingVertical", "layoutGrow", "layoutAlign", "textAutoResize"
];
const LOOK_KEYS = [
  "opacity", "visible", "cornerRadius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "reactions",
  "name", "locked", "blendMode", "isMask", "strokes", "strokeStyleId", "strokeWeight",
  "strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight", "strokeAlign", "strokeCap", "strokeJoin",
  "dashPattern", "effects", "effectStyleId", "clipsContent", "constraints", "description"
];
// Before the sizes: they decide what a size means.
const LAYOUT_KEYS = ["layoutMode", "layoutWrap", "minWidth", "maxWidth", "minHeight", "maxHeight"];
const SPACING_KEYS = [
  "itemSpacing", "counterAxisSpacing", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom",
  "primaryAxisAlignItems", "counterAxisAlignItems", "counterAxisAlignContent", "strokesIncludedInLayout", "itemReverseZIndex"
];
const TYPE_KEYS = [
  "fontName", "fontSize", "lineHeight", "letterSpacing", "paragraphSpacing", "paragraphIndent", "textCase", "textDecoration",
  "textAlignHorizontal", "textAlignVertical", "textTruncation", "maxLines", "textStyleId"
];
// Read-only in the Plugin API today: tried one by one, like everything else.
const OVERLAY_KEYS = ["overlayPositionType", "overlayBackground", "overlayBackgroundInteraction"];
const SIBLINGS_MAX = 50;
const ORDER_MAX = 1000;
const SNAPSHOT_KEYS = ["x", "y", "rotation", "fills", "fillStyleId", "characters"]
  .concat(SIZING_KEYS, LOOK_KEYS, LAYOUT_KEYS, SPACING_KEYS, TYPE_KEYS);

const plainCopy = (v) => (v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v);

function sameValue(a, b) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.01;
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

// A property that refuses to read (mixed values, locked nodes) is left out: less gets restored
// for that node, the checkpoint itself never fails.
function snapshotNodeProps(node) {
  const snap = { id: node.id };
  const read = (key, get) => {
    try {
      const v = get ? get() : key in node ? node[key] : undefined;
      if (v !== undefined && v !== figma.mixed) snap[key] = plainCopy(v);
    } catch (e) {}
  };
  SNAPSHOT_KEYS.concat(OVERLAY_KEYS).forEach(k => read(k));
  if (typeof node.resize === "function" || typeof node.resizeWithoutConstraints === "function") { read("width"); read("height"); }
  if (node.type === "TEXT") read("textStyles", () => mixedTextStyles(node));
  if (node.type === "INSTANCE") {
    read("mainComponent", () => (node.mainComponent ? node.mainComponent.id : undefined));
    read("componentProperties", () => instanceValues(node));
  }
  read("boundVariables", () => boundFields(node));
  return snap;
}

// { field: variable id } for the fields with one variable; those of a paint travel with the paint.
// Empty when nothing is bound: a binding that came later has to show as a difference.
function boundFields(node) {
  const bound = node.boundVariables || {};
  const out = {};
  Object.keys(bound).forEach(k => {
    const one = TEXT_BOUND_FIELDS.has(k) && Array.isArray(bound[k]) && new Set(bound[k].map(v => v && v.id)).size === 1 ? bound[k][0] : bound[k];
    if (one && typeof one.id === "string") out[k] = one.id;
  });
  return out;
}
// A text lists the variables of its ranges here; one for all of it is set like any other field.
const TEXT_BOUND_FIELDS = new Set(["fontFamily", "fontSize", "fontStyle", "fontWeight", "letterSpacing", "lineHeight", "paragraphSpacing", "paragraphIndent"]);

function instanceValues(node) {
  const props = node.componentProperties || {};
  const out = {};
  Object.keys(props).forEach(k => {
    if (["VARIANT", "TEXT", "BOOLEAN", "INSTANCE_SWAP"].includes(props[k].type)) out[k] = props[k].value;
  });
  return out;
}

// Styles of the ranges of a text that has more than one: `characters =` gives all of it the first one.
function mixedTextStyles(node) {
  if (typeof node.getStyledTextSegments !== "function") return undefined;
  const fields = TEXT_STYLE_FIELDS.filter(f => node[f[0]] === figma.mixed && typeof node[f[1]] === "function").map(f => f[0]);
  if (!fields.length) return undefined;
  return node.getStyledTextSegments(fields).map(seg => {
    const out = { start: seg.start, end: seg.end };
    fields.forEach(f => { out[f] = seg[f]; });
    return out;
  });
}

// Where a node sits: its parent and the layers after it (so the order survives a move of several).
function snapshotPlace(node) {
  const parent = node.parent;
  if (!parent || !Array.isArray(parent.children)) return null;
  const ids = parent.children.map(c => c.id);
  const at = ids.indexOf(node.id);
  return at === -1 ? null : { parentId: parent.id, after: ids.slice(at + 1, at + 1 + SIBLINGS_MAX) };
}

// Node ids are "<session>:<counter>" and the counter only grows, so a node numbered below the
// first one this checkpoint journaled (or from another session) existed before the checkpoint.
function isForeignNode(cp, node) {
  const parse = (id) => /^(\d+):(\d+)$/.exec(String(id));
  const own = parse(node.id);
  if (!own) return false;
  const first = cp.created.map(parse).filter(m => m && m[1] === own[1]).map(m => Number(m[2]));
  return first.length === 0 || Number(own[2]) < Math.min(...first);
}

// These turn existing nodes into the new one: removing the result would delete the originals.
const CONVERTERS = new Set(["createComponentFromNode", "flatten"]);

// True when removing a created node would take content with it that was there before.
function holdsForeignContent(cp, node) {
  if ((cp.keep || []).includes(node.id)) return true;
  if (node.type === "INSTANCE" || !Array.isArray(node.children)) return false;
  return node.children.some(ch => isForeignNode(cp, ch) || holdsForeignContent(cp, ch));
}

// For the plugin's OWN write handlers (insert_component_instance, insert_svg —
// they build nodes directly rather than through the tracked sandbox Proxy) to
// register what they made with whatever checkpoint the caller opened around them.
function recordCreated(node) {
  if (activeCheckpoint && node && node.id && !activeCheckpoint.created.includes(node.id)) activeCheckpoint.created.push(node.id);
  return node;
}

// opts.place: the caller may move the node to another parent. opts.fit: it resizes the node without
// applying the children's constraints, so the undo must not apply them either.
function trackModification(node, opts) {
  if (!activeCheckpoint || !node || !node.id) return node;
  let snap = activeCheckpoint.modified.find(m => m.id === node.id); // first snapshot wins per checkpoint
  if (!snap) {
    activeCheckpoint.modified.push(snap = snapshotNodeProps(node));
    if (opts && opts.auto) snap.auto = true;
  }
  if (!(opts && opts.auto)) delete snap.auto;
  if (opts && opts.place && !snap.place) {
    try {
      snap.place = snapshotPlace(node);
      const orders = activeCheckpoint.orders || (activeCheckpoint.orders = {});
      if (snap.place && !orders[snap.place.parentId] && node.parent.children.length <= ORDER_MAX) {
        orders[snap.place.parentId] = node.parent.children.map(c => c.id);
      }
    } catch (e) {}
  }
  if (opts && opts.fit) snap.fit = true;
  return node;
}

// True for a layer that was there before this checkpoint. Like isForeignNode(), without walking
// the whole journal for every layer, and for layers inside instances ("I12:3;4:5") too.
function wasThereBefore(cp, node) {
  const own = /^I?(\d+):(\d+)/.exec(node.id);
  if (!own) return true;
  const first = cp.firstIds || (cp.firstIds = { read: 0, bySession: {} });
  for (; first.read < cp.created.length; first.read++) {
    const m = /^(\d+):(\d+)$/.exec(String(cp.created[first.read]));
    if (m) first.bySession[m[1]] = Math.min(Number(m[2]), m[1] in first.bySession ? first.bySession[m[1]] : Infinity);
  }
  return !(own[1] in first.bySession) || Number(own[2]) < first.bySession[own[1]];
}

// Called by the rewritten script right before it changes `node` (see clone-tracking.js). Must
// never throw and never slow a script down for long: past the limits a layer is only counted.
function trackEdit(node, opts) {
  const cp = activeCheckpoint;
  if (!cp || node === null || typeof node !== "object") return;
  try {
    // A report row { id, type, parent, ... } of the script is no layer: it has no methods.
    if (!isNodeLike(node) || !("parent" in node) || node.type === "DOCUMENT" || typeof node.remove !== "function") return;
    const seen = cp.seen || (cp.seen = new Map()); // id -> 1 seen, 2 with its place, 3 with its layers, 4 resized without constraints
    const want = opts.place ? 2 : opts.layers ? 3 : opts.fit ? 4 : 1;
    const had = seen.get(node.id) || 0;
    if (had === want || (had && want === 1)) return;
    seen.set(node.id, want);
    if (!wasThereBefore(cp, node)) return;
    const known = cp.modified.length > 0 && had ? cp.modified.find(m => m.id === node.id) : null;
    if (!known && ((cp.edits || 0) >= EDITS_MAX || (cp.editMs || 0) >= EDITS_MAX_MS)) {
      if (!had) cp.notTracked = (cp.notTracked || 0) + 1;
      return;
    }
    const t0 = Date.now();
    const count = cp.modified.length;
    trackModification(node, { place: opts.place, fit: opts.fit, auto: true });
    if (cp.modified.length > count) cp.edits = (cp.edits || 0) + 1;
    cp.editMs = (cp.editMs || 0) + Date.now() - t0;
    if (opts.layers && node.type !== "INSTANCE" && Array.isArray(node.children)) node.children.forEach(ch => trackEdit(ch, {}));
  } catch (e) {}
}

function restorePlace(node, place) {
  const parent = figma.getNodeById(place.parentId);
  if (!parent || parent.removed || typeof parent.insertChild !== "function") return;
  const ids = parent.children.map(c => c.id);
  const next = place.after.find(id => ids.includes(id));
  const at = ids.indexOf(node.id);
  if (at !== -1 && (next === undefined || at < ids.indexOf(next))) return; // still there, in order
  // Last first: insertChild() of a node that already is in this parent counts indexes differently.
  parent.appendChild(node);
  if (next !== undefined) parent.insertChild(ids.filter(id => id !== node.id).indexOf(next), node);
}

// Puts the layers of a parent back in the order they had; layers it did not have then keep their slots.
function restoreOrder(parentId, order) {
  const parent = figma.getNodeById(parentId);
  if (!parent || parent.removed || typeof parent.insertChild !== "function") return;
  const now = parent.children.map(c => c.id);
  const known = order.filter(id => now.includes(id));
  let k = 0;
  const target = now.map(id => (known.includes(id) ? known[k++] : id));
  target.forEach((id, i) => {
    if (parent.children[i].id !== id) parent.insertChild(i, figma.getNodeById(id)); // it comes from further down: i stays right
  });
}

function restoreInstanceValues(node, saved) {
  const apply = (variants) => {
    const now = node.componentProperties || {};
    const patch = {};
    Object.keys(saved).forEach(k => {
      if (now[k] && (now[k].type === "VARIANT") === variants && now[k].value !== saved[k]) patch[k] = saved[k];
    });
    if (Object.keys(patch).length) node.setProperties(patch);
  };
  apply(true); // the variant first: it decides which of the other properties exist
  apply(false);
}

function restoreText(node, snap) {
  if (node.characters !== snap.characters) node.characters = snap.characters; // best-effort: font may need reloading
  if (!snap.textStyles || sameValue(mixedTextStyles(node), snap.textStyles)) return;
  TEXT_STYLE_FIELDS.forEach(([field, setter]) => {
    snap.textStyles.forEach(seg => { if (seg[field] !== undefined) node[setter](seg.start, seg.end, seg[field]); });
  });
}

// Axes whose size comes from the content or from the parent: nothing to set there.
function autoAxes(snap) {
  const auto = (v) => v === "HUG" || v === "FILL";
  return {
    w: auto(snap.layoutSizingHorizontal) || snap.textAutoResize === "WIDTH_AND_HEIGHT",
    h: auto(snap.layoutSizingVertical) || snap.textAutoResize === "WIDTH_AND_HEIGHT" || snap.textAutoResize === "HEIGHT"
  };
}

// Only what differs is written: resize() turns HUG into FIXED, x / y throw inside an instance, and
// a write that changes nothing can still detach a style. One refused property never stops the rest.
function restoreNodeProps(node, snap) {
  const attempt = (fn) => { try { fn(); } catch (e) {} };
  const put = (key) => attempt(() => { if (key in snap && !sameValue(node[key], snap[key])) node[key] = snap[key]; });
  // Before the values: a field with a variable shows the variable's value.
  if (snap.boundVariables) Object.keys(boundFields(node)).forEach(k => {
    if (!(k in snap.boundVariables)) attempt(() => node.setBoundVariable(k, null));
  });
  TYPE_KEYS.forEach(put);
  if (snap.characters !== undefined) attempt(() => restoreText(node, snap));
  LAYOUT_KEYS.concat(SIZING_KEYS).forEach(put);
  if ("width" in snap && "height" in snap) attempt(() => {
    const auto = autoAxes(snap);
    const w = auto.w ? node.width : snap.width;
    const h = auto.h ? node.height : snap.height;
    if (sameValue(node.width, w) && sameValue(node.height, h)) return;
    if (typeof node.resizeWithoutConstraints === "function" && (snap.fit || typeof node.resize !== "function")) node.resizeWithoutConstraints(w, h);
    else node.resize(w, h);
    SIZING_KEYS.forEach(put);
  });
  SPACING_KEYS.concat(["rotation", "x", "y", "fills", "fillStyleId"], LOOK_KEYS, OVERLAY_KEYS).forEach(put);
  Object.keys(snap.boundVariables || {}).forEach(k => attempt(() => { // a plain value unbinds its variable
    if ((boundFields(node) || {})[k] === snap.boundVariables[k]) return;
    const variable = figma.variables.getVariableById(snap.boundVariables[k]);
    if (variable) node.setBoundVariable(k, variable);
  }));
}

// Writing to a text needs the font it has now, and going back needs the old one: neither may have
// been loaded in this session (a text style brings its font along unloaded).
async function loadCheckpointFonts(id) {
  const cp = findCheckpoint(id);
  if (!cp) return;
  const fonts = new Map();
  const add = (f) => { if (f && f.family && f.style) fonts.set(f.family + "|" + f.style, f); };
  cp.modified.forEach(snap => {
    if (!snap.fontName && !snap.textStyles) return;
    add(snap.fontName);
    (snap.textStyles || []).forEach(seg => add(seg.fontName));
    try {
      const node = figma.getNodeById(snap.id);
      if (!node || node.type !== "TEXT") return;
      if (node.fontName !== figma.mixed) add(node.fontName);
      else node.getRangeAllFontNames(0, node.characters.length).forEach(add);
    } catch (e) {}
  });
  await Promise.all([...fonts.values()].slice(0, 20).map(f => loadFontOnce(f).catch(() => {})));
}

// Names of the properties that are not back to what the snapshot says.
function unrestoredProps(node, snap) {
  const now = snapshotNodeProps(node);
  const auto = autoAxes(snap);
  const placed = hasAutoLayout(node.parent) && node.layoutPositioning !== "ABSOLUTE"; // x / y are the parent's business
  const lost = Object.keys(snap).filter(k => {
    if (k === "id" || k === "fit" || k === "place" || k === "auto") return false;
    if ((k === "width" && auto.w) || (k === "height" && auto.h) || ((k === "x" || k === "y") && placed)) return false;
    return !sameValue(now[k], snap[k]);
  });
  if (snap.place && (!node.parent || node.parent.id !== snap.place.parentId)) lost.unshift("parent");
  return lost;
}

function rollbackCheckpoint(id) {
  const cp = findCheckpoint(id);

  if (!cp) {
    throw new Error(
      `No rollback-eligible checkpoint found for "${id}". Use bridge.checkpoints() to list committed checkpoints.`
    );
  }
  if (cp.rolledBack) {
    throw new Error(`Checkpoint "${cp.id}" ("${cp.label}") was already rolled back.`);
  }
  if (id === "last" && journalGap && cp.seq < journalGap.seq) {
    throw new Error(
      `Nothing was rolled back: a later write, "${journalGap.label}", left nothing to undo in the journal (a deletion, node[key] = value, ` +
      `a variable mode...). Undo that one in Figma with Ctrl+Z / Cmd+Z. To undo the write before it, "${cp.label}", pass its checkpoint_id: "${cp.id}".`
    );
  }

  const removed = [];
  const restored = [];
  const missing = [];
  const kept = [];
  const incomplete = [];

  // Moved layers go home first, last one first: then a container this checkpoint created is empty
  // and can be removed, and each layer finds the sibling it stood before.
  for (const snap of cp.modified.slice().reverse()) {
    const node = snap.place && figma.getNodeById(snap.id);
    if (node) { try { restorePlace(node, snap.place); } catch (e) {} }
  }

  for (const parentId of Object.keys(cp.orders || {})) {
    try { restoreOrder(parentId, cp.orders[parentId]); } catch (e) {}
  }

  // Undo creations. Order doesn't matter for correctness — node.remove() takes
  // its whole subtree with it, so removing a still-present descendant after its
  // ancestor was already removed is simply a no-op via the getNodeById miss.
  for (let i = cp.created.length - 1; i >= 0; i--) {
    const node = figma.getNodeById(cp.created[i]);
    if (node && typeof node.remove === "function") {
      if (holdsForeignContent(cp, node)) { kept.push(cp.created[i]); continue; }
      try { node.remove(); removed.push(cp.created[i]); } catch (e) { missing.push(cp.created[i]); }
    }
  }

  // Component properties before the rest: they can replace the layers and the size of an instance.
  for (const snap of cp.modified) {
    const node = (snap.componentProperties || snap.mainComponent) && figma.getNodeById(snap.id);
    if (!node) continue;
    try {
      const main = snap.mainComponent && (!node.mainComponent || node.mainComponent.id !== snap.mainComponent) && figma.getNodeById(snap.mainComponent);
      if (main) node.swapComponent(main);
    } catch (e) {}
    try { if (snap.componentProperties) restoreInstanceValues(node, snap.componentProperties); } catch (e) {}
  }
  // Parents first: while a frame still has the Auto Layout it got, x / y of its layers are ignored,
  // and giving a frame its size back can move the layers inside.
  const depth = (node) => { let d = 0; for (let p = node.parent; p; p = p.parent) d++; return d; };
  const gone = new Set(removed);
  const order = [];
  for (const snap of cp.modified) {
    const node = figma.getNodeById(snap.id);
    if (node) { order.push({ snap, depth: depth(node) }); restored.push(snap.id); }
    else if (!gone.has(snap.id)) missing.push(snap.id);
  }
  order.sort((a, b) => a.depth - b.depth);
  for (const { snap } of order) {
    const node = figma.getNodeById(snap.id);
    if (node) restoreNodeProps(node, snap);
  }
  // Checked after everything is back: restoring one node can move or resize another.
  for (const snap of cp.modified) {
    const node = figma.getNodeById(snap.id);
    if (!node) continue;
    try {
      const properties = unrestoredProps(node, snap);
      if (properties.length > 0) incomplete.push({ id: snap.id, properties });
    } catch (e) {}
  }

  if (kept.length > 0 && removed.length === 0 && restored.length === 0) {
    throw new Error(
      `"${cp.label}" was not rolled back: it grouped or converted layers that existed before, and removing the result ` +
      "would delete them too. Undo it in Figma with Ctrl+Z / Cmd+Z."
    );
  }
  cp.rolledBack = true;
  rollbackSeq += 1;
  const report = { checkpoint_id: cp.id, label: cp.label, removed, restored, missing };
  if (restored.length > RESTORED_IDS_MAX) { report.restored = restored.slice(0, RESTORED_IDS_MAX); report.restored_total = restored.length; }
  if (incomplete.length > 0) report.incomplete = incomplete.slice(0, RESTORED_IDS_MAX); // still on the canvas, but not as it was
  if (cp.notTracked) report.not_tracked = cp.notTracked; // edited layers past the limit: they stay as edited
  if (id === "last" && failedGap && cp.seq < failedGap.seq) {
    report.note = `This undid "${cp.label}", not the script "${failedGap.label}" that failed after it. If that one had changed layers in a way ` +
      "the journal cannot see (a deletion, node[key] = value) before it failed, those changes are still there: check them.";
    failedGap = null;
  }
  if (kept.length > 0) report.kept = kept; // new containers that hold older layers stay on the canvas
  return report;
}

// Node-creating methods worth auto-tracking. Kept to an explicit allowlist
// rather than "every function on figma" so this Proxy changes behaviour for
// nothing except "a checkpoint is open and you made a new node."
const TRACKED_CREATORS = new Set([
  "createFrame", "createRectangle", "createEllipse", "createPolygon", "createStar",
  "createVector", "createText", "createLine", "createComponent", "createComponentFromNode",
  "createNodeFromSvg", "createBooleanOperation", "createSlice", "createConnector",
  "createSticky", "createShapeWithText", "createPage", "createSection", "createTable",
  // Combinators — each takes existing nodes and returns ONE new node (GROUP,
  // BOOLEAN_OPERATION, or COMPONENT_SET) that owns them from then on. Missing
  // these meant grouping/flattening/boolean-op'ing during a checkpoint looked
  // like it created nothing, so rollback had nothing to remove.
  "group", "flatten", "union", "subtract", "intersect", "exclude", "combineAsVariants"
]);

// clone() and createInstance() are methods of a node, not of `figma`: see clone-tracking.js.

// Wraps creator functions during an open checkpoint so creations are journaled,
// while all property lookups (currentPage, viewport, root, etc.) delegate
// cleanly through the prototype chain to `figma` without triggering ES6 Proxy
// get-trap invariant violations on native host objects.
function createTrackingFigma() {
  try {
    const tracking = Object.create(figma);
    // The real figma object is read-only: assigning over an inherited read-only method is
    // silently ignored, so the wrappers have to be defined as own properties.
    const override = (name, value) => Object.defineProperty(tracking, name, { value, writable: true, enumerable: true, configurable: true });
    for (const name of TRACKED_CREATORS) {
      if (typeof figma[name] === "function") {
        override(name, function (...args) {
          const converts = activeCheckpoint && CONVERTERS.has(name) &&
            [].concat(args[0]).some(n => n && n.id && (isForeignNode(activeCheckpoint, n) || holdsForeignContent(activeCheckpoint, n)));
          const result = figma[name].apply(figma, args);
          if (activeCheckpoint && result && typeof result === "object" && typeof result.id === "string") {
            if (converts) (activeCheckpoint.keep = activeCheckpoint.keep || []).push(result.id);
            activeCheckpoint.created.push(result.id);
          }
          return result;
        });
      }
    }
    // Direct loadFontAsync calls from the script share loadFontOnce: same
    // timeout, same bookkeeping. A wrong argument fails at once.
    if (typeof loadFontOnce === "function") override("loadFontAsync", async function (font) {
      if (!font || typeof font.family !== "string" || typeof font.style !== "string") {
        throw new Error("FONT_BAD_ARGS: loadFontAsync expects { family: string, style: string }");
      }
      await loadFontOnce(font);
    });
    try { guardWindow(override); } catch (e) {} // never at the price of the journal above
    return tracking;
  } catch (e) {
    return figma;
  }
}
