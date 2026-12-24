// Package metadata test. Run: node tests/package-meta.test.js
// npm and the MCP Registry search and show these texts, so they have to say what the package is.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const pkg = JSON.parse(read("package.json"));
const server = JSON.parse(read("server.json"));

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  console.log(ok ? "  ok   " + name : "  FAIL " + name + " -> " + JSON.stringify(detail));
}

check("package.json description starts with \"Figma MCP server\"", pkg.description.startsWith("Figma MCP server"), pkg.description);
check("package.json description is short enough for a search result (200)", pkg.description.length <= 200, pkg.description.length);
check("server.json description starts with \"Figma MCP server\"", server.description.startsWith("Figma MCP server"), server.description);
check("server.json description fits the registry limit (100)", server.description.length <= 100, server.description.length);
check("package.json keywords have no duplicates", new Set(pkg.keywords).size === pkg.keywords.length, pkg.keywords);
for (const f of ["README.md", "README.ru.md"]) {
  check(f + " title says Figma MCP server", /^# .*Mokido.*Figma MCP server/m.test(read(f)), read(f).match(/^# .*/m)[0]);
}
check("package.json and server.json agree on name and version",
  pkg.mcpName === server.name && pkg.version === server.version && server.packages.every((p) => p.version === pkg.version && p.identifier === pkg.name),
  [pkg.version, server.version]);

console.log(failures ? "\n" + failures + " FAILURES" : "\nALL PASS");
process.exit(failures ? 1 : 0);
