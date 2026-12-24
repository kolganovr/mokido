// html-margin.js: css margins of flex children and of block-flow children. A part of the plugin scope (no import/export),
// called from htmlMapNode / htmlMapFlow; works on the plan only (pure).
// T-105 / T-134: margins of flex children and of block-flow children (ADR-004 p. 3). The gap between neighbours = css gap + margins. The smallest
// gap is the container's itemSpacing (equal margins end up there); a bigger one is a margin on that child: padding of the child if it is an
// unpainted Auto Layout frame, otherwise a wrapper frame with a warning. Main axis only; the other axis, wrap and space-between: htmlMarginBox.
// T-134: the margin before the first child and after the last one go to the container's padding (leading: container aligned to the start
// or hugging; trailing: aligned to the end or hugging, because otherwise the free space is not a margin).
// o: { row, edges (leading / trailing margin too: flex only), gap (css gap of a flex container; null for block flow: the smallest gap wins), hug }
// padding that came from a margin, not from css padding (side 0..3 = top, right, bottom, left): build.marginPad, for the measure and for token binding
function htmlMapMarginPad(p, side, v) {
  p.build.marginPad = p.build.marginPad || [0, 0, 0, 0];
  p.build.marginPad[side] = htmlMapR2(p.build.marginPad[side] + v);
}
function htmlMapMargins(c, n, P, flow, kids, o) {
  const row = o.row, side = row ? 3 : 0, far = row ? 1 : 2;
  const pos = (k) => (row ? k.x : k.y), len = (k) => (row ? k.w : k.h);
  const snap = (v) => (Math.abs(v - Math.round(v)) <= 0.05 ? Math.round(v) : htmlMapR2(v));
  const gaps = flow.slice(1).map((k, i) => pos(k) - (pos(flow[i]) + len(flow[i])));
  if (gaps.some((g) => g < -0.5)) return;
  if (gaps.length) {
    let lo = Math.min.apply(null, gaps);
    if (o.gap !== null && Math.max.apply(null, gaps) - lo > 1 && o.gap <= lo + 0.5) lo = o.gap; // unequal: the css gap stays the spacing, margins go to the children
    P.itemSpacing = snap(lo);
    flow.slice(1).forEach((k, i) => {
      const extra = htmlMapR2(gaps[i] - lo);
      if (extra <= 1) return;
      const bare = k.type === "FRAME" && k.layoutMode !== "NONE" && !k.fills.length && !k.strokes.length && !k.effects.length;
      if (bare) {
        k.padding[side] = htmlMapR2(k.padding[side] + extra);
        htmlMapMarginPad(k, side, extra);
        if (row) { k.x = htmlMapR2(k.x - extra); k.w = htmlMapR2(k.w + extra); } else { k.y = htmlMapR2(k.y - extra); k.h = htmlMapR2(k.h + extra); }
        return;
      }
      htmlMarginWrap(c, k, kids, row ? [0, 0, 0, extra] : [extra, 0, 0, 0], row);
    });
  }
  if (!o.edges) return; // block flow keeps its own edge rules (htmlMapFlow)
  const bw = (n.style && n.style.borderWidth) || [0, 0, 0, 0];
  const first = flow[0], last = flow[flow.length - 1], pa = P.primaryAxisAlignItems;
  const lead = htmlMapR2(pos(first) - ((row ? P.x : P.y) + bw[side] + P.padding[side]));
  const trail = htmlMapR2(((row ? P.x + P.w : P.y + P.h) - bw[far] - P.padding[far]) - (pos(last) + len(last)));
  if (lead > 1 && (o.hug || pa === "MIN")) { P.padding[side] = snap(P.padding[side] + lead); htmlMapMarginPad(P, side, lead); }
  if (trail > 1 && (o.hug || pa === "MAX")) { P.padding[far] = snap(P.padding[far] + trail); htmlMapMarginPad(P, far, trail); }
}

// the child in a frame of its own whose padding is the margin m [top, right, bottom, left]
function htmlMarginWrap(c, k, kids, m, row) {
  const w = htmlMapBase(c, k._n, "FRAME");
  w.dom = null; w.id = k.id + "m"; w.name = k.name + " margin"; w.opacity = 1;
  w.x = k.x; w.y = k.y; w.w = k.w; w.h = k.h;
  w.layoutMode = row ? "HORIZONTAL" : "VERTICAL";
  w.sizingH = k.sizingH; w.sizingV = k.sizingV; w.children = [k];
  htmlMarginGrow(w, m);
  kids[kids.indexOf(k)] = w;
  c.stats.frames++; c.stats.auto_layout++;
  c.warn.push({ dom: k.dom, code: "margin-wrapper", msg: "margin " + m.filter((v) => v > 0).join(" ") + " px around this node needs a wrapper layer" });
  return w;
}
function htmlMarginGrow(p, m) { // the frame grows outwards by m, its content stays in place
  m.forEach((v, side) => { if (v) { p.padding[side] = htmlMapR2(p.padding[side] + v); htmlMapMarginPad(p, side, v); } });
  p.x = htmlMapR2(p.x - m[3]); p.y = htmlMapR2(p.y - m[0]);
  p.w = htmlMapR2(p.w + m[1] + m[3]); p.h = htmlMapR2(p.h + m[0] + m[2]);
}

