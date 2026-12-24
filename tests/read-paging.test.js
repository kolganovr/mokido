// T-153: figma_inspect replies page at full depth for clients that keep big
// outputs inline (Claude Code & co): next_offset, page fill, no offset hint on
// tools that take none, per-client instructions. Run: node tests/read-paging.test.js
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const srv = require("../figma/index.js");
const { buildStructuredResult, applyLineOffset, MCP_CLIENT, byteLength } = srv;
const budget = require("../figma/lib/budget");
const { serverInstructions, SERVER_INSTRUCTIONS } = require("../figma/lib/instructions");
const { ECONOMY } = require("../figma/lib/config");

let failures = 0, checks = 0;
function check(name, cond, extra) {
  checks++;
  if (cond) return;
  failures++;
  console.log("  FAIL " + name + (extra !== undefined ? "  -> " + String(typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 400) : ""));
}

// ---------------------------------------------------------------- trees
// An outline like bridge.summarize prints: 2 spaces per level, up to depth 6.
function tree(n, { roots = 1, maxDepth = 6, cyr = false, seed = 7 } = {}) {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const lines = [];
  let lv = 0;
  for (let i = 0; i < n; i++) {
    if (i === 0 || (roots > 1 && i % Math.ceil(n / roots) === 0)) lv = 0;
    else {
      const r = rnd();
      lv = r < 0.4 ? Math.min(maxDepth, lv + 1) : r < 0.7 ? lv : Math.max(1, lv - 1 - Math.floor(rnd() * 2));
    }
    const name = cyr ? "Карточка тарифа " + i : "Card " + i;
    lines.push(" ".repeat(2 * lv) + (lv === 0 ? "FRAME" : i % 3 ? "TEXT" : "FRAME") + ' "' + name + '" #' + (100 + i) + ":" + i + " 320x" + (40 + (i % 9)) + " @0," + i * 8 + (i % 3 ? ' font Inter/16 "Текст ' + i + '"' : " [V gap8 pad16] fill:#FFFFFF"));
  }
  return lines;
}

const HEADER_RE = /^… lines 0–(\d+) skipped$/;
const MORE_RE = /^… \+\d+ more lines \(\d+ total\)/;

function page(text, off, bytes, paging) {
  const result = applyLineOffset({ outline: text }, off);
  const out = buildStructuredResult({ result }, null, { maxOutputBytes: bytes, kind: "inspect", paging });
  return { raw: out, env: JSON.parse(out) };
}

// Reads a whole outline by following next_offset. -> { lines, pages, fills, problems }
function readAll(lines, bytes) {
  const text = lines.join("\n");
  const got = [];
  const fills = [];
  const problems = [];
  let off = 0, pages = 0;
  for (;;) {
    pages++;
    if (pages > 2000) { problems.push("runaway"); break; }
    const { raw, env } = page(text, off, bytes, true);
    if (byteLength(raw) > bytes) problems.push("page " + pages + " is " + byteLength(raw) + " B > " + bytes);
    const ls = String(env.result.outline).split("\n");
    if (ls.length && HEADER_RE.test(ls[0])) ls.shift();
    const hasNext = env.next_offset !== undefined;
    if (hasNext) {
      if (!MORE_RE.test(ls[ls.length - 1])) problems.push("page " + pages + " has next_offset but no more-lines marker");
      ls.pop();
      if (!env.truncated) problems.push("page " + pages + " has next_offset but no truncated note");
      if (!(env.next_offset > off)) problems.push("next_offset " + env.next_offset + " does not move past " + off);
      fills.push(byteLength(raw) / bytes);
    } else if (env.truncated) problems.push("page " + pages + " truncated without next_offset");
    if (ls.some(l => /… \+\d+ deeper/.test(l))) problems.push("page " + pages + " collapsed levels");
    got.push(...ls);
    if (!hasNext) break;
    off = env.next_offset;
  }
  return { got, pages, fills, problems };
}

// Smallest n whose outline no longer fits one reply.
function firstOverflow(bytes, opts) {
  let lo = 1, hi = 4000;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (page(tree(mid, opts).join("\n"), 0, bytes, true).env.next_offset === undefined) lo = mid + 1; else hi = mid;
  }
  return lo;
}

