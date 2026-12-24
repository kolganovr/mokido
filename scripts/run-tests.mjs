// Runs every tests/*.test.js and names each red one with its exit code or signal and the end of its output.
//   node scripts/run-tests.mjs [part of a name ...]
// Suites that start a server share ports, so they run one after another; the others run in two lanes.
// The full output of a red suite stays in <temp>/mokido-tests/<checkout folder>/<suite>.log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOGS = path.join(os.tmpdir(), "mokido-tests", path.basename(path.resolve(ROOT))); // two checkouts must not overwrite each other's logs
const only = process.argv.slice(2);
const suites = fs.readdirSync(path.join(ROOT, "tests"))
  .filter((f) => f.endsWith(".test.js") && (only.length === 0 || only.some((o) => f.includes(o))));
const usesServer = (f) => /server-harness|spawn\(|listen\(|8765/.test(fs.readFileSync(path.join(ROOT, "tests", f), "utf8"));

let red = 0;
function run(file) {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(process.execPath, [path.join("tests", file)], { cwd: ROOT });
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const done = (how) => {
      if (how !== "exit code 0") {
        red++;
        fs.mkdirSync(LOGS, { recursive: true });
        const log = path.join(LOGS, file.replace(/\.test\.js$/, ".log"));
        fs.writeFileSync(log, out + "\n[" + how + "]\n");
        const tail = out.split("\n").filter((l) => l.trim() && !/^\s+ok\b/.test(l)).slice(-12).join("\n");
        console.log(`RED ${file}: ${how}, log: ${log}\n${tail || "(no output)"}`);
      }
      resolve();
    };
    child.on("error", (e) => done("not started: " + e.message));
    child.on("close", (code, signal) => done(signal ? "signal " + signal : "exit code " + code));
  });
}
async function lane(queue) { while (queue.length) await run(queue.shift()); }

const server = suites.filter(usesServer);
const plain = suites.filter((f) => !server.includes(f));
await Promise.all([lane(server), lane(plain), lane(plain)]);
console.log(`${suites.length} suites, ${red} red`);
process.exit(red || suites.length === 0 ? 1 : 0);
