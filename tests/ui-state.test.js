// Contract test for the plugin UI state machine. Run: node tests/ui-state.test.js
// Extracts the pure <script id="mk-state"> block out of figma-plugin/ui.html and
// checks "signals -> state" (SPEC section 1), texts, compact auto-expand and the
// markup invariants (token placeholder, hex only in the token block).
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "figma-plugin", "ui.html"), "utf8").replace(/\r\n/g, "\n");
const block = /<script id="mk-state">([\s\S]*?)<\/script>/.exec(html);
if (!block) throw new Error("mk-state block not found in ui.html");
const MK = new Function(block[1] + "\nreturn MK;")();

let failures = 0, passed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 400) : "")); }
}

const NOW = 1_000_000_000;
function model(over) {
  return Object.assign({
    ws: "open", attempts: 0, httpStatus: null, status: { serverVersion: "4.3.0", targets: [] }, myClientId: null,
    active: new Map(), lastResult: null, failDismissed: true, lastDone: null, paused: false,
    doc: { fileName: "Mokido", pageName: "Screens" }
  }, over || {});
}
function cmd(ageMs, extra) {
  return Object.assign({ desc: "Create pricing card", kind: "EXECUTE", isCapture: false, startedAt: NOW - ageMs, lastProgressAt: 0 }, extra || {});
}
const active = (...entries) => new Map(entries.map((e, i) => ["c" + i, e]));

console.log("\n== deriveState: SPEC 1, first matching row wins ==");
const table = [
  ["start of the plugin = connecting (U-01)", model({ ws: "connecting", attempts: 0 }), "connecting"],
  ["two failed attempts still connecting", model({ ws: "closed", attempts: 2, httpStatus: "fail" }), "connecting"],
  ["3 failures + /status 403 = token_mismatch", model({ ws: "closed", attempts: 3, httpStatus: "403" }), "token_mismatch"],
  ["3 failures + /status silent = offline", model({ ws: "closed", attempts: 3, httpStatus: "fail" }), "offline"],
  ["3 failures, /status not probed yet = offline", model({ ws: "closed", attempts: 4, httpStatus: null }), "offline"],
  ["3 failures but /status answers = connecting", model({ ws: "closed", attempts: 3, httpStatus: "ok" }), "connecting"],
  ["paused, nothing running = paused", model({ paused: true }), "paused"],
  ["paused while a write is running = stopping", model({ paused: true, active: active(cmd(1000)) }), "stopping"],
  ["paused with several running writes = stopping", model({ paused: true, active: active(cmd(3000), cmd(1000)) }), "stopping"],
  ["paused, only a read is running = paused", model({ paused: true, active: active(cmd(1000, { kind: "READ_CANVAS" })) }), "paused"],
  ["paused, a command refused by the pause = paused", model({ paused: true, active: active(cmd(10, { blocked: true })) }), "paused"],
  ["paused, the running write hangs = stalled", model({ paused: true, active: active(cmd(130000)) }), "stalled"],
  ["resumed before the write ended = working", model({ paused: false, active: active(cmd(1000)) }), "working"],
  ["no progress for > 120 s = stalled", model({ active: active(cmd(130000)) }), "stalled"],
  ["recent progress keeps a 130 s job out of stalled", model({ active: active(cmd(130000, { lastProgressAt: NOW - 5000 })) }), "long_job"],
  ["older than 45 s = long_job", model({ active: active(cmd(50000)) }), "long_job"],
  ["long_job beats queued", model({ active: active(cmd(50000), cmd(1000)) }), "long_job"],
  ["two commands = queued", model({ active: active(cmd(2000), cmd(1000)) }), "queued"],
  ["one screenshot = capturing", model({ active: active(cmd(1000, { isCapture: true })) }), "capturing"],
  ["one command = working", model({ active: active(cmd(1000)) }), "working"],
  ["server limits override the defaults", model({ status: { targets: [], limits: { escalateMs: 500, stalledAfterMs: 900 } }, active: active(cmd(1000)) }), "stalled"],
  ["other file focused = other_target", model({ myClientId: "ws_a", status: { targets: [{ id: "ws_a", fileName: "Mokido", focused: false }, { id: "ws_b", fileName: "Checkout", focused: true }] } }), "other_target"],
  ["this file focused = ready", model({ myClientId: "ws_a", status: { targets: [{ id: "ws_a", focused: true }, { id: "ws_b", focused: false }] } }), "ready"],
  ["old server without CLIENT_ACK: match by unique fileName", model({ status: { targets: [{ id: "x", fileName: "Mokido", focused: false }, { id: "y", fileName: "B", focused: true }] } }), "other_target"],
  ["failed result not dismissed = last_failed", model({ lastResult: { success: false, error: "boom" }, failDismissed: false }), "last_failed"],
  ["dismissed failure = ready", model({ lastResult: { success: false, error: "boom" }, failDismissed: true }), "ready"],
  ["work beats last_failed", model({ lastResult: { success: false }, failDismissed: false, active: active(cmd(1000)) }), "working"],
  ["connected and idle = ready", model(), "ready"]
];
for (const [name, m, want] of table) {
  const got = MK.deriveState(m, NOW);
  check(name, got === want, { got, want });
}