console.log("== 2. pages at full depth, next_offset covers every line once ==");
for (const bytes of [3500, 12000]) {
  const edge = firstOverflow(bytes, {});
  const cases = [
    ["tiny", tree(5)],
    ["last that fits", tree(edge - 1)],
    ["one line over", tree(edge)],
    ["two lines over", tree(edge + 1)],
    ["~3 pages", tree(edge * 3)],
    ["~12 pages", tree(edge * 12)],
    ["one root, flat 600 children", tree(600, { maxDepth: 1 })],
    ["8 roots, depth 6", tree(edge * 4, { roots: 8 })],
    ["cyrillic", tree(edge * 3, { cyr: true, seed: 3 })]
  ];
  for (const [label, lines] of cases) {
    const r = readAll(lines, bytes);
    const name = bytes + " B, " + label + " (" + lines.length + " lines)";
    check(name + ": no problems", r.problems.length === 0, r.problems.slice(0, 3));
    check(name + ": every line once, in order", r.got.length === lines.length && r.got.every((l, i) => l === lines[i]),
      { got: r.got.length, want: lines.length, firstDiff: r.got.findIndex((l, i) => l !== lines[i]) });
    if (label === "last that fits" || label === "tiny") check(name + ": one page, no next_offset", r.pages === 1);
    if (label === "one line over") check(name + ": two pages", r.pages === 2, r.pages);
  }
}

console.log("== 3. every page but the last fills >= 80% of the budget ==");
for (const bytes of [3500, 8000, 12000, 24000]) {
  for (const [label, lines] of [["mixed", tree(3000)], ["cyrillic", tree(2500, { cyr: true })], ["flat", tree(1500, { maxDepth: 1 })]]) {
    const r = readAll(lines, bytes);
    const min = Math.min(...r.fills);
    check(bytes + " B " + label + ": " + r.pages + " pages, min fill " + min.toFixed(3), r.pages > 1 && min >= 0.8, min);
  }
}
// one long line right after a short page: the page takes it cut instead of ending underfilled
{
  const bytes = 12000;
  const lines = tree(20);
  lines.splice(10, 0, '    TEXT "Long" #9:9 300x2000 "' + "Длинный текст ".repeat(700) + '"');
  for (let i = 0; i < 400; i++) lines.push('  TEXT "tail ' + i + '" #8:' + i + " 10x10");
  const { raw, env } = page(lines.join("\n"), 0, bytes, true);
  check("long line: page fill >= 80%", byteLength(raw) >= 0.8 * bytes, byteLength(raw));
  check("long line: page not over budget", byteLength(raw) <= bytes, byteLength(raw));
  check("long line: cut line marked, next page starts after it", /…\(\+\d+ chars\)/.test(env.result.outline) && env.next_offset === 11, env.next_offset);
  const r = readAll(lines, bytes);
  check("long line: all other lines exactly once", r.got.length === lines.length && r.got.every((l, i) => i === 10 ? lines[10].startsWith(l.replace(/…\(\+\d+ chars\)$/, "")) : l === lines[i]), r.got.length);
}

console.log("== 4. no offset hint where the tool takes no offset ==");
{
  const big = tree(2000).join("\n");
  const noOffset = (label, out) => check(label + ": no offset hint", !/offset/i.test(out), out.slice(-600));
  for (const paging of [true, false]) {
    const tag = paging ? "inline client" : "spilling client";
    noOffset("execute_code multi-line result, " + tag, buildStructuredResult({ result: big }, null, { maxOutputBytes: 3500, paging }));
    noOffset("execute_code stashed result, " + tag, buildStructuredResult({ result: { outline: big, list: [1, 2, 3] }, resultStashed: true }, null, { maxOutputBytes: 3500, paging }));
    noOffset("execute_code with use_instead, " + tag, buildStructuredResult({ result: big }, null, { maxOutputBytes: 3500, paging, lead: { use_instead: "figma_inspect {}" } }));
    noOffset("job_status done, " + tag, buildStructuredResult({ result: big }, { status: "done", job_id: "j1" }, { maxOutputBytes: 12000, paging }));
  }
  const j = JSON.parse(buildStructuredResult({ result: big }, null, { maxOutputBytes: 3500, paging: true }));
  check("execute_code: no next_offset field", j.next_offset === undefined && !!j.truncated);
  // every recorded execute_code reply of the golden contract (redirect, refusal, nudge, shrunk results)
  const dir = path.join(__dirname, "fixtures", "golden-tools");
  const files = fs.readdirSync(dir).filter(f => /^(execute_code|job_status|bare--execute_code)/.test(f));
  check("golden execute_code/job_status fixtures found", files.length >= 20, files.length);
  for (const f of files) {
    const reply = JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).reply || {});
    check("golden " + f + ": reply names no offset", !/offset/i.test(reply), reply.slice(0, 300));
  }
}

