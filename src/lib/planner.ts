// Coverage planner for a tracked snowblower. Local metres (x east, y north), radians.
//
// The machine drives in from the dock along an entry spine, never spinning until gentle pad ribs
// have cleared room for it. Two modes, both fully automatic after that:
//  curves: spines straight out of the turning pad with herringbone ribs entered by gentle arcs, and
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
	/** Heading on arrival at the entry, when the machine comes in along a pathway. */
	entryHeading?: number;
}

export type StepKind = 'plow' | 'reverse' | 'transit' | 'pivot';

/**
 * One sample of snow leaving the chute. d: distance along the pass, p: where the machine is,
 * to: where the snow lands. q: 2 over a throw line, 1 onto unplowed snow (relayed),
 * -1 back onto cleared ground, -2 over an edge that isn't a throw line or into a no-go zone.
 */
export interface ThrowMark {
	d: number;
	p: Pt;
	to: Pt;
	q: number;
	amount: number;
	/** when it is picked up again by a later pass: that step's index and distance along it */
	pickedStep?: number;
	pickedD?: number;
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
	second?: boolean;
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
	/** shares of all the snow: thrown over a throw line, over a wrong edge or into a no-go zone, still on the ground */
	snowOut: number;
	snowWrong: number;
	snowLeft: number;
	secondPasses: number;
}

