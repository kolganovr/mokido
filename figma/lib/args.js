// ------------------------------------------------------------------
// Argument names agents get wrong (T-166). Claude sessions 01.10-10.12.2026:
// node_id instead of node_ids, mode:"context" instead of context:true,
// max_size / max_side instead of max_px, timeout_ms instead of wait_ms,
// offset on figma_execute_code. Claude Code refuses an undeclared argument
// before sending it (a wasted turn, but it names the right ones); other
// clients send it and the server used to drop it silently - the screenshot
// came at the default size, the read without context, and nobody knew why.
// Now a known alias is mapped to the real name, and anything else unknown is
// dropped with a note in the reply that names the argument to use.
// ------------------------------------------------------------------
const { TOOLS } = require("./tools");
const { mergeNote } = require("./shrink");

// real name -> names models reach for. Only applied when the tool declares
// the real name and the call did not pass it.
const ALIASES = {
  node_ids: ["node_id", "nodeId", "nodeIds", "ids", "node_ID"],
  capture_node_ids: ["captureNodeIds", "capture_ids"],
  max_px: ["max_size", "max_side", "maxPx", "max_dim", "max_dimension", "maxSize"],
  wait_ms: ["timeout_ms", "timeout", "waitMs", "wait"],
  job_id: ["jobId"],
  checkpoint_id: ["checkpointId"],
  max_output_bytes: ["maxOutputBytes"],
  find_text: ["findText"],
  find_type: ["findType"]
};

const INSPECT_VIEWS = ["map", "table", "flow"];

// The router honours some options on tools that don't declare them
// (max_output_bytes, scale, max_px, budget_tokens; the pre-4.2
// max_output_chars), so a name any tool declares is passed through untouched
// and never flagged: only names no tool knows get a note.
const ANY_TOOL_NAMES = new Set(["max_output_chars"]);
for (const t of TOOLS) for (const k of Object.keys((t.inputSchema && t.inputSchema.properties) || {})) ANY_TOOL_NAMES.add(k);

const SPECIAL_NOTES = {
  figma_execute_code: {
    offset: "figma_execute_code has no `offset` (ignored): its reply is not paged, the full value stays in bridge.state.lastResult. Read long things with figma_inspect, which pages (offset / next_offset)."
  }
};

function editDistance(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i].concat(new Array(n).fill(0)));
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[m][n];
}

function closestName(key, names) {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  let best = null, bestD = Infinity;
  for (const n of names) {
    const d = editDistance(k, n.toLowerCase().replace(/[^a-z0-9]/g, ""));
    if (d < bestD) { best = n; bestD = d; }
  }
  return bestD <= Math.max(1, Math.floor(k.length / 4)) ? best : null;
}

// -> { args, notes }: args with aliases mapped; notes: one line per argument
// no tool knows (passed on, ignored downstream as before), naming what to use.
function normalizeToolArgs(name, args) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool || !args || typeof args !== "object" || Array.isArray(args)) return { args, notes: [] };
  const props = (tool.inputSchema && tool.inputSchema.properties) || {};
  const declared = Object.keys(props);
  const out = Object.assign({}, args);
  const notes = [];

  // figma_inspect: mode:"context" | "map" | "table" | "flow" (3 sessions sent it).
  if (name === "figma_inspect" && "mode" in out) {
    const m = String(out.mode).toLowerCase();
    if (m === "context") { if (out.context === undefined) out.context = true; }
    else if (INSPECT_VIEWS.indexOf(m) !== -1) { if (out.view === undefined) out.view = m; }
    else notes.push(`ignored \`mode: ${JSON.stringify(out.mode)}\`: figma_inspect takes context: true, or view: "map" | "table" | "flow".`);
    delete out.mode;
  }

  for (const [real, aliases] of Object.entries(ALIASES)) {
    if (declared.indexOf(real) === -1) continue;
    for (const alias of aliases) {
      if (!(alias in out)) continue;
      if (out[real] === undefined) out[real] = out[alias];
      delete out[alias];
    }
  }

  for (const key of Object.keys(out)) {
    if (declared.indexOf(key) !== -1) continue;
    const special = SPECIAL_NOTES[name] && SPECIAL_NOTES[name][key];
    if (special) { delete out[key]; notes.push(special); continue; }
    if (ANY_TOOL_NAMES.has(key)) continue;
    const near = closestName(key, declared);
    notes.push(near
      ? `ignored unknown argument \`${key}\`: did you mean \`${near}\`?`
      : `ignored unknown argument \`${key}\`: ${name} takes ${declared.join(", ")}.`);
  }
  return { args: out, notes };
}

// The reply plus one text part naming what was ignored (nothing when all is well).
function withArgNotes(reply, notes) {
  if (!notes || !notes.length || !reply || !Array.isArray(reply.content)) return reply;
  const merged = mergeNote(reply, JSON.stringify({ ignored_args: notes.join(" ") }), true);
  if (merged) return merged;
  return Object.assign({}, reply, { content: reply.content.concat([{ type: "text", text: "ignored_args: " + notes.join(" ") }]) });
}

module.exports = { normalizeToolArgs, withArgNotes, ALIASES };
