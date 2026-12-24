  // ---------- drawing ----------
  var SIGNS = {
    drop: '<path class="mk-body" transform="translate(' + -DROP_X + " " + -DROP_Y + ')" d="' + DROP + '"/>',
    square: '<rect class="mk-c2" x="-11" y="-11" width="22" height="22" rx="5"/>',
    triangle: '<path class="mk-c3 mk-round" d="M0-9L10 8H-10Z"/>',
    pause: '<rect class="mk-mute" x="-11" y="-13" width="8" height="26" rx="3"/><rect class="mk-mute" x="3" y="-13" width="8" height="26" rx="3"/>',
    question: '<path class="mk-line warn" d="M-7.5-6.5C-7.5-15 7.5-15.5 7.5-6.5C7.5-1 0-1 0 5"/><circle class="mk-dot warn" cy="13" r="3.4"/>',
    bang: '<path class="mk-line err" d="M0-13V3"/><circle class="mk-dot err" cy="12" r="3.400"/>',
    check: '<path class="mk-line ok" d="M-11 1L-3 9L11-8"/>',
    key: '<g transform="rotate(-40)"><circle class="mk-line warn thin" cx="-8" r="6"/><path class="mk-line warn thin" d="M-2 0H15M9 0V6M15 0V6"/></g>',
    page: '<path class="mk-line mute thin paper" d="M-10-13H3L10-6V13H-10Z"/><path class="mk-line mute thin" d="M3-13V-6H10M-5 1H5M-5 7H2"/>',
    arrow: '<path class="mk-line acc" d="M0 12V-11M-9-2L0-11L9-2"/>'
  };
  var DRIP = "M0-9C3-4 6-1 6 3A6 6 0 0 1-6 3C-6-1-3-4 0-9Z", STAR = "M0-9C1-2 2-1 9 0C2 1 1 2 0 9C-1 2-2 1-9 0C-2-1-1-2 0-9Z";
  function rep(n, f) { var s = ""; for (var i = 0; i < n; i++) s += f(i); return s; }
  function markup() {
    return '<svg class="MokiArt" viewBox="' + VIEWBOX + '" aria-hidden="true">' +
      '<ellipse class="mk-shadow" data-k="shadow" cy="366" ry="7"/>' +
      rep(2, function (i) { return '<circle class="mk-ring" data-k="ring' + i + '"/>'; }) +
      '<g data-k="stack0"><rect class="mk-c2" x="-12" y="-11" width="24" height="22" rx="5"/></g>' +
      '<g data-k="stack1"><circle class="mk-c1" r="11.500"/></g>' +
      '<g data-k="stack2"><path class="mk-c3 mk-round" d="M0-9L10 8H-10Z"/></g>' +
      '<path class="mk-body" data-k="body"/>' +
      '<g data-k="face">' +
      '<ellipse class="mk-cheek" data-k="cheek0" cx="-71" cy="8.900"/><ellipse class="mk-cheek" data-k="cheek1" cx="71" cy="8.900"/>' +
      rep(2, function (i) {
        return '<g data-k="ball' + i + '"><ellipse class="mk-ink" data-k="iris' + i + '"/><circle class="mk-shine" data-k="shine' + i + '"/><circle class="mk-shine" data-k="dew' + i + '"/>' +
          '<g data-k="lid' + i + '"><rect class="mk-body" x="-19" y="-40" width="38" height="40"/><path class="mk-inkline" d="M-13 0H13"/></g></g>' +
          '<path class="mk-inkline" data-k="arc' + i + '"/><path class="mk-inkline" data-k="brow' + i + '" d="M-10 2Q0-4 10 2"/>';
      }) +
      '<g data-k="mouth"><path class="mk-inkline" data-k="lips"/><ellipse class="mk-tongue" data-k="tongue"/><circle class="mk-bubble" data-k="bubble"/></g></g>' +
      rep(3, function (i) { return '<path class="mk-c1" data-k="heart' + i + '" d="M0 8C-14-1-8-10 0-4C8-10 14-1 0 8Z"/>'; }) +
      '<path class="mk-water" data-k="tear" d="' + DRIP + '"/><path class="mk-water" data-k="sweat" d="' + DRIP + '"/>' +
      '<g data-k="cam"><rect class="mk-ink" x="-17" y="-42" width="34" height="18" rx="6"/><rect class="mk-ink" x="-48" y="-33" width="96" height="64" rx="13"/>' +
      '<circle class="mk-shine" r="23"/><circle class="mk-c2" r="17"/><circle class="mk-shine" cx="6" cy="-7" r="4.500"/><circle class="mk-c3" cx="37" cy="-22" r="4.500"/>' +
      '<ellipse class="mk-body mk-hand" cx="-46" cy="17" rx="13" ry="12"/><ellipse class="mk-body mk-hand" cx="46" cy="17" rx="13" ry="12"/>' +
      '<path class="mk-c3" data-k="flash" d="' + STAR + '"/></g>' +
      '<g data-k="side"><g data-k="sideOld"></g><g data-k="sideNew"></g></g>' +
      rep(3, function (i) { return '<path class="mk-line mute" data-k="zzz' + i + '" d="M-7-7H7L-7 7H7"/>'; }) +
      rep(8, function (i) { return '<path class="mk-c' + (i % 3 + 1) + '" data-k="spark' + i + '" d="' + STAR + '"/>'; }) + "</svg>";
  }
  function at(x, y, r, sx, sy) {
    return "translate(" + n1(x) + " " + n1(y) + ")" + (r ? " rotate(" + n1(r) + ")" : "") + (sx === undefined ? "" : " scale(" + max(0, sx).toFixed(3) + " " + max(0, sy === undefined ? sx : sy).toFixed(3) + ")");
  }

  // One attribute map per frame; draw() writes only what has changed.
  function attributes(f) {
    var A = {
      shadow: { cx: n1(f.shadowX), rx: n1(f.shadowR), opacity: f.shadowO.toFixed(2) }, body: { d: f.body }, face: { transform: at(f.face[0], f.face[1], f.face[2]) },
      mouth: { transform: at(0, 12.3, f.mouthR) }, lips: { d: f.mouth, "data-open": f.mouthOpen > 0.4 ? "1" : "0" },
      tongue: { cx: 0, cy: n1(f.mouthC + f.mouthOpen * 0.7), rx: n1(max(0, f.mouthW * 0.45)), ry: n1(f.mouthOpen * 0.22), opacity: clamp((f.mouthOpen - 5) / 4, 0, 1).toFixed(2) },
      cam: { transform: at(f.cam.x, f.cam.y, f.cam.r, f.cam.s) }, flash: { transform: at(37, -36, 20, 4.2 * f.cam.flash) },
      tear: { transform: at(f.tear.x, f.tear.y, 0, f.tear.s * 1.15) }, sweat: { transform: at(f.sweat.x, f.sweat.y, 8, f.sweat.s * 1.5) },
      side: { transform: at(f.side.x, f.side.y, 0, f.side.s * (1 + f.side.q), f.side.s * (1 - f.side.q)) },
      sideNew: { transform: at(0, 0, f.side.r, f.side.p) }, sideOld: { transform: at(0, 0, f.side.r, max(0, 1 - f.side.p * 2.2)) }
    };
    f.eyes.forEach(function (e, i) {
      var m = i ? 1 : -1, ly = -e.ry + f.lid * 2 * e.ry;
      A["cheek" + i] = { rx: n1(16.6 * f.blush), ry: n1(10.8 * f.blush) };
      A["ball" + i] = { transform: at(e.x, e.y), opacity: e.ball.toFixed(2) };
      A["iris" + i] = { rx: n1(e.rx), ry: n1(e.ry) };
      A["shine" + i] = { cx: n1(4.8 + f.gaze[0] * 1.6), cy: n1(clamp(-6.5 + f.gaze[1] * 1.6, -e.ry + 4, 0) + f.lid * 7), r: n1((3.4 + 1.4 * f.dew) * f.eye * clamp(e.ry / 12, 0, 1)) };
      A["dew" + i] = { cx: n1(-4 + f.gaze[0] * 1.6), cy: n1(6.5 + f.gaze[1] * 1.6), r: n1(3 * f.dew) };
      A["lid" + i] = { transform: at(0, ly, f.lidA * m), opacity: clamp(f.lid * 9, 0, 1).toFixed(2) };
      A["arc" + i] = { d: "M-13 " + n1(e.curve * 0.5) + "Q0 " + n1(-e.curve * 1.5) + " 13 " + n1(e.curve * 0.5), transform: at(e.x, e.y), opacity: (1 - e.ball).toFixed(2) };
      A["brow" + i] = { transform: at(e.x, e.y - 27 + f.browY - (i ? f.browD : 0), f.browA * m), opacity: f.brow.toFixed(2) };
    });
    A.bubble = { cx: n1(6 + 11 * f.bubble), cy: n1(3 + 4 * f.bubble), r: n1(14 * f.bubble) };
    f.hearts.forEach(function (h, i) { A["heart" + i] = { transform: at(h.x, h.y, 0, h.s) }; });
    f.stack.forEach(function (s, i) { A["stack" + i] = { transform: at(s.x, s.y, s.r, s.s) }; });
    f.rings.forEach(function (r, i) { A["ring" + i] = { cx: n1(f.side.x), cy: n1(f.side.y), r: n1(r.r), opacity: r.o.toFixed(2) }; });
    f.zzz.forEach(function (z, i) { A["zzz" + i] = { transform: at(z.x, z.y, 0, z.s), opacity: z.o.toFixed(2) }; });
    f.sparks.forEach(function (s, i) { A["spark" + i] = { transform: at(s.x, s.y, s.r, s.s) }; });
    return A;
  }

  // One figure for all views: attach() moves it to the slot on screen, so its motion never restarts.
  function mount(slots, win) {
    var rig = createRig(), views = {}, active = null, last = 0, drawn = 0, running = false, px = null, py = 0;
    Object.keys(slots).forEach(function (name) {
      slots[name].innerHTML = markup();
      var parts = {}, svg = slots[name].firstElementChild;
      svg.querySelectorAll("[data-k]").forEach(function (el) { parts[el.dataset.k] = el; });
      views[name] = { svg: svg, slot: slots[name], parts: parts, seen: {} };
    });
    var calmMotion = win.matchMedia ? win.matchMedia("(prefers-reduced-motion: reduce)") : null;
    function applyMotion() { rig.setReduced(!!(calmMotion && calmMotion.matches)); draw(); wake(); }

    function draw() {
      if (!active) return;
      var v = views[active], f = rig.frame(), A = attributes(f);
      v.svg.dataset.mood = f.mood;
      ["New", "Old"].forEach(function (w) {
        var name = w === "New" ? f.side.name : f.side.old;
        if (v.seen["side" + w + "Sign"] !== name) { v.seen["side" + w + "Sign"] = name; v.parts["side" + w].innerHTML = SIGNS[name]; }
      });
      for (var k in A) for (var a in A[k]) {
        var val = String(A[k][a]), key = k + "." + a;
        if (v.seen[key] !== val) { v.seen[key] = val; v.parts[k].setAttribute(a, val); }
      }
    }
    // About 30 frames a second (20 while it only breathes) is enough for a soft body and leaves the CPU to Figma.
    function loop(ts) {
      if (win.document.hidden || !active || (calmMotion && calmMotion.matches)) { running = false; return; }
      win.requestAnimationFrame(loop);
      if (ts - drawn < (rig.quiet ? 47 : 30)) return;
      rig.advance((ts - last) / 1000);
      last = drawn = ts;
      draw();
    }
    function wake() {
      if (running || win.document.hidden || !active) return;
      running = true; last = drawn = win.performance.now();
      win.requestAnimationFrame(loop);
    }
    win.document.addEventListener("visibilitychange", wake);
    if (calmMotion && calmMotion.addEventListener) calmMotion.addEventListener("change", applyMotion);
    applyMotion();
    return {
      rig: rig, draw: draw,
      show: function (name, mood, count) {
        var before = rig.mood + active;
        active = name; rig.setMood(mood, count);
        if (before !== rig.mood + active || (calmMotion && calmMotion.matches)) draw();
        wake();
      },
      hide: function () { active = null; },
      gesture: rig.gesture,
      pointer: function (x, y) {
        if (!active) return;
        var b = views[active].svg.getBoundingClientRect();
        var dx = x - b.left - b.width / 2, over = Math.abs(dx) < b.width / 2 && y > b.top && y < b.bottom;
        rig.lookAt(dx / 110, (y - b.top - b.height * 0.55) / 90);
        if (over && px !== null) rig.stroke(Math.hypot(x - px, y - py), dx / b.width * 2);
        px = over ? x : null; py = y;
      }
    };
  }

  return { MOODS: Object.keys(MOODS), ANTICS: Object.keys(ANTICS), SIGNS: SIGNS, createRig: createRig, attributes: attributes, markup: markup, mount: mount, VIEWBOX: VIEWBOX };
})();