export interface PlanResult {
	steps: Step[];
	grid: Grid;
	/** where the plan starts and ends (moved inside the area if needed), and the heading there */
	entry: Pt;
	h0: number;
	/** the turning pad's spin point, if there is room for one */
	hub: Pt | null;
	hubD: number;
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
export function arc(A: Pt, h: number, th: number, R: number): Pt[] {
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

export function cellAt(g: Grid, p: Pt): number {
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
export function spinOK(g: Grid, p: Pt, r: number, before = Infinity): boolean {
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

/**
 * Walking distance inside the area from every cell to the nearest throw line (any outer edge when
 * none is marked). Snow is relayed along this field, so it goes round corners, not through walls.
 */
function throwDistanceField(g: Grid, A: Shape, throwSet: Set<number>): Float64Array {
	const D = new Float64Array(g.ins.length).fill(Infinity);
	const edges = A.outer.map((a, i) => [a, A.outer[(i + 1) % A.outer.length]] as [Pt, Pt]).filter((_, i) => !throwSet.size || throwSet.has(i));
	const segDist = (p: Pt, a: Pt, b: Pt) => {
		const e = sub(b, a),
			L2 = e[0] * e[0] + e[1] * e[1] || 1e-12;
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1]) / L2));
		return len(sub(p, add(a, mul(e, t))));
	};
	// seeds: cells next to a throw line
	const heap: [number, number][] = [];
	const push = (d: number, k: number) => {
		heap.push([d, k]);
		let i = heap.length - 1;
		while (i > 0) {
			const pIdx = (i - 1) >> 1;
			if (heap[pIdx][0] <= heap[i][0]) break;
			[heap[pIdx], heap[i]] = [heap[i], heap[pIdx]];
			i = pIdx;
		}
	};
	const pop = () => {
		const top = heap[0],
			last = heap.pop()!;
		if (heap.length) {
			heap[0] = last;
			let i = 0;
			for (;;) {
				const l = 2 * i + 1,
					r = l + 1;
				let m = i;
				if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
				if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
				if (m === i) break;
				[heap[m], heap[i]] = [heap[i], heap[m]];
				i = m;
			}
		}
		return top;
	};
	for (let j = 0; j < g.ny; j++)
		for (let i = 0; i < g.nx; i++) {
			const k = j * g.nx + i;
			if (!g.ins[k]) continue;
			const c: Pt = [g.x0 + (i + 0.5) * g.cell, g.y0 + (j + 0.5) * g.cell];
			let best = Infinity;
			for (const [a, b] of edges) best = Math.min(best, segDist(c, a, b));
			if (best <= 1.5 * g.cell) {
				D[k] = best;
				push(best, k);
			}
		}
	const nb: [number, number, number][] = [
		[1, 0, 1],
		[-1, 0, 1],
		[0, 1, 1],
		[0, -1, 1],
		[1, 1, Math.SQRT2],
		[1, -1, Math.SQRT2],
		[-1, 1, Math.SQRT2],
		[-1, -1, Math.SQRT2]
	];
	while (heap.length) {
		const [d, k] = pop();
		if (d > D[k]) continue;
		const i = k % g.nx,
			j = (k - i) / g.nx;
		for (const [di, dj, w] of nb) {
			const ii = i + di,
				jj = j + dj;
			if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue;
			const kk = jj * g.nx + ii;
			if (!g.ins[kk]) continue;
			const nd = d + w * g.cell;
			if (nd < D[kk]) {
				D[kk] = nd;
				push(nd, kk);
			}
		}
	}
	return D;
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

/**
 * entry: where the dock path enters the area. dock: the charging station, usually outside the area;
 * the machine drives in from it in a straight line, so its heading at the entry is dock -> entry.
 */
export function plan(area: Area, entry: Pt, opts: Partial<PlanOptions> = {}, dock: Pt | null = null): PlanResult | { error: string } {
	const P: PlanOptions = { ...DEFAULTS, ...opts };
	const A: Shape = { outer: area.outer, holes: area.holes ?? [] };
	const throwSet = new Set(area.throwEdges ?? []);
	const warnings: string[] = [];
	if (A.outer.length < 3) return { error: 'Draw an area first.' };
	const centroid: Pt = mul(A.outer.reduce((m, p) => add(m, p), [0, 0] as Pt), 1 / A.outer.length);
	// An entry on the edge or just outside it (on the dock path) is moved to where that path enters the area.
	if (!inside(entry, A)) {
		const from = dock && len(sub(entry, dock)) > 0.05 ? dock : null;
		const v = from ? mul(sub(entry, from), 1 / len(sub(entry, from))) : null;
		let moved: Pt | null = null;
		if (from && v) {
			for (let t = 0; t < len(sub(entry, from)) + 40; t += 0.05) {
				const q = add(from, mul(v, t));
				if (inside(q, A)) {
					const q2 = add(q, mul(v, 0.3));
					moved = inside(q2, A) ? q2 : q;
					break;
				}
			}
		}
		if (!moved) {
			// nearest point inside, searching outward in rings
			for (let r = 0.1; r < 5 && !moved; r += 0.1)
				for (let i = 0; i < 36; i++) {
					const q = add(entry, mul(dir((i * Math.PI) / 18), r));
					if (inside(q, A)) {
						moved = q;
						break;
					}
				}
		}
		if (!moved) return { error: 'The entry point is too far outside the area. Put it where the dock path comes into the area.' };
		entry = moved;
		warnings.push('The entry point was outside the area, so the path starts where the dock path crosses into it.');
	}
	const h0 = P.entryHeading ?? (dock && len(sub(entry, dock)) > 0.05 ? angOf(sub(entry, dock)) : angOf(sub(centroid, entry)));
	{
		const first = rayHit(entry, dir(h0), A).t;
		if (first < 2)
			return {
				error: `Driving straight in from the dock, the machine meets the edge after only ${(first / FT).toFixed(1)} ft. Move the dock or the entry point so the line from the dock through the entry runs into open ground.`
			};
	}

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
	// The machine arrives from the dock heading h0 and can't spin yet. First spine: straight in.
	let entrySpine: PNode | null = null;
	let hub: Pt = entry; // the spin point, once a pad exists
	let hubD = -1; // its distance along the entry spine, -1 while there is nowhere to spin
	function entryFamily() {
		family(null);
		const L = reach(entry, dir(h0));
		entrySpine = child({ kind: 'spine', pts: [entry, add(entry, mul(dir(h0), Math.max(0.3, L)))], parent: null, attachD: 0, entry: 'hub', h0, label: 'Entry spine' }, false);
		endFamily();
	}
	// Short gentle ribs off both sides of the entry spine, out and back, until a spin circle is clear.
	function padFamily(Lp: number, ang: number) {
		const sp = entrySpine!;
		const step = s / Math.sin(ang);
		const dMax = Math.min(sp.len - 0.1, 2 * Lp + R * Math.tan(ang / 2) + 2 * halfFoot);
		for (const side of [1, -1]) {
			family(sp);
			const b = dir(h0 + side * ang);
			for (let d = 0; d <= dMax; d += step) {
				const ap = arc(pointAt(sp.pts, d).p, h0, side * ang, R),
					E = ap[ap.length - 1];
				if (!ap.every((p) => inside(p, A))) continue;
				const L = Math.min(Lp, reach(E, b));
				child({ kind: 'pad', pts: L > 0.05 ? ap.concat([add(E, mul(b, L))]) : ap, parent: sp, attachD: d, entry: 'arc', h0, straightFrom: polyLen(ap), label: `Turning pad rib ${side > 0 ? 'left' : 'right'}` }, false);
			}
			endFamily();
		}
	}
	/** First point along the entry spine where the whole spin circle is cleared. */
	function findSpin(): number {
		const sp = entrySpine!;
		for (let d = halfFoot; d <= sp.len; d += 0.1) if (spinOK(g, pointAt(sp.pts, d).p, halfFoot + g.cell)) return d;
		return -1;
	}
	function rootLine(h: number, kind: NodeKind, label: string): PNode | null {
		if (hubD < 0) return null;
		const d = dir(h),
			L = reach(hub, d);
		if (L < 0.3) return null;
		return child({ kind, pts: [hub, add(hub, mul(d, L))], parent: entrySpine, attachD: hubD, entry: 'spin', h0: h, label }, false);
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
	// Candidates are new spines (or corridors) straight out of the turning pad in every direction, plus
	// branch families off anything already plowed. Nothing is fixed in advance.
	commit(entryFamily);
	// Widen the start until there is room to spin: try gentle pad ribs, longer each time.
	for (const [Lp, angDeg] of [
		[P.pad, 30],
		[P.pad * 1.5, 30],
		[P.pad * 1.5, 45],
		[P.pad * 2.2, 45],
		[P.pad * 3, 60]
	]) {
		let found = -1;
		tryOut(() => {
			padFamily(Lp, (angDeg * Math.PI) / 180);
			found = findSpin();
		});
		if (found >= 0) {
			commit(() => padFamily(Lp, (angDeg * Math.PI) / 180));
			hubD = findSpin();
			hub = pointAt(entrySpine!.pts, hubD).p;
			break;
		}
	}
	if (hubD < 0)
		warnings.push('There is no room to spin near the entry, so new spines and corridors can only branch off the entry spine on gentle curves. Try a bigger turning pad or a smaller curve radius.');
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

	// ----- fine grid and distance to the nearest throw line, walking inside the area -----
	let fc = Math.min(cell, 0.1);
	while (((bb[2] - bb[0]) / fc) * ((bb[3] - bb[1]) / fc) > 400000) fc *= 1.4;
	const G = makeGrid(A, fc);
	const D = throwDistanceField(G, A, throwSet);
	const Dat = (p: Pt) => {
		const k = cellAt(G, p);
		return k >= 0 && G.ins[k] ? D[k] : Infinity;
	};
	/** Direction from p that gets closer to a throw line fastest, or null. */
	const towardLine = (p: Pt): Pt | null => {
		let best = Dat(p),
			dirB: Pt | null = null;
		for (let i = 0; i < 24; i++) {
			const v = dir((i * Math.PI) / 12),
				dv = Dat(add(p, mul(v, 0.6)));
			if (dv < best - 1e-9) {
				best = dv;
				dirB = v;
			}
		}
		return dirB;
	};
	const nodeD = (nd: PNode) => {
		let sum = 0,
			n = 0;
		const L = nd.len;
		for (let d = 0; d <= L; d += 0.5) {
			const v = Dat(pointAt(nd.pts, d).p);
			if (isFinite(v)) {
				sum += v;
				n++;
			}
		}
		return n ? sum / n : 0;
	};

	// ----- pass order: snow farthest from a throw line first, so it is relayed toward the line -----
	// A pass can only run once everything it drives on is cleared: its parent, and for lanes the
	// corridor's widening passes. The hub pad always comes first.
	const dOf = new Map<PNode, number>();
	for (const nd of nodes) dOf.set(nd, nd.kind === 'pad' ? Infinity : nodeD(nd));
	const deps = new Map<PNode, PNode[]>();
	for (const nd of nodes) {
		const dl: PNode[] = [];
		if (nd.parent) dl.push(nd.parent);
		if (nd.kind === 'lane') for (const o of nodes) if (o.kind === 'side' && o.parent === nd.parent) dl.push(o);
		if (nd.kind !== 'pad' && nd !== entrySpine) for (const o of nodes) if (o.kind === 'pad') dl.push(o);
		deps.set(nd, dl);
	}
	const done = new Set<PNode>(),
		order: PNode[] = [];
	while (order.length < nodes.length) {
		let pick: PNode | null = null;
		for (const nd of nodes) {
			if (done.has(nd) || !deps.get(nd)!.every((x) => done.has(x))) continue;
			if (!pick || dOf.get(nd)! > dOf.get(pick)!) pick = nd;
		}
		if (!pick) break;
		done.add(pick);
		order.push(pick);
	}

	// ----- driving between passes along cleared ground -----
	const chain = (nd: PNode | null) => {
		const c: PNode[] = [];
		while (nd) {
			c.unshift(nd);
			nd = nd.parent;
		}
		return c;
	};
	let curNode: PNode | null = null,
		curD = 0;
	const raw: Step[] = [];
	const move = (kind: StepKind, pts: Pt[], label: string) => {
		if (polyLen(pts) > 0.01) raw.push({ kind, pts, label });
	};
	const pivot = (at: Pt, heading: number, label: string) => {
		const onPad = hubD >= 0 && len(sub(at, hub)) < 0.05;
		raw.push({ kind: 'pivot', pts: [], at, heading, label: onPad ? 'Spin on the turning pad' : label, hub: onPad });
	};
	/** Drive from where the machine is to distance d on node T (T null: the entry point). */
	function goTo(T: PNode | null, d: number) {
		const a = chain(curNode),
			b = chain(T);
		let c = 0;
		while (c < a.length && c < b.length && a[c] === b[c]) c++;
		// back out of branches not shared with the target
		for (let i = a.length - 1; i >= c; i--) {
			const nd = a[i],
				from = i === a.length - 1 ? curD : a[i + 1].attachD;
			move('reverse', slice(nd.pts, from, 0), `Back up along ${nd.label.toLowerCase()}`);
			if (i > 0 && nd.entry === 'spin') pivot(nd.pts[0], pointAt(a[i - 1].pts, nd.attachD).h, 'Spin on the cleared corridor');
		}
		// along the shared node to where the target's branch leaves it
		if (c > 0) {
			const nd = b[c - 1],
				from = c === a.length ? curD : a[c].attachD,
				to = c === b.length ? d : b[c].attachD;
			if (to > from + 0.01) move('transit', slice(nd.pts, from, to), `Drive along cleared ${nd.label.toLowerCase()}`);
			else if (to < from - 0.01) move('reverse', slice(nd.pts, from, to), `Back up along ${nd.label.toLowerCase()}`);
		}
		// out along the target's branches
		for (let i = c; i < b.length; i++) {
			const nd = b[i],
				to = i === b.length - 1 ? d : b[i + 1].attachD;
			if (i > 0 && nd.entry === 'spin') pivot(pointAt(b[i - 1].pts, nd.attachD).p, nd.h0, 'Spin on the cleared corridor');
			move('transit', slice(nd.pts, 0, to), `Drive along cleared ${nd.label.toLowerCase()}`);
		}
		curNode = T;
		curD = d;
	}
	function runPass(nd: PNode, second: boolean) {
		goTo(nd.parent, nd.attachD);
		const pa = nd.parent ? pointAt(nd.parent.pts, nd.attachD) : null;
		if (nd.parent && nd.entry === 'spin') pivot(pa!.p, nd.h0, 'Spin on the cleared corridor');
		raw.push({ kind: 'plow', pts: nd.pts, label: (second ? 'Second pass: ' : '') + nd.label, warn: nd.warn, second });
		move('reverse', nd.pts.slice().reverse(), `Back up along ${nd.label.toLowerCase()}`);
		if (pa && nd.entry === 'spin') pivot(pa.p, pa.h, 'Spin on the cleared corridor');
	}

	// Merge back-to-back spins and drop spins that don't change heading.
	const seq: Step[] = [];
	let hd: number | null = null;
	function flush() {
		for (const st of raw) {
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
		raw.length = 0;
	}

	// ----- snow simulation: every plowing pass picks up the snow under its blade and throws it -----
	const snow = new Float32Array(G.ins.length);
	for (let k = 0; k < snow.length; k++) snow[k] = G.ins[k];
	const total = G.nIn;
	let snowOut = 0,
		snowWrong = 0;
	const st0 = G.cell * 0.6,
		landR = 0.35;
	const deposits = new Map<number, ThrowMark[]>(); // cell -> throws whose snow is lying there
	function simulate(from: number) {
		for (let idx = from; idx < seq.length; idx++) {
			const st = seq[idx];
			if (st.kind !== 'plow') continue;
			st.idx = idx;
			stamp(G, st.pts, hw, idx, false);
			const marks: ThrowMark[] = [];
			let along = 0,
				carry = 0,
				sinceThrow = 0,
				left0 = 0,
				right0 = 0;
			for (let q = 1; q < st.pts.length; q++) {
				const a = st.pts[q - 1],
					e = sub(st.pts[q], a),
					L = len(e);
				if (L < 1e-9) continue;
				const t = mul(e, 1 / L),
					n = left(t),
					h = angOf(t),
					nu = Math.ceil(L / st0),
					nv = Math.ceil((2 * hw) / st0);
				for (let u = 1; u <= nu; u++) {
					const c = add(a, mul(t, (L * u) / nu));
					for (let v = 0; v <= nv; v++) {
						const k = cellAt(G, add(c, mul(n, -hw + (2 * hw * v) / nv)));
						if (k >= 0 && snow[k] > 0) {
							carry += snow[k];
							snow[k] = 0;
							const dl = deposits.get(k);
							if (dl) {
								for (const m of dl)
									if (m.pickedStep == null) {
										m.pickedStep = idx;
										m.pickedD = along + (L * u) / nu;
									}
								deposits.delete(k);
							}
						}
					}
					const ds = L / nu;
					sinceThrow += ds;
					if (sinceThrow < 0.4 && !(q === st.pts.length - 1 && u === nu)) continue;
					// throw what the auger has picked up since the last throw
					const dAlong = along + (L * u) / nu;
					sinceThrow = 0;
					// Aim the chute (30° to 150° either side of travel, three throw lengths) at the spot that
					// gets the snow over a throw line, or failing that furthest toward one, never onto a wrong edge.
					const here = Dat(c);
					let best: { score: number; land: Pt; q: number; out: boolean; wrong: boolean; rel: number } | null = null;
					for (const sg of [1, -1])
						for (let deg = 30; deg <= 150; deg += 15)
							for (const f of [1, 0.66, 0.4]) {
								const rel = (sg * deg * Math.PI) / 180,
									td = dir(h + rel),
									r = P.throwDist * f,
									land = add(c, mul(td, r));
								const hit = rayHit(c, td, A);
								let score: number, q: number, out = false, wrong = false;
								if (hit.t < r) {
									const ok = hit.kind === 'outer' && (!throwSet.size || throwSet.has(hit.edge!));
									if (ok && !inside(land, A)) {
										score = 1000 + f; // over the line; the full throw clears it best
										q = 2;
										out = true;
									} else {
										score = -1000;
										q = -2;
										wrong = true;
									}
								} else {
									const kq = cellAt(G, land);
									const cleared = kq >= 0 && G.clr[kq] >= 0 && G.clr[kq] < idx;
									const gain = isFinite(here) ? here - Dat(land) : 0;
									score = gain - (cleared ? 20 : 0) - (gain < 0 ? 100 : 0);
									q = cleared ? -1 : 1;
								}
								if (!best || score > best.score) best = { score, land, q, out, wrong, rel };
							}
					const land = best!.land,
						mark: ThrowMark = { d: dAlong, p: c, to: land, q: best!.q, amount: carry };
					if (best!.rel > 0) left0 += carry;
					else right0 += carry;
					if (best!.out) snowOut += carry;
					else if (best!.wrong) snowWrong += carry;
					else {
						// spread the clump over the cells round the landing spot
						const ks: number[] = [];
						for (let dx = -landR; dx <= landR + 1e-9; dx += G.cell)
							for (let dy = -landR; dy <= landR + 1e-9; dy += G.cell) {
								if (dx * dx + dy * dy > landR * landR) continue;
								const kk = cellAt(G, [land[0] + dx, land[1] + dy]);
								if (kk >= 0 && G.ins[kk]) ks.push(kk);
							}
						if (ks.length)
							for (const kk of ks) {
								snow[kk] += carry / ks.length;
								const dl = deposits.get(kk);
								if (dl) dl.push(mark);
								else deposits.set(kk, [mark]);
							}
						else snowOut += carry; // lands just past a corner of the line
					}
					marks.push(mark);
					carry = 0;
				}
				along += L;
			}
			st.throwMarks = marks;
			st.chute = left0 >= right0 ? 'left' : 'right';
			st.badThrow = marks.some((m) => m.q < 0 && m.amount > 0.05);
		}
	}

	if (dock) move('transit', [dock, entry], 'Drive in from the dock');
	for (const nd of order) runPass(nd, false);
	goTo(null, 0);
	if (dock) move('reverse', [entry, dock], 'Back up to the dock');
	flush();
	simulate(0);

	// ----- second passes: re-plow cleared ground that got snow thrown back on it, far ones first -----
	let secondPasses = 0;
	const cellsOf = new Map<PNode, number[]>();
	const swept = (nd: PNode) => {
		let ks = cellsOf.get(nd);
		if (!ks) {
			const set = new Set<number>();
			for (let q = 1; q < nd.pts.length; q++) {
				const a = nd.pts[q - 1],
					e = sub(nd.pts[q], a),
					L = len(e);
				if (L < 1e-9) continue;
				const t = mul(e, 1 / L),
					n = left(t),
					nu = Math.ceil(L / st0),
					nv = Math.ceil((2 * hw) / st0);
				for (let u = 0; u <= nu; u++)
					for (let v = 0; v <= nv; v++) {
						const k = cellAt(G, add(add(a, mul(t, (L * u) / nu)), mul(n, -hw + (2 * hw * v) / nv)));
						if (k >= 0 && G.ins[k]) set.add(k);
					}
			}
			ks = [...set];
			cellsOf.set(nd, ks);
		}
		return ks;
	};
	const minRedo = 0.25 / (G.cell * G.cell); // a quarter square metre of snow, at the original depth
	for (let round = 0; round < 3; round++) {
		const redo = order.filter((nd) => swept(nd).reduce((s0, k) => s0 + snow[k], 0) >= minRedo);
		if (!redo.length) break;
		// far from the throw line first again; parents keep their place before children
		redo.sort((x, y) => dOf.get(y)! - dOf.get(x)!);
		const start = seq.length;
		if (dock) move('transit', [dock, entry], 'Drive in from the dock');
		for (const nd of redo) runPass(nd, true);
		goTo(null, 0);
		if (dock) move('reverse', [entry, dock], 'Back up to the dock');
		flush();
		simulate(start);
		secondPasses += redo.length;
	}

	let nClr = 0;
	for (let q = 0; q < G.ins.length; q++) if (G.ins[q] && G.clr[q] >= 0) nClr++;
	let snowLeft = 0;
	for (let k = 0; k < snow.length; k++) if (G.ins[k]) snowLeft += snow[k];

	let badSpin = 0,
		fieldSpins = 0;
	seq.forEach((st, idx) => {
		if (st.kind !== 'pivot') return;
		if (!st.hub) fieldSpins++;
		// a little slack for grid rounding at the circle's rim
		st.ok = spinOK(G, st.at!, halfFoot - G.cell, idx);
		if (!st.ok) badSpin++;
	});
	if (badSpin) warnings.push(`${badSpin} spins happen where the ground isn't fully cleared yet (red circles).`);

	const plowN = seq.filter((x) => x.kind === 'plow').length;
	const badThrow = seq.filter((x) => x.badThrow).length;
	if (!throwSet.size) warnings.push('No throw lines are marked, so snow is thrown toward the nearest edge. Mark throw edges to steer it.');
	if (snowWrong / total > 0.01) warnings.push(`${Math.round((100 * snowWrong) / total)}% of the snow goes over an edge that isn't a throw line or into a no-go zone (red ticks). Usually the throw is longer than the gap to that edge.`);
	if (snowLeft / total > 0.02) warnings.push(`${Math.round((100 * snowLeft) / total)}% of the snow is still on the ground at the end, mostly thrown back onto cleared ground.`);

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
		warnings.push(`About ${Math.round(unA / (FT * FT))} sq ft is not reached (red). Thin slivers along edges are normal; big patches need a looser curve limit, another entry point, or spin corridors.`);

	return {
		steps: seq,
		grid: G,
		entry,
		h0,
		hub: hubD >= 0 ? hub : null,
		hubD,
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
			badSpin,
			snowOut: snowOut / total,
			snowWrong: snowWrong / total,
			snowLeft: snowLeft / total,
			secondPasses
		}
	};
}

