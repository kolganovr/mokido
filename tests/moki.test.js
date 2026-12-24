// Motion of the mascot (figma-plugin-src/moki-rig.js + moki-draw.js). Run: node tests/moki.test.js
// Every mood must flow into every other one without a jump, stay in the window and stand still when motion is off.
const Moki = require("./helpers/moki-load.js")();

let failures = 0, passed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ok   " + name); }
  else { failures++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 400) : "")); }
}
const FRAME = 1 / 60;
const numbers = (f) => f.body.match(/-?\d+(\.\d+)?/g).map(Number);
const seeded = () => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; };
const run = (rig, sec, each) => { for (let t = 0; t < sec; t += FRAME) { rig.advance(FRAME); if (each) each(rig.frame()); } };
const step = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

check("15 moods, at least 5 idle antics", Moki.MOODS.length === 15 && Moki.ANTICS.length >= 5, [Moki.MOODS, Moki.ANTICS]);

{ // all ordered pairs: the largest shift of an outline point, the face and the side sign between two frames
  let body = [0], face = [0], sign = [0], bad = [], box = [1e9, -1e9, 1e9, -1e9];
  for (const from of Moki.MOODS) for (const to of Moki.MOODS) {
    if (from === to) continue;
    const rig = Moki.createRig(seeded());
    rig.setMood(from, 3); run(rig, 1.7);
    let prev = rig.frame();
    rig.setMood(to, 2);
    run(rig, 1.6, (f) => {
      const n = numbers(f);
      if (/NaN|Infinity|undefined/.test(JSON.stringify(Moki.attributes(f)))) bad.push(from + ">" + to);
      const b = step(n, numbers(prev)), c = step(f.face, prev.face), s = Math.hypot(f.side.x - prev.side.x, f.side.y - prev.side.y);
      if (b > body[0]) body = [b, from + ">" + to];
      if (c > face[0]) face = [c, from + ">" + to];
      if (s > sign[0]) sign = [s, from + ">" + to];
      for (let i = 0; i < n.length; i += 2) box = [Math.min(box[0], n[i]), Math.max(box[1], n[i]), Math.min(box[2], n[i + 1]), Math.max(box[3], n[i + 1])];
      prev = f;
    });
  }
  console.log("  largest step per frame, art units of 368:", { body, face, sign }, "outline box", box.map(Math.round));
  check("210 transitions: only finite numbers", bad.length === 0, bad.slice(0, 5));
  check("210 transitions: no jump of the body (under 5% of the width in a frame)", body[0] < 18, body);
  check("210 transitions: no jump of the face", face[0] < 14, face);
  check("210 transitions: no jump of the side sign", sign[0] < 40, sign);
  check("the figure stays inside the slot and its margins", box[0] > 40 && box[1] < 450 && box[2] > 85 && box[3] < 385, box);
}
{ // reactions and antics: quick, but still motion and not a cut
  let worst = [0];
  for (const g of Moki.ANTICS.concat("greet", "poke", "rewind")) {
    const rig = Moki.createRig(seeded()); run(rig, 1);
    let prev = rig.frame(); rig.gesture(g);
    run(rig, 4, f => { const b = step(numbers(f), numbers(prev)); if (b > worst[0]) worst = [b, g]; prev = f; });
  }
  check("reactions: no jump of the body", worst[0] < 18, worst);
}
{ // moods look different from each other at rest
  const still = (m, n) => { const r = Moki.createRig(seeded()); r.setReduced(true); r.setMood(m, n); return r; };
  const looks = Moki.MOODS.map(m => JSON.stringify({ ...still(m).frame(), mood: 0 }));
  check("every mood has its own look, also without motion", new Set(looks).size === Moki.MOODS.length);
  const r = still("work"); const a = JSON.stringify(r.frame());
  run(r, 2); r.gesture("poke"); r.stroke(500, 0); run(r, 0.5);
  check("reduced motion: nothing moves, not even after a poke", JSON.stringify(r.frame()) === a);
  check("queue: as many shapes as commands wait", [1, 2, 3, 9].map(n => still("queue", n).frame().stack.filter(s => s.s > 0).length).join() === "1,2,3,3");
}
{ // a frozen window (a long script in Figma) must not blow the springs up
  const r = Moki.createRig(seeded()); r.setMood("done"); r.advance(30); r.advance(NaN || 0); run(r, 1);
  const n = numbers(r.frame());
  check("a 30 s freeze does not break the figure", n.every(v => v > 0 && v < 512), n.slice(0, 6));
}
{ // idle life: antics happen in calm only, and petting pleases
  const r = Moki.createRig(seeded()); let left = 0;
  run(r, 120, f => { if (f.side.x < 120) left++; });
  check("calm for two minutes: the droplet has been played with", left > 0);
  const s = Moki.createRig(seeded()); s.setMood("sad"); run(s, 2); s.stroke(600, 0); run(s, 0.3);
  check("petting does not hide a failure", s.frame().hearts.every(h => h.s === 0) && s.frame().eyes[0].ball === 1);
  const c = Moki.createRig(seeded()); run(c, 1); c.stroke(600, 0); run(c, 0.3);
  check("petting in calm: hearts and closed happy eyes", c.frame().hearts.some(h => h.s > 0.3) && c.frame().eyes[0].ball === 0);
}
console.log(failures ? `\nFAILURES: ${failures} (passed ${passed})` : `\nALL PASS (${passed} checks passed)`);
process.exit(failures ? 1 : 0);
