// ==========================================================================
// Server-level instructions handed to the MCP client on initialize, plus
// hints appended to failures that never reach the Figma sandbox.
// ==========================================================================
// Some clients (Claude Code among them) cut server instructions off after
// ~2000 characters, so this is ordered by value and kept near that size: the
// token-economy rules first, the execution model next, reference last. The
// long-form guide lives in docs/GUIDE.md and bridge.info().
const RULE_3_SPILL = "3. Replies over max_output_bytes (3500 B, max 3900) are shrunk: page with offset=K, don't slice bridge.state.lastResult.";
// Clients that keep big replies inline (T-153): a larger default and pages at full depth.
const RULE_3_INLINE = "3. Long figma_inspect replies come in pages (full depth): next page = same call + offset=next_offset; no max_output_bytes, no lastResult slices.";

const LINES = [
  "Mokido: LIVE read/write of the open Figma Desktop file (plugin); REST optional.",
  "",
  "TOKEN ECONOMY — every call re-reads the whole chat, and its reply stays there:",
  "1. READ with figma_inspect: every id in ONE call; like:'<ref id>' = find its copies + diff each; compare:'<ref id>' = diff given ids; view:'map'/'table'/'flow' (prototype); figma_read_canvas = page tree. No read scripts in figma_execute_code (use_instead).",
  "2. WRITE the whole change in ONE figma_execute_code call (all breakpoints; verify inside: bridge.check / compare). Return only ids/flags.",
  RULE_3_SPILL,
  "4. A screenshot ≈1k tokens: to orient, one shot of all ids beats many reads; to verify, trust `warnings` / bridge.check.",
  "5. Past 45s a call returns { status: \"running\", job_id }: call figma_job_status once, it blocks until done. PLUGIN_BUSY: wait for that job, never retry. `stalled`: stop, ask the user.",
  "Args (figma_*): inspect{node_ids[],depth,props[],find,find_text,view,context,offset} execute_code{code,capture_node_ids[]} screenshot{node_ids:'1:2,1:3',max_px} job_status{job_id,wait_ms}",
  "",
  "Each call is a FRESH async function body (await/return work, import/export don't, declarations don't survive). Never eval. Persist code with bridge.define(name, src ending in module.exports = {...}) + bridge.require(name); data with bridge.store.set/get (in the file) or bridge.state. `return bridge.info()` lists helpers; macros: bridge.replaceWithInstance/setProps/setText/shift/moveInto/fitSection/context/setReaction/openOverlay.",
  "",
  "Limits: no x/y inside an INSTANCE (use AutoLayout), bridge.componentize(node) instead of createComponentFromNode, await ensureFont(family, style) before text edits, colors 0..1.",
  "",
  "Writes return ids, lint warnings, checkpoint_id (figma_rollback undoes creations and snapshotted edits, not deletions). Several files open: figma_list_targets, then target: \"<fileName>\"."
];

// What a client that writes big outputs to a file (Antigravity, unknown) reads.
const SERVER_INSTRUCTIONS = LINES.join("\n");

// Per client: `spills` = clientSpillsOutput() for it.
function serverInstructions(spills) {
  return spills ? SERVER_INSTRUCTIONS : LINES.map(l => (l === RULE_3_SPILL ? RULE_3_INLINE : l)).join("\n");
}

module.exports = { SERVER_INSTRUCTIONS, serverInstructions };
