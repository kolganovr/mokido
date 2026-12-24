// Concatenates figma-plugin-src/*.js (in the order below) into figma-plugin/code.js, and embeds
// figma-plugin-src/html-walk.js (the DOM walker) and moki-rig.js + moki-draw.js (the mascot) into figma-plugin/ui.html:
// these run in the plugin window, not in the sandbox.
// Parts are plain slices of one file in one scope: no wrappers, no imports.
//   node scripts/build-plugin.mjs           write figma-plugin/code.js and the blocks of ui.html
//   node scripts/build-plugin.mjs --check   write nothing, exit 1 if code.js or ui.html differs from the build
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "figma-plugin-src");
const OUT = path.join(ROOT, "figma-plugin", "code.js");
const UI = path.join(ROOT, "figma-plugin", "ui.html");

export const PARTS = [
  "boot", "storage", "checkpoints", "clone-tracking", "window-guard", "node-format", "outline", "tables", "inspect",
  "compare", "find-check", "text-context", "api-store", "api-macros", "api-prototype", "api-reads", "errors", "transfer",
  "svg-text", "placement", "components", "capture-lint", "canvas-read", "html-map", "html-margin", "html-grid", "html-ds", "html-inst", "html-img", "html-font", "html-build", "html-bridge",
  "msg-execute", "msg-components", "msg-variables-svg", "msg-canvas", "messages",
].map((n) => n + ".js");

const toLF = (b) => Buffer.from(b.toString("utf8").replace(/\r\n/g, "\n"), "utf8");

export function build() {
  return toLF(Buffer.concat(PARTS.map((p) => fs.readFileSync(path.join(SRC, p)))));
}

// Always LF inside; a file that is CRLF on disk (a Windows checkout with autocrlf) stays CRLF,
// whatever the endings of the sources, so a rebuild never rewrites every line.
const isCRLF = (text) => /\r\n/.test(text) && !/(^|[^\r])\n/.test(text);

// Blocks of ui.html, by <script id>, and the parts they are built from.
export const UI_BLOCKS = { "html-walk": ["html-walk.js"], "mk-moki": ["moki-rig.js", "moki-draw.js"] };

// ui.html with every block of UI_BLOCKS (between its <script id> and the closing tag) replaced by its parts.
// Returns { current, next } in LF; the file keeps its own line endings when written.
export function buildUi() {
  const cur = fs.readFileSync(UI, "utf8");
  const lf = cur.replace(/\r\n/g, "\n");
  let next = lf;
  for (const [id, parts] of Object.entries(UI_BLOCKS)) {
    const text = parts.map((p) => fs.readFileSync(path.join(SRC, p), "utf8").replace(/\r\n/g, "\n")).join("").trimEnd();
    const re = new RegExp('(<script id="' + id + '">\\n)[\\s\\S]*?(\\n  </script>)');
    if (!re.test(next)) throw new Error('figma-plugin/ui.html has no <script id="' + id + '"> block');
    next = next.replace(re, (m, a, b) => a + text + b);
  }
  return { crlf: isCRLF(cur), current: lf, next };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const built = build();
  const ui = buildUi();
  if (process.argv.includes("--check")) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT) : Buffer.alloc(0);
    let bad = false;
    if (!toLF(built).equals(toLF(cur))) {
      console.error("figma-plugin/code.js differs from figma-plugin-src/ build. Run: node scripts/build-plugin.mjs");
      bad = true;
    }
    if (ui.current !== ui.next) {
      console.error("figma-plugin/ui.html blocks differ from figma-plugin-src/. Run: node scripts/build-plugin.mjs");
      bad = true;
    }
    if (bad) process.exit(1);
    console.log("code.js and ui.html match the build");
  } else {
    const crlf = fs.existsSync(OUT) && isCRLF(fs.readFileSync(OUT, "utf8"));
    fs.writeFileSync(OUT, crlf ? built.toString("utf8").replace(/\n/g, "\r\n") : built);
    fs.writeFileSync(UI, ui.crlf ? ui.next.replace(/\n/g, "\r\n") : ui.next);
    console.log(`wrote figma-plugin/code.js (${built.length} bytes, ${PARTS.length} parts) and the blocks of ui.html`);
  }
}
