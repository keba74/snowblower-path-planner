// Spine-and-ribs coverage planner for a tracked snowblower.
// All geometry in local metres (x east, y north). Angles in radians.
const Planner = (() => {
  const IN = 0.0254, FT = 0.3048;
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, s) => [a[0] * s, a[1] * s];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const len = a => Math.hypot(a[0], a[1]);
  const dir = ang => [Math.cos(ang), Math.sin(ang)];
  const left = v => [-v[1], v[0]];

  function pip(p, poly) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) &&
          p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
    }
    return c;
  }
  function inside(p, A) {
    if (!pip(p, A.outer)) return false;
    for (const h of A.holes) if (pip(p, h)) return false;
    return true;
  }
  // First boundary crossing of the ray p + t*d (d unit).
  function rayHit(p, d, A) {
    let best = { t: Infinity };
    const test = (poly, kind, hi) => {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        const e = sub(b, a), den = cross(d, e);
        if (Math.abs(den) < 1e-12) continue;
        const w = sub(a, p), t = cross(w, e) / den, u = cross(w, d) / den;
        if (t > 1e-7 && u >= 0 && u <= 1 && t < best.t) best = { t, kind, edge: i, hole: hi };
      }
    };
    test(A.outer, 'outer', -1);
    A.holes.forEach((h, hi) => test(h, 'hole', hi));
    return best;
  }

  // ---------- coverage grid ----------
  function makeGrid(A, cell) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of A.outer) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    x0 -= cell; y0 -= cell; x1 += cell; y1 += cell;
    const nx = Math.ceil((x1 - x0) / cell), ny = Math.ceil((y1 - y0) / cell);
    const ins = new Uint8Array(nx * ny), clr = new Int32Array(nx * ny).fill(-1);
    let nIn = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if (inside([x0 + (i + .5) * cell, y0 + (j + .5) * cell], A)) { ins[j * nx + i] = 1; nIn++; }
    }
    return { x0, y0, cell, nx, ny, ins, clr, nIn };
  }
  function stamp(g, a, b, hw, idx, c0 = true, c1 = true) {
    const { x0, y0, cell, nx, ny, clr } = g;
    const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - hw - x0) / cell));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(a[0], b[0]) + hw - x0) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - hw - y0) / cell));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(a[1], b[1]) + hw - y0) / cell));
    const e = sub(b, a), L2 = dot(e, e) || 1e-12, hw2 = hw * hw;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const k = j * nx + i; if (clr[k] >= 0) continue;
      const p = [x0 + (i + .5) * cell - a[0], y0 + (j + .5) * cell - a[1]];
      const tr = dot(p, e) / L2;
      if ((!c0 && tr < 0) || (!c1 && tr > 1)) continue;
      const t = Math.max(0, Math.min(1, tr));
      const dx = p[0] - e[0] * t, dy = p[1] - e[1] * t;
      if (dx * dx + dy * dy <= hw2) clr[k] = idx;
    }
  }
  function cellAt(g, p) {
    const i = Math.floor((p[0] - g.x0) / g.cell), j = Math.floor((p[1] - g.y0) / g.cell);
    if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return -1;
    return j * g.nx + i;
  }

  // Arc starting at A with heading angle h, turning by signed angle th, radius R.
  function arc(A, h, th, R) {
    const s = Math.sign(th) || 1;
    const C = add(A, mul(left(dir(h)), s * R));
    const a0 = h - s * Math.PI / 2;
    const n = Math.max(2, Math.ceil(Math.abs(th) * R / 0.15) + 1);
    const pts = [];
    for (let k = 0; k <= n; k++) pts.push(add(C, mul(dir(a0 + th * k / n), R)));
    return pts;
  }
  const polyLen = pts => pts.reduce((s, p, i) => i ? s + len(sub(p, pts[i - 1])) : 0, 0);

  const DEFAULTS = {
    width: 24 * IN, overlap: 3 * IN, spines: 4, rotation: 0,
    radius: 10 * FT, pad: 6 * FT, margin: 4 * IN, throwDist: 20 * FT,
    machineLen: 42 * IN, machineWid: 28 * IN, cell: 0.1,
  };

  // area: {outer:[[x,y]..], holes:[[[x,y]..]..], throwEdges:[edge indices of outer]}, hub:[x,y]
  function plan(area, hub, opts) {
    const P = Object.assign({}, DEFAULTS, opts || {});
    const A = { outer: area.outer, holes: area.holes || [] };
    const throwSet = new Set(area.throwEdges || []);
    const warnings = [];
    if (!inside(hub, A)) return { error: 'The start point must be inside the area and outside every no-go zone.' };
    const s = P.width - P.overlap;               // lane spacing
    const k = P.spines, alpha = 2 * Math.PI / k, th = alpha / 2; // rib turn angle
    const halfFoot = Math.hypot(P.machineLen, P.machineWid) / 2;
    const steps = [];
    const reach = (p, d) => { const h = rayHit(p, d, A); return { L: Math.max(0, h.t - P.margin), hit: h }; };

    // Phase 1: turning pad, short out-and-back rays all around the hub.
    if (P.pad > 0.05) {
      const n = Math.max(6, Math.ceil(2 * Math.PI * P.pad / s));
      for (let i = 0; i < n; i++) {
        const h = P.rotation + i * 2 * Math.PI / n, d = dir(h);
        const L = Math.min(P.pad, reach(hub, d).L);
        if (L < 0.1) continue;
        const end = add(hub, mul(d, L));
        steps.push({ kind: 'pivot', at: hub, heading: h, label: 'Spin on the cleared hub' });
        steps.push({ kind: 'plow', pts: [hub, end], label: `Pad ray ${i + 1} of ${n}`, group: 'pad' });
        steps.push({ kind: 'reverse', pts: [end, hub], label: 'Back up along the pad ray' });
      }
      if (P.pad < halfFoot) warnings.push(`The hub pad (${(P.pad / FT).toFixed(1)} ft) is smaller than the machine's spin circle (${(halfFoot / FT).toFixed(1)} ft), so spins at the hub may touch fresh snow.`);
    } else warnings.push('No hub pad: every spin at the hub assumes the dock spot is already clear.');

    const spines = [];
    for (let j = 0; j < k; j++) {
      const h = P.rotation + j * alpha, u = dir(h);
      const r = reach(hub, u);
      spines.push({ j, h, u, L: r.L, end: add(hub, mul(u, r.L)) });
    }

    // Phase 2: spines, straight out and straight back.
    for (const sp of spines) {
      if (sp.L < 0.2) continue;
      steps.push({ kind: 'pivot', at: hub, heading: sp.h, label: 'Spin on the cleared hub' });
      steps.push({ kind: 'plow', pts: [hub, sp.end], label: `Spine ${sp.j + 1}`, group: 'spine' });
      steps.push({ kind: 'reverse', pts: [sp.end, hub], label: `Back up along spine ${sp.j + 1}` });
    }

    // Phase 3: ribs. Each spine feeds ribs into the two sectors beside it.
    // Ribs run parallel to the sector bisector; rib i sits i*s from the bisector.
    const ribs = [];
    let tight = 0;
    for (const sp of spines) {
      for (const side of [1, -1]) {            // +1 turns left (CCW), -1 turns right
        const tTurn = side * th, b = dir(sp.h + tTurn);
        const list = [];
        if (side === 1) {                       // bisector rib straight from the hub
          const r = reach(hub, b);
          if (r.L > 0.2) list.push({ i: 0, straight: true, pts: [hub, add(hub, mul(b, r.L))] });
        }
        for (let i = 1; ; i++) {
          const a = i * s / Math.sin(th);       // station on spine where rib line meets it
          let R = P.radius, T = R * Math.tan(th / 2), start = a - T;
          let note = null;
          if (start < 0) { R = a / Math.tan(th / 2); T = a; start = 0; note = 'tight'; }
          if (start > sp.L) break;              // spine doesn't reach this far
          const A0 = add(hub, mul(sp.u, start));
          const arcPts = arc(A0, sp.h, tTurn, R);
          const E = arcPts[arcPts.length - 1];
          let ok = arcPts.every(p => inside(p, A));
          if (!ok) { if (a > sp.L + 50) break; continue; }
          const r = reach(E, b);
          if (r.L < 0.1 && a > sp.L) break;
          const pts = arcPts.concat(r.L > 0.01 ? [add(E, mul(b, r.L))] : []);
          let warn = false;
          if (note === 'tight') {
            const onPad = len(sub(E, hub)) <= P.pad + 0.05;
            if (!onPad) { warn = true; tight++; }
          }
          list.push({ i, a, start, A0, R, pts, warn, tight: note === 'tight' });
          if (i > 5000) break;
        }
        for (const rb of list) ribs.push(Object.assign(rb, { spine: sp.j, side }));
        // Execute this family: hub -> along spine -> arc -> rib -> back to spine -> ... -> hub.
        if (!list.length) continue;
        let at = 0; // distance along spine
        steps.push({ kind: 'pivot', at: hub, heading: sp.h, label: 'Spin on the cleared hub' });
        for (const rb of list) {
          const nm = `Rib ${rb.i} ${side === 1 ? 'left' : 'right'} of spine ${sp.j + 1}`;
          if (rb.straight) {
            steps.push({ kind: 'pivot', at: hub, heading: sp.h + tTurn, label: 'Spin on the cleared hub' });
            steps.push({ kind: 'plow', pts: rb.pts, label: nm + ' (along the sector middle)', group: 'rib', rib: rb });
            steps.push({ kind: 'reverse', pts: rb.pts.slice().reverse(), label: 'Back up to the hub' });
            steps.push({ kind: 'pivot', at: hub, heading: sp.h, label: 'Spin on the cleared hub' });
            continue;
          }
          if (rb.start > at + 0.01) steps.push({ kind: 'transit', pts: [add(hub, mul(sp.u, at)), rb.A0], label: `Drive out along cleared spine ${sp.j + 1}` });
          else if (rb.start < at - 0.01) steps.push({ kind: 'reverse', pts: [add(hub, mul(sp.u, at)), rb.A0], label: `Back up along cleared spine ${sp.j + 1}` });
          at = rb.start;
          steps.push({ kind: 'plow', pts: rb.pts, label: nm, group: 'rib', rib: rb, warn: rb.warn });
          steps.push({ kind: 'reverse', pts: rb.pts.slice().reverse(), label: 'Back up along the rib onto the spine' });
        }
        if (at > 0.01) steps.push({ kind: 'reverse', pts: [add(hub, mul(sp.u, at)), hub], label: `Back up along spine ${sp.j + 1} to the hub` });
      }
    }
    if (tight) warnings.push(`${tight} rib${tight > 1 ? 's' : ''} near the hub need a curve tighter than your fresh-snow radius and leave the cleared pad. Make the pad bigger or the radius smaller.`);

    // Merge redundant pivots.
    const merged = [];
    for (const st of steps) {
      const prev = merged[merged.length - 1];
      if (st.kind === 'pivot' && prev && prev.kind === 'pivot') { merged[merged.length - 1] = st; continue; }
      merged.push(st);
    }
    // Drop pivots that don't change heading.
    let hd = null; const seq = [];
    for (const st of merged) {
      if (st.kind === 'pivot') {
        if (hd !== null && Math.abs(Math.atan2(Math.sin(st.heading - hd), Math.cos(st.heading - hd))) < 1e-3) continue;
        st.from = hd; hd = st.heading; seq.push(st); continue;
      }
      const p = st.pts, d = sub(p[p.length - 1], p[p.length - 2]);
      hd = st.kind === 'reverse' ? Math.atan2(-d[1], -d[0]) : Math.atan2(d[1], d[0]);
      seq.push(st);
    }

    // Coverage.
    let cell = P.cell, g;
    const bb = A.outer.reduce((m, p) => [Math.min(m[0], p[0]), Math.min(m[1], p[1]), Math.max(m[2], p[0]), Math.max(m[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
    while (((bb[2] - bb[0]) / cell) * ((bb[3] - bb[1]) / cell) > 400000) cell *= 1.5;
    g = makeGrid(A, cell);
    seq.forEach((st, idx) => {
      if (st.kind !== 'plow') return;
      st.idx = idx;
      const n = st.pts.length;
      for (let q = 1; q < n; q++) stamp(g, st.pts[q - 1], st.pts[q], P.width / 2, idx, q > 1, q < n - 1);
    });
    let nClr = 0;
    for (let q = 0; q < g.ins.length; q++) if (g.ins[q] && g.clr[q] >= 0) nClr++;

    // Snow throw side per plow pass.
    let badThrow = 0, plowN = 0;
    for (const st of seq) {
      if (st.kind !== 'plow' || P.skipThrow) continue;
      plowN++;
      const samples = [];
      for (let q = 1; q < st.pts.length; q++) {
        const a = st.pts[q - 1], b = st.pts[q], e = sub(b, a), L = len(e);
        if (L < 1e-6) continue;
        const t = mul(e, 1 / L), n = Math.max(1, Math.ceil(L / 1.0));
        for (let m = 0; m < n; m++) samples.push({ p: add(a, mul(t, (m + .5) * L / n)), t });
      }
      const evalSide = (sg) => samples.map(({ p, t }) => {
        const nd = mul(left(t), sg), q = add(p, mul(nd, P.throwDist));
        const h = rayHit(p, nd, A);
        if (h.t < P.throwDist && !inside(q, A)) {
          if (h.kind === 'hole') return -2;
          if (!throwSet.size) return 2;
          return throwSet.has(h.edge) ? 2 : -2;
        }
        const c = cellAt(g, q);
        if (c >= 0 && g.clr[c] >= 0 && g.clr[c] < st.idx) return -1;
        return 1;
      });
      const L = evalSide(1), Rr = evalSide(-1);
      const sum = a => a.reduce((x, y) => x + y, 0);
      const pick = sum(L) >= sum(Rr) ? 1 : -1, qual = pick === 1 ? L : Rr;
      st.chute = pick === 1 ? 'left' : 'right';
      st.throwMarks = samples.map((sm, z) => ({ p: sm.p, to: add(sm.p, mul(left(sm.t), pick * Math.min(P.throwDist, 2.5))), q: qual[z] }));
      if (qual.some(v => v < 0)) { st.badThrow = true; badThrow++; }
    }
    if (badThrow) warnings.push(`${badThrow} of ${plowN} passes throw some snow onto cleared ground, a no-go zone, or an edge that isn't a throw edge (red ticks).`);

    let plowD = 0, revD = 0, trD = 0, piv = 0, freshTurn = 0;
    for (const st of seq) {
      if (st.kind === 'pivot') { piv++; continue; }
      const L = polyLen(st.pts);
      if (st.kind === 'plow') plowD += L; else if (st.kind === 'reverse') revD += L; else trD += L;
    }
    const uncovered = g.nIn - nClr;
    if (uncovered * g.cell * g.cell > 0.5) warnings.push(`About ${(uncovered * g.cell * g.cell / (FT * FT)).toFixed(0)} sq ft is not reached (red cells). Try Optimise angle, another spine count, or moving the hub.`);
    return {
      steps: seq, spines, ribs, grid: g, warnings,
      stats: {
        coverage: g.nIn ? nClr / g.nIn : 0, areaM2: g.nIn * g.cell * g.cell,
        plowD, revD, trD, pivots: piv, passes: plowN || seq.filter(x => x.kind === 'plow').length,
        ribAngle: th * 180 / Math.PI, spacing: s, badThrow,
      },
    };
  }

  function optimise(area, hub, opts) {
    const k = (opts && opts.spines) || DEFAULTS.spines, span = 2 * Math.PI / k;
    let best = null;
    for (let deg = 0; deg < span * 180 / Math.PI - 0.01; deg += 2.5) {
      const r = plan(area, hub, Object.assign({}, opts, { rotation: deg * Math.PI / 180, cell: Math.max(0.2, (opts && opts.cell) || 0.2), skipThrow: true }));
      if (r.error) return null;
      const cost = r.stats.plowD + r.stats.revD + r.stats.trD;
      const score = r.stats.coverage - cost * 1e-6;
      if (!best || score > best.score) best = { score, deg, cov: r.stats.coverage };
    }
    return best;
  }

  return { plan, optimise, inside, DEFAULTS, IN, FT };
})();
if (typeof module !== 'undefined') module.exports = Planner;
