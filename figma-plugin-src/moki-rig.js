// moki-rig.js: Moki, the mascot of the plugin window, as a jointed figure instead of a set of pictures.
// A mood is a pose (numbers) plus a loop (small motion on top). Every number sits on a spring, so any mood
// flows into any other one from wherever the figure is at that moment. Embedded into figma-plugin/ui.html by
// scripts/build-plugin.mjs together with moki-draw.js (two slices of one function); no dependencies. createRig() is pure (tests/moki.test.js), mount() binds it to the DOM.
// Coordinates: the 512x512 art, cropped to x 80..448, y 150..382; the ground is y = 365.5.

var Moki = (function () {
  var VIEWBOX = "80 150 368 232", GROUND = 365.5, HEIGHT = 207, CX = 252;
  var BODY = "M242.7 159.2C245.3 158.5 247.2 158.4 249.6 158.5C252.0 158.7 254.6 159.2 256.8 160.0C258.9 160.8 259.7 161.2 262.7 163.2C265.6 165.2 271.8 170.2 274.4 172.0C277.0 173.8 277.1 173.4 278.4 173.8C279.7 174.2 280.5 174.6 282.4 174.4C284.3 174.2 286.0 174.4 289.6 172.8C293.2 171.2 300.1 166.5 304.0 164.7C307.9 162.8 310.0 162.1 312.8 161.5C315.6 160.8 318.1 160.7 320.8 160.9C323.5 161.2 326.4 161.8 328.8 162.8C331.2 163.7 333.2 165.0 335.2 166.6C337.2 168.3 339.2 170.4 340.8 172.6C342.4 174.8 343.3 176.5 344.9 180.0C346.5 183.5 348.9 190.5 350.3 193.6C351.7 196.7 352.3 196.9 353.4 198.4C354.6 199.9 355.2 200.9 357.2 202.4C359.3 203.9 361.5 205.9 365.6 207.6C369.7 209.3 377.6 211.2 381.6 212.6C385.6 214.0 387.2 214.7 389.6 216.0C392.0 217.2 394.1 218.5 396.0 220.0C397.9 221.5 399.5 223.0 401.0 224.8C402.5 226.6 403.8 228.7 404.8 230.5C405.8 232.4 406.4 234.0 406.9 236.0C407.4 238.0 407.7 240.3 407.8 242.4C407.9 244.5 407.7 246.8 407.4 248.8C407.1 250.8 406.5 252.6 405.8 254.4C405.1 256.2 405.7 255.9 403.2 259.8C400.7 263.7 393.3 273.8 391.0 277.6C388.7 281.4 389.7 280.5 389.3 282.4C388.9 284.3 388.5 286.5 388.5 288.8C388.5 291.1 388.8 293.5 389.3 296.0C389.9 298.5 390.8 301.3 391.9 304.0C392.9 306.7 393.5 307.9 395.7 312.0C398.0 316.1 403.5 324.3 405.6 328.3C407.7 332.3 407.9 334.1 408.5 336.0C409.0 337.9 409.0 338.4 408.8 340.0C408.7 341.6 408.2 344.0 407.6 345.6C407.0 347.2 406.2 348.4 405.3 349.6C404.3 350.8 403.8 351.5 402.1 352.8C400.4 354.1 398.1 355.8 395.2 357.2C392.3 358.6 388.4 360.0 384.8 361.1C381.2 362.1 378.1 362.7 373.6 363.4C369.1 364.1 363.0 364.8 357.6 365.1C323.2 365.4 202.9 365.5 167.2 365.5C158.0 365.5 150.4 365.4 143.2 365.0C136.0 364.5 128.7 363.4 124.0 362.6C119.3 361.7 117.6 360.9 115.2 360.1C112.8 359.3 111.3 358.6 109.6 357.8C107.9 356.9 106.3 356.0 104.8 354.9C103.3 353.8 101.8 352.5 100.7 351.2C99.5 349.9 98.7 348.7 98.0 347.2C97.4 345.7 96.9 344.0 96.6 342.4C96.4 340.8 96.4 339.1 96.5 337.6C96.7 336.1 96.5 335.7 97.4 333.6C98.2 331.5 98.6 329.8 101.5 324.8C104.5 319.8 112.5 308.3 115.2 303.7C117.9 299.2 117.1 299.6 117.7 297.6C118.3 295.6 118.6 293.6 118.7 292.0C118.9 290.4 118.8 289.6 118.5 288.0C118.1 286.4 119.0 286.4 116.6 282.4C114.2 278.4 106.8 268.7 104.0 263.9C101.2 259.1 100.6 256.5 99.8 253.6C99.0 250.7 99.1 248.7 99.1 246.4C99.1 244.1 99.3 242.1 99.8 240.0C100.3 237.9 101.1 235.6 102.1 233.6C103.0 231.6 104.0 229.8 105.4 228.0C106.8 226.2 108.6 224.2 110.4 222.6C112.2 221.0 114.1 219.7 116.0 218.6C117.9 217.5 118.3 217.2 121.6 215.8C124.9 214.5 132.4 212.3 136.0 210.6C139.6 208.9 141.3 207.7 143.5 205.6C145.6 203.5 147.0 201.7 148.8 198.1C150.6 194.5 152.7 187.7 154.3 184.0C155.9 180.3 156.9 178.4 158.4 176.2C159.9 173.9 161.5 172.1 163.2 170.6C164.9 169.0 166.7 167.8 168.8 166.8C170.9 165.8 173.9 165.0 176.0 164.6C178.1 164.2 179.3 164.2 181.6 164.6C183.9 165.0 185.9 165.4 189.6 167.0C193.3 168.5 200.9 172.6 204.0 173.9C207.1 175.2 206.5 174.7 208.0 174.9C209.5 175.1 210.9 175.3 212.8 175.0C214.7 174.6 215.7 174.9 219.2 172.9C222.7 170.9 229.7 165.3 233.6 163.0C237.5 160.7 240.0 159.9 242.7 159.2Z";
  var DROP = "M428.3 341.6C429.9 341.1 431.5 341.1 432.8 341.2C434.1 341.2 434.8 341.4 436.0 341.9C437.2 342.3 438.9 343.2 439.9 344.0C441.0 344.8 441.7 345.5 442.4 346.6C443.1 347.6 443.8 349.4 444.0 350.4C444.3 351.4 444.3 351.9 444.2 352.8C444.0 353.7 443.7 354.9 443.0 356.0C442.3 357.1 441.3 358.3 440.0 359.2C438.7 360.1 437.1 360.9 435.2 361.2C433.3 361.6 430.7 361.6 428.8 361.3C426.9 361.0 425.3 360.3 424.0 359.5C422.7 358.7 421.6 357.7 420.8 356.6C420.0 355.4 419.5 354.2 419.4 352.8C419.3 351.4 419.5 349.5 420.2 348.0C420.9 346.5 422.2 345.1 423.5 344.0C424.9 342.9 426.8 342.1 428.3 341.6Z";
  var DROP_X = 431.8, DROP_Y = 351.2;

  // name: [rest value, stiffness, damping]
  var J = [170, 13], F = [230, 26], S = [150, 17];
  var JOINTS = {
    sx: [1].concat(J), sy: [1].concat(J), lean: [0, 90, 11], melt: [0, 90, 14], lift: [0, 210, 17], tilt: [0].concat(J),
    fx: [0].concat(F), fy: [0].concat(F), fr: [0].concat(F),
    openL: [1, 420, 38], openR: [1, 420, 38], eye: [1].concat(F), gx: [0, 190, 25], gy: [0, 190, 25], arc: [-0.5].concat(F),
    lid: [0].concat(F), lidA: [0].concat(F),
    brow: [0].concat(F), browY: [0].concat(F), browA: [0].concat(F), browD: [0].concat(F),
    mw: [14.8].concat(F), mc: [6.3].concat(F), mo: [0].concat(F), mr: [0].concat(F), mv: [0].concat(F),
    blush: [1].concat(F), dew: [0].concat(F),
    dx: [DROP_X].concat(S), dy: [DROP_Y].concat(S), ds: [1].concat(S), dr: [0].concat(S),
    cam: [0, 210, 19], sweat: [0].concat(F), tear: [0].concat(F), rings: [0].concat(F), zzz: [0, 60, 15]
  };

  var sin = Math.sin, cos = Math.cos, PI = Math.PI, max = Math.max, min = Math.min;
  function clamp(v, a, b) { return max(a, min(b, v)); }
  function smooth(u) { u = clamp(u, 0, 1); return u * u * (3 - 2 * u); }
  function bell(u) { return u <= 0 || u >= 1 ? 0 : sin(PI * u) * sin(PI * u); }
  function arch(u) { return u <= 0 || u >= 1 ? 0 : 4 * u * (1 - u); }

  // The side shape is thrown up, turns and lands: the work of the agent in one gesture.
  var SHAPES = ["square", "drop", "triangle"];
  function toss(o, k, t, period, height, turn) {
    var n = Math.floor(t / period), u = t / period - n, air = clamp((u - 0.16) / 0.72, 0, 1), h = arch(air);
    o.dy -= k * h * height;
    o.dr += k * (turn ? smooth(air) * 180 : 0);
    var land = bell((u - 0.86) / 0.14) + bell(u / 0.16);
    o.dsq += k * land * 0.2;
    o.sy -= k * 0.035 * bell((u + 0.05) / 0.25); o.sx += k * 0.02 * bell((u + 0.05) / 0.25);
    o.gy -= k * h * 1.1;
    return { n: n, u: u, h: h };
  }

  // pose: joints that differ from rest; side: the sign the droplet turns into; loop(o, k, t, x): k fades it in and out;
  // still: the moment of the loop shown when the system asks for reduced motion.
  var MOODS = {
    calm: { blink: 1, wander: 1, still: 0, loop: function (o, k, t) { breathe(o, k, t, 0.5, 0.018); } },
    search: {
      blink: 1, still: 0.7,
      pose: { eye: 1.1, brow: 1, browY: -3, mw: 7, mc: 1.5, mo: 5, rings: 1, sy: 1.03 },
      loop: function (o, k, t) {
        var s = sin(t * 2.1), look = clamp(s * 1.7, -1, 1);
        o.gx += k * look * 1.2; o.lean += k * look * 11; o.fx += k * look * 7; o.gy -= k * 0.15;
        breathe(o, k, t, 0.7, 0.014);
      }
    },
    sleep: {
      still: 1.2,
      pose: { openL: 0, openR: 0, arc: -1, sy: 0.9, sx: 1.05, melt: 0.35, fy: 7, mw: 6, mc: 1, mo: 3.5, blush: 0.7, zzz: 1 },
      loop: function (o, k, t) { breathe(o, k, t, 0.24, 0.035); o.bubble = max(o.bubble, k * (0.55 + 0.45 * sin(t * 1.5))); o.mo += k * 2.2 * sin(t * 1.5); o.fy += k * 1.5 * sin(t * 1.5); }
    },
    locked: {
      blink: 1, side: "key", still: 0.2,
      pose: { dx: 436, dy: 322, ds: 1.75, gx: 0.9, gy: 0.35, brow: 1, browA: 9, browD: 4, browY: -1, mw: 10, mc: -2.5, mr: 6, tilt: 2 },
      loop: function (o, k, t) {
        var u = t % 2.6, turn = u < 1.3 ? sin(u / 1.3 * PI * 4) * (1 - u / 1.6) : 0;
        o.dr += k * turn * 26; o.dx -= k * bell(u / 1.3) * 5;
        o.fx += k * (u > 1.4 && u < 2.2 ? sin((u - 1.4) / 0.8 * PI * 4) * 6 : 0);
        breathe(o, k, t, 0.5, 0.014);
      }
    },
    work: {
      blink: 1, side: "square", still: 0.55,
      pose: { gx: 1, gy: 0.35, eye: 1.04, brow: 1, browY: 1, browA: -5, mw: 7.5, mc: 3, dx: 430, ds: 1.25, dy: 348 },
      loop: function (o, k, t) { var a = toss(o, k, t, 1.45, 128, true); o.side = SHAPES[a.n % 3]; o.lean += k * sin(t * 2.17) * 2.5; if (a.n % 3 === 2) o.joy = max(o.joy, k * smooth((a.u - 0.78) * 9) * smooth((1 - a.u) * 14)); }
    },
    queue: {
      blink: 1, side: "square", still: 0.5, stack: 1,
      pose: { gx: 0.55, gy: -0.2, brow: 1, browY: -2, browA: 5, mw: 6, mc: 1, mo: 4, sy: 0.955, sx: 1.03, dx: 430, ds: 1.25, dy: 348 },
      loop: function (o, k, t) { var a = toss(o, k, t, 1.45, 80, true); o.side = SHAPES[a.n % 3]; o.lean += k * sin(t * 2.17) * 6; }
    },
    long: {
      blink: 0.5, side: "square", still: 1.0,
      pose: { gx: 0.9, gy: 0.35, openL: 0.68, openR: 0.68, brow: 1, browA: 17, browY: -1, mw: 8, mc: -2, mo: 3.5, melt: 0.4, sy: 0.965, blush: 1.15, dx: 430, ds: 1.25, dy: 348, sweat: 1 },
      loop: function (o, k, t) {
        var a = toss(o, k, t, 2.5, 62, true); o.side = SHAPES[a.n % 3];
        o.mo += k * 3 * bell((t % 2.5) / 0.9); breathe(o, k, t, 0.8, 0.02);
      }
    },
    camera: {
      still: 0.55,
      pose: { cam: 1, openL: 0, arc: 0.55, fr: -2, mw: 9, mc: 5, tilt: -2, dx: 434 },
      loop: function (o, k, t) {
        var u = t % 2.1, f = u < 0.42 ? 0 : bell(clamp((u - 0.42) / 0.38, 0, 1) * 0.72 + 0.14);
        if (u > 0.8) f = 0;
        o.flash = max(o.flash, k * f); o.sy -= k * 0.03 * f; o.fy += k * 2 * f; o.lean -= k * 3 * f;
      }
    },
    brake: {
      side: "pause", still: 0.3,
      pose: { lean: -13, eye: 1.08, gx: 1, gy: 0.3, brow: 1, browY: -4, mw: 11, mc: 0, sx: 1.03, sy: 0.97, dx: 436, dy: 334, ds: 1.6 },
      loop: function (o, k, t) {
        var a = arch(t % 0.9 / 0.6);
        o.dy -= k * a * 20; o.dsq += k * 0.16 * bell((t % 0.9 - 0.56) / 0.3); o.lean += k * sin(t * 15) * 0.8;
      }
    },
    paused: {
      side: "pause", still: 0,
      pose: { openL: 0, openR: 0, arc: -0.75, sy: 0.955, sx: 1.03, fy: 3, mw: 10, mc: 3, dx: 437, dy: 330, ds: 1.8 },
      loop: function (o, k, t) { breathe(o, k, t, 0.3, 0.024); o.dy += k * 2.5 * sin(t * 1.9); }
    },
    stuck: {
      blink: 1, side: "question", still: 0.4,
      pose: { tilt: -4, lean: -8, dx: 436, dy: 314, ds: 1.9, gx: 0.8, gy: -0.5, openL: 1, openR: 0.72, brow: 1, browY: -3, browD: 6, browA: 6, mw: 13, mc: -1, mv: 3, sweat: 0.9 },
      loop: function (o, k, t) { breathe(o, k, t, 0.45, 0.014); o.tilt += k * 1.6 * sin(t * 1.3); o.dr += k * 11 * sin(t * 2.6); o.dy += k * 2.5 * sin(t * 2.6 + 1); }
    },
    sad: {
      blink: 0.6, side: "bang", still: 0.5,
      pose: { melt: 0.95, sy: 0.9, sx: 1.02, gx: -0.1, gy: 0.3, eye: 1.16, dew: 1, brow: 1, browA: 21, browY: -3, mw: 11, mc: -5.5, fy: 5, blush: 0.85, tear: 1, dx: 440, dy: 328, ds: 1.9 },
      loop: function (o, k, t) { breathe(o, k, t, 0.33, 0.016); o.fy += k * 1.2 * sin(t * 2); o.dsq += k * 0.07 * bell(t % 2.4 / 0.5); }
    },
    away: {
      blink: 1, side: "page", still: 0.8,
      pose: { dx: 74, dy: 212, ds: 1.8, dr: -8, lean: -15, sy: 1.05, sx: 0.98, gx: -1.35, gy: -0.45, fx: -13, brow: 1, browY: -4, mw: 8, mc: 3, eye: 1.05 },
      loop: function (o, k, t) { breathe(o, k, t, 0.5, 0.014); o.dy += k * 4 * sin(t * 1.9); o.dr += k * 4 * sin(t * 1.4); o.lean -= k * 4 * smooth(sin(t * 1.1)); }
    },
    update: {
      blink: 1, side: "arrow", still: 0.45,
      pose: { dx: 437, dy: 322, ds: 1.75, gx: 0.75, gy: -0.2, brow: 1, browY: -4, mw: 13, mc: 5, mo: 4, sy: 1.02 },
      loop: function (o, k, t) { breathe(o, k, t, 0.6, 0.016); o.dy -= k * 15 * arch(t % 1.5 / 0.7); }
    },
    done: {
      side: "check", still: 0.52,
      pose: { openL: 0, openR: 0, arc: 1, brow: 0, mw: 15, mc: 5, mo: 13, blush: 1.25, dx: 438, dy: 324, ds: 2 },
      loop: function (o, k, t) {
        hop(o, k, t - 0.2, 0.62, 40); hop(o, k, t - 1.02, 0.5, 20);
        o.burst = max(o.burst, k * clamp((t - 0.25) / 0.95, 0, 1)); breathe(o, k, max(0, t - 1.5), 0.6, 0.016);
        o.dr += k * 8 * sin(t * 5) * max(0, 1 - t / 2);
      }
    }
  };

  function breathe(o, k, t, hz, amount) {
    var s = sin(t * hz * 2 * PI);
    o.sy += k * amount * s; o.sx -= k * amount * 0.45 * s; o.curl += k * 1.6 * amount / 0.018;
  }
  function hop(o, k, t, len, height) {
    var u = t / len, down = bell((u + 0.32) / 0.34) + bell((u - 0.96) / 0.36), a = arch(u);
    o.lift += k * a * height;
    o.sy += k * (0.07 * a - 0.12 * down); o.sx += k * (-0.045 * a + 0.075 * down);
  }

  // Short reactions laid over any mood: [seconds, fn(o, u)], u = 0..1.
  var GESTURES = {
    greet: [1, function (o, u) { hop(o, 1, u - 0.18, 0.55, 26); happy(o, u); }],
    poke: [0.7, function (o, u) { var a = sin(u * PI * 3) * (1 - u); o.sy -= 0.14 * a; o.sx += 0.09 * a; happy(o, u); }],
    rewind: [0.8, function (o, u) { var a = bell(u); o.lean -= 22 * a; o.gx -= 1.8 * a; o.dr -= 360 * smooth(u); o.sy += 0.03 * a; }]
  };
  // Small life of its own while nothing happens (calm only).
  var ANTICS = {
    yawn: [2.7, function (o, u) {
      var a = smooth(u * 3.5) * smooth((1 - u) * 5);
      o.openL -= a; o.openR -= a; o.arc += 0.9 * a; o.mo += 19 * a; o.mw -= 4 * a; o.mc -= 5 * a; o.sy += 0.06 * a; o.sx -= 0.03 * a; o.fy -= 4 * a; o.brow += a; o.browY -= 4 * a;
    }],
    play: [3.4, function (o, u) { // the droplet jumps over the head and back, the eyes follow
      var go = smooth((u - 0.06) / 0.34), back = smooth((u - 0.56) / 0.34), x = go - back, h = arch((u - 0.06) / 0.34) + arch((u - 0.56) / 0.34);
      o.dx -= x * 362; o.dy -= h * 225; o.dr -= x * 360; o.gx += 1.2 * (1 - 2 * x) * smooth(u * 9) * smooth((1 - u) * 9); o.gy -= h * 1.1;
      o.dsq += 0.2 * (bell((u - 0.38) / 0.1) + bell((u - 0.88) / 0.1)); o.lean -= 7 * x; o.mo += 6 * h; happy(o, (u - 0.86) / 0.14);
    }],
    hum: [3.8, function (o, u) { var a = smooth(u * 6) * smooth((1 - u) * 6); o.joy = max(o.joy, a * 0.95); o.lean += a * 13 * sin(u * PI * 6); o.curl += 3 * a; o.lift += a * 5 * Math.abs(sin(u * PI * 6)); }],
    shiver: [1.1, function (o, u) { var a = bell(u); o.lean += a * 9 * sin(u * 46); o.fx += a * 4 * sin(u * 46 + 1); o.curl += 5 * a; o.openL -= a; o.openR -= a; o.arc += 1.4 * a; }],
    sneeze: [2.1, function (o, u) {
      var up = smooth(u / 0.45) * (1 - smooth((u - 0.49) / 0.07)), out = smooth((u - 0.5) / 0.07) * (1 - smooth((u - 0.6) / 0.3)), a = max(up, out);
      o.openL -= a * 0.95; o.openR -= a * 0.95; o.arc += 1.3 * a; o.sy += 0.07 * up - 0.13 * out; o.sx -= 0.03 * up - 0.08 * out; o.lean += 15 * out - 8 * up; o.mo += 7 * up + 4 * out; o.mw -= 5 * a;
      o.dx += 14 * arch((u - 0.52) / 0.4); o.dy -= 46 * arch((u - 0.52) / 0.3); o.dr += 360 * smooth((u - 0.52) / 0.4);
    }]
  };
  Object.keys(ANTICS).forEach(function (n) { GESTURES[n] = ANTICS[n]; });
  function happy(o, u) { var a = smooth(u * 6) * smooth((1 - u) * 5); o.joy = max(o.joy, a); }

  var PTS = parse(BODY);
  function parse(d) {
    return d.replace(/Z/g, "").match(/[MC][^MC]*/g).map(function (s) {
      return { c: s[0], v: s.slice(1).match(/-?\d+(\.\d+)?/g).map(Number) };
    });
  }

  function createRig(random) {
    random = random || Math.random;
    var cur = {}, vel = {}, target = {}, mood = "calm", queue = 1, now = 0;
    var weight = {}, clock = {}, playing = [], stack = [0, 0, 0], stackV = [0, 0, 0], lag = 0, lagV = 0;
    var side = "drop", sideOld = "drop", sideP = 1, sideV = 0;
    var blinkAt = 2.2, wanderAt = 1.5, wx = 0, wy = 0, look = null, reduced = false;
    var pet = 0, petX = 0, anticAt = 7, lastAntic = "";
    Object.keys(JOINTS).forEach(function (j) { cur[j] = target[j] = JOINTS[j][0]; vel[j] = 0; });
    Object.keys(MOODS).forEach(function (m) { weight[m] = m === mood ? 1 : 0; clock[m] = 0; });

    function setMood(next, count) {
      if (!MOODS[next]) next = "calm";
      queue = clamp(count || 1, 1, 3);
      if (next === mood) { if (reduced) settle(); return; }
      var prev = mood;
      mood = next;
      if (weight[next] < 0.05) clock[next] = 0;
      var pose = MOODS[next].pose || {};
      Object.keys(JOINTS).forEach(function (j) { target[j] = j in pose ? pose[j] : JOINTS[j][0]; });
      if (reduced) { settle(); return; }
      playing = playing.filter(function (g) { return !ANTICS[g.name]; });
      anticAt = now + 6 + random() * 6;
      if (next === "sad") { vel.sy -= 1.3; vel.sx += 0.6; } // the blow
      if (next === "stuck") vel.tilt -= 45;
      if (next === "brake") vel.lean -= 90;
      if (next === "calm" && (prev === "search" || prev === "sleep" || prev === "locked")) gesture("greet");
    }
    function gesture(name) { if (GESTURES[name] && !reduced) playing = playing.filter(function (g) { return g.name !== name; }).concat({ name: name, t: 0 }); }
    function lookAt(x, y) { look = { x: clamp(x, -1.4, 1.4), y: clamp(y, -1, 1), until: now + 2.5 }; }
    // A stroke of the pointer over the figure; dist in pixels.
    function stroke(dist, x) { if (!reduced && (MOODS[mood].wander || mood === "paused" || mood === "done")) { pet = min(1.25, pet + dist / 260); petX += (clamp(x, -1, 1) - petX) * 0.2; } }
    function setReduced(on) { reduced = !!on; playing = []; if (reduced) settle(); }

    function spring(x, v, to, k, d, dt) { v += (k * (to - x) - d * v) * dt; return [x + v * dt, v]; }

    function advance(dt) {
      if (reduced) return;
      dt = clamp(dt, 0, 0.1); // a frozen tab must not explode the springs
      for (var left = dt; left > 1e-6; left -= 0.008) tick(min(left, 0.008));
    }
    function tick(dt) {
      now += dt;
      var free = MOODS[mood].wander, gx = target.gx, gy = target.gy;
      if (free) {
        if (look && look.until > now) { gx = look.x; gy = look.y; }
        else {
          if (now > wanderAt) { wanderAt = now + 1.6 + random() * 3; wx = random() < 0.45 ? 0 : (random() - 0.5) * 1.8; wy = (random() - 0.5) * 0.7; }
          gx = wx; gy = wy;
        }
      }
      Object.keys(JOINTS).forEach(function (j) {
        var to = j === "gx" ? gx : j === "gy" ? gy : target[j];
        var r = spring(cur[j], vel[j], to, JOINTS[j][1], JOINTS[j][2], dt);
        cur[j] = r[0]; vel[j] = r[1];
      });
      var l = spring(lag, lagV, cur.lean, 70, 7, dt); lag = l[0]; lagV = l[1];
      for (var i = 0; i < 3; i++) {
        var s = spring(stack[i], stackV[i], MOODS[mood].stack && i < queue ? 1 : 0, 190, 17, dt); stack[i] = s[0]; stackV[i] = s[1];
      }
      Object.keys(MOODS).forEach(function (m) {
        weight[m] += ((m === mood ? 1 : 0) - weight[m]) * min(1, dt * 9);
        if (weight[m] < 0.002 && m !== mood) weight[m] = 0;
        if (weight[m]) clock[m] += dt;
      });
      playing.forEach(function (g) { g.t += dt; });
      playing = playing.filter(function (g) { return g.t < GESTURES[g.name][0]; });
      pet = max(0, pet - dt * 0.55);
      if (free && now > anticAt && !playing.length && !pet && !(look && look.until > now)) {
        var names = Object.keys(ANTICS).filter(function (n) { return n !== lastAntic; });
        gesture(lastAntic = names[Math.floor(random() * names.length) % names.length]);
        anticAt = now + 9 + random() * 12;
      }
      if (now > blinkAt + 0.17) blinkAt = now + 1.8 + random() * 3.6;
      var p = spring(sideP, sideV, 1, 260, 21, dt); sideP = p[0]; sideV = p[1];
      wantSide(offsets().side);
    }
    function wantSide(name) { if (name !== side) { sideOld = side; side = name; sideP = 0; sideV = 0; } }

    // Reduced motion: the pose at once, no loops, no blinking.
    function settle() {
      Object.keys(JOINTS).forEach(function (j) { cur[j] = target[j]; vel[j] = 0; });
      Object.keys(MOODS).forEach(function (m) { weight[m] = m === mood ? 1 : 0; clock[m] = MOODS[m].still; });
      stack = [0, 1, 2].map(function (i) { return MOODS[mood].stack && i < queue ? 1 : 0; });
      lag = cur.lean; lagV = 0; side = offsets().side; sideP = 1; sideV = 0;
    }

    function offsets() {
      var o = { side: MOODS[mood].side || "drop", dsq: 0, flash: 0, burst: 0, curl: 0, joy: pet > 0.35 ? smooth((pet - 0.35) * 4) : 0, bubble: 0 };
      o.blush += 0.35 * o.joy; o.lean += petX * 9 * o.joy; o.sy -= 0.05 * o.joy;
      Object.keys(JOINTS).forEach(function (j) { o[j] = 0; });
      Object.keys(MOODS).forEach(function (m) {
        if (!weight[m]) return;
        var keep = o.side;
        MOODS[m].loop(o, weight[m], clock[m]);
        if (m !== mood) o.side = keep; // a fading mood does not choose the sign
      });
      playing.forEach(function (g) { GESTURES[g.name][1](o, g.t / GESTURES[g.name][0]); });
      return o;
    }

    // Everything the picture needs, as plain numbers and path strings.
    function frame() {
      var o = offsets(), p = {};
      Object.keys(JOINTS).forEach(function (j) { p[j] = cur[j] + o[j]; });
      var melt = p.melt;
      function warp(x, y) {
        var h = (GROUND - y) / HEIGHT, low = 1 - clamp(h, 0, 1), top = clamp((h - 0.62) / 0.38, 0, 1);
        var X = (x - CX) * p.sx * (1 + melt * (0.13 * low * low - 0.075 * h)) + (cur.lean * (1 - h) + lag * h + o.lean) * h * 1.15;
        var Y = (GROUND - y) * p.sy * (1 - 0.1 * melt * h) + top * o.curl * sin(now * 2.6 + x * 0.045);
        var a = p.tilt * PI / 180 * clamp(h * 1.7, 0, 1), ca = cos(a), sa = sin(a); // the base stays on the ground
        return [CX + X * ca + Y * sa, GROUND - p.lift - (Y * ca - X * sa)];
      }
      var d = "";
      PTS.forEach(function (s) {
        d += s.c;
        for (var i = 0; i < s.v.length; i += 2) { var q = warp(s.v[i], s.v[i + 1]); d += (i ? " " : "") + n1(q[0]) + " " + n1(q[1]); }
      });
      var face = warp(256, 282), head = warp(250, 161), curls = [head, warp(181, 167), warp(320, 163)], temple = warp(352, 236);
      var blink = 1;
      if (!reduced && MOODS[mood].blink && now > blinkAt) blink = 1 - bell((now - blinkAt) / 0.17);
      var joy = o.joy, arc = p.arc + (1 - p.arc) * joy;
      function eye(open, x) {
        open = clamp(open * blink * (1 - joy), 0, 1.15);
        return { x: x + p.gx * 5.5, y: -4 + p.gy * 4.5, rx: 13.7 * p.eye * (1 + 0.1 * (1 - min(1, open))), ry: max(2.2, 16.1 * p.eye * open), ball: clamp((open - 0.07) / 0.1, 0, 1), curve: arc * 9 * (1 - clamp(open, 0, 1)) };
      }
      var burst = o.burst;
      return {
        mood: mood, body: d, shadowX: CX + 3 + (cur.lean + o.lean) * 0.2, shadowR: max(60, 172 * p.sx * (1 + 0.1 * melt) - p.lift * 0.9), shadowO: clamp(1 - p.lift / 90, 0.3, 1),
        face: [face[0] + p.fx + p.gx * 2.5, face[1] + p.fy + p.gy * 1.5, p.tilt * 0.8 + p.fr + (cur.lean + o.lean) * 0.12],
        eyes: [eye(p.openL, -41.4), eye(p.openR, 41.4)], eye: p.eye, gaze: [p.gx, p.gy],
        lid: clamp(p.lid * (1 - joy), 0, 0.95), lidA: p.lidA,
        brow: clamp(p.brow * (1 - joy), 0, 1), browY: p.browY, browA: p.browA, browD: p.browD,
        mouth: mouth(p.mw, p.mc * (1 - joy) + 6.5 * joy, max(0, p.mo * (1 - joy) + 9 * joy), p.mv), mouthR: p.mr, mouthOpen: max(0, p.mo * (1 - joy) + 9 * joy), mouthW: p.mw, mouthC: p.mc * (1 - joy) + 6.5 * joy,
        blush: p.blush + 0.2 * joy, dew: clamp(p.dew, 0, 1), bubble: o.bubble,
        hearts: [0, 1, 2].map(function (i) { var u = (now / 1.5 + i / 3) % 1; return { x: head[0] - 62 + i * 62 + 6 * sin(u * 8 + i), y: head[1] + 14 - 58 * u, s: 1.3 * clamp((pet - 0.35) * 3, 0, 1) * smooth(u * 4) * smooth((1 - u) * 3) }; }),
        side: { name: side, old: sideOld, p: sideP, x: p.dx, y: p.dy, s: max(0, p.ds), r: p.dr, q: o.dsq },
        stack: stack.map(function (s, i) { return { x: curls[i][0], y: curls[i][1] - 14 - (reduced ? 0 : 5 * arch((now * 0.69 + 0.2 + i * 0.12) % 1 / 0.3)), s: 1.4 * max(0, s), r: p.tilt + (cur.lean + o.lean) * 1.6 + [0, -9, 9][i] }; }),
        cam: { x: face[0] + 41 + p.fx, y: face[1] - 1 + p.fy, s: max(0, p.cam), r: p.tilt, flash: clamp(o.flash, 0, 1) },
        sweat: drip(p.sweat, now / 2.4, temple[0], temple[1], 34), tear: drip(p.tear, now / 3.1, face[0] - 47, face[1] + 21, 44),
        rings: [0, 1].map(function (i) { var u = reduced ? 0.35 + i * 0.4 : (now / 1.7 + i / 2) % 1; return { r: 15 + 30 * u, o: clamp(p.rings, 0, 1) * (1 - u) * min(1, u * 6) }; }),
        zzz: [0, 1, 2].map(function (i) {
          var u = reduced ? 0.25 + i * 0.25 : (now / 3.6 + i / 3) % 1;
          return { x: head[0] + 72 + u * 42 + 7 * sin(u * 7), y: head[1] + 8 - u * 62, s: 0.45 + u * 0.75, o: clamp(p.zzz, 0, 1) * min(1, u * 5) * min(1, (1 - u) * 3) };
        }),
        sparks: [0, 1, 2, 3, 4, 5, 6, 7].map(function (i) {
          var e = 1 - Math.pow(1 - burst, 3), an = PI * (1.06 + 0.126 * i);
          return { x: CX + cos(an) * (112 + (72 + 14 * (i % 2)) * e), y: 226 + sin(an) * (58 + (70 + 16 * (i % 3)) * e), s: burst > 0 ? sin(PI * min(1, burst)) * (1.5 + 0.6 * (i % 2)) : 0, r: 140 * e + i * 40 };
        })
      };
    }
    function drip(on, t, x, y, way) {
      var u = reduced ? 0.4 : t % 1;
      return { x: x, y: y + way * u * u, s: max(0, on) * smooth(u * 5) * smooth((1 - u) * 6) };
    }

    return { setMood: setMood, gesture: gesture, lookAt: lookAt, stroke: stroke, setReduced: setReduced, advance: advance, frame: frame, get mood() { return mood; },
      get quiet() { return !playing.length && !pet && clock[mood] > 1.5 && (mood === "calm" || mood === "sleep" || mood === "paused"); } };
  }

  function n1(v) { return Math.round(v * 10) / 10; }
  function mouth(w, c, open, wave) {
    var up = [], lo = [], N = 16;
    for (var i = 0; i <= N; i++) {
      var u = i / N * 2 - 1, y = c * (1 - u * u) + wave * sin(u * PI * 1.5);
      up.push(n1(u * w) + " " + n1(y));
      lo.unshift(n1(u * w) + " " + n1(y + open * Math.sqrt(1 - u * u)));
    }
    return "M" + up.join("L") + (open > 0.4 ? "L" + lo.join("L") + "Z" : "");
  }