console.log("== 5. two kinds of client ==");
const saved = MCP_CLIENT.name;
try {
  MCP_CLIENT.name = "claude-code";
  check("claude-code: default " + budget.defaultOutputBytes() + " B = the one constant", budget.defaultOutputBytes() === ECONOMY.claudeOutputBytes && ECONOMY.claudeOutputBytes > 3500);
  check("claude-code: pages", budget.budgetOptions({}).paging === true && budget.budgetOptions({}).maxOutputBytes === ECONOMY.claudeOutputBytes);
  check("claude-code: an explicit max_output_bytes still wins", budget.budgetOptions({ max_output_bytes: 3000 }).maxOutputBytes === 3000);
  check("Claude Desktop (claude-ai) counts as claude", (MCP_CLIENT.name = "claude-ai", budget.defaultOutputBytes() === ECONOMY.claudeOutputBytes));
  MCP_CLIENT.name = "cursor";
  check("cursor: pages, default stays 3500", budget.budgetOptions({}).paging === true && budget.defaultOutputBytes() === 3500);
  for (const name of ["antigravity", "Gemini CLI", null]) {
    MCP_CLIENT.name = name;
    const o = budget.budgetOptions({});
    check(String(name) + ": default 3500, no paging, ceiling 3900", o.maxOutputBytes === 3500 && o.paging === false && budget.budgetOptions({ max_output_bytes: 9000 }).maxOutputBytes === 3900, o);
    const big = tree(4000).join("\n");
    const env = JSON.parse(buildStructuredResult({ result: { outline: big } }, null, { ...o, kind: "inspect" }));
    check(String(name) + ": old shrink (levels collapsed, no next_offset)", /… \+\d+ deeper/.test(env.result.outline) && env.next_offset === undefined, env.result.outline.slice(-200));
    const flat = []; for (let i = 0; i < 4000; i++) flat.push((i % 50 ? "  " : "") + 'FRAME "C' + i + '" #1:' + i + " 10x10");
    const env2 = JSON.parse(buildStructuredResult({ result: { outline: flat.join("\n") } }, null, { ...o, kind: "inspect" }));
    check(String(name) + ": old tail marker pass offset=K", /pass offset=\d+$/.test(env2.result.outline) && env2.next_offset === undefined, env2.result.outline.slice(-120));
  }
} finally { MCP_CLIENT.name = saved; }

const spillText = serverInstructions(true), inlineText = serverInstructions(false);
// T-154: in Code Mode the model sees only the instructions, not the schemas, so the main
// signatures are there; every name in them must be a declared argument.
for (const [who, text] of [["spilling", spillText], ["inline", inlineText]]) {
  const line = text.split("\n").find(l => /^Args/.test(l)) || "";
  const sigs = [...line.matchAll(/(\w+)\{([^}]*)\}/g)].map(m => [m[1].replace(/^(?!figma_)/, "figma_"), m[2].replace(/:'[^']*'/g, "").split(",").map(s => s.replace("[]", "").trim())]);
  check("instructions (" + who + "): signatures of the four main tools", ["figma_inspect", "figma_execute_code", "figma_screenshot", "figma_job_status"].every(n => sigs.some(s => s[0] === n)), line);
  const { TOOLS } = require("../figma/lib/tools");
  const unknown = sigs.flatMap(([n, names]) => { const t = TOOLS.find(x => x.name === n); return names.filter(k => !t || !(k in t.inputSchema.properties)).map(k => n + "." + k); });
  check("instructions (" + who + "): every argument named there is declared", sigs.length > 0 && unknown.length === 0, unknown);
  check("instructions (" + who + "): at most 2000 characters", text.length <= 2000, text.length);
}
check("instructions for spilling clients unchanged (max 3900)", spillText === SERVER_INSTRUCTIONS && /max 3900/.test(spillText));
check("instructions for inline clients: no 3900, mention next_offset", !/3900/.test(inlineText) && /next_offset/.test(inlineText));
check("both instructions <= 2000 chars", spillText.length <= 2000 && inlineText.length <= 2000, [spillText.length, inlineText.length]);

// the real server: initialize answers per clientInfo
function initializeAs(clientName) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "..", "figma", "index.js")], {
      env: { ...process.env, FIGMA_MCP_LOG_FILE: "0", FIGMA_MCP_NO_UPDATE_CHECK: "1", FIGMA_BRIDGE_PORT: String(18900 + Math.floor(Math.random() * 90)) },
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stderr.on("data", () => {});
    let buf = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("no initialize reply")); }, 5000);
    child.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      const i = buf.indexOf("\n");
      if (i === -1) return;
      clearTimeout(timer);
      const msg = JSON.parse(buf.slice(0, i));
      child.once("exit", () => resolve(msg));
      try { child.stdin.end(); } catch (e) {}
      setTimeout(() => { try { child.kill(); } catch (e) {} }, 800);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1" } } }) + "\n");
  });
}

