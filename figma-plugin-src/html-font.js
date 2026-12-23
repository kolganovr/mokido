// figma_html: fonts of the plan (T-148) and widths that follow them (T-176). Part of the plugin bundle, used by html-build.js and html-ds.js.
// Families spell the same weight differently ("Semi Bold", "SemiBold", "Demi Bold"), so a style that does not load by its CSS name
// is looked up among the styles Figma really has for the family (no such weight: the nearest one); a missing family falls back to Inter of the same weight.
const HTML_BUILD_FALLBACK_FONT = { family: "Inter", style: "Regular" };
const HTML_BUILD_WEIGHTS = { 100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black" };

// ---------- fonts ----------
// A number is a css weight (1..1000, variable fonts too): the nearest hundred, 950 is Black.
function htmlBuildStyleName(s) { return typeof s === "number" || /^\d+$/.test(String(s)) ? HTML_BUILD_WEIGHTS[Math.min(900, Math.max(100, Math.round(s / 100) * 100))] : s || "Regular"; }
function htmlBuildCollectFonts(p, keys) {
  if (p.type === "TEXT" && p.text) {
    const fam = p.text.fontFamily || "Inter";
    keys.set(fam + "|" + htmlBuildStyleName(p.text.fontStyle), { family: fam, style: htmlBuildStyleName(p.text.fontStyle), dom: p });
    for (const r of p.text.ranges || []) if (r.fontStyle) keys.set(fam + "|" + htmlBuildStyleName(r.fontStyle), { family: fam, style: htmlBuildStyleName(r.fontStyle), dom: p });
  }
  for (const c of p.children || []) htmlBuildCollectFonts(c, keys);
}
function htmlBuildLoadOne(font) {
  return typeof loadFontOnce === "function" ? loadFontOnce(font) : figma.loadFontAsync(font);
}
// "Semi Bold", "SemiBold", "Demi-Bold" -> "semibold": one key per weight, italic kept.
function htmlBuildStyleKey(style) {
  const k = String(style || "Regular").toLowerCase().replace(/[\s_-]+/g, "");
  const italic = /(italic|oblique)$/.test(k), w = k.replace(/(italic|oblique)$/, "") || "regular";
  const same = { normal: "regular", book: "regular", roman: "regular", demibold: "semibold", demi: "semibold", ultrabold: "extrabold", heavy: "black", ultralight: "extralight", hairline: "thin" };
  return (same[w] || w) + (italic ? "italic" : "");
}
// The styles Figma has per family, asked once and only when some font did not load.
async function htmlBuildFontIndex() {
  const idx = new Map();
  try {
    for (const f of await figma.listAvailableFontsAsync()) {
      const n = f.fontName, fam = n.family.toLowerCase();
      if (!idx.has(fam)) idx.set(fam, []);
      idx.get(fam).push(n);
    }
  } catch (e) { /* no list: straight to Inter */ }
  return idx;
}
// Styles of the family to try, best first: the same spelling, a synonym, then the nearest weights in the css font-matching order
// (400 / 500 try each other first, lighter goes down, bolder goes up). Slant is never changed.
function htmlBuildFontPicks(own, style) {
  const flat = (s) => s.toLowerCase().replace(/[\s_-]+/g, "");
  const weight = {};
  for (const w of Object.keys(HTML_BUILD_WEIGHTS)) weight[htmlBuildStyleKey(HTML_BUILD_WEIGHTS[w])] = +w;
  const parse = (s) => { const k = htmlBuildStyleKey(s), it = /italic$/.test(k); return { it, w: weight[it ? k.replace(/italic$/, "") : k] }; };
  const want = parse(style), key = htmlBuildStyleKey(style);
  const rank = (n) => {
    if (flat(n.style) === flat(style)) return 0;
    if (htmlBuildStyleKey(n.style) === key) return 1;
    const h = parse(n.style);
    if (!want.w || !h.w || h.it !== want.it) return Infinity;
    if (want.w === 400 && h.w === 500 || want.w === 500 && h.w === 400) return 2;
    const d = h.w - want.w, first = want.w > 500 ? d > 0 : d < 0;
    return (first ? 1000 : 2000) + Math.abs(d);
  };
  return own.map((n) => ({ n, r: rank(n) })).filter((x) => x.r < Infinity).sort((a, b) => a.r - b.r);
}
async function htmlBuildResolveFont(f, ctx) {
  const tryLoad = async (font) => { try { await htmlBuildLoadOne(font); return font; } catch (e) { return null; } };
  const exact = await tryLoad({ family: f.family, style: f.style });
  if (exact) return exact;
  if (!ctx.fontIndexJob) ctx.fontIndexJob = htmlBuildFontIndex();
  let hit = null;
  for (const x of htmlBuildFontPicks((await ctx.fontIndexJob).get(f.family.toLowerCase()) || [], f.style)) {
    hit = await tryLoad({ family: x.n.family, style: x.n.style });
    if (hit && x.r < 2) return hit;
    if (hit) break;
  }
  const fb = HTML_BUILD_FALLBACK_FONT;
  if (!hit) hit = (f.style !== fb.style && await tryLoad({ family: fb.family, style: f.style })) || fb;
  htmlBuildWarn(ctx, f.dom, "font_fallback", f.family + " " + f.style + " not available, " + hit.family + " " + hit.style + " used");
  return hit;
}
// One batch before any node is created. Inter Regular is always loaded: it is the last resort.
async function htmlBuildLoadFonts(root, ctx) {
  const keys = new Map();
  htmlBuildCollectFonts(root, keys);
  ctx.fonts = new Map();
  const fb = HTML_BUILD_FALLBACK_FONT;
  if (!keys.has(fb.family + "|" + fb.style)) keys.set(fb.family + "|" + fb.style, { family: fb.family, style: fb.style, dom: null });
  await Promise.all([...keys.entries()].map(async ([key, f]) => { ctx.fonts.set(key, await htmlBuildResolveFont(f, ctx)); }));
}
function htmlBuildFont(ctx, family, style) {
  return ctx.fonts.get((family || "Inter") + "|" + htmlBuildStyleName(style)) || HTML_BUILD_FALLBACK_FONT;
}

// ---------- widths that follow the font (T-176) ----------
// The browser often measures with a substitute font, so a one-line text comes out wider or narrower in Figma. What hugs such texts has to
// follow them: a frozen browser width lets the text stick out, and the neighbours are only pushed along, not misplaced.
function htmlBuildDW(e) { const b = htmlBuildBox(e); return b ? b.width - e.p.w : 0; }
function htmlBuildFontDriven(e) {
  if (e.p.type !== "TEXT") return htmlBuildHugsLine(e);
  try { return htmlBuildLines(e.p) === 1 && !(e.p.text && e.p.text.maxLines) && e.n.layoutSizingHorizontal === "HUG"; } catch (x) { return false; }
}
// A pill, badge, button or a row of them: a hugging frame of one-line texts, right-sized children (an icon) and other such frames, whose
// own difference is what the texts account for. Anything else (a border, min-width) is the frame's own miss: the usual fix.
function htmlBuildHugsLine(e) {
  const p = e.p;
  if (!e.par || e.inst || p.type !== "FRAME" || p.sizingH !== "HUG" || !e.kids.length || p.layoutWrap === "WRAP" || (p.layoutMode !== "HORIZONTAL" && p.layoutMode !== "VERTICAL")) return false;
  if (!e.kids.every((k) => k.p.positioning !== "ABSOLUTE" && k.n.layoutPositioning !== "ABSOLUTE" && (Math.abs(htmlBuildDW(k)) <= HTML_BUILD_TOL || htmlBuildFontDriven(k)))) return false;
  const now = e.kids.map((k) => k.p.w + htmlBuildDW(k)), was = e.kids.map((k) => k.p.w);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const text = p.layoutMode === "HORIZONTAL" ? sum(now) - sum(was) : Math.max(...now) - Math.max(...was), own = htmlBuildDW(e);
  return Math.abs(text) > 0.5 && (Math.abs(own - text) <= HTML_BUILD_TOL || (own > 0 && own < text));
}
// Is a child of the flow misplaced for a reason other than the widths of the texts? dPos minus the push along the row and the pull of the
// alignment (a centered child grows to both sides).
function htmlBuildMisplaced(e, flow) {
  if (!flow.some((k) => k.dPos > HTML_BUILD_TOL)) return false;
  const p = e.p, pb = htmlBuildBox(e);
  if (!pb || p.layoutWrap === "WRAP" || e.n.layoutMode === "GRID") return true;
  const horiz = p.layoutMode === "HORIZONTAL", part = { CENTER: 0.5, MAX: 1 };
  const sum = (a) => a.reduce((x, y) => x + y, 0), fill = (k) => k.n.layoutSizingHorizontal === "FILL", fills = flow.filter(fill).length;
  const own = pb.width - p.w, grow = flow.map((k) => (!fill(k) && htmlBuildFontDriven(k) ? htmlBuildDW(k) : 0));
  if (fills) { const share = horiz ? (own - sum(grow)) / fills : own; flow.forEach((k, i) => { if (fill(k)) grow[i] = share; }); }
  const free = own - sum(grow), spread = p.primaryAxisAlignItems === "SPACE_BETWEEN" && flow.length > 1 ? free / (flow.length - 1) : 0;
  let push = free * (part[p.primaryAxisAlignItems] || 0);
  return flow.some((k, i) => {
    const b = htmlBuildBox(k);
    const dx = horiz ? push : (own - grow[i]) * (part[p.counterAxisAlignItems] || 0);
    push += grow[i] + spread;
    return !!b && Math.max(Math.abs(b.x - pb.x - (k.p.x - p.x) - dx), Math.abs(b.y - pb.y - (k.p.y - p.y))) > HTML_BUILD_TOL;
  });
}