console.log("\n== viewModel: texts and parts per state ==");
const vm = (m, opts) => MK.viewModel(m, NOW, Object.assign({ pluginVersion: "4.3.0", serverUrl: "http://127.0.0.1:9000" }, opts || {}));
check("connecting shows the configured host:port (U-02)", vm(model({ ws: "connecting" })).body.includes("127.0.0.1:9000"));
check("no install.py anywhere in the UI (U-13)", !html.includes("install.py"));
const off = vm(model({ ws: "closed", attempts: 3, httpStatus: "fail", retryAt: NOW + 6000 }));
check("offline: Retry now + Copy command", off.buttons.map(b => b.action).join() === "retry,copyDoctor", off.buttons);
check("offline: footer is the retry line", off.footer === "Retrying in 6 s · attempt 4", off.footer);
check("offline: Moki sleeps", off.mood === "sleep");
check("offline: header says Not connected", off.context === "Not connected");
check("token_mismatch without a token says it is the source copy", vm(model({ ws: "closed", attempts: 3, httpStatus: "403" })).body.startsWith("This is the source copy"));
check("token_mismatch with a token says reopen", vm(model({ ws: "closed", attempts: 3, httpStatus: "403" }), { hasToken: true }).body.startsWith("Close and reopen"));
const work = vm(model({ active: active(cmd(2000, { step: 2, of: 4, note: "building variants" })) }), { undoLeft: 2 });
check("working: step line, determinate progress", work.extra === "Step 2 of 4 · building variants" && Math.abs(work.progress.value - 0.5) < 1e-9, work);
check("working: Pause and Undo outside the row, the row is empty", work.canPause && work.undo.label === "Undo" && work.buttons.length === 0, work);
check("working without PROGRESS: indeterminate bar (U-07)", vm(model({ active: active(cmd(1000)) })).progress.indeterminate === true);
check("working: task description max 2 lines", work.bodyLines === 2);
check("working: no Undo when nothing to undo", vm(model({ active: active(cmd(1000)) })).undo === null);
check("queued title counts the others", vm(model({ active: active(cmd(3000), cmd(2000), cmd(1000)) })).title === "Working · 2 more queued");
check("long_job body carries seconds", vm(model({ active: active(cmd(65000)) })).body === "Create pricing card · 65 s. Your agent checks back on it - no need to wait here.");
check("stalled badge carries seconds", vm(model({ active: active(cmd(125000)) })).badge === "Stuck · 125 s");
const acts = v => v.buttons.map(b => b.action).join();
const failed = { lastResult: { success: false, description: "Create pricing card", error: "boom", code: "EXECUTION_ERROR" }, failDismissed: false };
check("ready: Pause, Undo when there is something to undo, no row of buttons", vm(model()).canPause && !vm(model()).undo && !!vm(model(), { undoLeft: 3 }).undo && acts(vm(model(), { undoLeft: 3 })) === "");
check("paused: Resume + Undo, no Pause", acts(vm(model({ paused: true }), { undoLeft: 1 })) === "resume" && !!vm(model({ paused: true }), { undoLeft: 1 }).undo && !vm(model({ paused: true })).undo && !vm(model({ paused: true })).canPause);
check("last_failed: Undo does not take the place of Copy error and Dismiss", acts(vm(model(failed), { undoLeft: 1 })) === "copyError,dismiss" && !!vm(model(failed), { undoLeft: 1 }).undo);
check("no Pause or Undo while stopping, stalled, capturing or offline", [model({ paused: true, active: active(cmd(1000)) }), model({ active: active(cmd(130000)) }), model({ active: active(cmd(10, { kind: "SCREENSHOT", isCapture: true })) }), model({ ws: "closed", attempts: 3 })].every(m => { const v = vm(m, { undoLeft: 2 }); return !v.undo && !v.canPause; }));
check("undo tooltip names the action and does not promise a full revert", vm(model(), { undoLeft: 1, undoDesc: "Create card" }).undo.tip === 'Undo "Create card" (1 left). Edits Mokido did not track will stay.');
const stopping = vm(model({ paused: true, active: active(cmd(1000)) }), { undoLeft: 2 });
check("stopping: announces the stop, does not claim the file is safe, Resume only", stopping.body === "Your agent will stop after the current action." && !/can't change/.test(stopping.body) && acts(stopping) === "resume" && stopping.resume && !!stopping.progress, stopping);
check("stopping: counts writes only", vm(model({ paused: true, active: active(cmd(3000), cmd(2000), cmd(1000, { kind: "SCREENSHOT" })) })).body === "Your agent will stop after 2 running actions.");
check("stalled warns that reopening clears undo", ["en", "ru"].every(lang => /clears undo steps|сотрёт шаги отмены/.test(vm(model({ active: active(cmd(130000)) }), { lang }).body)));
check("stalled while paused still offers Resume", acts(vm(model({ paused: true, active: active(cmd(130000)) }))) === "resume,copyDetails");
check("never more than two text buttons", [model(), model({ paused: true }), model(failed), model({ active: active(cmd(1000)) }), model({ active: active(cmd(130000)) }), model({ paused: true, active: active(cmd(130000)) })]
  .every(m => vm(m, { undoLeft: 3 }).buttons.length <= 2));
check("trace: the server's own re-read does not replace the write, by the name the server sends", MK.isFollowUp((/description: "(.* write\))"/.exec(fs.readFileSync(path.join(__dirname, "..", "figma", "lib", "post-write.js"), "utf8")) || [])[1]) && !MK.isFollowUp("Create card") && html.includes("if (!MK.isFollowUp(desc)) model.lastDone"));
check("trace after undo", vm(model({ lastDone: { desc: "Create card", ok: true, undone: true, at: NOW } })).footer === "Undone: Create card · just now");
const fail = vm(model({ lastResult: { success: false, description: "Create pricing card", error: "Cannot read properties of null", code: "EXECUTION_ERROR" }, failDismissed: false }));
check("last_failed: description: error + code", fail.body === "Create pricing card: Cannot read properties of null" && fail.code === "EXECUTION_ERROR");
check("last_failed: Copy error + Dismiss, sad Moki", fail.buttons.map(b => b.action).join() === "copyError,dismiss" && fail.mood === "sad");
check("ready: context page · file, ready text", vm(model()).context === "Screens · Mokido" && vm(model()).body === "Ask your agent to do something in this file.");
check("trace: Done: desc · N min ago", vm(model({ lastDone: { desc: "Rename layers", ok: true, at: NOW - 5 * 60000 } })).footer === "Done: Rename layers · 5 min ago");
check("no previous action: no footer (E12)", vm(model()).footer === "");
check("paused: Resume, compact shows Resume", vm(model({ paused: true })).buttons[0].action === "resume" && vm(model({ paused: true })).resume);

console.log("\n== version_mismatch pill (SPEC 8 E6) ==");
const mm = model({ status: { serverVersion: "4.4.0", targets: [] } });
check("major.minor differ: pill closed", vm(mm).pill && vm(mm).pill.open === false && vm(mm).title === "Connected to your agent");
check("patch differs only: no pill", !vm(model({ status: { serverVersion: "4.3.7", targets: [] } })).pill);
const open = vm(mm, { pillOpen: true });
check("open pill takes over the bubble", open.title === "Plugin v4.3.0 and server v4.4.0 don't match" && open.buttons.map(b => b.action).join() === "copyUpdate,dismissVersion", open);
check("dismissed until restart", !vm(mm, { versionDismissed: true }).pill);

console.log("\n== Russian texts (SPEC 5.1) ==");
const ru = (m, o) => vm(m, Object.assign({ lang: "ru" }, o));
check("RU ready", ru(model()).title === "Агент подключён" && ru(model()).body === "Попросите агента что-нибудь сделать в этом файле.");
check("RU offline buttons and retry", ru(off.state ? model({ ws: "closed", attempts: 3, retryAt: NOW + 6000 }) : null).buttons.map(b => b.label).join() === "Повторить,Копировать команду");
check("RU retry line", ru(model({ ws: "closed", attempts: 3, retryAt: NOW + 6000 })).footer === "Повтор через 6 с · попытка 4");
check("RU context offline", ru(model({ ws: "closed" })).context === "Нет подключения");
check("RU undo", ru(model({ active: active(cmd(1000)) }), { undoLeft: 3 }).undo.label === "Отменить");
check("RU ago", MK.ago(0, "ru") === "только что" && MK.ago(3 * 3600000, "ru") === "3 ч назад");
for (const lang of ["en", "ru"]) {
  const t = MK.texts(lang);
  const states = ["connecting", "ready", "working", "capturing", "queued", "long_job", "stalled", "stopping", "paused", "last_failed", "offline", "token_mismatch", "other_target"];
  check(`${lang}: every state has a title and a badge`, states.every(s => t.title[s] && t.badge[s]), states.filter(s => !t.title[s] || !t.badge[s]));
}
const textKeys = (o, p) => Object.keys(o).flatMap(k => o[k] && typeof o[k] === "object" ? textKeys(o[k], p + k + ".") : [p + k]);
check("all texts: same keys in EN and RU", textKeys(MK.texts("en"), "").sort().join() === textKeys(MK.texts("ru"), "").sort().join(),
  textKeys(MK.texts("en"), "").filter(k => !textKeys(MK.texts("ru"), "").includes(k)));
const keysEn = Object.keys(MK.texts("en").settings), keysRu = Object.keys(MK.texts("ru").settings);
check("settings texts: same keys in EN and RU", keysEn.join() === keysRu.join(), keysEn.filter(k => !keysRu.includes(k)));
const used = Array.from(html.matchAll(/data-t="([\w.]+)"/g)).map(m => m[1]);
check("every data-t key in the markup has a text", used.every(k => MK.texts("en").settings[k]), used.filter(k => !MK.texts("en").settings[k]));

console.log("\n== compact auto-expand (SPEC 3) and helpers ==");
check("entering stalled / last_failed / token_mismatch always expands", ["stalled", "last_failed", "token_mismatch"].every(s => MK.autoExpand("working", s) === "always"));
check("offline expands once", MK.autoExpand("ready", "offline") === "once");
check("working never expands", MK.autoExpand("ready", "working") === null);
check("staying in a state does not re-expand", MK.autoExpand("last_failed", "last_failed") === null);
check("backoff 1.5 -> 3 -> 6 -> 10 s ceiling (U-17)", [1, 2, 3, 4, 9].map(MK.backoff).join() === "1500,3000,6000,10000,10000");
check("server url validation", MK.validServerUrl("http://127.0.0.1:8765") && MK.validServerUrl("http://localhost:9000/") && !MK.validServerUrl("127.0.0.1:8765") && !MK.validServerUrl("http://a b:1"));

console.log("\n== wiring: the real handlers with a stubbed window ==");
// Pulls top-level functions of the main script out by name and runs them against stubs.
function fnSource(name) {
  const m = new RegExp("\\n    function " + name + "\\([\\s\\S]*?\\n    \\}\\n").exec(html);
  if (!m) throw new Error("function " + name + " not found in ui.html");
  return m[0];
}
function uiHarness(settings) {
  const sent = [], toasts = [];
  const clock = { now: NOW };
  const onMessage = /window\.onmessage = (async \(event\) => \{[\s\S]*?\n    \});\n/.exec(html)[1];
  const src = ["onStateChange", "followWork", "setView", "setPaused", "listCheckpoints", "undo", "onServerMessage", "handleLocalResult"].map(fnSource).join("");
  const make = new Function("MK", "Date", "model", "ui", "settings", "toPlugin", "toast", "applyWindowSize", "setTimeout", "performance",
    "let pingT0 = 0, ws = null; const moki = { gesture() {} }; async function returnResult() {}\n" +
    "function render() { const now = Date.now(), s = MK.deriveState(model, now); onStateChange(s); followWork(s, now); }\n" + src +
    "return { render, setView, setPaused, undo, onServerMessage, onmessage: " + onMessage + " };");
  const m = model();
  const ui = {
    view: "full", settingsOpen: false, undoLeft: 0, undoDesc: "", undoBusy: false, prevState: "ready", expandedOnce: {}, collapsedIn: null,
    session: { on: false, quietAt: 0 }, autoCollapsed: false, dragging: false,
    workDesc: "", wrote: "", doneDesc: "", doneUntil: 0
  };
  const api = make(MK, { now: () => clock.now }, m, ui, Object.assign({ language: "en", autoZoom: true, autoCollapse: false }, settings),
    x => sent.push(x), t => toasts.push(t), () => {}, () => {}, { now: () => 0 });
  return {
    m, ui, sent, toasts, api, clock,
    command: (id, over) => api.onServerMessage({ data: JSON.stringify(Object.assign({ id, type: "EXECUTE", description: id }, over)) }),
    result: (id, over) => api.onmessage({ data: { pluginMessage: Object.assign({ type: "RESULT", id, success: true, description: id }, over) } }),
    state: () => MK.deriveState(m, clock.now),
    after: (ms) => { clock.now += ms; api.render(); }
  };
}
{ // "Done!" after a stretch of work: only when something was written and the last result is good
  const stretch = (writes, last) => {
    const h = uiHarness();
    h.command("Card", { writes }); h.after(500); h.result("Card", last); h.after(100); h.after(MK.WORK_QUIET_MS + 10);
    return h;
  };
  const w = stretch(true);
  check("done: shown after a write, names it, and ends by itself", w.ui.doneDesc === "Card" && w.ui.doneUntil - w.clock.now === MK.DONE_MS, w.ui);
  w.command("Next", { writes: true });
  check("done: new work ends it at once", w.ui.doneUntil === 0);
  check("done: not after a read", stretch(false).ui.doneUntil === 0);
  check("done: not after a failed write", stretch(true, { success: false, error: "boom" }).ui.doneUntil === 0);
}
{
  const h = uiHarness();
  h.command("a", { capture: true });
  check("EXECUTE with capture: true = working", h.state() === "working");
  h.result("a");
  h.command("s", { type: "SCREENSHOT" });
  check("SCREENSHOT = capturing", h.state() === "capturing");
  h.result("s");

  h.command("a"); h.command("b");
  h.api.setPaused(true);
  h.command("late");
  check("pause with two running writes: stopping, a later command is not counted", h.state() === "stopping" && h.m.active.get("late").blocked === true);
  h.result("late", { success: false, code: "EXECUTION_PAUSED" });
  h.result("a");
  check("one of two finished: still stopping", h.state() === "stopping");
  h.result("b");
  check("last one finished: paused, no failure card", h.state() === "paused" && h.m.failDismissed === true);
  h.api.setPaused(false);
  h.command("a"); h.api.setPaused(true); h.api.setPaused(false);
  check("Resume before the end: working again", h.state() === "working" && h.sent.filter(x => x.type === "SET_PAUSED").pop().value === false);
  h.result("a");
}
{
  const list = (h, items) => h.result("ui_list_1", { result: items });
  const cp = (label, over) => Object.assign({ label, committed: true, rolledBack: false }, over);
  const rollbacks = h => h.sent.filter(x => x.type === "ROLLBACK").length;
  const h = uiHarness();
  h.command("a");
  const before = h.sent.filter(x => x.type === "LIST_CHECKPOINTS").length;
  h.result("a", { success: false, error: "boom", code: "EXECUTION_ERROR" });
  check("a failed script refreshes the undo count", h.sent.filter(x => x.type === "LIST_CHECKPOINTS").length === before + 1);
  list(h, [cp("One"), cp("Two"), cp("Gone", { rolledBack: true })]);
  check("undo count and name come from the last open checkpoint", h.ui.undoLeft === 2 && h.ui.undoDesc === "Two", h.ui);
  h.api.undo(); h.api.undo();
  check("double click sends one rollback", rollbacks(h) === 1);
  h.result("ui_undo_1", { result: { label: "Two" } });
  check("undo after an error: count drops, card goes, result is shown", h.ui.undoLeft === 1 && h.state() === "ready" && h.m.lastDone.undone && h.toasts.length === 1, h.ui);
  list(h, [cp("One"), cp("Two", { rolledBack: true })]);
  h.api.setPaused(true);
  h.api.undo();
  h.result("ui_undo_2", { result: { label: "One" } });
  check("undo works on pause and keeps the pause", rollbacks(h) === 2 && h.ui.undoLeft === 0 && h.state() === "paused");
  h.api.undo();
  h.result("ui_undo_3", { success: false, error: "nothing" });
  const G = (list, last, gap) => { const s = MK.undoState(list, last, gap); return [s.left, s.desc, s.gapAt].join(); };
  const at = (label, createdAt, over) => Object.assign({ label, createdAt, committed: true, rolledBack: false }, over);
  check("a journaled write can be undone", G([at("A", 100), at("B", 200)], 200, 0) === "2,B,0");
  check("after a write the journal did not see there is nothing to undo", G([at("A", 100)], 300, 0) === "0,,300");
  check("a later journaled write can be undone, the ones before the gap cannot", G([at("A", 100), at("C", 400)], 400, 300) === "1,C,300");
  check("undoing the last write does not open a gap", G([at("A", 100), at("B", 200, { rolledBack: true })], 200, 0) === "1,A,0");
  const g = uiHarness();
  g.command("w", { writes: true }); g.result("w");
  list(g, [Object.assign(cp("Old"), { createdAt: 5 })]);
  check("Undo goes away after a write that is not in the journal", g.ui.undoLeft === 0, g.ui);
  g.command("r", { writes: false }); g.result("r");
  check("a read does not count as a write", g.ui.lastWriteAt === g.ui.gapAt);
  check("failed undo on pause is still reported", h.toasts.pop() === "Couldn't undo" && h.ui.undoBusy === false);
}
{
  const h = uiHarness({ autoCollapse: true });
  h.command("a");
  check("auto-collapse on the first command", h.ui.view === "compact" && h.ui.autoCollapsed);
  h.result("a"); h.after(1000);
  check("a short gap keeps it compact", h.ui.view === "compact");
  h.command("b"); h.after(1000); h.result("b"); h.after(2400);
  check("the quiet period restarts after each command", h.ui.view === "compact");
  h.after(200);
  check("2.5 s of quiet: full view is back", h.ui.view === "full" && !h.ui.session.on);

  h.command("c"); h.api.setView("full"); h.result("c"); h.after(500); h.command("d");
  check("expanded by hand: not collapsed again during the same work", h.ui.view === "full");
  h.result("d"); h.after(2600);
  h.command("e");
  check("the next work collapses again", h.ui.view === "compact");
  h.api.setView("full"); h.api.setView("compact", true); h.result("e"); h.after(5000);
  check("minimized by hand: stays compact", h.ui.view === "compact");

  const f = uiHarness({ autoCollapse: true });
  f.command("a"); f.result("a", { success: false, error: "boom" }); f.command("b");
  check("an error expands it once, a quick retry does not shrink it again", f.ui.view === "full");

  const p = uiHarness({ autoCollapse: true });
  p.api.setPaused(true); p.command("a");
  check("a command refused by the pause does not collapse the window", p.ui.view === "full");

  const off = uiHarness();
  off.command("a");
  check("setting off: the view never changes", off.ui.view === "full");

  const d = uiHarness({ autoCollapse: true });
  d.command("a"); d.result("a"); d.ui.dragging = true; d.after(4000);
  check("no resize while the user drags the grip", d.ui.view === "compact");
  d.ui.dragging = false; d.after(10);
  check("restored after the drag", d.ui.view === "full");
}
{
  const texts = {};
  const el = key => texts[key] || (texts[key] = { title: "", aria: "", dataset: { setting: key }, setAttribute(k, v) { if (k === "aria-label") this.aria = v; } });
  const toggles = ["autoZoom", "smartPlacement", "autoCollapse"];
  const settings = { language: "en" };
  const run = new Function("MK", "settings", "$", "document", fnSource("nameControls") + "return nameControls;")(
    MK, settings, el, { querySelectorAll: () => toggles.map(el) });
  const icons = { "btn-settings": "settings", "btn-minimize": "minimize", "square-expand": "expand", "bar-expand": "expand", "btn-back": "back" };
  for (const lang of ["en", "ru"]) {
    settings.language = lang;
    run();
    const t = MK.texts(lang);
    check(lang + ": icon buttons have a tooltip and a name", Object.keys(icons).every(id => texts[id].title === t.tip[icons[id]] && texts[id].aria === t.tip[icons[id]]) && texts["btn-pause"].aria === t.action.pause, texts);
    check(lang + ": switches are named after their setting", toggles.every(k => texts[k].aria && texts[k].aria === t.settings["settings." + k]), texts);
  }
}

console.log("\n== markup invariants ==");
check("BRIDGE_TOKEN placeholder is empty", html.includes('const BRIDGE_TOKEN = "";'));
const tokens = /\/\* mk-tokens:begin[\s\S]*?\/\* mk-tokens:end \*\//.exec(html);
check("token block is generated", tokens && tokens[0].includes("--mk-bg:") && tokens[0].includes("html.figma-dark"));
const outside = html.replace(tokens ? tokens[0] : "", "");
check("no hex colour outside the token block", !/#[0-9a-fA-F]{6}\b/.test(outside), (outside.match(/#[0-9a-fA-F]{6}\b/g) || []).slice(0, 5));
check("port only in defaults", (outside.match(/8765/g) || []).length <= 3, (outside.match(/.{30}8765.{10}/g) || []));
check("no Google Fonts (U-18)", !/fonts\.googleapis/.test(html));
check("no log tab leftovers (SPEC 7)", !/log-list|logLimit|captureScale|compactPreset/.test(outside.replace(/old compactPreset \/ captureScale \/ logLimit/, "")));

// Moki: a gap between quick commands is still work, finished writes are announced once, problems win over both.
{
  const gap = vm(model(), { holding: "Create card" });
  check("moki: a gap between commands keeps the work mood, title and text", gap.state === "ready" && gap.mood === "work" && gap.title === "Working" && gap.body === "Create card" && gap.progress.indeterminate, gap);
  const done = vm(model(), { done: "Create card" });
  check("moki: done after writes, in both languages", done.state === "ready" && done.mood === "done" && done.title === "Done!" && done.badge === "Done" && done.body === "Create card" && vm(model(), { done: "x", lang: "ru" }).title === "Готово!", done);
  const failed = model({ lastResult: { success: false, error: "boom" }, failDismissed: false });
  check("moki: a failure is never hidden by done or holding", vm(failed, { done: "x", holding: "y" }).mood === "sad" && vm(failed, { done: "x", holding: "y" }).title === "Last action failed");
  check("moki: paused is not work", vm(model({ paused: true }), { holding: "y" }).mood === "paused");
  check("moki: one shape on the head per waiting command", vm(model({ active: active(cmd(3000), cmd(2000), cmd(1000)) })).moodCount === 2);
  const src = require("./helpers/moki-load.js")();
  const seen = new Set(table.map(([, m]) => vm(m).mood).concat("done", "update"));
  check("moki: every state has a mood of its own and the figure knows all of them", src.MOODS.every(m => seen.has(m)) && [...seen].every(m => src.MOODS.includes(m)) && seen.size === 15, [...seen]);
}

// Unsent-result queue (ADR-002 p.7)
{
  const r = (i, extra) => Object.assign({ type: "RESULT", id: "j" + i, success: true }, extra || {});
  let q = MK.unsentAdd([], r(1));
  check("unsent: add", q.length === 1 && q[0].id === "j1");
  for (let i = 2; i <= 6; i++) q = MK.unsentAdd(q, r(i));
  check("unsent: cap 5, sixth evicts the first", q.length === 5 && q[0].id === "j2" && q[4].id === "j6", q.map(m => m.id));
  const img = MK.unsentAdd([], r(7, { screenshot: { base64: "AAAA" }, result: { name: "n", images: [{ base64: "BBBB", label: "x" }], nested: { base64: "C", keep: 1 }, shot: "data:image/png;base64,ZZ" } }));
  check("unsent: images stripped", !/AAAA|BBBB|base64|data:image/.test(JSON.stringify(img)) && img[0].result.name === "n" && img[0].result.nested.keep === 1, img);
  const src = JSON.stringify(r(8, { screenshot: { base64: "A" } }));
  MK.unsentAdd([], JSON.parse(src));
  check("unsent: original message not mutated", /base64/.test(src));
  const take = MK.unsentTake(q);
  check("unsent: take returns in arrival order and empties", take.send.map(m => m.id).join() === "j2,j3,j4,j5,j6" && take.queue.length === 0);
  const e = MK.unsentTake([]);
  check("unsent: empty queue gives empty list", e.send.length === 0 && e.queue.length === 0 && MK.unsentTake(undefined).send.length === 0);

  // Wiring: run the real returnResult/flushUnsent source with stubbed ws/fetch, then "onopen".
  const rr = /async function returnResult\(msg\) \{[\s\S]*?function flushUnsent\(\) \{[\s\S]*?\n    \}\n/.exec(html);
  check("unsent: wiring source found", !!rr);
  if (rr) {
    const sent = [];
    const mk = new Function("MK", "WebSocket", "fetch", "withToken", "tokenHeaders", "SERVER_URL", "state",
      "let ws = null;\n" + rr[0] + "\nreturn { returnResult, flushUnsent, setWs(w){ ws = w; }, get unsent(){ return unsent; } };");
    const WS = { OPEN: 1 };
    const api = mk(MK, WS, async () => { throw new Error("down"); }, u => u, h => h, "http://x", {});
    (async () => {
      await api.returnResult(r(1, { screenshot: "big" }));
      await api.returnResult(r(2));
      check("unsent wiring: closed socket + failed POST queues result", api.unsent.length === 2);
      api.flushUnsent();
      check("unsent wiring: no flush while socket closed", api.unsent.length === 2 && sent.length === 0);
      api.setWs({ readyState: 1, send: m => sent.push(JSON.parse(m)) });
      api.flushUnsent();
      check("unsent wiring: delivered after onopen, in order, queue empty", sent.map(m => m.id).join() === "j1,j2" && api.unsent.length === 0 && !("screenshot" in sent[0]), sent);
      await api.returnResult(r(3));
      check("unsent wiring: open socket sends directly", sent.length === 3 && api.unsent.length === 0);
      finish();
    })();
  }
}
function finish() {
console.log(failures ? `\nFAILURES: ${failures} (passed ${passed})` : `\nALL PASS (${passed} checks passed)`);
process.exit(failures ? 1 : 0);
}
