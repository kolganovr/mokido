// Test ports, moved by a step that depends on where this checkout lies. Two
// checkouts (git worktrees) tested at the same time used to share the numbers
// and the token: the second server became a proxy of the other run's server and
// went down with it ("fetch failed", replies of a stranger's plugin).
// Ports stay within 18700-31499: never 8765, below the systems' own ranges.
const path = require("path");
const crypto = require("crypto");

const STEP = 200; // the suites use 18764-18869
const root = path.join(__dirname, "..", "..");

function portShift(dir) {
  const key = process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  return (crypto.createHash("sha256").update(key).digest().readUInt32BE(0) % 64) * STEP;
}

const shift = portShift(root);
const testPort = (n) => n + shift;

module.exports = { testPort, portShift };
