
// --- Checkpoint Journal state ----------------------------------------------
const CHECKPOINTS = [];   // in-memory only — cleared on plugin reload, see api.info().checkpoints
const CHECKPOINTS_MAX = 50; // bound memory on a long-running session
let activeCheckpoint = null;
let checkpointSeq = 0;

function beginCheckpoint(label) {
  checkpointSeq += 1;
  const cp = {
    id: "cp_" + Date.now().toString(36) + "_" + checkpointSeq,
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
      return { checkpoint_id: cp.id, created: cp.created.slice(), modified: cp.modified.map(m => m.id), overlays: (cp.overlays || []).slice() };
    }
  };
}

function snapshotNodeProps(node) {
  const snap = { id: node.id };
  try {
    if ("x" in node) snap.x = node.x;
    if ("y" in node) snap.y = node.y;
    if ("width" in node && "height" in node && typeof node.resize === "function") {
      snap.width = node.width;
      snap.height = node.height;
    }
    if ("fills" in node && node.fills !== figma.mixed) snap.fills = JSON.parse(JSON.stringify(node.fills));
    if (node.type === "TEXT" && "characters" in node) snap.characters = node.characters;
    if ("opacity" in node) snap.opacity = node.opacity;
    if ("visible" in node) snap.visible = node.visible;
    if ("cornerRadius" in node && node.cornerRadius !== figma.mixed) snap.cornerRadius = node.cornerRadius;
    if (Array.isArray(node.reactions)) snap.reactions = JSON.parse(JSON.stringify(node.reactions));
    if ("overlayPositionType" in node) {
      snap.overlayPositionType = node.overlayPositionType;
      snap.overlayBackground = JSON.parse(JSON.stringify(node.overlayBackground || { type: "NONE" }));
      snap.overlayBackgroundInteraction = node.overlayBackgroundInteraction;
    }
  } catch (e) {
    // A property that refuses to read (mixed values, locked nodes) just means
    // less gets restored for that node — never fails the checkpoint itself.
  }
  return snap;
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

function trackModification(node) {
  if (!activeCheckpoint || !node || !node.id) return node;
  if (activeCheckpoint.modified.some(m => m.id === node.id)) return node; // first snapshot wins per checkpoint
  activeCheckpoint.modified.push(snapshotNodeProps(node));
  return node;
}

function restoreNodeProps(node, snap) {
  try {
    if ("width" in snap && "height" in snap && typeof node.resize === "function") node.resize(snap.width, snap.height);
    if ("x" in snap) node.x = snap.x;
    if ("y" in snap) node.y = snap.y;
    if ("fills" in snap) node.fills = snap.fills;
    if ("characters" in snap && node.type === "TEXT") node.characters = snap.characters; // best-effort: font may need reloading
    if ("opacity" in snap) node.opacity = snap.opacity;
    if ("visible" in snap) node.visible = snap.visible;
    if ("cornerRadius" in snap) node.cornerRadius = snap.cornerRadius;
    if ("reactions" in snap) node.reactions = snap.reactions;
    if ("overlayPositionType" in snap) {
      // Read-only in the Plugin API: try each, never let it abort the restore.
      for (const k of ["overlayPositionType", "overlayBackground", "overlayBackgroundInteraction"]) {
        try { if (JSON.stringify(node[k]) !== JSON.stringify(snap[k])) node[k] = snap[k]; } catch (e) {}
      }
    }
  } catch (e) {
    // Best-effort restore — a single unrestorable property must not abort the rest of the rollback.
  }
}

function rollbackCheckpoint(id) {
  const cp = id === "last"
    ? CHECKPOINTS.slice().reverse().find(c => c.committed && !c.rolledBack)
    : CHECKPOINTS.find(c => c.id === id);

  if (!cp) {
    throw new Error(
      `No rollback-eligible checkpoint found for "${id}". Use bridge.checkpoints() to list committed checkpoints.`
    );
  }
  if (cp.rolledBack) {
    throw new Error(`Checkpoint "${cp.id}" ("${cp.label}") was already rolled back.`);
  }

  const removed = [];
  const restored = [];
  const missing = [];
  const kept = [];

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

  for (const snap of cp.modified) {
    const node = figma.getNodeById(snap.id);
    if (node) { restoreNodeProps(node, snap); restored.push(snap.id); }
    else missing.push(snap.id);
  }

  if (kept.length > 0 && removed.length === 0 && restored.length === 0) {
    throw new Error(
      `"${cp.label}" was not rolled back: it grouped or converted layers that existed before, and removing the result ` +
      "would delete them too. Undo it in Figma with Ctrl+Z / Cmd+Z."
    );
  }
  cp.rolledBack = true;
  const report = { checkpoint_id: cp.id, label: cp.label, removed, restored, missing };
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
