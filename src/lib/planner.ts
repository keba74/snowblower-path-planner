// Coverage planner for a tracked snowblower. Local metres (x east, y north), radians.
//
// Two modes, both fully automatic after the hub pad:
//  curves: spines straight out of the hub with herringbone ribs entered by gentle arcs, and
//          more rib families off any spine or rib.
//  spin:   spin corridors (3 passes wide, side passes entered by gentle S-curves) with lanes at
//          90° off them; the machine only spins on cleared corridor. Lanes can become corridors.
// Each round adds whichever spine, corridor or branch family reaches the most unplowed ground,
// until nothing worthwhile is left.
// The machine only plows forward, and only ever reverses back along its own fresh track.

export type Pt = [number, number];
export type Mode = 'curves' | 'spin';

export interface Area {
	outer: Pt[];
	holes: Pt[][];
	throwEdges: number[];
}

export interface PlanOptions {
	mode: Mode;
	width: number;
	overlap: number;
	ribAngle: number;
	rotation: number;
	radius: number;
	pad: number;
	margin: number;
	throwDist: number;
	extra: number;
	machineLen: number;
	machineWid: number;
	cell: number;
	skipThrow?: boolean;
	/** Curves mode: when no curve fits, widen a spine or rib into a spin corridor to reach what's left. */
	spinFallback: boolean;
}

export type StepKind = 'plow' | 'reverse' | 'transit' | 'pivot';

export interface ThrowMark {
	p: Pt;
	to: Pt;
	q: number;
}

export interface Step {
	kind: StepKind;
	label: string;
	pts: Pt[];
	at?: Pt;
	heading?: number;
	from?: number | null;
	hub?: boolean;
	ok?: boolean;
	warn?: boolean;
	idx?: number;
	chute?: 'left' | 'right';
	throwMarks?: ThrowMark[];
	badThrow?: boolean;
}

export interface Grid {
	x0: number;
	y0: number;
	cell: number;
	nx: number;
	ny: number;
	ins: Uint8Array;
	clr: Int32Array;
	mark: Uint32Array;
	gen: number;
	nIn: number;
}

export interface PlanStats {
	coverage: number;
	areaM2: number;
	plowD: number;
	revD: number;
	trD: number;
	pivots: number;
	fieldSpins: number;
	passes: number;
	added: number;
	ribAngle: number;
	badThrow: number;
	badSpin: number;
}

export interface PlanResult {
	steps: Step[];
	grid: Grid;
	warnings: string[];
	stats: PlanStats;
}

export const IN = 0.0254;
export const FT = 0.3048;

export const DEFAULTS: PlanOptions = {
	mode: 'curves',
	width: 24 * IN,
	overlap: 3 * IN,
	ribAngle: Math.PI / 4,
	rotation: 0,
	radius: 10 * FT,
	pad: 6 * FT,
	margin: 4 * IN,
	throwDist: 20 * FT,
	extra: 40,
	machineLen: 42 * IN,
	machineWid: 28 * IN,
	cell: 0.2,
	spinFallback: true
};

// ---------- vector helpers ----------
const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
const mul = (a: Pt, s: number): Pt => [a[0] * s, a[1] * s];
const cross = (a: Pt, b: Pt) => a[0] * b[1] - a[1] * b[0];
const len = (a: Pt) => Math.hypot(a[0], a[1]);
const dir = (ang: number): Pt => [Math.cos(ang), Math.sin(ang)];
const left = (v: Pt): Pt => [-v[1], v[0]];
const angOf = (v: Pt) => Math.atan2(v[1], v[0]);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

function pip(p: Pt, poly: Pt[]): boolean {
	let c = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const a = poly[i],
			b = poly[j];
		if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
	}
	return c;
}

interface Shape {
	outer: Pt[];
	holes: Pt[][];
}

export function inside(p: Pt, A: Shape): boolean {
	if (!pip(p, A.outer)) return false;
	for (const h of A.holes) if (pip(p, h)) return false;
	return true;
}