// the real server + a fake plugin: figma_inspect for each kind of client
async function e2e(clientName, port) {
  const H = require("./helpers/server-harness");
  const server = H.startServer({ port });
  const lines = tree(1500);
  let autoBytes = null;
  try {
    await server.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1" } });
    await H.waitMaster(server);
    const plugin = H.startFakePlugin({ port, token: server.token, handler: (cmd) => {
      const m = /^const a = ({.*});$/m.exec(String(cmd.code || ""));
      if (m) autoBytes = JSON.parse(m[1]).autoBytes;
      return { result: m ? { outline: lines.join("\n") } : lines.join("\n") };
    } });
    await plugin.opened;
    await H.waitClients(server, 1);
    const got = [];
    let off = 0, pages = 0, first = null, firstBytes = 0;
    for (;;) {
      const res = await server.tool("figma_inspect", off ? { node_ids: ["1:1"], offset: off } : { node_ids: ["1:1"] });
      const text = res.content[0].text;
      const env = JSON.parse(text);
      if (!first) { first = env; firstBytes = byteLength(text); }
      pages++;
      const ls = String(env.result.outline).split("\n");
      if (HEADER_RE.test(ls[0])) ls.shift();
      if (env.next_offset === undefined) { got.push(...ls); break; }
      ls.pop();
      got.push(...ls);
      off = env.next_offset;
      if (pages > 200) break;
    }
    const ex = await server.tool("figma_execute_code", { code: "return 1;" });
    plugin.close();
    return { first, firstBytes, pages, complete: got.length === lines.length && got.every((l, i) => l === lines[i]), autoBytes, exText: ex.content[0].text };
  } finally { await server.stop(); }
}

(async () => {
  try {
    if (typeof WebSocket === "function") {
      const c = await e2e("claude-code", 18961);
      check("e2e claude-code: plugin asked for an outline of ~12000 B", c.autoBytes === ECONOMY.claudeOutputBytes - 300, c.autoBytes);
      check("e2e claude-code: first page has next_offset, fills 80-100% of 12000 B", c.first.next_offset > 0 && c.firstBytes <= 12000 && c.firstBytes >= 9600, c.firstBytes);
      check("e2e claude-code: next_offset loop returns every line once (" + c.pages + " pages)", c.complete && c.pages > 1);
      check("e2e claude-code: execute_code reply names no offset", !/offset/i.test(c.exText) && /truncated/.test(c.exText), c.exText.slice(-300));
      const a = await e2e("antigravity", 18962);
      check("e2e antigravity: 3500 B as before (outline asked for 3200 B, reply <= 3500, no next_offset)", a.autoBytes === 3200 && a.firstBytes <= 3500 && a.first.next_offset === undefined, [a.autoBytes, a.firstBytes]);
    } else console.log("  (e2e skipped: no global WebSocket in this Node)");
  } catch (e) { check("e2e", false, e.stack); }
  try {
    const cc = await initializeAs("claude-code");
    const ag = await initializeAs("antigravity");
    const a = cc.result.instructions, b = ag.result.instructions;
    check("server: claude-code gets the paging instructions", a === inlineText, a && a.slice(0, 100));
    check("server: antigravity gets max 3900 as before", b === SERVER_INSTRUCTIONS, b && b.slice(0, 100));
  } catch (e) { check("server initialize", false, e.message); }
  console.log(failures ? "\nFAILURES: " + failures + " of " + checks : "\nALL PASS (" + checks + " checks passed)");
  process.exit(failures ? 1 : 0);
})();