// T-117: computed margins of flex children (walker: node.margin) that spacing between neighbours cannot express: across the axis, and on both
// axes in a wrapping or space-between container. What all children share goes to the container's padding (and to the spacing of a wrapping one),
// the rest is padding of the child or a wrapper. Runs before htmlMapMargins. Returns the flow with the wrappers in place.
// hugs: the container's cross size follows its content; fixed: it surely does not (then equal auto margins may become CENTER).
function htmlMarginBox(c, n, P, flow, kids, hugs, fixed) {
  const mg = flow.map((k) => ((k._mg !== undefined ? k._mg : k._n.margin) || [0, 0, 0, 0]).slice());
  if (!mg.some((m) => m.some((v) => v)) || mg.some((m) => m.some((v) => v < 0))) return flow; // negative: an overlap, not a padding
  const row = n.flex.dir === "row", wrap = n.flex.wrap;
  const between = !wrap && flow.length > 1 && n.flex.justify === "space-between";
  const lead = row ? 3 : 0, trail = row ? 1 : 2, cl = row ? 0 : 3, ct = row ? 2 : 1;
  const len = (k) => (row ? k.h : k.w), fill = (k) => (row ? k.sizingV : k.sizingH) === "FILL";
  const bw = (n.style && n.style.borderWidth) || [0, 0, 0, 0];
  const inner = len(P) - bw[cl] - bw[ct] - P.padding[cl] - P.padding[ct];
  const zero = (a, b) => mg.forEach((m) => { m[a] = 0; m[b] = 0; });
  const pad = (side, v) => { if (v) { P.padding[side] = htmlMapR2(P.padding[side] + v); htmlMapMarginPad(P, side, v); } };
  const shared = (side) => { const v = Math.min.apply(null, mg.map((m) => m[side])); mg.forEach((m) => { m[side] = htmlMapR2(m[side] - v); }); pad(side, v); return v; };
  if (P.counterAxisAlignItems === "BASELINE") zero(cl, ct); // the baseline of a wrapper is not the child's
  if (!wrap && !hugs) {
    // margin auto on both sides: the used values are equal and fill the container
    const centered = (k, i) => mg[i][cl] > 1 && Math.abs(mg[i][cl] - mg[i][ct]) <= 1 && Math.abs(len(k) + mg[i][cl] + mg[i][ct] - inner) <= 1;
    if (fixed && flow.some(centered) && flow.every((k, i) => centered(k, i) || (!mg[i][cl] && !mg[i][ct] && Math.abs(len(k) - inner) <= 1))) {
      P.counterAxisAlignItems = "CENTER"; zero(cl, ct);
    }
  }
  shared(cl); shared(ct);
  if (!wrap) flow.forEach((k, i) => { // a margin on the free side moves nothing, unless it stretches a hugging container
    if (fill(k) || P.counterAxisAlignItems === "CENTER") return;
    const free = P.counterAxisAlignItems === "MAX" ? cl : ct;
    if (!hugs || len(k) + mg[i][cl] + mg[i][ct] < inner - 1) mg[i][free] = 0;
  });
  if (wrap) P.itemSpacing = htmlMapR2(P.itemSpacing + shared(lead) + shared(trail));
  else if (between) {
    const last = mg.length - 1;
    pad(lead, mg[0][lead]); pad(trail, mg[last][trail]);
    const inside = mg.slice(1).map((m, i) => htmlMapR2(mg[i][trail] + m[lead])), lo = Math.min.apply(null, inside);
    zero(lead, trail);
    inside.forEach((v, i) => { mg[i + 1][lead] = htmlMapR2(v - lo); }); // equal ones only take from the free space
  } else zero(lead, trail); // htmlMapMargins reads them from the boxes
  return flow.map((k, i) => {
    const m = mg[i].map((v) => (v > 1 ? v : 0));
    if (!m.some((v) => v)) return k;
    if (!(k.type === "FRAME" && k.layoutMode !== "NONE" && !k.fills.length && !k.strokes.length && !k.effects.length)) return htmlMarginWrap(c, k, kids, m, row);
    htmlMarginGrow(k, m);
    return k;
  });
}
