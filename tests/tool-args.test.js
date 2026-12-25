// T-166: argument names agents get wrong. Pure functions plus one routed call
// that never reaches the plugin. Run: node tests/tool-args.test.js
//
// Claude sessions 01.10-10.12.2026: 14 calls "Not sent: ... does not declare"
// (node_id on figma_screenshot x3 / figma_read_canvas x1, mode:"context" on
// figma_inspect x3, offset on figma_execute_code x3, max_size / max_side on
// figma_screenshot x2, timeout_ms on figma_job_status x1). Claude Code refuses
// an undeclared argument before sending it; other clients send it and the
// server used to drop it without a word.
const { TOOLS } = require("../figma/lib/tools.js");
const { normalizeToolArgs } = require("../figma/lib/args.js");
const { handleCallTool } = require("../figma/lib/router.js");

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 600) : "")); }
}
const props = (name) => (TOOLS.find(t => t.name === name) || { inputSchema: {} }).inputSchema.properties || {};

(async () => {
  console.log("\n== schemas declare the names agents reach for ==");
  check("figma_screenshot declares node_id", !!props("figma_screenshot").node_id);
  check("figma_read_canvas declares node_id", !!props("figma_read_canvas").node_id);
  check("figma_inspect declares mode", !!props("figma_inspect").mode);

  console.log("\n== aliases are mapped, not dropped ==");
  {
    const a = normalizeToolArgs("figma_screenshot", { node_id: "1:2", max_size: 800 });
    check("screenshot node_id -> node_ids", a.args.node_ids === "1:2", a);
    check("screenshot max_size -> max_px", a.args.max_px === 800 && !("max_size" in a.args), a);
    check("a mapped alias adds no note", a.notes.length === 0, a);
    const b = normalizeToolArgs("figma_screenshot", { node_ids: "1:2", max_side: 600 });
    check("screenshot max_side -> max_px", b.args.max_px === 600, b);
    const j = normalizeToolArgs("figma_job_status", { job_id: "cmd_1", timeout_ms: 55000 });
    check("job_status timeout_ms -> wait_ms", j.args.wait_ms === 55000 && j.notes.length === 0, j);
    const c = normalizeToolArgs("figma_inspect", { ids: ["1:2"], mode: "context" });
    check("inspect mode:'context' -> context:true", c.args.context === true && !("mode" in c.args), c);
    const t = normalizeToolArgs("figma_inspect", { node_ids: ["1:2"], mode: "table" });
    check("inspect mode:'table' -> view:'table'", t.args.view === "table", t);
    const keep = normalizeToolArgs("figma_screenshot", { node_ids: "1:2", max_px: 900, max_size: 300 });
    check("the real name wins over an alias", keep.args.max_px === 900, keep);
  }

  console.log("\n== unknown arguments are named, with the right one ==");
  {
    const ok = normalizeToolArgs("figma_screenshot", { node_ids: "1:2", scale: 2 });
    check("declared arguments: no note", ok.notes.length === 0, ok);
    const off = normalizeToolArgs("figma_execute_code", { code: "return 1", offset: 10 });
    check("execute_code offset: note says it has none and where pages are",
      off.notes.length === 1 && /offset/.test(off.notes[0]) && /figma_inspect/.test(off.notes[0]) && /lastResult/.test(off.notes[0]) && !("offset" in off.args), off);
    const typo = normalizeToolArgs("figma_inspect", { node_ids: ["1:2"], dept: 2 });
    check("typo: did you mean depth", typo.notes.length === 1 && /`dept`/.test(typo.notes[0]) && /depth/.test(typo.notes[0]), typo);
    const junk = normalizeToolArgs("figma_job_status", { job_id: "x", foo: 1 });
    check("no close name: lists what it takes", /`foo`/.test(junk.notes[0] || "") && /job_id, wait_ms/.test(junk.notes[0] || ""), junk);
    const generic = normalizeToolArgs("figma_get_selection", { max_output_bytes: 500, max_output_chars: 400 });
    check("options the router honours everywhere pass through without a note",
      generic.args.max_output_bytes === 500 && generic.args.max_output_chars === 400 && generic.notes.length === 0, generic);
    const unknownTool = normalizeToolArgs("figma_nope", { a: 1 });
    check("unknown tool: args untouched, no note", unknownTool.args.a === 1 && unknownTool.notes.length === 0, unknownTool);
  }

  console.log("\n== the routed reply carries the note ==");
  {
    // A syntax error is answered by the server itself: no plugin needed.
    const r = await handleCallTool("figma_execute_code", { code: "const = ;", offset: 3 });
    const text = r.content.map(p => p.text || "").join("\n");
    check("reply still reports the syntax error", /SCRIPT_SYNTAX_ERROR/.test(text), text);
    check("the note is inside the same JSON (T-152)", r.content.length === 1 && /offset/.test(JSON.parse(r.content[0].text).ignored_args || ""), r.content);
    check("reply names the ignored offset", /ignored_args/.test(text) && /offset/.test(text), text);
  }

  console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
  process.exit(failures ? 1 : 0);
})();
