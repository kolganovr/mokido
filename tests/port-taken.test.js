// The bridge port belongs to another program. Run: node tests/port-taken.test.js
// The tools name that program instead of asking for the plugin, take the port
// once it is free, and never call a Mokido server a stranger.
const http = require("http");
const net = require("net");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { startServer, waitMaster } = require("./helpers/server-harness.js");
const { testPort } = require("./helpers/test-port.js");
const ROOT = path.join(__dirname, "..");

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? " - " + JSON.stringify(detail).slice(0, 500) : ""}`);
  if (!ok) failures++;
}
const listen = (server, port) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
const answer = (code, type, body) => http.createServer((req, res) => { req.resume(); res.writeHead(code, { "Content-Type": type }); res.end(body); });
const json = (reply) => { try { return JSON.parse(reply.content[0].text); } catch (e) { return { unparsed: reply }; } };

async function stranger(name, port, server, text) {
  await listen(server, port);
  const s = startServer({ port });
  await s.initialize();
  const calls = [["figma_execute_code", { code: "return 1" }], ["figma_list_targets", {}], ["figma_job_status", { job_id: "cmd_x" }]];
  await Promise.all(calls.map(async ([tool, args]) => { // at once: a silent port costs each call 7-15 s
    const reply = await s.tool(tool, args);
    const body = json(reply);
    check(`${name}: ${tool} fails with PORT_TAKEN`, reply.isError === true && body.code === "PORT_TAKEN" && text.test(body.error || ""), body);
    check(`${name}: ${tool} does not send the user to the plugin`, !/open the file in Figma|launch the Mokido plugin|Nothing to debug/.test(JSON.stringify(body)), body);
  }));
  return s;
}

function doctor(port, home) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData"), FIGMA_BRIDGE_PORT: String(port) };
    const child = spawn(process.execPath, [path.join(ROOT, "install.mjs"), "--doctor"], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", () => resolve(out));
  });
}

async function answering() {
  const port = testPort(18850);
  const server = answer(200, "application/json", '{"result": null, "error": "unsupported action"}');
  const s = await stranger("200 with JSON", port, server, /held by another program/);
  const body = json(await s.tool("figma_execute_code", { code: "return 1" }));
  // lsof may be missing on a bare Linux: then the program stays unnamed.
  const named = new RegExp("node(\\.exe)?.* \\(PID " + process.pid + "\\)", "i").test(body.error || "");
  check("the program is named with its PID", named || (process.platform !== "win32" && /an unknown process/.test(body.error || "")), body);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mokido-port-"));
  const taken = await doctor(port, home);
  check("--doctor names the program on the port", /\[!\] Port \d+ is held by another program/.test(taken), taken.slice(-400));
  await new Promise((r) => { server.close(r); server.closeAllConnections && server.closeAllConnections(); });
  await waitMaster(s, 8000);
  const after = json(await s.tool("figma_execute_code", { code: "return 1" }));
  check("the program is closed: the server takes the port by itself", after.code === "NO_CONNECTED_CLIENTS", after);
  const proxy = startServer({ port });
  await proxy.initialize();
  const none = json(await proxy.tool("figma_execute_code", { code: "return 1" }));
  check("same token, no plugin: NO_CONNECTED_CLIENTS as before", none.code === "NO_CONNECTED_CLIENTS", none);
  await proxy.stop();
  const ours = await doctor(port, home);
  check("--doctor: a Mokido server with another token is not a stranger", /\[✓\] Port \d+ is held by a Mokido server/.test(ours), ours.slice(-400));

  const second = startServer({ port, env: { FIGMA_BRIDGE_TOKEN: "another-token" } });
  await second.initialize();
  const other = json(await second.tool("figma_execute_code", { code: "return 1" }));
  check("another token: BRIDGE_TOKEN_REQUIRED as before", other.code === "BRIDGE_TOKEN_REQUIRED", other);
  const own = json(await s.tool("figma_execute_code", { code: "return 1" }));
  check("...and the first agent is not told that a wrong plugin copy was rejected", own.code === "NO_CONNECTED_CLIENTS", own);
  await second.stop();
  await s.stop();
  const free = await doctor(port, home);
  check("--doctor: a free port is reported free", /\[✓\] Port \d+ is free/.test(free), free.slice(-400));
  fs.rmSync(home, { recursive: true, force: true });
}

async function html() {
  const server = answer(404, "text/html", "<h1>Not Found</h1>");
  const s = await stranger("404 with HTML", testPort(18851), server, /held by another program/);
  await s.stop();
  server.close();
}

async function silent() {
  const socks = new Set();
  const server = net.createServer((c) => { socks.add(c); c.on("error", () => {}); });
  const s = await stranger("silent port", testPort(18852), server, /does not answer/);
  await s.stop();
  socks.forEach((c) => c.destroy());
  server.close();
}

async function moved() { // a redirect is an answer too: never followed, the bridge token stays here
  const port = testPort(18853);
  let hit = 0;
  const target = http.createServer((req, res) => { hit++; res.end("x"); });
  await listen(target, testPort(18854));
  const server = http.createServer((req, res) => { res.writeHead(302, { Location: "http://127.0.0.1:" + target.address().port + "/login" }); res.end(); });
  await listen(server, port);
  const who = await require("../figma/lib/port-owner.js").probePort(port, "secret");
  check("a program that redirects is a stranger", who === "stranger", who);
  check("...and the redirect is not followed", hit === 0, hit);
  server.close(); target.close();
}

async function dualStack() {
  if (process.platform !== "win32") return; // lsof lists both families in one go
  const port = testPort(18855);
  const server = http.createServer((req, res) => res.end("x"));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "::", resolve); });
  const owner = await require("../figma/lib/port-owner.js").portOwner(port);
  check("a program that listens on [::] is named", !!owner && owner.pid === process.pid, owner);
  server.close();
}

function netstat() {
  let parse;
  try { parse = require("../figma/lib/port-owner.js").parseNetstat; } catch (e) { return check("port-owner.js exists", false); }
  const text = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:50111        127.0.0.1:8765         ESTABLISHED     11",
    "  TCP    127.0.0.1:8765         127.0.0.1:50111        ESTABLISHED     22",
    "  TCP    127.0.0.1:28765        0.0.0.0:0              LISTENING       33",
    "  TCP    127.0.0.1:8765         0.0.0.0:0              ABHÖREN         44"
  ].join("\r\n");
  check("netstat: only the listener counts, in any system language", parse(text, 8765) === 44, parse(text, 8765));
  check("netstat: nobody listens", parse(text, 9999) === null);
}

(async () => {
  netstat();
  const results = await Promise.allSettled([answering(), html(), silent(), moved(), dualStack()]);
  for (const r of results) if (r.status === "rejected") check("no crash", false, String(r.reason && r.reason.stack));
  console.log(failures === 0 ? "\nALL PASS" : "\n" + failures + " FAILURES");
  process.exit(failures === 0 ? 0 : 1);
})();