interface Hit {
	t: number;
	kind?: 'outer' | 'hole';
	edge?: number;
}

function rayHit(p: Pt, d: Pt, A: Shape): Hit {
	let best: Hit = { t: Infinity };
	const test = (poly: Pt[], kind: 'outer' | 'hole') => {
		for (let i = 0; i < poly.length; i++) {
			const a = poly[i],
				b = poly[(i + 1) % poly.length];
			const e = sub(b, a),
				den = cross(d, e);
			if (Math.abs(den) < 1e-12) continue;
			const w = sub(a, p),
				t = cross(w, e) / den,
				u = cross(w, d) / den;
			if (t > 1e-7 && u >= 0 && u <= 1 && t < best.t) best = { t, kind, edge: i };
		}
	};
	test(A.outer, 'outer');
	A.holes.forEach((h) => test(h, 'hole'));
	return best;
}

// ---------- polyline helpers ----------
export const polyLen = (pts: Pt[]) => pts.reduce((s, p, i) => (i ? s + len(sub(p, pts[i - 1])) : 0), 0);

function cum(pts: Pt[]): number[] {
	const c = [0];
	for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + len(sub(pts[i], pts[i - 1])));
	return c;
}

function pointAt(pts: Pt[], d: number): { p: Pt; h: number } {
	const c = cum(pts);
	if (d <= 0) return { p: pts[0], h: angOf(sub(pts[1], pts[0])) };
	for (let i = 1; i < pts.length; i++) {
		if (c[i] >= d || i === pts.length - 1) {
			const sl = c[i] - c[i - 1] || 1e-9,
				f = Math.min(1, (d - c[i - 1]) / sl);
			return { p: add(pts[i - 1], mul(sub(pts[i], pts[i - 1]), f)), h: angOf(sub(pts[i], pts[i - 1])) };
		}
	}
	return { p: pts[pts.length - 1], h: 0 };
}

/** Sub-polyline from distance d0 to d1, reversed when d1 < d0. */
function slice(pts: Pt[], d0: number, d1: number): Pt[] {
	const rev = d1 < d0,
		a = Math.min(d0, d1),
		b = Math.max(d0, d1),
		c = cum(pts);
	const out: Pt[] = [pointAt(pts, a).p];
	for (let i = 1; i < pts.length - 1; i++) if (c[i] > a && c[i] < b) out.push(pts[i]);
	out.push(pointAt(pts, b).p);
	return rev ? out.reverse() : out;
}

/** Arc from A with heading h, turning by signed angle th on radius R. */
function arc(A: Pt, h: number, th: number, R: number): Pt[] {
	const s = Math.sign(th) || 1,
		C = add(A, mul(left(dir(h)), s * R)),
		a0 = h - (s * Math.PI) / 2;
	const n = Math.max(2, Math.ceil((Math.abs(th) * R) / 0.15) + 1),
		pts: Pt[] = [];
	for (let k = 0; k <= n; k++) pts.push(add(C, mul(dir(a0 + (th * k) / n), R)));
	return pts;
}

// ---------- coverage grid ----------
function makeGrid(A: Shape, cell: number): Grid {
	let x0 = Infinity,
		y0 = Infinity,
		x1 = -Infinity,
		y1 = -Infinity;
	for (const p of A.outer) {
		x0 = Math.min(x0, p[0]);
		y0 = Math.min(y0, p[1]);
		x1 = Math.max(x1, p[0]);
		y1 = Math.max(y1, p[1]);
	}
	x0 -= cell;
	y0 -= cell;
	x1 += cell;
	y1 += cell;
	const nx = Math.ceil((x1 - x0) / cell),
		ny = Math.ceil((y1 - y0) / cell);
	const ins = new Uint8Array(nx * ny),
		clr = new Int32Array(nx * ny).fill(-1),
		mark = new Uint32Array(nx * ny);
	let nIn = 0;
	for (let j = 0; j < ny; j++)
		for (let i = 0; i < nx; i++)
			if (inside([x0 + (i + 0.5) * cell, y0 + (j + 0.5) * cell], A)) {
				ins[j * nx + i] = 1;
				nIn++;
			}
	return { x0, y0, cell, nx, ny, ins, clr, mark, gen: 1, nIn };
}

