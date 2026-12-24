// Structure test. Run: node tests/structure.test.js
//  (a) figma-plugin/code.js equals the build of figma-plugin-src/ (CRLF-normalized)
//  (b) no require cycles inside figma/
//  (c) no source file over 30 720 bytes (LF), except OVERSIZE_ALLOWED
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const LIMIT = 30720;
const OVERSIZE_ALLOWED = [];

let failures = 0, checks = 0;
function check(name, ok, detail) {
  checks++;
  if (ok) return;
  failures++;
  console.log("  FAIL " + name + (detail ? " :: " + detail : ""));
}
const lf = (s) => s.replace(/\r\n/g, "\n");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

// (a) build equals code.js
const chk = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build-plugin.mjs"), "--check"], { encoding: "utf8" });
check("figma-plugin/code.js equals the build of figma-plugin-src/", chk.status === 0, (chk.stderr || "").trim());

// (a2) line endings of the sources do not leak into the built files: each keeps its own
{
  const os = require("os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mokido-build-"));
  for (const d of ["scripts", "figma-plugin", "figma-plugin-src"]) fs.cpSync(path.join(ROOT, d), path.join(tmp, d), { recursive: true });
  const code = path.join(tmp, "figma-plugin", "code.js"), ui = path.join(tmp, "figma-plugin", "ui.html");
  const srcDir = path.join(tmp, "figma-plugin-src");
  const toCRLF = (s) => lf(s).replace(/\n/g, "\r\n");
  const convert = (f, to) => fs.writeFileSync(f, to(fs.readFileSync(f, "utf8")));
  for (const [srcEol, srcTo] of [["CRLF", toCRLF], ["LF", lf]]) for (const [outEol, outTo] of [["LF", lf], ["CRLF", toCRLF]]) {
    for (const f of fs.readdirSync(srcDir)) convert(path.join(srcDir, f), srcTo);
    convert(code, outTo); convert(ui, outTo);
    const want = [fs.readFileSync(code, "utf8"), fs.readFileSync(ui, "utf8")];
    const r = spawnSync(process.execPath, [path.join(tmp, "scripts", "build-plugin.mjs")], { encoding: "utf8" });
    check("build: " + srcEol + " sources, " + outEol + " output files: a rebuild changes nothing",
      r.status === 0 && fs.readFileSync(code, "utf8") === want[0] && fs.readFileSync(ui, "utf8") === want[1], (r.stderr || "").trim());
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// (b) require cycles in figma/
const figmaFiles = walk(path.join(ROOT, "figma"));
const graph = new Map();
for (const f of figmaFiles) {
  const src = fs.readFileSync(f, "utf8");
  const deps = [];
  for (const m of src.matchAll(/require\(\s*["'](\.[^"']*)["']\s*\)/g)) {
    let t = path.resolve(path.dirname(f), m[1]);
    if (fs.existsSync(t + ".js")) t += ".js";
    else if (fs.existsSync(path.join(t, "index.js"))) t = path.join(t, "index.js");
    if (fs.existsSync(t) && t.endsWith(".js")) deps.push(t);
  }
  graph.set(f, deps);
}
const state = new Map(); // 1 = in stack, 2 = done
let cycle = null;
function dfs(n, stack) {
  if (cycle) return;
  state.set(n, 1); stack.push(n);
  for (const d of graph.get(n) || []) {
    if (state.get(d) === 1) { cycle = stack.slice(stack.indexOf(d)).concat(d).map(rel).join(" -> "); return; }
    if (!state.has(d)) dfs(d, stack);
    if (cycle) return;
  }
  stack.pop(); state.set(n, 2);
}
for (const f of graph.keys()) if (!state.has(f)) dfs(f, []);
check("no require cycles in figma/", !cycle, cycle);

// (c) size limit
const sized = figmaFiles.filter((f) => !rel(f).startsWith("figma/optimizer/"))
  .concat(walk(path.join(ROOT, "figma-plugin-src")));
for (const f of sized) {
  const r = rel(f);
  const size = Buffer.byteLength(lf(fs.readFileSync(f, "utf8")), "utf8");
  if (OVERSIZE_ALLOWED.includes(r)) continue;
  check(r + " <= " + LIMIT + " bytes", size <= LIMIT, size + " bytes");
}
for (const r of OVERSIZE_ALLOWED) check(r + " exists (OVERSIZE_ALLOWED entry)", fs.existsSync(path.join(ROOT, r)));

console.log(failures === 0 ? "\nALL PASS (" + checks + " checks passed)" : "\n" + failures + " FAILURES");
process.exit(failures ? 1 : 0);
