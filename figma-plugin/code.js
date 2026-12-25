figma.showUI(__html__, { width: 360, height: 240, themeColors: true });

let autoZoomEnabled = true;
let smartPlacementEnabled = true;

// Toast batching: a burst of calls (bulk generation, a multi-step flow) used to
// fire one figma.notify() per call — at 20+ calls that buries the canvas in
// toasts. The first few in any 4s window still get their own toast (so a
// single action still feels immediate); anything after that relies on the
// HUD log stream instead, which already receives every RESULT regardless.
const recentActionTimestamps = [];
function allowCanvasToast() {
  const now = Date.now();
  while (recentActionTimestamps.length && now - recentActionTimestamps[0] > 4000) recentActionTimestamps.shift();
  recentActionTimestamps.push(now);
  return recentActionTimestamps.length <= 3;
}

// Pure JS Base64 encoder for Figma sandbox (QuickJS / V8 safe without btoa)
function bytesToBase64(bytes) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  let i = 0;
  const l = bytes.length;
  while (i < l) {
    const a = bytes[i++];
    const b = i < l ? bytes[i++] : NaN;
    const c = i < l ? bytes[i++] : NaN;
    result += chars[a >> 2];
    result += chars[((a & 3) << 4) | (isNaN(b) ? 0 : (b >> 4))];
    result += isNaN(b) ? '=' : chars[((b & 15) << 2) | (isNaN(c) ? 0 : (c >> 6))];
    result += isNaN(c) ? '=' : chars[c & 63];
  }
  return result;
}

// A loaded font stays loaded for the plugin's life: load each family|style once.
// A repeated load of a loaded font can wait 20-270 s for a canvas frame while
// Figma is in the background (bench H5, T12), so a load still pending after
// FONT_LOAD_TIMEOUT_MS is taken as done; a font that really is missing fails
// at the write with the unloaded-font hint.
// The loads that did not finish in time are remembered in FONT_TIMEOUTS
// (key -> font) so a later "unloaded font" write error can name them
// (enrichBridgeError). Slightly under the server prelude's own 5 s, so this
// timer fires first and the record exists before the prelude lets the script go on.
const LOADED_FONTS = new Set();
const FONT_TIMEOUTS = new Map();
const FONT_LOAD_TIMEOUT_MS = 4900;
async function loadFontOnce(font) {
  const key = font.family + "|" + font.style;
  if (LOADED_FONTS.has(key)) return;
  let timer;
  let timedOut = false;
  const late = new Promise(resolve => { timer = setTimeout(() => { timedOut = true; resolve(); }, FONT_LOAD_TIMEOUT_MS); });
  const load = Promise.resolve(figma.loadFontAsync(font));
  try { await Promise.race([load, late]); } finally { clearTimeout(timer); }
  if (timedOut) {
    FONT_TIMEOUTS.set(key, font);
    load.then(() => { FONT_TIMEOUTS.delete(key); }, () => {});
  }
  LOADED_FONTS.add(key);
}

// Auto-load fonts safely with fallback chain
async function ensureFont(family = "Inter", style = "Regular") {
  try {
    await loadFontOnce({ family, style });
  } catch (e) {
    try {
      await loadFontOnce({ family: "Inter", style: "Regular" });
    } catch (e2) {
      try {
        await loadFontOnce({ family: "Roboto", style: "Regular" });
      } catch (e3) {}
    }
  }
}

// ==========================================================================
// Bridge Runtime — persistent state, code modules, actionable error hints
// --------------------------------------------------------------------------
// WHY THIS EXISTS
// Every figma_execute_code call is compiled into a FRESH AsyncFunction, so
// top-level const/let/var/function declarations die with the call. And `eval`
// inside the Figma plugin sandbox is a BOUND function, which by spec makes
// every eval() an INDIRECT eval: it cannot see the caller's locals and its
// declarations never reach the caller or globalThis. So the classic "stash
// source in pluginData, eval it next call" trick silently produces nothing.
// `new Function(...)` bodies, in contrast, are ordinary function scopes where
// declarations behave normally, and they share the same globalThis. The module
// loader below is built on that.
// ==========================================================================

const BRIDGE_STATE = {};          // survives calls, cleared on plugin reload
const BRIDGE_MODULES = {};        // name -> compiled exports (in-memory cache)
const BRIDGE_KEY = "abridge:";    // pluginData namespace on figma.root
const BRIDGE_CHUNK = 60000;       // BYTES per entry; pluginData caps around 100KB

// Figma measures the pluginData limit in BYTES, but chunking used to slice by
// JS string length. A module or store value written in Cyrillic is ~2 bytes per
// character, so a "60000-char" chunk was really 120KB and setPluginData threw.
// These helpers split on the real UTF-8 budget, never inside a surrogate pair.
function utf8CharBytes(code) {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3;
}

function chunkByUtf8Bytes(str, maxBytes) {
  const parts = [];
  let start = 0;
  let bytes = 0;

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    let size = utf8CharBytes(code);
    let isPair = false;

    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size = 4;      // one astral code point encoded from two JS chars
        isPair = true;
      }
    }

    // Cut BEFORE the current character so a pair is never torn apart.
    if (bytes + size > maxBytes && i > start) {
      parts.push(str.slice(start, i));
      start = i;
      bytes = 0;
    }

    bytes += size;
    if (isPair) i++;
  }

  parts.push(str.slice(start));
  return parts;
}

function bridgeWrite(key, value) {
  const str = untrackCreationCalls(String(value == null ? "" : value));
  const full = BRIDGE_KEY + key;
  // wipe any previous chunk tail before rewriting
  const prev = parseInt(figma.root.getPluginData(full + ":n") || "0", 10);
  for (let i = 0; i < prev; i++) figma.root.setPluginData(full + ":" + i, "");

  const parts = chunkByUtf8Bytes(str, BRIDGE_CHUNK);

  if (parts.length <= 1) {
    figma.root.setPluginData(full, str);
    figma.root.setPluginData(full + ":n", "");
    return str.length;
  }

  parts.forEach((p, i) => figma.root.setPluginData(full + ":" + i, p));
  figma.root.setPluginData(full, "");
  figma.root.setPluginData(full + ":n", String(parts.length));
  return str.length;
}

function bridgeRead(key) {
  const full = BRIDGE_KEY + key;
  const n = parseInt(figma.root.getPluginData(full + ":n") || "0", 10);
  if (!n) return figma.root.getPluginData(full);
  let out = "";
  for (let i = 0; i < n; i++) out += figma.root.getPluginData(full + ":" + i);
  return out;
}

function bridgeIndex(kind) {
  try {
    const raw = bridgeRead("index:" + kind);
    return raw ? JSON.parse(raw) : [];
  } catch (e) { return []; }
}

function bridgeIndexAdd(kind, name) {
  const list = bridgeIndex(kind);
  if (list.indexOf(name) === -1) {
    list.push(name);
    bridgeWrite("index:" + kind, JSON.stringify(list));
  }
}

function bridgeIndexRemove(kind, name) {
  bridgeWrite("index:" + kind, JSON.stringify(bridgeIndex(kind).filter(n => n !== name)));
}

function bridgeCompile(name, source, bridgeApi) {
  // Ordinary function scope: `function foo(){}` and `const x = 1` inside
  // `source` are real declarations here, unlike anything declared via eval().
  let factory;
  try {
    factory = compileTracked(
      Function, ["exports", "module", "figma", "ensureFont", "bridge"],
      untrackCreationCalls(source) + "\n;return module.exports;"
    );
  } catch (err) {
    throw new Error(
      "Module \"" + name + "\" failed to compile: " + err.message +
      ". The module body is a SYNCHRONOUS function body — top-level await is not allowed; " +
      "export an async function instead."
    );
  }
  const mod = { exports: {} };
  const exported = factory(mod.exports, mod, createTrackingFigma(), ensureFont, bridgeApi);
  const empty = !exported ||
    (typeof exported !== "function" &&
     (typeof exported !== "object" || Object.keys(exported).length === 0));
  if (empty) {
    throw new Error(
      "Module \"" + name + "\" exported nothing. End the module source with " +
      "module.exports = { ... } listing the helpers you want back."
    );
  }
  BRIDGE_MODULES[name] = exported;
  return exported;
}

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

// ==========================================================================
// clone() / createInstance() tracking
// --------------------------------------------------------------------------
// createTrackingFigma() sees figma.create*() calls only. clone() and createInstance() are
// methods of a NODE, and in Figma node methods are read-only, node objects are not extensible:
// nothing can be patched in place. What does work is a method on Object.prototype (nodes
// inherit from it) under a Symbol key, invisible to for-in, Object.keys and JSON. So before
// a script or a bridge.define module is compiled, its calls
//     node.clone(              ->  node[$_c ](
//     node?.clone(             ->  node?.[$_c](
//     comp.createInstance(     ->  comp[$_i          ](
// are rewritten to go through that method: it calls the real one and journals the new node.
// The replacement has the length of the original, so line numbers in errors stay right and
// columns point into the same call.
// Only code is touched, never strings, comments, template text or regular expressions; when
// the scanner is not sure about anything, the whole source runs untouched (and untracked).
// Known gaps: node["clone"](), node.clone?.(), const { clone } = node.
//
// Edits of a layer that is already there leave no trace either, so the same pass covers them:
//     node.x = 5               ->  node[$_p].x = 5             (also +=, ++, node.resize(, node.setProperties( ...)
//     frame.layoutMode = ...   ->  frame[$_l].layoutMode = ... (its layers are remembered too)
//     frame.resizeWithoutConstraints(...)  ->  frame[$_w].resizeWithoutConstraints(...)  (undone the same way)
//     box.appendChild(node)    ->  box[$_a       ](node)       (insertChild: $_b)
// [$_p] is a getter on Object.prototype: it snapshots the node, once per checkpoint, and returns the
// same object. It adds characters, so compileTracked remembers where, for the columns in errors.
// Known gaps: Object.assign(node, ...), node[key] = ..., [a.x, b.x] = ..., ++node.x.
// ==========================================================================
const CREATION_PARAMS = ["$_c", "$_i", "$_a", "$_b", "$_p", "$_l", "$_w"];
const CREATION_KEYS = {
  clone: Symbol("clone"), createInstance: Symbol("createInstance"),
  appendChild: Symbol("appendChild"), insertChild: Symbol("insertChild")
};
const EDIT_KEYS = { one: Symbol("edit"), layout: Symbol("edit"), fit: Symbol("edit") };
const EDIT_MARK = { one: "[$_p]", layout: "[$_l]", fit: "[$_w]" };
const CALLED = /(?:\s|\/\*[^]*?\*\/|\/\/[^\n]*\n)*(?:\?\.\s*)?\(/y; // `typeof node.resize` is a read
const CREATION_CALL = {
  clone: { plain: "$_c ]", optional: "[$_c]" },
  createInstance: { plain: "$_i          ]", optional: "[$_i         ]" },
  appendChild: { plain: "$_a       ]", optional: "[$_a      ]" },
  insertChild: { plain: "$_b       ]", optional: "[$_b      ]" }
};
const EDITED_PROPS = new Set(SNAPSHOT_KEYS.concat("relativeTransform")); // that one comes back as x, y and rotation
const EDITING_CALL = /^(?:resize|resizeWithoutConstraints|rescale|setProperties|swapComponent|setBoundVariable|insertCharacters|deleteCharacters|setReactionsAsync|set\w*StyleIdAsync|setRange\w+)$/;
// What follows the property of an assignment; a false match only costs a snapshot.
const ASSIGNS = /(?:\s|\/\*[^]*?\*\/|\/\/[^\n]*\n)*(?:=(?![=>])|(?:\+|-|\*\*?|\/|%|&&?|\|\|?|\?\?|\^|<<|>>>?)=(?!=)|\+\+|--)/y;
const TRACKED_WORD = /\b(?:clone|createInstance|appendChild|insertChild)\b|\.\s*(?:\w+\s*(?:[-+*/%&|^?<>]*=|\+\+|--|\/)|resize|rescale|swapComponent|insertCharacters|deleteCharacters|set[A-Z])/;

function isNodeLike(v) {
  return !!v && typeof v === "object" && typeof v.id === "string" && typeof v.type === "string";
}

let creationKeysReady = null;
function installCreationKeys() {
  if (creationKeysReady !== null) return creationKeysReady;
  try {
    for (const name of Object.keys(CREATION_KEYS)) {
      Object.defineProperty(Object.prototype, CREATION_KEYS[name], {
        enumerable: false, configurable: true, writable: true,
        value: function (...args) {
          const method = this[name];
          if (typeof method !== "function") {
            const what = isNodeLike(this) ? " (" + this.type + " \"" + this.name + "\")" : "";
            throw new TypeError("node." + name + " is not a function" + what);
          }
          if (name === "appendChild" || name === "insertChild") {
            trackEdit(name === "appendChild" ? args[0] : args[1], { place: true });
            return method.apply(this, args);
          }
          const made = method.apply(this, args);
          // Any object may have a clone() of its own: only a node that came out of a node counts.
          if (isNodeLike(this) && isNodeLike(made) && made.id !== this.id) recordCreated(made);
          return made;
        }
      });
    }
    for (const kind of Object.keys(EDIT_KEYS)) {
      Object.defineProperty(Object.prototype, EDIT_KEYS[kind], {
        enumerable: false, configurable: true,
        get() {
          "use strict";
          trackEdit(this, { layers: kind === "layout", fit: kind === "fit" });
          return this;
        }
      });
    }
    creationKeysReady = true;
  } catch (e) {
    creationKeysReady = false; // a frozen Object.prototype: scripts run as they are, untracked
  }
  return creationKeysReady;
}

const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "in", "delete", "void", "throw", "new", "else", "do", "instanceof", "await"]);
const REGEX_AFTER_PAREN = new Set(["if", "while", "for", "with"]);
const CREATION_WS = /\s/;
const CREATION_WORD_START = /[A-Za-z_$\u0080-\uffff]/;
const CREATION_WORD = /[\w$\u0080-\uffff]*/y;
const CREATION_NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;

// Finds the calls in `code`. Returns [{ at, name, optional, dot }] (at = the method name, dot = the
// "." before it), or null when the source cannot be read with certainty. `edits`, when given, gets
// the places to put the getter: [{ at, kind, optional }].
function findCreationCalls(code, edits) {
  const hits = [];
  const open = [];          // brackets: "{", "[", "${", "(" or "(re" (a "/" after its ")" starts a regex)
  const len = code.length;
  let p1 = null, p2 = null, p3 = null; // last three tokens: { t: word|num|str|re|punct, v, at }
  let i = 0;
  let inNew = false;        // inside the "a.b.c" of "new a.b.c("
  const isDot = (tok) => !!tok && tok.t === "punct" && (tok.v === "." || tok.v === "?.");
  const push = (t, v, at) => {
    if (t === "word" && !isDot(p1)) inNew = v === "new" || (inNew && p1.v === "new");
    else if (t !== "word" && v !== ".") inNew = false;
    p3 = p2; p2 = p1; p1 = { t, v, at };
  };

  // From just after "`" or the "}" that closes "${": to after the closing "`" (true), or
  // into the next "${" (false); null = unterminated.
  const template = () => {
    while (i < len) {
      const c = code[i];
      if (c === "\\") i += 2;
      else if (c === "`") { i++; return true; }
      else if (c === "$" && code[i + 1] === "{") { i += 2; open.push("${"); return false; }
      else i++;
    }
    return null;
  };
  const afterTemplate = (closed, at) => {
    if (closed === null) return false;
    if (closed) push("str", "`", at); else push("punct", "${", at);
    return true;
  };

  while (i < len) {
    const c = code[i];
    const at = i;
    if (CREATION_WS.test(c)) { i++; continue; }
    if (c === "/" && code[i + 1] === "/") {
      while (i < len && !/[\n\r\u2028\u2029]/.test(code[i])) i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (c === "<" && code.startsWith("<!--", i)) return null;                 // a comment in sloppy scripts
    if (c === "-" && code.startsWith("-->", i)) return null;
    if (CREATION_WORD_START.test(c)) {
      CREATION_WORD.lastIndex = i;
      const v = CREATION_WORD.exec(code)[0];
      i += v.length;
      push("word", v, at);
      if (edits && isDot(p2) && !inNew && !(p3 && p3.t === "word" && p3.v === "super")) {
        const optional = p2.v === "?.";
        let edit = false;
        if (EDITED_PROPS.has(v)) { ASSIGNS.lastIndex = i; edit = !optional && ASSIGNS.test(code); }
        else if (EDITING_CALL.test(v)) { CALLED.lastIndex = i; edit = CALLED.test(code); }
        const kind = v === "layoutMode" ? "layout" : v === "resizeWithoutConstraints" ? "fit" : "one";
        if (edit) edits.push({ at: optional ? p2.at + 2 : p2.at, kind, optional });
      }
      continue;
    }
    if (/\d/.test(c) || (c === "." && /\d/.test(code[i + 1] || ""))) {
      CREATION_NUMBER.lastIndex = i;
      i += CREATION_NUMBER.exec(code)[0].length;
      push("num", "0", at);
      continue;
    }
    if (c === "\"" || c === "'") {
      i++;
      while (i < len && code[i] !== c) {
        if (code[i] === "\n" || code[i] === "\r") return null;
        if (code[i] === "\\") i += code[i + 1] === "\r" && code[i + 2] === "\n" ? 3 : 2;
        else i++;
      }
      if (i >= len) return null;
      i++;
      push("str", c, at);
      continue;
    }
    if (c === "`") {
      i++;
      if (!afterTemplate(template(), at)) return null;
      continue;
    }
    if (c === "/") {
      let regex;
      if (!p1) regex = true;
      else if (p1.t === "num" || p1.t === "str" || p1.t === "re") regex = false;
      else if (p1.t === "word") {
        if (isDot(p2)) regex = false;
        else if (p1.v === "of" || p1.v === "yield") return null;              // a keyword or a name
        else regex = REGEX_AFTER_WORD.has(p1.v);
      }
      else if (p1.v === "}") return null;                                     // a block or an object
      else if (p1.v === ")" || p1.v === "]" || p1.v === "++" || p1.v === "--") regex = false;
      else regex = true;                                                      // operators, "(", ")re"
      if (!regex) { i += code[i + 1] === "=" ? 2 : 1; push("punct", "/", at); continue; }
      let inClass = false;
      for (i++; ; i++) {
        if (i >= len || code[i] === "\n" || code[i] === "\r") return null;
        if (code[i] === "\\") i++;
        else if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) break;
      }
      i++;
      CREATION_WORD.lastIndex = i;
      i += CREATION_WORD.exec(code)[0].length;
      push("re", "/", at);
      continue;
    }
    if (c === "\\" || c === "@") return null;                                 // escaped names, decorators

    if (c === "(") {
      // name( after a dot: the call we are looking for, unless it is super.clone( (the
      // key is not on the parent class) or new x.clone( (it constructs).
      if (p1 && p1.t === "word" && Object.prototype.hasOwnProperty.call(CREATION_CALL, p1.v) && isDot(p2)) {
        const isSuper = p3 && p3.t === "word" && p3.v === "super";
        if (!isSuper && !inNew) {
          hits.push({ at: p1.at, name: p1.v, optional: p2.v === "?.", dot: p2.at });
        }
      }
      open.push(p1 && p1.t === "word" && REGEX_AFTER_PAREN.has(p1.v) && !isDot(p2) ||
        (p1 && p1.t === "word" && p1.v === "await" && p2 && p2.t === "word" && p2.v === "for") ? "(re" : "(");
      i++; push("punct", "(", at);
      continue;
    }
    if (c === "[" || c === "{") { open.push(c); i++; push("punct", c, at); continue; }
    if (c === ")" || c === "]" || c === "}") {
      const top = open.pop();
      i++;
      if (c === "}" && top === "${") {
        if (!afterTemplate(template(), at)) return null;
        continue;
      }
      const pairs = c === ")" ? top === "(" || top === "(re" : c === "]" ? top === "[" : top === "{";
      if (!pairs) return null;
      push("punct", top === "(re" ? ")re" : c, at);
      continue;
    }
    let v = c;
    if (code.startsWith("...", i)) v = "...";
    else if (c === "?" && code[i + 1] === "." && !/\d/.test(code[i + 2] || "")) v = "?.";
    else if ((c === "+" || c === "-") && code[i + 1] === c) v = c + c;
    i += v.length;
    push("punct", v, at);
  }
  return open.length === 0 ? hits : null;
}

// Undoes trackCreationCalls in text: a rewritten function can come back as source through
// fn.toString(), and what is saved in the document must be the code the agent wrote.
function untrackCreationCalls(text) {
  if (typeof text !== "string" || text.indexOf("$_") === -1) return text;
  return text
    .replace(/\?\.\[\$_[plw]\]\./g, "?.").replace(/\[\$_[plw]\]/g, "")
    .replace(/\[\$_a {6}\]/g, "appendChild").replace(/\[\$_b {6}\]/g, "insertChild")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_a {7}\]/g, ".$1appendChild")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_b {7}\]/g, ".$1insertChild")
    .replace(/\[\$_c\]/g, "clone").replace(/\[\$_i {9}\]/g, "createInstance")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_c \]/g, ".$1clone")
    .replace(/\[((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)\$_i {10}\]/g, ".$1createInstance");
}

// The source to compile: rewritten, or the original when there is nothing to do or any doubt.
// `shifts`, when given, gets [{ at, by }]: characters added before the position `at` of the original.
function trackCreationCalls(code, shifts) {
  if (typeof code !== "string" || !TRACKED_WORD.test(code)) return code;
  if (CREATION_PARAMS.some(p => code.indexOf(p) !== -1)) return code;
  // Source text compiled by the script itself does not see the two parameters.
  if (/\bFunction\s*\(|\beval\s*\(/.test(code)) return code;
  const edits = [];
  const calls = findCreationCalls(code, edits);
  // An object without a prototype has no getter: `Object.create(null).x = 1` must go on working.
  if (/\bcreate\s*\(\s*null\b|__proto__|setPrototypeOf/.test(code)) edits.length = 0;
  if (!calls || calls.length + edits.length === 0 || !installCreationKeys()) return code;
  const place = (h) => (h.name && !h.optional ? h.dot : h.at);
  const hits = calls.concat(edits).sort((a, b) => place(a) - place(b));
  let out = "", from = 0;
  for (const h of hits) {
    if (!h.name) {
      const add = EDIT_MARK[h.kind] + (h.optional ? "." : "");
      out += code.slice(from, h.at) + add;
      from = h.at;
      if (shifts) shifts.push({ at: h.at, by: add.length });
      continue;
    }
    if (h.optional) out += code.slice(from, h.at) + CREATION_CALL[h.name].optional;
    else out += code.slice(from, h.dot) + "[" + code.slice(h.dot + 1, h.at) + CREATION_CALL[h.name].plain;
    from = h.at + h.name.length;
  }
  return out + code.slice(from);
}

// Compiles `code` with `Ctor` (Function or AsyncFunction) so that its clone() and
// createInstance() calls are journaled. The original is compiled first: syntax errors are
// about the code the agent sent, and a rewrite that does not compile is dropped.
const COLUMN_SHIFTS = new Map(); // script -> the shifts of its rewrite, for the last few scripts
function compileTracked(Ctor, params, code) {
  const original = new Ctor(...params, code);
  const shifts = [];
  const tracked = trackCreationCalls(code, shifts);
  if (tracked === code) return original;
  let fn;
  try { fn = new Ctor(...CREATION_PARAMS, ...params, tracked); } catch (e) { return original; }
  COLUMN_SHIFTS.delete(code);
  if (shifts.length) COLUMN_SHIFTS.set(code, shifts);
  if (COLUMN_SHIFTS.size > 5) COLUMN_SHIFTS.delete(COLUMN_SHIFTS.keys().next().value);
  return function (...args) {
    return fn.call(this, CREATION_KEYS.clone, CREATION_KEYS.createInstance, CREATION_KEYS.appendChild, CREATION_KEYS.insertChild,
      EDIT_KEYS.one, EDIT_KEYS.layout, EDIT_KEYS.fit, ...args);
  };
}

// The column in the script as the agent wrote it (1-based), from the column in its rewrite.
function originalColumn(code, line, column) {
  const shifts = COLUMN_SHIFTS.get(code);
  if (!shifts || !column) return column;
  const start = code.split("\n").slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  let at = start + column - 1;
  for (const s of shifts) {
    if (s.at < start) continue;
    if (at < s.at + s.by) return Math.min(at, s.at) - start + 1;
    at -= s.by;
  }
  return at - start + 1;
}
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

// ==========================================================================
// Cheap reads — bridge.summarize / inspect / find / check
// --------------------------------------------------------------------------
// The most expensive thing an agent does through this bridge is a hand-written
// tree walk that returns every property of every node: tens of kilobytes that
// then ride along in every later turn of the conversation. These helpers
// return the same facts as short text or flat maps, and `check` turns
// "dump it and eyeball it" into a pass/fail list that is empty when all is well.
// ==========================================================================
function readRound(v) {
  return typeof v === "number" ? Math.round(v * 100) / 100 : v;
}

function readNode(ref) {
  if (!ref) return null;
  if (typeof ref === "string") return figma.getNodeById(ref.replace(/-/g, ":"));
  return ref;
}

function readHex(color, opacity) {
  if (!color) return null;
  const b = (n) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, "0").toUpperCase();
  const base = "#" + b(color.r) + b(color.g) + b(color.b);
  return typeof opacity === "number" && opacity < 1 ? base + "@" + readRound(opacity) : base;
}

// Paint list -> "#FFFFFF" | "#000000@0.5, IMAGE" | null; figma.mixed -> "mixed".
function readPaints(paints) {
  if (paints === figma.mixed) return "mixed";
  if (!Array.isArray(paints) || paints.length === 0) return null;
  const visible = paints.filter(p => p && p.visible !== false);
  if (visible.length === 0) return null;
  return visible.map(p => p.type === "SOLID" ? readHex(p.color, p.opacity) : p.type).join(", ");
}

function readLayout(n) {
  if (!("layoutMode" in n) || !n.layoutMode || n.layoutMode === "NONE") return null;
  const pads = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map(readRound);
  const sizing = [n.layoutSizingHorizontal, n.layoutSizingVertical].filter(Boolean).map(x => String(x).toLowerCase()).join("/");
  return (n.layoutMode === "VERTICAL" ? "V" : n.layoutMode === "HORIZONTAL" ? "H" : n.layoutMode) +
    " gap" + readRound(n.itemSpacing) +
    (pads.every(p => p === pads[0]) ? " pad" + pads[0] : " pad" + pads.join(",")) +
    (sizing ? " " + sizing : "");
}

function readFont(n) {
  if (n.type !== "TEXT") return null;
  const f = n.fontName !== figma.mixed ? n.fontName : null;
  const size = n.fontSize !== figma.mixed ? readRound(n.fontSize) : "mixed";
  if (f) return f.family + "/" + f.style + " " + size;
  // mixed(Oswald/Medium+Oswald/Light) 16: which fonts, so a text edit does not have to read the ranges first
  let names = "";
  try {
    if (typeof n.getRangeAllFontNames === "function") {
      const all = n.getRangeAllFontNames(0, String(n.characters || "").length);
      names = all.slice(0, 3).map(x => x.family + "/" + x.style).join("+") + (all.length > 3 ? "+…" : "");
    }
  } catch (e) {}
  return "mixed" + (names ? "(" + names + ")" : "") + " " + size;
}

// The facts session 9672b93e had to fetch with ~20 extra props calls are put
// on the outline line itself, each only when it is not the default.

// AutoLayout alignment "a:start/center" (primary/counter); null for start/start.
const ALIGN_WORDS = { MIN: "start", MAX: "end", CENTER: "center", SPACE_BETWEEN: "between", BASELINE: "baseline" };
function readAlign(n) {
  if (!("layoutMode" in n) || !n.layoutMode || n.layoutMode === "NONE") return null;
  const p = n.primaryAxisAlignItems || "MIN", c = n.counterAxisAlignItems || "MIN";
  const wrap = n.layoutWrap === "WRAP" ? " wrap" : "";
  if (p === "MIN" && c === "MIN") return wrap ? wrap.trim() : null;
  return "a:" + (ALIGN_WORDS[p] || String(p).toLowerCase()) + "/" + (ALIGN_WORDS[c] || String(c).toLowerCase()) + wrap;
}

// "/1" or per side "/0,1,1,1" (top,right,bottom,left) when the weight is mixed.
function readStrokeWeight(n) {
  if (typeof n.strokeWeight === "number") return "/" + readRound(n.strokeWeight);
  if (n.strokeWeight === figma.mixed && typeof n.strokeTopWeight === "number") {
    return "/" + [n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight].map(readRound).join(",");
  }
  return "";
}

// "r8", or per corner "r0,0,3,3" (top-left, top-right, bottom-right, bottom-left).
function readRadius(n) {
  if (typeof n.cornerRadius === "number") return n.cornerRadius ? "r" + readRound(n.cornerRadius) : null;
  if (n.cornerRadius === figma.mixed && typeof n.topLeftRadius === "number") {
    return "r" + [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius].map(readRound).join(",");
  }
  return null;
}

// "shadow:0,4/20 #2A2E35@0.15" | "inner:…" | "blur:8" | "bgblur:8".
function readEffects(n) {
  if (!Array.isArray(n.effects)) return null;
  const vis = n.effects.filter(e => e && e.visible !== false);
  if (!vis.length) return null;
  return vis.map(e => {
    if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
      const o = e.offset || { x: 0, y: 0 };
      return (e.type === "DROP_SHADOW" ? "shadow:" : "inner:") + readRound(o.x) + "," + readRound(o.y) + "/" + readRound(e.radius) +
        (e.spread ? "+" + readRound(e.spread) : "") + " " + readHex(e.color, e.color ? e.color.a : 1);
    }
    return (e.type === "BACKGROUND_BLUR" ? "bgblur:" : "blur:") + readRound(e.radius);
  }).join(", ");
}

// Sizing of a child inside an AutoLayout parent that has no layout of its own
// (TEXT, plain frames, instances): "fill/hug". Frames with layout carry it in [...].
function readChildSizing(n) {
  const p = n.parent;
  if (!p || !("layoutMode" in p) || !p.layoutMode || p.layoutMode === "NONE") return null;
  if ("layoutMode" in n && n.layoutMode && n.layoutMode !== "NONE") return null;
  const s = [n.layoutSizingHorizontal, n.layoutSizingVertical].filter(Boolean).map(x => String(x).toLowerCase()).join("/");
  return s || null;
}

// One node as one line: TYPE "name" #id WxH @x,y [layout a:align] size:fill/hug abs
// fill:… stroke:…/w r8 shadow:… "text…"
function describeNodeLine(n, textChars) {
  if (!n) return "MISSING";
  // A TEXT layer named after its own text (Figma's default) shows the text once:
  // the name doubled the line (h13 T1 outline: 3828 B, shrunk).
  const sameName = n.type === "TEXT" && n.name === String(n.characters || "");
  const parts = sameName ? [n.type, "#" + n.id] : [n.type, JSON.stringify(n.name), "#" + n.id];
  if (typeof n.width === "number") parts.push(readRound(n.width) + "x" + readRound(n.height));
  if (typeof n.x === "number" && n.type !== "PAGE") parts.push("@" + readRound(n.x) + "," + readRound(n.y));
  const layout = readLayout(n);
  if (layout) { const al = readAlign(n); parts.push("[" + layout + (al ? " " + al : "") + "]"); }
  const sizing = readChildSizing(n);
  if (sizing) parts.push("size:" + sizing);
  if (n.layoutPositioning === "ABSOLUTE") parts.push("abs");
  if ("fills" in n) { const f = readPaints(n.fills); if (f) parts.push("fill:" + f); }
  if ("strokes" in n) { const st = readPaints(n.strokes); if (st) parts.push("stroke:" + st + readStrokeWeight(n)); }
  const radius = readRadius(n);
  if (radius) parts.push(radius);
  const fx = readEffects(n);
  if (fx) parts.push(fx);
  if (typeof n.opacity === "number" && n.opacity < 1) parts.push("op" + readRound(n.opacity));
  if (n.visible === false) parts.push("hidden");
  if (n.type === "TEXT") {
    const chars = String(n.characters || "");
    const max = textChars || 40;
    parts.push(readFont(n));
    parts.push(JSON.stringify(chars.length > max ? chars.slice(0, max) + "…" : chars));
  }
  if (n.type === "INSTANCE") parts.push(readInstanceOf(n));
  return parts.join(" ");
}

// →"Set name" Status=Default,Size=M. A variant's own name is just its
// "Status=Default, Size=M" list, so the set's name is shown instead of repeating it.
function readInstanceOf(n) {
  let main = null;
  try { main = n.mainComponent; } catch (e) {}
  const variant = n.variantProperties ? Object.keys(n.variantProperties).map(k => k + "=" + n.variantProperties[k]).join(",") : "";
  let name = main ? main.name : "?";
  if (main && variant && main.parent && main.parent.type === "COMPONENT_SET") name = main.parent.name;
  return "→" + JSON.stringify(name) + (variant ? " " + variant : "");
}

// view:"map" — the cheapest useful line: TYPE "name" #id WxH @x,y children:N.
// No fills/fonts/text, so a whole page outline costs a fraction of the full view.
function describeMapLine(n) {
  if (!n) return "MISSING";
  const parts = [n.type, JSON.stringify(n.name), "#" + n.id];
  if (typeof n.width === "number") parts.push(readRound(n.width) + "x" + readRound(n.height));
  if (typeof n.x === "number" && n.type !== "PAGE") parts.push("@" + readRound(n.x) + "," + readRound(n.y));
  if ("children" in n && n.children && n.children.length) parts.push("children:" + n.children.length);
  return parts.join(" ");
}

// view:"flow" — prototype links under the given nodes, grouped by screen:
// source, trigger, action, target, transition; then the overlay settings of
// every overlay target (they live on the target FRAME, not on the action).
// Scans only inside the given nodes, with a node and time cap, so it cannot
// freeze the plugin the way a page-wide findAll over `reactions` did.
const FLOW_MAX_NODES = 30000;
const FLOW_MAX_MS = 6000;

function flowTriggerText(t) {
  if (!t) return "?";
  let s = t.type || "?";
  if (typeof t.timeout === "number") s += " " + readRound(t.timeout) + "s";
  else if (typeof t.delay === "number" && t.delay) s += " delay " + readRound(t.delay) + "s";
  if (Array.isArray(t.keyCodes) && t.keyCodes.length) s += " key " + t.keyCodes.join("+");
  return s;
}

function flowTransitionText(tr) {
  if (!tr) return "";
  let s = tr.type || "?";
  if (tr.direction) s += " " + tr.direction;
  if (typeof tr.duration === "number") s += " " + readRound(tr.duration) + "s";
  if (tr.easing && tr.easing.type) s += " " + tr.easing.type;
  return s;
}

function flowActionText(a, overlays) {
  if (!a) return "?";
  if (a.type === "NODE") {
    const nav = a.navigation || "NAVIGATE";
    let dest = null;
    try { dest = a.destinationId ? figma.getNodeById(a.destinationId) : null; } catch (e) {}
    let s = nav + " " + (a.destinationId ? "#" + a.destinationId + (dest ? " " + JSON.stringify(dest.name) : " MISSING") : "(no target)");
    const tr = flowTransitionText(a.transition);
    s += tr ? " [" + tr + "]" : " [instant]";
    if (nav === "OVERLAY" && dest) overlays[dest.id] = dest;
    return s;
  }
  if (a.type === "URL") return "URL " + a.url;
  if (a.type === "SET_VARIABLE") return "SET_VARIABLE " + (a.variableId || "?") + (a.variableValue ? " = " + JSON.stringify(a.variableValue.value) : "");
  if (a.type === "CONDITIONAL") return "CONDITIONAL (" + (a.conditionalBlocks ? a.conditionalBlocks.length : 0) + " blocks)";
  return a.type || "?";
}

function flowOverlayText(d) {
  const bg = d.overlayBackground;
  let bgText = "none";
  if (bg && bg.type === "SOLID_COLOR") bgText = readHex(bg.color, typeof bg.color.a === "number" ? bg.color.a : 1);
  else if (bg && bg.type) bgText = bg.type;
  return "OVERLAY " + JSON.stringify(d.name) + " #" + d.id + ": position " + (d.overlayPositionType || "n/a") +
    ", dim " + bgText + ", click outside " + (d.overlayBackgroundInteraction === "CLOSE_ON_CLICK_OUTSIDE" ? "closes" : "does nothing");
}

function flowScreenOf(n) {
  let cur = n;
  while (cur.parent && cur.parent.type !== "PAGE" && cur.parent.type !== "SECTION" && cur.parent.type !== "DOCUMENT") cur = cur.parent;
  return cur;
}

function summarizeFlow(refs) {
  const list = Array.isArray(refs) ? refs : [refs];
  const started = Date.now();
  const screens = {};
  const order = [];
  const overlays = {};
  let scanned = 0, links = 0, sources = 0, partial = false, rootsDone = 0;
  const visit = (n) => {
    scanned++;
    if (Array.isArray(n.reactions) && n.reactions.length) {
      const parts = [];
      n.reactions.forEach(r => {
        if (!r) return;
        const actions = Array.isArray(r.actions) && r.actions.length ? r.actions : (r.action ? [r.action] : [null]);
        actions.forEach(a => { parts.push(flowTriggerText(r.trigger) + " → " + (a ? flowActionText(a, overlays) : "(no action)")); links++; });
      });
      if (parts.length) {
        sources++;
        const top = flowScreenOf(n);
        if (!screens[top.id]) { screens[top.id] = { head: "SCREEN " + JSON.stringify(top.name) + " #" + top.id, lines: [] }; order.push(top.id); }
        parts.forEach(p => screens[top.id].lines.push("  " + (n === top ? "(screen)" : n.type + " " + JSON.stringify(n.name) + " #" + n.id) + " " + p));
      }
    }
  };
  list.forEach(ref => {
    if (partial) return;
    const root = readNode(ref);
    if (!root) return;
    const stack = [root];
    while (stack.length) {
      if (scanned >= FLOW_MAX_NODES || Date.now() - started > FLOW_MAX_MS) { partial = true; break; }
      const n = stack.pop();
      visit(n);
      if ("children" in n && n.children) for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
    }
    if (!partial) rootsDone++;
  });
  const lines = ["FLOW: " + links + " link" + (links === 1 ? "" : "s") + " from " + sources + " node" + (sources === 1 ? "" : "s") + " in " + order.length + " screen" + (order.length === 1 ? "" : "s") + " (scanned " + scanned + " nodes" +
    (partial ? ", STOPPED at the scan cap: scanned " + rootsDone + " of " + list.length + " top-level nodes, pass node_ids (a section or screens) for the rest" : "") + ")"];
  order.forEach(id => { lines.push(screens[id].head); screens[id].lines.forEach(l => lines.push(l)); });
  const ov = Object.keys(overlays);
  if (ov.length) { lines.push("OVERLAY SETTINGS (frame properties of the overlay target, not part of the action)"); ov.forEach(id => lines.push("  " + flowOverlayText(overlays[id]))); }
  if (!links) lines.push("no prototype links under the given nodes");
  return lines.join("\n");
}

// Bytes a string costs once JSON-encoded (UTF-8, quotes/backslashes/newlines
// escaped) — the sandbox has no TextEncoder.
function jsonByteCost(s) {
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34 || c === 92 || c === 10) b += 2;
    else if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xD800 && c <= 0xDBFF) { b += 4; i++; }
    else b += 3;
  }
  return b;
}

const PRUNE_STOP = { stop: true };

// Indented outline, one line per node. opts: depth (2), maxChildren (15), text (40),
// view ("map" = geometry only, see describeMapLine), autoBytes (depth not given:
// the deepest level, up to 6, whose outline fits in that many JSON bytes — one
// read shows as much as the reply can carry instead of a depth-1 slice that
// the model then deepens call by call). A node cut off by the depth ends with
// "children:N" so the reader knows there is more.
function summarizeNodes(refs, opts) {
  const o = opts || {};
  if (o.view === "table") return summarizeTables(refs);
  if (o.view === "flow") return summarizeFlow(refs);
  const maxChildren = Number.isFinite(o.maxChildren) ? o.maxChildren : 15;
  const list = Array.isArray(refs) ? refs : [refs];
  const render = (depth, byteCap) => {
    const lines = [];
    let bytes = 0;
    const push = (line) => {
      lines.push(line);
      bytes += jsonByteCost(line) + 2;
      if (byteCap && bytes > byteCap) throw PRUNE_STOP;
    };
    const walk = (n, level) => {
      let line = "  ".repeat(level) + (o.view === "map" ? describeMapLine(n) : describeNodeLine(n, o.text));
      const kids = n && "children" in n && n.children ? n.children : null;
      if (kids && kids.length && level >= depth && o.view !== "map") line += " children:" + kids.length;
      push(line);
      if (!kids || level >= depth) return;
      kids.slice(0, maxChildren).forEach(k => walk(k, level + 1));
      if (kids.length > maxChildren) push("  ".repeat(level + 1) + "… +" + (kids.length - maxChildren) + " more children");
    };
    list.forEach(ref => {
      const n = readNode(ref);
      if (n) walk(n, 0); else push("MISSING " + ref);
    });
    return lines.join("\n");
  };
  if (!Number.isFinite(o.depth) && Number.isFinite(o.autoBytes) && o.autoBytes > 0) {
    let best = null;
    for (let d = 1; d <= 6; d++) {
      let text;
      try { text = render(d, o.autoBytes); } catch (e) { if (e !== PRUNE_STOP) throw e; break; }
      best = text;
      if (text.indexOf(" children:") === -1) break; // nothing was cut by the depth
    }
    return best !== null ? best : render(1, 0);
  }
  return render(Number.isFinite(o.depth) ? o.depth : 2, 0);
}

// view:"table" — structural table detector (never trusts layer names).
// Container = a node with >=2 visible direct children ("rows") that all have the
// same child count k>=2. The topmost such node per branch wins; siblings of one
// frame may hold several tables. Header = nearest previous sibling of the first
// row (or its descendant, up to 2 levels down) with exactly k children holding TEXT.
const TABLE_MAX_DEPTH = 8;

function tableKids(n) {
  return n && "children" in n && n.children ? n.children.filter(c => c && c.visible !== false) : [];
}

function tableFirstText(n, depth) {
  if (!n) return null;
  if (n.type === "TEXT") return n;
  if (depth <= 0) return null;
  for (const c of tableKids(n)) { const t = tableFirstText(c, depth - 1); if (t) return t; }
  return null;
}

function tableFirstInstance(n, depth) {
  if (!n) return null;
  if (n.type === "INSTANCE") return n;
  if (depth <= 0) return null;
  for (const c of tableKids(n)) { const t = tableFirstInstance(c, depth - 1); if (t) return t; }
  return null;
}

function tableClip(s, max) {
  const t = String(s == null ? "" : s).replace(/\s*[\r\n]+\s*/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

// { rows, k, firstIndex, kids } for the best group of equal-width rows, or null.
function tableRowsOf(n) {
  const kids = tableKids(n);
  const freq = {};
  kids.forEach(c => { const k = tableKids(c).length; if (k >= 2) freq[k] = (freq[k] || 0) + 1; });
  let best = 0;
  Object.keys(freq).forEach(key => {
    const k = Number(key);
    if (freq[k] >= 2 && (!best || freq[k] > freq[best] || (freq[k] === freq[best] && k > best))) best = k;
  });
  if (!best) return null;
  // Real rows sit in one column: same x and width (±2 px). A screen frame whose
  // header and sidebar merely share a child count is not a table.
  const same = kids.filter(c => tableKids(c).length === best);
  const near = (a, b) => typeof a !== "number" || typeof b !== "number" || Math.abs(a - b) <= 2;
  const widthVotes = {};
  same.forEach(c => { const w = Math.round(c.width); widthVotes[w] = (widthVotes[w] || 0) + 1; });
  const modeW = Number(Object.keys(widthVotes).sort((a, b) => widthVotes[b] - widthVotes[a])[0]);
  const ref = same.find(c => near(c.width, modeW));
  const rows = same.filter(c => near(c.width, modeW) && near(c.x, ref.x));
  if (rows.length < 2) return null;
  if (rows.length === 2 && tableRowSig(rows[0]) !== tableRowSig(rows[1])) return null;
  return { rows, k: best, firstIndex: kids.indexOf(rows[0]), kids };
}

function tableFindHeader(sib, k) {
  let level = [sib];
  for (let d = 0; d <= 2 && level.length; d++) {
    for (const c of level) {
      const cells = tableKids(c);
      if (cells.length === k && cells.some(x => tableFirstText(x, 3))) return c;
    }
    const next = [];
    level.forEach(c => tableKids(c).forEach(x => next.push(x)));
    level = next;
  }
  return null;
}

// A "table of tables" (e.g. a frame holding two boxes that each hold rows): the
// outer node is not the table when >=2 of its rows are themselves containers
// with at least as many rows of their own, whose cells have children.
function tableLooksNested(info) {
  const deeper = info.rows.filter(r => {
    const s = tableRowsOf(r);
    return s && s.rows.length >= info.rows.length && s.rows.some(r2 => tableKids(r2).some(c => tableKids(c).length > 0));
  });
  return deeper.length >= 2;
}

// Shape of a row's cells, used to tell a header row that sits among the rows.
function tableRowSig(row) {
  return tableKids(row).map(c => c.type + ":" + tableKids(c).length + ":" + (tableFirstInstance(c, 2) ? "I" : "")).join("|");
}

function tableDetect(root) {
  const found = [];
  const visit = (n, level) => {
    const info = tableRowsOf(n);
    if (info && !tableLooksNested(info)) {
      let header = null;
      for (let i = info.firstIndex - 1, tries = 0; i >= 0 && tries < 3 && !header; i--, tries++) header = tableFindHeader(info.kids[i], info.k);
      let rows = info.rows;
      // No header sibling: the first "row" may be the header itself when its cell
      // shape differs from two identically shaped rows after it.
      if (!header && rows.length >= 3 && tableRowSig(rows[0]) !== tableRowSig(rows[1]) && tableRowSig(rows[1]) === tableRowSig(rows[2]) &&
          tableKids(rows[0]).every(c => tableFirstText(c, 3))) {
        header = rows[0];
        rows = rows.slice(1);
      }
      found.push({ container: n, rows, k: info.k, header });
      // Keep looking beside the rows (another table in the same frame).
      if (level < TABLE_MAX_DEPTH) tableKids(n).forEach(c => { if (info.rows.indexOf(c) === -1 && c !== header) visit(c, level + 1); });
      return;
    }
    if (level >= TABLE_MAX_DEPTH) return;
    tableKids(n).forEach(c => visit(c, level + 1));
  };
  visit(root, 0);
  return found;
}

function tableInstanceKey(inst) {
  let name = "?";
  try { if (inst.mainComponent) name = inst.mainComponent.name; } catch (e) {}
  let variant = "";
  try {
    if (inst.variantProperties) variant = Object.keys(inst.variantProperties).map(k => k + "=" + inst.variantProperties[k]).join(",");
  } catch (e) {}
  if (!variant && inst.componentProperties) {
    try {
      variant = Object.keys(inst.componentProperties)
        .filter(k => inst.componentProperties[k].type === "VARIANT" || inst.componentProperties[k].type === "BOOLEAN")
        .map(k => k.replace(/#\d+:\d+$/, "") + "=" + inst.componentProperties[k].value).join(",");
    } catch (e) {}
  }
  return { name, variant };
}

// One column's cells over all rows -> "text «a» «b» … | checkbox State=Default×6 State=Disabled×2".
function tableColumnContent(rows, i) {
  const texts = [];
  const comps = {};
  let empty = 0;
  rows.forEach(r => {
    const cell = tableKids(r)[i];
    const inst = tableFirstInstance(cell, 2);
    if (inst) {
      const key = tableInstanceKey(inst);
      const c = comps[key.name] || (comps[key.name] = {});
      c[key.variant] = (c[key.variant] || 0) + 1;
      return;
    }
    const t = tableFirstText(cell, 4);
    const s = t ? tableClip(t.characters, 30) : "";
    if (s) { if (texts.indexOf(s) === -1) texts.push(s); } else empty++;
  });
  const parts = [];
  if (texts.length) parts.push("text " + texts.slice(0, 2).map(s => "«" + s + "»").join(" ") + (texts.length > 2 ? " …" : ""));
  Object.keys(comps).forEach(name => {
    const label = /^[\w.\-\/]+$/.test(name) ? name : JSON.stringify(name);
    const vs = Object.keys(comps[name]);
    const total = vs.reduce((a, v) => a + comps[name][v], 0);
    parts.push(label + " " + (vs.length === 1 && !vs[0] ? "×" + total : vs.map(v => (v || "default") + "×" + comps[name][v]).join(" ")));
  });
  if (empty) parts.push("empty×" + empty);
  return parts.join(" | ") || "empty";
}

function describeTable(t) {
  const first = t.rows[0];
  const layout = readLayout(first);
  const lines = [
    "TABLE #" + t.container.id + " " + JSON.stringify(t.container.name) + " rows:" + t.rows.length + " cols:" + t.k +
      " rowW:" + readRound(first.width) + (layout ? " [" + layout.replace(/ [a-z]+\/[a-z]+$/, "") + "]" : "")
  ];
  lines.push(t.header ? "  header #" + t.header.id + " " + JSON.stringify(t.header.name) : "  header none");
  const hCells = t.header ? tableKids(t.header) : null;
  const fCells = tableKids(first);
  for (let i = 0; i < t.k; i++) {
    const hc = hCells ? hCells[i] : fCells[i];
    const ht = hCells ? tableFirstText(hc, 3) : null;
    const parts = [String(i + 1)];
    if (hCells) parts.push(JSON.stringify(ht ? tableClip(ht.characters, 30) : ""));
    if (hc && typeof hc.width === "number") parts.push("w" + readRound(hc.width));
    if (hc && hc.layoutSizingHorizontal) parts.push(String(hc.layoutSizingHorizontal).toLowerCase());
    parts.push("→ " + tableColumnContent(t.rows, i));
    lines.push("  " + parts.join(" "));
  }
  lines.push("  row0 #" + first.id + " cells: " + fCells.map(c => "#" + c.id).join(" "));
  return lines.join("\n");
}

// bridge.summarize(refs, { view: "table" }): one block per node (several tables
// in one node -> several blocks; none -> "#id "name": no table found").
function summarizeTables(refs) {
  const blocks = [];
  withSkipInvisible(() => {
    (Array.isArray(refs) ? refs : [refs]).forEach(ref => {
      const n = readNode(ref);
      if (!n) { blocks.push("MISSING " + ref); return; }
      const tables = tableDetect(n);
      if (!tables.length) blocks.push("#" + n.id + " " + JSON.stringify(n.name) + ": no table found");
      else tables.forEach(t => blocks.push(describeTable(t)));
    });
  });
  return blocks.join("\n");
}

const TEXTS_HINT = 'not a TEXT node: use props:["texts"]';

// Property definitions of a COMPONENT_SET / COMPONENT as { name: { type, default, options? } }
// (the "#id" suffix of the name is dropped). A variant inside a set throws on its own
// componentPropertyDefinitions, so it reads the parent set's. null when there are none.
function readPropDefs(n) {
  let defs = null;
  try { defs = n.componentPropertyDefinitions; } catch (e) { defs = null; }
  if (!defs && n.parent && n.parent.type === "COMPONENT_SET") {
    try { defs = n.parent.componentPropertyDefinitions; } catch (e) { defs = null; }
  }
  if (!defs) return null;
  const out = {};
  Object.keys(defs).forEach(k => {
    const d = defs[k] || {};
    const row = { type: d.type, default: d.defaultValue };
    if (d.variantOptions) row.options = d.variantOptions.slice();
    out[k.replace(/#\d+:\d+$/, "")] = row;
  });
  return Object.keys(out).length ? out : null;
}

// Every TEXT descendant (depth-first) as "id characters" lines, no truncation.
function readTexts(n) {
  const nodes = n.type === "TEXT" ? [n] : (typeof n.findAll === "function" ? n.findAll(x => x.type === "TEXT") : []);
  return nodes.map(t => t.id + " " + String(t.characters).replace(/\n/g, "\\n"));
}

// Named read-outs for inspect() and check(). Anything else is read straight
// off the node (width, itemSpacing, layoutSizingHorizontal, ...).
const READ_PROPS = {
  fill: n => ("fills" in n ? readPaints(n.fills) : null),
  fills: n => ("fills" in n ? readPaints(n.fills) : null),
  stroke: n => ("strokes" in n ? readPaints(n.strokes) : null),
  strokes: n => ("strokes" in n ? readPaints(n.strokes) : null),
  text: n => (n.type === "TEXT" ? n.characters : TEXTS_HINT),
  characters: n => (n.type === "TEXT" ? n.characters : null),
  font: n => readFont(n),
  fontFamily: n => (n.type === "TEXT" && n.fontName !== figma.mixed ? n.fontName.family : null),
  fontStyle: n => (n.type === "TEXT" && n.fontName !== figma.mixed ? n.fontName.style : null),
  layout: n => readLayout(n),
  padding: n => ("paddingTop" in n ? [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map(readRound) : null),
  parent: n => (n.parent ? n.parent.id : null),
  parentName: n => (n.parent ? n.parent.name : null),
  children: n => ("children" in n && n.children ? n.children.length : 0),
  main: n => { try { return n.type === "INSTANCE" && n.mainComponent ? n.mainComponent.name : null; } catch (e) { return null; } },
  mainId: n => { try { return n.type === "INSTANCE" && n.mainComponent ? n.mainComponent.id : null; } catch (e) { return null; } },
  variant: n => {
    if (n.type === "COMPONENT_SET") {
      const defs = readPropDefs(n);
      const out = {};
      Object.keys(defs || {}).forEach(k => { if (defs[k].type === "VARIANT") out[k] = defs[k].options || []; });
      return Object.keys(out).length ? out : null;
    }
    return n.variantProperties || null;
  },
  props: n => {
    if (n.type === "COMPONENT_SET" || n.type === "COMPONENT") return readPropDefs(n);
    if (!n.componentProperties) return null;
    const out = {};
    Object.keys(n.componentProperties).forEach(k => { out[k.replace(/#\d+:\d+$/, "")] = n.componentProperties[k].value; });
    return out;
  },
  texts: n => readTexts(n),
  absolute: n => (n.absoluteBoundingBox ? ["x", "y", "width", "height"].map(k => readRound(n.absoluteBoundingBox[k])) : null),
  reactions: n => readReactions(n),
  connector: n => (n.type === "CONNECTOR"
    ? { start: connectorEndpoint(n.connectorStart), end: connectorEndpoint(n.connectorEnd) }
    : null)
};

function connectorEndpoint(ep) {
  return ep && ep.endpointNodeId ? ep.endpointNodeId : null;
}

// Prototype links as short strings: "ON_CLICK→NODE/OVERLAY #183:80012". Handles
// reactions[].actions[] (current API) and the legacy reaction.action.
function readReactions(n) {
  if (!Array.isArray(n.reactions)) return null;
  const out = [];
  n.reactions.forEach(r => {
    if (!r) return;
    const trigger = r.trigger && r.trigger.type ? r.trigger.type : "?";
    const actions = Array.isArray(r.actions) && r.actions.length ? r.actions : (r.action ? [r.action] : []);
    if (actions.length === 0) out.push(trigger);
    actions.forEach(a => {
      if (!a) return;
      let s = trigger + "→" + (a.type || "?") + (a.navigation ? "/" + a.navigation : "");
      if (a.destinationId) s += " #" + a.destinationId;
      else if (a.url) s += " " + a.url;
      out.push(s);
    });
  });
  return out;
}

function readProp(n, key) {
  if (READ_PROPS[key]) return READ_PROPS[key](n);
  const v = n[key];
  if (v === figma.mixed) return "mixed";
  if (v && typeof v === "object") {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
  }
  return readRound(v);
}

const INSPECT_DEFAULT_PROPS = ["type", "name", "width", "height", "x", "y"];

// { id: { prop: value } | "MISSING" } for exactly the props asked for.
function inspectNodes(refs, props) {
  const keys = Array.isArray(props) && props.length ? props : INSPECT_DEFAULT_PROPS;
  const out = {};
  (Array.isArray(refs) ? refs : [refs]).forEach(ref => {
    const n = readNode(ref);
    const id = typeof ref === "string" ? ref : (n ? n.id : String(ref));
    if (!n) { out[id] = "MISSING"; return; }
    const row = {};
    keys.forEach(k => { try { row[k] = readProp(n, k); } catch (e) { row[k] = "ERR: " + (e.message || e); } });
    out[id] = row;
  });
  return out;
}

// ---------------------------------------------------------------------------
// bridge.compare(ref, targets) — "make these like that one" in one read.
// Session 9672b93e spent ~60 figma_inspect calls diffing a correct dropdown
// against six broken copies prop by prop. This walks the reference and each
// target in parallel (children matched by type+name, then by position) and
// lists only what differs. x/y/width and text content are not compared:
// breakpoints legitimately differ there. Height is (h13 T1: Select 40 vs 44 was
// the one fix the diff did not show, so the model read props after it).
// ---------------------------------------------------------------------------
// Stroke weight per side "top,right,bottom,left" (uniform weight repeated).
function strokeSides(n) {
  if (typeof n.strokeTopWeight === "number" && (n.strokeWeight === figma.mixed || typeof n.strokeWeight !== "number")) {
    return [n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight].map(readRound).join(",");
  }
  if (typeof n.strokeWeight === "number") { const w = readRound(n.strokeWeight); return [w, w, w, w].join(","); }
  return null;
}

// Height only when it is set by hand: a HUG/FILL height follows the content or
// the parent and legitimately differs between breakpoints (review 4.2.7 #48:
// cards 96/120 on Desktop/Mobile -> "height 120 (ref 96)" and a fixed resize).
function fixedHeight(n) {
  if (n.type === "TEXT" || typeof n.height !== "number") return undefined;
  if (n.layoutSizingVertical === "HUG" || n.layoutSizingVertical === "FILL") return undefined;
  return readRound(n.height);
}

function shapeOf(n) {
  const s = { type: n.type };
  const h = fixedHeight(n);
  if (h !== undefined) s.height = h;
  const layout = readLayout(n);
  if (layout) s.layout = layout;
  const al = readAlign(n);
  if (al) s.align = al;
  const sizing = readChildSizing(n);
  if (sizing) s.size = sizing;
  if (n.layoutPositioning === "ABSOLUTE") s.abs = "yes";
  if ("fills" in n) { const f = readPaints(n.fills); if (f) s.fill = f; }
  if ("strokes" in n) {
    const st = readPaints(n.strokes);
    if (st) {
      s.stroke = st;
      const sides = strokeSides(n);
      if (sides) s["stroke sides"] = sides;
      if (n.strokeAlign) s.strokeAlign = n.strokeAlign;
    }
  }
  const r = readRadius(n);
  if (r) s.radius = r;
  const fx = readEffects(n);
  if (fx) s.effects = fx;
  if (typeof n.opacity === "number" && n.opacity < 1) s.opacity = readRound(n.opacity);
  if (n.visible === false) s.hidden = "yes";
  if (n.clipsContent === true) s.clip = "yes";
  if (n.type === "TEXT") s.font = readFont(n);
  if (n.type === "INSTANCE") s.component = readInstanceOf(n).slice(1);
  return s;
}

// Figma's default layer names ("Frame 2131329763") differ between copies by design.
const AUTO_NAME_RE = /^(Frame|Group|Rectangle|Ellipse|Vector|Line|Polygon|Star|Text) \d+$/;

function compareKids(n) {
  return n && "children" in n && n.children ? n.children.slice() : [];
}

// describeNodeLine with the id first and the name dropped (the path already
// shows it): #12:3 TEXT 120x16 @0,0 size:fill/hug font "…" children:2
function refLine(n) {
  const line = describeNodeLine(n).replace(/^(\S+) (?:"(?:[^"\\]|\\.)*" )?(#\S+)/, "$2 $1");
  const kids = compareKids(n).length;
  return kids ? line + " children:" + kids : line;
}

// Pairs ref children with target children: same type+name in order, then the
// leftovers of the same type in order. -> { pairs: [[r, t]], missing: [r], extra: [t] }
function matchChildren(refKids, tgtKids) {
  const used = new Set();
  const pairs = [];
  const missing = [];
  const key = c => c.type + "\u0000" + c.name;
  refKids.forEach(r => {
    const t = tgtKids.find(c => !used.has(c) && key(c) === key(r));
    if (t) { used.add(t); pairs.push([r, t]); } else missing.push(r);
  });
  const stillMissing = [];
  missing.forEach(r => {
    const t = tgtKids.find(c => !used.has(c) && c.type === r.type);
    if (t) { used.add(t); pairs.push([r, t]); } else stillMissing.push(r);
  });
  pairs.sort((a, b) => refKids.indexOf(a[0]) - refKids.indexOf(b[0]));
  return { pairs, missing: stillMissing, extra: tgtKids.filter(c => !used.has(c)) };
}

// The exact values of a reference node, ready to write (h13 T1: after compare
// the model read props of the reference to get them, 15 extra turns over 3 runs):
// REF #1:2: height 44, H pad 10,14,10,14, gap 8, fill #FFFFFF, stroke #D0D5DD 1 INSIDE all sides, radius 8, shadow DROP 0,1 blur 2 #101828@0.05
function refSpecLine(n, path) {
  const p = [];
  const h = fixedHeight(n);
  if (h !== undefined) p.push("height " + h);
  if ("layoutMode" in n && n.layoutMode && n.layoutMode !== "NONE") {
    p.push(n.layoutMode === "VERTICAL" ? "V" : n.layoutMode === "HORIZONTAL" ? "H" : n.layoutMode);
    p.push("pad " + [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map(readRound).join(","));
    p.push("gap " + readRound(n.itemSpacing));
    const al = readAlign(n);
    if (al) p.push(al);
  }
  const sizing = [n.layoutSizingHorizontal, n.layoutSizingVertical].filter(Boolean).map(x => String(x).toLowerCase()).join("/");
  if (sizing && n.parent && "layoutMode" in n.parent && n.parent.layoutMode && n.parent.layoutMode !== "NONE") p.push("size " + sizing);
  if (n.layoutPositioning === "ABSOLUTE") p.push("absolute");
  if ("fills" in n) { const f = readPaints(n.fills); if (f) p.push("fill " + f); }
  if ("strokes" in n) {
    const st = readPaints(n.strokes);
    if (st) {
      const sides = strokeSides(n);
      const same = sides && sides.split(",").every(w => w === sides.split(",")[0]);
      p.push("stroke " + st + (sides ? (same ? " " + sides.split(",")[0] : "") : "") + (n.strokeAlign ? " " + n.strokeAlign : "") +
        (sides ? (same ? " all sides" : " sides " + sides) : ""));
    }
  }
  const r = readRadius(n);
  if (r) p.push("radius " + r.slice(1));
  if (Array.isArray(n.effects)) n.effects.filter(e => e && e.visible !== false).forEach(e => {
    if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
      const off = e.offset || { x: 0, y: 0 };
      p.push("shadow " + (e.type === "DROP_SHADOW" ? "DROP " : "INNER ") + readRound(off.x) + "," + readRound(off.y) + " blur " + readRound(e.radius) +
        (e.spread ? " spread " + readRound(e.spread) : "") + " " + readHex(e.color, e.color ? e.color.a : 1));
    } else p.push((e.type === "BACKGROUND_BLUR" ? "bg-blur " : "blur ") + readRound(e.radius));
  });
  if (typeof n.opacity === "number" && n.opacity < 1) p.push("opacity " + readRound(n.opacity));
  if (n.clipsContent === true) p.push("clip");
  if (n.type === "TEXT") p.push("font " + readFont(n));
  if (n.type === "INSTANCE") p.push(readInstanceOf(n));
  return "REF " + (path ? path + " " : "") + "#" + n.id + ": " + (p.join(", ") || n.type);
}

const REF_LINES_MAX = 3;
const REF_TAIL = " - copy from the ref node in figma_execute_code, no props read needed";

// [{ node, path }] of reference nodes with differing props -> the REF lines.
function refSpecLines(list) {
  const seen = new Set();
  const uniq = list.filter(x => !seen.has(x.node.id) && seen.add(x.node.id));
  if (!uniq.length) return [];
  const lines = uniq.slice(0, REF_LINES_MAX).map(x => refSpecLine(x.node, x.path));
  if (uniq.length > REF_LINES_MAX) lines.push("… +" + (uniq.length - REF_LINES_MAX) + " more ref nodes differ");
  lines[lines.length - 1] += REF_TAIL;
  return lines;
}

// One block per target: a header line, then one line per node that differs:
//   <path> #targetId: key target (ref value); …
// "identical" when nothing differs; then REF lines (refSpecLine) of the
// reference nodes that differ. opts: depth (8), maxLines (200), refSink
// (an array: REF nodes go there instead of into the text — likeNodes).
function compareNodes(refRef, targets, opts) {
  const o = opts || {};
  const ref = readNode(refRef);
  if (!ref) return "MISSING reference " + refRef;
  const maxDepth = Number.isFinite(o.depth) ? o.depth : 8;
  const maxLines = Number.isFinite(o.maxLines) ? o.maxLines : 200;
  const refNodes = o.refSink || [];
  const blocks = [];
  (Array.isArray(targets) ? targets : [targets]).forEach(tRef => {
    const tgt = readNode(tRef);
    if (!tgt) { blocks.push("MISSING " + tRef); return; }
    const lines = [];
    let diffs = 0;
    const visit = (r, t, path, level) => {
      if (lines.length >= maxLines) return;
      const a = shapeOf(r), b = shapeOf(t);
      // one side HUG/FILL: the "size" diff already says it, a height diff is noise
      if (!("height" in a) || !("height" in b)) { delete a.height; delete b.height; }
      const keys = Object.keys(a).concat(Object.keys(b).filter(k => !(k in a)));
      const out = [];
      if (level > 0 && r.name !== t.name && !(AUTO_NAME_RE.test(r.name) && AUTO_NAME_RE.test(t.name))) out.push("name " + JSON.stringify(t.name) + " (ref " + JSON.stringify(r.name) + ")");
      keys.forEach(k => {
        if (a[k] === b[k]) return;
        out.push(k + " " + (b[k] === undefined ? "none" : b[k]) + " (ref " + (a[k] === undefined ? "none" : a[k]) + ")");
      });
      if (out.length) {
        diffs += out.length; lines.push("  " + (path || ".") + " #" + t.id + ": " + out.join("; "));
        // a rename or another variant alone needs no values to copy
        if (out.some(x => !/^(name|component) /.test(x))) refNodes.push({ node: r, path: path || "" });
      }
      if (a.type !== b.type || level >= maxDepth) return;
      // Another variant brings its own insides: the variant line is the fix,
      // its children would only add noise (session 87bd6b0a: 23 lines per copy).
      if (a.type === "INSTANCE" && a.component !== b.component) return;
      const m = matchChildren(compareKids(r), compareKids(t));
      const counts = {};
      const label = c => {
        const k = c.name;
        counts[k] = (counts[k] || 0) + 1;
        return (path ? path + "/" : "") + c.name + (counts[k] > 1 ? "[" + counts[k] + "]" : "");
      };
      // A target that wraps reference children in an extra frame (session
      // 87bd6b0a: rows of TEXTs inside "Frame 2131329286") is one fix — unwrap —
      // not a "missing" line per text plus an "extra" line per frame.
      let missing = m.missing;
      const wrapped = [];
      m.extra.slice().forEach(tc => {
        if (!missing.length || !compareKids(tc).length) return;
        const w = matchChildren(missing, compareKids(tc));
        if (!w.pairs.length) return;
        wrapped.push([tc, w.pairs]);
        missing = w.missing;
        m.extra.splice(m.extra.indexOf(tc), 1);
      });
      m.pairs.forEach(([rc, tc]) => visit(rc, tc, label(rc), level + 1));
      wrapped.forEach(([tc, pairs]) => {
        diffs++;
        lines.push("  " + (path ? path + "/" : "") + tc.name + " #" + tc.id + ": wrapper not in ref (" + tc.type + ") — ref holds " + pairs.map(p => JSON.stringify(p[0].name)).join(", ") + " directly");
        pairs.forEach(([rc, wc]) => visit(rc, wc, label(rc), level + 1));
      });
      // The reference's own line, so the fix needs no extra read of it.
      missing.forEach(rc => { diffs++; lines.push("  " + label(rc) + ": missing in target (ref " + refLine(rc) + ")"); });
      m.extra.forEach(tc => { diffs++; lines.push("  " + (path ? path + "/" : "") + tc.name + " #" + tc.id + ": extra in target (" + tc.type + ")"); });
    };
    visit(ref, tgt, "", 0);
    if (lines.length >= maxLines) lines.push("  … stopped at " + maxLines + " lines");
    blocks.push("#" + tgt.id + " " + JSON.stringify(tgt.name) + " vs ref #" + ref.id + ": " + (diffs ? diffs + " diffs" : "identical"));
    lines.forEach(l => blocks.push(l));
  });
  if (!o.refSink) refSpecLines(refNodes).forEach(l => blocks.push(l));
  return blocks.join("\n");
}

// ---------------------------------------------------------------------------
// bridge.like(refs, roots) — "where else is this thing, and how does each copy
// differ". Session 87bd6b0a ("redo the dropdowns like these references") spent
// ~34 figma_inspect calls only pairing references with their copies on three
// breakpoints, and ~14 more on a nested instance's variant. This finds the
// copies and compares them in one read.
// Copy of an INSTANCE = an instance of the same component set (or component);
// of anything else = same type and name, or — for auto names / renamed copies —
// the same child names. roots: node ids (default: the reference's top section).
// ---------------------------------------------------------------------------
function componentRootOf(n) {
  let main = null;
  try { main = n.mainComponent; } catch (e) {}
  if (!main) return null;
  return main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main;
}

function childNameSet(n) {
  const s = new Set();
  const walk = (x, d) => compareKids(x).forEach(c => {
    if (!AUTO_NAME_RE.test(c.name)) s.add(c.type + "\u0000" + c.name);
    if (d < 2) walk(c, d + 1);
  });
  walk(n, 1);
  return s;
}

function isInside(n, anc) {
  for (let cur = n; cur; cur = cur.parent) if (cur === anc) return true;
  return false;
}

function topSectionOf(n) {
  let best = null;
  for (let cur = n.parent; cur && cur.type !== "PAGE" && cur.type !== "DOCUMENT"; cur = cur.parent) {
    if (cur.type === "SECTION") best = cur;
  }
  return best || figma.currentPage;
}

// The screen a node sits on: its outermost non-section ancestor right under a
// SECTION or the page (breakpoint frames live in sections).
function screenOf(n) {
  for (let cur = n.parent; cur && cur.parent; cur = cur.parent) {
    const up = cur.parent.type;
    if (cur.type !== "SECTION" && (up === "SECTION" || up === "PAGE" || up === "DOCUMENT")) return cur;
  }
  return null;
}

function findCopies(ref, roots, limit) {
  const seen = new Set();
  const found = [];
  const add = n => { if (!seen.has(n.id) && !isInside(n, ref) && !isInside(ref, n)) { seen.add(n.id); found.push(n); } };
  const comp = ref.type === "INSTANCE" ? componentRootOf(ref) : null;
  const named = !AUTO_NAME_RE.test(ref.name);
  // Hidden layers inside instances are skipped while scanning only: compare
  // below must still see them (a hidden inner "Dropdown" is a real difference).
  withSkipInvisible(() => roots.forEach(root => {
    if (comp) {
      scanNodes(root, ["INSTANCE"], n => { const c = componentRootOf(n); return !!c && c.id === comp.id; }).forEach(add);
    } else if (named) {
      scanNodes(root, [ref.type], n => n.name === ref.name).forEach(add);
    }
  }));
  if (!found.length && !comp) {
    // Renamed or auto-named copies: same type, at least half the child names shared.
    const want = childNameSet(ref);
    if (want.size) {
      withSkipInvisible(() => roots.forEach(root => scanNodes(root, [ref.type], n => {
        if (!("children" in n) || !n.children.length) return false;
        const got = childNameSet(n);
        let common = 0;
        want.forEach(k => { if (got.has(k)) common++; });
        return common / Math.max(want.size, got.size) >= 0.5;
      }).forEach(add)));
    }
  }
  const copies = found.slice(0, limit);
  copies.total = found.length;
  return copies;
}

function likeNodes(refList, rootList, opts) {
  const o = opts || {};
  const limit = Number.isFinite(o.limit) ? o.limit : 30;
  const refs = (Array.isArray(refList) ? refList : String(refList).split(",")).map(r => String(r).trim()).filter(Boolean);
  const out = [];
  refs.forEach(refId => {
    const ref = readNode(refId);
    if (!ref) { out.push("MISSING reference " + refId); return; }
    const roots = (rootList && rootList.length ? rootList : [topSectionOf(ref)]).map(readNode).filter(Boolean);
    const copies = findCopies(ref, roots, limit);
    const comp = ref.type === "INSTANCE" ? componentRootOf(ref) : null;
    // Screen names share a long prefix ("Catalog / Filters / … / 1440"):
    // say it once in the header, keep only the rest per copy.
    const screens = copies.map(screenOf);
    const names = screens.filter(Boolean).map(x => x.name);
    let prefix = names.length > 1 ? names.reduce((p, n) => { let k = 0; while (k < p.length && p[k] === n[k]) k++; return p.slice(0, k); }) : "";
    prefix = prefix.slice(0, prefix.lastIndexOf(" / ") + 3);
    const where = k => screens[k] ? " " + JSON.stringify(screens[k].name.slice(prefix.length)) : "";
    out.push("like " + describeNodeLine(ref).replace(/ @\S+/, "") + ": " + copies.length + (copies.total > copies.length ? " of " + copies.total : "") + " cop" + (copies.length === 1 && !(copies.total > 1) ? "y" : "ies") +
      " (" + (comp ? "instances of " + JSON.stringify(comp.name) : "same name/children") + ")" +
      (prefix ? " on screens " + JSON.stringify(prefix + "…") : "") + " under " +
      roots.map(r => JSON.stringify(r.name) + " #" + r.id).join(", "));
    // One group per distinct diff set (ids aside): a fix that repeats on every
    // breakpoint is printed once, with the copies it applies to.
    const groups = [];
    const byKey = {};
    const refSink = [];
    const co = Object.assign({}, o, { refSink });
    copies.forEach((c, k) => {
      const lines = compareNodes(ref, [c], co).split("\n");
      const same = /: identical$/.test(lines[0]);
      const body = same ? [] : lines.slice(1);
      const key = same ? "=" : body.map(l => l.replace(/ #[^\s:]+/g, "")).join("\n");
      if (!byKey[key]) { byKey[key] = { same, head: lines[0].replace(/^.*: /, ""), body, ids: [] }; groups.push(byKey[key]); }
      byKey[key].ids.push("#" + c.id + where(k));
    });
    groups.sort((a, b) => (a.same ? 1 : 0) - (b.same ? 1 : 0));
    groups.forEach(g => {
      const n = g.ids.length + " cop" + (g.ids.length === 1 ? "y" : "ies");
      if (g.same) { out.push(n + " identical: " + g.ids.join(", ")); return; }
      out.push(n + " — " + g.head + (g.ids.length > 1 ? " (ids below: " + g.ids[0].split(" ")[0] + ")" : "") + ": " + g.ids.join(", "));
      g.body.forEach(l => out.push(l));
    });
    refSpecLines(refSink).forEach(l => out.push(l));
  });
  return out.join("\n");
}

// Runs fn with figma.skipInvisibleInstanceChildren = true and puts the previous
// value back in `finally`. NEVER left on globally: agents legitimately toggle
// hidden layers inside instances, and those would vanish from every later read.
function withSkipInvisible(fn) {
  const canSkip = typeof figma.skipInvisibleInstanceChildren === "boolean";
  const prev = canSkip ? figma.skipInvisibleInstanceChildren : undefined;
  try {
    if (canSkip) figma.skipInvisibleInstanceChildren = true;
    return fn();
  } finally {
    if (canSkip) {
      try { figma.skipInvisibleInstanceChildren = prev; } catch (e) {}
    }
  }
}

// All descendants of `root` (never root itself) of the given types (or every
// node when types is empty), narrowed by pred. Uses findAllWithCriteria — much
// faster than findAll on big files — when the method exists.
function scanNodes(root, types, pred) {
  if (!root || typeof root.findAll !== "function") return [];
  const typed = types && types.length ? types : null;
  const ok = n => (!typed || typed.indexOf(n.type) !== -1) && (!pred || pred(n));
  if (typed && typeof root.findAllWithCriteria === "function") {
    return root.findAllWithCriteria({ types: typed }).filter(ok);
  }
  return root.findAll(ok);
}

// The top-level frame/section (direct child of the page) that holds `n`.
function topContainerOf(n) {
  let cur = n;
  while (cur && cur.parent && cur.parent.type !== "PAGE" && cur.parent.type !== "DOCUMENT") cur = cur.parent;
  return cur;
}

// Search under a root (default: current page). query: substring
// (case-insensitive) or RegExp. opts: root, type (string or array), limit (20),
// text (true = match TEXT `characters` instead of layer names).
function findNodes(query, opts) {
  const o = opts || {};
  const root = o.root ? readNode(o.root) : figma.currentPage;
  if (!root) throw new Error("bridge.find: root " + o.root + " does not exist");
  const textMode = o.text === true;
  const types = textMode ? ["TEXT"] : (o.type ? (Array.isArray(o.type) ? o.type : [o.type]) : null);
  const limit = Number.isFinite(o.limit) ? o.limit : 20;
  const test = query instanceof RegExp
    ? (s) => { query.lastIndex = 0; return query.test(s); }
    : (s) => String(s).toLowerCase().indexOf(String(query == null ? "" : query).toLowerCase()) !== -1;
  // Page-wide searches skip invisible instance children (the slow part on big
  // files); a scoped search (root given) still sees hidden layers inside
  // instances, which agents look up to toggle them on.
  const scan = () => scanNodes(root, types, n => (textMode ? test(String(n.characters == null ? "" : n.characters)) : test(n.name)));
  const matches = root.type === "PAGE" ? withSkipInvisible(scan) : scan();
  const out = matches.slice(0, limit).map(n => {
    if (!textMode) return { id: n.id, name: n.name, type: n.type };
    const top = topContainerOf(n);
    return {
      id: n.id, name: n.name, type: n.type,
      text: String(n.characters || "").slice(0, 40),
      frame: top ? top.name + " #" + top.id : null,
      // the layer the text sits in (a button frame to click, a row to edit), unless that is the screen itself
      parent: n.parent && n.parent !== top ? n.parent.type + " " + JSON.stringify(n.parent.name) + " #" + n.parent.id : null
    };
  });
  if (matches.length > limit) out.push("… +" + (matches.length - limit) + " more (" + matches.length + " total) — narrow with root/type/limit");
  return out;
}

function checkEquals(want, got, tolerance) {
  if (want instanceof RegExp) return typeof got === "string" && want.test(got);
  if (typeof want === "number" && typeof got === "number") return Math.abs(want - got) <= tolerance;
  if (typeof want === "string" && typeof got === "string" && /^#[0-9a-f]{6}/i.test(want)) {
    return got.toUpperCase().indexOf(want.toUpperCase()) === 0;
  }
  if (Array.isArray(want)) {
    return Array.isArray(got) && want.length === got.length && want.every((w, i) => checkEquals(w, got[i], tolerance));
  }
  if (want && typeof want === "object") {
    return !!got && typeof got === "object" && Object.keys(want).every(k => checkEquals(want[k], got[k], tolerance));
  }
  return want === got;
}

// Declarative verification. specs: { "12:3": { width: 320, fill: "#FFFFFF",
// text: /Submit/ }, ... } or [{ id: "12:3", width: 320 }, ...]. Returns
// { pass, fail: [{ id, key, want, got }], missing: [ids] } — `fail` and
// `missing` are empty when everything matches. opts.tolerance (0.5) for numbers.
function checkNodes(specs, opts) {
  const tolerance = opts && Number.isFinite(opts.tolerance) ? opts.tolerance : 0.5;
  const list = Array.isArray(specs)
    ? specs
    : Object.keys(specs || {}).map(id => Object.assign({ id: id }, specs[id]));
  const result = { pass: 0, fail: [], missing: [] };
  list.forEach(spec => {
    const n = readNode(spec.id);
    if (!n) { result.missing.push(spec.id); return; }
    Object.keys(spec).forEach(key => {
      if (key === "id") return;
      let got;
      try { got = readProp(n, key); } catch (e) { got = "ERR: " + (e.message || e); }
      if (checkEquals(spec[key], got, tolerance)) result.pass++;
      else result.fail.push({ id: spec.id, key: key, want: spec[key] instanceof RegExp ? String(spec[key]) : spec[key], got: got });
    });
  });
  return result;
}

// Loads every distinct font a text node uses, once.
// The previous version walked a mixed-font node character by character and
// awaited loadFontAsync for each one: a 4000-character paragraph meant 4000
// sequential round-trips and the whole tool call timed out.
async function loadFontsForTextNode(textNode) {
  const wanted = [];
  const seen = new Set();

  const remember = (font) => {
    if (!font || !font.family) return;
    const id = font.family + "|" + font.style;
    if (seen.has(id)) return;
    seen.add(id);
    wanted.push(font);
  };

  if (textNode.fontName === figma.mixed) {
    if (typeof textNode.getStyledTextSegments === 'function') {
      for (const segment of textNode.getStyledTextSegments(['fontName'])) {
        remember(segment.fontName);
      }
    } else {
      // Fallback for older plugin API builds. getRangeFontName is synchronous
      // and cheap — it was the per-character *await* that made this quadratic,
      // so collecting first and awaiting the deduped set is enough.
      const len = textNode.characters.length;
      for (let i = 0; i < len; i++) {
        const font = textNode.getRangeFontName(i, i + 1);
        if (font !== figma.mixed) remember(font);
      }
    }
  } else {
    remember(textNode.fontName);
  }

  await Promise.all(wanted.map(font => ensureFont(font.family, font.style)));
}

// New text for a TEXT node without losing its styles. Plain `characters =`
// gives the whole text the style of one place (T6: "Oswald Medium" first word +
// "Oswald Light" tail became all one style in 12 of 12 runs; review 4.2.7 #51:
// a price "1 990 ₽" with 24px digits and a 16px grey sign became one size and
// colour). The old text's words carry their style; new word i takes the style
// of old word i (words beyond the old count take the last one), the whitespace
// before a word goes with that word: first word -> first style, tail from the
// first space -> the second style. Each mixed property goes the same way.
function textWords(text) {
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}

// fontName first: a range's size and letter spacing need its font set.
const TEXT_STYLE_FIELDS = [
  ["fontName", "setRangeFontName"],
  ["fontSize", "setRangeFontSize"],
  ["fills", "setRangeFills"],
  ["textDecoration", "setRangeTextDecoration"],
  ["letterSpacing", "setRangeLetterSpacing"]
];

// -> [{ field, setter, ranges: [{ start, end, value }] }] for every mixed field, or null.
function styleRangesForNewText(node, value) {
  if (typeof node.getStyledTextSegments !== "function") return null;
  const fields = TEXT_STYLE_FIELDS.filter(f => node[f[0]] === figma.mixed && typeof node[f[1]] === "function");
  if (!fields.length) return null;
  const segs = node.getStyledTextSegments(fields.map(f => f[0]));
  const oldWords = textWords(String(node.characters || ""));
  const newWords = textWords(value);
  if (!segs.length || !oldWords.length || !newWords.length) return null;
  const segAt = i => segs.find(x => i >= x.start && i < x.end) || segs[segs.length - 1];
  const wordSegs = oldWords.map(w => segAt(w.start));
  return fields.map(([field, setter]) => {
    const ranges = [];
    newWords.forEach((w, i) => {
      const start = i === 0 ? 0 : newWords[i - 1].end;
      const end = i === newWords.length - 1 ? value.length : w.end;
      const v = wordSegs[Math.min(i, wordSegs.length - 1)][field];
      const last = ranges[ranges.length - 1];
      if (last && JSON.stringify(last.value) === JSON.stringify(v) && last.end === start) last.end = end;
      else ranges.push({ start: start, end: end, value: v });
    });
    return { field, setter, ranges: ranges.filter(r => r.value !== undefined) };
  });
}

async function setTextKeepingFonts(node, value) {
  await loadFontsForTextNode(node);
  const styles = styleRangesForNewText(node, value);
  trackModification(node);
  node.characters = value;
  if (styles) styles.forEach(s => s.ranges.forEach(r => { if (r.end > r.start) node[s.setter](r.start, r.end, r.value); }));
}

// ==========================================================================
// Macros + context — one call instead of a hand-written recipe
// --------------------------------------------------------------------------
// setProps / setText / replaceWithInstance / shift / moveInto / fitSection are
// the operations agents kept re-deriving (and getting subtly wrong) inside
// figma_execute_code. Each snapshots the EXISTING nodes it changes through the
// same journal as bridge.snapshot, so figma_rollback can restore them.
// ==========================================================================
function macroNodes(refs, who) {
  return (Array.isArray(refs) ? refs : [refs]).map(ref => {
    const n = readNode(ref);
    if (!n) throw new Error("bridge." + who + ": node " + (typeof ref === "string" ? ref : String(ref)) + " does not exist");
    return n;
  });
}

function propBaseName(key) {
  return String(key).replace(/#\d+:\d+$/, "");
}

// The definitions live on the COMPONENT_SET for variants, on the component otherwise.
function propHolderOf(component) {
  if (!component) return null;
  return component.parent && component.parent.type === "COMPONENT_SET" ? component.parent : component;
}

function describeInstanceProps(inst) {
  const current = inst.componentProperties || {};
  let defs = null;
  try {
    const holder = propHolderOf(inst.mainComponent);
    defs = holder ? holder.componentPropertyDefinitions : null;
  } catch (e) {}
  return Object.keys(current).map(k => {
    const t = current[k].type;
    const d = defs && defs[k];
    const opts = t === "VARIANT" && d && Array.isArray(d.variantOptions) ? ": " + d.variantOptions.join("|") : "";
    return propBaseName(k) + " (" + t + opts + ")";
  }).join(", ");
}

// COMPONENT -> itself, COMPONENT_SET -> defaultVariant, INSTANCE -> mainComponent; ids resolved.
function resolveComponent(ref, who) {
  const n = readNode(ref);
  if (!n) throw new Error("bridge." + who + ": component " + (typeof ref === "string" ? ref : String(ref)) + " does not exist");
  if (n.type === "COMPONENT") return n;
  if (n.type === "COMPONENT_SET") {
    if (!n.defaultVariant) throw new Error("bridge." + who + ": component set \"" + n.name + "\" has no default variant");
    return n.defaultVariant;
  }
  if (n.type === "INSTANCE") {
    let main = null;
    try { main = n.mainComponent; } catch (e) {}
    if (!main) throw new Error("bridge." + who + ": instance \"" + n.name + "\" has no main component");
    return main;
  }
  throw new Error("bridge." + who + ": expected COMPONENT, COMPONENT_SET or INSTANCE, got " + n.type + " \"" + n.name + "\"");
}

function insideInstance(node) {
  for (let p = node.parent; p; p = p.parent) if (p.type === "INSTANCE") return p;
  return null;
}

function hasAutoLayout(n) {
  return !!n && "layoutMode" in n && !!n.layoutMode && n.layoutMode !== "NONE";
}

function widthFrequencies(nodes, types, limit) {
  const freq = new Map();
  nodes.forEach(n => {
    if (!n || types.indexOf(n.type) === -1 || typeof n.width !== "number") return;
    const w = readRound(n.width);
    freq.set(w, (freq.get(w) || 0) + 1);
  });
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, limit)
    .map(e => ({ w: e[0], n: e[1] }));
}

function nodeRef(n) {
  return n.type + " " + JSON.stringify(n.name) + " #" + n.id;
}

// Component sets (or plain components) whose instances live inside `node`, most
// used first: { set: "name #id", used, props: { Status: [options] | "BOOLEAN" | ... } }.
function usedComponentSets(node, limit) {
  const insts = [];
  if (node.type === "INSTANCE") insts.push(node);
  withSkipInvisible(() => { scanNodes(node, ["INSTANCE"]).forEach(i => insts.push(i)); });
  const groups = new Map();
  insts.forEach(inst => {
    let main = null;
    try { main = inst.mainComponent; } catch (e) {}
    const holder = propHolderOf(main);
    if (!holder) return;
    const g = groups.get(holder.id) || { holder: holder, used: 0 };
    g.used++;
    groups.set(holder.id, g);
  });
  return Array.from(groups.values())
    .sort((a, b) => b.used - a.used)
    .slice(0, limit)
    .map(g => {
      const entry = { set: g.holder.name + " #" + g.holder.id, used: g.used };
      let defs = null;
      try { defs = g.holder.componentPropertyDefinitions; } catch (e) {}
      const props = {};
      Object.keys(defs || {}).slice(0, 10).forEach(k => {
        const d = defs[k];
        if (d.type === "VARIANT" && Array.isArray(d.variantOptions)) {
          props[propBaseName(k)] = d.variantOptions.length > 8 ? d.variantOptions.slice(0, 8).concat("…") : d.variantOptions.slice();
        } else {
          props[propBaseName(k)] = d.type;
        }
      });
      if (Object.keys(props).length) entry.props = props;
      return entry;
    });
}

// Layout context of one node, compact enough to read before every build step.
function contextOf(node, conventions) {
  const ancestors = [];
  let page = null;
  for (let p = node.parent; p && p.type !== "DOCUMENT"; p = p.parent) {
    ancestors.unshift(nodeRef(p));
    if (p.type === "PAGE") page = p;
  }
  if (!page) page = figma.currentPage;

  const FRAMES = ["FRAME", "COMPONENT"];
  const siblings = node.parent && node.parent.children
    ? widthFrequencies(node.parent.children.filter(c => c !== node), FRAMES, 6)
    : [];

  const top = (page.children || []).slice();
  const pool = top.slice();
  top.forEach(t => { if (t.type === "SECTION" && t.children) t.children.forEach(c => pool.push(c)); });

  const out = {
    node: { id: node.id, name: node.name, type: node.type, w: readRound(node.width), h: readRound(node.height) },
    ancestors: ancestors,
    siblings: siblings,
    pageWidths: widthFrequencies(pool, FRAMES, 6),
    components: usedComponentSets(node, 12),
    conventions: conventions === undefined ? null : conventions
  };
  return out;
}

function createBridgeApi() {
  const api = {};
  const ctx = { proxy: null };   // the object handed out; module sources get it too
  installBridgeStore(api, ctx);
  installBridgeMacros(api, ctx);
  installBridgePrototype(api, ctx);
  installBridgeReads(api, ctx);

  // Reading a helper that does not exist used to yield undefined and a cryptic
  // "bridge.foo is not a function" one line later. Fail at the call instead,
  // naming what does exist. Symbols and probe keys used by promises/serializers
  // must stay undefined or awaiting/serializing the bridge would break.
  ctx.proxy = new Proxy(api, {
    get(target, key, receiver) {
      if (typeof key !== "string" || key in target || BRIDGE_PROBE_KEYS.indexOf(key) !== -1) {
        return Reflect.get(target, key, receiver);
      }
      return function () {
        throw new Error("bridge." + key + " does not exist. Available: " + Object.keys(target).sort().join(", "));
      };
    }
  });
  return ctx.proxy;
}

function installBridgeStore(api, ctx) {
  // --- ephemeral scratch: survives calls, dies on plugin reload ------------
  api.state = BRIDGE_STATE;

  // --- durable key/value stored inside the .fig document -------------------
  api.store = {
    set(key, value) {
      bridgeWrite("kv:" + key, JSON.stringify(value === undefined ? null : value));
      bridgeIndexAdd("kv", key);
      return value;
    },
    get(key, fallback) {
      const raw = bridgeRead("kv:" + key);
      if (!raw) return fallback;
      try { return JSON.parse(raw); } catch (e) { return fallback; }
    },
    remove(key) {
      bridgeWrite("kv:" + key, "");
      bridgeIndexRemove("kv", key);
    },
    keys() { return bridgeIndex("kv"); }
  };

  // --- reusable code modules ----------------------------------------------
  api.define = function (name, source) {
    const exported = bridgeCompile(name, source, ctx.proxy || api);   // fail fast before saving
    bridgeWrite("mod:" + name, source);
    bridgeIndexAdd("mod", name);
    return exported;
  };

  api.require = function (name) {
    if (BRIDGE_MODULES[name]) return BRIDGE_MODULES[name];
    const source = bridgeRead("mod:" + name);
    if (!source) {
      throw new Error(
        "Module \"" + name + "\" is not defined. Available: [" + api.list().join(", ") + "]. " +
        "Create it with bridge.define(\"" + name + "\", \"...source ending in module.exports = {...}...\")."
      );
    }
    return bridgeCompile(name, source, ctx.proxy || api);
  };

  api.list = function () {
    const saved = bridgeIndex("mod");
    Object.keys(BRIDGE_MODULES).forEach(n => { if (saved.indexOf(n) === -1) saved.push(n); });
    return saved;
  };

  api.source = function (name) { return bridgeRead("mod:" + name); };

  api.remove = function (name) {
    delete BRIDGE_MODULES[name];
    bridgeWrite("mod:" + name, "");
    bridgeIndexRemove("mod", name);
  };
}

function installBridgeMacros(api, ctx) {
  // --- platform workarounds ------------------------------------------------
  // figma.createComponentFromNode() can force every AutoLayout frame in the
  // subtree to FIXED sizing at whatever size it happened to have mid-convert.
  // Node ids change during conversion, so positions in the tree map them back.
  api.componentize = function (node) {
    const saved = [];
    (function walk(n, path) {
      if ("layoutMode" in n && n.layoutMode !== "NONE") {
        saved.push({ path: path.slice(), p: n.primaryAxisSizingMode, c: n.counterAxisSizingMode });
      }
      if ("children" in n) n.children.forEach((ch, i) => walk(ch, path.concat(i)));
    })(node, []);

    const comp = figma.createComponentFromNode(node);

    for (const s of saved) {
      let n = comp;
      for (let i = 0; i < s.path.length && n; i++) n = n.children ? n.children[s.path[i]] : null;
      if (!n || !("layoutMode" in n)) continue;
      if (s.p) n.primaryAxisSizingMode = s.p;
      if (s.c) n.counterAxisSizingMode = s.c;
    }
    if ("resize" in comp) comp.resize(comp.width, comp.height); // force relayout
    return comp;
  };

  // Figma forbids overriding relative-transform inside an INSTANCE. Fail with
  // the actual remedy instead of the raw platform error.
  // Auto Layout is worse: there the assignment is ignored without an error.
  api.setPosition = function (node, x, y) {
    assertMovable(node, x, y);
    trackModification(node);
    node.x = x; node.y = y;
    return node;
  };

  function assertMovable(node, x, y) {
    let p = node.parent;
    while (p) {
      if (p.type === "INSTANCE") {
        throw new Error(
          "Cannot set x/y on \"" + node.name + "\": it lives inside INSTANCE \"" + p.name +
          "\" and relative-transform cannot be overridden there. Position it through layout instead — " +
          "itemSpacing / primaryAxisAlignItems / counterAxisAlignItems on the parent AutoLayout, or " +
          "layoutPositioning = \"ABSOLUTE\" plus constraints set on the MASTER COMPONENT, not the instance."
        );
      }
      p = p.parent;
    }
    const moves = Math.abs(node.x - x) >= 0.01 || Math.abs(node.y - y) >= 0.01;
    if (moves && hasAutoLayout(node.parent) && node.layoutPositioning !== "ABSOLUTE") {
      throw new Error(
        "Cannot move \"" + node.name + "\": its parent \"" + node.parent.name + "\" places it (Auto Layout), and Figma ignores x/y there. " +
        "Change itemSpacing, padding or alignment of the parent, reorder with parent.insertChild(index, node), " +
        "or set node.layoutPositioning = \"ABSOLUTE\" first to take it out of the flow."
      );
    }
  }

  // --- write macros ---------------------------------------------------------
  // Set component properties by readable name: "Label" matches "Label#12:3"
  // (case-insensitive), INSTANCE_SWAP takes a component node or id.
  api.setProps = function (instance, props) {
    const inst = readNode(instance);
    if (!inst || inst.type !== "INSTANCE") {
      throw new Error("bridge.setProps: expected an INSTANCE, got " + (inst ? inst.type + " \"" + inst.name + "\"" : String(instance)));
    }
    const current = inst.componentProperties || {};
    const keys = Object.keys(current);
    const norm = s => propBaseName(s).trim().toLowerCase();
    const patch = {};
    Object.keys(props || {}).forEach(name => {
      let key = keys.indexOf(name) !== -1 ? name : null;
      if (!key) {
        const want = norm(name);
        key = keys.find(k => norm(k) === want) || null;
      }
      if (!key) {
        throw new Error(
          "bridge.setProps: instance \"" + inst.name + "\" has no property \"" + name + "\". Available: " +
          (describeInstanceProps(inst) || "none")
        );
      }
      let val = props[name];
      if (current[key].type === "INSTANCE_SWAP" && val !== null && val !== undefined) {
        try { val = resolveComponent(val, "setProps").id; } catch (e) { /* raw id of a not-yet-imported component */ }
      }
      patch[key] = val;
    });
    if (Object.keys(patch).length) {
      trackModification(inst);
      inst.setProperties(patch);
    }
    return inst;
  };

  // Sets text by layer id or exact layer name under root (or root itself).
  // Async: every font used by a node is loaded first. Nothing is written unless
  // every key resolved.
  api.setText = async function (root, map) {
    const r = macroNodes(root, "setText")[0];
    if (typeof map === "string") {
      if (r.type !== "TEXT") throw new Error("bridge.setText(node, \"string\"): \"" + r.name + "\" is a " + r.type + ", not a TEXT layer. For layers inside it: bridge.setText(root, { layerNameOrId: \"text\" })");
      map = { [r.id]: map };
    }
    const texts = (r.type === "TEXT" ? [r] : []).concat(scanNodes(r, ["TEXT"]));
    const plan = [];
    Object.keys(map || {}).forEach(key => {
      const id = key.replace(/-/g, ":");
      let hits = texts.filter(t => t.id === id);
      if (hits.length === 0) hits = texts.filter(t => t.name === key);
      if (hits.length === 0) {
        const names = texts.slice(0, 20).map(t => JSON.stringify(t.name) + " #" + t.id).join(", ");
        throw new Error(
          "bridge.setText: no TEXT layer \"" + key + "\" under \"" + r.name + "\". Text layers: " +
          (names || "none") + (texts.length > 20 ? ", … +" + (texts.length - 20) + " more" : "")
        );
      }
      hits.forEach(t => plan.push({ node: t, value: String(map[key]) }));
    });
    const set = [];
    for (const step of plan) {
      await setTextKeepingFonts(step.node, step.value);
      set.push(step.node.id);
    }
    return { set: set };
  };

  // Swap a placeholder for a real component instance in the same slot.
  api.replaceWithInstance = async function (target, component, opts) {
    const o = opts || {};
    const keepSize = o.keepSize === true;
    const remove = o.remove !== false;
    const t = macroNodes(target, "replaceWithInstance")[0];
    const host = insideInstance(t);
    if (host) {
      throw new Error(
        "bridge.replaceWithInstance: \"" + t.name + "\" lives inside INSTANCE \"" + host.name +
        "\" and cannot be replaced there. Edit the master component, or use bridge.setProps / bridge.setText on the instance."
      );
    }
    const parent = t.parent;
    if (!parent || typeof parent.insertChild !== "function") {
      throw new Error("bridge.replaceWithInstance: \"" + t.name + "\" has no parent that can hold an instance");
    }
    const inst = resolveComponent(component, "replaceWithInstance").createInstance();
    try {
      parent.insertChild(parent.children.indexOf(t), inst);
      const attempt = fn => { try { fn(); } catch (e) { /* property not applicable to this pair */ } };
      if (hasAutoLayout(parent)) {
        // FILL belongs to the slot; HUG and FIXED describe the sketch's own content, and
        // on the instance they would refit or freeze the component's size.
        ["layoutSizingHorizontal", "layoutSizingVertical", "layoutAlign", "layoutGrow", "layoutPositioning"].forEach(k => {
          if (!(k in t && k in inst)) return;
          if (/^layoutSizing/.test(k) && t[k] !== "FILL") return;
          attempt(() => { inst[k] = t[k]; });
        });
        if (t.layoutPositioning === "ABSOLUTE") attempt(() => { inst.x = t.x; inst.y = t.y; });
      } else {
        attempt(() => { inst.x = t.x; inst.y = t.y; });
      }
      if (keepSize) inst.resize(t.width, t.height);
      if (o.props) api.setProps(inst, o.props);
      if (o.text) await api.setText(inst, o.text);
    } catch (e) {
      try { inst.remove(); } catch (e2) {}
      throw e;
    }
    // Rollback can only delete the instance, not bring the original back: journal it when
    // nothing older is lost (the original stays, or this checkpoint created it).
    if (!remove || (activeCheckpoint && activeCheckpoint.created.includes(t.id))) recordCreated(inst);
    if (remove) t.remove();
    return inst;
  };

  // HTML -> Auto Layout frame in one call (T-077). The window lays the HTML out, html-map/html-build make the nodes.
  api.fromHtml = function (html, opts) {
    return htmlBridgeFromHtml(html, opts);
  };

  api.shift = function (nodesOrIds, opts) {
    const o = opts || {};
    const dx = Number(o.dx) || 0;
    const dy = Number(o.dy) || 0;
    const nodes = macroNodes(nodesOrIds, "shift");
    nodes.forEach(n => assertMovable(n, n.x + dx, n.y + dy)); // all of them first: no half-done move
    nodes.forEach(n => {
      trackModification(n);
      api.setPosition(n, n.x + dx, n.y + dy);
    });
    return nodes.length;
  };

  // Reparent into container. layout "none" keeps each node where it was on the
  // canvas; "row"/"column" lay them out one after another from `padding`.
  api.moveInto = function (nodesOrIds, container, opts) {
    const o = opts || {};
    const layout = o.layout || "none";
    const gap = Number.isFinite(o.gap) ? o.gap : 100;
    const padding = Number.isFinite(o.padding) ? o.padding : 0;
    if (["none", "row", "column"].indexOf(layout) === -1) {
      throw new Error("bridge.moveInto: layout must be \"none\", \"row\" or \"column\", got " + JSON.stringify(layout));
    }
    const nodes = macroNodes(nodesOrIds, "moveInto");
    const box = macroNodes(container, "moveInto")[0];
    if (typeof box.appendChild !== "function") throw new Error("bridge.moveInto: " + box.type + " \"" + box.name + "\" cannot hold children");
    const flow = hasAutoLayout(box);
    let cursor = padding;
    nodes.forEach(n => {
      trackModification(n, { place: true });
      const before = n.absoluteTransform;
      box.appendChild(n);
      if (flow) return;                       // AutoLayout places it itself
      if (layout === "none") {
        const after = n.absoluteTransform;
        if (before && after) {
          n.x += before[0][2] - after[0][2];
          n.y += before[1][2] - after[1][2];
        }
      } else if (layout === "row") {
        n.x = cursor; n.y = padding;
        cursor += n.width + gap;
      } else {
        n.x = padding; n.y = cursor;
        cursor += n.height + gap;
      }
    });
    return nodes.map(n => n.id);
  };

  // Size a SECTION/FRAME to its children's bbox + padding without moving anything
  // on the canvas: the container shifts, the children shift back.
  api.fitSection = function (section, opts) {
    const padding = opts && Number.isFinite(opts.padding) ? opts.padding : 100;
    const box = macroNodes(section, "fitSection")[0];
    if (["SECTION", "FRAME", "COMPONENT"].indexOf(box.type) === -1) {
      throw new Error("bridge.fitSection: expected SECTION or FRAME, got " + box.type + " \"" + box.name + "\"");
    }
    const kids = (box.children || []).slice();
    if (kids.length === 0) return box;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    kids.forEach(k => {
      minX = Math.min(minX, k.x); minY = Math.min(minY, k.y);
      maxX = Math.max(maxX, k.x + k.width); maxY = Math.max(maxY, k.y + k.height);
    });
    const shiftX = padding - minX;
    const shiftY = padding - minY;
    trackModification(box, { fit: true });
    kids.forEach(k => trackModification(k));
    if (shiftX !== 0 || shiftY !== 0) {
      box.x -= shiftX; box.y -= shiftY;
      kids.forEach(k => { k.x += shiftX; k.y += shiftY; });
    }
    const w = Math.max(1, maxX - minX + 2 * padding);
    const h = Math.max(1, maxY - minY + 2 * padding);
    // SECTION only has resizeWithoutConstraints; for a FRAME it is also the safe
    // choice (plain resize() would re-apply children's constraints and shift them).
    if (typeof box.resizeWithoutConstraints === "function") box.resizeWithoutConstraints(w, h);
    else box.resize(w, h);
    return box;
  };
}

function installBridgePrototype(api, ctx) {
  // --- prototype reactions -------------------------------------------------
  // Figma's reactions validator answers a wrong shape with a union error of
  // several KB. These build the one valid shape. Overlay look (position, dim,
  // click outside) lives on the overlay FRAME, never on the action, and the
  // Plugin API exposes it read-only.
  const REACTION_DIRECTIONAL = ["MOVE_IN", "MOVE_OUT", "PUSH", "SLIDE_IN", "SLIDE_OUT"];
  const REACTION_SIMPLE = ["DISSOLVE", "SMART_ANIMATE", "SCROLL_ANIMATE"];
  const REACTION_NAV = ["NAVIGATE", "SWAP", "OVERLAY", "SCROLL_TO", "CHANGE_TO"];
  const OVERLAY_POSITIONS = ["CENTER", "TOP_LEFT", "TOP_CENTER", "TOP_RIGHT", "BOTTOM_LEFT", "BOTTOM_CENTER", "BOTTOM_RIGHT", "MANUAL"];

  // null | "DISSOLVE" | "MOVE_IN/BOTTOM" | "PUSH/LEFT/0.4" | { type, direction, duration, easing } -> Transition | null
  function reactionTransition(t, who) {
    if (t === undefined || t === null || t === false || t === "INSTANT") return null;
    let o = t;
    if (typeof t === "string") {
      const parts = t.split("/");
      o = { type: parts[0].toUpperCase() };
      if (parts[1]) { if (isNaN(Number(parts[1]))) o.direction = parts[1].toUpperCase(); else o.duration = Number(parts[1]); }
      if (parts[2]) o.duration = Number(parts[2]);
    }
    const type = String(o.type || "").toUpperCase();
    const easing = o.easing ? (typeof o.easing === "string" ? { type: o.easing } : o.easing) : { type: "EASE_OUT" };
    const duration = Number.isFinite(o.duration) ? o.duration : 0.3;
    if (REACTION_DIRECTIONAL.indexOf(type) !== -1) {
      if (["LEFT", "RIGHT", "TOP", "BOTTOM"].indexOf(o.direction) === -1) {
        throw new Error("bridge." + who + ": transition " + type + " needs direction LEFT | RIGHT | TOP | BOTTOM, e.g. \"" + type + "/BOTTOM\"");
      }
      return { type: type, direction: o.direction, matchLayers: o.matchLayers === true, easing: easing, duration: duration };
    }
    if (REACTION_SIMPLE.indexOf(type) !== -1) return { type: type, easing: easing, duration: duration };
    throw new Error("bridge." + who + ": transition type \"" + o.type + "\" is not one of " + REACTION_DIRECTIONAL.concat(REACTION_SIMPLE).join(", ") + " (null = instant)");
  }

  function reactionTrigger(t, o, who) {
    const spec = typeof t === "string" ? { type: t } : (t || {});
    const type = String(spec.type || "ON_CLICK").toUpperCase();
    if (type === "AFTER_TIMEOUT") return { type: type, timeout: Number.isFinite(spec.timeout) ? spec.timeout : (Number.isFinite(o.timeout) ? o.timeout : 0.8) };
    if (["MOUSE_ENTER", "MOUSE_LEAVE", "MOUSE_UP", "MOUSE_DOWN"].indexOf(type) !== -1) return { type: type, delay: Number.isFinite(spec.delay) ? spec.delay : (Number.isFinite(o.delay) ? o.delay : 0) };
    if (type === "ON_KEY_DOWN") return { type: type, device: spec.device || "KEYBOARD", keyCodes: spec.keyCodes || o.keys || [] };
    if (["ON_CLICK", "ON_HOVER", "ON_PRESS", "ON_DRAG"].indexOf(type) === -1) {
      throw new Error("bridge." + who + ": trigger \"" + type + "\" is not one of ON_CLICK, ON_HOVER, ON_PRESS, ON_DRAG, AFTER_TIMEOUT, MOUSE_ENTER, MOUSE_LEAVE, MOUSE_UP, MOUSE_DOWN, ON_KEY_DOWN");
    }
    return { type: type };
  }

  // opts: trigger ("ON_CLICK"), to (id | node), nav ("NAVIGATE" | "SWAP" | "OVERLAY" | "SCROLL_TO" | "CHANGE_TO"),
  // transition, action ("BACK" | "CLOSE" | { type: "URL", url }), replace ("trigger" | "all" | "none").
  api.setReaction = async function (node, opts) {
    const o = opts || {};
    const n = macroNodes(node, "setReaction")[0];
    if (!Array.isArray(n.reactions)) throw new Error("bridge.setReaction: " + n.type + " \"" + n.name + "\" cannot have prototype reactions");
    const trigger = reactionTrigger(o.trigger, o, "setReaction");
    let action;
    if (o.action) {
      if (o.action === "BACK" || o.action === "CLOSE") action = { type: o.action };
      else if (o.action && o.action.type === "URL") action = { type: "URL", url: o.action.url, openInNewTab: o.action.openInNewTab !== false };
      else if (o.action && typeof o.action === "object") action = o.action;
      else throw new Error("bridge.setReaction: action must be \"BACK\", \"CLOSE\" or { type: \"URL\", url }; for a screen / overlay target use to + nav");
    } else {
      if (!o.to) throw new Error("bridge.setReaction: give `to` (target frame id or node) with nav, or `action`: \"BACK\" | \"CLOSE\"");
      const dest = macroNodes(o.to, "setReaction")[0];
      const nav = String(o.nav || "NAVIGATE").toUpperCase();
      if (REACTION_NAV.indexOf(nav) === -1) throw new Error("bridge.setReaction: nav \"" + o.nav + "\" is not one of " + REACTION_NAV.join(", "));
      action = { type: "NODE", destinationId: dest.id, navigation: nav, transition: reactionTransition(o.transition, "setReaction"), resetVideoPosition: false };
    }
    const keep = o.replace === "all" ? [] : (o.replace === "none" ? n.reactions.slice() : n.reactions.filter(r => !(r && r.trigger && r.trigger.type === trigger.type)));
    trackModification(n);
    const next = keep.concat([{ trigger: trigger, actions: [action] }]);
    if (typeof n.setReactionsAsync === "function") await n.setReactionsAsync(next); else n.reactions = next;
    return "#" + n.id + " " + trigger.type + " → " + (action.type === "NODE" ? action.navigation + " #" + action.destinationId : action.type);
  };

  // Overlay = a reaction on `node` plus the overlay look on the overlay FRAME.
  // opts: trigger, position (OVERLAY_POSITIONS, default CENTER), dim (true | alpha 0..1 | "#000000@0.4" | false),
  // closeOnOutside (true), transition (default: slides in from the nearest edge, DISSOLVE for CENTER).
  api.openOverlay = async function (node, overlay, opts) {
    const o = opts || {};
    const target = macroNodes(overlay, "openOverlay")[0];
    const trig = macroNodes(node, "openOverlay")[0];
    if (!("overlayPositionType" in target)) {
      throw new Error("bridge.openOverlay: " + target.type + " \"" + target.name + "\" cannot be an overlay: use a top-level FRAME");
    }
    const position = String(o.position || "CENTER").toUpperCase();
    if (OVERLAY_POSITIONS.indexOf(position) === -1) throw new Error("bridge.openOverlay: position must be one of " + OVERLAY_POSITIONS.join(", "));
    let bg = { type: "NONE" };
    if (o.dim !== undefined && o.dim !== false && o.dim !== null) {
      let color = { r: 0, g: 0, b: 0, a: 0.4 };
      if (typeof o.dim === "number") color.a = o.dim;
      else if (typeof o.dim === "string") {
        const m = /^#?([0-9a-f]{6})(?:@([\d.]+))?$/i.exec(o.dim.trim());
        if (!m) throw new Error("bridge.openOverlay: dim must be true, an alpha 0..1, or \"#000000@0.4\"");
        color = { r: parseInt(m[1].slice(0, 2), 16) / 255, g: parseInt(m[1].slice(2, 4), 16) / 255, b: parseInt(m[1].slice(4, 6), 16) / 255, a: m[2] ? Number(m[2]) : 1 };
      }
      bg = { type: "SOLID_COLOR", color: color };
    }
    let transition = o.transition;
    if (transition === undefined) transition = position.indexOf("BOTTOM") === 0 ? "MOVE_IN/BOTTOM" : position.indexOf("TOP") === 0 ? "MOVE_IN/TOP" : "DISSOLVE";
    const res = await api.setReaction(node, { trigger: o.trigger, to: target, nav: "OVERLAY", transition: transition, replace: o.replace });
    // The overlay look lives on the FRAME and the Plugin API exposes it read-only
    // ("no setter for property", bench T3 15.10): the link is set, the look is a
    // manual step for the user. Say so in the result instead of throwing, so the
    // agent reports it rather than probing the API for a setter.
    const want = { overlayPositionType: position, overlayBackground: bg, overlayBackgroundInteraction: o.closeOnOutside === false ? "NONE" : "CLOSE_ON_CLICK_OUTSIDE" };
    const manual = [];
    trackModification(target);
    for (const k of Object.keys(want)) {
      if (JSON.stringify(target[k]) === JSON.stringify(want[k])) continue;
      try { target[k] = want[k]; } catch (e) { manual.push(k); continue; }
      if (JSON.stringify(target[k]) !== JSON.stringify(want[k])) manual.push(k);
    }
    const look = position + ", dim " + (bg.type === "NONE" ? "none" : readHex(bg.color, bg.color.a)) + ", click outside " + (want.overlayBackgroundInteraction === "NONE" ? "does nothing" : "closes");
    // The server builds `done` and its overlay registry from this, not from the
    // script's text or the order of `modified` (review 4.2.7 #45 #46).
    if (activeCheckpoint) (activeCheckpoint.overlays = activeCheckpoint.overlays || []).push({ trigger: trig.id, overlay: target.id, manual: manual.length > 0 });
    if (!manual.length) return res + " (" + look + ")";
    return res + ". MANUAL STEP for the user: the Plugin API cannot set the overlay look (read-only), so in Figma select frame \"" + target.name +
      "\" > Prototype panel > Overlay and set: " + look + ". Do not search for another way; tell the user.";
  };

  // CLOSE action on `node` (a close button / scrim inside an overlay).
  api.closeOverlay = async function (node, opts) {
    const o = opts || {};
    return api.setReaction(node, { trigger: o.trigger, action: "CLOSE", replace: o.replace });
  };
}

function installBridgeReads(api, ctx) {
  // --- cheap reads: facts as short text / flat maps instead of raw dumps ----
  api.summarize = function (refs, opts) { return summarizeNodes(refs, opts); };
  api.inspect = function (refs, props) { return inspectNodes(refs, props); };
  api.find = function (query, opts) { return findNodes(query, opts); };
  api.check = function (specs, opts) { return checkNodes(specs, opts); };
  api.compare = function (ref, targets, opts) { return compareNodes(ref, targets, opts); };
  api.like = function (refs, roots, opts) { return likeNodes(refs, roots, opts); };
  api.hex = function (color, opacity) { return readHex(color, opacity); };
  api.context = function (ref) {
    const n = readNode(ref);
    if (!n) throw new Error("bridge.context: node " + ref + " does not exist");
    return contextOf(n, api.store.get("conventions", null));
  };

  // --- self-description, so an agent can ask instead of guessing -----------
  api.info = function () {
    return {
      executionModel:
        "Each figma_execute_code call runs as a fresh async function body. Top-level " +
        "const/let/var/function declarations do NOT survive into the next call. " +
        "Top-level await and return are supported; import/export are not.",
      evalWarning:
        "eval() is a bound function in the Figma sandbox, so every eval is an INDIRECT eval: " +
        "it cannot read the caller's locals and its declarations vanish. Never build helpers " +
        "with eval — use bridge.define / bridge.require.",
      persistence: {
        "bridge.state": "in-memory object, survives calls, cleared on plugin reload",
        "bridge.store": "JSON key/value inside the .fig document, survives everything. Key \"conventions\": breakpoints, working section, grid steps — write it once, bridge.context() returns it",
        "bridge.define/require": "reusable code modules stored in the document",
        "globalThis": "shared and persists between calls, but prefer bridge.state"
      },
      checkpoints:
        "bridge.checkpoint(label) opens a rollback journal; every figma.create*(), node.clone() and " +
        "createInstance() call made while it is open is recorded automatically, and so is an existing node before " +
        "node.prop = value, node.resize(), setProperties(), appendChild(node) and the like. bridge.snapshot(node) is only " +
        "needed before node[key] = value or Object.assign(node, ...). cp.commit() closes it; bridge.rollback(id | \"last\") undoes creations and " +
        "restores the edited nodes. Deletions are never recoverable. The journal lives in " +
        "memory only — it is cleared when the plugin reloads.",
      cheapReads: {
        "bridge.summarize(idOrNode | ids, { depth: 2, maxChildren: 15, text: 40, view })":
          "indented outline, one line per node: TYPE \"name\" #id WxH @x,y [V gap8 pad16 fill/hug a:start/center] size:fill/hug abs fill:#FFF stroke:#E8EAF0/0,1,1,1 r0,0,3,3 shadow:0,4/20 #000@0.1 font \"text…\" (non-defaults only; children:N = more below the depth); view:\"map\" = only TYPE \"name\" #id WxH @x,y children:N (cheapest page overview); view:\"table\" = per table: columns (header, width, sizing, cell contents) + row/cell ids; view:\"flow\" = prototype links under the ids: screen, source, trigger, action, target, transition + the overlay settings of overlay targets",
        "bridge.context(idOrNode)":
          "{ node, ancestors, siblings: [{w,n}], pageWidths: top-6 frame widths (breakpoints), components: [{ set, used, props }] used inside the node, conventions } — read this before building next to existing design",
        "bridge.inspect(ids, [props])":
          "{ id: { prop: value } | \"MISSING\" }; props also accept fill, stroke, text, font, layout, padding, parent, children, main, variant, props, absolute, reactions (prototype links as short strings), connector ({ start, end } ids)",
        "bridge.find(query | RegExp, { root, type, limit: 20, text })": "[{ id, name, type }] by name under root (default: current page); text:true searches TEXT characters and returns [{ id, name, type, text, frame }]",
        "bridge.compare(refId, targetIds, { depth: 8 })":
          "text diff of each target against the reference, children matched by name: layout, align, sizing, fill, stroke (+per-side weights), radius, effects, clip, font, component/variant; geometry and text content are skipped. \"identical\" when done — use it to verify a \"make these like that one\" change",
        "bridge.like(refIds, rootIds, { limit: 30 })":
          "finds every copy of each reference under rootIds (default: the reference's top section) — instances of the same component set, or same type+name, or same child names — and compares each with it: per copy its frame and diffs, repeated diff sets collapsed, identical copies on one line",
        "bridge.check(specs, { tolerance: 0.5 })":
          "specs { id: { width: 320, fill: \"#FFFFFF\", text: /Submit/, layout: \"V gap8 pad16\" } } -> { pass, fail: [{ id, key, want, got }], missing }",
        "bridge.state.lastResult": "full value of the previous call's return, even when the server shrank what you saw"
      },
      macros: {
        "bridge.setProps(instance, { Name: value })": "sets component properties by readable name (\"Label\" matches \"Label#12:3\", case-insensitive); INSTANCE_SWAP takes a component node or id; unknown name -> error listing the real properties and variants; returns the instance",
        "await bridge.setText(root, { layerNameOrId: \"text\" })": "loads every font of the node, sets characters on TEXT layers found by id or exact name under root; unknown layer -> error listing text layers; returns { set: [ids] }. Use it to replace text instead of `characters =`: it KEEPS font styles by words - font, size, colour, decoration, letter spacing (first word keeps its style, the tail from the first space keeps its own; with more styles word by word, extra words take the last). Also bridge.setText(textNodeOrId, \"new text\") for one TEXT node",
        "await bridge.replaceWithInstance(target, component, { props, text, keepSize: false, remove: true })": "puts an instance of COMPONENT / COMPONENT_SET (default variant) / INSTANCE / id into target's slot (same index and position; in AutoLayout FILL carries over, otherwise the component keeps its own size; keepSize: true = target's size), applies props/text, removes target; returns the instance",
        "await bridge.fromHtml(html, { width: 1440, widths: [1440, 390], height: 900, parent, name, x, y })": "builds a screen from one HTML string (flex -> Auto Layout, text, fills, borders, shadows, svg); the plugin window must be open; returns { roots: [{ id, w, h }], layers, auto_layout, absolute_fallback, boxes_within_1px, warnings }. Prefer the figma_html tool",
        "bridge.shift(nodesOrIds, { dx: 0, dy: 0 })": "moves nodes by an offset; returns the count",
        "bridge.moveInto(nodesOrIds, container, { layout: \"none\" | \"row\" | \"column\", gap: 100, padding: 0 })": "reparents nodes; none keeps their canvas position, row/column lays them out; returns ids",
        "bridge.fitSection(section, { padding: 100 })": "resizes a SECTION/FRAME to its children's bbox + padding, children keep their canvas position; returns the section",
        "await bridge.setReaction(node, { trigger: 'ON_CLICK', to: frameId, nav: 'NAVIGATE', transition: 'MOVE_IN/LEFT' })": "adds one prototype link (replaces a reaction with the same trigger; replace: 'all' | 'none'); action: 'BACK' | 'CLOSE' | { type: 'URL', url } instead of to/nav; transition null = instant, 'DISSOLVE', 'SMART_ANIMATE', 'PUSH/LEFT/0.4' or { type, direction, duration, easing }; returns a summary line",
        "await bridge.openOverlay(node, overlayFrame, { position: 'BOTTOM_CENTER', dim: 0.4, closeOnOutside: true })": "link that opens overlayFrame over the screen; transition defaults to sliding in from the edge. The overlay look (position, dim, click outside) is READ-ONLY in the Plugin API: the result says which part is a MANUAL STEP for the user (Prototype panel) - report it, do not probe the API",
        "await bridge.closeOverlay(node)": "CLOSE action on a node inside an overlay",
        "bridge.componentize(node)": "figma.createComponentFromNode that keeps AutoLayout sizing and resize behaviour; use it instead of createComponentFromNode",
        "note": "existing nodes these change are snapshotted into the open checkpoint; an unknown bridge.<name> throws with the list of real helpers"
      },
      reactions: {
        read: "figma_inspect { node_ids: [section or screens], view: 'flow' } = every prototype link (source, trigger, action, target, transition) + overlay settings, one call. Never findAll over the page for reactions.",
        write: "bridge.setReaction / openOverlay / closeOverlay build the valid shape. Raw form: node.reactions = [{ trigger, actions: [action] }] (setReactionsAsync in dynamic-page files); the key is `actions` (array), legacy `action` is read-only.",
        trigger: "{ type: 'ON_CLICK' | 'ON_HOVER' | 'ON_PRESS' | 'ON_DRAG' } | { type: 'AFTER_TIMEOUT', timeout: seconds } | { type: 'MOUSE_ENTER' | 'MOUSE_LEAVE' | 'MOUSE_UP' | 'MOUSE_DOWN', delay } | { type: 'ON_KEY_DOWN', device, keyCodes }",
        action: "{ type: 'NODE', destinationId, navigation: 'NAVIGATE' | 'SWAP' | 'OVERLAY' | 'SCROLL_TO' | 'CHANGE_TO', transition: Transition | null, resetVideoPosition: false } | { type: 'BACK' } | { type: 'CLOSE' } | { type: 'URL', url, openInNewTab } | { type: 'SET_VARIABLE', variableId, variableValue } | { type: 'SET_VARIABLE_MODE', ... } | { type: 'CONDITIONAL', conditionalBlocks }. NODE needs `transition` present (null = instant) and no other keys.",
        transition: "{ type: 'DISSOLVE' | 'SMART_ANIMATE' | 'SCROLL_ANIMATE', easing: { type: 'EASE_OUT' }, duration: 0.3 } | { type: 'MOVE_IN' | 'MOVE_OUT' | 'PUSH' | 'SLIDE_IN' | 'SLIDE_OUT', direction: 'LEFT' | 'RIGHT' | 'TOP' | 'BOTTOM', matchLayers: false, easing, duration } (duration in seconds)",
        overlayLook: "overlayPositionType ('CENTER' | 'TOP_LEFT' | 'TOP_CENTER' | 'TOP_RIGHT' | 'BOTTOM_LEFT' | 'BOTTOM_CENTER' | 'BOTTOM_RIGHT' | 'MANUAL'), overlayBackground ({ type: 'NONE' } | { type: 'SOLID_COLOR', color: { r, g, b, a } }), overlayBackgroundInteraction ('NONE' | 'CLOSE_ON_CLICK_OUTSIDE') are properties of the overlay FRAME (the navigation target), NOT keys of the action: putting them in the action fails with 'Unrecognized key(s)'."
      },
      injected: ["figma", "ensureFont", "bridge", "getFreePosition", "notify", "log", "progress"],
      modules: api.list(),
      storeKeys: api.store.keys(),
      checkpointCount: CHECKPOINTS.length,
      editorType: figma.editorType,
      pluginApiVersion: typeof figma.apiVersion !== "undefined" ? figma.apiVersion : "n/a"
    };
  };

  // ==========================================================================
  // Checkpoint Journal — best-effort undo for what an agent just did.
  // --------------------------------------------------------------------------
  // The Plugin API has no programmatic undo, so this journal tracks it by
  // construction instead of trying to snapshot the whole document (which would
  // be both slow and huge on a real file):
  //   - CREATED nodes are caught automatically: while a checkpoint is open, the
  //     `figma` reference handed to the sandbox is a thin Proxy that records the
  //     id of anything returned by figma.create*() / createNodeFromSvg() /
  //     createComponentFromNode(). node.clone() and component.createInstance() are
  //     recorded too, see clone-tracking.js. Rollback removes them.
  //   - MODIFIED nodes are snapshotted right before the script's first plain edit of
  //     each (node.x = ..., node.resize(...), box.appendChild(node)), see trackEdit().
  //     bridge.snapshot(node) does the same by hand, for the edits the rewrite cannot
  //     see: node[key] = ..., Object.assign(node, ...). Rollback restores the properties.
  //   - REMOVED nodes are never recoverable and are not tracked; there is
  //     nothing to roll back to.
  // This covers "the agent generated junk and I want it gone" and "the agent
  // reskinned an existing node and broke it" — the two cases that actually come
  // up — without pretending to be a full undo stack.
  // ==========================================================================
  api.checkpoint = function (label) {
    return beginCheckpoint(label);
  };

  api.rollback = function (id) {
    return rollbackCheckpoint(id);
  };

  api.checkpoints = function () {
    return CHECKPOINTS.map(cp => ({
      id: cp.id,
      label: cp.label,
      createdAt: cp.createdAt,
      created: cp.created.length,
      modified: cp.modified.length,
      committed: cp.committed,
      rolledBack: !!cp.rolledBack
    }));
  };

  api.snapshot = function (node) {
    return trackModification(node, { place: true });
  };
}

const BRIDGE_PROBE_KEYS = ["then", "toJSON", "constructor", "prototype", "$$typeof", "asymmetricMatch", "nodeType"];

// Rewrites raw sandbox/platform errors into messages that tell an agent what
// to do differently.
const BRIDGE_ERROR_HINTS = [
  {
    test: /cannot be overridden in an instance|relative-transform/i,
    code: "INSTANCE_TRANSFORM_LOCKED",
    hint: "Children of an INSTANCE cannot have x/y (and other override-forbidden props) set directly. " +
          "Position via AutoLayout on the parent (itemSpacing, primaryAxisAlignItems, counterAxisAlignItems), " +
          "or edit the master COMPONENT instead of the instance. bridge.setPosition(node, x, y) checks this for you."
  },
  {
    test: /FONT_BAD_ARGS/,
    code: "FONT_BAD_ARGS",
    hint: "figma.loadFontAsync takes { family: string, style: string }; use await ensureFont(family, style)."
  },
  {
    test: /unloaded font|font.*(not loaded|must be loaded)|loadFontAsync/i,
    code: "FONT_NOT_LOADED",
    hint: "Load the font first: await ensureFont(family, style) before touching characters / fontName / fontSize."
  },
  {
    test: /over the .* MB limit|too large after encoding/i,
    code: "CAPTURE_TOO_LARGE",
    hint: "Pass capture_node_ids for a specific node instead of capturing everything, or lower \"scale\"."
  },
  {
    test: /await is only valid|Unexpected token|Unexpected identifier|Invalid or unexpected|Unexpected end of input/i,
    code: "SCRIPT_SYNTAX_ERROR",
    hint: "Your code is compiled as an async function body: top-level await and return are allowed, " +
          "import/export are not. Check for unbalanced braces or quotes in the code string."
  },
  {
    test: /removed node|does not exist|has been removed/i,
    code: "STALE_NODE_ID",
    hint: "The node was deleted or replaced — createComponentFromNode, flatten and boolean ops return NEW nodes " +
          "with new ids. Keep the returned reference or re-fetch with figma.getNodeById."
  },
  {
    test: /\bFILL can only be set/i,
    code: "FILL_BEFORE_APPEND",
    hint: "layoutSizingHorizontal / layoutSizingVertical = \"FILL\" works only on a child already inside an AutoLayout parent: " +
          "parent.appendChild(node) first, then set FILL. It also fails when the parent has layoutMode \"NONE\" or the node has " +
          "layoutPositioning \"ABSOLUTE\": there use resize() and constraints."
  },
  {
    test: /Unable to establish connection to Figma/i,
    code: "FIGMA_NETWORK",
    hint: "This is Figma failing to reach its own servers, not the Mokido bridge. Do not send the same script again in a row: " +
          "check with one cheap figma_inspect what was applied, then retry once in smaller steps. If the script sets reactions on layers inside an INSTANCE, " +
          "try them on the main component. If it repeats, ask the user to check that Figma is online."
  },
  {
    test: /in set_(width|height)|Cannot resize|fixed dimensions/i,
    code: "AUTOLAYOUT_HUG_RESIZE",
    hint: "AutoLayout frames ignore resize on axes set to AUTO (hug). Set primaryAxisSizingMode / " +
          "counterAxisSizingMode to \"FIXED\" before resizing, or resize the child that drives the layout."
  },
  {
    test: /pluginData|exceeds|too large/i,
    code: "PLUGINDATA_LIMIT",
    hint: "pluginData entries are capped around 100KB. bridge.store and bridge.define chunk automatically — " +
          "use them instead of raw figma.root.setPluginData for large payloads."
  },
  {
    // T-166: "cannot read property 'x' of undefined" was labelled SCOPE_LOST;
    // in the logs it was a missing node / child / field every time.
    test: /cannot read propert/i,
    code: "UNDEFINED_VALUE",
    hint: "A value used on this line is undefined or null - not a lost scope. Usually a node that is not there: " +
          "figma.getNodeByIdAsync returned null (wrong or deleted id; componentize / flatten give new ids), findOne / findChild " +
          "found nothing, children[i] is past the end, or a field the previous result (bridge.state.lastResult) does not have. " +
          "Check the id with figma_inspect, or guard it: if (!node) return 'missing ' + id."
  },
  {
    test: /(?:^|[\s'"(])[\w$]+(?:\.[\w$]+)+ is not a function|^(?:TypeError:\s*)?not a function/i,
    code: "NOT_A_FUNCTION",
    hint: "Something called on this line is not a function: a misspelled Figma API or bridge method (return bridge.info() lists the helpers), " +
          "a property used as a method, or a node that cannot hold children (appendChild on a TEXT). " +
          "Helpers from an earlier call don't survive either: each call is a fresh scope, keep them with bridge.define + bridge.require."
  },
  {
    test: /is not defined|is not a function/i,
    code: "SCOPE_LOST",
    hint: "Every call runs in a fresh scope, so helpers from a previous figma_execute_code call are gone, and " +
          "anything declared through eval() never existed at all. Persist reusable code with " +
          "bridge.define(\"kit\", \"...; module.exports = { helper }\") and reload it via bridge.require(\"kit\")."
  }
];

// A write hit an unloaded font after a load timed out: say which font, and
// forget it everywhere so a retry really calls loadFontAsync again.
function fontTimeoutError(message) {
  const names = [];
  for (const [key, font] of FONT_TIMEOUTS) {
    names.push(font.family + " " + font.style);
    LOADED_FONTS.delete(key);
    if (BRIDGE_STATE.__fontsLoaded) { delete BRIDGE_STATE.__fontsLoaded[key]; delete BRIDGE_STATE.__fontsLoaded["e|" + key]; }
  }
  FONT_TIMEOUTS.clear();
  return {
    message,
    code: "FONT_LOAD_TIMEOUT",
    hint: "Loading the font \"" + names.join("\", \"") + "\" did not finish in 5 s: the font is most likely not installed on this machine, or Figma is in the background. " +
          "Ask the user to bring Figma to the front and run it again, or use another font."
  };
}

function enrichBridgeError(err) {
  // [$_p] of clone-tracking.js, read from null or undefined.
  const message = ((err && err.message) ? err.message : String(err)).replace(/'?Symbol\(edit\)'?/, "the property or method used on this line");
  if (typeof FONT_TIMEOUTS !== "undefined" && FONT_TIMEOUTS.size && /unloaded font|font.*(not loaded|must be loaded)/i.test(message)) return fontTimeoutError(message);
  for (const rule of BRIDGE_ERROR_HINTS) {
    if (rule.test.test(message)) return { message, hint: rule.hint, code: rule.code };
  }
  return { message, hint: null, code: null };
}

// --- error line numbers -----------------------------------------------------
// The agent's code runs as `new AsyncFunction(...EXECUTE_PARAM_NAMES, code)`.
// The engine adds a few wrapper lines above the body, and the stack format
// differs per engine (V8: "at f (<anonymous>:3:7)", QuickJS: "at <anonymous>
// (<input>:3)"), so the offset is CALIBRATED once at runtime with a probe that
// throws on body line 1, instead of being hard-coded.
const EXECUTE_PARAM_NAMES = ["figma", "ensureFont", "notify", "log", "getFreePosition", "getFreeCanvasPosition", "bridge", "progress"];

// Stack text -> [{ file, line, column }] for every "at ..." frame that ends in a position.
function parseStackFrames(stack) {
  const frames = [];
  String(stack || "").split("\n").forEach(raw => {
    if (!/^\s*at\s/.test(raw)) return;
    const m = /([^\s()]*?):(\d+)(?::(\d+))?\)?\s*$/.exec(raw);
    if (!m) return;
    frames.push({ file: m[1], line: parseInt(m[2], 10), column: m[3] ? parseInt(m[3], 10) : null });
  });
  return frames;
}

// From the probe's stack: which "file" token marks frames of the anonymous
// function, and how many wrapper lines sit above the body. null = unknown.
function calibrateFromProbeStack(stack) {
  const first = parseStackFrames(stack)[0];
  if (!first || !(first.line >= 1)) return null;
  return { file: first.file, offset: first.line - 1 };
}

// { line, column, at } for the first frame that belongs to the agent's code, or null.
function locateErrorInCode(stack, code, calibration) {
  if (!calibration || typeof code !== "string") return null;
  const lines = code.split("\n");
  const frames = parseStackFrames(stack);
  for (const f of frames) {
    if (f.file !== calibration.file) continue;
    const line = f.line - calibration.offset;
    if (line < 1 || line > lines.length) continue;      // a plugin frame that happens to share the token
    return { line: line, column: originalColumn(code, line, f.column), at: lines[line - 1].trim().slice(0, 160) };
  }
  return null;
}

let ANON_CALIBRATION;   // undefined = not measured yet, null = engine gave us nothing usable
async function getAnonCalibration(AsyncFunction) {
  if (ANON_CALIBRATION !== undefined) return ANON_CALIBRATION;
  ANON_CALIBRATION = null;
  try {
    const probe = new AsyncFunction(...EXECUTE_PARAM_NAMES, 'throw new Error("probe")');
    await probe();
  } catch (e) {
    try { ANON_CALIBRATION = calibrateFromProbeStack(e && e.stack); } catch (e2) {}
  }
  return ANON_CALIBRATION;
}

// --- result sanitizing --------------------------------------------------------
// figma.ui.postMessage structured-clones the envelope. figma.mixed is a Symbol
// (and nodes / functions are not cloneable either), so a perfectly good edit
// used to end in "Cannot unwrap symbol" AFTER the mutation ran — the agent saw
// an error and repeated the edit. This makes any return value transferable.
function sanitizeForTransfer(value) {
  const path = [];
  const walk = (v, depth) => {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean") return v;
    if (t === "symbol") return "mixed";
    if (t === "bigint") return String(v);
    if (t === "function") return undefined;
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return "[bytes " + v.byteLength + "]";
    if (depth > 12) return "[deep]";
    if (path.indexOf(v) !== -1) return "[circular]";
    if (v instanceof Error) return String(v.name || "Error") + ": " + String(v.message);
    if (v instanceof Date) return v.toISOString();
    let isNode = false;
    try { isNode = typeof v.id === "string" && typeof v.type === "string" && "parent" in v; } catch (e) {}
    if (isNode) {
      const brief = {};
      ["id", "name", "type"].forEach(k => { try { brief[k] = v[k]; } catch (e) {} });
      return brief;
    }
    path.push(v);
    try {
      if (Array.isArray(v)) return v.map(x => { const r = walk(x, depth + 1); return r === undefined ? null : r; });
      if (v instanceof Set) return Array.from(v).map(x => { const r = walk(x, depth + 1); return r === undefined ? null : r; });
      const src = v instanceof Map ? Object.fromEntries(v) : v;
      const out = {};
      Object.keys(src).forEach(k => {
        let child;
        try { child = src[k]; } catch (e) { out[k] = "[unreadable]"; return; }
        const r = walk(child, depth + 1);
        if (r !== undefined) out[k] = r;
      });
      return out;
    } finally {
      path.pop();
    }
  };
  return walk(value, 0);
}

// Ceiling on what a single capture may render. A whole page at 1.5x on a real
// design file is tens of megapixels; base64-encoding that in the sandbox and
// pushing it into the model's context either timed out or flooded the window.
const MAX_CAPTURE_PIXELS = 4_000_000;   // ~2000x2000
const MAX_CAPTURE_BASE64 = 8 * 1024 * 1024;
// A model is billed for an image by its pixel area (~w*h/750 tokens), and the
// image stays in its context for the rest of the session. 1024px on the long
// side keeps a full screen legible at ~1k tokens; a caller can raise it.
const DEFAULT_CAPTURE_MAX_PX = 1024;

// Pure, so tests/bridge-runtime.test.js can pin it: the export scale that
// honours the requested scale, then the longest-side cap, then the pixel cap.
function computeCaptureScale(width, height, scale, maxPx) {
  let s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w > 0 && h > 0) {
    const cap = Number.isFinite(maxPx) && maxPx > 0 ? maxPx : DEFAULT_CAPTURE_MAX_PX;
    const longest = Math.max(w, h);
    if (longest * s > cap) s = cap / longest;
    if (w * h * s * s > MAX_CAPTURE_PIXELS) s = Math.sqrt(MAX_CAPTURE_PIXELS / (w * h));
  }
  return Math.max(0.01, s);
}

async function exportNodeToPngBase64(node, scale = 1, maxPx = DEFAULT_CAPTURE_MAX_PX) {
  if (!node) return null;

  // Shrink instead of refusing: a smaller screenshot is still a useful one.
  const effectiveScale = computeCaptureScale(node.width, node.height, scale, maxPx);

  try {
    const bytes = await node.exportAsync({
      format: "PNG",
      constraint: { type: "SCALE", value: effectiveScale }
    });
    const b64 = bytesToBase64(bytes);
    if (b64.length > MAX_CAPTURE_BASE64) {
      throw new Error(
        `Screenshot is ${Math.round(b64.length / 1048576)} MB after encoding, over the ${MAX_CAPTURE_BASE64 / 1048576} MB limit. ` +
        `Select a specific frame (or pass node_ids) instead of capturing the whole page, or lower "scale".`
      );
    }
    return b64;
  } catch (err) {
    // Surfaced by the caller rather than swallowed — a silent null looked
    // identical to "nothing was selected".
    throw new Error(`Screenshot failed for "${node.name || node.type}": ${err.message || String(err)}`);
  }
}

// A failed capture must never fail the canvas edit that already succeeded.
async function captureSafe(node, scale, maxPx) {
  try {
    return { base64: await exportNodeToPngBase64(node, scale, maxPx), error: null };
  } catch (err) {
    return { base64: null, error: err.message || String(err) };
  }
}

// Helper to safely apply text overrides to nested text layers inside an instance.
// Matching is deliberately narrow: the old rule also accepted
// `nodeName.includes(targetKey)` for EVERY node, so one {"Label": "..."} override
// rewrote every layer whose name merely contained "label".
async function applyTextOverrides(container, overrides) {
  if (!overrides || typeof overrides !== 'object') return [];
  const textNodes = container.findAll ? container.findAll(n => n.type === 'TEXT') : [];
  const applied = [];

  for (const [key, val] of Object.entries(overrides)) {
    const targetKey = key.trim().toLowerCase();

    const byName = textNodes.filter(n => (n.name || '').trim().toLowerCase() === targetKey);
    const byChars = textNodes.filter(n => (n.characters || '').trim().toLowerCase() === targetKey);
    const byPartialName = textNodes.filter(n => (n.name || '').trim().toLowerCase().includes(targetKey));

    // Exact name wins; exact current text next; a fuzzy name match is only a
    // last resort and only when it is UNambiguous.
    let target = byName[0] || byChars[0] || null;
    if (!target && byPartialName.length === 1) target = byPartialName[0];
    if (!target) continue;

    try {
      await loadFontsForTextNode(target);
      target.characters = String(val);
      applied.push(key);
    } catch (e) {
      // Leave this override unapplied; the caller reports what did land.
    }
  }

  return applied;
}

// Color parser for Hex, RGB, and named colors
function parseColor(colorStr) {
  if (!colorStr || typeof colorStr !== 'string') return null;
  const str = colorStr.trim().toLowerCase();
  
  if (str === 'white') return { r: 1, g: 1, b: 1 };
  if (str === 'black') return { r: 0, g: 0, b: 0 };
  if (str === 'transparent') return null;

  if (str.startsWith('#')) {
    let hex = str.slice(1);
    if (hex.length === 3) hex = hex.split('').map(x => x + x).join('');
    // Validate before parsing: "#zzzzzz" used to yield {r: NaN, ...} and Figma
    // threw an opaque error several frames later instead of here.
    if (!/^[0-9a-f]{6}$/.test(hex.substring(0, 6)) || hex.length < 6) {
      throw new Error(`Invalid hex color "${colorStr}". Expected 3 or 6 hex digits, e.g. "#6366F1".`);
    }
    return {
      r: parseInt(hex.substring(0, 2), 16) / 255,
      g: parseInt(hex.substring(2, 4), 16) / 255,
      b: parseInt(hex.substring(4, 6), 16) / 255
    };
  }

  const rgbMatch = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgbMatch) {
    const clamp = (n) => Math.max(0, Math.min(255, n)) / 255;
    return {
      r: clamp(parseInt(rgbMatch[1], 10)),
      g: clamp(parseInt(rgbMatch[2], 10)),
      b: clamp(parseInt(rgbMatch[3], 10))
    };
  }

  throw new Error(`Unrecognised color "${colorStr}". Use hex ("#6366F1"), rgb(r, g, b), "white", "black" or "transparent".`);
}

function applyScaleConstraints(node) {
  if ('constraints' in node) {
    node.constraints = { horizontal: 'SCALE', vertical: 'SCALE' };
  }
  if ('children' in node) {
    for (const child of node.children) {
      applyScaleConstraints(child);
    }
  }
}

function applyVectorColors(container, { fillColor, strokeColor, universalColor }) {
  const nodes = container.findAll ? container.findAll(n => 'fills' in n || 'strokes' in n) : [];
  const allNodes = [container, ...nodes];

  for (const n of allNodes) {
    const targetFill = universalColor || fillColor;
    if (targetFill && 'fills' in n && Array.isArray(n.fills) && n.fills.length > 0) {
      n.fills = [{ type: 'SOLID', color: targetFill }];
    }

    const targetStroke = universalColor || strokeColor;
    if (targetStroke && 'strokes' in n && Array.isArray(n.strokes) && n.strokes.length > 0) {
      n.strokes = [{ type: 'SOLID', color: targetStroke }];
    }
  }
}

// ==========================================================================
// Layout Packer — canvas placement engine
// --------------------------------------------------------------------------
// The previous version recomputed top-level bounds with a plain O(n) scan on
// EVERY candidate position (up to 200 attempts x n nodes) and did it AGAIN in
// autoPositionIfColliding for the same node a moment later. It also only ever
// stepped along one axis, so 20 generated screens turned into a mile-long
// ribbon instead of a page you could see at a reasonable zoom.
//
// This version computes bounds once per placement call, indexes existing
// top-level nodes into a 500px grid hash so a collision test is O(neighbours)
// instead of O(n), and adds a shelf-packing "grid" mode alongside the
// original single-axis "row" mode.
//
// Honest limit: "grid" mode packs new items into a virtual N-column grid and
// checks each candidate cell against real geometry — it does not attempt a
// general bin-packing solve around arbitrary pre-existing layouts. For the
// case it targets (an agent placing a run of similarly-sized generated
// screens) that is indistinguishable from optimal; for a page with wildly
// mixed existing content it degrades to "first free cell", never overlap.
// ==========================================================================
const COLLISION_CELL = 500;

function computeTopLevelBounds(excludeNode) {
  const nodes = figma.currentPage.children.filter(n =>
    n !== excludeNode && n.visible !== false && typeof n.x === 'number' && typeof n.width === 'number'
  );
  if (nodes.length === 0) return { nodes, minX: 0, minY: 0, maxX: 0, maxY: 0 };

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y < minY) minY = n.y;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }
  return { nodes, minX, minY, maxX, maxY };
}

function buildCollisionGrid(nodes) {
  const grid = new Map();
  const key = (cx, cy) => cx + ':' + cy;
  for (const n of nodes) {
    const x0 = Math.floor(n.x / COLLISION_CELL), x1 = Math.floor((n.x + n.width) / COLLISION_CELL);
    const y0 = Math.floor(n.y / COLLISION_CELL), y1 = Math.floor((n.y + n.height) / COLLISION_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = key(cx, cy);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(n);
      }
    }
  }
  return {
    collides(x, y, w, h) {
      const x0 = Math.floor(x / COLLISION_CELL), x1 = Math.floor((x + w) / COLLISION_CELL);
      const y0 = Math.floor(y / COLLISION_CELL), y1 = Math.floor((y + h) / COLLISION_CELL);
      const seen = new Set();
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const bucket = grid.get(key(cx, cy));
          if (!bucket) continue;
          for (const o of bucket) {
            if (seen.has(o)) continue;
            seen.add(o);
            if (x < o.x + o.width && x + w > o.x && y < o.y + o.height && y + h > o.y) return true;
          }
        }
      }
      return false;
    }
  };
}

// Original single-axis placement ("row" along X, "column"/BOTTOM along Y),
// now bounds-shared and grid-indexed instead of doing its own O(n) scan.
function getFreeCanvasPositionRow(width = 400, height = 800, options = {}) {
  const gap = typeof options.gap === 'number' ? options.gap : 80;
  const direction = (options.direction || 'RIGHT').toUpperCase();
  const w = Number.isFinite(width) && width > 0 ? width : 400;
  const h = Number.isFinite(height) && height > 0 ? height : 800;

  const bounds = options.bounds || computeTopLevelBounds();
  const { nodes, minX, maxX, minY, maxY } = bounds;
  if (nodes.length === 0) return { x: 0, y: 0 };

  const grid = options.grid || buildCollisionGrid(nodes);
  const originX = isFinite(minX) ? minX : 0;
  const originY = isFinite(minY) ? minY : 0;
  const edgeX = isFinite(maxX) ? maxX : 0;
  const edgeY = isFinite(maxY) ? maxY : 0;

  let x = direction === 'BOTTOM' ? originX : edgeX + gap;
  let y = direction === 'BOTTOM' ? edgeY + gap : originY;

  for (let attempt = 0; attempt < 200 && grid.collides(x, y, w, h); attempt++) {
    if (direction === 'BOTTOM') y += h + gap;
    else x += w + gap;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

// Shelf-packing placement: scans a virtual `columns`-wide grid row by row and
// returns the first cell whose real geometry is free, so a run of same-sized
// generated screens fills a compact rectangle instead of one long ribbon.
function getFreeCanvasPositionGrid(width = 400, height = 800, options = {}) {
  const gap = typeof options.gap === 'number' ? options.gap : 80;
  const columns = Math.max(1, Math.round(options.columns || 4));
  const w = Number.isFinite(width) && width > 0 ? width : 400;
  const h = Number.isFinite(height) && height > 0 ? height : 800;

  const bounds = options.bounds || computeTopLevelBounds();
  const { nodes, minX, minY } = bounds;
  if (nodes.length === 0) return { x: 0, y: 0 };

  const grid = options.grid || buildCollisionGrid(nodes);
  const originX = isFinite(minX) ? minX : 0;
  const originY = isFinite(minY) ? minY : 0;

  for (let row = 0; row < 200; row++) {
    const y = originY + row * (h + gap);
    for (let col = 0; col < columns; col++) {
      const x = originX + col * (w + gap);
      if (!grid.collides(x, y, w, h)) return { x: Math.round(x), y: Math.round(y) };
    }
  }
  // 200 rows x `columns` cells all occupied is pathological — fall back to
  // "past the edge" rather than looping forever.
  return getFreeCanvasPositionRow(width, height, { gap, direction: 'RIGHT', bounds, grid });
}

// Smart Canvas Placement Engine: Calculate free position on canvas avoiding
// overlaps. `layout: "grid"` shelf-packs; anything else keeps the original
// single-axis behaviour ("row" = RIGHT, "column"/"BOTTOM" = downward).
function getFreeCanvasPosition(width = 400, height = 800, options = {}) {
  const layout = String(options.layout || (options.direction === 'BOTTOM' ? 'row' : 'row')).toLowerCase();
  if (layout === 'grid') return getFreeCanvasPositionGrid(width, height, options);
  return getFreeCanvasPositionRow(width, height, options);
}

// Auto-position node if placed at default (0, 0) or overlapping other top-level nodes
function autoPositionIfColliding(node, gap = 80) {
  if (!node || node.parent !== figma.currentPage) return;
  const bounds = computeTopLevelBounds(node);
  if (bounds.nodes.length === 0) return;
  const grid = buildCollisionGrid(bounds.nodes);

  if ((node.x === 0 && node.y === 0) || grid.collides(node.x, node.y, node.width, node.height)) {
    const freePos = getFreeCanvasPositionRow(node.width, node.height, { gap, bounds, grid });
    node.x = freePos.x;
    node.y = freePos.y;
  }
}

// ==========================================================================
// Component Index — cached, tokenized search over COMPONENT / COMPONENT_SET
// nodes, replacing a full page.findAll() on every figma_find_components call.
// --------------------------------------------------------------------------
// A cold build still walks every page once (unavoidable — nothing indexes
// this for us), but every SEARCH after that is O(matches) instead of
// O(document size). The index is invalidated on any create/delete/rename
// document change and otherwise treated as valid for COMPONENT_INDEX_TTL_MS,
// so a search is never more than that far behind reality even if a change
// event is somehow missed.
// ==========================================================================
let componentIndex = null;
let componentIndexBuiltAt = 0;
const COMPONENT_INDEX_TTL_MS = 60000;

function tokenizeName(name) {
  return String(name || '').toLowerCase().split(/[\s_\-/]+/).filter(Boolean);
}

function buildComponentIndex() {
  const index = new Map();
  for (const page of figma.root.children) {
    let nodes = [];
    try {
      nodes = page.findAll(n => n.type === 'COMPONENT_SET' || (n.type === 'COMPONENT' && n.parent && n.parent.type !== 'COMPONENT_SET'));
    } catch (e) { continue; }
    for (const node of nodes) {
      index.set(node.id, {
        id: node.id,
        name: node.name || '',
        type: node.type,
        pageId: page.id,
        pageName: page.name,
        tokens: tokenizeName(node.name)
      });
    }
  }
  componentIndex = index;
  componentIndexBuiltAt = Date.now();
  return index;
}

function ensureComponentIndex(forceRefresh) {
  if (forceRefresh || !componentIndex || Date.now() - componentIndexBuiltAt > COMPONENT_INDEX_TTL_MS) {
    buildComponentIndex();
  }
  return componentIndex;
}

if (typeof figma.on === 'function') {
  try {
    figma.on('documentchange', (event) => {
      const relevant = (event.documentChanges || []).some(c =>
        c.type === 'CREATE' || c.type === 'DELETE' ||
        (c.type === 'PROPERTY_CHANGE' && Array.isArray(c.properties) && c.properties.indexOf('name') !== -1)
      );
      if (relevant) componentIndex = null; // cheap invalidation; next search rebuilds
    });
  } catch (e) {}
}

// Bounded edit distance — returns max+1 (a sentinel "too far") as soon as the
// budget is provably exceeded, so a wildly different token costs O(len) not
// O(len^2) the way a naive full DP table would for every candidate.
function levenshteinAtMost(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const lb = b.length;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const curr = new Array(lb + 1);
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > max) return max + 1;
    prev = curr;
  }
  return prev[lb];
}

// Ranked search: exact name > name prefix > any token prefix > every query
// token matches some name token by prefix > fuzzy (edit distance <= 2).
function searchComponentIndex(query, options) {
  options = options || {};
  const index = ensureComponentIndex(options.forceRefresh);
  const q = String(query || '').trim().toLowerCase();
  const qTokens = tokenizeName(q);
  let entries = Array.from(index.values());
  if (options.pageName) {
    const pn = options.pageName.toLowerCase();
    entries = entries.filter(e => e.pageName.toLowerCase() === pn);
  }
  if (!q) return entries.slice(0, options.limit || 30);

  const scored = [];
  for (const e of entries) {
    const nameLower = e.name.toLowerCase();
    let score = -1;
    if (nameLower === q) score = 100;
    else if (nameLower.startsWith(q)) score = 80;
    else if (e.tokens.some(t => t.startsWith(q))) score = 60;
    else if (qTokens.length > 0 && qTokens.every(qt => e.tokens.some(t => t.startsWith(qt)))) score = 50;
    else {
      let fuzzyHit = false;
      for (const qt of qTokens) {
        if (fuzzyHit) break;
        for (const t of e.tokens) {
          if (Math.abs(t.length - qt.length) <= 2 && levenshteinAtMost(qt, t, 2) <= 2) { fuzzyHit = true; break; }
        }
      }
      if (fuzzyHit) score = 20;
    }
    if (score >= 0) scored.push({ e, score });
  }
  scored.sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name));
  return scored.slice(0, options.limit || 30).map(s => s.e);
}

// ==========================================================================
// Smart Capture — resolves WHAT to screenshot without touching the user's
// selection, and frames tightly instead of exporting a whole container.
// ==========================================================================
function ancestorChain(node) {
  const chain = [];
  let n = node;
  while (n) { chain.push(n); n = n.parent; }
  return chain;
}

// Deepest node that contains every given node somewhere in its subtree, or
// null if they share nothing but the page.
function findCommonAncestor(nodes) {
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0];
  let common = ancestorChain(nodes[0]);
  for (let i = 1; i < nodes.length && common.length > 0; i++) {
    const idsInChain = new Set(ancestorChain(nodes[i]).map(n => n.id));
    common = common.filter(n => idsInChain.has(n.id));
  }
  return common[0] || null;
}

// capture_node_ids wins; otherwise whatever this call's checkpoint created or
// modified; otherwise the user's current selection (last resort, so a call
// with no other signal still behaves like the old default) — but selection is
// never MUTATED to make a capture possible, only read.
function resolveCaptureTargets(captureNodeIds, checkpointCreated, checkpointModified, selection) {
  if (Array.isArray(captureNodeIds) && captureNodeIds.length > 0) {
    return captureNodeIds.map(id => figma.getNodeById(id)).filter(Boolean);
  }
  const journalIds = [].concat(checkpointCreated || [], checkpointModified || []);
  if (journalIds.length > 0) {
    const seen = new Set();
    return journalIds.map(id => figma.getNodeById(id)).filter(n => n && !seen.has(n.id) && seen.add(n.id));
  }
  if (selection && selection.length > 0) return selection.slice();
  return [];
}

// Degrades in order: (1) single node → direct export, (2) multiple nodes that
// share a real frame → export that frame ONLY when it is not much bigger than
// the targets themselves (area <= 3x the sum of their areas — otherwise the
// crop is mostly unrelated pixels), (3) otherwise up to 4 nodes individually,
// each at maxPx / sqrt(n) so the whole set costs about one image.
const CAPTURE_MAX_INDIVIDUAL = 4;
const BEFORE_SHOT_TIMEOUT_MS = 5000;
const CAPTURE_MIN_EACH_PX = 384;
const CAPTURE_ANCESTOR_AREA_FACTOR = 3;

function nodeArea(n) {
  return (Number(n && n.width) || 0) * (Number(n && n.height) || 0);
}

async function exportCaptureTargets(nodes, scale, maxPx) {
  const cleaned = (nodes || []).filter(n => n && typeof n.exportAsync === 'function');
  if (cleaned.length === 0) {
    return { images: [], note: null, targetName: null, targetId: null };
  }

  if (cleaned.length === 1) {
    const n = cleaned[0];
    const shot = await captureSafe(n, scale, maxPx);
    return {
      images: shot.base64 ? [{ base64: shot.base64, label: n.name || n.type }] : [],
      note: shot.error,
      targetName: n.name || n.type,
      targetId: n.id
    };
  }

  const ancestor = findCommonAncestor(cleaned);
  if (ancestor && ancestor.type !== 'PAGE' && ancestor.type !== 'DOCUMENT' && typeof ancestor.exportAsync === 'function') {
    const targetsArea = cleaned.reduce((sum, n) => sum + nodeArea(n), 0);
    if (nodeArea(ancestor) <= CAPTURE_ANCESTOR_AREA_FACTOR * targetsArea) {
      const shot = await captureSafe(ancestor, scale, maxPx);
      if (shot.base64) {
        return {
          images: [{ base64: shot.base64, label: ancestor.name || ancestor.type }],
          note: shot.error,
          targetName: ancestor.name || ancestor.type,
          targetId: ancestor.id,
          framed: 'common-ancestor'
        };
      }
    }
  }

  const capped = cleaned.slice(0, CAPTURE_MAX_INDIVIDUAL);
  const budget = Number.isFinite(maxPx) && maxPx > 0 ? maxPx : DEFAULT_CAPTURE_MAX_PX;
  const eachPx = Math.max(CAPTURE_MIN_EACH_PX, Math.round(budget / Math.sqrt(capped.length)));
  const images = [];
  const notes = [];
  for (const n of capped) {
    const shot = await captureSafe(n, scale, eachPx);
    if (shot.base64) images.push({ base64: shot.base64, label: n.name || n.type });
    if (shot.error) notes.push(`${n.name || n.id}: ${shot.error}`);
  }
  const note = [
    cleaned.length > capped.length
      ? `Captured ${capped.length} of ${cleaned.length} affected nodes individually (no compact shared frame to export).`
      : null,
    notes.length ? notes.join(' | ') : null
  ].filter(Boolean).join(' ') || null;

  return {
    images,
    note,
    targetName: capped.map(n => n.name || n.type).join(', '),
    targetId: capped.map(n => n.id).join(',')
  };
}

// ==========================================================================
// Auto-lint — cheap, mechanical checks over the nodes a call just touched.
// Not a design critique; only things that are unambiguously a defect and
// nearly free to detect from properties already in hand.
// ==========================================================================
function relativeLuminance(color) {
  const chan = (c) => { const v = c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); return v; };
  return 0.2126 * chan(color.r) + 0.7152 * chan(color.g) + 0.0722 * chan(color.b);
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1) + 0.05;
  const l2 = relativeLuminance(c2) + 0.05;
  return l1 > l2 ? l1 / l2 : l2 / l1;
}

function findSolidFillColor(node) {
  if (!node || !Array.isArray(node.fills)) return null;
  const solid = node.fills.find(f => f && f.type === 'SOLID' && f.visible !== false);
  return solid ? solid.color : null;
}

function lintNodes(nodes) {
  const warnings = [];
  const seen = new Set();
  for (const node of nodes) {
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);

    if (node.type === 'TEXT') {
      try {
        if (typeof node.textAutoResize !== 'undefined' && node.textAutoResize === 'NONE') {
          // Fixed-size text: Figma reports overflow via .exportAsync only, but a
          // cheap proxy is available for horizontal truncation-prone single lines.
          if (node.textTruncation === 'ENDING') {
            warnings.push(`Text "${(node.characters || node.name || '').slice(0, 40)}" is truncated (ends with an ellipsis) — widen the node or its container.`);
          }
        }
        const parentFill = node.parent && findSolidFillColor(node.parent);
        const textFill = findSolidFillColor(node);
        if (parentFill && textFill) {
          const ratio = contrastRatio(parentFill, textFill);
          if (ratio < 4.5) {
            warnings.push(`Text "${(node.characters || node.name || '').slice(0, 40)}" has ~${ratio.toFixed(1)}:1 contrast against its parent fill (WCAG AA wants 4.5:1).`);
          }
        }
      } catch (e) {}
    }

    if (typeof node.width === 'number' && typeof node.height === 'number' && (node.width === 0 || node.height === 0)) {
      warnings.push(`"${node.name || node.type}" has a zero dimension (${Math.round(node.width)}x${Math.round(node.height)}) — likely unintended.`);
    }

    try {
      if (node.parent && 'layoutMode' in node.parent && node.parent.layoutMode !== 'NONE') {
        if (node.parent.primaryAxisSizingMode === 'AUTO' && typeof node.layoutGrow === 'number' && node.layoutGrow > 0) {
          warnings.push(`"${node.name || node.type}" has layoutGrow set inside a hugging (AUTO) parent — grow has no effect there.`);
        }
      }
    } catch (e) {}
  }
  return warnings.slice(0, 10); // cap — this rides along in every response, keep it cheap to read
}

// ==========================================================================
// Live Canvas → REST-shape adapter (figma_read_canvas)
// --------------------------------------------------------------------------
// Produces the same node shape the Figma REST API returns (absoluteBoundingBox,
// layoutMode, fills, style{...}, ...) so the EXISTING optimizer/pruner/
// serializer pipeline in figma/optimizer (written for REST responses) works
// unmodified on live canvas data. Two independent caps bound a single call:
// `maxDepth` (from the request, hard-clamped to 12) and a total node budget
// (4000) so a single `figma_read_canvas` on a huge page cannot block the UI
// thread indefinitely or blow up the WebSocket frame.
// ==========================================================================
const STYLE_WEIGHT_MAP = {
  thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300,
  regular: 400, normal: 400, medium: 500, semibold: 600, demibold: 600,
  bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900
};

function styleNameToWeight(styleName) {
  if (!styleName) return undefined;
  const cleaned = String(styleName).toLowerCase().replace(/italic/g, '').trim().replace(/\s+/g, '');
  return STYLE_WEIGHT_MAP[cleaned];
}

function liveNodeToRestShape(node, depth, maxDepth, includeHidden, budget) {
  if (!node || budget.count >= budget.max) return null;
  if (node.visible === false && !includeHidden) return null;
  budget.count++;

  const bbox = node.absoluteBoundingBox || { x: node.x || 0, y: node.y || 0, width: node.width || 0, height: node.height || 0 };
  const out = {
    id: node.id,
    name: node.name,
    type: node.type,
    visible: node.visible !== false,
    absoluteBoundingBox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height }
  };

  if (depth > maxDepth) { out.truncated = true; return out; }

  try {
    if ('layoutMode' in node && node.layoutMode && node.layoutMode !== 'NONE') {
      out.layoutMode = node.layoutMode;
      if (typeof node.itemSpacing === 'number') out.itemSpacing = node.itemSpacing;
      if (typeof node.paddingTop === 'number') out.paddingTop = node.paddingTop;
      if (typeof node.paddingRight === 'number') out.paddingRight = node.paddingRight;
      if (typeof node.paddingBottom === 'number') out.paddingBottom = node.paddingBottom;
      if (typeof node.paddingLeft === 'number') out.paddingLeft = node.paddingLeft;
      if (node.counterAxisAlignItems) out.counterAxisAlignItems = node.counterAxisAlignItems;
      if (node.primaryAxisAlignItems) out.primaryAxisAlignItems = node.primaryAxisAlignItems;
      if (node.layoutWrap === 'WRAP') out.layoutWrap = 'WRAP';
    }
    if (node.layoutSizingHorizontal && node.layoutSizingHorizontal !== figma.mixed) out.layoutSizingHorizontal = node.layoutSizingHorizontal;
    if (node.layoutSizingVertical && node.layoutSizingVertical !== figma.mixed) out.layoutSizingVertical = node.layoutSizingVertical;
    if (node.layoutPositioning === 'ABSOLUTE') out.layoutPositioning = 'ABSOLUTE';

    if ('fills' in node && node.fills !== figma.mixed && Array.isArray(node.fills)) out.fills = node.fills;
    if ('strokes' in node && node.strokes !== figma.mixed && Array.isArray(node.strokes) && node.strokes.length) {
      out.strokes = node.strokes;
      if (typeof node.strokeWeight === 'number') out.strokeWeight = node.strokeWeight;
    }
    if (typeof node.cornerRadius === 'number') out.cornerRadius = node.cornerRadius;
    else if (Array.isArray(node.rectangleCornerRadii)) out.rectangleCornerRadii = node.rectangleCornerRadii;
    if (typeof node.opacity === 'number') out.opacity = node.opacity;
    if (node.clipsContent === true) out.clipsContent = true;

    if (node.type === 'TEXT') {
      out.characters = node.characters || '';
      const fontName = node.fontName !== figma.mixed ? node.fontName : null;
      out.style = {
        fontFamily: fontName ? fontName.family : undefined,
        fontWeight: styleNameToWeight(fontName && fontName.style),
        fontSize: node.fontSize !== figma.mixed ? node.fontSize : undefined,
        lineHeightPx: (node.lineHeight && node.lineHeight !== figma.mixed && node.lineHeight.unit === 'PIXELS') ? node.lineHeight.value : undefined,
        letterSpacing: (node.letterSpacing && node.letterSpacing !== figma.mixed && node.letterSpacing.unit === 'PIXELS') ? node.letterSpacing.value : undefined,
        textAlignHorizontal: node.textAlignHorizontal
      };
    }

    if (node.type === 'INSTANCE') {
      if (node.mainComponent) out.componentId = node.mainComponent.id;
      if (node.variantProperties) out.variantProperties = node.variantProperties;
    }
    if (node.componentProperties && Object.keys(node.componentProperties).length) out.componentProperties = node.componentProperties;
  } catch (e) {
    // A single unreadable property (rare host-object edge case) must not sink
    // the whole subtree — the node still comes back with whatever we got.
  }

  if ('children' in node && Array.isArray(node.children) && node.children.length) {
    const kids = [];
    for (const child of node.children) {
      if (budget.count >= budget.max) { out.truncated = true; break; }
      const k = liveNodeToRestShape(child, depth + 1, maxDepth, includeHidden, budget);
      if (k) kids.push(k);
    }
    if (kids.length) out.children = kids;
  }

  return out;
}

function readCanvasTree(options) {
  const maxDepth = Number.isFinite(options.depth) && options.depth > 0 ? Math.min(options.depth, 12) : 6;
  const includeHidden = options.include_hidden === true;
  const budget = { count: 0, max: 4000 };

  let roots;
  if (Array.isArray(options.node_ids) && options.node_ids.length > 0) {
    roots = options.node_ids.map(id => figma.getNodeById(id)).filter(Boolean);
  } else {
    roots = figma.currentPage.children.filter(n => n.visible !== false || includeHidden);
  }

  const children = roots.map(n => liveNodeToRestShape(n, 0, maxDepth, includeHidden, budget)).filter(Boolean);

  return {
    document: { id: figma.currentPage.id, name: figma.currentPage.name, type: 'CANVAS', children },
    name: figma.root.name,
    truncatedTop: budget.count >= budget.max
  };
}
// html-map.js (T-077, F8.2): translator "tree -> plan". Pure function: no figma, no DOM, no import/export.
// htmlMap(tree, opts) -> { root, count, warnings, stats }. Input: dom.json format (planning/tools/html/SPEC.md).
// Output: node tree in figma_dump.js format (contract planning/fable/F8_контракт.md).
// Does not read expect_sizing / significant: sizing and collapsing are derived from declared, flex, display, style, rects.
// Optional input extensions (a walker may add them): node.position ("absolute"|"fixed"), node.svg (markup), node.src (img).
// Without `position` an absolute child is inferred: its rect overlaps an earlier flow sibling in both axes.
// Padding in the plan is CSS padding as is; border width goes to build.strokeSides (the builder adds it to AL padding).

function htmlMapR2(v) { return Math.round(v * 100) / 100; }
function htmlMapPx(v) {
  if (typeof v === "number") return v;
  const m = /^(-?\d+(?:\.\d+)?)(?:px)?$/.exec(String(v == null ? "" : v).trim());
  return m ? parseFloat(m[1]) : null;
}
function htmlMapHex(h) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(h || "");
  if (!m) return null;
  const a = m[2] ? parseInt(m[2], 16) / 255 : 1;
  if (a <= 0.004) return null;
  return { hex: "#" + m[1].toLowerCase(), opacity: htmlMapR2(a) };
}
function htmlMapRgb(s) {
  const m = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)(?:[ ,/]+([\d.]+))?\s*\)/.exec(s || "");
  if (!m) return null;
  const x = (i) => ("0" + (+m[i]).toString(16)).slice(-2);
  const a = m[4] === undefined ? 1 : parseFloat(m[4]);
  return { hex: "#" + x(1) + x(2) + x(3), a: a, hexa: "#" + x(1) + x(2) + x(3) + ("0" + Math.round(a * 255).toString(16)).slice(-2) };
}
function htmlMapWeightName(w) {
  const t = { 100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black" };
  return t[Math.min(900, Math.max(100, Math.round((+w || 400) / 100) * 100))];
}
// declared size: {k:"px",v}|{k:"fill"}|{k:"auto"}|{k:"other"}|null
function htmlMapDsz(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (s === "100%") return { k: "fill" };
  if (/^(auto|fit-content|max-content|min-content|normal)$/.test(s)) return { k: "auto" };
  const p = htmlMapPx(s);
  return p === null ? { k: "other" } : { k: "px", v: p };
}
function htmlMapGrow(d) {
  if (d["flex-grow"] != null) return parseFloat(d["flex-grow"]) || 0;
  if (d.flex != null) { const f = parseFloat(String(d.flex).trim().split(/\s+/)[0]); return isNaN(f) ? 0 : f; }
  return 0;
}
function htmlMapPaint(n) {
  const s = n.style || {};
  return !!(htmlMapHex(s.bg) || s.bgImage || (s.borderWidth || []).some((w) => w > 0) && htmlMapHex(s.borderColor) || s.boxShadow || (s.opacity != null && s.opacity < 1));
}
function htmlMapCtx(n) {
  if (n.flex) return { mode: n.flex.dir === "row" ? "row" : "col", align: n.flex.align || "normal" };
  if (n.grid) return { mode: "grid", align: "normal" };
  return { mode: "block", align: "normal" };
}
// T-135: an svg source (data: URI or a .svg file) cannot be an IMAGE fill (createImage takes PNG/JPEG/GIF): it stays a vector leaf
function htmlMapSvgSrc(s) { return /^data:image\/svg/i.test(s || "") || /\.svg([?#]|$)/i.test(s || ""); }
function htmlMapInline(n) { return /^inline/.test(n.display || ""); }

// Sizing along one axis ("h"|"v") by declared / flex / parent kind.
function htmlMapAxis(n, pc, axis) {
  const d = n.declared || {};
  const sz = htmlMapDsz(d[axis === "h" ? "width" : "height"]);
  const fixedish = sz && (sz.k === "px" || sz.k === "other");
  if (pc.mode === "row" || pc.mode === "col") {
    if ((pc.mode === "row") === (axis === "h")) {
      if (htmlMapGrow(d) > 0) return "FILL";
      const b = htmlMapDsz(d["flex-basis"]);
      if (fixedish || (b && b.k === "px")) return "FIXED";
      return sz && sz.k === "fill" ? "FILL" : "HUG";
    }
    if (fixedish) return "FIXED";
    if (sz && sz.k === "fill") return "FILL";
    const as = d["align-self"];
    const al = as && as !== "auto" ? as : pc.align;
    return al === "normal" || al === "stretch" ? "FILL" : "HUG";
  }
  if (fixedish) return "FIXED";
  if (sz && sz.k === "fill") return "FILL";
  if (axis === "v") return "HUG";
  if (htmlMapPx(d["max-width"]) !== null && n.rect && Math.abs(n.rect.w - htmlMapPx(d["max-width"])) < 1) return "FIXED";
  return htmlMapInline(n) ? "HUG" : "FILL";
}
function htmlMapSetSize(p, n, pc) {
  if (p.type === "TEXT") {
    let w = htmlMapAxis(n, pc, "h");
    if (w === "HUG" && p._m.multi) w = "FIXED";
    p.sizingH = w;
    p.sizingV = "HUG";
    p.text.autoResize = w === "HUG" ? "WIDTH_AND_HEIGHT" : "HEIGHT";
    return;
  }
  p.sizingH = htmlMapAxis(n, pc, "h");
  p.sizingV = htmlMapAxis(n, pc, "v");
}

function htmlMapName(n) {
  if (n.name) return n.name;
  if (n.component) return n.component;
  if (n.tag === "img") return n.alt || "image"; // T-135: layer name of an img from alt, else "image"
  if (n.tag === "svg") return (n.classes && n.classes[0]) || "icon";
  if (n.classes && n.classes[0]) return n.classes[0];
  return n.tag === "#text" ? "text" : n.tag;
}
function htmlMapBase(c, n, type, rect) {
  const r = rect || n.rect;
  const s = n.style || {};
  return {
    id: "p" + n.id, dom: n.id, name: htmlMapName(n), type: type,
    x: htmlMapR2(r.x - c.ox), y: htmlMapR2(r.y - c.oy), w: r.w, h: r.h, visible: true,
    layoutMode: "NONE", layoutWrap: "NO_WRAP", itemSpacing: 0, counterAxisSpacing: 0, padding: [0, 0, 0, 0],
    primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", sizingH: "FIXED", sizingV: "FIXED", positioning: "AUTO",
    opacity: s.opacity == null ? 1 : s.opacity, clips: false, fills: [], strokes: [], strokeWeight: 0, radius: [0, 0, 0, 0], effects: [],
    bound: {}, component: null, text: null,
    build: { tokens: n.tokens || {}, componentHint: n.component ? { component: n.component, variant: n.variant || null } : null },
    children: [], _n: n
  };
}

// Drawing: fills / strokes / radius / effects.
function htmlMapShadows(str) {
  const out = [];
  let depth = 0, cur = "";
  const parts = [];
  for (const ch of String(str || "")) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur) parts.push(cur);
  for (const part of parts) {
    const col = htmlMapRgb(part);
    const nums = part.replace(/rgba?\([^)]*\)/, "").match(/-?\d+(?:\.\d+)?/g) || [];
    if (!col || nums.length < 2) continue;
    out.push({ type: /inset/.test(part) ? "INNER_SHADOW" : "DROP_SHADOW", radius: +(nums[2] || 0), offset: [+nums[0], +nums[1]], hex: col.hexa, spread: +(nums[3] || 0) });
  }
  return out;
}
function htmlMapPaintInto(p, n) {
  const s = n.style || {};
  const bg = htmlMapHex(s.bg);
  if (bg) p.fills.push({ type: "SOLID", hex: bg.hex, opacity: bg.opacity, var: null });
  const decl = (n.declared && (n.declared.background || n.declared["background-image"])) || "";
  if (s.bgImage === "gradient") {
    const g = /linear-gradient\((?:[^()]|\([^()]*\))*\)/.exec(decl);
    const col = htmlMapRgb(decl);
    p.fills.push({ type: "GRADIENT_LINEAR", hex: col ? col.hex : "#000000", opacity: 1, var: null });
    p.build.gradient = g ? g[0] : decl || null;
  } else if (s.bgImage === "url") {
    const u = /url\(["']?([^"')]*)["']?\)/.exec(decl);
    p.fills.push({ type: "IMAGE", hex: null, opacity: 1, var: null });
    p.build.img = u ? u[1] : null;
  }
  const bw = s.borderWidth || [0, 0, 0, 0];
  const bc = htmlMapHex(s.borderColor);
  if (bc && bw.some((w) => w > 0)) {
    p.strokes.push({ type: "SOLID", hex: bc.hex, opacity: bc.opacity, var: null });
    p.strokeWeight = bw.every((w) => w === bw[0]) ? bw[0] : "MIXED";
    p.build.strokeSides = bw.slice();
  }
  p.radius = (s.radius || [0, 0, 0, 0]).slice();
  if (s.boxShadow) p.effects = htmlMapShadows(s.boxShadow);
}

// Text. Pieces: [{n:#text node, style}] in document order; the base style is E's style.
function htmlMapTextual(c, n) {
  if (n.tag === "svg" || n.tag === "img" || n.tag === "#text") return false;
  const k = c.kids[n.id] || [];
  if (!k.length) return false;
  return k.every((x) => x.tag === "#text" || (x.display === "inline" && !htmlMapPaint(x) && htmlMapTextual(c, x)));
}
function htmlMapPieces(c, n, out) {
  for (const k of c.kids[n.id] || []) {
    if (k.tag === "#text") out.push(k); else htmlMapPieces(c, k, out);
  }
  return out;
}
function htmlMapTextNode(c, E, pieces, box, pc, folded) {
  const u = pieces.reduce((a, q) => {
    const r = q.rect;
    return { x1: Math.min(a.x1, r.x), y1: Math.min(a.y1, r.y), x2: Math.max(a.x2, r.x + r.w), y2: Math.max(a.y2, r.y + r.h) };
  }, { x1: 1e9, y1: 1e9, x2: -1e9, y2: -1e9 });
  const ur = { x: u.x1, y: u.y1, w: htmlMapR2(u.x2 - u.x1), h: htmlMapR2(u.y2 - u.y1) };
  const s = (folded ? E : pieces[0]).style;
  // T-103: truncated text (line-clamp N / nowrap + ellipsis): a range box spans the whole text, the visible box is the container's
  // width and at most N lines high
  const clamp = s.clamp || 0;
  if (clamp) {
    const cb = folded ? { x: E.rect.x, w: E.rect.w } : box;
    if (cb) { ur.x = cb.x; ur.w = htmlMapR2(cb.w); }
    ur.h = htmlMapR2(Math.min(ur.h, (s.lineHeight || s.fontSize * 1.2) * clamp));
  }
  // T-132: a text range box is the glyph content area (12px Inter: 15 high), Figma's TEXT is whole line boxes (line-height 16). Grow the
  // box to N line boxes around its centre (half-leading; whole px up, the rest down: rects are whole px), or padding derived from it gets the 1 px and the shift adds up down the page
  const lh0 = s.lineHeight || 0;
  if (!folded && !clamp && lh0 > 0) {
    const nl = Math.max(1, Math.round(ur.h / lh0)), want = nl * lh0;
    if (want > ur.h && want - ur.h < lh0 * 0.5) { ur.y = htmlMapR2(ur.y - Math.floor((want - ur.h) / 2)); ur.h = htmlMapR2(want); }
  }
  const rect = folded ? E.rect : ur;
  const p = htmlMapBase(c, folded ? E : pieces[0], "TEXT", rect);
  if (!folded) p.name = "text";
  const col = htmlMapHex(s.color) || { hex: "#000000", opacity: 1 };
  p.fills = [{ type: "SOLID", hex: col.hex, opacity: col.opacity, var: typeof htmlDsTextVar === "function" ? htmlDsTextVar(pieces[0]) : null }];
  p.opacity = 1;
  // characters: join pieces; a space only where the rects have a gap or a line break between them
  let chars = "", ranges = [];
  pieces.forEach((q, i) => {
    if (i) {
      const a = pieces[i - 1].rect, b = q.rect;
      const sameLine = Math.abs(a.y - b.y) < a.h / 2;
      if (!sameLine || b.x - (a.x + a.w) > 1) chars += " ";
    }
    const st = q.style;
    if (st.fontWeight !== s.fontWeight || st.color !== s.color || st.fontSize !== s.fontSize || (st.textDecoration || null) !== (s.textDecoration || null)) {
      const cc = htmlMapHex(st.color) || col;
      ranges.push({ start: chars.length, end: chars.length + q.text.length, fontStyle: htmlMapWeightName(st.fontWeight), hex: cc.hex, fontSize: st.fontSize, decoration: htmlMapDecoration(st.textDecoration) || "NONE", var: typeof htmlDsTextVar === "function" ? htmlDsTextVar(q) : null });
    }
    chars += q.text;
  });
  const lh = s.lineHeight || s.fontSize * 1.2;
  const multi = ur.h > lh * 1.5;
  // alignment: where the text sits inside its box (own box when folded, parent's content box otherwise)
  let align = "LEFT";
  const bx = folded ? { x: E.rect.x, w: E.rect.w } : box;
  if (!multi && bx && ur.w < bx.w - 2) {
    const l = ur.x - bx.x, r = bx.x + bx.w - (ur.x + ur.w);
    if (l > 2 && Math.abs(l - r) <= 2) align = "CENTER"; else if (l > 2 && r <= 2) align = "RIGHT";
  }
  // T-130: multi-line (or truncated: its box is the container's) text takes the computed text-align of its block (inherited too); a one-line text is placed by its box above
  if (align === "LEFT" && (multi || clamp)) { const ta = E.style.textAlign; if (ta === "center") align = "CENTER"; else if (ta === "right") align = "RIGHT"; else if (ta === "justify") align = "JUSTIFIED"; }
  if (!(folded && E.name)) p.name = chars.slice(0, 40);
  p.text = { characters: chars, fontFamily: s.fontFamily, fontStyle: htmlMapWeightName(s.fontWeight), fontSize: s.fontSize, lineHeight: lh, styleName: null, align: align, autoResize: "HEIGHT", lines: multi ? Math.max(2, Math.round(ur.h / lh)) : 1, ranges: ranges };
  const deco = htmlMapDecoration(s.textDecoration);
  if (deco) p.text.decoration = deco;
  if (s.letterSpacing) p.text.letterSpacing = s.letterSpacing; // T-120: px from the computed style (em already resolved)
  if (clamp) { p.text.maxLines = clamp; p.text.truncation = "ENDING"; }
  p._m = { multi: multi || !!clamp };
  htmlMapSetSize(p, folded ? E : pieces[0], pc);
  return p;
}

// A hugging frame has no width for its texts to fill: they hug too (T-176: absolute badges as well).
function htmlMapHugText(P) {
  if (P.sizingH === "HUG") P.children.forEach((k) => { if (k.type === "TEXT" && k.sizingH === "FILL" && k.positioning !== "ABSOLUTE" && !k.text.maxLines) htmlMapTextSize(k); });
}
function htmlMapTextSize(k) { k.sizingH = k._m.multi ? "FIXED" : "HUG"; k.text.autoResize = k._m.multi ? "HEIGHT" : "WIDTH_AND_HEIGHT"; }

// T-130: text directly in a block, alone on its line: it hugs, the container centers it (htmlMapFlow votes).
// A FILL box as wide as the browser's glyphs loses the alignment and wraps under a wider font.
function htmlMapOwnLine(n, kids) {
  const a = { center: "CENTER", right: "RIGHT" }[n.style.textAlign];
  if (a) kids.forEach((k) => {
    if (k.type !== "TEXT" || k._n.tag !== "#text" || k.text.maxLines || kids.some((o) => o !== k && o.y < k.y + k.h - 1 && k.y < o.y + o.h - 1)) return;
    k.text.align = a; htmlMapTextSize(k);
  });
}

// T-131: css text-decoration-line -> Figma textDecoration
function htmlMapDecoration(d) {
  return d === "underline" ? "UNDERLINE" : d === "line-through" ? "STRIKETHROUGH" : null;
}

// Spacing mode of a gap list (most frequent rounded value), negative clamped to 0.
function htmlMapMode(g) {
  if (!g.length) return 0;
  const cnt = {};
  g.forEach((v) => { const k = Math.round(v); (cnt[k] = cnt[k] || []).push(v); });
  let best = null;
  Object.keys(cnt).forEach((k) => { if (!best || cnt[k].length > cnt[best].length) best = k; });
  const arr = cnt[best];
  return Math.max(0, htmlMapR2(arr.reduce((a, b) => a + b, 0) / arr.length));
}
function htmlMapAlign(v) {
  if (v === "center") return "CENTER";
  if (v === "flex-end" || v === "end" || v === "right") return "MAX";
  if (v === "baseline") return "BASELINE";
  return "MIN";
}

// Block flow (no flex) -> AL: vertical with FILL width, or a horizontal run of inline-blocks. Margins from rects.
function htmlMapFlow(c, n, P, flow, kids) {
  const bw = n.style.borderWidth || [0, 0, 0, 0], pad = n.padding;
  const cx = P.x + bw[3] + pad[3], cy = P.y + bw[0] + pad[0];
  const cw = P.w - bw[1] - bw[3] - pad[1] - pad[3], ch = P.h - bw[0] - bw[2] - pad[0] - pad[2];
  const warn = (code, msg) => c.warn.push({ dom: n.id, code: code, msg: msg });
  const horiz = flow.length >= 2 && flow.every((k, i) => i === 0 || (k.x >= flow[i - 1].x + flow[i - 1].w - 1 && k.y < flow[i - 1].y + flow[i - 1].h - 1 && k.y + k.h > flow[i - 1].y + 1));
  const pd = pad.slice();
  if (horiz) {
    P.layoutMode = "HORIZONTAL";
    const gaps = flow.slice(1).map((k, i) => k.x - (flow[i].x + flow[i].w));
    P.itemSpacing = htmlMapMode(gaps);
    pd[3] += Math.max(0, flow[0].x - cx);
    const t = flow[0].y - cy, b = cy + ch - (flow[0].y + flow[0].h);
    P.counterAxisAlignItems = t > 1 && Math.abs(t - b) <= 1 ? "CENTER" : t > 1 && b <= 1 ? "MAX" : "MIN";
    if (P.counterAxisAlignItems === "MIN") pd[0] += Math.max(0, t);
  } else {
    P.layoutMode = "VERTICAL";
    const gaps = flow.slice(1).map((k, i) => k.y - (flow[i].y + flow[i].h));
    P.itemSpacing = htmlMapMode(gaps);
    if (gaps.length && Math.max.apply(null, gaps) - Math.min.apply(null, gaps) > 1.5) {
      // T-134: different margins between block children: the smallest is the spacing, the rest goes to the next child (padding or a wrapper, as for flex)
      if (gaps.every((g) => g >= -0.5)) htmlMapMargins(c, n, P, flow, kids, { row: false, edges: false, gap: null, hug: false });
      else warn("uneven-margin", "block children have different margins " + gaps.map(Math.round).join(","));
    }
    pd[0] += Math.max(0, flow[0].y - cy);
    const last = flow[flow.length - 1];
    if (!htmlMapDsz(n.declared && n.declared.height) || htmlMapDsz(n.declared.height).k !== "px") pd[2] += Math.max(0, cy + ch - (last.y + last.h));
    const fills = flow.filter((k) => k.sizingH === "FILL");
    let el = 0, er = 0;
    if (fills.length) {
      el = Math.max(0, fills[0].x - cx);
      er = Math.max(0, cx + cw - (fills[0].x + fills[0].w));
      if (fills.some((k) => Math.abs(k.x - cx - el) > 1 || Math.abs(cx + cw - k.x - k.w - er) > 1)) warn("uneven-margin", "FILL children have different side margins");
      pd[3] += el; pd[1] += er;
    }
    const votes = { MIN: 0, CENTER: 0, MAX: 0 };
    flow.filter((k) => k.sizingH !== "FILL").forEach((k) => {
      const l = k.x - cx - el, r = cx + cw - er - (k.x + k.w);
      if (l > 1 || r > 1) votes[l > 1 && Math.abs(l - r) <= 1 ? "CENTER" : l > 1 && r <= 1 ? "MAX" : "MIN"]++;
    });
    const top = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0];
    if (votes[top]) P.counterAxisAlignItems = top;
  }
  P.padding = pd.map(htmlMapR2);
}

// One child laid over an empty container: alignment on both axes + padding from the nearest edge.
function htmlMapOverlay(n, P, k) {
  const bw = n.style.borderWidth || [0, 0, 0, 0], pad = n.padding.slice();
  const cx = P.x + bw[3] + pad[3], cy = P.y + bw[0] + pad[0];
  const cw = P.w - bw[1] - bw[3] - pad[1] - pad[3], ch = P.h - bw[0] - bw[2] - pad[0] - pad[2];
  const ax = (a, b, ia, ib) => (a > 1 && Math.abs(a - b) <= 1 ? "CENTER" : a <= b ? "MIN" : "MAX");
  const l = k.x - cx, r = cx + cw - (k.x + k.w), t = k.y - cy, b = cy + ch - (k.y + k.h);
  const ah = ax(l, r), av = ax(t, b);
  if (ah === "MIN") pad[3] += Math.max(0, l); else if (ah === "MAX") pad[1] += Math.max(0, r);
  if (av === "MIN") pad[0] += Math.max(0, t); else if (av === "MAX") pad[2] += Math.max(0, b);
  P.layoutMode = "VERTICAL"; P.primaryAxisAlignItems = av; P.counterAxisAlignItems = ah; P.padding = pad.map(htmlMapR2);
  k.positioning = "AUTO"; k.sizingH = "HUG"; k.sizingV = "HUG";
  if (k.type === "TEXT") k.text.autoResize = "WIDTH_AND_HEIGHT";
  htmlMapHugText(k);
}

function htmlMapOverlaps(a, b) {
  return Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1;
}
function htmlMapClose(a, b) {
  return Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.w - b.w) <= 1 && Math.abs(a.h - b.h) <= 1;
}

// T-105 follow-up (ADR-004 p. 3): size and constraints of an ABSOLUTE child. Declared px: FIXED; 100% or both opposite sides: FIXED +
// STRETCH (FILL does not exist for an ABSOLUTE child); undeclared: HUG for an Auto Layout frame or a one-line text, FIXED for a leaf.
function htmlMapAbsSize(k) {
  const d = (k._n && k._n.declared) || {};
  const set = (a) => d[a] !== undefined || d.inset !== undefined;
  const axis = (dim, lo, hi) => {
    const sz = htmlMapDsz(d[dim]);
    const px = sz && (sz.k === "px" || sz.k === "other");
    const l = set(lo), r = set(hi);
    if (px) return { s: "FIXED", c: r && !l ? "MAX" : "MIN" };
    if ((sz && sz.k === "fill") || (l && r)) return { s: "FIXED", c: "STRETCH" };
    const hug = (k.type === "FRAME" && k.layoutMode !== "NONE") || (k.type === "TEXT" && !(k._m && k._m.multi));
    return { s: hug ? "HUG" : "FIXED", c: r && !l ? "MAX" : "MIN" };
  };
  const h = axis("width", "left", "right"), v = axis("height", "top", "bottom");
  k.sizingH = h.s; k.sizingV = v.s; k.constraints = { h: h.c, v: v.c };
  if (k.type === "TEXT") k.text.autoResize = h.s === "HUG" ? "WIDTH_AND_HEIGHT" : "HEIGHT";
  htmlMapHugText(k);
}

// Element -> list of plan nodes (empty: nothing; one: node; collapsed wrappers give their child instead).
function htmlMapNode(c, n, pc, isRoot) {
  if (n.tag === "#text") return [htmlMapTextNode(c, n, [n], null, pc, false)];
  if (n.tag === "svg" || n.tag === "img") {
    const p = htmlMapBase(c, n, n.tag === "svg" ? "SVG" : "IMAGE");
    if (n.tag === "svg") p.build.svg = n.svg || null; else { p.build.img = n.src || null; p.build.fit = n.objectFit || null; p.fills = [{ type: "IMAGE", hex: null, opacity: 1, var: null }]; }
    htmlMapPaintInto(p, n);
    if (n.tag === "svg") p.fills = [];
    htmlMapSetSize(p, n, pc);
    c.stats.leaf++;
    return [p];
  }
  const own = htmlMapCtx(n);
  const paint = htmlMapPaint(n);
  const pad = n.padding || [0, 0, 0, 0];
  const hasPad = pad.some((v) => v > 0);
  const contentBox = { x: n.rect.x + ((n.style.borderWidth || [0, 0, 0, 0])[3] || 0) + pad[3], w: n.rect.w - pad[1] - pad[3] };
  let kids;
  if (htmlMapTextual(c, n)) {
    const pieces = htmlMapPieces(c, n, []);
    if (!paint && !hasPad && !isRoot) {
      c.stats.collapsed++;
      return [htmlMapTextNode(c, n, pieces, null, pc, true)];
    }
    kids = [htmlMapTextNode(c, n, pieces, contentBox, own, false)];
  } else {
    kids = [];
    for (const k of c.kids[n.id] || []) {
      if (k.display === "inline" && k.tag !== "svg" && k.tag !== "img" && (c.kids[k.id] || []).length === 0) continue;
      kids.push.apply(kids, htmlMapNode(c, k, own, false));
    }
  }
  if (own.mode === "block") htmlMapOwnLine(n, kids);
  if (!isRoot && !paint && !hasPad && !n.component) {
    if (kids.length === 1 && kids[0].positioning !== "ABSOLUTE" && htmlMapClose(kids[0], htmlMapBase(c, n, "FRAME"))) {
      c.stats.collapsed++;
      htmlMapSetSize(kids[0], n, pc);
      kids[0]._mg = n.margin;
      if (n.name && kids[0].type !== "TEXT") kids[0].name = n.name;
      return [kids[0]];
    }
    if (kids.length === 0 && !(n.rect.w > 0 && n.rect.h > 0)) { c.stats.collapsed++; return []; }
  }
  const P = htmlMapBase(c, n, "FRAME");
  htmlMapPaintInto(P, n);
  P.children = kids;
  // absolute: explicit position or overlap with an earlier flow sibling in both axes
  let flow = [];
  let abs = [];
  kids.forEach((k) => {
    const kn = k._n;
    if (kn.position === "absolute" || kn.position === "fixed" || flow.some((f) => htmlMapOverlaps(f, k))) abs.push(k); else flow.push(k);
  });
  // an image covering the whole container under overlays: the container takes the image as its fill
  if (abs.length && flow.length === 1 && flow[0].type === "IMAGE" && !htmlMapSvgSrc(flow[0].build.img) && htmlMapClose(flow[0], P) && !P.fills.some((f) => f.type === "IMAGE")) {
    P.fills.push(flow[0].fills[0]);
    P.build.img = flow[0].build.img;
    P.children = kids = abs;
    flow = [];
  }
  // a single overlay in an otherwise empty container: Auto Layout with padding/alignment instead of ABSOLUTE
  let overlay = null;
  if (!flow.length && abs.length === 1 && !n.grid && !n.flex) {
    overlay = abs[0];
    abs = [];
    flow = [overlay];
    c.stats.overlay++;
  }
  abs.forEach((k) => {
    k.positioning = "ABSOLUTE"; htmlMapAbsSize(k);
    c.warn.push({ dom: k.dom, code: "absolute", msg: k._n.position ? "position " + k._n.position : "inferred from overlap with a sibling" });
  });
  if (n.grid) {
    if (typeof htmlGridApply === "function") htmlGridApply(c, n, P, flow, pad); // html-grid.js (F9 9.4)
    else { P.layoutMode = "HORIZONTAL"; P.layoutWrap = "WRAP"; P.itemSpacing = n.grid.colGap; P.counterAxisSpacing = n.grid.rowGap; P.padding = pad.slice(); }
  } else if (n.flex) {
    P.layoutMode = n.flex.dir === "row" ? "HORIZONTAL" : "VERTICAL";
    P.itemSpacing = n.flex.gap; P.padding = pad.slice();
    P.primaryAxisAlignItems = n.flex.justify === "space-between" || n.flex.justify === "space-around" || n.flex.justify === "space-evenly" ? "SPACE_BETWEEN" : htmlMapAlign(n.flex.justify);
    P.counterAxisAlignItems = htmlMapAlign(n.flex.align);
    const cross = isRoot ? "FIXED" : htmlMapAxis(n, pc, n.flex.dir === "row" ? "v" : "h"); // T-117
    if (flow.length) flow = htmlMarginBox(c, n, P, flow, kids, !isRoot && cross === "HUG", cross === "FIXED" || (n.flex.dir !== "row" && cross === "FILL"));
    if (!n.flex.wrap && flow.length >= 1 && P.primaryAxisAlignItems !== "SPACE_BETWEEN") htmlMapMargins(c, n, P, flow, kids, { row: n.flex.dir === "row", edges: true, gap: n.flex.gap, hug: !isRoot && htmlMapAxis(n, pc, n.flex.dir === "row" ? "h" : "v") === "HUG" && !(n.declared && n.declared[n.flex.dir === "row" ? "min-width" : "min-height"]) });
    if (typeof htmlGridNative === "function") htmlGridNative(n, P, flow, kids, pc, abs); // html-grid.js (T-134)
    if (n.flex.wrap) {
      P.layoutWrap = "WRAP";
      const rows = [];
      flow.forEach((k) => { const r = rows[rows.length - 1]; if (r && Math.abs(r.y - k.y) < 2) r.b = Math.max(r.b, k.y + k.h); else rows.push({ y: k.y, b: k.y + k.h }); });
      const rg = rows.slice(1).map((r, i) => r.y - rows[i].b);
      P.counterAxisSpacing = rg.length ? htmlMapMode(rg) : n.flex.gap;
    }
  } else if (overlay) {
    htmlMapOverlay(n, P, overlay);
  } else if (flow.length) {
    htmlMapFlow(c, n, P, flow, kids);
  } else P.padding = pad.slice();
  P.clips = !!n.overflow && /hidden|clip|auto|scroll/.test(n.overflow);
  if (P.layoutMode !== "NONE") c.stats.auto_layout++;
  c.stats.frames++;
  if (!isRoot) htmlMapSetSize(P, n, pc);
  // truncated text takes the container's width (it can only truncate against a width), unless the container hugs it
  kids.forEach((k) => {
    if (k.type === "TEXT" && k.text.maxLines && k.positioning !== "ABSOLUTE" && P.layoutMode !== "NONE") {
      k.sizingH = P.sizingH === "HUG" ? "FIXED" : "FILL"; k.text.autoResize = "HEIGHT";
    }
  });
  htmlMapHugText(P);
  return [P];
}

function htmlMapClean(p, c) {
  if (typeof htmlDsPlan === "function") htmlDsPlan(p, c);
  delete p._n; delete p._m; delete p._mg;
  c.count++;
  if (p.positioning === "ABSOLUTE") c.stats.absolute++;
  if (p.type === "TEXT") c.stats.text++;
  p.children.forEach((k) => htmlMapClean(k, c));
}

function htmlMap(tree, opts) {
  const c = { kids: {}, warn: [], dsw: new Map(), count: 0, stats: { frames: 0, auto_layout: 0, absolute: 0, collapsed: 0, text: 0, leaf: 0, overlay: 0 } };
  const nodes = tree.nodes || [];
  let root = null;
  nodes.forEach((n) => { c.kids[n.id] = c.kids[n.id] || []; if (n.parent == null) root = n; else (c.kids[n.parent] = c.kids[n.parent] || []).push(n); });
  if (!root) throw new Error("htmlMap: tree has no root node");
  c.ox = root.rect.x; c.oy = root.rect.y;
  const out = htmlMapNode(c, root, { mode: "none", align: "normal" }, true);
  const r = out[0];
  r.x = 0; r.y = 0;
  r.w = (tree.viewport && tree.viewport.w) || root.rect.w;
  r.h = (tree.page && tree.page.h) || root.rect.h;
  r.sizingH = "FIXED"; r.sizingV = "FIXED"; r.positioning = "AUTO";
  r.clips = true; // T-138: the browser window crops the page; shadows past the edge must not grow the frame's export bounds
  htmlMapClean(r, c);
  if (typeof htmlDsWarnFlush === "function") htmlDsWarnFlush(c.dsw, c.warn);
  return { root: r, count: c.count, warnings: c.warn, stats: c.stats };
}
// html-margin.js: css margins of flex children and of block-flow children. A part of the plugin scope (no import/export),
// called from htmlMapNode / htmlMapFlow; works on the plan only (pure).
// T-105 / T-134: margins of flex children and of block-flow children (ADR-004 p. 3). The gap between neighbours = css gap + margins. The smallest
// gap is the container's itemSpacing (equal margins end up there); a bigger one is a margin on that child: padding of the child if it is an
// unpainted Auto Layout frame, otherwise a wrapper frame with a warning. Main axis only; the other axis, wrap and space-between: htmlMarginBox.
// T-134: the margin before the first child and after the last one go to the container's padding (leading: container aligned to the start
// or hugging; trailing: aligned to the end or hugging, because otherwise the free space is not a margin).
// o: { row, edges (leading / trailing margin too: flex only), gap (css gap of a flex container; null for block flow: the smallest gap wins), hug }
// padding that came from a margin, not from css padding (side 0..3 = top, right, bottom, left): build.marginPad, for the measure and for token binding
function htmlMapMarginPad(p, side, v) {
  p.build.marginPad = p.build.marginPad || [0, 0, 0, 0];
  p.build.marginPad[side] = htmlMapR2(p.build.marginPad[side] + v);
}
function htmlMapMargins(c, n, P, flow, kids, o) {
  const row = o.row, side = row ? 3 : 0, far = row ? 1 : 2;
  const pos = (k) => (row ? k.x : k.y), len = (k) => (row ? k.w : k.h);
  const snap = (v) => (Math.abs(v - Math.round(v)) <= 0.05 ? Math.round(v) : htmlMapR2(v));
  const gaps = flow.slice(1).map((k, i) => pos(k) - (pos(flow[i]) + len(flow[i])));
  if (gaps.some((g) => g < -0.5)) return;
  if (gaps.length) {
    let lo = Math.min.apply(null, gaps);
    if (o.gap !== null && Math.max.apply(null, gaps) - lo > 1 && o.gap <= lo + 0.5) lo = o.gap; // unequal: the css gap stays the spacing, margins go to the children
    P.itemSpacing = snap(lo);
    flow.slice(1).forEach((k, i) => {
      const extra = htmlMapR2(gaps[i] - lo);
      if (extra <= 1) return;
      const bare = k.type === "FRAME" && k.layoutMode !== "NONE" && !k.fills.length && !k.strokes.length && !k.effects.length;
      if (bare) {
        k.padding[side] = htmlMapR2(k.padding[side] + extra);
        htmlMapMarginPad(k, side, extra);
        if (row) { k.x = htmlMapR2(k.x - extra); k.w = htmlMapR2(k.w + extra); } else { k.y = htmlMapR2(k.y - extra); k.h = htmlMapR2(k.h + extra); }
        return;
      }
      htmlMarginWrap(c, k, kids, row ? [0, 0, 0, extra] : [extra, 0, 0, 0], row);
    });
  }
  if (!o.edges) return; // block flow keeps its own edge rules (htmlMapFlow)
  const bw = (n.style && n.style.borderWidth) || [0, 0, 0, 0];
  const first = flow[0], last = flow[flow.length - 1], pa = P.primaryAxisAlignItems;
  const lead = htmlMapR2(pos(first) - ((row ? P.x : P.y) + bw[side] + P.padding[side]));
  const trail = htmlMapR2(((row ? P.x + P.w : P.y + P.h) - bw[far] - P.padding[far]) - (pos(last) + len(last)));
  if (lead > 1 && (o.hug || pa === "MIN")) { P.padding[side] = snap(P.padding[side] + lead); htmlMapMarginPad(P, side, lead); }
  if (trail > 1 && (o.hug || pa === "MAX")) { P.padding[far] = snap(P.padding[far] + trail); htmlMapMarginPad(P, far, trail); }
}

// the child in a frame of its own whose padding is the margin m [top, right, bottom, left]
function htmlMarginWrap(c, k, kids, m, row) {
  const w = htmlMapBase(c, k._n, "FRAME");
  w.dom = null; w.id = k.id + "m"; w.name = k.name + " margin"; w.opacity = 1;
  w.x = k.x; w.y = k.y; w.w = k.w; w.h = k.h;
  w.layoutMode = row ? "HORIZONTAL" : "VERTICAL";
  w.sizingH = k.sizingH; w.sizingV = k.sizingV; w.children = [k];
  htmlMarginGrow(w, m);
  kids[kids.indexOf(k)] = w;
  c.stats.frames++; c.stats.auto_layout++;
  c.warn.push({ dom: k.dom, code: "margin-wrapper", msg: "margin " + m.filter((v) => v > 0).join(" ") + " px around this node needs a wrapper layer" });
  return w;
}
function htmlMarginGrow(p, m) { // the frame grows outwards by m, its content stays in place
  m.forEach((v, side) => { if (v) { p.padding[side] = htmlMapR2(p.padding[side] + v); htmlMapMarginPad(p, side, v); } });
  p.x = htmlMapR2(p.x - m[3]); p.y = htmlMapR2(p.y - m[0]);
  p.w = htmlMapR2(p.w + m[1] + m[3]); p.h = htmlMapR2(p.h + m[0] + m[2]);
}

// T-117: computed margins of flex children (walker: node.margin) that spacing between neighbours cannot express: across the axis, and on both
// axes in a wrapping or space-between container. What all children share goes to the container's padding (and to the spacing of a wrapping one),
// the rest is padding of the child or a wrapper. Runs before htmlMapMargins. Returns the flow with the wrappers in place.
// hugs: the container's cross size follows its content; fixed: it surely does not (then equal auto margins may become CENTER).
function htmlMarginBox(c, n, P, flow, kids, hugs, fixed) {
  const mg = flow.map((k) => ((k._mg !== undefined ? k._mg : k._n.margin) || [0, 0, 0, 0]).slice());
  if (!mg.some((m) => m.some((v) => v)) || mg.some((m) => m.some((v) => v < 0))) return flow; // negative: an overlap, not a padding
  const row = n.flex.dir === "row", wrap = n.flex.wrap;
  const between = !wrap && flow.length > 1 && n.flex.justify === "space-between";
  const lead = row ? 3 : 0, trail = row ? 1 : 2, cl = row ? 0 : 3, ct = row ? 2 : 1;
  const len = (k) => (row ? k.h : k.w), fill = (k) => (row ? k.sizingV : k.sizingH) === "FILL";
  const bw = (n.style && n.style.borderWidth) || [0, 0, 0, 0];
  const inner = len(P) - bw[cl] - bw[ct] - P.padding[cl] - P.padding[ct];
  const zero = (a, b) => mg.forEach((m) => { m[a] = 0; m[b] = 0; });
  const pad = (side, v) => { if (v) { P.padding[side] = htmlMapR2(P.padding[side] + v); htmlMapMarginPad(P, side, v); } };
  const shared = (side) => { const v = Math.min.apply(null, mg.map((m) => m[side])); mg.forEach((m) => { m[side] = htmlMapR2(m[side] - v); }); pad(side, v); return v; };
  if (P.counterAxisAlignItems === "BASELINE") zero(cl, ct); // the baseline of a wrapper is not the child's
  if (!wrap && !hugs) {
    // margin auto on both sides: the used values are equal and fill the container
    const centered = (k, i) => mg[i][cl] > 1 && Math.abs(mg[i][cl] - mg[i][ct]) <= 1 && Math.abs(len(k) + mg[i][cl] + mg[i][ct] - inner) <= 1;
    if (fixed && flow.some(centered) && flow.every((k, i) => centered(k, i) || (!mg[i][cl] && !mg[i][ct] && Math.abs(len(k) - inner) <= 1))) {
      P.counterAxisAlignItems = "CENTER"; zero(cl, ct);
    }
  }
  shared(cl); shared(ct);
  if (!wrap) flow.forEach((k, i) => { // a margin on the free side moves nothing, unless it stretches a hugging container
    if (fill(k) || P.counterAxisAlignItems === "CENTER") return;
    const free = P.counterAxisAlignItems === "MAX" ? cl : ct;
    if (!hugs || len(k) + mg[i][cl] + mg[i][ct] < inner - 1) mg[i][free] = 0;
  });
  if (wrap) P.itemSpacing = htmlMapR2(P.itemSpacing + shared(lead) + shared(trail));
  else if (between) {
    const last = mg.length - 1;
    pad(lead, mg[0][lead]); pad(trail, mg[last][trail]);
    const inside = mg.slice(1).map((m, i) => htmlMapR2(mg[i][trail] + m[lead])), lo = Math.min.apply(null, inside);
    zero(lead, trail);
    inside.forEach((v, i) => { mg[i + 1][lead] = htmlMapR2(v - lo); }); // equal ones only take from the free space
  } else zero(lead, trail); // htmlMapMargins reads them from the boxes
  return flow.map((k, i) => {
    const m = mg[i].map((v) => (v > 1 ? v : 0));
    if (!m.some((v) => v)) return k;
    if (!(k.type === "FRAME" && k.layoutMode !== "NONE" && !k.fills.length && !k.strokes.length && !k.effects.length)) return htmlMarginWrap(c, k, kids, m, row);
    htmlMarginGrow(k, m);
    return k;
  });
}
// html-grid.js (T-077, F9 9.4): CSS grid without native GRID (contract planning/fable/F9_контракт.md, section 4, rules 1-3).
// A part of the plugin scope (no import/export), prefix htmlGrid*. Called from htmlMapNode; works on the plan only (pure).
// htmlGridStrategy() is the ONE extension point: the native layoutMode GRID (when the live probe passes) is a new return value there.
function htmlGridTracks(cols) { // computed "468px 468px" -> [468, 468]; anything not px -> []
  const t = String(cols || "").trim().split(/\s+/).filter(Boolean);
  const v = t.map((x) => (/^-?[\d.]+px$/.test(x) ? parseFloat(x) : NaN));
  return t.length && v.every((x) => !isNaN(x)) ? v : [];
}
function htmlGridSpan(v) { // "span 2" | "1 / 3" | "1 / span 2" -> 2; anything else 1
  const s = String(v == null ? "" : v);
  let m = /span\s+(\d+)/.exec(s);
  if (m) return Math.max(1, +m[1]);
  m = /^\s*(-?\d+)\s*\/\s*(-?\d+)\s*$/.exec(s);
  return m && +m[2] > +m[1] ? +m[2] - +m[1] : 1;
}
// flexible (fr / % / minmax) tracks: from the authored template when the walker gave it, else "the tracks fill the container"
function htmlGridFlex(n, tr, inner) {
  const d = (n.declared || {})["grid-template-columns"];
  if (d) {
    const m = /^repeat\(\s*(\d+)\s*,(.*)\)$/.exec(String(d).trim());
    const one = m ? m[2].trim() : String(d).trim();
    const parts = one.split(/\s+(?![^(]*\))/).filter(Boolean);
    const list = m ? Array.from({ length: +m[1] }, () => parts).reduce((a, b) => a.concat(b), []) : parts;
    if (list.length === tr.length) return list.map((x) => !/^-?[\d.]+px$/.test(x));
    return tr.map(() => true);
  }
  const sum = tr.reduce((a, b) => a + b, 0) + (n.grid.colGap || 0) * (tr.length - 1);
  return tr.map(() => Math.abs(sum - inner) <= 3);
}
// rows by vertical overlap of the flow children (align-items does not matter), each row sorted by x
function htmlGridRows(flow) {
  const rows = [];
  flow.slice().sort((a, b) => a._n.rect.y - b._n.rect.y || a._n.rect.x - b._n.rect.x).forEach((k) => {
    const r = rows[rows.length - 1], y = k._n.rect.y;
    if (r && y < r.b - 1) { r.k.push(k); r.b = Math.max(r.b, y + k._n.rect.h); } else rows.push({ k: [k], b: y + k._n.rect.h });
  });
  return rows.map((r) => r.k.sort((a, b) => a._n.rect.x - b._n.rect.x));
}
function htmlGridInfo(n, flow, pad) {
  const tr = htmlGridTracks(n.grid.cols);
  if (!tr.length) return null;
  const gap = n.grid.colGap || 0, left = n.rect.x + pad[3], inner = n.rect.w - pad[1] - pad[3];
  const starts = [];
  tr.reduce((x, w) => { starts.push(x); return x + w + gap; }, left);
  const rows = htmlGridRows(flow);
  const col = (k) => { // start track and span of a child
    let best = 0;
    starts.forEach((s, i) => { if (Math.abs(s - k._n.rect.x) < Math.abs(starts[best] - k._n.rect.x)) best = i; });
    const sp = Math.min(htmlGridSpan((k._n.declared || {})["grid-column"]), tr.length - best);
    return { i: best, n: sp };
  };
  const span = flow.some((k) => col(k).n > 1 || htmlGridSpan((k._n.declared || {})["grid-row"]) > 1);
  const equal = Math.max.apply(null, tr) - Math.min.apply(null, tr) <= 1;
  return { tr: tr, gap: gap, rows: rows, span: span, equal: equal, col: col, flex: htmlGridFlex(n, tr, inner), left: left, count: flow.length };
}
function htmlGridStrategy(g) { // "single" | "wrap" | "rows"; the native GRID joins here later
  if (g.count <= g.tr.length && g.rows.length <= 1) {
    let end = 0;
    if (g.rows[0] && g.rows[0].every((k) => { const c = g.col(k); const ok = c.i === end; end = c.i + c.n; return ok; })) return "single";
  }
  return g.equal && !g.span ? "wrap" : "rows";
}
// width of a child over its tracks; FILL only when its tracks are flexible and the row fills the container
function htmlGridSize(k, g, c, full) {
  const w = g.tr.slice(c.i, c.i + c.n).reduce((a, b) => a + b, 0) + g.gap * (c.n - 1);
  if (k.sizingH === "FIXED" && k.type !== "TEXT") return; // an own declared width stays
  const fill = full && g.flex.slice(c.i, c.i + c.n).every(Boolean);
  k.sizingH = fill ? "FILL" : "FIXED";
  if (!fill) k.w = w;
  if (k.type === "TEXT") k.text.autoResize = "HEIGHT";
}
// CSS names of the gap tokens: row-gap / column-gap, or the shorthand "gap: row column" (needs html-ds.js; null without it)
function htmlGridGapTokens(c, n, P) {
  const d = n.declared || {};
  if (typeof htmlDsName !== "function" || typeof htmlDsSplit !== "function") return null;
  const gp = d.gap ? htmlDsSplit(d.gap).map((x) => htmlDsName(x, c, P)) : [];
  return { row: d["row-gap"] ? htmlDsName(d["row-gap"], c, P) : gp[0] || null, col: d["column-gap"] ? htmlDsName(d["column-gap"], c, P) : (gp.length > 1 ? gp[1] : gp[0]) || null };
}
function htmlGridApply(c, n, P, flow, pad) {
  P.padding = pad.slice();
  const g = htmlGridInfo(n, flow, pad);
  if (!g) { // no px tracks from the walker: the F8 behaviour
    P.layoutMode = "HORIZONTAL"; P.layoutWrap = "WRAP"; P.itemSpacing = n.grid.colGap; P.counterAxisSpacing = n.grid.rowGap;
    return;
  }
  const how = htmlGridStrategy(g);
  P.build.grid = n.grid.cols;
  if (how === "single" || how === "wrap") {
    P.layoutMode = "HORIZONTAL"; P.itemSpacing = g.gap;
    if (how === "wrap") { P.layoutWrap = "WRAP"; P.counterAxisSpacing = n.grid.rowGap; }
    const last = flow.length ? g.col(g.rows[0] ? g.rows[0][g.rows[0].length - 1] : flow[0]) : { i: 0, n: 0 };
    const full = how === "single" && last.i + last.n === g.tr.length; // empty tracks at the end: children must not stretch over them
    flow.forEach((k) => htmlGridSize(k, g, g.col(k), full));
    return;
  }
  // rows: VERTICAL of "row N" frames, every row is a one-row grid (rule 1)
  P.layoutMode = "VERTICAL"; P.itemSpacing = n.grid.rowGap; P.counterAxisSpacing = n.grid.rowGap;
  const gt = htmlGridGapTokens(c, n, P); // tokens by meaning: row-gap -> the stack, column-gap -> every row frame
  if (gt) { P.build.gapBound = true; if (gt.row) P.bound.itemSpacing = gt.row; }
  const out = P.children.filter((k) => flow.indexOf(k) < 0);
  g.rows.forEach((ks, i) => {
    const cols = ks.map((k) => g.col(k));
    let end = cols[0].i, full = cols[0].i === 0;
    cols.forEach((x) => { if (x.i !== end) full = false; end = x.i + x.n; });
    full = full && end === g.tr.length;
    ks.forEach((k, j) => htmlGridSize(k, g, cols[j], full));
    const top = Math.min.apply(null, ks.map((k) => k.y)), bot = Math.max.apply(null, ks.map((k) => k.y + k.h));
    const lead = Math.max(0, cols[0].i ? Math.round(ks[0]._n.rect.x - g.left) : 0);
    out.push({
      id: "p" + n.id + "r" + (i + 1), dom: null, name: "row " + (i + 1), type: "FRAME", x: ks[0].x - lead, y: top, w: htmlMapR2(n.rect.w - pad[1] - pad[3]), h: htmlMapR2(bot - top), visible: true,
      layoutMode: "HORIZONTAL", layoutWrap: "NO_WRAP", itemSpacing: g.gap, counterAxisSpacing: 0, padding: [0, 0, 0, lead],
      primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", sizingH: "FILL", sizingV: "HUG", positioning: "AUTO",
      opacity: 1, clips: false, fills: [], strokes: [], strokeWeight: 0, radius: [0, 0, 0, 0], effects: [], bound: {}, component: null, text: null,
      build: { tokens: {}, componentHint: null }, children: ks
    });
    if (gt && gt.col) out[out.length - 1].bound.itemSpacing = gt.col;
    c.stats.frames++; c.stats.auto_layout++;
  });
  P.children = out;
  c.warn.push({ dom: n.id, code: "grid_rows", msg: "grid with spans or unequal tracks: " + g.rows.length + " row frames" });
}

// T-134 (decision 25.11): a flex row whose children ALL grow with unequal flex-grow (flex: 2 / flex: 1) is a native Figma GRID with FLEX columns:
// Auto Layout FILL splits the space equally, a grid keeps 2:1. Plan: layoutMode stays HORIZONTAL (older Figma gets the plain row), build.grid = { cols, gap }
// tells the builder. Only when the row really fills its container in those proportions with the css gap between children (no margins, no free space);
// equal grows, fixed widths mixed with grow, wrap, absolute children and hugging rows stay as they were.
function htmlGridNative(n, P, flow, kids, pc, abs) {
  if (n.flex.dir !== "row" || n.flex.wrap || flow.length < 2 || abs.length || P.layoutMode !== "HORIZONTAL" || P.primaryAxisAlignItems === "SPACE_BETWEEN") return;
  if (!flow.every((k) => kids.indexOf(k) >= 0 && k._n && htmlMapGrow(k._n.declared || {}) > 0)) return;
  const g = flow.map((k) => htmlMapGrow(k._n.declared || {}));
  if (Math.max.apply(null, g) - Math.min.apply(null, g) < 0.001) return;
  if (htmlMapAxis(n, pc, "h") === "HUG") return;
  const bw = (n.style && n.style.borderWidth) || [0, 0, 0, 0];
  const inner = P.w - bw[1] - bw[3] - P.padding[1] - P.padding[3];
  const sw = flow.reduce((a, k) => a + k.w, 0), sg = g.reduce((a, b) => a + b, 0);
  if (Math.abs(sw + n.flex.gap * (flow.length - 1) - inner) > 2) return;
  if (!flow.slice(1).every((k, i) => Math.abs(k.x - (flow[i].x + flow[i].w) - n.flex.gap) <= 1)) return;
  // css shares the free space by grow on top of each child's padding + border (basis 0): outer_i = pb_i + g_i / sum(g) * (inner - gaps - sum(pb))
  const pb = flow.map((k) => { const b = (k._n.style && k._n.style.borderWidth) || [0, 0, 0, 0]; return k.padding[1] + k.padding[3] + b[1] + b[3]; });
  const free = inner - n.flex.gap * (flow.length - 1) - pb.reduce((a, b) => a + b, 0);
  if (!flow.every((k, i) => Math.abs(k.w - (pb[i] + (g[i] / sg) * free)) <= 1.5)) return;
  // a Figma FLEX track shares the whole width by its value, padding included: equal to the grow ratio without padding, else the measured widths
  const exact = flow.every((k, i) => Math.abs(k.w / sw - g[i] / sg) <= 0.002);
  P.build.grid = { cols: exact ? g : flow.map((k) => htmlMapR2(k.w)), gap: n.flex.gap };
}
// html-ds.js (T-077, F9 9.1): design system of the file for figma_html (contract: planning/fable/F9_контракт.md, sections 0 and 1).
// A part of the plugin scope (no import/export), prefix htmlDs*. Two halves:
//  - map side (runs in htmlMap): htmlDsPlan(p, c) reads the CSS names of var(--token) from the walker's `declared` and writes them into the plan
//    (fills[i].var, strokes[i].var, bound.*). Only explicit var() marks count, nothing is guessed from values.
//  - build side (runs in htmlBuild): htmlDsIndex() indexes the local variables once per call, htmlDsPaints / htmlDsBindNode replace a name by the found variable.
// components (9.2, lazy) and textStyles (9.3) of the index: see htmlDsComponents and htmlDsTextStyles.
// html-map.js and html-build.js call into this file through `typeof htmlDsX === "function"` guards (tests may load them alone).

// ---------- names ----------
// One normalization for everything: lower case, separators / . _ - space become "-", no leading "--".
function htmlDsNorm(s) { return String(s || "").toLowerCase().replace(/[\/._\s-]+/g, "-").replace(/^-+|-+$/g, ""); }

// Warnings of one code and one name are merged: "var_not_found --accent-hover x6".
function htmlDsWarnAdd(bag, p, code, name, extra) {
  const k = code + "|" + name;
  const e = bag.get(k);
  if (e) e.n++; else bag.set(k, { n: 1, id: p && p.id !== undefined ? p.id : null, dom: p && p.dom !== undefined ? p.dom : null, code, name, extra: extra || "" });
}
function htmlDsWarnFlush(bag, out) {
  bag.forEach((e) => out.push({ id: e.id, dom: e.dom, code: e.code, msg: (e.name + (e.extra ? " " + e.extra : "") + (e.n > 1 ? " x" + e.n : "")).slice(0, 300) }));
  bag.clear();
}

// ---------- map side: CSS names into the plan ----------
// Top-level whitespace split of a CSS value (parentheses stay whole).
function htmlDsSplit(s) {
  const out = [];
  let cur = "", depth = 0;
  for (const ch of String(s || "")) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (/\s/.test(ch) && depth === 0) { if (cur) out.push(cur); cur = ""; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function htmlDsBox4(parts) {
  const q = parts;
  if (!q.length) return [null, null, null, null];
  if (q.length === 1) return [q[0], q[0], q[0], q[0]];
  if (q.length === 2) return [q[0], q[1], q[0], q[1]];
  if (q.length === 3) return [q[0], q[1], q[2], q[1]];
  return q.slice(0, 4);
}
// One value part: var(--x) / var(--x, fallback) gives the name (rule 5); a calc/min/max/clamp around a var is reported and not bound.
function htmlDsName(part, c, p) {
  if (!part) return null;
  const m = /^var\(\s*(--[\w-]+)\s*(?:,[\s\S]*)?\)$/.exec(part);
  if (m) return m[1];
  if (/\b(calc|min|max|clamp)\(/.test(part) && /var\(\s*--/.test(part) && c && c.dsw) htmlDsWarnAdd(c.dsw, p, "var_expr", /var\(\s*(--[\w-]+)/.exec(part)[1], "calc");
  return null;
}
const HTML_DS_BORDER_STYLE = /^(solid|dashed|dotted|double|groove|ridge|inset|outset|hidden|none)$/;
const HTML_DS_RADIUS = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"];

function htmlDsPlan(p, c) {
  if (typeof htmlInstPlan === "function") htmlInstPlan(p, c);
  const n = p._n;
  if (p.type === "TEXT" && p.text && n && n.classes && n.classes.length) p.text.cls = n.classes.slice(); // 9.3: class names for the text style lookup
  if (!n || p.dom == null || !n.declared) return; // wrappers made by the mapper have no DOM node of their own
  const d = n.declared;
  const isFrame = p.type === "FRAME";
  // fills: the background of a frame, only a plain solid (gradient: silent, calc: var_expr)
  if (isFrame && p.fills.length && p.fills[0].type === "SOLID") {
    const bg = d["background-color"] || d.background;
    if (bg && !/gradient\(|url\(/.test(bg)) p.fills[0].var = htmlDsName(htmlDsSplit(bg).length === 1 ? bg.trim() : null, c, p);
  }
  // strokes: the color part of border / border-color, the width part of border / border-width
  let wName = null, cName = null;
  const bc = d["border-color"];
  if (bc) cName = htmlDsName(htmlDsSplit(bc)[0], c, p);
  for (const k of ["border", "border-top", "border-right", "border-bottom", "border-left"]) {
    if (!d[k] || (cName && wName)) continue;
    const parts = htmlDsSplit(d[k]);
    const si = parts.findIndex((x) => HTML_DS_BORDER_STYLE.test(x));
    parts.forEach((x, i) => {
      const nm = htmlDsName(x, c, p);
      if (!nm) return;
      if (si >= 0 && i < si) wName = wName || nm; else cName = cName || nm;
    });
  }
  if (d["border-width"]) { const b = htmlDsBox4(htmlDsSplit(d["border-width"]).map((x) => htmlDsName(x, c, p))); if (b.every((x) => x && x === b[0])) wName = b[0]; }
  if (p.strokes.length && p.strokes[0].type === "SOLID") p.strokes[0].var = cName;
  if (p.strokes.length && typeof p.strokeWeight === "number" && wName) p.bound.strokeWeight = wName;
  // radius: shorthand (before "/"), then the longhands
  if (isFrame || p.type === "IMAGE") {
    const sh = d["border-radius"] ? htmlDsBox4(htmlDsSplit(d["border-radius"].split("/")[0]).map((x) => htmlDsName(x, c, p))) : [null, null, null, null];
    ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"].forEach((k, i) => {
      const nm = d[k] ? htmlDsName(htmlDsSplit(d[k])[0], c, p) : sh[i];
      if (nm && p.radius[i] > 0) p.bound[HTML_DS_RADIUS[i]] = nm;
    });
  }
  if (!isFrame || p.layoutMode === "NONE") return;
  // padding: only a side that is still what CSS says (a margin moved into the padding is not a token)
  let sides = d.padding ? htmlDsBox4(htmlDsSplit(d.padding).map((x) => htmlDsName(x, c, p))) : [null, null, null, null];
  ["padding-top", "padding-right", "padding-bottom", "padding-left"].forEach((k, i) => { if (d[k]) sides[i] = htmlDsName(d[k], c, p); });
  ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"].forEach((k, i) => {
    if (sides[i] && Math.abs((n.padding || [0, 0, 0, 0])[i] - p.padding[i]) <= 0.5) p.bound[k] = sides[i];
  });
  // gap: row-gap / column-gap, "gap: row column"
  if ((n.flex || n.grid) && !p.build.gapBound) { // gapBound: html-grid.js (rows mode) bound the gap tokens itself
    const gp = d.gap ? htmlDsSplit(d.gap).map((x) => htmlDsName(x, c, p)) : [];
    const row = d["row-gap"] ? htmlDsName(d["row-gap"], c, p) : gp[0] || null;
    const col = d["column-gap"] ? htmlDsName(d["column-gap"], c, p) : (gp.length > 1 ? gp[1] : gp[0]) || null;
    const column = n.flex && n.flex.dir === "column";
    const main = column ? row : col, cross = column ? col : row;
    if (main) p.bound.itemSpacing = main;
    if (cross && p.layoutWrap === "WRAP") p.bound.counterAxisSpacing = cross;
  }
}

// Text color: the token of the first text piece (the walker hands inherited tokens to every #text node).
function htmlDsTextVar(piece) {
  const t = piece && piece.tokens && piece.tokens.color;
  return typeof t === "string" ? t : null;
}

// ---------- build side: the index ----------
function htmlDsHexOf(v) { return v && typeof v === "object" && "r" in v ? v : null; }
async function htmlDsIndex() {
  const idx = { vars: [], components: [], textStyles: [] };
  try {
    const cols = await figma.variables.getLocalVariableCollectionsAsync();
    const vars = await figma.variables.getLocalVariablesAsync();
    const col = new Map(cols.map((x) => [x.id, x]));
    const byId = new Map(vars.map((v) => [v.id, v]));
    for (const v of vars) {
      const cl = col.get(v.variableCollectionId);
      idx.vars.push({ v, kind: v.resolvedType === "COLOR" ? "color" : v.resolvedType === "FLOAT" ? "size" : "other", remote: !!v.remote,
        norm: htmlDsNorm(v.name), full: htmlDsNorm((cl ? cl.name + "/" : "") + v.name), cl, byId });
    }
  } catch (e) { idx.error = e && e.message ? e.message : String(e); }
  await htmlDsTextStyles(idx);
  return idx;
}
// 9.2: local component sets and single components, from the plugin's own component index (components.js, the one figma_find_components uses).
// Called lazily, only when a plan has data-component: a cold index walks every page.
async function htmlDsComponents() {
  const out = [];
  try { if (typeof figma.loadAllPagesAsync === "function") await figma.loadAllPagesAsync(); } catch (e) { /* the index still sees the loaded pages */ }
  if (typeof ensureComponentIndex !== "function") return out;
  for (const e of ensureComponentIndex(false).values()) out.push({ id: e.id, name: e.name, norm: htmlDsNorm(e.name), type: e.type, remote: false, node: null });
  return out;
}
// Rules 1-3: { v } found, or { code } not_found | ambiguous | type_mismatch.
function htmlDsFindVar(idx, cssName, kind) {
  const q = htmlDsNorm(cssName);
  const all = idx.vars.filter((e) => e.norm === q || e.full === q);
  if (!all.length) return { code: "var_not_found" };
  let c = all.filter((e) => e.kind === kind);
  if (!c.length) return { code: "var_type_mismatch", have: all[0].v.resolvedType };
  if (c.length > 1) { const loc = c.filter((e) => !e.remote); if (loc.length) c = loc; }
  if (c.length > 1) { const ex = c.filter((e) => e.full === q); if (ex.length) c = ex; }
  if (c.length > 1) return { code: "var_ambiguous" };
  return { e: c[0] };
}
// Value of a variable in the default mode of its collection (aliases followed), or undefined.
function htmlDsValue(e) {
  let v = e.v, cl = e.cl;
  for (let i = 0; i < 6 && v; i++) {
    const modes = v.valuesByMode || {};
    const val = modes[cl && cl.defaultModeId] !== undefined ? modes[cl.defaultModeId] : modes[Object.keys(modes)[0]];
    if (val && typeof val === "object" && val.type === "VARIABLE_ALIAS") { v = e.byId.get(val.id); continue; }
    return val;
  }
  return undefined;
}
// Rules 2-4, 6: finds the variable for a CSS name; returns it or null with the warning already recorded.
function htmlDsResolve(ctx, p, name, kind, want, cap) {
  const r = htmlDsFindVar(ctx.ds, name, kind);
  if (!r.e) { htmlDsWarnAdd(ctx.dsw, p, r.code, name, r.have ? "(" + r.have + ")" : ""); return null; }
  let val = htmlDsValue(r.e);
  if (typeof val === "number" && cap !== undefined) val = Math.min(val, cap); // a radius is clamped to half the shorter side, like in CSS
  if (kind === "color") {
    const c = htmlDsHexOf(val);
    if (c && want && want.rgb && [c.r, c.g, c.b].some((x, i) => Math.abs(x * 255 - want.rgb[i]) > 2)) htmlDsWarnAdd(ctx.dsw, p, "var_value_differs", name, "css " + want.hex + " var " + r.e.v.name);
  } else if (typeof val === "number" && typeof want === "number" && Math.abs(val - want) > 0.5) htmlDsWarnAdd(ctx.dsw, p, "var_value_differs", name, "css " + want + " var " + val);
  return r.e.v;
}
function htmlDsRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null;
}
// Rule 9, paints: setBoundVariableForPaint returns a copy bound to the variable; the opacity of the paint stays (rule 7).
function htmlDsBindPaint(ctx, p, paint, name, hex) {
  if (!name || !ctx.ds || paint.type !== "SOLID") return paint;
  const v = htmlDsResolve(ctx, p, name, "color", { hex: hex, rgb: htmlDsRgb(hex) });
  if (!v) return paint;
  try { const out = figma.variables.setBoundVariableForPaint(paint, "color", v); ctx.bound++; return out; }
  catch (e) { htmlDsWarnAdd(ctx.dsw, p, "var_bind_failed", name, String(e && e.message || e).slice(0, 80)); return paint; }
}
// list: plan paints (with .var), out: built paints (same order).
function htmlDsPaints(list, out, p, ctx) {
  if (!ctx.ds) return out;
  return out.map((x, i) => (list[i] && list[i].var ? htmlDsBindPaint(ctx, p, x, list[i].var, list[i].hex) : x));
}
const HTML_DS_NUM_SLOTS = ["itemSpacing", "counterAxisSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius", "strokeWeight"];
// Rule 9, numbers: node.setBoundVariable(field, variable). The value to compare is the one the plan gave to that field.
function htmlDsBindNode(n, p, ctx) {
  if (!ctx.ds || !p.bound) return;
  for (const f of HTML_DS_NUM_SLOTS) {
    const name = p.bound[f];
    if (!name) continue;
    let want, cap;
    const pi = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"].indexOf(f), ri = HTML_DS_RADIUS.indexOf(f);
    if (pi >= 0) want = (p.padding || [])[pi];
    else if (ri >= 0) { want = (p.radius || [])[ri]; cap = Math.min(p.w, p.h) / 2; }
    else if (f === "strokeWeight") want = p.strokeWeight;
    else want = p[f];
    const v = htmlDsResolve(ctx, p, name, "size", want, cap);
    if (!v) continue;
    try { n.setBoundVariable(f, v); ctx.bound++; }
    catch (e) { htmlDsWarnAdd(ctx.dsw, p, "var_bind_failed", name, String(e && e.message || e).slice(0, 80)); }
  }
}

// ---------- 9.3: text styles by exact match (contract section 3) ----------
// Plugin API: LineHeight / LetterSpacing are { unit: "PIXELS" | "PERCENT" | "AUTO", value }; a percent is of the font size, AUTO has no px.
function htmlDsTsPx(v, size) { return !v || v.unit === "AUTO" ? null : (v.unit === "PERCENT" ? v.value * size / 100 : v.value); }
async function htmlDsTextStyles(idx) {
  try {
    if (typeof figma.getLocalTextStylesAsync !== "function") return;
    for (const s of await figma.getLocalTextStylesAsync()) {
      const f = s.fontName || {}, size = s.fontSize || 0;
      idx.textStyles.push({ s, id: s.id, name: s.name, norm: htmlDsNorm(s.name), family: f.family, style: f.style, size, lh: htmlDsTsPx(s.lineHeight, size), ls: htmlDsTsPx(s.letterSpacing, size) || 0 });
    }
    idx.textStyles.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (e) { idx.error = (idx.error ? idx.error + "; " : "") + "text styles: " + (e && e.message ? e.message : String(e)); }
}
// Rule 1: family, style name (weight by the F8 table), size, line height (0.5 px; AUTO = the browser's "normal" 1.21), letter spacing when the style has one (0.1).
function htmlDsTsMatch(e, t) {
  const fam = t.fontFamily || "Inter", st = typeof htmlBuildStyleName === "function" ? htmlBuildStyleName(t.fontStyle) : t.fontStyle;
  const sameStyle = e.style === st || (typeof htmlBuildStyleKey === "function" && htmlBuildStyleKey(e.style) === htmlBuildStyleKey(st)); // T-148: "SemiBold" = "Semi Bold"
  if (String(e.family).toLowerCase() !== fam.toLowerCase() || !sameStyle || Math.abs(e.size - t.fontSize) > 0.01) return false;
  const lh = typeof t.lineHeight === "number" ? t.lineHeight : t.fontSize * 1.21;
  if (e.lh === null ? Math.abs(lh - t.fontSize * 1.21) > 0.5 : Math.abs(e.lh - lh) > 0.5) return false;
  return !e.ls || Math.abs(e.ls - (t.letterSpacing || 0)) <= 0.1;
}
// { e } the style to apply, { differs, e } the class names a style whose values do not match (rule 3), or null.
function htmlDsTextStyleFor(list, t) {
  const cls = (t.cls || []).map((c) => htmlDsNorm(String(c).replace(/^t-/, "")));
  const named = list.filter((e) => cls.indexOf(e.norm) >= 0);
  const hit = list.filter((e) => htmlDsTsMatch(e, t));
  if (hit.length) return { e: hit.find((e) => cls.indexOf(e.norm) >= 0) || hit[0] };
  return named.length ? { differs: true, e: named[0] } : null;
}
// Rule 4: the style goes on the whole TEXT right after the base font props and BEFORE the ranges (a style write resets range overrides). Never called for instances (rule 5).
async function htmlDsTextStyle(n, p, ctx) {
  const t = p.text;
  if (!t || !ctx.ds || !ctx.ds.textStyles.length) return;
  const r = htmlDsTextStyleFor(ctx.ds.textStyles, t);
  if (!r) return;
  if (r.differs) { htmlDsWarnAdd(ctx.dsw, p, "text_style_differs", r.e.name, "css " + t.fontFamily + " " + htmlBuildStyleName(t.fontStyle) + " " + t.fontSize + "/" + t.lineHeight + " style " + r.e.family + " " + r.e.style + " " + r.e.size + "/" + r.e.lh); return; }
  try { await n.setTextStyleIdAsync(r.e.id); t.styleName = r.e.name; ctx.textStyles++; }
  catch (err) { htmlDsWarnAdd(ctx.dsw, p, "text_style_failed", r.e.name, String(err && err.message || err).slice(0, 80)); }
}
// html-inst.js (T-077, F9 9.2): data-component -> component instances (contract: planning/fable/F9_контракт.md, section 2).
// A part of the plugin scope (no import/export), prefix htmlInst*. Two halves:
//  - map side: htmlInstPlan(p, c) (called from htmlDsPlan) writes p.component = { name, variant, dataName, texts, fixW, fixH } for an element with
//    data-component that is not itself inside a component. The plan keeps the children: they are built as plain frames only when no component is found.
//  - build side: htmlInstFind (rule 1) and htmlInstBuild (rules 2-6, 8) make the instance; html-build.js places it and checks its box (rule 7).
// Never detaches an instance, never touches colors / radius / padding inside it (the variant does that).

// ---------- map side ----------
function htmlInstAllText(c, n) {
  let out = "";
  for (const k of c.kids[n.id] || []) {
    if (k.tag === "#text") out += (out ? " " : "") + k.text;
    else if (k.tag !== "svg" && k.tag !== "img") { const t = htmlInstAllText(c, k); if (t) out += (out ? " " : "") + t; }
  }
  return out;
}
// Text pieces of the subtree in document order: one item per run of text (inline neighbours merge), an element with data-prop is one item.
function htmlInstTexts(c, n) {
  const items = [];
  (function walk(el, prop) {
    let run = null;
    for (const k of c.kids[el.id] || []) {
      if (k.tag === "#text") {
        if (!run) { run = { prop: prop || null, text: "" }; items.push(run); }
        run.text += (run.text ? " " : "") + k.text;
      } else if (k.tag === "svg" || k.tag === "img") run = null;
      else if (k.prop) { run = null; const t = htmlInstAllText(c, k); if (t) items.push({ prop: k.prop, text: t }); }
      else if (/^inline/.test(k.display || "") && (c.kids[k.id] || []).every((x) => x.tag === "#text")) {
        const t = htmlInstAllText(c, k);
        if (t) { if (!run) { run = { prop: prop || null, text: "" }; items.push(run); } run.text += (run.text ? " " : "") + t; }
      } else { run = null; walk(k, prop); }
    }
  })(n, n.prop || null);
  return items;
}
function htmlInstPlan(p, c) {
  const n = p._n;
  if (!n || !n.component || n.in_component || p.dom !== n.id) return;
  const d = n.declared || {};
  const px = (v) => /^\d+(\.\d+)?px$/.test(String(v || "").trim());
  p.component = { name: String(n.component), variant: n.variant || null, dataName: n.name || null, texts: htmlInstTexts(c, n), fixW: px(d.width), fixH: px(d.height) };
}

// ---------- build side ----------
const htmlInstBase = (k) => String(k).replace(/#.*$/, "");
// Library components that the file already uses: the main components of existing instances (nothing is imported by key).
async function htmlInstLoadLib(idx) {
  idx.libLoaded = true;
  const seen = new Set(idx.components.map((e) => e.id));
  let left = 1500;
  for (const page of figma.root.children) {
    let list = [];
    try { list = page.findAllWithCriteria({ types: ["INSTANCE"] }); } catch (e) { continue; }
    for (const inst of list) {
      if (left-- <= 0) return;
      let main = null;
      try { main = await inst.getMainComponentAsync(); } catch (e) { main = null; }
      if (!main || !main.remote || seen.has(main.id)) continue;
      const set = main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : null;
      const node = set || main;
      if (seen.has(node.id)) continue;
      seen.add(main.id); seen.add(node.id);
      idx.components.push({ id: node.id, name: node.name, norm: htmlDsNorm(node.name), type: node.type, remote: true, node });
    }
  }
}
// Rule 1: local set, local single component, then the same ignoring case and separators, then library components already in the file.
async function htmlInstFind(ctx, name) {
  const idx = ctx.ds;
  if (!idx) return null;
  if (!idx.compsLoaded) { idx.compsLoaded = true; try { idx.components = await htmlDsComponents(); } catch (e) { idx.components = []; } }
  const q = htmlDsNorm(name);
  let hit = null;
  for (const exact of [true, false]) {
    for (const type of ["COMPONENT_SET", "COMPONENT"]) {
      hit = hit || idx.components.find((e) => !e.remote && e.type === type && (exact ? e.name === name : e.norm === q));
    }
  }
  if (!hit) {
    if (!idx.libLoaded) await htmlInstLoadLib(idx);
    hit = idx.components.find((e) => e.remote && e.name === name) || idx.components.find((e) => e.remote && e.norm === q);
  }
  if (!hit) return null;
  const node = hit.node || (await figma.getNodeByIdAsync(hit.id));
  if (!node) return null;
  return node.type === "COMPONENT_SET" ? { comp: node.defaultVariant, defs: node.componentPropertyDefinitions } : { comp: node, defs: node.componentPropertyDefinitions };
}
function htmlInstDefKey(defs, name) {
  const lo = String(name).trim().toLowerCase(), q = htmlDsNorm(name);
  const keys = Object.keys(defs || {});
  return keys.find((k) => htmlInstBase(k).toLowerCase() === lo) || keys.find((k) => htmlDsNorm(htmlInstBase(k)) === q);
}
// Rules 2-3: "Variant=Primary, Size=M" -> { propertyKey: value }; what is unknown stays at its default (variant_unknown).
function htmlInstVariant(ctx, p, c, defs, props) {
  if (!c.variant) return;
  for (const part of String(c.variant).split(",")) {
    const i = part.indexOf("=");
    const pn = (i < 0 ? part : part.slice(0, i)).trim(), pv = (i < 0 ? "" : part.slice(i + 1)).trim();
    if (!pn) continue;
    const key = htmlInstDefKey(defs, pn), d = key ? defs[key] : null;
    let ok = false;
    if (d && d.type === "VARIANT") { const o = (d.variantOptions || []).find((x) => String(x).toLowerCase() === pv.toLowerCase()); if (o !== undefined) { props[key] = o; ok = true; } }
    else if (d && d.type === "BOOLEAN" && /^(true|false)$/i.test(pv)) { props[key] = pv.toLowerCase() === "true"; ok = true; }
    else if (d && d.type === "TEXT") { props[key] = pv; ok = true; }
    if (!ok) htmlDsWarnAdd(ctx.dsw, p, "variant_unknown", c.name, pn + "=" + pv);
  }
}
// Rule 4: texts by data-prop, else in order into the free TEXT properties; returns the texts that have no property to go to.
function htmlInstTextProps(ctx, p, c, defs, props) {
  const free = Object.keys(defs || {}).filter((k) => defs[k].type === "TEXT" && !(k in props));
  const rest = [];
  for (const it of c.texts || []) {
    if (!it.prop) continue;
    const key = htmlInstDefKey(defs, it.prop);
    if (key && defs[key].type === "TEXT") { props[key] = it.text; const j = free.indexOf(key); if (j >= 0) free.splice(j, 1); it.done = true; }
    else htmlDsWarnAdd(ctx.dsw, p, "text_override_mismatch", c.name, "no text property " + it.prop);
  }
  for (const it of c.texts || []) {
    if (it.done) continue;
    if (free.length) props[free.shift()] = it.text; else rest.push(it);
  }
  return rest;
}
// No text property left: the texts go into the visible TEXT layers inside the instance, in order (font loaded first).
async function htmlInstTextLayers(ctx, p, c, inst, rest) {
  let places = [];
  try { places = inst.findAll((x) => x.type === "TEXT" && x.visible !== false); } catch (e) { places = []; }
  let used = 0;
  for (const it of rest) {
    const t = places[used];
    if (!t) break;
    used++;
    try { await htmlBuildLoadOne(t.fontName); t.characters = it.text; } catch (e) { htmlDsWarnAdd(ctx.dsw, p, "text_override_mismatch", c.name, "text layer not writable"); }
  }
  if (rest.length > used) htmlDsWarnAdd(ctx.dsw, p, "text_override_mismatch", c.name, (rest.length - used) + " text without a place");
}
// Returns the instance (not yet in the tree), or null: the caller builds plain frames (the warning is recorded).
async function htmlInstBuild(p, ctx) {
  const c = p.component;
  const hit = await htmlInstFind(ctx, c.name);
  if (!hit || !hit.comp) { htmlDsWarnAdd(ctx.dsw, p, "component_not_found", c.name, ""); return null; }
  let inst;
  try { inst = hit.comp.createInstance(); } catch (e) { htmlDsWarnAdd(ctx.dsw, p, "instance_failed", c.name, htmlBuildErr(e).slice(0, 80)); return null; }
  try {
    const defs = hit.defs || {}, props = {};
    htmlInstVariant(ctx, p, c, defs, props);
    const rest = htmlInstTextProps(ctx, p, c, defs, props);
    if (Object.keys(props).length) inst.setProperties(props);
    if (rest.length && Object.keys(defs).some((k) => defs[k].type === "TEXT")) htmlDsWarnAdd(ctx.dsw, p, "text_override_mismatch", c.name, rest.length + " text without a place");
    else if (rest.length) await htmlInstTextLayers(ctx, p, c, inst, rest);
    // rule 6: only name, visibility, opacity, and a size the CSS declared in px
    if (c.dataName) inst.name = c.dataName;
    if (p.visible === false) inst.visible = false;
    if (typeof p.opacity === "number" && p.opacity !== 1) inst.opacity = p.opacity;
    if (c.fixW || c.fixH) inst.resize(Math.max(c.fixW ? p.w : inst.width, 0.01), Math.max(c.fixH ? p.h : inst.height, 0.01));
  } catch (e) { htmlDsWarnAdd(ctx.dsw, p, "instance_failed", c.name, htmlBuildErr(e).slice(0, 80)); }
  return inst;
}
// html-img.js (T-135): an <img> whose source is an SVG becomes a vector (figma.createNodeFromSvg), not an IMAGE fill
// (figma.createImage takes PNG/JPEG/GIF only: "Image type is unsupported"). The vector is fitted into the img box by object-fit.
// Part of the plugin scope (no import/export); prefix htmlImg*. Raster sources stay in html-build.js (IMAGE paint).
// Entry: htmlImgSvg(p, ctx) -> node | null (not an svg source, caller goes on) | false (svg source that failed, warned).

// svg text of a data: URI (base64 or url-encoded; a raw unescaped one is taken as is), or null when the source is not a data svg
function htmlImgDataSvg(src) {
  const m = /^data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(String(src || ""));
  if (!m || !/svg/i.test(m[1])) return null;
  if (m[2]) {
    const bin = Array.from(figma.base64Decode(m[3]), (c) => String.fromCharCode(c)).join("");
    try { return decodeURIComponent(escape(bin)); } catch (e) { return bin; }
  }
  try { return decodeURIComponent(m[3]); } catch (e) { return m[3]; }
}
function htmlImgAttr(head, name) {
  const m = new RegExp("\\s" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i").exec(head);
  return m ? (m[1] !== undefined ? m[1] : m[2]) : null;
}
// intrinsic size of the svg: viewBox, else numeric width/height; null when neither is usable
function htmlImgIntrinsic(svg) {
  const hm = /<svg\b[^>]*>/i.exec(svg);
  if (!hm) return null;
  const vb = String(htmlImgAttr(hm[0], "viewBox") || "").trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) return { w: vb[2], h: vb[3] };
  const aw = htmlImgAttr(hm[0], "width"), ah = htmlImgAttr(hm[0], "height");
  const w = parseFloat(aw), h = parseFloat(ah);
  return w > 0 && h > 0 && !/%/.test(aw + ah) ? { w: w, h: h } : null;
}
// the root tag gets the given attributes (replaced or added) and an xmlns
function htmlImgSetAttrs(svg, attrs) {
  const hm = /<svg\b[^>]*>/i.exec(svg);
  if (!hm) return svg;
  let head = hm[0];
  if (!/\sxmlns\s*=/i.test(head)) head = head.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  for (const k of Object.keys(attrs)) {
    const re = new RegExp("\\s" + k + "\\s*=\\s*(\"[^\"]*\"|'[^']*')", "i");
    head = re.test(head) ? head.replace(re, " " + k + '="' + attrs[k] + '"') : head.replace(/^<svg/i, "<svg " + k + '="' + attrs[k] + '"');
  }
  return svg.slice(0, hm.index) + head + svg.slice(hm.index + hm[0].length);
}
// object-fit: size of the picture inside the box. cover: by the bigger scale, contain: by the smaller, none: as is, scale-down: contain but never up;
// fill (the default): stretched to the box.
function htmlImgFit(fit, iw, ih, bw, bh) {
  const f = String(fit || "fill").trim().toLowerCase().split(/\s+/)[0];
  const k = f === "cover" ? Math.max(bw / iw, bh / ih) : f === "contain" ? Math.min(bw / iw, bh / ih) : f === "scale-down" ? Math.min(1, bw / iw, bh / ih) : f === "none" ? 1 : null;
  if (k === null) return { w: bw, h: bh, stretch: true };
  return { w: iw * k, h: ih * k, stretch: false };
}
function htmlImgSvg(p, ctx) {
  let svg = null;
  try { svg = htmlImgDataSvg(p.build && p.build.img); } catch (e) { htmlBuildWarn(ctx, p, "img_failed", "svg data uri: " + htmlBuildErr(e)); return false; }
  if (svg === null) return null;
  const bw = Math.max(p.w || 0, 0.01), bh = Math.max(p.h || 0, 0.01);
  const r2 = (v) => Math.round(v * 100) / 100;
  let v = null;
  try {
    const it = htmlImgIntrinsic(svg) || { w: bw, h: bh };
    const f = htmlImgFit(p.build && p.build.fit, it.w, it.h, bw, bh);
    const attrs = { width: r2(f.w), height: r2(f.h) };
    if (f.stretch && Math.abs(it.w / it.h - bw / bh) > 0.01) attrs.preserveAspectRatio = "none";
    v = figma.createNodeFromSvg(htmlImgSetAttrs(svg, attrs));
    if (Math.abs(f.w - bw) <= 0.5 && Math.abs(f.h - bh) <= 0.5) return v;
    // cover overflows the box, contain leaves bands: the vector sits centered in a clipping frame of the img box
    const box = figma.createFrame();
    box.fills = [];
    box.clipsContent = true;
    box.resize(bw, bh);
    box.appendChild(v);
    v.x = (bw - f.w) / 2;
    v.y = (bh - f.h) / 2;
    return box;
  } catch (e) {
    try { if (v) v.remove(); } catch (e2) { /* nothing to clean */ }
    htmlBuildWarn(ctx, p, "img_failed", "svg: " + htmlBuildErr(e));
    return false;
  }
}
// figma_html: fonts of the plan (T-148) and widths that follow them (T-176). Part of the plugin bundle, used by html-build.js and html-ds.js.
// Families spell the same weight differently ("Semi Bold", "SemiBold", "Demi Bold"), so a style that does not load by its CSS name
// is looked up among the styles Figma really has for the family (no such weight: the nearest one); a missing family falls back to Inter of the same weight.
const HTML_BUILD_FALLBACK_FONT = { family: "Inter", style: "Regular" };
const HTML_BUILD_WEIGHTS = { 100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black" };

// ---------- fonts ----------
// A number is a css weight (1..1000, variable fonts too): the nearest hundred, 950 is Black.
function htmlBuildStyleName(s) { return typeof s === "number" || /^\d+$/.test(String(s)) ? HTML_BUILD_WEIGHTS[Math.min(900, Math.max(100, Math.round(s / 100) * 100))] : s || "Regular"; }
function htmlBuildCollectFonts(p, keys) {
  if (p.type === "TEXT" && p.text) {
    const fam = p.text.fontFamily || "Inter";
    keys.set(fam + "|" + htmlBuildStyleName(p.text.fontStyle), { family: fam, style: htmlBuildStyleName(p.text.fontStyle), dom: p });
    for (const r of p.text.ranges || []) if (r.fontStyle) keys.set(fam + "|" + htmlBuildStyleName(r.fontStyle), { family: fam, style: htmlBuildStyleName(r.fontStyle), dom: p });
  }
  for (const c of p.children || []) htmlBuildCollectFonts(c, keys);
}
function htmlBuildLoadOne(font) {
  return typeof loadFontOnce === "function" ? loadFontOnce(font) : figma.loadFontAsync(font);
}
// "Semi Bold", "SemiBold", "Demi-Bold" -> "semibold": one key per weight, italic kept.
function htmlBuildStyleKey(style) {
  const k = String(style || "Regular").toLowerCase().replace(/[\s_-]+/g, "");
  const italic = /(italic|oblique)$/.test(k), w = k.replace(/(italic|oblique)$/, "") || "regular";
  const same = { normal: "regular", book: "regular", roman: "regular", demibold: "semibold", demi: "semibold", ultrabold: "extrabold", heavy: "black", ultralight: "extralight", hairline: "thin" };
  return (same[w] || w) + (italic ? "italic" : "");
}
// The styles Figma has per family, asked once and only when some font did not load.
async function htmlBuildFontIndex() {
  const idx = new Map();
  try {
    for (const f of await figma.listAvailableFontsAsync()) {
      const n = f.fontName, fam = n.family.toLowerCase();
      if (!idx.has(fam)) idx.set(fam, []);
      idx.get(fam).push(n);
    }
  } catch (e) { /* no list: straight to Inter */ }
  return idx;
}
// Styles of the family to try, best first: the same spelling, a synonym, then the nearest weights in the css font-matching order
// (400 / 500 try each other first, lighter goes down, bolder goes up). Slant is never changed.
function htmlBuildFontPicks(own, style) {
  const flat = (s) => s.toLowerCase().replace(/[\s_-]+/g, "");
  const weight = {};
  for (const w of Object.keys(HTML_BUILD_WEIGHTS)) weight[htmlBuildStyleKey(HTML_BUILD_WEIGHTS[w])] = +w;
  const parse = (s) => { const k = htmlBuildStyleKey(s), it = /italic$/.test(k); return { it, w: weight[it ? k.replace(/italic$/, "") : k] }; };
  const want = parse(style), key = htmlBuildStyleKey(style);
  const rank = (n) => {
    if (flat(n.style) === flat(style)) return 0;
    if (htmlBuildStyleKey(n.style) === key) return 1;
    const h = parse(n.style);
    if (!want.w || !h.w || h.it !== want.it) return Infinity;
    if (want.w === 400 && h.w === 500 || want.w === 500 && h.w === 400) return 2;
    const d = h.w - want.w, first = want.w > 500 ? d > 0 : d < 0;
    return (first ? 1000 : 2000) + Math.abs(d);
  };
  return own.map((n) => ({ n, r: rank(n) })).filter((x) => x.r < Infinity).sort((a, b) => a.r - b.r);
}
async function htmlBuildResolveFont(f, ctx) {
  const tryLoad = async (font) => { try { await htmlBuildLoadOne(font); return font; } catch (e) { return null; } };
  const exact = await tryLoad({ family: f.family, style: f.style });
  if (exact) return exact;
  if (!ctx.fontIndexJob) ctx.fontIndexJob = htmlBuildFontIndex();
  let hit = null;
  for (const x of htmlBuildFontPicks((await ctx.fontIndexJob).get(f.family.toLowerCase()) || [], f.style)) {
    hit = await tryLoad({ family: x.n.family, style: x.n.style });
    if (hit && x.r < 2) return hit;
    if (hit) break;
  }
  const fb = HTML_BUILD_FALLBACK_FONT;
  if (!hit) hit = (f.style !== fb.style && await tryLoad({ family: fb.family, style: f.style })) || fb;
  htmlBuildWarn(ctx, f.dom, "font_fallback", f.family + " " + f.style + " not available, " + hit.family + " " + hit.style + " used");
  return hit;
}
// One batch before any node is created. Inter Regular is always loaded: it is the last resort.
async function htmlBuildLoadFonts(root, ctx) {
  const keys = new Map();
  htmlBuildCollectFonts(root, keys);
  ctx.fonts = new Map();
  const fb = HTML_BUILD_FALLBACK_FONT;
  if (!keys.has(fb.family + "|" + fb.style)) keys.set(fb.family + "|" + fb.style, { family: fb.family, style: fb.style, dom: null });
  await Promise.all([...keys.entries()].map(async ([key, f]) => { ctx.fonts.set(key, await htmlBuildResolveFont(f, ctx)); }));
}
function htmlBuildFont(ctx, family, style) {
  return ctx.fonts.get((family || "Inter") + "|" + htmlBuildStyleName(style)) || HTML_BUILD_FALLBACK_FONT;
}

// ---------- widths that follow the font (T-176) ----------
// The browser often measures with a substitute font, so a one-line text comes out wider or narrower in Figma. What hugs such texts has to
// follow them: a frozen browser width lets the text stick out, and the neighbours are only pushed along, not misplaced.
function htmlBuildDW(e) { const b = htmlBuildBox(e); return b ? b.width - e.p.w : 0; }
function htmlBuildFontDriven(e) {
  if (e.p.type !== "TEXT") return htmlBuildHugsLine(e);
  try { return htmlBuildLines(e.p) === 1 && !(e.p.text && e.p.text.maxLines) && e.n.layoutSizingHorizontal === "HUG"; } catch (x) { return false; }
}
// A pill, badge, button or a row of them: a hugging frame of one-line texts, right-sized children (an icon) and other such frames, whose
// own difference is what the texts account for. Anything else (a border, min-width) is the frame's own miss: the usual fix.
function htmlBuildHugsLine(e) {
  const p = e.p;
  if (!e.par || e.inst || p.type !== "FRAME" || p.sizingH !== "HUG" || !e.kids.length || p.layoutWrap === "WRAP" || (p.layoutMode !== "HORIZONTAL" && p.layoutMode !== "VERTICAL")) return false;
  if (!e.kids.every((k) => k.p.positioning !== "ABSOLUTE" && k.n.layoutPositioning !== "ABSOLUTE" && (Math.abs(htmlBuildDW(k)) <= HTML_BUILD_TOL || htmlBuildFontDriven(k)))) return false;
  const now = e.kids.map((k) => k.p.w + htmlBuildDW(k)), was = e.kids.map((k) => k.p.w);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const text = p.layoutMode === "HORIZONTAL" ? sum(now) - sum(was) : Math.max(...now) - Math.max(...was), own = htmlBuildDW(e);
  return Math.abs(text) > 0.5 && (Math.abs(own - text) <= HTML_BUILD_TOL || (own > 0 && own < text));
}
// Is a child of the flow misplaced for a reason other than the widths of the texts? dPos minus the push along the row and the pull of the
// alignment (a centered child grows to both sides).
function htmlBuildMisplaced(e, flow) {
  if (!flow.some((k) => k.dPos > HTML_BUILD_TOL)) return false;
  const p = e.p, pb = htmlBuildBox(e);
  if (!pb || p.layoutWrap === "WRAP" || e.n.layoutMode === "GRID") return true;
  const horiz = p.layoutMode === "HORIZONTAL", part = { CENTER: 0.5, MAX: 1 };
  const sum = (a) => a.reduce((x, y) => x + y, 0), fill = (k) => k.n.layoutSizingHorizontal === "FILL", fills = flow.filter(fill).length;
  const own = pb.width - p.w, grow = flow.map((k) => (!fill(k) && htmlBuildFontDriven(k) ? htmlBuildDW(k) : 0));
  if (fills) { const share = horiz ? (own - sum(grow)) / fills : own; flow.forEach((k, i) => { if (fill(k)) grow[i] = share; }); }
  const free = own - sum(grow), spread = p.primaryAxisAlignItems === "SPACE_BETWEEN" && flow.length > 1 ? free / (flow.length - 1) : 0;
  let push = free * (part[p.primaryAxisAlignItems] || 0);
  return flow.some((k, i) => {
    const b = htmlBuildBox(k);
    const dx = horiz ? push : (own - grow[i]) * (part[p.counterAxisAlignItems] || 0);
    push += grow[i] + spread;
    return !!b && Math.max(Math.abs(b.x - pb.x - (k.p.x - p.x) - dx), Math.abs(b.y - pb.y - (k.p.y - p.y))) > HTML_BUILD_TOL;
  });
}
// html-build.js (T-077, F8.3): builds Figma nodes from a plan made by htmlMap (contract: planning/fable/F8_контракт.md).
// A part of the plugin scope (no import/export). Entry: async htmlBuild(plan, opts) -> report.
// opts: { parent (default figma.currentPage), x, y, name }.
// Figma order rules: create the frame, set layoutMode BEFORE children, layoutSizing FILL/HUG only AFTER appendChild into an
// auto layout parent, fonts loaded in one batch before any text write, text: characters -> setRange* -> textAutoResize last.
// One node failing never stops the build: it becomes a warning and the build goes on.

function htmlBuildWarn(ctx, p, code, msg) {
  ctx.warnings.push({ id: p && p.id !== undefined ? p.id : null, dom: p && p.dom !== undefined ? p.dom : null, code, msg: String(msg).slice(0, 300) });
}
function htmlBuildErr(e) { return e && e.message ? e.message : String(e); }
// Runs fn; a throw becomes a warning (code) and returns false.
function htmlBuildTry(ctx, p, code, fn) {
  try { fn(); return true; } catch (e) { htmlBuildWarn(ctx, p, code, htmlBuildErr(e)); return false; }
}

// ---------- colors, paints ----------
function htmlBuildColor(str) {
  let s = String(str || "").trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (s === "white") return { r: 1, g: 1, b: 1, a: 1 };
  if (s === "black") return { r: 0, g: 0, b: 0, a: 1 };
  let m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%?))?\s*\)$/.exec(s);
  if (m) return { r: +m[1] / 255, g: +m[2] / 255, b: +m[3] / 255, a: m[4] === undefined ? 1 : (m[5] ? +m[4] / 100 : +m[4]) };
  s = s.replace("#", "");
  if (s.length === 3 || s.length === 4) s = s.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(s)) return null;
  const h = (i) => parseInt(s.slice(i, i + 2), 16) / 255;
  return { r: h(0), g: h(2), b: h(4), a: s.length === 8 ? h(6) : 1 };
}
function htmlBuildSolid(hex, opacity) {
  const c = htmlBuildColor(hex) || { r: 0, g: 0, b: 0, a: 1 };
  return { type: "SOLID", color: { r: c.r, g: c.g, b: c.b }, opacity: (opacity === undefined || opacity === null ? 1 : opacity) * c.a, visible: true };
}
function htmlBuildSplit(s) {
  const out = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++; else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// css linear-gradient(...) -> GRADIENT_LINEAR paint. The gradient line (CSS angle, 0deg = up, clockwise) runs through the box
// center with length |w sin|+|h cos|; gradientTransform is the inverse of the matrix that maps the unit gradient space onto the node space
// (x axis = along the line, y axis = perpendicular, measured in pixels and then normalized by w, h so that isolines stay perpendicular).
function htmlBuildGradient(css, w, h, opacity) {
  const m = /linear-gradient\((.*)\)\s*$/i.exec(String(css || "").trim());
  if (!m || !(w > 0) || !(h > 0)) return null;
  const parts = htmlBuildSplit(m[1]);
  let dx = 0, dy = 1; // default: to bottom (180deg)
  const first = parts[0] || "";
  const ang = /^(-?[\d.]+)(deg|turn|rad|grad)$/.exec(first);
  if (ang) {
    const k = { deg: 1, turn: 360, rad: 180 / Math.PI, grad: 0.9 }[ang[2]];
    const t = (+ang[1] * k * Math.PI) / 180;
    dx = Math.sin(t); dy = -Math.cos(t); parts.shift();
  } else if (/^to\s/.test(first)) {
    const sx = /right/.test(first) ? 1 : /left/.test(first) ? -1 : 0, sy = /bottom/.test(first) ? 1 : /top/.test(first) ? -1 : 0;
    if (sx && sy) { dx = sx * h; dy = sy * w; const n = Math.hypot(dx, dy); dx /= n; dy /= n; } else { dx = sx; dy = sy; }
    parts.shift();
  }
  const stops = [];
  for (const part of parts) {
    const sm = /^(.*?)(?:\s+(-?[\d.]+)%)?$/.exec(part);
    const c = htmlBuildColor(sm[1]);
    if (!c) return null;
    stops.push({ position: sm[2] === undefined ? null : Math.max(0, Math.min(1, +sm[2] / 100)), color: c });
  }
  if (stops.length < 2) return null;
  if (stops[0].position === null) stops[0].position = 0;
  if (stops[stops.length - 1].position === null) stops[stops.length - 1].position = 1;
  for (let i = 1; i < stops.length - 1; i++) {
    if (stops[i].position !== null) continue;
    let j = i; while (stops[j].position === null) j++;
    const a = stops[i - 1].position, b = stops[j].position;
    for (let k = i; k < j; k++) stops[k].position = a + ((b - a) * (k - i + 1)) / (j - i + 1);
  }
  const L = Math.abs(w * dx) + Math.abs(h * dy);
  const p0 = [(w / 2 - (dx * L) / 2) / w, (h / 2 - (dy * L) / 2) / h];
  const p1 = [(w / 2 + (dx * L) / 2) / w, (h / 2 + (dy * L) / 2) / h];
  const p2 = [p0[0] + (-dy * L) / w, p0[1] + (dx * L) / h];
  const ax = p1[0] - p0[0], ay = p1[1] - p0[1], bx = p2[0] - p0[0], by = p2[1] - p0[1];
  const det = ax * by - bx * ay;
  if (!det) return null;
  const i00 = by / det, i01 = -bx / det, i10 = -ay / det, i11 = ax / det;
  return {
    type: "GRADIENT_LINEAR", opacity: opacity === undefined || opacity === null ? 1 : opacity, visible: true,
    gradientTransform: [[i00, i01, -(i00 * p0[0] + i01 * p0[1])], [i10, i11, -(i10 * p0[0] + i11 * p0[1])]],
    gradientStops: stops.map((s) => ({ position: s.position, color: s.color }))
  };
}
function htmlBuildPaints(list, p, ctx) {
  const out = [];
  const grads = [].concat((p.build && p.build.gradient) || []);
  let gi = 0;
  for (const f of list || []) {
    if (f.type === "SOLID") out.push(htmlBuildSolid(f.hex, f.opacity));
    else if (f.type === "IMAGE") out.push(htmlBuildImagePaint(p, ctx));
    else if (f.type === "GRADIENT_LINEAR") {
      const g = htmlBuildGradient(grads[gi++], p.w, p.h, f.opacity);
      if (g) out.push(g);
      else { htmlBuildWarn(ctx, p, "gradient_parse", "cannot parse gradient, first stop color used"); out.push(htmlBuildSolid(f.hex, f.opacity)); }
    }
  }
  return typeof htmlDsPaints === "function" ? htmlDsPaints(list || [], out, p, ctx) : out;
}

// ---------- node properties ----------
function htmlBuildEffects(list) {
  return (list || []).map((e) => {
    const c = htmlBuildColor(e.hex) || { r: 0, g: 0, b: 0, a: 0.25 };
    const off = Array.isArray(e.offset) ? { x: e.offset[0], y: e.offset[1] } : e.offset || { x: 0, y: 0 };
    return { type: e.type, color: { r: c.r, g: c.g, b: c.b, a: c.a * (e.opacity === undefined || e.opacity === null ? 1 : e.opacity) }, offset: { x: off.x || 0, y: off.y || 0 }, radius: e.radius || 0, spread: e.spread || 0, visible: true, blendMode: "NORMAL" };
  });
}
function htmlBuildStyle(n, p, ctx) {
  const t = p.type;
  if (p.name) n.name = String(p.name);
  if (p.visible === false) n.visible = false;
  if (typeof p.opacity === "number" && p.opacity !== 1) n.opacity = p.opacity;
  if (t !== "SVG" && t !== "IMAGE") htmlBuildTry(ctx, p, "fills_error", () => { n.fills = htmlBuildPaints(p.fills, p, ctx); });
  if (t === "SVG" || t === "TEXT") {
    // svg keeps its own vector paints; text strokes are not modeled
  } else if (p.strokes && p.strokes.length) {
    htmlBuildTry(ctx, p, "stroke_error", () => {
      n.strokes = htmlBuildPaints(p.strokes, p, ctx);
      n.strokeAlign = "INSIDE";
      const s = p.build && p.build.strokeSides;
      if (s && s.length === 4 && !(s[0] === s[1] && s[1] === s[2] && s[2] === s[3])) {
        n.strokeTopWeight = s[0]; n.strokeRightWeight = s[1]; n.strokeBottomWeight = s[2]; n.strokeLeftWeight = s[3];
      } else n.strokeWeight = p.strokeWeight || (s && s[0]) || 1;
      // css padding sits inside the border, so the stroke has to count in the layout
      if (t === "FRAME" && p.layoutMode && p.layoutMode !== "NONE") n.strokesIncludedInLayout = true;
    });
  }
  if ((t === "FRAME" || t === "RECTANGLE" || t === "IMAGE") && p.radius) {
    const r = p.radius;
    htmlBuildTry(ctx, p, "radius_error", () => {
      if (r.every((v) => v === r[0])) { if (r[0]) n.cornerRadius = r[0]; }
      else { n.topLeftRadius = r[0]; n.topRightRadius = r[1]; n.bottomRightRadius = r[2]; n.bottomLeftRadius = r[3]; }
    });
  }
  if (p.effects && p.effects.length) htmlBuildTry(ctx, p, "effects_error", () => { n.effects = htmlBuildEffects(p.effects); });
  if (t === "FRAME") n.clipsContent = !!p.clips;
}
// T-134: a row of unequal flex-grow children is a native GRID with FLEX columns (Plugin API: layoutMode "GRID", gridRowCount, gridColumnCount,
// gridColumnGap, gridRowGap, gridColumnSizes [{type: "FLEX", value}], child.setGridChildPosition(row, col)). Any failure: the plain row, warning grid_unsupported.
function htmlBuildGrid(n, p, g, ctx) {
  try {
    n.layoutMode = "GRID";
    n.gridRowCount = 1; n.gridColumnCount = g.cols.length;
    n.gridColumnSizes = g.cols.map((v) => ({ type: "FLEX", value: v }));
    n.gridColumnGap = g.gap || 0; n.gridRowGap = 0;
    const pd = p.padding || [0, 0, 0, 0];
    n.paddingTop = pd[0]; n.paddingRight = pd[1]; n.paddingBottom = pd[2]; n.paddingLeft = pd[3];
    return true;
  } catch (e) { htmlBuildWarn(ctx, p, "grid_unsupported", htmlBuildErr(e) + ", a plain row is used"); return false; }
}
function htmlBuildFrameLayout(n, p, ctx) {
  const m = p.layoutMode;
  if (m !== "HORIZONTAL" && m !== "VERTICAL") { n.layoutMode = "NONE"; return; }
  if (m === "HORIZONTAL" && p.build && p.build.grid && htmlBuildGrid(n, p, p.build.grid, ctx)) return;
  n.layoutMode = m;
  htmlBuildTry(ctx, p, "layout_error", () => {
    if (p.layoutWrap === "WRAP") {
      if (m === "HORIZONTAL") { n.layoutWrap = "WRAP"; n.counterAxisSpacing = p.counterAxisSpacing || 0; }
      else htmlBuildWarn(ctx, p, "wrap_unsupported", "wrap is horizontal only, ignored for a vertical container");
    }
    n.itemSpacing = p.itemSpacing || 0;
    const pd = p.padding || [0, 0, 0, 0];
    n.paddingTop = pd[0]; n.paddingRight = pd[1]; n.paddingBottom = pd[2]; n.paddingLeft = pd[3];
    n.primaryAxisAlignItems = p.primaryAxisAlignItems || "MIN";
    let ca = p.counterAxisAlignItems || "MIN";
    if (ca === "BASELINE" && m !== "HORIZONTAL") ca = "MIN";
    n.counterAxisAlignItems = ca;
  });
}
function htmlBuildSizeModes(n, p, ctx) {
  if (p.layoutMode !== "HORIZONTAL" && p.layoutMode !== "VERTICAL") return;
  if (n.layoutMode === "GRID") return; // sizes of a grid come from layoutSizing* and the tracks
  const hugH = p.sizingH === "HUG", hugV = p.sizingV === "HUG";
  const horiz = p.layoutMode === "HORIZONTAL";
  htmlBuildTry(ctx, p, "layout_error", () => {
    n.primaryAxisSizingMode = (horiz ? hugH : hugV) ? "AUTO" : "FIXED";
    n.counterAxisSizingMode = (horiz ? hugV : hugH) ? "AUTO" : "FIXED";
  });
}

async function htmlBuildText(n, p, ctx) {
  const t = p.text || {};
  const base = htmlBuildFont(ctx, t.fontFamily, t.fontStyle);
  n.fontName = base;
  n.characters = String(t.characters === undefined ? "" : t.characters);
  const len = n.characters.length;
  if (t.fontSize) n.fontSize = t.fontSize;
  htmlBuildTry(ctx, p, "text_error", () => {
    n.lineHeight = typeof t.lineHeight === "number" ? { unit: "PIXELS", value: t.lineHeight } : { unit: "AUTO" };
    if (t.align) n.textAlignHorizontal = t.align;
  });
  if (typeof htmlDsTextStyle === "function") await htmlDsTextStyle(n, p, ctx);
  // T-131 / T-120: after the text style, which would reset them; set only when the style disagrees (keeps the style link otherwise)
  htmlBuildTry(ctx, p, "text_error", () => {
    if (t.decoration && n.textDecoration !== t.decoration) n.textDecoration = t.decoration;
    const ls = n.letterSpacing;
    if (typeof t.letterSpacing === "number" && t.letterSpacing && !(ls && ls.unit === "PIXELS" && Math.abs(ls.value - t.letterSpacing) < 0.01)) n.letterSpacing = { unit: "PIXELS", value: t.letterSpacing };
  });
  for (const r of t.ranges || []) {
    const s = Math.max(0, r.start | 0), e = Math.min(len, r.end | 0);
    if (!(e > s)) continue;
    htmlBuildTry(ctx, p, "range_error", () => {
      if (r.fontStyle) n.setRangeFontName(s, e, htmlBuildFont(ctx, t.fontFamily, r.fontStyle));
      if (r.fontSize) n.setRangeFontSize(s, e, r.fontSize);
      if (r.hex) n.setRangeFills(s, e, htmlBuildPaints([{ type: "SOLID", hex: r.hex, opacity: r.opacity, var: r.var }], p, ctx));
      if (r.decoration && (r.decoration !== "NONE" || t.decoration)) n.setRangeTextDecoration(s, e, r.decoration);
    });
  }
}
// IMAGE paint from p.build.img. Whatever cannot become one (not a data: URI, createImage fails) is a grey solid plus a warning:
// a container that took the image as its fill must never end up empty (T-103).
function htmlBuildImagePaint(p, ctx) {
  const src = String((p.build && p.build.img) || "");
  const m = /^data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(src);
  if (m && m[2]) {
    try {
      const img = figma.createImage(figma.base64Decode(m[3]));
      return { type: "IMAGE", imageHash: img.hash, scaleMode: "FILL", visible: true };
    } catch (e) { htmlBuildWarn(ctx, p, "img_failed", "createImage: " + htmlBuildErr(e)); }
  } else htmlBuildWarn(ctx, p, "img_placeholder", "image is not a data: URI, placeholder used: " + src.slice(0, 80));
  return htmlBuildSolid("#d9d9d9", 1);
}
// img leaf: svg data URI -> vector fitted by object-fit (html-img.js); anything else -> rectangle with the image paint (or the grey placeholder).
function htmlBuildImage(p, ctx) {
  const v = typeof htmlImgSvg === "function" ? htmlImgSvg(p, ctx) : null;
  if (v) return v;
  const r = figma.createRectangle();
  r.fills = [v === false ? htmlBuildSolid("#d9d9d9", 1) : htmlBuildImagePaint(p, ctx)];
  return r;
}

function htmlBuildCreate(p, ctx) {
  let n;
  if (p.type === "TEXT") { n = figma.createText(); }
  else if (p.type === "SVG") {
    try { n = figma.createNodeFromSvg(String((p.build && p.build.svg) || "")); }
    catch (e) { htmlBuildWarn(ctx, p, "svg_failed", htmlBuildErr(e)); n = figma.createRectangle(); n.fills = [htmlBuildSolid("#d9d9d9", 1)]; }
  } else if (p.type === "IMAGE") n = htmlBuildImage(p, ctx);
  else if (p.type === "RECTANGLE") n = figma.createRectangle();
  else n = figma.createFrame();
  return n;
}

function htmlBuildResize(n, p) { n.resize(Math.max(p.w || 0, 0.01), Math.max(p.h || 0, 0.01)); }

// Parent-dependent part: runs AFTER appendChild (FILL / HUG need the auto layout parent), before the children exist.
function htmlBuildPlace(e, par, ctx) {
  const p = e.p, n = e.n;
  const parAL = par && par.p.layoutMode && par.p.layoutMode !== "NONE";
  if (!par) return;
  if (parAL && p.positioning !== "ABSOLUTE") {
    let h = p.sizingH, v = p.sizingV;
    const canHug = p.type === "TEXT" || (p.type === "FRAME" && p.layoutMode && p.layoutMode !== "NONE") || (e.inst && n.layoutMode && n.layoutMode !== "NONE");
    if (!canHug) {
      if (h === "HUG" || v === "HUG") htmlBuildWarn(ctx, p, "sizing_coerced", "HUG not possible for " + p.type + ", FIXED used");
      if (h === "HUG") h = "FIXED"; if (v === "HUG") v = "FIXED";
    }
    htmlBuildTry(ctx, p, "sizing_error", () => { if (h && h !== "FIXED") n.layoutSizingHorizontal = h; });
    htmlBuildTry(ctx, p, "sizing_error", () => { if (v && v !== "FIXED") n.layoutSizingVertical = v; });
    if (par.n.layoutMode === "GRID") htmlBuildTry(ctx, p, "grid_position", () => n.setGridChildPosition(0, par.kids.length)); // T-134: one row, the i-th child in the i-th column
  } else {
    if (parAL) htmlBuildTry(ctx, p, "absolute_error", () => { n.layoutPositioning = "ABSOLUTE"; });
    if (parAL && p.constraints) htmlBuildTry(ctx, p, "constraints_error", () => { n.constraints = { horizontal: p.constraints.h, vertical: p.constraints.v }; });
    htmlBuildTry(ctx, p, "position_error", () => { n.x = p.x - par.p.x; n.y = p.y - par.p.y; });
  }
}

// 9.2: an element with data-component becomes an instance, its children are not built; no component found: plain frames (warning).
async function htmlBuildInstance(p, par, ctx, parentFigma, isRoot) {
  let n = null;
  try { n = await htmlInstBuild(p, ctx); } catch (err) { htmlBuildWarn(ctx, p, "instance_failed", htmlBuildErr(err)); }
  if (!n) return null;
  try { parentFigma.appendChild(n); } catch (err) { htmlBuildWarn(ctx, p, "node_error", htmlBuildErr(err)); try { n.remove(); } catch (e2) { /* nothing to clean */ } return null; }
  const e = { p: Object.assign({}, p, { type: "INSTANCE", children: [] }), n, par, kids: [], inst: true };
  ctx.entries.push(e);
  ctx.created++; ctx.instances++;
  if (!isRoot) htmlBuildPlace(e, par, ctx);
  return e;
}
async function htmlBuildNode(p, par, ctx, parentFigma, isRoot) {
  let n;
  if (p.component && typeof htmlInstBuild === "function") { const ie = await htmlBuildInstance(p, par, ctx, parentFigma, isRoot); if (ie) return ie; }
  try {
    n = htmlBuildCreate(p, ctx);
    if (p.type === "TEXT") await htmlBuildText(n, p, ctx);
    if (p.type === "FRAME") htmlBuildFrameLayout(n, p, ctx);
    htmlBuildStyle(n, p, ctx);
    htmlBuildTry(ctx, p, "resize_error", () => htmlBuildResize(n, p));
    if (p.type === "FRAME") htmlBuildSizeModes(n, p, ctx);
    if (typeof htmlDsBindNode === "function") htmlDsBindNode(n, p, ctx);
    if (p.type === "TEXT") htmlBuildTry(ctx, p, "text_error", () => { n.textAutoResize = (p.text && p.text.autoResize) || "WIDTH_AND_HEIGHT"; });
    // T-103: truncation (Plugin API: textTruncation "DISABLED" | "ENDING", maxLines >= 1 | null; set after the auto-resize mode)
    if (p.type === "TEXT" && p.text && p.text.maxLines) htmlBuildTry(ctx, p, "text_error", () => { n.textTruncation = "ENDING"; n.maxLines = p.text.maxLines; });
    parentFigma.appendChild(n);
  } catch (err) {
    htmlBuildWarn(ctx, p, "node_error", htmlBuildErr(err));
    try { if (n && !n.parent) n.remove(); } catch (e2) { /* nothing to clean */ }
    return null;
  }
  const e = { p, n, par, kids: [] };
  ctx.entries.push(e);
  ctx.created++;
  if (p.layoutMode === "HORIZONTAL" || p.layoutMode === "VERTICAL") ctx.al++;
  if (!isRoot) htmlBuildPlace(e, par, ctx);
  for (const c of p.children || []) {
    const ce = await htmlBuildNode(c, e, ctx, n, false);
    if (ce) e.kids.push(ce);
  }
  return e;
}

// ---------- self check ----------
function htmlBuildDelta(e, org) {
  let b = null;
  try { b = e.n.absoluteBoundingBox; } catch (x) { b = null; }
  if (!b) return null;
  const p = e.p;
  return Math.max(Math.abs(b.x - org.x - p.x), Math.abs(b.y - org.y - p.y), Math.abs(b.width - p.w), Math.abs(b.height - p.h));
}
function htmlBuildBox(e) { try { return e.n.absoluteBoundingBox || null; } catch (x) { return null; } }
// T-104: size and position are judged apart, and the position against the node's ACTUAL parent, so one shifted node
// does not drag its ancestors with it. delta/ok (absolute, 1 px) only feed the report.
const HTML_BUILD_TOL = 2;
function htmlBuildMeasure(ctx, org) {
  for (const e of ctx.entries) {
    e.delta = htmlBuildDelta(e, org); e.ok = e.delta === null || e.delta <= 1;
    const b = htmlBuildBox(e), p = e.p, pb = e.par ? htmlBuildBox(e.par) : org;
    e.dSize = b ? Math.max(Math.abs(b.width - p.w), Math.abs(b.height - p.h)) : 0;
    const ex = e.par ? p.x - e.par.p.x : p.x, ey = e.par ? p.y - e.par.p.y : p.y;
    e.dPos = b && pb ? Math.max(Math.abs(b.x - pb.x - ex), Math.abs(b.y - pb.y - ey)) : 0;
  }
}
// A container's own size is wrong: HUG becomes FIXED at the plan size (the root is always fixed).
// all: also when the width only follows the texts (the children are about to leave the flow, a hugging frame would collapse).
function htmlBuildFixSelf(e, ctx, all) {
  const p = e.p;
  e.fixed = true;
  if (e.par && p.sizingH !== "HUG" && p.sizingV !== "HUG") return false;
  if (!all && htmlBuildHugsLine(e)) {
    const b = htmlBuildBox(e);
    if (p.positioning === "ABSOLUTE" && p.constraints && p.constraints.h === "MAX" && b) e.n.x = p.x - e.par.p.x + p.w - b.width; // keeps its right edge
    if (p.sizingV !== "HUG" || !b || Math.abs(b.height - p.h) <= HTML_BUILD_TOL) return false;
    htmlBuildTry(ctx, p, "fallback_error", () => {
      e.n.layoutSizingVertical = "FIXED";
      e.n.resize(Math.max(e.n.width, 0.01), Math.max(p.h, 0.01));
      e.n.layoutSizingHorizontal = "HUG"; // resize() turns a hugging axis into FIXED
    });
    return true;
  }
  htmlBuildTry(ctx, p, "fallback_error", () => {
    if (e.par) {
      if (p.sizingH === "HUG") e.n.layoutSizingHorizontal = "FIXED";
      if (p.sizingV === "HUG") e.n.layoutSizingVertical = "FIXED";
    } else { e.n.primaryAxisSizingMode = "FIXED"; e.n.counterAxisSizingMode = "FIXED"; }
    htmlBuildResize(e.n, p);
  });
  return true;
}
// A leaf with a wrong size is fixed in place: text gets the DOM width (height follows its lines), anything else the DOM box.
// One-line text is left alone: its width is the font's, a fixed browser width would only wrap it.
function htmlBuildFixLeaf(e, ctx) {
  const p = e.p, n = e.n;
  e.fixed = true;
  if (p.type === "TEXT" && htmlBuildLines(p) === 1) return false;
  let fh = false, fv = false;
  try { fh = n.layoutSizingHorizontal === "FILL"; fv = n.layoutSizingVertical === "FILL"; } catch (x) { /* not in a flow */ }
  if (fh && fv) return false;
  htmlBuildTry(ctx, p, "fallback_error", () => {
    if (!fh && n.layoutSizingHorizontal === "HUG") n.layoutSizingHorizontal = "FIXED";
    if (p.type === "TEXT") {
      n.textAutoResize = "HEIGHT";
      n.resize(Math.max(fh ? n.width : p.w, 0.01), Math.max(n.height, 0.01));
      n.textAutoResize = "HEIGHT";
    } else {
      if (!fv && n.layoutSizingVertical === "HUG") n.layoutSizingVertical = "FIXED";
      n.resize(Math.max(fh ? n.width : p.w, 0.01), Math.max(fv ? n.height : p.h, 0.01));
    }
  });
  return true;
}
function htmlBuildApplyFallback(e, ctx) {
  const p = e.p;
  const hugs = e.kids.map(htmlBuildHugsLine);
  htmlBuildFixSelf(e, ctx, true);
  e.kids.forEach((k, i) => {
    htmlBuildTry(ctx, k.p, "fallback_error", () => {
      k.n.layoutPositioning = "ABSOLUTE";
      // one-line text keeps hugging: a fixed browser width wraps it in Figma, whose Inter runs a bit wider (T-105)
      if (k.p.type === "TEXT" && htmlBuildLines(k.p) === 1 && !(k.p.text && k.p.text.maxLines)) htmlBuildHugText(k);
      else if (!k.inst && !hugs[i]) htmlBuildResize(k.n, k.p);
      k.n.x = k.p.x - p.x + htmlBuildAlignShift(k); k.n.y = k.p.y - p.y;
    });
  });
  e.fb = true;
}

// ---------- text wrap guard (T-105) ----------
// Lines the text had in the browser: plan text.lines (mapper), else box height / line height.
function htmlBuildLines(p) {
  const t = p.text || {};
  if (t.lines) return t.lines;
  const lh = typeof t.lineHeight === "number" ? t.lineHeight : (t.fontSize || 12) * 1.2;
  return Math.max(1, Math.round((p.h || lh) / lh));
}
function htmlBuildFigmaLines(e) {
  const t = e.p.text || {};
  const lh = typeof t.lineHeight === "number" ? t.lineHeight : (t.fontSize || 12) * 1.2;
  let h = 0;
  try { h = e.n.height; } catch (x) { return null; }
  return Math.max(1, Math.round(h / lh));
}
function htmlBuildHugText(e) {
  e.n.textAutoResize = "WIDTH_AND_HEIGHT";
}
// A hugging text grows from its left edge; keep the right edge (RIGHT) or the middle (CENTER) where the browser had it.
function htmlBuildAlignShift(e) {
  if (e.p.type !== "TEXT") return 0;
  const a = e.p.text && e.p.text.align;
  if (a !== "RIGHT" && a !== "CENTER") return 0;
  let w = e.p.w;
  try { w = e.n.width; } catch (x) { /* plan width */ }
  return (e.p.w - w) * (a === "RIGHT" ? 1 : 0.5);
}
// Every text must keep the browser's line count. One-line text that wrapped goes back to hug; multi-line text that got an
// extra line is widened by up to 4%. What still wraps is counted (report.text_wrapped) and warned, never silent.
function htmlBuildTextGuard(ctx, report) {
  for (const e of ctx.entries) {
    if (e.p.type !== "TEXT") continue;
    const want = htmlBuildLines(e.p);
    let got = htmlBuildFigmaLines(e);
    if (got === null || got <= want) continue;
    htmlBuildTry(ctx, e.p, "text_error", () => {
      const inFlow = e.par && e.par.p.layoutMode && e.par.p.layoutMode !== "NONE" && e.n.layoutPositioning !== "ABSOLUTE";
      const align = (e.p.text && e.p.text.align) || "LEFT";
      if (want === 1 && inFlow && e.n.layoutSizingHorizontal === "FILL" && align !== "LEFT") return; // hug would lose the alignment: counted below
      if (want === 1) {
        if (inFlow) e.n.layoutSizingHorizontal = "HUG";
        htmlBuildHugText(e);
        if (!inFlow && e.par) e.n.x = e.p.x - e.par.p.x + htmlBuildAlignShift(e);
      } else {
        if (inFlow && e.n.layoutSizingHorizontal === "FILL") e.n.layoutSizingHorizontal = "FIXED";
        e.n.textAutoResize = "HEIGHT";
        for (const k of [1.01, 1.02, 1.04]) {
          e.n.resize(e.p.w * k, Math.max(e.n.height, 0.01));
          e.n.textAutoResize = "HEIGHT";
          if (htmlBuildFigmaLines(e) <= want) break;
        }
      }
    });
    got = htmlBuildFigmaLines(e);
    if (got !== null && got <= want) report.text_fixed++;
    else {
      report.text_wrapped++;
      htmlBuildWarn(ctx, e.p, "text_wrapped", "text wraps into " + got + " lines, browser had " + want + ": \"" + String((e.p.text && e.p.text.characters) || "").slice(0, 30) + "\"");
    }
  }
}
// Size is fine when within 2 px, or when a fix was already tried (it must not loop).
const htmlBuildSizeOk = (e) => e.dSize <= HTML_BUILD_TOL || !!e.fixed || !!e.inst;
function htmlBuildSelfCheck(root, ctx, report) {
  let org = { x: 0, y: 0 };
  try { const b = root.n.absoluteBoundingBox; if (b) org = { x: b.x, y: b.y }; } catch (e) { /* keep 0,0 */ }
  const rev = ctx.entries.slice().reverse(); // children before parents
  for (let round = 0; round < 8; round++) {
    htmlBuildMeasure(ctx, org);
    let changed = false;
    // 1) leaves with a wrong size are fixed in place; 2) containers whose children are right but whose own size is not;
    // 3) only then a container whose children have the right sizes but the wrong positions: its in-flow children go ABSOLUTE.
    for (const e of rev) if (!e.kids.length && !e.fixed && !e.inst && e.dSize > HTML_BUILD_TOL && htmlBuildFixLeaf(e, ctx)) changed = true;
    if (changed) continue;
    for (const e of rev) if (e.kids.length && !e.fixed && e.dSize > HTML_BUILD_TOL && e.kids.every(htmlBuildSizeOk) && htmlBuildFixSelf(e, ctx)) changed = true;
    if (changed) continue;
    for (const e of rev) {
      if (e.p.type !== "FRAME" || !e.kids.length || e.fb || e.p.layoutMode === "NONE") continue;
      const flow = e.kids.filter((k) => k.p.positioning !== "ABSOLUTE");
      if (!flow.length || !flow.every(htmlBuildSizeOk) || !htmlBuildMisplaced(e, flow)) continue;
      htmlBuildWarn(ctx, e.p, "absolute_fallback", "children positions off (max " + Math.round(Math.max(...flow.map((k) => k.dPos)) * 100) / 100 + " px), placed ABSOLUTE by plan boxes");
      htmlBuildApplyFallback(e, ctx);
      report.absolute_fallback++;
      changed = true;
    }
    if (!changed) break;
  }
  htmlBuildTextGuard(ctx, report);
  htmlBuildMeasure(ctx, org);
  for (const e of ctx.entries) {
    if (e.delta === null) continue;
    report.box_ok.den++;
    if (e.inst) { // rule 7: an instance is never stretched to the DOM box, a difference is only reported
      if (e.ok) report.box_ok.num++;
      else if (e.dSize > HTML_BUILD_TOL) { const b = htmlBuildBox(e); htmlDsWarnAdd(ctx.dsw, e.p, "instance_size_differs", e.p.component.name, "css " + e.p.w + "x" + e.p.h + " figma " + (b ? Math.round(b.width * 10) / 10 + "x" + Math.round(b.height * 10) / 10 : "?")); }
    } else if (e.ok) report.box_ok.num++;
    else htmlBuildWarn(ctx, e.p, "box_mismatch", "box differs from plan by " + Math.round(e.delta * 100) / 100 + " px");
  }
}

async function htmlBuild(plan, opts) {
  opts = opts || {};
  const ctx = { warnings: [], created: 0, al: 0, entries: [], fonts: new Map(), ds: null, dsw: new Map(), bound: 0, instances: 0, textStyles: 0 };
  const report = { root_id: null, created: 0, auto_layout: 0, absolute_fallback: 0, text_fixed: 0, text_wrapped: 0, box_ok: { num: 0, den: 0 }, warnings: ctx.warnings };
  if (!plan || !plan.root) { htmlBuildWarn(ctx, null, "no_plan", "plan.root is missing"); return report; }
  await htmlBuildLoadFonts(plan.root, ctx);
  if (typeof htmlDsIndex === "function") ctx.ds = await htmlDsIndex();
  const parent = opts.parent || figma.currentPage;
  const root = await htmlBuildNode(plan.root, null, ctx, parent, true);
  if (!root) return report;
  htmlBuildTry(ctx, plan.root, "position_error", () => {
    root.n.x = typeof opts.x === "number" ? opts.x : 0;
    root.n.y = typeof opts.y === "number" ? opts.y : 0;
    if (opts.name) root.n.name = String(opts.name);
  });
  report.root_id = root.n.id;
  htmlBuildSelfCheck(root, ctx, report);
  report.created = ctx.created;
  report.auto_layout = ctx.al;
  report.bound = ctx.bound;
  report.instances = ctx.instances;
  report.text_styles = ctx.textStyles;
  if (typeof htmlDsWarnFlush === "function") htmlDsWarnFlush(ctx.dsw, ctx.warnings);
  return report;
}
// html-bridge.js (T-077, F8.4): the sandbox half of bridge.fromHtml. The sandbox has no DOM, so the HTML goes to the
// plugin window (ui.html: hidden iframe + htmlWalk), the tree comes back as an HTML_TREE message, then htmlMap -> htmlBuild.
// Prefix: htmlBridge*. Message flow: sandbox HTML_WALK {reqId, html, width, height} -> ui; ui HTML_TREE {reqId, tree | error} -> sandbox.

const HTML_BRIDGE_PENDING = new Map();
let htmlBridgeSeq = 0;
let HTML_BRIDGE_TIMEOUT_MS = 20000; // let: the test shortens it
const HTML_BRIDGE_MAX_WARNINGS = 10;

// Called by messages.js for every HTML_TREE message from the window.
function htmlBridgeOnTree(msg) {
  const p = HTML_BRIDGE_PENDING.get(msg.reqId);
  if (!p) return;
  HTML_BRIDGE_PENDING.delete(msg.reqId);
  clearTimeout(p.timer);
  if (msg.error) p.reject(new Error("HTML_WALK_FAILED: " + msg.error));
  else p.resolve(msg.tree);
}

function htmlBridgeRequestTree(html, width, height) {
  return new Promise((resolve, reject) => {
    const reqId = "html_" + Date.now().toString(36) + "_" + (++htmlBridgeSeq);
    const timer = setTimeout(() => {
      HTML_BRIDGE_PENDING.delete(reqId);
      reject(new Error("HTML_WALK_TIMEOUT: the Mokido plugin window did not return the layout in " + (HTML_BRIDGE_TIMEOUT_MS / 1000) +
        " s. The plugin window must stay open (not closed); try again, or build the screen with figma_execute_code."));
    }, HTML_BRIDGE_TIMEOUT_MS);
    HTML_BRIDGE_PENDING.set(reqId, { resolve, reject, timer });
    try {
      figma.ui.postMessage({ type: "HTML_WALK", reqId, html: String(html), width, height });
    } catch (e) {
      HTML_BRIDGE_PENDING.delete(reqId);
      clearTimeout(timer);
      reject(e);
    }
  });
}

function htmlBridgeWarn(w) {
  const where = w.id != null ? w.id : (w.dom != null ? "dom" + w.dom : "-");
  return String(w.code) + " " + where + ": " + String(w.msg || "").slice(0, 110);
}

// bridge.fromHtml(html, { width | widths, height, parent, name, x, y }) -> compact report
async function htmlBridgeFromHtml(html, opts) {
  const o = opts || {};
  if (typeof html !== "string" || !html.trim()) throw new Error("bridge.fromHtml: html must be a non-empty string");
  const widths = Array.isArray(o.widths) && o.widths.length ? o.widths.map(Number) : [Number(o.width) || 1440];
  if (widths.length > 4) throw new Error("bridge.fromHtml: at most 4 widths per call, got " + widths.length + ". Split into several calls.");
  if (widths.some((w) => !(w >= 100 && w <= 8000))) throw new Error("bridge.fromHtml: width must be 100..8000 px, got " + JSON.stringify(widths));
  const height = Number(o.height) || 900;
  let parent = null;
  if (o.parent) {
    parent = typeof o.parent === "string" ? figma.getNodeById(o.parent) : o.parent;
    if (!parent || typeof parent.appendChild !== "function") throw new Error("bridge.fromHtml: parent " + String(o.parent) + " is not a node that can hold children");
  }
  const roots = [], perRoot = [], warnings = [], codes = {};
  let bound = 0, inst = 0, tst = 0, created = 0, al = 0, frames = 0, abs = 0, wrapped = 0, boxNum = 0, boxDen = 0, x = typeof o.x === "number" ? o.x : null, y = typeof o.y === "number" ? o.y : 0;
  for (let i = 0; i < widths.length; i++) {
    const w = widths[i];
    const tree = await htmlBridgeRequestTree(html, w, height);
    const plan = htmlMap(tree, {});
    if (x === null) {
      if (parent) x = 0;
      else { const pos = getFreeCanvasPosition(w, plan.root.h); x = pos.x; y = typeof o.y === "number" ? o.y : pos.y; }
    }
    const name = o.name ? (widths.length > 1 ? o.name + "@" + w : o.name) : (widths.length > 1 ? "HTML@" + w : "HTML");
    const report = await htmlBuild(plan, { parent: parent || figma.currentPage, x, y, name });
    if (report.root_id) {
      roots.push({ id: report.root_id, name, w: plan.root.w, h: plan.root.h, x, y });
      if (widths.length > 1) perRoot.push(w + ": " + report.created + " layers, AL " + report.auto_layout + "/" + plan.stats.frames + ", abs " + report.absolute_fallback + ", bound " + (report.bound || 0));
      try { if (activeCheckpoint) activeCheckpoint.created.push(report.root_id); } catch (e) { /* journal is best effort */ }
    }
    created += report.created; bound += report.bound || 0; inst += report.instances || 0; tst += report.text_styles || 0; al += report.auto_layout; frames += plan.stats.frames; abs += report.absolute_fallback; wrapped += report.text_wrapped || 0;
    boxNum += report.box_ok.num; boxDen += report.box_ok.den;
    report.warnings.concat(plan.warnings).forEach((wn) => {
      codes[wn.code] = (codes[wn.code] || 0) + 1;
      if (warnings.length < HTML_BRIDGE_MAX_WARNINGS && wn.code !== "absolute") warnings.push(htmlBridgeWarn(wn));
    });
    x += w + 80;
  }
  const out = {
    ok: roots.length === widths.length,
    roots,
    layers: created,
    auto_layout: frames ? Math.round((1000 * al) / frames) / 10 + "% of " + frames + " frames" : "n/a",
    absolute_fallback: abs,
    bound,
    instances: inst,
    text_styles: tst,
    text_wrapped: wrapped,
    boxes_within_1px: boxDen ? boxNum + "/" + boxDen : "n/a",
    warning_counts: codes
  };
  if (perRoot.length) out.per_root = perRoot;
  if (warnings.length) out.warnings = warnings;
  return out;
}
// Closes one undo step in Figma: without it consecutive plugin edits merge into a single
// Ctrl+Z. The edit is already on the canvas, so a failure here must not fail the call.
function commitUndoStep() {
  try {
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
  } catch (e) {}
}

// Moves the viewport to nodes an action created or changed. Skips ids that no longer exist
// and nodes on other pages: scrollAndZoomIntoView only accepts nodes of the current page.
function zoomToNodes(nodeIds) {
  if (!autoZoomEnabled) return;
  try {
    const nodes = [];
    for (const nid of new Set(nodeIds)) {
      const node = figma.getNodeById(nid);
      if (!node || node.removed || node.type === 'PAGE') continue;
      let page = node.parent;
      while (page && page.type !== 'PAGE') page = page.parent;
      if (page && page.id === figma.currentPage.id) nodes.push(node);
    }
    if (nodes.length > 0) figma.viewport.scrollAndZoomIntoView(nodes);
  } catch (e) {}
}

async function onExecute(msg) {
  const {
    id, code, description, capture, scale = 1, max_px, autoZoom = true, startTime,
    capture_node_ids, diff, writes, layers
  } = msg;
  const actionLabel = description || "AI Command Execution";
  const execStart = Date.now();

  let runningToast = null;
  if (allowCanvasToast()) {
    try { runningToast = figma.notify(`${actionLabel}...`, { timeout: 30000 }); } catch (e) {}
  }

  const logToUi = (text) => {
    figma.ui.postMessage({ type: 'LOG', text: String(text) });
  };

  const notifyCanvas = (text, opts) => {
    try {
      return figma.notify(text, opts);
    } catch (e) {
      return null;
    }
  };

  const reportProgress = (step, of, note) => {
    try {
      figma.ui.postMessage({ type: 'PROGRESS', id, step, of, note: note ? String(note) : undefined, ts: Date.now() });
    } catch (e) {}
  };

  // Every figma.create*() call the sandboxed code makes is journaled here so
  // rollback and the default capture target both know what this call did,
  // without requiring the agent to opt in. See "Checkpoint Journal" above.
  const cp = beginCheckpoint(actionLabel);
  const trackingFigma = createTrackingFigma();

  // A direct edit can miss the journal (node[key] = ...), so the server's flag decides for it.
  // No flag (an older server) counts as a write.
  let undoCommitted = false;
  const commitUndoIfWrote = (journal) => {
    const wrote = writes !== false || !!journal.checkpoint_id;
    if (wrote && !undoCommitted) {
      undoCommitted = true;
      commitUndoStep();
    }
  };

  let beforeShot = null;
  let beforeShotNote = null;
  if (diff === true && Array.isArray(capture_node_ids) && capture_node_ids.length > 0) {
    const before = capture_node_ids.map(nid => figma.getNodeById(nid)).filter(Boolean);
    if (before.length > 0) {
      // The first export of a page Figma has not rendered yet took 45-85 s
      // (bench 15.10): that pushed a trivial write past the escalation limit
      // and cost the agent a figma_job_status turn. The "before" image is a
      // nice-to-have; never let it hold the write.
      const shot = await Promise.race([
        exportCaptureTargets(before, scale, max_px),
        new Promise(resolve => setTimeout(() => resolve(null), BEFORE_SHOT_TIMEOUT_MS))
      ]);
      if (shot && shot.images.length > 0) beforeShot = shot.images[0];
      else if (!shot) beforeShotNote = "diff: the \"before\" screenshot took over " + (BEFORE_SHOT_TIMEOUT_MS / 1000) + " s (Figma still rendering), skipped; the change itself ran.";
    }
  }

  try {
    await Promise.all([ensureFont("Inter", "Regular"), ensureFont("Inter", "Medium"), ensureFont("Inter", "Bold")]);

    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
    // No wrapper newline/indent: keeps reported error line numbers aligned
    // with the code the agent actually sent.
    const bridgeApi = createBridgeApi();
    const fn = compileTracked(AsyncFunction, EXECUTE_PARAM_NAMES, code);

    const result = await fn(
      trackingFigma, ensureFont, notifyCanvas, logToUi,
      getFreeCanvasPosition, getFreeCanvasPosition, bridgeApi, reportProgress
    );

    const cpResult = cp.commit();

    // The server may shrink an oversized result before it reaches the model;
    // keeping the full value here lets the next call filter it instead of
    // re-running (and re-paying for) the whole traversal.
    BRIDGE_STATE.lastResult = result;

    const selection = figma.currentPage.selection;
    const journaled = cpResult.created.concat(cpResult.modified);
    // Placement moves nodes: a read, or a script that only selects or zooms, must not trigger it.
    if (smartPlacementEnabled && ((writes !== false && layers !== false) || journaled.length > 0)) {
      for (const selNode of selection) {
        if (selNode.parent === figma.currentPage && selNode.x === 0 && selNode.y === 0) {
          autoPositionIfColliding(selNode, 80);
        }
      }
    }
    commitUndoIfWrote(cpResult);
    if (writes === true && layers !== false) cp.noteGap(); // no flag (an older server): the script may have been a read
    if (autoZoom) zoomToNodes(journaled);

    let screenshot = null;
    let screenshots = null;
    let targetName = null;
    let targetId = null;
    let captureNote = null;

    if (capture) {
      const targets = resolveCaptureTargets(capture_node_ids, cpResult.created, cpResult.modified, selection);
      if (targets.length > 0) {
        const shot = await exportCaptureTargets(targets, scale, max_px);
        targetName = shot.targetName;
        targetId = shot.targetId;
        captureNote = shot.note;
        if (shot.images.length === 1) {
          screenshot = shot.images[0].base64;
        } else if (shot.images.length > 1) {
          screenshots = shot.images.map(img => ({ base64: img.base64, label: img.label }));
        }
      } else {
        // Never auto-export figma.currentPage: on a real file that is the
        // entire canvas, which is both enormous and almost never what the
        // agent meant to look at.
        captureNote =
          "Nothing was created, modified, selected, or passed via capture_node_ids, so no screenshot was taken " +
          "(capturing the whole page is disabled). Pass capture_node_ids, or select a node before returning.";
      }
    }

    const warnings = Array.from(cp.blocked).concat(lintNodes(
      (capture_node_ids || []).map(nid => figma.getNodeById(nid)).filter(Boolean)
        .concat(cpResult.created.map(nid => figma.getNodeById(nid)).filter(Boolean))
        .concat(cpResult.modified.map(nid => figma.getNodeById(nid)).filter(Boolean))
    ));

    if (runningToast) runningToast.cancel();
    if (allowCanvasToast()) {
      if (capture && (screenshot || screenshots)) {
        figma.notify(`${actionLabel} + capture sent to AI`, { timeout: 3000 });
      } else {
        figma.notify(`${actionLabel} — done!`, { timeout: 2500 });
      }
    }

    // The mutation already happened, so nothing below may turn into a failure
    // envelope: an untransferable value (figma.mixed, nodes, ...) degrades to a
    // placeholder and the call still reports success.
    let safeResult = result;
    let transferNote = null;
    try {
      safeResult = sanitizeForTransfer(result);
    } catch (sanErr) {
      safeResult = "[unserializable result]";
      transferNote = "Result could not be sanitized: " + ((sanErr && sanErr.message) || String(sanErr));
    }
    const envelope = {
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: safeResult !== undefined ? safeResult : "Execution finished successfully",
      resultStashed: result !== undefined,
      screenshot: screenshot,
      screenshots: screenshots,
      beforeScreenshot: beforeShot ? beforeShot.base64 : null,
      captureNote: [beforeShotNote, captureNote, transferNote].filter(Boolean).join(' ') || null,
      targetName: targetName,
      targetId: targetId,
      checkpointId: cpResult.checkpoint_id,
      created: cpResult.created,
      modified: cpResult.modified,
      overlays: cpResult.overlays && cpResult.overlays.length ? cpResult.overlays : undefined,
      warnings: warnings,
      durationMs: Date.now() - execStart,
      startTime: startTime
    };
    try {
      figma.ui.postMessage(envelope);
    } catch (postErr) {
      envelope.result = "[unserializable result]";
      envelope.captureNote = [captureNote, `Result could not be transferred (${(postErr && postErr.message) || String(postErr)}); the canvas changes above did apply.`].filter(Boolean).join(' ');
      figma.ui.postMessage(envelope);
    }
  } catch (err) {
    // Whatever was changed before the throw is still on the canvas: rollback-eligible, one undo step.
    const left = cp.commit();
    commitUndoIfWrote(left);
    if (writes === true && layers !== false) cp.noteGap(true);
    if (runningToast) runningToast.cancel();
    const enriched = enrichBridgeError(err);
    try { figma.notify(`Error: ${enriched.message}`, { error: true, timeout: 6000 }); } catch (e) {}

    // Where in the agent's code it failed (best effort — the stack format is engine-dependent).
    let loc = null;
    try {
      const AsyncFn = Object.getPrototypeOf(async function(){}).constructor;
      loc = locateErrorInCode(err && err.stack, code, await getAnonCalibration(AsyncFn));
    } catch (locErr) {}
    const atText = loc ? `\n  at line ${loc.line}: ${loc.at}` : '';

    const failure = {
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: enriched.hint ? `${enriched.message}${atText}\n\nHINT: ${enriched.hint}` : enriched.message + atText,
      code: enriched.code,
      durationMs: Date.now() - execStart,
      startTime: startTime
    };
    if (loc) { failure.line = loc.line; failure.column = loc.column; failure.at = loc.at; }
    // The ids the agent needs to finish or undo a half-done script, minus what it removed itself.
    const onCanvas = (nid) => { try { const n = figma.getNodeById(nid); return !!n && !n.removed; } catch (e) { return false; } };
    const created = left.created.filter(onCanvas);
    const modified = left.modified.filter(onCanvas);
    // Plain edits (node.x = ...) are in the checkpoint but not in `modified`: the id alone says so.
    if (created.length || modified.length || (left.checkpoint_id && left.edited > left.modified.length)) {
      failure.created = created;
      failure.modified = modified;
      failure.checkpointId = left.checkpoint_id;
    }
    figma.ui.postMessage(failure);
  } finally {
    restoreMessageHandler();
  }
}

async function onScreenshot(msg) {
  const { id, nodeIds, scale = 1, max_px, description = "Screenshot capture", startTime } = msg;

  let targets = [];
  if (nodeIds && typeof nodeIds === 'string' && nodeIds.trim().length > 0) {
    const ids = nodeIds.split(',').map(s => s.trim().replace(/-/g, ":"));
    for (const nid of ids) {
      const node = figma.getNodeById(nid);
      if (node) targets.push(node);
    }
  }

  if (targets.length === 0) {
    targets = figma.currentPage.selection.length > 0 ? figma.currentPage.selection : [figma.currentPage];
  }

  figma.notify(`Capturing screenshot (${targets.map(t => t.name).join(', ')})...`, { timeout: 2500 });

  try {
    const screenshots = [];
    for (const target of targets) {
      const shot = await captureSafe(target, scale, max_px);
      screenshots.push({
        id: target.id,
        name: target.name || "Node",
        base64: shot.base64,
        error: shot.error || undefined
      });
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: description,
      result: `Captured ${screenshots.length} node(s)`,
      screenshots: screenshots,
      startTime: startTime
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: description,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}
async function onFindComponents(msg) {
  const { id, query = '', page_name, include_variants = true, limit = 30, refresh_index, startTime } = msg;
  const actionLabel = `Find Components${query ? ` ("${query}")` : ''}`;

  try {
    // Candidate lookup goes through the Component Index (cached, tokenized,
    // ranked) instead of a page.findAll() on every call — see "Component
    // Index" above. Only the small, already-ranked candidate set below still
    // touches the live nodes, to build the exact same variants/properties
    // detail the old implementation returned.
    const candidates = searchComponentIndex(query, {
      pageName: page_name,
      limit: Math.max(limit, 60), // search wider than the final cap so per-candidate detail extraction can still legitimately drop a few (e.g. description-based matches this index doesn't rank) — trimmed to `limit` below
      forceRefresh: refresh_index === true
    });

    const q = query.trim().toLowerCase();
    const results = [];

    for (const entry of candidates) {
      const node = figma.getNodeById(entry.id);
      if (!node) continue; // stale index entry (deleted since last rebuild) — skip rather than error

      const name = node.name || '';
      const desc = node.description || '';
      const isComponentSet = node.type === 'COMPONENT_SET';

      let variantsMap = null;
      let propDefinitions = null;

      if (isComponentSet) {
        variantsMap = {};
        const defs = node.componentPropertyDefinitions || {};
        for (const [pName, def] of Object.entries(defs)) {
          if (def.type === 'VARIANT' && Array.isArray(def.variantOptions)) {
            variantsMap[pName] = def.variantOptions;
          } else {
            if (!propDefinitions) propDefinitions = {};
            propDefinitions[pName] = { type: def.type, defaultValue: def.defaultValue };
          }
        }

        if (Object.keys(variantsMap).length === 0 && node.children) {
          for (const child of node.children) {
            if (child.type === 'COMPONENT' && child.variantProperties) {
              for (const [k, v] of Object.entries(child.variantProperties)) {
                if (!variantsMap[k]) variantsMap[k] = [];
                if (!variantsMap[k].includes(v)) variantsMap[k].push(v);
              }
            }
          }
        }
      } else if (node.componentPropertyDefinitions) {
        propDefinitions = {};
        for (const [pName, def] of Object.entries(node.componentPropertyDefinitions)) {
          propDefinitions[pName] = { type: def.type, defaultValue: def.defaultValue };
        }
      }

      // The index already ranked by name/token match; a query can still hit
      // through the description or a variant VALUE the index doesn't see —
      // re-check those here so nothing the old substring search found is lost.
      let matches = true;
      if (q) {
        const inIndex = entry.tokens.some(t => t.indexOf(q) !== -1) || (entry.name || '').toLowerCase().indexOf(q) !== -1;
        const inDesc = desc.toLowerCase().indexOf(q) !== -1;
        let inVariants = false;
        if (variantsMap) {
          for (const [k, vals] of Object.entries(variantsMap)) {
            if (k.toLowerCase().indexOf(q) !== -1 || vals.some(v => String(v).toLowerCase().indexOf(q) !== -1)) {
              inVariants = true;
              break;
            }
          }
        }
        matches = inIndex || inDesc || inVariants;
      }
      if (!matches) continue;

      const item = {
        id: node.id,
        name,
        type: node.type,
        key: node.key,
        page: entry.pageName,
        description: desc || undefined
      };
      if (include_variants && isComponentSet && variantsMap) item.variants = variantsMap;
      if (propDefinitions) item.properties = propDefinitions;

      results.push(item);
      if (results.length >= limit) break;
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: results,
      startTime: startTime
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}

async function onInsertComponentInstance(msg) {
  const {
    id,
    component_name,
    component_id,
    properties = {},
    text_overrides = {},
    target_parent_id,
    position,
    capture = false,
    scale = 1,
    max_px,
    startTime
  } = msg;

  const actionLabel = `Insert Component "${component_name || component_id}"`;
  const cp = beginCheckpoint(actionLabel);
  let undoCommitted = false;
  let runningToast = null;
  if (allowCanvasToast()) {
    try { runningToast = figma.notify(`Inserting component...`, { timeout: 15000 }); } catch (e) {}
  }

  try {
    await Promise.all([ensureFont("Inter", "Regular"), ensureFont("Inter", "Medium"), ensureFont("Inter", "Bold")]);

    // Non-fatal problems surfaced in the result instead of vanishing into an
    // empty catch: a "success" response used to look identical whether every
    // requested property/override actually landed or none of them did.
    const propertyWarnings = [];

    // 1. Locate Master Component / Component Set
    let master = null;
    if (component_id) {
      master = figma.getNodeById(component_id.replace(/-/g, ":"));
    }

    if (!master && component_name) {
      const qName = component_name.trim().toLowerCase();
      for (const page of figma.root.children) {
        const candidates = page.findAll(n =>
          (n.type === 'COMPONENT_SET' || n.type === 'COMPONENT') &&
          (n.name.toLowerCase() === qName || n.name.toLowerCase().includes(qName))
        );
        if (candidates.length > 0) {
          // Prioritize exact match, then component sets, then components
          candidates.sort((a, b) => {
            const aExact = a.name.toLowerCase() === qName ? 2 : 0;
            const bExact = b.name.toLowerCase() === qName ? 2 : 0;
            const aSet = a.type === 'COMPONENT_SET' ? 1 : 0;
            const bSet = b.type === 'COMPONENT_SET' ? 1 : 0;
            return (bExact + bSet) - (aExact + aSet);
          });
          master = candidates[0];
          break;
        }
      }
    }

    if (!master) {
      throw new Error(`Component "${component_name || component_id}" was not found in document.`);
    }

    // 2. Resolve Variant and Instantiate
    let instance = null;
    if (master.type === 'COMPONENT') {
      instance = master.createInstance();
    } else if (master.type === 'COMPONENT_SET') {
      let bestChild = null;
      if (properties && Object.keys(properties).length > 0) {
        // Only a key that is an ACTUAL variant property name on this set can
        // decide a match. Component properties (text, boolean, instance-swap)
        // share the same `properties` object but are applied later via
        // instance.setProperties — treating THEM as unmatched variant keys
        // used to make every request with one "match" nothing and silently
        // fall through to master.children[0], the wrong instance.
        const variantKeyNames = new Set();
        for (const child of master.children) {
          if (child.type === 'COMPONENT' && child.variantProperties) {
            Object.keys(child.variantProperties).forEach(k => variantKeyNames.add(k.toLowerCase()));
          }
        }

        for (const child of master.children) {
          if (child.type === 'COMPONENT' && child.variantProperties) {
            let match = true;
            for (const [k, v] of Object.entries(properties)) {
              const kLower = k.toLowerCase();
              if (!variantKeyNames.has(kLower)) continue; // a component property, not a variant axis

              const childValKey = Object.keys(child.variantProperties).find(
                ck => ck.toLowerCase() === kLower
              );
              // The key IS a variant axis on this set but this child lacks it,
              // or its value differs — either way this child does not match.
              if (!childValKey || String(child.variantProperties[childValKey]).toLowerCase() !== String(v).toLowerCase()) {
                match = false;
                break;
              }
            }
            if (match) {
              bestChild = child;
              break;
            }
          }
        }

        if (!bestChild) {
          const requestedAxes = Object.keys(properties).filter(k => variantKeyNames.has(k.toLowerCase()));
          if (requestedAxes.length > 0) {
            throw new Error(
              `No variant of ComponentSet "${master.name}" matches ${JSON.stringify(properties)}. ` +
              `Known variant properties: ${[...variantKeyNames].join(', ') || '(none)'}.`
            );
          }
        }
      }

      if (!bestChild) {
        bestChild = master.defaultVariant || master.children[0];
      }

      if (!bestChild || bestChild.type !== 'COMPONENT') {
        throw new Error(`Failed to resolve valid variant in ComponentSet "${master.name}"`);
      }

      instance = bestChild.createInstance();

      // Apply remaining properties via setProperties. Failures used to be
      // swallowed silently — the agent saw a "success" result with a screenshot
      // of an instance whose requested properties were never actually applied.
      if (properties && Object.keys(properties).length > 0) {
        try {
          instance.setProperties(properties);
        } catch (pe) {
          propertyWarnings.push(`setProperties(${JSON.stringify(properties)}) failed: ${pe.message || pe}`);
        }
      }
    } else {
      throw new Error(`Target node "${master.name}" is of type "${master.type}", not a COMPONENT or COMPONENT_SET.`);
    }
    recordCreated(instance);

    // 3. Apply Text Overrides
    const appliedViaProperty = [];
    if (text_overrides && typeof text_overrides === 'object' && Object.keys(text_overrides).length > 0) {
      // Try Component Property Text Overrides first
      for (const [k, v] of Object.entries(text_overrides)) {
        try {
          instance.setProperties({ [k]: String(v) });
          appliedViaProperty.push(k);
        } catch (e) {}
      }
      // Direct nested text layer traversal for whatever wasn't a component property
      const appliedViaLayer = await applyTextOverrides(instance, text_overrides);
      const requested = Object.keys(text_overrides);
      const applied = new Set([...appliedViaProperty, ...appliedViaLayer]);
      const missed = requested.filter(k => !applied.has(k));
      if (missed.length > 0) {
        propertyWarnings.push(`text_overrides not applied (no matching text layer or property): ${missed.join(', ')}`);
      }
    }

    // 4. Attach to Target Container
    let parent = null;
    if (target_parent_id) {
      parent = figma.getNodeById(target_parent_id.replace(/-/g, ":"));
    }

    if (!parent) {
      const curSel = figma.currentPage.selection;
      if (curSel.length > 0 && curSel[0].type === 'FRAME') {
        parent = curSel[0];
      } else {
        parent = figma.currentPage;
      }
    }

    if (position && typeof position.index === 'number' && parent.insertChild) {
      parent.insertChild(position.index, instance);
    } else {
      parent.appendChild(instance);
    }

    if (position && typeof position.x === 'number' && typeof position.y === 'number') {
      instance.x = position.x;
      instance.y = position.y;
    } else if (parent === figma.currentPage) {
      autoPositionIfColliding(instance, 80);
    }

    // 5. Focus & Selection
    figma.currentPage.selection = [instance];
    commitUndoStep();
    undoCommitted = true;
    zoomToNodes([instance.id]);

    // 6. Screenshot Capture
    let screenshot = null;
    let captureNote = null;
    if (capture) {
      const shot = await captureSafe(instance, scale, max_px);
      screenshot = shot.base64;
      captureNote = shot.error;
    }

    const cpResult = cp.commit();
    const warnings = lintNodes([instance]).concat(propertyWarnings);

    if (runningToast) runningToast.cancel();
    if (allowCanvasToast()) {
      figma.notify(`Inserted ${instance.name}${capture && screenshot ? ' + capture' : ''}`, { timeout: 3000 });
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: {
        instanceId: instance.id,
        name: instance.name,
        masterComponentId: master.id,
        masterName: master.name,
        parentContainer: parent.name || parent.id,
        width: instance.width,
        height: instance.height,
        variantProperties: instance.variantProperties || undefined,
        warnings: propertyWarnings.length > 0 ? propertyWarnings : undefined
      },
      screenshot: screenshot,
      captureNote: captureNote,
      targetName: instance.name,
      targetId: instance.id,
      checkpointId: cpResult.checkpoint_id,
      created: cpResult.created,
      modified: cpResult.modified,
      warnings: warnings,
      startTime: startTime
    });
  } catch (err) {
    // A failure after the instance was created leaves it on the canvas.
    if (cp.commit().created.length > 0 && !undoCommitted) commitUndoStep();
    if (runningToast) runningToast.cancel();
    const enriched = enrichBridgeError(err);
    try { figma.notify(`Error: ${enriched.message}`, { error: true, timeout: 6000 }); } catch (e) {}

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: enriched.hint ? `${enriched.message}\n\nHINT: ${enriched.hint}` : enriched.message,
      code: enriched.code,
      startTime: startTime
    });
  }
}
async function onGetVariables(msg) {
  const { id, collection_name, limit = 300, startTime } = msg;
  const actionLabel = `Get Variables${collection_name ? ` ("${collection_name}")` : ''}`;

  try {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const variables = await figma.variables.getLocalVariablesAsync();

    const qColl = collection_name ? collection_name.trim().toLowerCase() : '';
    const filteredCollections = qColl
      ? collections.filter(c => c.name.toLowerCase() === qColl || c.name.toLowerCase().includes(qColl))
      : collections;

    const collData = [];
    const tokensData = [];
    // Unbounded on a large design-token file (hundreds of tokens x every mode)
    // used to flood the response; cap it like figma_find_components does.
    const maxTokens = typeof limit === 'number' && limit > 0 ? limit : 300;
    let truncated = false;

    outer:
    for (const col of filteredCollections) {
      collData.push({
        id: col.id,
        name: col.name,
        defaultModeId: col.defaultModeId,
        modes: col.modes.map(m => ({ modeId: m.modeId, name: m.name }))
      });

      // Collect variables belonging to this collection
      const colVars = variables.filter(v => v.variableCollectionId === col.id);
      for (const v of colVars) {
        if (tokensData.length >= maxTokens) { truncated = true; break outer; }
        const valuesByMode = {};
        for (const mode of col.modes) {
          valuesByMode[mode.name] = v.valuesByMode[mode.modeId];
        }
        tokensData.push({
          id: v.id,
          name: v.name,
          resolvedType: v.resolvedType,
          collectionName: col.name,
          description: v.description || undefined,
          valuesByMode: valuesByMode
        });
      }
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: {
        collections: collData,
        tokens: tokensData,
        truncated: truncated || undefined,
        truncatedNote: truncated
          ? `Showing the first ${maxTokens} tokens. Pass a narrower "collection_name" or a higher "limit" to see more.`
          : undefined
      },
      startTime: startTime
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}

async function onSetVariablesMode(msg) {
  const { id, collection_name, mode_name, target_id, capture = false, scale = 1, max_px, startTime } = msg;
  const actionLabel = `Set Variable Mode "${mode_name}" on "${collection_name}"`;

  try {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const qColl = (collection_name || '').trim().toLowerCase();
    const qMode = (mode_name || '').trim().toLowerCase();

    const col = collections.find(c => c.name.toLowerCase() === qColl || c.name.toLowerCase().includes(qColl));
    if (!col) {
      throw new Error(`Variable collection "${collection_name}" not found.`);
    }

    const targetMode = col.modes.find(m => m.name.toLowerCase() === qMode || m.name.toLowerCase().includes(qMode));
    if (!targetMode) {
      const availableModes = col.modes.map(m => m.name).join(', ');
      throw new Error(`Mode "${mode_name}" not found in collection "${col.name}". Available modes: ${availableModes}`);
    }

    let targetNode = null;
    if (target_id) {
      targetNode = figma.getNodeById(target_id.replace(/-/g, ":"));
    }

    if (!targetNode) {
      const curSel = figma.currentPage.selection;
      targetNode = curSel.length > 0 ? curSel[0] : figma.currentPage;
    }

    targetNode.setExplicitVariableModeForCollection(col, targetMode.modeId);
    noteUnjournaledWrite(actionLabel);
    commitUndoStep();

    let screenshot = null;
    let captureNote = null;
    if (capture) {
      const shot = await captureSafe(targetNode, scale, max_px);
      screenshot = shot.base64;
      captureNote = shot.error;
    }

    figma.notify(`Theme switched to "${targetMode.name}" on ${targetNode.name}`, { timeout: 3000 });

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: `Successfully set mode "${targetMode.name}" (${targetMode.modeId}) for collection "${col.name}" on "${targetNode.name}"`,
      screenshot: screenshot,
      captureNote: captureNote,
      targetName: targetNode.name,
      targetId: targetNode.id,
      startTime: startTime
    });
  } catch (err) {
    figma.notify(`Error: ${err.message || String(err)}`, { error: true, timeout: 6000 });

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}

async function onInsertSvg(msg) {
  const {
    id,
    svg_code,
    name,
    width,
    height,
    fill_override,
    stroke_override,
    color_override,
    target_parent_id,
    position,
    as_component = false,
    capture = false,
    scale = 2.0,
    max_px,
    startTime
  } = msg;

  const actionLabel = `Insert SVG "${name || 'Vector'}"`;
  const cp = beginCheckpoint(actionLabel);
  let undoCommitted = false;
  let runningToast = null;
  if (allowCanvasToast()) {
    try { runningToast = figma.notify(`Inserting vector SVG...`, { timeout: 15000 }); } catch (e) {}
  }

  try {
    if (!svg_code || typeof svg_code !== 'string' || !svg_code.includes('<svg')) {
      throw new Error("Invalid or empty svg_code. Must be a valid <svg ...>...</svg> XML string.");
    }

    // 1. Create node from SVG
    const rawNode = figma.createNodeFromSvg(svg_code);
    rawNode.name = name || "SVG Vector";
    recordCreated(rawNode);

    // 2. Proportional Scaling
    const origW = rawNode.width;
    const origH = rawNode.height;
    if ((width && width !== origW) || (height && height !== origH)) {
      const targetW = width || ((origW / origH) * height);
      const targetH = height || ((origH / origW) * width);
      applyScaleConstraints(rawNode);
      rawNode.resize(targetW, targetH);
    }

    // 3. Color Overrides
    const fillColor = parseColor(fill_override);
    const strokeColor = parseColor(stroke_override);
    const universalColor = parseColor(color_override);

    if (fillColor || strokeColor || universalColor) {
      applyVectorColors(rawNode, { fillColor, strokeColor, universalColor });
    }

    // 4. Wrap as Component if requested
    let finalNode = rawNode;
    if (as_component) {
      const comp = figma.createComponent();
      comp.name = name || "Icon / " + (rawNode.name || "Vector");
      comp.resize(rawNode.width, rawNode.height);
      for (const child of [...rawNode.children]) {
        comp.appendChild(child);
      }
      rawNode.remove();
      finalNode = comp;
      recordCreated(finalNode);
    }

    // 5. Attach to Target Container
    let parent = null;
    if (target_parent_id) {
      parent = figma.getNodeById(target_parent_id.replace(/-/g, ":"));
    }

    if (!parent) {
      const curSel = figma.currentPage.selection;
      if (curSel.length > 0 && curSel[0].type === 'FRAME') {
        parent = curSel[0];
      } else {
        parent = figma.currentPage;
      }
    }

    if (position && typeof position.index === 'number' && parent.insertChild) {
      parent.insertChild(position.index, finalNode);
    } else {
      parent.appendChild(finalNode);
    }

    if (position && typeof position.x === 'number' && typeof position.y === 'number') {
      finalNode.x = position.x;
      finalNode.y = position.y;
    } else if (parent === figma.currentPage) {
      autoPositionIfColliding(finalNode, 60);
    }

    // 6. Viewport Focus & Capture
    figma.currentPage.selection = [finalNode];
    commitUndoStep();
    undoCommitted = true;
    zoomToNodes([finalNode.id]);

    let screenshot = null;
    let captureNote = null;
    if (capture) {
      const shot = await captureSafe(finalNode, scale, max_px);
      screenshot = shot.base64;
      captureNote = shot.error;
    }

    const cpResult = cp.commit();
    const warnings = lintNodes([finalNode]);

    if (runningToast) runningToast.cancel();
    if (allowCanvasToast()) {
      figma.notify(`Vector inserted: ${finalNode.name}${capture && screenshot ? ' + capture' : ''}`, { timeout: 3000 });
    }

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: {
        nodeId: finalNode.id,
        name: finalNode.name,
        type: finalNode.type,
        width: finalNode.width,
        height: finalNode.height,
        parentContainer: parent.name || parent.id
      },
      screenshot: screenshot,
      captureNote: captureNote,
      targetName: finalNode.name,
      targetId: finalNode.id,
      checkpointId: cpResult.checkpoint_id,
      created: cpResult.created,
      modified: cpResult.modified,
      warnings: warnings,
      startTime: startTime
    });
  } catch (err) {
    // A failure after the nodes were created leaves them on the canvas.
    if (cp.commit().created.length > 0 && !undoCommitted) commitUndoStep();
    if (runningToast) runningToast.cancel();
    const enriched = enrichBridgeError(err);
    try { figma.notify(`Error: ${enriched.message}`, { error: true, timeout: 6000 }); } catch (e) {}

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: enriched.hint ? `${enriched.message}\n\nHINT: ${enriched.hint}` : enriched.message,
      code: enriched.code,
      startTime: startTime
    });
  }
}
async function onGetCanvasLayout(msg) {
  const { id, direction = 'RIGHT', gap = 80, limit = 200, layout, columns, startTime } = msg;
  const actionLabel = "Get Canvas Layout";

  try {
    const page = figma.currentPage;
    const topNodes = page.children.filter(n => n.visible !== false);
    // Bounds are computed over EVERY node so the suggested position stays
    // correct even on a page with hundreds of artboards; only the listing
    // sent back to the model is capped.
    const maxListed = typeof limit === 'number' && limit > 0 ? limit : 200;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const artboards = [];

    for (const n of topNodes) {
      if (n.x < minX) minX = n.x;
      if (n.x + n.width > maxX) maxX = n.x + n.width;
      if (n.y < minY) minY = n.y;
      if (n.y + n.height > maxY) maxY = n.y + n.height;

      if (artboards.length < maxListed) {
        artboards.push({
          id: n.id,
          name: n.name,
          type: n.type,
          x: Math.round(n.x),
          y: Math.round(n.y),
          width: Math.round(n.width),
          height: Math.round(n.height)
        });
      }
    }

    const suggestedPos = getFreeCanvasPosition(400, 800, { direction, gap, layout, columns });

    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: true,
      description: actionLabel,
      result: {
        pageName: page.name,
        totalArtboards: topNodes.length,
        artboards: artboards,
        truncated: topNodes.length > artboards.length || undefined,
        canvasBounds: topNodes.length > 0 ? {
          minX: Math.round(minX),
          maxX: Math.round(maxX),
          minY: Math.round(minY),
          maxY: Math.round(maxY)
        } : null,
        suggestedNextPosition: suggestedPos
      },
      startTime: startTime
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: id,
      success: false,
      description: actionLabel,
      error: err.message || String(err),
      startTime: startTime
    });
  }
}

async function onReadCanvas(msg) {
  const { id, node_ids, depth, include_hidden, startTime } = msg;
  const actionLabel = "Read Canvas";

  try {
    const result = readCanvasTree({
      node_ids: node_ids ? String(node_ids).split(',').map(s => s.trim()).filter(Boolean) : null,
      depth,
      include_hidden
    });
    figma.ui.postMessage({ type: 'RESULT', id, success: true, description: actionLabel, result, startTime });
  } catch (err) {
    const enriched = enrichBridgeError(err);
    figma.ui.postMessage({
      type: 'RESULT', id, success: false, description: actionLabel,
      error: enriched.hint ? `${enriched.message}\n\nHINT: ${enriched.hint}` : enriched.message,
      code: enriched.code,
      startTime
    });
  }
}

async function onRollback(msg) {
  const { id, checkpoint_id, startTime } = msg;
  const actionLabel = `Rollback ${checkpoint_id || 'last'}`;

  try {
    await loadCheckpointFonts(checkpoint_id || 'last');
    const result = rollbackCheckpoint(checkpoint_id || 'last');
    commitUndoStep();
    zoomToNodes(result.restored);
    figma.notify(`Rolled back "${result.label}" (${result.removed.length} removed, ${result.restored.length} restored)`, { timeout: 3500 });
    figma.ui.postMessage({ type: 'RESULT', id, success: true, description: actionLabel, result, startTime });
  } catch (err) {
    figma.ui.postMessage({
      type: 'RESULT', id, success: false, description: actionLabel,
      error: err.message || String(err), startTime
    });
  }
}

// Set by the Control tab's Pause button. Gated centrally below rather than in
// each handler, so pausing genuinely stops every write-type message the same
// way instead of needing to be threaded through each one individually.
let executionPaused = false;
const PAUSABLE_TYPES = new Set([
  'EXECUTE', 'INSERT_COMPONENT_INSTANCE', 'INSERT_SVG', 'SET_VARIABLES_MODE'
]);

const onBridgeMessage = async (msg) => {
  if (msg.type === 'SET_PAUSED') {
    executionPaused = msg.value === true;
    figma.ui.postMessage({ type: 'PAUSED_STATE', paused: executionPaused });
    return;
  }

  if (executionPaused && PAUSABLE_TYPES.has(msg.type || 'EXECUTE')) {
    figma.ui.postMessage({
      type: 'RESULT',
      id: msg.id,
      success: false,
      description: msg.description || 'AI Command',
      error: 'Paused by the user in the Mokido plugin. Ask them to press Resume there.',
      code: 'EXECUTION_PAUSED',
      startTime: msg.startTime
    });
    return;
  }

  if (msg.type === 'HTML_TREE') {
    htmlBridgeOnTree(msg);
    return;
  }

  if (msg.type === 'JUMP_TO_NODE') {
    try {
      const node = figma.getNodeById(msg.nodeId);
      if (node && 'x' in node) {
        figma.currentPage.selection = [node];
        figma.viewport.scrollAndZoomIntoView([node]);
      }
    } catch (e) {}
    return;
  }

  if (msg.type === 'SET_AUTO_ZOOM') {
    autoZoomEnabled = msg.value === true;
    return;
  }

  if (msg.type === 'SET_SMART_PLACEMENT') {
    smartPlacementEnabled = msg.value === true;
    return;
  }

  if (msg.type === 'RESIZE_WINDOW') {
    figma.ui.resize(msg.width, msg.height);
    return;
  }

  if (msg.type === 'SAVE_SETTINGS') {
    try {
      await figma.clientStorage.setAsync('antigravity_settings', msg.settings);
    } catch (e) {}
    return;
  }

  if (msg.type === 'LOAD_SETTINGS') {
    try {
      const settings = await figma.clientStorage.getAsync('antigravity_settings') || {};
      figma.ui.postMessage({ type: 'SETTINGS_LOADED', settings });
    } catch (e) {
      figma.ui.postMessage({ type: 'SETTINGS_LOADED', settings: {} });
    }
    return;
  }

  // ==========================================
  // 1. Generic JS Sandbox Execution
  // ==========================================
  if (msg.type === 'EXECUTE') {
    await onExecute(msg);
  }

  // ==========================================
  // 2. High-Performance Canvas Screenshot
  // ==========================================
  else if (msg.type === 'SCREENSHOT') {
    await onScreenshot(msg);
  }

  // ==========================================
  // 3. Design System: Find Components & Sets
  // ==========================================
  else if (msg.type === 'FIND_COMPONENTS') {
    await onFindComponents(msg);
  }

  // ==========================================
  // 4. Design System: Insert Component Instance
  // ==========================================
  else if (msg.type === 'INSERT_COMPONENT_INSTANCE') {
    await onInsertComponentInstance(msg);
  }

  // ==========================================
  // 5. Design System: Get Variables & Tokens
  // ==========================================
  else if (msg.type === 'GET_VARIABLES') {
    await onGetVariables(msg);
  }

  // ==========================================
  // 6. Design System: Set Variables Mode
  // ==========================================
  else if (msg.type === 'SET_VARIABLES_MODE') {
    await onSetVariablesMode(msg);
  }

  // ==========================================
  // 7. Direct SVG & Vector Import
  // ==========================================
  else if (msg.type === 'INSERT_SVG') {
    await onInsertSvg(msg);
  }

  // ==========================================
  // 8. Canvas Layout & Smart Bounds
  // ==========================================
  else if (msg.type === 'GET_CANVAS_LAYOUT') {
    await onGetCanvasLayout(msg);
  }

  // ==========================================
  // 9. Read Canvas — live-document optimizer input (figma_read_canvas)
  // ==========================================
  else if (msg.type === 'READ_CANVAS') {
    await onReadCanvas(msg);
  }

  // ==========================================
  // 10. Checkpoint Journal — rollback & listing (figma_rollback)
  // ==========================================
  else if (msg.type === 'ROLLBACK') {
    await onRollback(msg);
  }

  else if (msg.type === 'LIST_CHECKPOINTS') {
    const { id, startTime } = msg;
    try {
      const result = createBridgeApi().checkpoints();
      figma.ui.postMessage({ type: 'RESULT', id, success: true, description: "List Checkpoints", result, startTime });
    } catch (err) {
      figma.ui.postMessage({ type: 'RESULT', id, success: false, description: "List Checkpoints", error: err.message || String(err), startTime });
    }
  }

  // ==========================================
  // 11. Target Router — document identity, requested by the UI so it can
  //     report fileKey/fileName/pageName/pluginVersion on CLIENT_READY /
  //     CLIENT_FOCUS. figma.* is only reachable from this sandbox, not ui.html.
  // ==========================================
  else if (msg.type === 'GET_DOC_INFO') {
    try {
      figma.ui.postMessage({
        type: 'DOC_INFO',
        fileKey: (typeof figma.fileKey !== 'undefined' ? figma.fileKey : null),
        fileName: figma.root.name,
        pageName: figma.currentPage.name,
        pageId: figma.currentPage.id
      });
    } catch (e) {}
  }
};
figma.ui.onmessage = onBridgeMessage;

// Keep the UI's document-identity payload (used for Target Router focus
// routing) fresh across page switches without waiting for a poll.
if (typeof figma.on === 'function') {
  try {
    figma.on('currentpagechange', () => {
      figma.ui.postMessage({ type: 'PAGE_CHANGED', pageName: figma.currentPage.name, pageId: figma.currentPage.id });
    });
  } catch (e) {}
}