function cellAt(g: Grid, p: Pt): number {
	const i = Math.floor((p[0] - g.x0) / g.cell),
		j = Math.floor((p[1] - g.y0) / g.cell);
	if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return -1;
	return j * g.nx + i;
}

/** Sweep a blade of half-width hw along pts. In trial mode, mark with the current generation and count new inside cells. */
function stamp(g: Grid, pts: Pt[], hw: number, id: number, trial: boolean): number {
	const st = g.cell * 0.6;
	let gain = 0;
	for (let q = 1; q < pts.length; q++) {
		const a = pts[q - 1],
			e = sub(pts[q], a),
			L = len(e);
		if (L < 1e-9) continue;
		const t = mul(e, 1 / L),
			n = left(t),
			nu = Math.ceil(L / st),
			nv = Math.ceil((2 * hw) / st);
		for (let u = 0; u <= nu; u++) {
			const c = add(a, mul(t, (L * u) / nu));
			for (let v = 0; v <= nv; v++) {
				const k = cellAt(g, add(c, mul(n, -hw + (2 * hw * v) / nv)));
				if (k < 0) continue;
				if (trial) {
					if (g.clr[k] < 0 && g.mark[k] !== g.gen) {
						g.mark[k] = g.gen;
						if (g.ins[k]) gain++;
					}
				} else if (g.clr[k] < 0) {
					g.clr[k] = id;
					if (g.ins[k]) gain++;
				}
			}
		}
	}
	return gain;
}

const isClear = (g: Grid, k: number) => g.clr[k] >= 0 || g.mark[k] === g.gen;

/** Fraction of the inside ground under a sweep that is still unplowed. */
function freshShare(g: Grid, pts: Pt[], hw: number): { share: number; area: number } {
	const st = g.cell;
	let fresh = 0,
		all = 0;
	for (let q = 1; q < pts.length; q++) {
		const a = pts[q - 1],
			e = sub(pts[q], a),
			L = len(e);
		if (L < 1e-9) continue;
		const t = mul(e, 1 / L),
			n = left(t),
			nu = Math.ceil(L / st),
			nv = Math.max(2, Math.ceil((2 * hw) / st));
		for (let u = 0; u <= nu; u++) {
			const c = add(a, mul(t, (L * u) / nu));
			for (let v = 0; v <= nv; v++) {
				const k = cellAt(g, add(c, mul(n, -hw + (2 * hw * v) / nv)));
				if (k < 0 || !g.ins[k]) continue;
				all++;
				if (!isClear(g, k)) fresh++;
			}
		}
	}
	const ratio = all ? fresh / all : 0;
	return { share: ratio, area: ratio * polyLen(pts) * 2 * hw };
}

/** True when every snow cell under the machine's spin circle is already cleared. */
function spinOK(g: Grid, p: Pt, r: number, before = Infinity): boolean {
	const i0 = Math.floor((p[0] - r - g.x0) / g.cell),
		i1 = Math.floor((p[0] + r - g.x0) / g.cell);
	const j0 = Math.floor((p[1] - r - g.y0) / g.cell),
		j1 = Math.floor((p[1] + r - g.y0) / g.cell);
	for (let j = j0; j <= j1; j++)
		for (let i = i0; i <= i1; i++) {
			if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
			const cx = g.x0 + (i + 0.5) * g.cell - p[0],
				cy = g.y0 + (j + 0.5) * g.cell - p[1];
			if (cx * cx + cy * cy > r * r) continue;
			const k = j * g.nx + i;
			if (!g.ins[k]) continue;
			if (before === Infinity ? !isClear(g, k) : !(g.clr[k] >= 0 && g.clr[k] < before)) return false;
		}
	return true;
}

