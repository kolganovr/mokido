// T-134: leading / trailing margins, block flow with different margins, flex rows with unequal flex-grow as a native GRID.
// Run: node tests/html-layout.test.js
//  (a) the 10 fixtures (dom.json) -> htmlMap -> htmlBuild on the strict stub, with an Auto Layout MODEL (tests/helpers/al-sim.js) giving the boxes
//      instead of the plan's own: absolute_fallback must be 0 and no absolute_fallback warning (04 and 06 were 2 and 1 in the live F8 re-run)
//  (b) the model is checked on a known answer: take the fix away from the plan and the fallback must come back
//  (c) hand-made trees: margins, centering, GRID rows and the cases that must stay plain rows
//  (d) one-line texts 10 px wider / narrower than in the browser: pills, badges, rows of them, centered lines
// Honest limits: al-sim.js is my model of Figma, not Figma (text keeps the plan size, no font metrics, FLEX tracks share the whole width by value).
// The fixtures are the Python renderer's dom.json: its flex-start / flex-end are written flow-start / flow-end, restored below (the live walker gives flex-*).
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createHtmlStub } = require("./helpers/html-build-stub");
const { createAlSim } = require("./helpers/al-sim");
const SRC = path.join(__dirname, "..", "figma-plugin-src");
const src = (f) => fs.readFileSync(path.join(SRC, f), "utf8");
const FIX = path.join(__dirname, "fixtures", "html");

let failures = 0, checks = 0;
function check(name, ok, detail) {
  checks++;
  if (ok) return;
  failures++;
  console.log("  FAIL " + name + (detail !== undefined ? " :: " + (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 500) : ""));
}
const j = (x) => JSON.parse(JSON.stringify(x));
const mctx = vm.createContext({});
["html-map.js", "html-margin.js", "html-grid.js"].forEach((f) => vm.runInContext(src(f), mctx));
const readDom = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8").replace(/flow-(start|end)/g, "flex-$1"));
const flat = (p, out) => { out = out || []; out.push(p); (p.children || []).forEach((c) => flat(c, out)); return out; };
const byName = (plan, name) => flat(plan.root).find((p) => p.name === name);

async function buildWithSim(plan, o) {
  const stub = createHtmlStub();
  const wrapFrames = o && o.noGrid;
  if (wrapFrames) { // a Figma that knows no GRID: the layoutMode write throws
    const cf = stub.figma.createFrame;
    stub.figma.createFrame = function () { return new Proxy(cf.apply(this, arguments), { set(t, k, v) { if (k === "layoutMode" && v === "GRID") throw new Error("layoutMode GRID is not supported"); return Reflect.set(t, k, v); } }); };
  }
  const ctx = vm.createContext({ figma: stub.figma, console });
  ["html-img.js", "html-font.js", "html-build.js"].forEach((f) => vm.runInContext(src(f), ctx));
  stub.hooks.box = createAlSim().hook(stub, {});
  const report = j(await ctx.htmlBuild(plan, { x: 0, y: 0 }));
  return { stub, report };
}
const fbWarn = (r) => r.warnings.filter((w) => w.code === "absolute_fallback");
const names = ["01_login_form@1440", "02_cards_row@1440", "03_table@1440", "04_landing_hero@1440", "05_mobile_profile@390", "06_dashboard@1440", "07_settings_grid@1440", "08_mobile_feed@390", "09_responsive@1440", "09_responsive@390"];

