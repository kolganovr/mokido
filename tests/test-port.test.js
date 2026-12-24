// Test ports differ between checkouts and stay in the safe range. Run: node tests/test-port.test.js
const fs = require("fs");
const path = require("path");
const { testPort, portShift } = require("./helpers/test-port");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(cond ? "  ok   " + name : "  FAIL " + name + " -> " + JSON.stringify(detail));
}

const dirs = Array.from({ length: 500 }, (_, i) => path.join(__dirname, "checkout-" + i));
const shifts = dirs.map(portShift);
check("ports stay between 18700 and 31499", shifts.every((s) => 18700 + s >= 18700 && 18899 + s <= 31499), [Math.min(...shifts), Math.max(...shifts)]);
check("the step is a whole block of 200 ports", shifts.every((s) => s % 200 === 0));
check("different folders get different ports", new Set(shifts).size > 50, new Set(shifts).size);
check("the same folder keeps its ports", portShift(dirs[0]) === portShift(dirs[0] + path.sep));
check("testPort moves every number by the same step", testPort(18830) - testPort(18801) === 29);

const raw = [];
for (const f of fs.readdirSync(__dirname).filter((n) => n.endsWith(".test.js") && n !== path.basename(__filename))) {
  fs.readFileSync(path.join(__dirname, f), "utf8").split("\n").forEach((line, i) => {
    if (!/^\s*\/\//.test(line) && /(?<!testPort\()\b18[78]\d\d\b/.test(line)) raw.push(f + ":" + (i + 1));
  });
}
check("no suite uses a bare port number", raw.length === 0, raw);

console.log(failures ? "\n" + failures + " FAILURES" : "\nALL PASS");
process.exit(failures ? 1 : 0);