// ---------- plan graph ----------
type NodeKind = 'pad' | 'spine' | 'rib' | 'corridor' | 'side' | 'lane';
type Entry = 'hub' | 'spinhub' | 'arc' | 'spin';

interface PNode {
	id: number;
	kind: NodeKind;
	pts: Pt[];
	parent: PNode | null;
	attachD: number;
	entry: Entry;
	h0: number;
	straightFrom: number;
	len: number;
	label: string;
	warn?: boolean;
	n?: number;
}

interface Family {
	parent: PNode | null;
	children: PNode[];
}

type NodeInit = Omit<PNode, 'id' | 'len' | 'straightFrom'> & { straightFrom?: number };

export function plan(area: Area, hub: Pt, opts: Partial<PlanOptions> = {}): PlanResult | { error: string } {
	const P: PlanOptions = { ...DEFAULTS, ...opts };
	const A: Shape = { outer: area.outer, holes: area.holes ?? [] };
	const throwSet = new Set(area.throwEdges ?? []);
	const warnings: string[] = [];
	if (A.outer.length < 3) return { error: 'Draw an area first.' };
	if (!inside(hub, A)) return { error: 'The hub must be inside the area and outside every no-go zone.' };

	const s = P.width - P.overlap,
		hw = P.width / 2,
		R = P.radius;
	const halfFoot = Math.hypot(P.machineLen, P.machineWid) / 2;
	const reach = (p: Pt, d: Pt) => Math.max(0, rayHit(p, d, A).t - P.margin);

	const bb = A.outer.reduce(
		(m, p) => [Math.min(m[0], p[0]), Math.min(m[1], p[1]), Math.max(m[2], p[0]), Math.max(m[3], p[1])],
		[Infinity, Infinity, -Infinity, -Infinity]
	);
	let cell = P.cell;
	while (((bb[2] - bb[0]) / cell) * ((bb[3] - bb[1]) / cell) > 250000) cell *= 1.4;
	const g = makeGrid(A, cell);

	// ----- build context: families of nodes, committed or tried out -----
	let nextId = 0,
		trial = false,
		tGain = 0;
	const nodes: PNode[] = [],
		families: Family[] = [];
	let cur: Family | null = null;
	const family = (parent: PNode | null) => (cur = { parent, children: [] });
	// Branches that would mostly re-plow cleared ground are dropped.
	const WORTH = 0.35;
	const child = (init: NodeInit, optional = true): PNode | null => {
		if (optional) {
			const f = freshShare(g, init.pts, hw);
			if (f.share < WORTH && f.area < 0.25) return null;
		}
		const nd: PNode = { ...init, id: nextId++, len: polyLen(init.pts), straightFrom: init.straightFrom ?? 0 };
		tGain += stamp(g, nd.pts, hw, nd.id, trial);
		cur!.children.push(nd);
		if (!trial) nodes.push(nd);
		return nd;
	};
	const endFamily = () => {
		if (!trial && cur && cur.children.length) families.push(cur);
		cur = null;
	};
	const tryOut = (b: () => void) => {
		const id0 = nextId;
		trial = true;
		g.gen++;
		tGain = 0;
		b();
		trial = false;
		nextId = id0;
		g.gen++;
		return tGain;
	};
	const commit = (b: () => void) => {
		tGain = 0;
		b();
		return tGain;
	};

	// ----- generators -----
	function padFamily() {
		if (P.pad <= 0.05) return;
		family(null);
		const n = Math.max(6, Math.ceil((2 * Math.PI * P.pad) / s));
		for (let i = 0; i < n; i++) {
			const h = P.rotation + (i * 2 * Math.PI) / n,
				d = dir(h),
				L = Math.min(P.pad, reach(hub, d));
			if (L < 0.1) continue;
			child({ kind: 'pad', pts: [hub, add(hub, mul(d, L))], parent: null, attachD: 0, entry: 'hub', h0: h, label: `Hub pad ray ${i + 1}` }, false);
		}
		endFamily();
	}
	function rootLine(h: number, kind: NodeKind, label: string): PNode | null {
		const d = dir(h),
			L = reach(hub, d);
		if (L < 0.3) return null;
		return child({ kind, pts: [hub, add(hub, mul(d, L))], parent: null, attachD: 0, entry: 'hub', h0: h, label }, false);
	}
	// A rib family off the straight part of any spine or rib.
	function ribs(par: PNode, side: number, ang: number) {
		family(par);
		const hp = pointAt(par.pts, par.len).h,
			b = dir(hp + side * ang),
			step = s / Math.sin(ang);
		let n = 0;
		for (let d = par.straightFrom + (par.parent ? 0.2 : 0); d <= par.len - 0.1; d += step) {
			const ap = arc(pointAt(par.pts, d).p, hp, side * ang, R),
				E = ap[ap.length - 1];
			if (!ap.every((p) => inside(p, A))) continue;
			const L = reach(E, b);
			if (L < 0.3) continue;
			n++;
			child({
				kind: 'rib',
				pts: ap.concat([add(E, mul(b, L))]),
				parent: par,
				attachD: d,
				entry: 'arc',
				h0: hp,
				straightFrom: polyLen(ap),
				label: `Branch ${n} ${side > 0 ? 'left' : 'right'} of ${par.label.toLowerCase()}`
			});
		}
		endFamily();
	}
	// Side passes at ±s entered by gentle S-curves: turns a centre line into a spin corridor.
	function corridorSides(c: PNode) {
		family(c);
		const phi = Math.acos(Math.max(-1, 1 - s / (2 * R)));
		const st = pointAt(c.pts, c.straightFrom),
			h = st.h;
		for (const side of [1, -1]) {
			const a1 = arc(st.p, h, side * phi, R),
				a2 = arc(a1[a1.length - 1], h + side * phi, -side * phi, R),
				e = a2[a2.length - 1];
			const ap = a1.concat(a2.slice(1));
			if (!ap.every((p) => inside(p, A))) continue;
			const L = reach(e, dir(h));
			child({
				kind: 'side',
				pts: L > 0.05 ? ap.concat([add(e, mul(dir(h), L))]) : ap,
				parent: c,
				attachD: c.straightFrom,
				entry: 'arc',
				h0: h,
				straightFrom: polyLen(ap),
				label: `Widening pass ${side > 0 ? 'left' : 'right'} of ${c.label.toLowerCase()}`
			}, false);
		}
		endFamily();
	}
	// Lanes at 90° off a corridor, only where the spin circle is already cleared.
	function lanes(c: PNode) {
		family(c);
		const h = pointAt(c.pts, c.len).h;
		let n = 0;
		for (let d = c.straightFrom; d <= c.len + 1e-6; d += s) {
			const p = pointAt(c.pts, d).p;
			if (!spinOK(g, p, halfFoot + g.cell)) continue;
			for (const side of [1, -1]) {
				const hl = h + (side * Math.PI) / 2,
					L = reach(p, dir(hl));
				if (L < 0.4) continue;
				n++;
				child({ kind: 'lane', pts: [p, add(p, mul(dir(hl), L))], parent: c, attachD: d, entry: 'spin', h0: hl, label: `Lane ${n} off ${c.label.toLowerCase()}` });
			}
		}
		endFamily();
	}
	const corridor = (c: PNode) => {
		corridorSides(c);
		lanes(c);
	};

	// ----- plan: hub pad, then greedily add whatever reaches the most unplowed ground -----
	// Candidates are new spines (or corridors) straight out of the hub in every direction, plus
	// branch families off anything already plowed. Nothing is fixed in advance.
	commit(padFamily);
	const roots: PNode[] = [];
	const used = new Set<string>();
	const minGain = Math.max(0.4, 0.002 * g.nIn * cell * cell) / (cell * cell);
	const rootStep = P.mode === 'spin' ? 10 : 7.5;
	let added = 0;
	for (let it = 0; it < P.extra; it++) {
		const cands: { key: string; b: () => void }[] = [];
		for (let deg = 0; deg < 360; deg += rootStep) {
			const key = 'root' + deg;
			if (used.has(key)) continue;
			const h = P.rotation + (deg * Math.PI) / 180;
			cands.push({
				key,
				b: () => {
					family(null);
					const name = P.mode === 'spin' ? `Corridor ${roots.length + 1}` : `Spine ${roots.length + 1}`;
					const c = rootLine(h, P.mode === 'spin' ? 'corridor' : 'spine', name);
					endFamily();
					if (!c) return;
					if (!trial) roots.push(c);
					if (P.mode === 'spin') corridor(c);
					else {
						ribs(c, 1, P.ribAngle);
						ribs(c, -1, P.ribAngle);
					}
				}
			});
		}
		if (P.mode === 'spin') {
			for (const nd of nodes)
				if (nd.kind === 'lane' && nd.len >= 2.5 && !used.has('c' + nd.id)) cands.push({ key: 'c' + nd.id, b: () => corridor(nd) });
		} else {
			// gentle turns need shorter arcs, so they still fit where a wide curve would leave the area
			const angs = [...new Set([10, 20, 30, 60, 90].map((d) => (d * Math.PI) / 180).concat(P.ribAngle))];
			for (const nd of nodes) {
				if (!(nd.kind === 'spine' || nd.kind === 'rib') || nd.len - nd.straightFrom < 1.5) continue;
				for (const side of [1, -1])
					for (const ang of angs) {
						const key = `${nd.id}:${side}:${ang.toFixed(3)}`;
						if (!used.has(key)) cands.push({ key, b: () => ribs(nd, side, ang) });
					}
			}
		}
		let best: { gn: number; key: string; b: () => void } | null = null;
		for (const c of cands) {
			const gn = tryOut(c.b);
			if (gn < minGain) used.add(c.key); // coverage only grows, so it never becomes worth it
			if (!best || gn > best.gn) best = { gn, ...c };
		}
		if ((!best || best.gn < minGain) && P.mode === 'curves' && P.spinFallback) {
			// No gentle curve fits any more: try widening a spine or rib into a spin corridor.
			for (const nd of nodes) {
				if (!(nd.kind === 'spine' || nd.kind === 'rib') || nd.len - nd.straightFrom < 2.5) continue;
				const key = 'c' + nd.id;
				if (used.has(key)) continue;
				const b = () => corridor(nd);
				const gn = tryOut(b);
				if (gn < minGain) used.add(key);
				if (!best || gn > best.gn) best = { gn, key, b };
			}
		}
		if (!best || best.gn < minGain) break;
		used.add(best.key);
		commit(best.b);
		added++;
	}

	// ----- execution sequence -----
	const steps: Step[] = [];
	const chain = (nd: PNode | null) => {
		const c: PNode[] = [];
		while (nd) {
			c.unshift(nd);
			nd = nd.parent;
		}
		return c;
	};
	const move = (kind: StepKind, pts: Pt[], label: string) => {
		if (polyLen(pts) > 0.01) steps.push({ kind, pts, label });
	};
	const pivot = (at: Pt, heading: number, label: string, hub = false) => steps.push({ kind: 'pivot', pts: [], at, heading, label, hub });
	const goOut = (ch: PNode[], endD: number) => {
		pivot(hub, ch[0].h0, 'Spin on the cleared hub', true);
		ch.forEach((nd, i) => {
			const to = i < ch.length - 1 ? ch[i + 1].attachD : endD;
			move('transit', slice(nd.pts, 0, to), `Drive along cleared ${nd.label.toLowerCase()}`);
			if (i < ch.length - 1 && ch[i + 1].entry === 'spin') pivot(pointAt(nd.pts, to).p, ch[i + 1].h0, 'Spin on the cleared corridor');
		});
	};
	const goBack = (ch: PNode[], fromD: number) => {
		for (let i = ch.length - 1; i >= 0; i--) {
			const nd = ch[i],
				from = i === ch.length - 1 ? fromD : ch[i + 1].attachD;
			move('reverse', slice(nd.pts, from, 0), `Back up along ${nd.label.toLowerCase()}`);
			if (i > 0 && nd.entry === 'spin') pivot(nd.pts[0], pointAt(ch[i - 1].pts, nd.attachD).h, 'Spin on the cleared corridor');
		}
	};
	for (const F of families) {
		if (!F.parent) {
			for (const c of F.children) {
				pivot(hub, c.h0, 'Spin on the cleared hub', true);
				steps.push({ kind: 'plow', pts: c.pts, label: c.label, warn: c.warn });
				move('reverse', c.pts.slice().reverse(), 'Back up to the hub');
			}
			continue;
		}
		const rest: PNode[] = [];
		for (const c of F.children) {
			if (c.entry === 'spinhub') {
				pivot(hub, c.h0, 'Spin on the cleared hub', true);
				steps.push({ kind: 'plow', pts: c.pts, label: c.label });
				move('reverse', c.pts.slice().reverse(), 'Back up to the hub');
			} else rest.push(c);
		}
		if (!rest.length) continue;
		const par = F.parent,
			ch = chain(par);
		goOut(ch, rest[0].attachD);
		let at = rest[0].attachD;
		for (const c of rest) {
			if (c.attachD > at + 0.01) move('transit', slice(par.pts, at, c.attachD), `Drive along cleared ${par.label.toLowerCase()}`);
			else if (c.attachD < at - 0.01) move('reverse', slice(par.pts, at, c.attachD), `Back up along ${par.label.toLowerCase()}`);
			at = c.attachD;
			const pa = pointAt(par.pts, at);
			if (c.entry === 'spin') pivot(pa.p, c.h0, 'Spin on the cleared corridor');
			steps.push({ kind: 'plow', pts: c.pts, label: c.label, warn: c.warn });
			move('reverse', c.pts.slice().reverse(), `Back up along ${c.label.toLowerCase()}`);
			if (c.entry === 'spin') pivot(pa.p, pa.h, 'Spin on the cleared corridor');
		}
		goBack(ch, at);
	}
	// Merge back-to-back spins and drop spins that don't change heading.
	const seq: Step[] = [];
	let hd: number | null = null;
	for (const st of steps) {
		if (st.kind === 'pivot') {
			const prev = seq[seq.length - 1];
			if (prev && prev.kind === 'pivot') {
				seq.pop();
				st.from = prev.from;
				hd = prev.from ?? null;
			}
			if (hd !== null && Math.abs(wrap(st.heading! - hd)) < 1e-3) continue;
			if (st.from == null) st.from = hd;
			hd = st.heading!;
			seq.push(st);
			continue;
		}
		const p = st.pts,
			d = sub(p[p.length - 1], p[p.length - 2]);
		hd = st.kind === 'reverse' ? Math.atan2(-d[1], -d[0]) : Math.atan2(d[1], d[0]);
		seq.push(st);
	}

	// ----- final coverage on a finer grid, stamped in execution order -----
	let fc = Math.min(cell, 0.1);
	while (((bb[2] - bb[0]) / fc) * ((bb[3] - bb[1]) / fc) > 400000) fc *= 1.4;
	const G = makeGrid(A, fc);
	seq.forEach((st, idx) => {
		if (st.kind === 'plow') {
			st.idx = idx;
			stamp(G, st.pts, hw, idx, false);
		}
	});
	let nClr = 0;
	for (let q = 0; q < G.ins.length; q++) if (G.ins[q] && G.clr[q] >= 0) nClr++;

	let badSpin = 0,
		fieldSpins = 0;
	seq.forEach((st, idx) => {
		if (st.kind !== 'pivot' || st.hub) return;
		fieldSpins++;
		// a little slack for grid rounding at the circle's rim
		st.ok = spinOK(G, st.at!, halfFoot - G.cell, idx);
		if (!st.ok) badSpin++;
	});
	if (badSpin) warnings.push(`${badSpin} spins happen where the ground isn't fully cleared yet (red circles).`);

	// ----- snow throw side for each plowing pass -----
	let badThrow = 0,
		plowN = 0;
	for (const st of seq) {
		if (st.kind !== 'plow') continue;
		plowN++;
		if (P.skipThrow) continue;
		const samples: { p: Pt; t: Pt }[] = [];
		for (let q = 1; q < st.pts.length; q++) {
			const a = st.pts[q - 1],
				e = sub(st.pts[q], a),
				L = len(e);
			if (L < 1e-6) continue;
			const t = mul(e, 1 / L),
				n = Math.max(1, Math.ceil(L));
			for (let m = 0; m < n; m++) samples.push({ p: add(a, mul(t, ((m + 0.5) * L) / n)), t });
		}
		const evalSide = (sg: number) =>
			samples.map(({ p, t }) => {
				const nd = mul(left(t), sg),
					q = add(p, mul(nd, P.throwDist)),
					h = rayHit(p, nd, A);
				if (h.t < P.throwDist && !inside(q, A)) {
					if (h.kind === 'hole') return -2;
					if (!throwSet.size) return 2;
					return throwSet.has(h.edge!) ? 2 : -2;
				}
				const c = cellAt(G, q);
				return c >= 0 && G.clr[c] >= 0 && G.clr[c] < st.idx! ? -1 : 1;
			});
		const L = evalSide(1),
			Rr = evalSide(-1),
			sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
		const pick = sum(L) >= sum(Rr) ? 1 : -1,
			qual = pick === 1 ? L : Rr;
		st.chute = pick === 1 ? 'left' : 'right';
		st.throwMarks = samples.map((sm, z) => ({ p: sm.p, to: add(sm.p, mul(left(sm.t), pick * Math.min(P.throwDist, 2.5))), q: qual[z] }));
		if (qual.some((v) => v < 0)) {
			st.badThrow = true;
			badThrow++;
		}
	}
	if (badThrow) warnings.push(`${badThrow} of ${plowN} passes throw some snow onto cleared ground, a no-go zone, or an edge that isn't a throw edge (red ticks).`);

	const tight = seq.filter((x) => x.kind === 'plow' && x.warn).length;
	if (tight) warnings.push(`${tight} branches near the hub need a curve tighter than your fresh-snow radius (red). Make the hub pad bigger.`);
	if (P.pad > 0.05 && P.pad < halfFoot) warnings.push(`The hub pad is smaller than the machine's spin circle (${(halfFoot / FT).toFixed(1)} ft radius).`);

	let plowD = 0,
		revD = 0,
		trD = 0,
		piv = 0;
	for (const st of seq) {
		if (st.kind === 'pivot') {
			piv++;
			continue;
		}
		const L = polyLen(st.pts);
		if (st.kind === 'plow') plowD += L;
		else if (st.kind === 'reverse') revD += L;
		else trD += L;
	}
	const unA = (G.nIn - nClr) * G.cell * G.cell;
	if (unA > 0.5)
		warnings.push(`About ${Math.round(unA / (FT * FT))} sq ft is not reached (red). Thin slivers along edges are normal; big patches need another hub or a looser curve limit.`);

	return {
		steps: seq,
		grid: G,
		warnings,
		stats: {
			coverage: G.nIn ? nClr / G.nIn : 0,
			areaM2: G.nIn * G.cell * G.cell,
			plowD,
			revD,
			trD,
			pivots: piv,
			fieldSpins,
			passes: plowN,
			added,
			ribAngle: (P.ribAngle * 180) / Math.PI,
			badThrow,
			badSpin
		}
	};
}