(async () => {
  // ---------- (a) all fixtures
  const plans = {};
  for (const nm of names) {
    const plan = j(mctx.htmlMap(readDom(nm + ".dom.json"), {}));
    plans[nm] = plan;
    const b = await buildWithSim(j(plan));
    check(nm + ": absolute_fallback 0", b.report.absolute_fallback === 0, b.report.absolute_fallback);
    check(nm + ": no absolute_fallback warning", fbWarn(b.report).length === 0, fbWarn(b.report));
    check(nm + ": every box within 1 px of the DOM (box_ok)", b.report.box_ok.num === b.report.box_ok.den, b.report.box_ok);
    if (nm === "04_landing_hero@1440" || nm === "06_dashboard@1440") console.log("  info: " + nm + " absolute_fallback=" + b.report.absolute_fallback + ", absolute_fallback warnings=" + fbWarn(b.report).length + ", box_ok " + b.report.box_ok.num + "/" + b.report.box_ok.den + ", warnings " + b.report.warnings.length);
  }

  // ---------- (b) the model must see the old defects (known answer)
  {
    const p06 = j(plans["06_dashboard@1440"]);
    const split = byName(p06, "Charts and activity");
    check("06: the split row carries build.grid", !!(split && split.build.grid), split && split.build);
    delete split.build.grid;
    const b = await buildWithSim(p06);
    check("model: 06 without the grid has absolute_fallback again (FILL splits 50:50)", b.report.absolute_fallback >= 1 && fbWarn(b.report).some((w) => w.dom === split.dom), [b.report.absolute_fallback]);
    const p04 = j(plans["04_landing_hero@1440"]);
    const links = byName(p04, "links");
    links.padding[3] = 0;
    const b4 = await buildWithSim(p04);
    check("model: 04 without the leading margin in padding has absolute_fallback again", b4.report.absolute_fallback >= 1 && fbWarn(b4.report).some((w) => w.dom === links.dom), [b4.report.absolute_fallback]);
  }

  // ---------- (c) 04: margins and centering in the plan
  {
    const p = plans["04_landing_hero@1440"];
    const links = byName(p, "links");
    check("04 links: itemSpacing 32, the first link's margin-left 32 is padding-left (no wrapper)", links.itemSpacing === 32 && JSON.stringify(links.padding) === "[0,0,0,32]" && links.children.length === 5, [links.itemSpacing, links.padding, links.children.length]);
    check("04 links: the padding is marked as margin-derived (build.marginPad)", JSON.stringify(links.build.marginPad) === "[0,0,0,32]", links.build.marginPad);
    const hero = byName(p, "Hero");
    check("04 Hero: block flow is a VERTICAL AL, children centered (counter axis CENTER)", hero.layoutMode === "VERTICAL" && hero.counterAxisAlignItems === "CENTER", [hero.layoutMode, hero.counterAxisAlignItems]);
    check("04 Hero: the smallest margin is the spacing (20), the other margins are padding / wrappers", hero.itemSpacing === 20, hero.itemSpacing);
    const kids = hero.children.map((k) => k.name);
    check("04 Hero: two margin wrappers (h1 +4, preview +44), actions took its +16 as its own padding", kids.filter((n) => / margin$/.test(n)).length === 2 && byName(p, "actions").padding[0] === 16, kids);
    const wr = hero.children.filter((k) => / margin$/.test(k.name)).map((k) => k.padding[0]).sort((a, b) => a - b);
    check("04 Hero: wrapper paddings are the margin differences 4 and 44", JSON.stringify(wr) === "[4,44]", wr);
    check("04: no uneven-margin warning is left", !p.warnings.some((w) => w.code === "uneven-margin"), p.warnings.filter((w) => w.code === "uneven-margin"));
    const actions = byName(p, "actions");
    check("04 actions (btn-primary margin-right 12): spacing 12, buttons in flow, still no fallback (see (a))", actions.itemSpacing === 12 && actions.children.length === 2, [actions.itemSpacing, actions.children.length]);
  }

  // ---------- (c) 06: the GRID row in the plan and on the stub
  {
    const p = plans["06_dashboard@1440"];
    const split = byName(p, "Charts and activity");
    check("06 split: plan says GRID with the measured widths (padding makes 2:1 of grow 724.67 : 387.33 outer) and gap 24", split.build.grid.gap === 24 && JSON.stringify(split.build.grid.cols) === "[724.67,387.33]", split.build.grid);
    const b = await buildWithSim(j(p));
    const root = b.stub.registry.get(b.report.root_id).__d;
    const find = (d, nm) => { if (d.name === nm) return d; for (const c of d.children || []) { const r = find(c.__d, nm); if (r) return r; } return null; };
    const g = find(root, "Charts and activity");
    check("06 stub: layoutMode GRID, 1 row x 2 columns, FLEX tracks, gap 24", g.layoutMode === "GRID" && g.gridRowCount === 1 && g.gridColumnCount === 2 && g.gridColumnGap === 24 && g.gridRowGap === 0 && JSON.stringify(g.gridColumnSizes) === '[{"type":"FLEX","value":724.67},{"type":"FLEX","value":387.33}]', [g.layoutMode, g.gridColumnSizes]);
    check("06 stub: children at (0, 0) and (0, 1), FILL horizontally", g.children.map((c) => JSON.stringify(c.__d.gridPos)).join() === '{"row":0,"col":0},{"row":0,"col":1}' && g.children.every((c) => c.__d.layoutSizingHorizontal === "FILL"), g.children.map((c) => [c.__d.gridPos, c.__d.layoutSizingHorizontal]));
    check("06: no grid warnings, no layout errors", !b.report.warnings.some((w) => /^grid_|layout_error|sizing_error/.test(w.code)), b.report.warnings.map((w) => w.code));
    const nog = await buildWithSim(j(p), { noGrid: true });
    const g2 = find(nog.stub.registry.get(nog.report.root_id).__d, "Charts and activity");
    check("a Figma without GRID: the plain HORIZONTAL row, warning grid_unsupported, the build goes on", g2.layoutMode === "HORIZONTAL" && nog.report.warnings.some((w) => w.code === "grid_unsupported") && nog.report.created === b.report.created, [g2.layoutMode, nog.report.warnings.map((w) => w.code)]);
  }

  // ---------- (c) hand-made trees
  let nid = 0;
  const el = (parent, tag, rect, extra) => Object.assign({
    id: nid++, parent: parent, tag, classes: [], name: null, component: null, variant: null, in_component: false,
    rect: { x: rect[0], y: rect[1], w: rect[2], h: rect[3] }, text: null, display: "block", flex: null, grid: null, padding: [0, 0, 0, 0],
    style: { bg: null, color: "#000000ff", borderColor: null, borderWidth: [0, 0, 0, 0], radius: [0, 0, 0, 0], fontFamily: "Inter", fontSize: 16, fontWeight: 400, lineHeight: 20, opacity: 1, boxShadow: null, bgImage: null, textAlign: "left" },
    declared: {}, tokens: {}, expect_sizing: { h: "HUG", v: "HUG" }, significant: true
  }, extra || {});
  const paint = (n, hex) => { n.style = Object.assign({}, n.style, { bg: hex || "#112233ff" }); return n; };
  const row = (gap, justify, align) => ({ display: "flex", flex: { dir: "row", wrap: false, gap: gap || 0, justify: justify || "normal", align: align || "normal" } });
  const run = (list, vw) => { const tree = { etalon: "t", viewport: { w: vw || 400, h: 300 }, page: { w: vw || 400, h: 300 }, nodes: list }; return j(mctx.htmlMap(tree, {})); };
  const grow = (g) => ({ declared: { flex: String(g) + " 1 0%", "flex-grow": String(g) } });
  {
    // plain padding-free row 2:1 -> exact grow values
    nid = 0;
    const body = el(null, "body", [0, 0, 400, 100], row(10));
    const a = paint(el(0, "div", [0, 0, 260, 100], grow(2)));
    const b = paint(el(0, "div", [270, 0, 130, 100], grow(1)));
    const plan = run([body, a, b]);
    check("grid: padding-free 2:1 row keeps the grow values [2, 1]", JSON.stringify(plan.root.build.grid) === '{"cols":[2,1],"gap":10}', plan.root.build);
    check("grid: the plan stays HORIZONTAL (a Figma without GRID still gets a row) and the children FILL", plan.root.layoutMode === "HORIZONTAL" && plan.root.children.every((k) => k.sizingH === "FILL"), plan.root.children.map((k) => k.sizingH));
    // equal grows: untouched
    nid = 0;
    const body2 = el(null, "body", [0, 0, 400, 100], row(10));
    const e1 = paint(el(0, "div", [0, 0, 195, 100], grow(1))), e2 = paint(el(0, "div", [205, 0, 195, 100], grow(1)));
    check("grid: equal flex-grow stays a plain row (no build.grid)", !run([body2, e1, e2]).root.build.grid);
    // grow mixed with a fixed width: untouched
    nid = 0;
    const body3 = el(null, "body", [0, 0, 400, 100], row(10));
    const f1 = paint(el(0, "div", [0, 0, 100, 100], { declared: { width: "100px" } })), f2 = paint(el(0, "div", [110, 0, 290, 100], grow(2)));
    check("grid: a fixed width mixed with grow stays a plain row", !run([body3, f1, f2]).root.build.grid);
    // three children 3:1:1 on a row with padding on the children: measured widths
    nid = 0;
    const body4 = el(null, "body", [0, 0, 400, 100], row(0));
    const c1 = paint(el(0, "div", [0, 0, 224, 100], Object.assign(grow(3), { padding: [0, 10, 0, 10] }))), c2 = paint(el(0, "div", [224, 0, 88, 100], Object.assign(grow(1), { padding: [0, 10, 0, 10] }))), c3 = paint(el(0, "div", [312, 0, 88, 100], Object.assign(grow(1), { padding: [0, 10, 0, 10] })));
    const p4 = run([body4, c1, c2, c3]);
    check("grid: three children with padding 20 each, grow 3:1:1: css gives 20 + 204, 20 + 68, 20 + 68 of the free 340 -> the plan uses the measured widths [224, 88, 88]", JSON.stringify(p4.root.build.grid) === '{"cols":[224,88,88],"gap":0}', p4.root.build.grid);
    const bad = run([body4, Object.assign({}, c1, { rect: { x: 0, y: 0, w: 240, h: 100 } }), Object.assign({}, c2, { rect: { x: 240, y: 0, w: 80, h: 100 } }), Object.assign({}, c3, { rect: { x: 320, y: 0, w: 80, h: 100 } })]);
    check("grid: widths that css would not produce from the grow values (min-content wins, etc.) stay a plain row", !bad.root.build.grid, bad.root.build.grid);
    // a hugging row never becomes a grid
    nid = 0;
    const body5 = el(null, "body", [0, 0, 400, 100], row(0));
    const h = paint(el(0, "div", [0, 0, 200, 40], { display: "inline-flex", flex: { dir: "row", wrap: false, gap: 10, justify: "normal", align: "normal" } }));
    const h1 = paint(el(1, "div", [0, 0, 130, 40], grow(2))), h2 = paint(el(1, "div", [140, 0, 60, 40], grow(1)));
    check("grid: an inline-flex (hugging) row stays a plain row", !run([body5, h, h1, h2]).root.children[0].build.grid);
  }
  {
    // leading margin: first child margin-left 24 in a MIN row; hugging container with a trailing margin; centered row untouched
    nid = 0;
    const body = el(null, "body", [0, 0, 400, 100], row(0, "flex-start"));
    const a = paint(el(0, "div", [24, 0, 60, 40], { declared: { width: "60px" } })), b = paint(el(0, "div", [96, 0, 60, 40], { declared: { width: "60px" } }));
    const plan = run([body, a, b]);
    check("margin: first child margin-left 24 (MIN row) -> padding-left 24, spacing 12", JSON.stringify(plan.root.padding) === "[0,0,0,24]" && plan.root.itemSpacing === 12, [plan.root.padding, plan.root.itemSpacing]);
    nid = 0;
    const bodyC = el(null, "body", [0, 0, 400, 100], row(0, "center"));
    const a2 = paint(el(0, "div", [150, 0, 40, 40], { declared: { width: "40px" } })), b2 = paint(el(0, "div", [200, 0, 40, 40], { declared: { width: "40px" } }));
    const pc = run([bodyC, a2, b2]);
    check("margin: a centered row: the free space is not a margin, padding untouched", JSON.stringify(pc.root.padding) === "[0,0,0,0]", pc.root.padding);
    nid = 0;
    const bodyH = el(null, "body", [0, 0, 400, 100], { display: "block" });
    const hug = el(0, "div", [0, 0, 130, 40], { display: "inline-flex", flex: { dir: "row", wrap: false, gap: 0, justify: "normal", align: "normal" } });
    const t1 = paint(el(1, "div", [0, 0, 50, 40], { declared: { width: "50px" } })), t2 = paint(el(1, "div", [60, 0, 50, 40], { declared: { width: "50px" } }));
    const ph = run([bodyH, hug, t1, t2]);
    const hp = flat(ph.root).find((k) => k.dom === 1);
    check("margin: a hugging row takes the first child's margin (0), the gap 10 and a trailing margin 20 as padding-right", hp && hp.padding[3] === 0 && hp.itemSpacing === 10 && hp.padding[1] === 20, hp && [hp.padding, hp.itemSpacing]);
  }
  {
    // block flow: margins 24 / 20 / 36 between children, centered children
    nid = 0;
    const body = el(null, "body", [0, 0, 400, 300], { padding: [0, 0, 0, 0] });
    const a = paint(el(0, "div", [150, 0, 100, 40], { display: "inline-block", declared: { width: "100px" } }));
    const b = paint(el(0, "div", [50, 64, 300, 40], { declared: { width: "300px" } }));
    const c = paint(el(0, "div", [50, 124, 300, 40], { declared: { width: "300px" } }));
    const plan = run([body, a, b, c]);
    check("block: gaps 24, 20 -> spacing 20, one wrapper (+4) before the 2nd child, no uneven-margin warning", plan.root.itemSpacing === 20 && plan.root.children.length === 3 && / margin$/.test(plan.root.children[1].name) && plan.root.children[1].padding[0] === 4 && !plan.warnings.some((w) => w.code === "uneven-margin"), [plan.root.itemSpacing, plan.root.children.map((k) => k.name), plan.warnings]);
    check("block: children with margin auto (all centered) -> counterAxisAlignItems CENTER", plan.root.counterAxisAlignItems === "CENTER", plan.root.counterAxisAlignItems);
    const bb = await buildWithSim(plan);
    check("block: the model agrees (no fallback)", bb.report.absolute_fallback === 0, bb.report);
  }

  // ---------- (d) T-176: Figma's font is wider or narrower than the browser's. What hugs one-line texts follows them and stays in the flow.
  {
    const COL = { display: "flex", flex: { dir: "column", wrap: false, gap: 8, justify: "normal", align: "normal" } };
    const at = (k, s) => { k.style = Object.assign({}, k.style, s); return k; };
    const txt = (parent, s, x, y, w) => el(parent, "#text", [x, y, w, 20], { display: "text", text: s });
    const pill = (parent, x, y, w, h, extra) => paint(el(parent, "div", [x, y, w, h], Object.assign({ padding: [6, 14, 6, 14] }, extra, { declared: Object.assign({ "align-self": "flex-start" }, extra && extra.declared) })));
    // dw: how much wider every one-line text is in Figma
    const build = async (list, dw, tweak) => {
      const plan = run(list), nat = {};
      if (tweak) tweak(plan);
      list.forEach((n) => { if (n.tag === "#text") nat[n.text] = n.rect.w + dw; });
      const stub = createHtmlStub();
      stub.hooks.textWidth = (d) => nat[d.characters] || d.width;
      stub.hooks.box = createAlSim().hook(stub, {});
      const ctx = vm.createContext({ figma: stub.figma, console });
      ["html-img.js", "html-font.js", "html-build.js"].forEach((f) => vm.runInContext(src(f), ctx));
      const report = j(await ctx.htmlBuild(plan, { x: 0, y: 0 }));
      const nodes = {}; // by plan name (texts by their characters)
      (function walk(n) { nodes[n.name] = { d: n.__d, b: n.absoluteBoundingBox }; (n.children || []).forEach(walk); })(stub.registry.get(report.root_id));
      return { plan, report, nodes };
    };
    const near = (a, b) => Math.abs(a - b) <= 0.6;
    for (const dw of [10, -10]) {
      const t = "(" + (dw > 0 ? "+" : "") + dw + " px) ";
      nid = 0;
      let list = [el(null, "body", [0, 0, 400, 300], COL), pill(0, 0, 0, 150, 32, Object.assign(row(6, "normal", "center"), { name: "icon pill" })), el(1, "svg", [14, 8, 16, 16], { svg: "<svg/>", declared: { width: "16px", height: "16px" } }), txt(1, "Fresh label", 36, 6, 100)];
      let r = await build(list, dw);
      check("pill " + t + "icon and text: the frame follows the text", near(r.nodes["icon pill"].b.width, 150 + dw) && r.nodes["icon pill"].d.layoutSizingHorizontal === "HUG" && r.report.absolute_fallback === 0, [r.nodes["icon pill"].b, r.report.absolute_fallback]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300], COL), pill(0, 0, 0, 174, 32, Object.assign(row(6), { name: "two" })), el(1, "span", [14, 6, 80, 20]), txt(2, "First part", 14, 6, 80), el(1, "span", [100, 6, 60, 20]), txt(4, "Second part", 100, 6, 60)];
      r = await build(list, dw);
      check("pill " + t + "two texts: both in the flow, the frame follows both", near(r.nodes.two.b.width, 174 + 2 * dw) && r.nodes["Second part"].d.layoutPositioning === "AUTO" && near(r.nodes["Second part"].b.x, 100 + dw) && r.report.absolute_fallback === 0, [r.nodes.two.b, r.nodes["Second part"].b]);
      r = await build(list, dw, (p) => { flat(p.root).find((k) => k.name === "two").itemSpacing += 30; flat(p.root).find((k) => k.name === "two").padding[1] -= 30; });
      check("pill " + t + "a real miss still falls back, and the frame keeps its size (a hugging frame without a flow would collapse)", r.report.absolute_fallback === 1 && near(r.nodes.two.b.width, 174) && near(r.nodes.two.b.height, 32), [r.report.absolute_fallback, r.nodes.two.b]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300], COL), pill(0, 0, 0, 220, 32, Object.assign(row(0, "center"), { name: "min", declared: { "min-width": "220px" } })), txt(1, "Ok", 100, 6, 20)];
      r = await build(list, dw);
      check("pill " + t + "min-width: the frame keeps the browser width, the text stays centered", near(r.nodes.min.b.width, 220) && near(r.nodes.Ok.b.x + r.nodes.Ok.b.width / 2, 110) && r.report.absolute_fallback === 0, [r.nodes.min.b, r.nodes.Ok.b]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300], COL), at(pill(0, 0, 0, 132, 36, { name: "outline" }), { borderColor: "#112233ff", borderWidth: [2, 2, 2, 2] }), txt(1, "Outline", 16, 8, 100)];
      r = await build(list, dw);
      check("pill " + t + "with a 2 px border: padding and border kept", near(r.nodes.outline.b.width, 132 + dw) && near(r.nodes.Outline.b.x, 16), [r.nodes.outline.b, r.nodes.Outline.b]);

      for (const [just, x0, start] of [["normal", 0, 0], ["center", 96, 96 - dw], ["space-between", 0, 0]]) {
        nid = 0;
        const x1 = just === "space-between" ? 300 : x0 + 108;
        list = [el(null, "body", [0, 0, 400, 300], row(8, just)), pill(0, x0, 0, 100, 32, { name: "a" }), txt(1, "Tag one", x0 + 14, 6, 72), pill(0, x1, 0, 100, 32, { name: "b" }), txt(3, "Tag two", x1 + 14, 6, 72)];
        r = await build(list, dw);
        const a = r.nodes.a.b, b = r.nodes.b.b, right = just === "space-between" ? near(b.x + b.width, 400) : near(b.x - a.x - a.width, 8);
        check("pill row " + t + just + ": pushed along, not frozen in ABSOLUTE", r.report.absolute_fallback === 0 && near(a.x, start) && near(a.width, 100 + dw) && right && r.nodes.b.d.layoutPositioning === "AUTO", [r.report.absolute_fallback, a, b]);
      }
      r = await build(list, dw, (p) => { p.root.primaryAxisAlignItems = "MIN"; });
      check("pill row " + t + "a real miss (wrong justify) falls back, the pills still hug", r.report.absolute_fallback === 1 && near(r.nodes.b.b.x, 300) && near(r.nodes.b.b.width, 100 + dw), [r.report.absolute_fallback, r.nodes.b.b]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300], row(8)), pill(0, 0, 0, 100, 32, { name: "a" }), txt(1, "Tag one", 14, 6, 72), paint(el(0, "div", [108, 0, 184, 32], Object.assign(grow(1), { name: "bar" }))), pill(0, 300, 0, 100, 32, { name: "b" }), txt(4, "Tag two", 314, 6, 72)];
      r = await build(list, dw);
      check("pill row " + t + "with a flex: 1 child: it takes the difference, the row stays in the flow", r.report.absolute_fallback === 0 && near(r.nodes.bar.b.width, 184 - 2 * dw) && near(r.nodes.b.b.x + r.nodes.b.b.width, 400), [r.report.absolute_fallback, r.nodes.bar.b, r.nodes.b.b]);

      nid = 0;
      const inner = Object.assign(row(8), { name: "tags", declared: { "align-self": "flex-start" } });
      list = [el(null, "body", [0, 0, 400, 300], COL), el(0, "div", [0, 0, 208, 32], inner), pill(1, 0, 0, 100, 32, { name: "a" }), txt(2, "Tag one", 14, 6, 72), pill(1, 108, 0, 100, 32, { name: "b" }), txt(4, "Tag two", 122, 6, 72)];
      r = await build(list, dw);
      check("pill row " + t + "that hugs its pills follows them too", near(r.nodes.tags.b.width, 208 + 2 * dw) && r.report.absolute_fallback === 0, r.nodes.tags.b);

      nid = 0;
      const mid = { display: "flex", flex: { dir: "column", wrap: false, gap: 8, justify: "normal", align: "center" } };
      list = [el(null, "body", [0, 0, 400, 300], mid), pill(0, 150, 0, 100, 32, { name: "a", declared: { "align-self": "auto" } }), txt(1, "Tag one", 164, 6, 72), paint(el(0, "div", [100, 40, 200, 20], { name: "bar", declared: { width: "200px", height: "20px" } }))];
      r = await build(list, dw);
      check("pill " + t + "in a centered column grows to both sides", near(r.nodes.a.b.x, 150 - dw / 2) && r.report.absolute_fallback === 0, [r.nodes.a.b, r.report.absolute_fallback]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300]), el(0, "p", [0, 0, 400, 20]), txt(1, "Card text", 0, 0, 70), pill(0, 292, 8, 100, 32, { name: "corner", position: "absolute", declared: { right: "8px", top: "8px" } }), txt(3, "Hot", 306, 14, 72)];
      r = await build(list, dw);
      check("pill " + t + "absolute badge with right: 8px follows its text and keeps the right edge", near(r.nodes.corner.b.width, 100 + dw) && near(r.nodes.corner.b.x + r.nodes.corner.b.width, 392), r.nodes.corner.b);

      nid = 0;
      const c = (k) => at(k, { textAlign: "center" });
      list = [el(null, "body", [0, 0, 400, 300], COL), c(paint(el(0, "div", [0, 0, 400, 32], { name: "wide", padding: [6, 14, 6, 14] }))), c(txt(1, "Continue", 160, 6, 80))];
      r = await build(list, dw);
      check("pill " + t + "stretched by its parent, text-align center: full width, one line, centered", near(r.nodes.wide.b.width, 400) && near(r.nodes.Continue.b.height, 20) && near(r.nodes.Continue.b.x + r.nodes.Continue.b.width / 2, 200) && r.report.text_wrapped === 0, [r.nodes.wide.b, r.nodes.Continue.b]);

      nid = 0;
      list = [el(null, "body", [0, 0, 400, 300]), c(el(0, "h1", [0, 0, 400, 40])), c(txt(1, "Upper line", 100, 0, 200)), el(1, "br", [300, 0, 0, 20], { display: "inline" }), c(txt(1, "Lower", 150, 20, 100))];
      r = await build(list, dw);
      check("text-align center, lines split by <br> " + t + ": every line centered, no fallback", ["Upper line", "Lower"].every((k) => near(r.nodes[k].b.x + r.nodes[k].b.width / 2, 200)) && r.report.absolute_fallback === 0, [r.nodes["Upper line"].b, r.nodes.Lower.b, r.report.absolute_fallback]);
    }
  }
  // ---------- (d) T-117: margins across the axis, in wrapping rows and in space-between rows, built and laid out by the model
  {
    const flexN = (o) => ({ display: "flex", flex: Object.assign({ dir: "row", wrap: false, gap: 0, justify: "normal", align: "flex-start" }, o) });
    const box = (parent, rect, margin, extra) => paint(el(parent, "div", rect, Object.assign({ declared: { width: rect[2] + "px", height: rect[3] + "px" } }, margin ? { margin } : {}, extra || {})));
    const build = async (list) => {
      const plan = run(list);
      const stub = createHtmlStub();
      const ctx = vm.createContext({ figma: stub.figma, console });
      ["html-img.js", "html-font.js", "html-build.js"].forEach((f) => vm.runInContext(src(f), ctx));
      stub.hooks.box = createAlSim().hook(stub, { wrapBox: "pack" });
      const report = j(await ctx.htmlBuild(j(plan), { x: 0, y: 0 }));
      return { plan, report, ok: report.absolute_fallback === 0 && fbWarn(report).length === 0 && report.box_ok.num === report.box_ok.den };
    };
    const say = (b) => [b.report.absolute_fallback, b.report.box_ok, b.plan.root.padding, b.plan.root.itemSpacing, b.plan.warnings.map((w) => w.code)];
    const wrappers = (b) => flat(b.plan.root).filter((p) => / margin$/.test(p.name)).length;
    const body = (flex, w, h) => { nid = 0; return el(null, "body", [0, 0, w || 400, h || 300], flexN(flex)); }; // the page is 400x300

    let b = await build([body({ gap: 10 }), box(0, [0, 0, 60, 40]), box(0, [70, 12, 60, 40], [12, 0, 0, 0])]);
    check("cross: margin-top on one child -> a wrapper with padding-top, no fallback", b.ok && wrappers(b) === 1 && b.plan.root.children[1].padding[0] === 12, say(b));
    b = await build([body({ gap: 10 }), box(0, [0, 8, 60, 40], [8, 0, 8, 0]), box(0, [70, 8, 60, 20], [8, 0, 8, 0])]);
    check("cross: the same margin on every child -> the container's padding, no wrappers", b.ok && wrappers(b) === 0 && b.plan.root.padding[0] === 8 && b.plan.root.padding[2] === 8, say(b));
    b = await build([body({ gap: 10, align: "flex-end" }), box(0, [0, 260, 60, 40]), box(0, [70, 250, 60, 40], [0, 0, 10, 0])]);
    check("cross: margin-bottom in a row aligned to the end", b.ok && wrappers(b) === 1 && b.plan.root.children[1].padding[2] === 10, say(b));
    b = await build([body({ gap: 10 }), box(0, [0, 0, 60, 40]), box(0, [70, 0, 60, 40], [0, 0, 16, 0])]);
    check("cross: a trailing margin that moves nothing needs no wrapper", b.ok && wrappers(b) === 0, say(b));
    b = await build([body({ gap: 10, align: "stretch" }), box(0, [0, 0, 60, 300], null, { declared: { width: "60px" } }), box(0, [70, 20, 60, 250], [20, 0, 30, 0], { declared: { width: "60px" } })]);
    check("cross: a stretched child between its margins", b.ok && b.plan.root.children[1].sizingV === "FILL" && b.plan.root.children[1].children[0].sizingV === "FILL", say(b));
    b = await build([body({ dir: "column", align: "normal" }), box(0, [0, 0, 400, 40], null, { declared: { height: "40px" } }), box(0, [100, 40, 200, 40], [0, 100, 0, 100])]);
    check("cross: margin 0 auto in a column -> centered, no wrapper", b.ok && wrappers(b) === 0 && b.plan.root.counterAxisAlignItems === "CENTER", say(b));
    const hug = () => paint(el(0, "div", [0, 0, 60, 60], Object.assign({ declared: {} }, flexN({}))), "#eeeeeeff");
    b = await build([body({}), hug(), box(1, [0, 10, 60, 40], [10, 0, 10, 0])]);
    check("cross: a hugging container keeps the margins as padding", b.ok && JSON.stringify(b.plan.root.children[0].padding) === "[10,0,10,0]", say(b));
    b = await build([body({ gap: 10 }), box(0, [0, 0, 60, 40]), box(0, [90, 15, 60, 40], [15, 0, 0, 20]), box(0, [160, 0, 60, 40])]);
    check("cross and main margins of one child end up in one wrapper", b.ok && wrappers(b) === 1 && JSON.stringify(b.plan.root.children[1].padding) === "[15,0,0,20]", say(b));

    // chips: margin 0 8px 8px 0, three rows of a 210 px container
    const chips = [[0, 0], [68, 0], [136, 0], [0, 38], [68, 38], [136, 38], [0, 76]].map(([x, y]) => [x, y, 60, 30]);
    const wrapRow = (gap) => el(0, "div", [0, 0, 210, 114], Object.assign(flexN({ wrap: true, gap }), { declared: { width: "210px" } }));
    b = await build([body({}), wrapRow(0)].concat(chips.map((r) => box(1, r, [0, 8, 8, 0]))));
    check("wrap: equal margins become the spacing of the rows and the padding at the end", b.ok && wrappers(b) === 0 && b.plan.root.children[0].itemSpacing === 8 && b.plan.root.children[0].counterAxisSpacing === 8 && JSON.stringify(b.plan.root.children[0].padding) === "[0,8,8,0]", say(b));
    b = await build([body({}), wrapRow(10), box(1, [0, 0, 60, 30]), box(1, [90, 6, 60, 30], [6, 0, 0, 20]), box(1, [0, 46, 100, 30])]);
    check("wrap: one child with its own margins gets a wrapper", b.ok && wrappers(b) === 1 && b.plan.root.children[0].itemSpacing === 10, say(b));

    b = await build([body({ justify: "space-between" }), box(0, [20, 0, 60, 40], [0, 0, 0, 20]), box(0, [330, 0, 60, 40], [0, 10, 0, 0])]);
    check("space-between: outer margins of the first and the last child -> padding", b.ok && wrappers(b) === 0 && b.plan.root.padding[3] === 20 && b.plan.root.padding[1] === 10, say(b));
    b = await build([body({ justify: "space-between" }), box(0, [0, 0, 60, 40]), box(0, [200, 0, 60, 40], [0, 0, 0, 60]), box(0, [340, 0, 60, 40])]);
    check("space-between: an inner margin shifts the middle child", b.ok && wrappers(b) === 1 && b.plan.root.children[1].padding[3] === 60, say(b));
    b = await build([body({ justify: "space-between" }), box(0, [0, 0, 60, 40], [0, 30, 0, 0]), box(0, [340, 0, 60, 40])]);
    check("space-between: with two children the margin between them moves nothing", b.ok && wrappers(b) === 0, say(b));

    b = await build([body({ gap: 10 }), box(0, [0, 0, 60, 40]), box(0, [70, 0, 60, 40], [-10, 0, 0, 0])]);
    check("a negative margin is left to the position check, as before", wrappers(b) === 0, say(b));
    const faded = box(0, [90, 0, 60, 40], [0, 0, 0, 20]); faded.style.opacity = 0.5;
    b = await build([body({ gap: 10 }), box(0, [0, 0, 60, 40]), faded, box(0, [160, 0, 60, 40])]);
    const fw = b.plan.root.children[1];
    check("the wrapper of a translucent child is opaque: opacity counts once", fw.opacity === 1 && fw.children[0].opacity === 0.5, [fw.opacity, fw.children.map((k) => k.opacity)]);
  }
  console.log(failures ? "FAILURES: " + failures + " of " + checks : "ALL PASS (" + checks + " checks passed)");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.log("  FAIL harness crashed -> " + (e && e.stack)); console.log("FAILURES: crash"); process.exit(1); });
