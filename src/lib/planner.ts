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

import { shapeRings, ringsArea, ringsLen, inset, roundedRing, lapRing, offsetStretch, type LapRing } from './laps';
import { verifyRun } from './verify';
import { LEFT_COST, runEngine } from './engine';
import { splitParts, cornerSplits, laneSegs, growPart, corridorPlan, type CorridorPlan, type Part } from './cells';
export type Pt = [number, number];
/** 'corners' is a preview only: the split, spin corridors and corner spin zones, no plan */
export type Mode = 'curves' | 'spin' | 'lanes' | 'zones' | 'twostep' | 'ideal' | 'corners' | 'trident' | 'free' | 'ring' | 'blocks' | 'rake' | 'engine';

export interface Area {
	outer: Pt[];
	holes: Pt[][];
	throwEdges: number[];
	/** places where the real machine got stuck (Keith marks them): it never spins near them */
	stuck?: Pt[];
	/** Keith's own blocks of paths, run in this order (mode 'blocks') */
	blocks?: Block[];
}
/**
 * A block of paths Keith draws: 'lanes' back and forth across it with turns at the ends, 'sidewalk'
 * each pass forward in and back out along its own track, then over to the next, 'boundary' laps
 * round the area's edge (no shape: the area itself).
 */
export interface Block {
	type: 'lanes' | 'sidewalk' | 'boundary';
	name: string;
	pts?: Pt[];
	/** boundary: how many laps (each a pass width in, with the overlap) */
	laps?: number;
	/** the passes' direction (radians); default along the block's longest side */
	angle?: number;
}
/** how far round a marked stuck place no spin circle may reach, m */
export const STUCK_R = 0.6;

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
	/** Gentle curves: let branches leave at up to 90°, whatever the branch angle setting */
	allow90?: boolean;
	/** Straight lanes: lane direction to use (otherwise both of the best direction and the one across it are tried). */
	laneDir?: number;
	/** Ideal with turning spaces: the area cut into these parts, each with its own lane direction */
	rakeParts?: Part[];
	/** set on the retries with a smaller curve radius in a small area */
	noShrink?: boolean;
	/** Heading on arrival at the entry, when the machine comes in along a pathway. */
	entryHeading?: number;
	/** Two-step: drive out to a spin zone along one of the lanes, or straight at it on its own drive. */
	zoneAccess?: 'lane' | 'own';
	/** Laps round the edges at the end, inside to outside, the last one along the edge (0 to 3). */
	edgeLaps?: number;
	/** Edge ring first (Keith's fewest turn spots): a band of laps round the edge wide enough to spin in
	 *  anywhere, then lanes edge to edge with 90° turns in the band (built on the ideal's runner) */
	ringFirst?: boolean;
	/** internal: edge ring first with the old order (nearest lane next from the start), to compare */
	ringNear?: boolean;
	/** edge ring first: lanes furthest from a throw line first, sweeping toward it (Keith: snow only onto snow, toward the line) */
	ringThrow?: boolean;
	/** internal: edge ring first, the lane order to follow (segment number + 1, negative: the other way) */
	ringOrder?: number[];
	/** Fewest spin zones: tightest curve while carving the spin zones and corridors (m); the lanes keep radius. */
	zoneRadius?: number;
	/** Edge ring first / boundary laps: tightest curve the band's corners may turn (m); the laps follow the edge but never tighter */
	ringRadius?: number;
	/** trident turns: make a trident at every lane end that needs one, even where backing out is cheaper */
	padAlways?: boolean;
	/** turning-space prongs that stop within this of the edge go on to it (m) */
	fanStretch?: number;
	/** ideal with turning spaces: the fans' curve radius (m), separate from the curve limits */
	fanRadius?: number;
	/** Keith's rule: at the end of a pass with snow both sides, carve a trident (spin hole) and turn,
	 *  rather than back down the whole pass; back out only where no trident fits. Default on. */
	turnFirst?: boolean;
	/** a run goes on from this area to others: end on the turning pad, not out at the entry */
	stayAtHub?: boolean;
	/** Trident turns: the old turning pad at the entry instead of a trident at the end of the drive in */
	entryPad?: boolean;
	/** free search: which try this is (0: no randomness) */
	seed?: number;
	/** free search: how many tries */
	freeTries?: number;
	/** free search: how many part-made routes it keeps going at once */
	beam?: number;
	/** free search: plan strips of this many side-by-side passes at a time (0: single passes) */
	strip?: number;
	/** trident turns: a spine between throw lines on two sides (default on) */
	spine?: boolean;
	/** internal: the spine's middle line, found by findSpine */
	spineLine?: [Pt, Pt];
	/** free search: a learned model that scores the next pass and guesses what the snow left will take */
	model?: FreeModel;
	/** free search: told, for the finished route, what was on offer at each step and what it took */
	record?: (r: FreeRecord) => void;
	/** free mode, for teaching: the plowing passes of another route, in order; at each step the planner
	 *  takes the move closest to the next of them that still has snow (rules still checked) */
	guide?: Pt[][];
	/** free mode: try a trident turn at the end of each pass as well as backing out */
	tridents?: boolean;
	/** free mode in two stages: first carve the spin zones it chooses (each a drive out and a fan
	 *  of curves, plowed forward), then plow the passes, spinning only on cleared ground */
	zones?: boolean;
	/** path engine: what this try prefers (the rules are the same for all of them) */
	engineTry?: { dirs: number[]; neat: number; stop: number; regular: number; edgeFirst: number; far: number; extra: number };
	/** path engine: only try the k-th of every n preferences (the others are tried at the same time, elsewhere) */
	engineShare?: { k: number; n: number };
	/** two-stage free mode: the most spin zones it tries before the passes (default 4) */
	maxZones?: number;
}

/** Free search's learned model: weights on the features of a next pass (lower score is taken first)
 *  and on the features of the snow left (a guess of the driving it still takes, in metres). */
export interface FreeModel {
	w: number[];
	v: number[];
}
export interface FreeRecord {
	steps: { cand: number[][]; pick: number; state: number[]; costAt: number }[];
	cost: number;
}
/** what the hand-made rule weighs: its own cost per metre of snow (log), and a little bonus for
 *  going on beside the last pass; the rest start at nothing for the learning to set */
export const FREE_W0 = [1, Math.log(0.7), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...FREE_Z0()];
/** the spin zone choice (two-stage free mode), after the pass inputs: how far it is to get there,
 *  how many pass ends it serves, how far from a throw line, how far from the nearest zone made,
 *  near a corner; then for "no more zones": a flag, and that flag times the zones made so far */
function FREE_Z0() {
	return [0.3, -2, -0.3, -0.4, -0.5, 1.5, -2.5];
}
export const FREE_NW = 13;
export const FREE_V0 = [1.8, 0, 0, 0, 0];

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
	/** a drive over cleared ground with the blower running */
	blow?: boolean;
	/** a pass that clears room to spin: a spin zone, corridor, turning strip or turning pad */
	zone?: boolean;
	/** Ideal reference: a spin allowed anywhere, even where the real machine might get stuck */
	free?: boolean;
	/** heading at the end when it isn't the last stretch's direction (a curve round the middle of the tracks) */
	h1?: number;
	/** which way the spin turns: +1 counter-clockwise, -1 clockwise (the shorter way if not set) */
	way?: number;
	/** Fewest spin zones: drawn green (making room first) or red (a lane between the corridors) */
	tint?: 'green' | 'red';
	/** a spin whose `at` is the middle of the tracks it turns round, with the steps on either side lined up to it */
	centred?: boolean;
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
	/** all spinning, in quarter turns */
	turns: number;
	/** plowing distance over ground that was already cleared */
	replowD: number;
}

/** how good a path from the engine is, in metres of driving (less is better): snow that's thrown back
 *  counts as what plowing it again would take, and snow it doesn't clear for more than that */
export const engineScore = (s: { plowD: number; revD: number; trD: number; turns: number; coverage: number; areaM2: number; snowLeft: number }) =>
	s.plowD + s.revD + s.trD + s.turns * 3 * FT + (1 - s.coverage) * s.areaM2 * LEFT_COST + (s.snowLeft * s.areaM2) / (DEFAULTS.width * 0.67);

export interface PlanResult {
	steps: Step[];
	grid: Grid;
	/** where the plan starts and ends (moved inside the area if needed), and the heading there */
	entry: Pt;
	h0: number;
	/** the turning pad's spin point, if there is room for one */
	hub: Pt | null;
	hubD: number;
	/** it stops on the turning pad (stayAtHub) instead of driving out to the entry */
	endsAtHub?: boolean;
	/** edge ring first: the lane order it took (as ringOrder), for the repair pass */
	ringOrder?: number[];
	/** edge ring first: each lane's two ends, numbered as in ringOrder */
	ringSegs?: [Pt, Pt][];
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

/**
 * Yarbo Core (67 x 56 cm) with the snow blower module in front: about 106 x 72 cm overall, the
 * blade at the front. It spins round the middle of its tracks, which is the middle of the Core.
 */
export const CORE = { len: 0.67, wid: 0.56 };
/** How far the middle of the tracks is behind the front of the blower. */
export const pivotBack = (machineLen: number) => machineLen - CORE.len / 2;
/** The circle the machine sweeps when it spins: out to the blower's front corners. */
export const spinRadius = (machineLen: number, machineWid: number) => Math.hypot(pivotBack(machineLen), machineWid / 2);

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

export function pointAt(pts: Pt[], d: number): { p: Pt; h: number } {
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
export function slice(pts: Pt[], d0: number, d1: number): Pt[] {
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

/** Binary min-heap of (priority, value). */
export class Heap {
	private a: [number, number][] = [];
	get size() {
		return this.a.length;
	}
	push(p: number, v: number) {
		const a = this.a;
		a.push([p, v]);
		let i = a.length - 1;
		while (i > 0) {
			const q = (i - 1) >> 1;
			if (a[q][0] <= a[i][0]) break;
			[a[q], a[i]] = [a[i], a[q]];
			i = q;
		}
	}
	pop(): number {
		const a = this.a,
			top = a[0],
			last = a.pop()!;
		if (a.length) {
			a[0] = last;
			let i = 0;
			for (;;) {
				const l = 2 * i + 1,
					r = l + 1;
				let m = i;
				if (l < a.length && a[l][0] < a[m][0]) m = l;
				if (r < a.length && a[r][0] < a[m][0]) m = r;
				if (m === i) break;
				[a[m], a[i]] = [a[i], a[m]];
				i = m;
			}
		}
		return top[1];
	}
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

/**
 * The plan's spins are at spots whose whole spin circle is cleared. The real machine turns round the
 * middle of its tracks, so it drives on until that middle is over the spot before it spins, and after
 * the spin its blade sits `back` ahead of the spot in the new direction. Line up the drives on either
 * side of each spin with that. All of it stays inside the cleared circle, so nothing else changes.
 */
export function centreSpins(steps: Step[], back: number) {
	const u = (h: number): Pt => [Math.cos(h), Math.sin(h)];
	const near = (a: Pt, b: Pt) => len(sub(a, b)) < 0.05;
	const dot = (a: Pt, b: Pt) => a[0] * b[0] + a[1] * b[1];
	const trims = new Map<number, number>();
	const flip = (st: Step) => {
		st.kind = st.kind === 'reverse' ? 'transit' : 'reverse';
		if (st.kind === 'reverse') st.label = 'Back up a little on cleared ground';
		else st.label = 'Drive on a little over cleared ground';
	};
	// move the last point to E, dropping corners it passes
	const setEnd = (st: Step, E: Pt) => {
		const pts = st.pts.slice();
		const d0 = sub(pts[pts.length - 1], pts[pts.length - 2]);
		while (pts.length > 2 && dot(sub(E, pts[pts.length - 2]), sub(pts[pts.length - 2], pts[pts.length - 3])) < 0) pts.splice(pts.length - 2, 1);
		pts[pts.length - 1] = E;
		st.pts = pts;
		if (pts.length === 2 && dot(sub(E, pts[0]), d0) < 0 && st.kind !== 'plow') flip(st);
	};
	const setStart = (st: Step, S: Pt, i: number) => {
		const pts = st.pts.slice();
		const d0 = sub(pts[1], pts[0]),
			L0 = len(d0);
		if (st.kind === 'plow' && L0 > 1e-9) trims.set(i, dot(sub(S, pts[0]), d0) / L0);
		while (pts.length > 2 && dot(sub(pts[1], S), sub(pts[2], pts[1])) < 0) pts.splice(1, 1);
		pts[0] = S;
		st.pts = pts;
		if (pts.length === 2 && dot(sub(pts[1], S), d0) < 0) {
			if (st.kind === 'plow') st.kind = 'transit';
			else flip(st);
		}
	};
	steps.forEach((st, i) => {
		if (st.kind !== 'pivot' || st.centred) return;
		st.centred = true;
		const X = st.at!,
			f = st.from ?? st.heading!,
			t = st.heading!;
		const prev = steps[i - 1],
			next = steps[i + 1];
		if (prev && prev.kind !== 'pivot' && prev.pts.length >= 2 && near(prev.pts[prev.pts.length - 1], X)) setEnd(prev, add(X, mul(u(f), back)));
		if (next && next.kind !== 'pivot' && next.pts.length >= 2 && near(next.pts[0], X)) setStart(next, add(X, mul(u(t), back)), i + 1);
	});
	// the snow thrown along a pass is placed by distance from its start
	for (const [i, d] of trims) {
		const st = steps[i];
		if (st.throwMarks) st.throwMarks = st.throwMarks.map((m) => ({ ...m, d: Math.max(0, m.d - d) }));
	}
	for (const st of steps)
		if (st.throwMarks?.some((m) => m.pickedStep != null && trims.has(m.pickedStep)))
			st.throwMarks = st.throwMarks.map((m) => (m.pickedStep != null && trims.has(m.pickedStep) ? { ...m, pickedD: Math.max(0, (m.pickedD ?? 0) - trims.get(m.pickedStep)!) } : m));
}

/**
 * Which way it can spin round c from heading f to t without the body touching snow or leaving the
 * area: +1 counter-clockwise, -1 clockwise, 0 neither. The body reaches `ahead` in front of c (the
 * blower) and `behind` it (the back of the Core), `half` to each side. The shorter way is tried first.
 */
export function spinWay(g: Grid, c: Pt, f: number, t: number, ahead: number, behind: number, half: number, before = Infinity): number {
	const d = wrap(t - f);
	const R = Math.hypot(Math.max(ahead, behind), half);
	const i0 = Math.floor((c[0] - R - g.x0) / g.cell),
		i1 = Math.floor((c[0] + R - g.x0) / g.cell),
		j0 = Math.floor((c[1] - R - g.y0) / g.cell),
		j1 = Math.floor((c[1] + R - g.y0) / g.cell);
	// a little slack for grid rounding along the outline
	const sl = 0.5 * g.cell;
	const bad = (k: number) => !g.ins[k] || (before === Infinity ? !isClear(g, k) : !(g.clr[k] >= 0 && g.clr[k] < before));
	const ok = (sg: number) => {
		const total = sg > 0 ? (d >= 0 ? d : d + 2 * Math.PI) : d <= 0 ? -d : 2 * Math.PI - d;
		const n = Math.max(1, Math.ceil(total / 0.06));
		for (let j = j0; j <= j1; j++)
			for (let i = i0; i <= i1; i++) {
				const dx = g.x0 + (i + 0.5) * g.cell - c[0],
					dy = g.y0 + (j + 0.5) * g.cell - c[1];
				if (dx * dx + dy * dy > R * R) continue;
				if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) {
					// off the grid is outside the area: only a problem if the body goes there
				}
				let hit = false;
				for (let q = 0; q <= n && !hit; q++) {
					const a = f + (sg * total * q) / n,
						x = Math.cos(a) * dx + Math.sin(a) * dy,
						y = -Math.sin(a) * dx + Math.cos(a) * dy;
					if (x <= ahead - sl && x >= -behind + sl && Math.abs(y) <= half - sl) hit = true;
				}
				if (!hit) continue;
				if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return false;
				if (bad(j * g.nx + i)) return false;
			}
		return true;
	};
	const first = d >= 0 ? 1 : -1;
	if (ok(first)) return first;
	if (ok(-first)) return -first;
	return 0;
}

/** True when every snow cell under the machine's spin circle is already cleared. */
/** Keith: a small leftover piece of snow doesn't stop a spin or a back-up (m², about a 22 cm square) */
export const SLIVER = 0.05;
export function spinOK(g: Grid, p: Pt, r: number, before = Infinity, tol = 0): boolean {
	let snow = 0;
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
			if (before === Infinity ? !isClear(g, k) : !(g.clr[k] >= 0 && g.clr[k] < before)) {
				snow += g.cell * g.cell;
				if (snow > tol) return false;
			}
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
 * Lane direction with the fewest separate straight lanes (so the fewest turns) when the area is
 * swept with parallel lines s apart; ties go to the shorter total length.
 */
function laneAngle(A: Shape, s: number): number {
	let best = { n: Infinity, L: Infinity, th: 0 };
	const polys = [A.outer, ...A.holes];
	for (let deg = 0; deg < 180; deg += 5) {
		const th = (deg * Math.PI) / 180,
			d = dir(th),
			n = left(d);
		let lo = Infinity,
			hi = -Infinity;
		for (const p of A.outer) {
			const v = p[0] * n[0] + p[1] * n[1];
			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
		}
		let cnt = 0,
			tot = 0;
		for (let off = lo + s / 2; off < hi; off += s) {
			const o = mul(n, off),
				ts: number[] = [];
			for (const poly of polys)
				for (let i = 0; i < poly.length; i++) {
					const a = poly[i],
						b = poly[(i + 1) % poly.length],
						e = sub(b, a),
						den = cross(d, e);
					if (Math.abs(den) < 1e-12) continue;
					const w = sub(a, o),
						t = cross(w, e) / den,
						u = cross(w, d) / den;
					if (u >= 0 && u < 1) ts.push(t);
				}
			ts.sort((x, y) => x - y);
			for (let k = 0; k + 1 < ts.length; k += 2) {
				const L = ts[k + 1] - ts[k];
				if (L > 0.5) {
					cnt++;
					tot += L;
				}
			}
		}
		if (cnt < best.n || (cnt === best.n && tot < best.L - 1e-6)) best = { n: cnt, L: tot, th };
	}
	return best.th;
}

/**
 * entry: where the dock path enters the area. dock: the charging station, usually outside the area;
 * the machine drives in from it in a straight line, so its heading at the entry is dock -> entry.
 */
export function plan(area: Area, entry: Pt, opts: Partial<PlanOptions> = {}, dock: Pt | null = null): PlanResult | { error: string } {
	const r = planDir(area, entry, opts, dock);
	if (opts.noShrink || 'error' in r || r.hub || opts.mode === 'engine') return r;
	// No room for a turning pad with curves this wide (a small area): try tighter curves here only,
	// halving down to 2 ft, and keep the first that has room to spin.
	const R0 = opts.radius ?? DEFAULTS.radius;
	let best: { r: PlanResult; R: number } | null = null;
	for (let Rr = R0 / 2; Rr >= 2 * FT - 1e-9; Rr /= 2) {
		const r2 = planDir(area, entry, { ...opts, radius: Rr, noShrink: true }, dock);
		if ('error' in r2 || !r2.hub) continue;
		const score = (x: PlanResult) => x.stats.coverage - 0.5 * x.stats.badSpin / Math.max(1, x.stats.pivots);
		if (!best || score(r2) > score(best.r) + 0.01) best = { r: r2, R: Rr };
	}
	if (!best || best.r.stats.coverage <= r.stats.coverage) return r;
	const r2 = best.r;
	r2.warnings = r2.warnings.filter((w) => !w.startsWith('There is no room to spin'));
	r2.warnings.unshift(`This area is too small to turn with ${Math.round(R0 / FT)} ft curves, so it uses ${Math.round((best.R / FT) * 10) / 10} ft curves here.`);
	return r2;
}

/**
 * Trident turns with throw lines on two sides: a spine where the snow splits between them. The lanes
 * run across the spine from one throw line to the other, so each half is thrown out its own side.
 * Picks the lane direction where most of the lane length has a throw line at both ends, and fits a
 * straight spine through the middles of those lanes. Null where there's no such direction.
 */
export function findSpine(A: Shape, throwSet: Set<number>, s: number, hw: number, M: number): { th: number; line: [Pt, Pt] } | null {
	if (throwSet.size < 2 || A.outer.length < 3) return null;
	const n = A.outer.length;
	const tE = A.outer.map((a, i) => [a, A.outer[(i + 1) % n]] as [Pt, Pt]).filter((_, i) => throwSet.has(i));
	const sd = (p: Pt, a: Pt, b: Pt) => {
		const e = sub(b, a),
			L2 = e[0] * e[0] + e[1] * e[1] || 1e-12;
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1]) / L2));
		return len(sub(p, add(a, mul(e, t))));
	};
	const d2 = (a: Pt, b: Pt) => a[0] * b[0] + a[1] * b[1];
	const unit = (v: Pt): Pt => mul(v, 1 / (len(v) || 1));
	// throw sides: runs of throw edges that carry on in about the same direction
	const E = A.outer.map((a, i) => ({ a, b: A.outer[(i + 1) % n], i }));
	const cont = (i: number) => {
		const e0 = E[(i - 1 + n) % n],
			e1 = E[i];
		return throwSet.has(e0.i) && throwSet.has(e1.i) && d2(unit(sub(e0.b, e0.a)), unit(sub(e1.b, e1.a))) > Math.cos((35 * Math.PI) / 180);
	};
	let st = 0;
	while (st < n && cont(st)) st++;
	if (st === n) st = 0;
	const sides: { edges: [Pt, Pt][]; d: Pt; L: number }[] = [];
	for (let k = 0; k < n; k++) {
		const e = E[(st + k) % n];
		if (!throwSet.has(e.i)) continue;
		if (k > 0 && cont(e.i) && sides.length) sides[sides.length - 1].edges.push([e.a, e.b]);
		else sides.push({ edges: [[e.a, e.b]], d: [0, 0], L: 0 });
	}
	for (const sdg of sides) {
		sdg.d = unit(sub(sdg.edges[sdg.edges.length - 1][1], sdg.edges[0][0]));
		sdg.L = sdg.edges.reduce((m, [a, b]) => m + len(sub(b, a)), 0);
	}
	const near = (p: Pt, sdg: { edges: [Pt, Pt][] }) => Math.min(...sdg.edges.map(([a, b]) => sd(p, a, b))) < M + hw + 0.4;
	const Q = inset(shapeRings(A.outer, A.holes), M);
	let best: { th: number; line: [Pt, Pt]; score: number } | null = null;
	// two throw sides facing each other: the lanes run straight across from one to the other
	for (let ia = 0; ia < sides.length; ia++)
		for (let ib = ia + 1; ib < sides.length; ib++) {
			const SA = sides[ia],
				SB = sides[ib];
			if (d2(SA.d, SB.d) > -0.6) continue;
			const axis = unit(sub(SA.d, SB.d));
			const th = Math.atan2(axis[1], axis[0]) + Math.PI / 2,
				u: Pt = [Math.cos(th), Math.sin(th)],
				nn: Pt = [-u[1], u[0]];
			const rows = laneSegs(Q, th, s, hw);
			const ok: ({ v: number; w: number; L: number } | null)[] = rows.map((row) => {
				let lo: [Pt, Pt] | null = null;
				for (const sg of row) if (!lo || len(sub(sg[1], sg[0])) > len(sub(lo[1], lo[0]))) lo = sg;
				if (!lo) return null;
				const L = len(sub(lo[1], lo[0]));
				// long enough to have a spine to cross and a trident at each end
				if (L < 4 || !((near(lo[0], SA) && near(lo[1], SB)) || (near(lo[0], SB) && near(lo[1], SA)))) return null;
				return { v: d2(lo[0], nn), w: (d2(lo[0], u) + d2(lo[1], u)) / 2, L };
			});
		// the longest run of lanes next to each other that qualify (a gap of one lane is fine)
		let run: { v: number; w: number; L: number }[] = [],
			cur: { v: number; w: number; L: number }[] = [],
			gap = 0;
		for (const q of ok) {
			if (q) {
				cur.push(q);
				gap = 0;
			} else if (++gap > 1) {
				if (cur.length > run.length) run = cur;
				cur = [];
			}
		}
		if (cur.length > run.length) run = cur;
		const score = run.reduce((m, q) => m + q.L, 0);
		if (run.length < 6 || (best && score <= best.score)) continue;
		// straight line w = a + b v through the middles
		const N = run.length,
			mv = run.reduce((m, q) => m + q.v, 0) / N,
			mw = run.reduce((m, q) => m + q.w, 0) / N;
		let sxx = 0,
			sxy = 0;
		for (const q of run) {
			sxx += (q.v - mv) ** 2;
			sxy += (q.v - mv) * (q.w - mw);
		}
		const b = sxx > 1e-9 ? sxy / sxx : 0;
		const at = (v: number): Pt => add(mul(nn, v), mul(u, mw + b * (v - mv)));
		const v0 = Math.min(...run.map((q) => q.v)) - s / 2,
			v1 = Math.max(...run.map((q) => q.v)) + s / 2;
		best = { th, line: [at(v0), at(v1)], score };
		}
	return best && { th: best.th, line: best.line };
}

/**
 * Edge ring first, the repair pass (Keith: trace the plan, fix the weak spots, plan again). The finished
 * lane order is looked over for the costliest hops between lanes; other orders that would shorten
 * them (a stretch of lanes taken the other way round, or one lane moved elsewhere) are tried by
 * planning the whole area again, and each change is kept only if it really costs less.
 */
function ringRepair(
	area: Area,
	entry: Pt,
	opts: Partial<PlanOptions>,
	dock: Pt | null,
	r0: PlanResult,
	idx: number,
	dirs: (number | undefined)[],
	effort: (r: PlanResult) => number
): PlanResult {
	const base = { ...opts, laneDir: dirs[Math.floor(idx / 2)], ringNear: idx % 2 === 1 };
	let cur = r0;
	for (let round = 0; round < 6; round++) {
		const ord = cur.ringOrder,
			S = cur.ringSegs;
		if (!ord || !S || ord.length < 3) break;
		const st = (e: number) => (e > 0 ? S[e - 1][0] : S[-e - 1][1]),
			en = (e: number) => (e > 0 ? S[e - 1][1] : S[-e - 1][0]),
			c = (x: number, y: number) => len(sub(en(x), st(y)));
		const n = ord.length,
			moves: { gain: number; o: number[] }[] = [];
		// what each hop from one lane to the next really cost in the plan (getting round, spins, backing)
		const hop = new Array(n).fill(0),
			lastOf = new Array(n + 1).fill(-1),
			firstOf = new Array(n + 1).fill(-1);
		cur.steps.forEach((x, i) => {
			const m = x.kind === 'plow' ? /^Lane (\d+)$/.exec(x.label) : null;
			if (!m) return;
			const k = +m[1];
			if (k > n) return;
			if (firstOf[k] < 0) firstOf[k] = i;
			lastOf[k] = i;
		});
		for (let k = 1; k < n; k++)
			if (lastOf[k] >= 0 && firstOf[k + 1] > lastOf[k])
				for (let i = lastOf[k] + 1; i < firstOf[k + 1]; i++) {
					const x = cur.steps[i];
					hop[k - 1] += x.kind === 'pivot' ? 0.5 : polyLen(x.pts);
				}
		// the weak spots: the costliest hops, worst first
		const weak = hop
			.map((v, i) => ({ v, i }))
			.filter((x) => x.v > 3)
			.sort((x, y) => y.v - x.v)
			.slice(0, 4);
		for (const { v, i } of weak) {
			// after lane i, a lane that starts near where lane i ends, moved there (either way round), or
			// the stretch from i+1 to it taken the other way round
			const E = en(ord[i]);
			const near = ord
				.map((e, m) => ({ m, e, d: Math.min(len(sub(st(e), E)), len(sub(st(-e), E))) }))
				.filter((x) => x.m > i + 1)
				.sort((x, y) => x.d - y.d)
				.slice(0, 3);
			for (const { m, e, d } of near) {
				const ee = len(sub(st(e), E)) <= len(sub(st(-e), E)) ? e : -e;
				// (only up to the change: from there on it picks its own way again)
				moves.push({ gain: v - d, o: [...ord.slice(0, i + 1), ee] });
				moves.push({ gain: v - d - 0.1, o: [...ord.slice(0, i + 1), ...ord.slice(i + 1, m + 1).reverse().map((x) => -x)] });
			}
		}
		moves.sort((x, y) => y.gain - x.gain);
		let better: PlanResult | null = null;
		for (const mv of moves.slice(0, 5)) {
			const r = planOne(area, entry, { ...base, ringOrder: mv.o }, dock);
			if ('error' in r) continue;
			if (r.stats.badSpin <= cur.stats.badSpin && r.stats.coverage >= cur.stats.coverage - 0.005 && effort(r) < effort(cur) - 0.5) {
				better = r;
				break;
			}
		}
		if (!better) break;
		cur = better;
	}
	return cur;
}

function planDir(area: Area, entry: Pt, opts: Partial<PlanOptions> = {}, dock: Pt | null = null): PlanResult | { error: string } {
	if (opts.mode === 'free' && opts.seed === undefined) {
		// several tries, the first without randomness; keep the cheapest that clears about as much as any
		const rs = Array.from({ length: Math.max(1, opts.freeTries ?? 4) }, (_, i) => planOne(area, entry, { ...opts, seed: i }, dock)).filter((x): x is PlanResult => !('error' in x));
		if (!rs.length) return planOne(area, entry, { ...opts, seed: 0 }, dock);
		const effort = (x: PlanResult) => x.stats.plowD + x.stats.revD + x.stats.trD + x.stats.turns * 3 * FT;
		const covMax = Math.max(...rs.map((x) => x.stats.coverage));
		return rs.filter((x) => x.stats.coverage >= covMax - 0.01).reduce((x, y) => (effort(y) < effort(x) ? y : x));
	}
	if (opts.mode === 'corners' || opts.mode === 'trident') {
		// where the parts and corridors can't be reached, the area is planned as straight lanes instead
		if (opts.mode === 'trident' && opts.laneDir === undefined && opts.spine !== false && !opts.spineLine) {
			// throw lines on two sides: a spine between them first, then lanes across it
			const P0: PlanOptions = { ...DEFAULTS, ...opts };
			const sp = findSpine({ outer: area.outer, holes: area.holes ?? [] }, new Set(area.throwEdges ?? []), P0.width - P0.overlap, P0.width / 2, P0.margin);
			if (sp) {
				const rs = planOne(area, entry, { ...opts, laneDir: sp.th, spineLine: sp.line }, dock);
				if (!('error' in rs) && rs.stats.coverage >= 0.95) return rs;
			}
		}
		let r = planOne(area, entry, opts, dock);
		if (opts.mode === 'trident' && opts.laneDir === undefined && (area.outer?.length ?? 0) >= 3) {
			// like the ideal: split into parts, or one direction either way, whichever clears most for least
			const P0: PlanOptions = { ...DEFAULTS, ...opts };
			const a = laneAngle({ outer: area.outer, holes: area.holes ?? [] }, P0.width - P0.overlap);
			const tries = (o: Partial<PlanOptions>, r0?: PlanResult | { error: string }) =>
				[r0 ?? planOne(area, entry, o, dock), planOne(area, entry, { ...o, laneDir: a }, dock), planOne(area, entry, { ...o, laneDir: a + Math.PI / 2 }, dock)].filter(
					(x): x is PlanResult => !('error' in x)
				);
			const rs = tries(opts, r);
			// and with the old turning pad at the entry, where the trident at the end of the drive in leaves parts it can't get to
			if (!opts.entryPad) rs.push(...tries({ ...opts, entryPad: true }));
			// tridents only where they beat backing out, unless that leaves snow it can't get to: then a
			// trident at every lane end that needs one
			if (!rs.length || Math.max(...rs.map((x) => x.stats.coverage)) < 0.95) rs.push(...tries({ ...opts, padAlways: true }), ...(opts.entryPad ? [] : tries({ ...opts, padAlways: true, entryPad: true })));
			if (rs.length) {
				const effort = (x: PlanResult) => x.stats.plowD + x.stats.revD + x.stats.trD + x.stats.turns * 3 * FT;
				const covMax = Math.max(...rs.map((x) => x.stats.coverage));
				r = rs.filter((x) => x.stats.coverage >= covMax - 0.01).reduce((x, y) => (effort(y) < effort(x) ? y : x));
			}
		}
		if (!('error' in r) && (r.stats.coverage >= 0.9 || opts.mode === 'trident')) return r;
		const r2 = planDir(area, entry, { ...opts, mode: 'lanes' }, dock);
		if ('error' in r2 || (!('error' in r) && r2.stats.coverage < r.stats.coverage + 0.03)) return r;
		r2.warnings.unshift(
			`${opts.mode === 'trident' ? 'Trident turns' : 'Fewest spin zones'} only reached ${'error' in r ? 0 : Math.round(r.stats.coverage * 100)}% here, so this area uses Straight lanes instead.`
		);
		return r2;
	}
	if (opts.mode === 'blocks') {
		if (area.blocks?.length) return planOne(area, entry, opts, dock);
		const r = plan(area, entry, { ...opts, mode: 'lanes' }, dock);
		if (!('error' in r)) r.warnings.unshift('No blocks drawn in this area yet, so it uses Straight lanes.');
		return r;
	}
	if (opts.mode === 'ring' && opts.laneDir === undefined && (area.outer?.length ?? 0) >= 3) {
		// edge ring first: the lane direction that turns only on cleared ground, then the cheapest. Where
		// the ring doesn't fit well enough (a small or narrow area), the best of the other patterns.
		const P0: PlanOptions = { ...DEFAULTS, ...opts };
		const a = laneAngle({ outer: area.outer, holes: area.holes ?? [] }, P0.width - P0.overlap);
		const effort = (r: PlanResult) => r.stats.plowD + r.stats.revD + r.stats.trD + r.stats.turns * 3 * FT;
		// clears about as much as the best, then fewest spins on snow, then least driving
		// with throw lines (Keith): snow goes out over a throw line or onto snow toward it, so the plans that
		// get about as much out as the best come first
		const tE = (area.throwEdges ?? []).filter((i) => i >= 0 && i < area.outer.length);
		// share of the snow thrown onto cleared ground or over an edge that isn't a throw line
		const badThrows = (r: PlanResult) => {
			let bad = 0,
				all = 0;
			for (const st of r.steps) for (const m of st.throwMarks ?? []) {
				all += m.amount;
				if (m.q < 0) bad += m.amount;
			}
			return all > 0 ? bad / all : 0;
		};
		const pick = (rs: PlanResult[]) => {
			const covMax = Math.max(...rs.map((r) => r.stats.coverage));
			let ok = rs.filter((r) => r.stats.coverage >= covMax - 0.03);
			if (tE.length) {
				const vMin = Math.min(...ok.map(badThrows));
				ok = ok.filter((r) => badThrows(r) <= vMin + 0.01);
			}
			const bMin = Math.min(...ok.map((r) => r.stats.badSpin));
			return ok.filter((r) => r.stats.badSpin === bMin).reduce((x, y) => (effort(y) < effort(x) ? y : x));
		};
		// each lane direction, sweeping from the far end back to the entry or nearest lane first
		const rs = [undefined, a, a + Math.PI / 2]
			.flatMap((d) => [false, true].map((near) => planOne(area, entry, { ...opts, laneDir: d, ringNear: near }, dock)))
			.filter((r): r is PlanResult => !('error' in r));
		// throw lines: also the sweep from furthest to nearest the line, with lanes along the longest throw line too
		const nBase = rs.length;
		if (tE.length && tE.length < area.outer.length) {
			const o = area.outer,
				ti = tE.reduce((x, y) => (len(sub(o[(y + 1) % o.length], o[y])) > len(sub(o[(x + 1) % o.length], o[x])) ? y : x)),
				ta = angOf(sub(o[(ti + 1) % o.length], o[ti]));
			for (const d of [undefined, a, a + Math.PI / 2, ta]) {
				const r = planOne(area, entry, { ...opts, laneDir: d, ringThrow: true }, dock);
				if (!('error' in r)) rs.push(r);
			}
		}
		let best = rs.length ? pick(rs) : null;
		if (best && rs.indexOf(best) < nBase) best = ringRepair(area, entry, opts, dock, best, rs.indexOf(best), [undefined, a, a + Math.PI / 2], effort);
		// the band pays on wide areas; on narrow ones another pattern may cost less, so the cheaper wins
		// (Trident turns is slow, so only where neither the ring nor lanes do the job cleanly)
		const clean = (r: PlanResult | null) => !!r && r.stats.badSpin === 0 && r.stats.coverage >= 0.9;
		const lanes = plan(area, entry, { ...opts, mode: 'lanes' }, dock);
		const lanesR = 'error' in lanes ? null : lanes;
		const tri = clean(best) || clean(lanesR) ? null : plan(area, entry, { ...opts, mode: 'trident' }, dock);
		const others = [tri && !('error' in tri) ? tri : null, lanesR].filter((r): r is PlanResult => !!r);
		const all = [...(best ? [best] : []), ...others];
		if (!all.length) return planOne(area, entry, opts, dock);
		const b = pick(all);
		const why = !best || best.stats.coverage < 0.9 || best.stats.badSpin > 0 ? `doesn't fit here${(opts.ringRadius ?? 0) > 2.2 ? ' with corners this wide (try a smaller Edge ring corner curve)' : ''}` : 'costs more here';
		if (b !== best) b.warnings.unshift(`The edge ring ${why}, so this area uses ${b === lanesR ? 'Straight lanes' : 'Trident turns'} instead.`);
		return b;
	}
	if (opts.mode === 'engine' && !opts.engineTry && (area.outer?.length ?? 0) >= 3) {
		// the engine keeps to the rules whatever it prefers, so try a few preferences and keep the plan
		// that clears about as much as any for the least driving and the least snow left lying
		const o = area.outer,
			es = o.map((a, i) => sub(o[(i + 1) % o.length], a)).sort((a, b) => len(b) - len(a)),
			long = angOf(es[0]);
		const other = es.find((e) => Math.abs(Math.sin(angOf(e) - long)) > 0.3),
			b = other ? angOf(other) : long + Math.PI / 2;
		const x = long + Math.PI / 2,
			hIn = opts.entryHeading ?? (dock && len(sub(entry, dock)) > 0.05 ? angOf(sub(entry, dock)) : long);
		// (rows along the longest edge and along the next one that runs another way: an L gets rows in both arms)
		const base = { neat: 1.5, stop: 0.8, regular: 0.3, edgeFirst: 0, far: 0 };
		const all = [
			{ ...base, dirs: [long, b] },
			{ ...base, dirs: [long] },
			{ ...base, dirs: [long, b], neat: 1 },
			{ ...base, dirs: [x], neat: 1 },
			{ ...base, dirs: [hIn], neat: 1 },
			{ ...base, dirs: [long, b], regular: 0.6 },
			{ ...base, dirs: [b] },
			{ ...base, dirs: [long, x], neat: 1, far: 0.02 }
		];
		// (fewer in a big area, where each takes longer; with others at work on it too, more time for each)
		const m2 = Math.abs(o.reduce((m, p, i) => m + p[0] * o[(i + 1) % o.length][1] - o[(i + 1) % o.length][0] * p[1], 0)) / 2,
			sh = opts.engineShare ?? { k: 0, n: 1 },
			each = m2 < 80 ? 4 : m2 < 150 ? 2 : 1,
			tries = all.filter((_, i) => i % sh.n === sh.k % sh.n).slice(0, sh.n > 1 ? each : Math.max(2, each)).map((t) => ({ ...t, extra: sh.n > 1 ? 400 / each : 150 }));
		const rs: PlanResult[] = [];
		for (const engineTry of tries) {
			const r = planOne(area, entry, { ...opts, engineTry }, dock);
			if (!('error' in r)) rs.push(r);
			// (a part no try can get to, such as a drive too narrow to turn in: more tries won't either)
			const cs = rs.map((x) => x.stats.coverage);
			if (cs.length >= 3 && Math.max(...cs) < 0.9 && Math.max(...cs) - Math.min(...cs) < 0.05) break;
		}
		if (!rs.length) return planOne(area, entry, { ...opts, engineTry: tries[0] }, dock);
		return rs.reduce((x, y) => (engineScore(y.stats) < engineScore(x.stats) ? y : x));
	}
	if (opts.mode === 'rake' && opts.laneDir === undefined && (area.outer?.length ?? 0) >= 3) {
		// ideal with turning spaces: the lanes along the way in from the entry (so the first lane starts
		// there), the fewest lanes, or across them; clears about as much, then fewest spins on snow, then least driving
		const P0: PlanOptions = { ...DEFAULTS, ...opts };
		const a = laneAngle({ outer: area.outer, holes: area.holes ?? [] }, P0.width - P0.overlap);
		const cen = area.outer.reduce((t, q) => add(t, mul(q, 1 / area.outer.length)), [0, 0] as Pt);
		const hIn = opts.entryHeading ?? (dock && len(sub(entry, dock)) > 0.05 ? angOf(sub(entry, dock)) : angOf(sub(cen, entry)));
		// Keith: as few turning spaces as possible, so long lanes. Also the longest edge's direction, and
		// the area split into parts, each with its own (long) direction
		const o = area.outer;
		let le = 0,
			ld = a;
		for (let i = 0; i < o.length; i++) {
			const v = sub(o[(i + 1) % o.length], o[i]);
			if (len(v) > le) {
				le = len(v);
				ld = angOf(v);
			}
		}
		const dirs: (number | undefined)[] = [hIn, a, a + Math.PI / 2, ld, undefined];
		const rs = dirs.map((d) => planOne(area, entry, { ...opts, laneDir: d }, dock)).filter((r): r is PlanResult => !('error' in r));
		// Keith: split an L in two at its inside corner, each part its own long way; the part the entry is
		// in may also run along the way in, so the first lane starts at the entry
		const sp = P0.width - P0.overlap;
		const css = cornerSplits([area.outer, ...(area.holes ?? [])], sp, P0.width / 2, 20, [hIn]);
		const along = css.filter((c) => Math.abs(Math.sin(c.cut - hIn)) < 0.01).slice(0, 2);
		const dE = (pt: Part) => {
			let m = Infinity;
			for (const r of pt.rings)
				for (let i = 0; i < r.length; i++) {
					const a0 = r[i],
						e = sub(r[(i + 1) % r.length], a0),
						t = Math.max(0, Math.min(1, ((entry[0] - a0[0]) * e[0] + (entry[1] - a0[1]) * e[1]) / (e[0] * e[0] + e[1] * e[1] || 1)));
					m = Math.min(m, len(sub(entry, add(a0, mul(e, t)))));
				}
			return m;
		};
		// (a hair off the way in, either side: which lane lines up with the entry decides a lot)
		const jit = [0.3, -0.3, 0.7].map((d) => (d * Math.PI) / 180);
		for (const cs of [...along, ...css.filter((c) => !along.includes(c)).slice(0, 1)]) {
			const ie = dE(cs.parts[0]) <= dE(cs.parts[1]) ? 0 : 1;
			const variants: Part[][] = along.includes(cs) ? [] : [cs.parts];
			for (const d of along.includes(cs) ? jit : jit.slice(0, 1)) variants.push(cs.parts.map((pt, i) => (i === ie ? { ...pt, th: hIn + d } : pt)));
			for (const v of variants) {
				const r = planOne(area, entry, { ...opts, laneDir: v[0].th, rakeParts: v }, dock);
				if (!('error' in r)) rs.push(r);
			}
		}
		if (!rs.length) return planOne(area, entry, opts, dock);
		const effort = (r: PlanResult) => r.stats.plowD + r.stats.revD + r.stats.trD + r.stats.turns * 3 * FT;
		// turning spaces made: one per lane end it turns at
		const spaces = (r: PlanResult) => r.steps.filter((st) => st.kind === 'plow' && /^Lane \d/.test(st.label)).length;
		// Keith: the rule checker has the last word. Among the tries that clear about as much as any, only
		// those with the fewest rule breaks are kept
		const cov0 = Math.max(...rs.map((r) => r.stats.coverage));
		const breaks = new Map<PlanResult, number>();
		for (const r of rs) {
			if (r.stats.coverage < cov0 - 0.1) continue;
			const sts = r.steps.map((st) => ({ ...st, pts: st.pts.slice() }));
			centreSpins(sts, pivotBack(P0.machineLen));
			breaks.set(r, verifyRun({ steps: sts, areas: [{ outer: area.outer, holes: area.holes ?? [] }], paths: [], dock: null, width: P0.width, machineLen: P0.machineLen, machineWid: P0.machineWid, back: pivotBack(P0.machineLen), radius: P0.radius, fanRadius: P0.fanRadius ?? 0.9 }).length);
		}
		const brMin = Math.min(...breaks.values());
		const rs2 = rs.filter((r) => breaks.get(r) === brMin);
		const covMax = Math.max(...rs2.map((r) => r.stats.coverage));
		// Keith prefers the fewest turning spaces: a plan that clears nearly as much with fewer of them wins
		const ok = rs2.filter((r) => r.stats.coverage >= covMax - 0.04);
		const bMin = Math.min(...ok.map((r) => r.stats.badSpin));
		const ok2 = ok.filter((r) => r.stats.badSpin <= bMin + 1);
		const b = ok2.reduce((x, y) => (spaces(y) < spaces(x) || (spaces(y) === spaces(x) && effort(y) < effort(x)) ? y : x));
		return b;
	}
	if (opts.mode === 'ideal' && opts.laneDir === undefined && (area.outer?.length ?? 0) >= 3) {
		// the ideal reference keeps whichever is cheapest: split into parts, or one direction either way
		const P0: PlanOptions = { ...DEFAULTS, ...opts };
		const a = laneAngle({ outer: area.outer, holes: area.holes ?? [] }, P0.width - P0.overlap);
		const rs = [planOne(area, entry, opts, dock), planOne(area, entry, { ...opts, laneDir: a }, dock), planOne(area, entry, { ...opts, laneDir: a + Math.PI / 2 }, dock)].filter((r): r is PlanResult => !('error' in r));
		if (!rs.length) return planOne(area, entry, opts, dock);
		const effort = (r: PlanResult) => r.stats.plowD + r.stats.revD + r.stats.trD + r.stats.turns * 3 * FT;
		const covMax = Math.max(...rs.map((r) => r.stats.coverage));
		return rs.filter((r) => r.stats.coverage >= covMax - 0.01).reduce((x, y) => (effort(y) < effort(x) ? y : x));
	}
	if ((opts.mode === 'lanes' || opts.mode === 'zones' || opts.mode === 'twostep') && opts.laneDir === undefined && (area.outer?.length ?? 0) >= 3) {
		// try the direction with the fewest lanes and the one across it; keep the one that clears
		// more, or when they clear about the same, the one with less driving
		const P0: PlanOptions = { ...DEFAULTS, ...opts };
		const a = laneAngle({ outer: area.outer, holes: area.holes ?? [] }, P0.width - P0.overlap);
		const r1 = planOne(area, entry, { ...opts, laneDir: a }, dock);
		const r2 = planOne(area, entry, { ...opts, laneDir: a + Math.PI / 2 }, dock);
		if ('error' in r1) return r2;
		if ('error' in r2) return r1;
		const effort = (r: PlanResult) => r.stats.plowD + r.stats.revD + r.stats.trD + r.stats.turns * 3 * FT;
		const c1 = r1.stats.coverage,
			c2 = r2.stats.coverage;
		if (Math.abs(c1 - c2) > 0.01) return c1 > c2 ? r1 : r2;
		return effort(r1) <= effort(r2) ? r1 : r2;
	}
	return planOne(area, entry, opts, dock);
}

function planOne(area: Area, entry: Pt, opts: Partial<PlanOptions> = {}, dock: Pt | null = null): PlanResult | { error: string } {
	const P: PlanOptions = { ...DEFAULTS, ...opts };
	const laneLike = P.mode === 'lanes' || P.mode === 'zones' || P.mode === 'twostep' || P.mode === 'corners' || P.mode === 'trident';
	/** Fewest spin zones: corner zones and corridors across the parts' ends first, then the lanes between */
	const corners = P.mode === 'corners' || P.mode === 'trident' || P.mode === 'free';
	/** Free search: no set pattern; pass by pass, whichever plows the most fresh snow for the driving */
	const freeMode = P.mode === 'free';
	/** Trident turns: back-and-forth lanes like the ideal, with a fork plowed at each lane end to turn in */
	const trident = P.mode === 'trident';
	/** Trident turns without a turning pad: plow straight in and make a trident at the end of the drive in */
	const noPad = trident && !P.entryPad;
	/** Two-step: spin zones first, then lanes in the order that drives least over cleared ground */
	const twoStep = P.mode === 'twostep';
	/** Ideal reference: plain back-and-forth lanes, turning 90° anywhere as if it never got stuck */
	// Edge ring first runs on the ideal's runner, but with the real rules
	const blockList = P.mode === 'blocks' && area.blocks?.length ? area.blocks : null;
	const ringMode = P.mode === 'ring' || !!P.ringFirst || !!blockList;
	/** Keith 2026-12-20: the ideal's back-and-forth lanes, a small turning space carved at each lane end instead of the 90° turns */
	const rake = P.mode === 'rake';
	/** the path engine (engine.ts) makes the moves; the rest here only throws the snow and adds it all up */
	const engine = P.mode === 'engine';
	const ideal = P.mode === 'ideal' || ringMode || rake || engine;
	const turnFirst = P.turnFirst !== false && !ideal;
	const STUB = 'Lane end behind spin zone';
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
	const halfFoot = spinRadius(P.machineLen, P.machineWid);
	const BACK = pivotBack(P.machineLen);
	// ----- edge laps: leave a band along every edge for laps at the end, inside to outside -----
	const rings0 = shapeRings(A.outer, A.holes);
	const area0 = ringsArea(rings0);
	// (not in Ideal with turning spaces: its lanes and fans go right to the edges, so there's nothing left for laps)
	let nLaps = rake || engine ? 0 : Math.max(0, Math.min(3, Math.round(P.edgeLaps ?? 0)));
	// fewer laps where the band would take most of the area
	while (nLaps > 0 && ringsArea(inset(rings0, P.margin + nLaps * s)) < 0.2 * area0) nLaps--;
	// The edge laps follow the edges round sharp corners, turning up to 90° on the spot: by then
	// the middle is cleared, and every lap clears what's left right to the edge.
	let lapRings: LapRing[] = [];
	const rhoL = Math.min(R, 1.5);
	if (nLaps > 0) {
		const cK = P.margin + hw + (nLaps - 1) * s;
		lapRings = roundedRing(rings0, cK, 0.02).map((r) => lapRing(r, 0.02));
		if (!lapRings.length) nLaps = 0;
	}
	// Fewest spin zones: the corridors and zones go right to the edges, so no band is kept back; the
	// laps at the end only tidy up what's left
	const band = corners ? 0 : nLaps * s;
	/** how far the passes stop short of the edges: the margin, plus the band left for the edge laps */
	const M = P.margin + band;
	const reach = (p: Pt, d: Pt) => Math.max(0, rayHit(p, d, A).t - M);
	const reach0 = (p: Pt, d: Pt) => Math.max(0, rayHit(p, d, A).t - P.margin);
	const edgeSegs: [Pt, Pt][] = rings0.flatMap((r) => r.map((p, i) => [p, r[(i + 1) % r.length]] as [Pt, Pt]));
	const edgeDist = (p: Pt) => {
		let m = Infinity;
		for (const [a, b] of edgeSegs) {
			const e = sub(b, a),
				L2 = e[0] * e[0] + e[1] * e[1],
				t = L2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1]) / L2)) : 0;
			m = Math.min(m, len(sub(p, add(a, mul(e, t)))));
		}
		return m;
	};

	const bb = A.outer.reduce(
		(m, p) => [Math.min(m[0], p[0]), Math.min(m[1], p[1]), Math.max(m[2], p[0]), Math.max(m[3], p[1])],
		[Infinity, Infinity, -Infinity, -Infinity]
	);
	let cell = P.cell;
	while (((bb[2] - bb[0]) / cell) * ((bb[3] - bb[1]) / cell) > 250000) cell *= 1.4;
	const g = makeGrid(A, cell);
	/** room to spin on what the plan has cleared so far; the edge band is still snow then */
	const spinG = (p: Pt) => spinOK(g, p, halfFoot + 0.5 * g.cell) && (band === 0 || edgeDist(p) >= M + halfFoot);
	// the edge band is left for the laps, so the passes inside don't try to reach it
	if (band > 0)
		for (let k = 0; k < g.ins.length; k++)
			if (g.ins[k] && edgeDist([g.x0 + ((k % g.nx) + 0.5) * g.cell, g.y0 + (Math.floor(k / g.nx) + 0.5) * g.cell]) < M - 0.05) {
				g.ins[k] = 0;
				g.nIn--;
			}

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
			if (f.share < WORTH && f.area < (laneLike ? 0.08 : 0.25)) return null;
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
	/** the plan ends on the turning pad (stayAtHub), not back at the entry */
	let endsAtHub = false;
	function entryFamily() {
		family(null);
		let L = reach(entry, dir(h0));
		// optimized lanes plow the rest, so the entry spine only goes as far as the turning pad needs
		if (laneLike) L = Math.min(L, Math.max(6, 2 * P.pad + R + 2 * halfFoot + 1));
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
		for (let d = halfFoot; d <= sp.len; d += 0.1) if (spinG(pointAt(sp.pts, d).p)) return d;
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
	// With from/upto, only that stretch of the centre line is widened (enough for one spin spot).
	function corridorSides(c: PNode, from = c.straightFrom, upto = Infinity, kind: NodeKind = 'side') {
		family(c);
		const phi = Math.acos(Math.max(-1, 1 - s / (2 * R)));
		const st = pointAt(c.pts, from),
			h = st.h;
		for (const side of [1, -1]) {
			const a1 = arc(st.p, h, side * phi, R),
				a2 = arc(a1[a1.length - 1], h + side * phi, -side * phi, R),
				e = a2[a2.length - 1];
			const ap = a1.concat(a2.slice(1));
			if (!ap.every((p) => inside(p, A))) continue;
			const along = (e[0] - st.p[0]) * Math.cos(h) + (e[1] - st.p[1]) * Math.sin(h);
			const L = Math.min(reach(e, dir(h)), upto - from - along);
			if (L < -0.05) continue;
			child({
				kind,
				pts: L > 0.05 ? ap.concat([add(e, mul(dir(h), L))]) : ap,
				parent: c,
				attachD: from,
				entry: 'arc',
				h0: h,
				straightFrom: polyLen(ap),
				label: `Widening pass ${side > 0 ? 'left' : 'right'} of ${c.label.toLowerCase()}`
			}, false);
		}
		endFamily();
	}
	/** the whole spin circle lies inside the area (no hanging over the border) */
	function circleIn(p: Pt): boolean {
		const r = halfFoot + 0.5 * g.cell;
		const i0 = Math.floor((p[0] - r - g.x0) / g.cell),
			i1 = Math.floor((p[0] + r - g.x0) / g.cell),
			j0 = Math.floor((p[1] - r - g.y0) / g.cell),
			j1 = Math.floor((p[1] + r - g.y0) / g.cell);
		if (i0 < 0 || j0 < 0 || i1 >= g.nx || j1 >= g.ny) return false;
		for (let j = j0; j <= j1; j++)
			for (let i = i0; i <= i1; i++) {
				const cx = g.x0 + (i + 0.5) * g.cell - p[0],
					cy = g.y0 + (j + 0.5) * g.cell - p[1];
				if (cx * cx + cy * cy <= r * r && !g.ins[j * g.nx + i]) return false;
			}
		return true;
	}
	const strict = laneLike;
	// Lanes at 90° off a corridor, only where the spin circle is already cleared.
	function lanes(c: PNode) {
		family(c);
		const h = pointAt(c.pts, c.len).h;
		let n = 0;
		for (let d = c.straightFrom; d <= c.len + 1e-6; d += s) {
			const p = pointAt(c.pts, d).p;
			const can = (q: Pt) => spinG(q) && (!strict || circleIn(q));
			if (!can(p)) {
				// Optimized lanes: next to a border there is no room to spin, so spin a little further in
				// and shift over on a gentle S-curve.
				if (!strict) continue;
				let d2 = -1;
				for (let e = 0.1; e <= 2.5 && d2 < 0; e += 0.1)
					for (const sg of [1, -1]) {
						const dd = d + sg * e;
						if (dd >= c.straightFrom && dd <= c.len && can(pointAt(c.pts, dd).p)) {
							d2 = dd;
							break;
						}
					}
				if (d2 < 0) continue;
				const p2 = pointAt(c.pts, d2).p,
					shift = d - d2,
					phi = Math.acos(Math.max(-1, 1 - Math.abs(shift) / (2 * R)));
				for (const side of [1, -1]) {
					const hl = h + (side * Math.PI) / 2;
					const sg = Math.sign(left(dir(hl))[0] * dir(h)[0] * shift + left(dir(hl))[1] * dir(h)[1] * shift) || 1;
					const a1 = arc(p2, hl, sg * phi, R),
						a2 = arc(a1[a1.length - 1], hl + sg * phi, -sg * phi, R),
						ap = a1.concat(a2.slice(1)),
						e2 = ap[ap.length - 1];
					if (!ap.every((q) => inside(q, A))) continue;
					const L = reach(e2, dir(hl));
					if (L < 0.4) continue;
					n++;
					child({ kind: 'lane', pts: ap.concat([add(e2, mul(dir(hl), L))]), parent: c, attachD: d2, entry: 'spin', h0: hl, straightFrom: polyLen(ap), label: `Lane ${n} off ${c.label.toLowerCase()}` });
				}
				continue;
			}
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
	// Optimized lanes: where the lanes off one side of a corridor would be short stubs (each plowed,
	// backed out of and spun at), more passes alongside the corridor clear that strip instead.
	const BAND = 3;
	function bands(c: PNode) {
		const h = pointAt(c.pts, c.len).h;
		for (const side of [1, -1]) {
			const ls: number[] = [];
			for (let d = c.straightFrom; d <= c.len; d += s) ls.push(reach(pointAt(c.pts, d).p, dir(h + (side * Math.PI) / 2)));
			if (ls.length < 3) continue;
			ls.sort((a, b) => a - b);
			const med = ls[Math.floor(ls.length / 2)];
			if (med > BAND || med < 1.5 * s) continue;
			family(c);
			const st = pointAt(c.pts, c.straightFrom);
			for (let k = 2; k * s <= ls[ls.length - 1] + 0.05; k++) {
				const o = k * s;
				if (o > 1.9 * R) break;
				const phi = Math.acos(Math.max(-1, 1 - o / (2 * R)));
				const a1 = arc(st.p, h, side * phi, R),
					a2 = arc(a1[a1.length - 1], h + side * phi, -side * phi, R),
					e = a2[a2.length - 1],
					ap = a1.concat(a2.slice(1));
				if (!ap.every((p) => inside(p, A))) continue;
				const L = reach(e, dir(h));
				child({ kind: 'side', pts: L > 0.05 ? ap.concat([add(e, mul(dir(h), L))]) : ap, parent: c, attachD: c.straightFrom, entry: 'arc', h0: h, straightFrom: polyLen(ap), label: `Pass ${k} ${side > 0 ? 'left' : 'right'} of ${c.label.toLowerCase()}` });
			}
			endFamily();
		}
	}
	const corridor = (c: PNode) => {
		corridorSides(c);
		if (strict) bands(c);
		lanes(c);
	};
	// Optimized lanes: a turning strip across the far end of the lanes, reached along a widened lane.
	function stripAt(con: PNode) {
		family(con);
		const h = pointAt(con.pts, con.len).h;
		const made: PNode[] = [];
		for (let d = con.len; d >= con.straightFrom; d -= 0.1) {
			const p = pointAt(con.pts, d).p;
			if (!spinG(p) || !circleIn(p)) continue;
			for (const side of [1, -1]) {
				const hl = h + (side * Math.PI) / 2,
					L = reach(p, dir(hl));
				if (L < 1) continue;
				const n = child({ kind: 'lane', pts: [p, add(p, mul(dir(hl), L))], parent: con, attachD: d, entry: 'spin', h0: hl, label: `Turning strip ${side > 0 ? 'left' : 'right'} of ${con.label.toLowerCase()}` }, false);
				if (n) made.push(n);
			}
			break;
		}
		endFamily();
		for (const m of made) corridorSides(m);
	}

	// ----- Spin zones: a turning zone at every end of the lanes, so lanes turn at both ends -----
	// The lanes are grouped by where they end: neighbouring lanes whose ends are within 3 m of each
	// other share one zone across their ends (a slanted edge gets several). Each zone is reached
	// forward along a lane from the turning pad or from a zone already made, carved where it arrives
	// (back a little along its own track, out on a gentle bend beside it, so the whole spin circle is
	// cleared), then stretched along the lane ends three passes wide.
	function zonesSkeleton(laneH: number) {
		const g0 = g;
		const U = dir(laneH),
			V = left(U);
		const uOf = (p: Pt) => p[0] * U[0] + p[1] * U[1],
			vOf = (p: Pt) => p[0] * V[0] + p[1] * V[1];
		const at = (u: number, v: number): Pt => add(mul(U, u), mul(V, v));
		const pts = A.outer.concat(...A.holes);
		const us = pts.map(uOf),
			vs = pts.map(vOf);
		const u0 = Math.min(...us),
			u1 = Math.max(...us),
			v0 = Math.min(...vs),
			v1 = Math.max(...vs);
		type Grp = { end: number; items: Iv[]; minU: number; maxU: number; uc: number; vLo: number; vHi: number; halves?: { n: PNode; v: number; sgn: number }[] };
		type Iv = { v: number; ua: number; ub: number; lo?: Grp; hi?: Grp };
		const groups: Grp[] = [];
		let prev: Iv[] = [];
		const SPREAD = 3,
			MINLEN = 2 * (hw + s) + 2 * halfFoot + 0.5;
		const vLines: number[] = [];
		for (let v = v0 + M + hw; v <= v1 - M - hw + 1e-6; v += s) vLines.push(v);
		// two-step: one more line along the far edge, so no strip is left for a stray corridor
		if (twoStep && vLines.length && v1 - M - hw - vLines[vLines.length - 1] > 0.1) vLines.push(v1 - M - hw);
		for (const v of vLines) {
			const cur: Iv[] = [];
			let a: number | null = null;
			for (let u = u0; u <= u1 + 0.1; u += 0.1) {
				const inn = u <= u1 && inside(at(u, v), A);
				if (inn && a === null) a = u;
				if (!inn && a !== null) {
					const ua = a + M + 0.05,
						ub = u - 0.1 - M;
					if (ub - ua >= MINLEN) cur.push({ v, ua, ub });
					a = null;
				}
			}
			for (const iv of cur) {
				for (const end of [-1, 1]) {
					const x = end < 0 ? iv.ua : iv.ub;
					let g: Grp | undefined;
					for (const p of prev) {
						const pg = end < 0 ? p.lo : p.hi;
						if (!pg || Math.min(p.ub, iv.ub) - Math.max(p.ua, iv.ua) < 1) continue;
						if (Math.max(pg.maxU, x) - Math.min(pg.minU, x) > SPREAD) continue;
						g = pg;
						break;
					}
					if (!g) {
						g = { end, items: [], minU: x, maxU: x, uc: 0, vLo: v, vHi: v };
						groups.push(g);
					}
					g.items.push(iv);
					g.minU = Math.min(g.minU, x);
					g.maxU = Math.max(g.maxU, x);
					g.vHi = v;
					if (end < 0) iv.lo = g;
					else iv.hi = g;
				}
			}
			prev = cur;
		}
		for (const g of groups) g.uc = g.end < 0 ? g.maxU + hw + s + 0.05 : g.minU - hw - s - 0.05;
		const hasZone = (g: Grp) => (g.halves?.length ?? 0) > 0;
		const okG = (g: Grp | undefined): g is Grp => !!g && g.items.length >= (twoStep ? 3 : 8);

		// the zone's centre pass, both ways along the lane ends from its spin spot, no further than its lanes
		function zone(g: Grp, S: Pt, parent: PNode, attachD: number, kind: NodeKind, label: string) {
			const vS = vOf(S);
			family(parent);
			const halves: { n: PNode; v: number; sgn: number }[] = [];
			for (const sgn of [1, -1]) {
				const lim = sgn > 0 ? g.vHi + halfFoot + 0.2 - vS : vS - (g.vLo - halfFoot - 0.2);
				const L = Math.min(reach(S, mul(V, sgn)), lim);
				if (L < 0.3) continue;
				const hl = angOf(mul(V, sgn));
				const n = child({ kind, pts: [S, add(S, mul(V, sgn * L))], parent, attachD, entry: 'spin', h0: hl, label: `${label} ${sgn > 0 ? 'left' : 'right'}` }, false);
				if (n) halves.push({ n, v: vS, sgn });
			}
			endFamily();
			for (const h of halves) corridorSides(h.n, h.n.straightFrom, h.n.len);
			if (!trial) g.halves = halves;
			return halves;
		}
		let nZ = 0;
		// a lane out to group g's zone, widened at its far end, then the zone across the lane ends there
		function reachZone(g: Grp, parent: PNode, attachD: number, start: Pt, vLine: number) {
			let hU = g.end > 0 ? laneH : laneH + Math.PI;
			const target = g.uc + g.end * 0.75;
			let L = Math.min(reach(start, dir(hU)), Math.abs(target - uOf(start)));
			if (twoStep && P.zoneAccess === 'own') {
				// its own drive, straight at the middle of the zone
				const T = at(target, (g.vLo + g.vHi) / 2),
					dv = sub(T, start);
				if (len(dv) > 1) {
					hU = angOf(dv);
					L = Math.min(reach(start, dir(hU)), len(dv));
				}
			}
			if (L < 1) return false;
			nZ++;
			family(parent);
			const con = child({ kind: 'lane', pts: [start, add(start, mul(dir(hU), L))], parent, attachD, entry: 'spin', h0: hU, label: `Way to spin zone ${nZ}` }, false);
			endFamily();
			if (!con) return false;
			used.add('c' + con.id);
			const sLen = 2 * R * Math.sin(Math.acos(Math.max(-1, 1 - s / (2 * R))));
			const findS = (from: number) => {
				for (let d = con.len; d >= from; d -= 0.1) {
					const p = pointAt(con.pts, d).p;
					if (spinG(p) && circleIn(p)) return d;
				}
				return -1;
			};
			let from = con.straightFrom;
			for (const f of [con.len - (sLen + 2 * halfFoot + 0.5), con.len - (sLen + 2 * halfFoot + 1.5)]) {
				if (f <= con.straightFrom) break;
				let ok = false;
				tryOut(() => {
					corridorSides(con, f, con.len);
					ok = findS(f) >= 0;
				});
				if (ok) {
					from = f;
					break;
				}
			}
			corridorSides(con, from, con.len);
			const dS = findS(con.straightFrom);
			if (dS < 0) return true;
			zone(g, pointAt(con.pts, dS).p, con, dS, 'corridor', `Spin zone ${nZ}`);
			void vLine;
			return true;
		}
		// first zones: from the turning pad
		const uh = uOf(hub),
			vh = vOf(hub);
		let best: Iv | null = null;
		for (const g of groups)
			for (const iv of g.items)
				if (iv.ua - 0.5 <= uh && uh <= iv.ub + 0.5 && (!best || Math.abs(iv.v - vh) < Math.abs(best.v - vh))) best = iv;
		const queue: Grp[] = [];
		if (best) {
			for (const g of [best.lo, best.hi]) {
				if (!okG(g) || g.halves) continue;
				if (Math.abs(uh - g.uc) <= (twoStep ? 0.75 : 2.5)) {
					nZ++;
					commit(() => {
						const hs = zone(g, hub, entrySpine!, hubD, 'corridor', `Spin zone ${nZ}`);
						for (const h of hs) roots.push(h.n);
					});
					used.add('root0');
					used.add('root180');
				} else commit(() => reachZone(g, entrySpine!, hubD, hub, vh));
				if (hasZone(g)) queue.push(g);
			}
		}
		// then every zone reachable along a lane from a zone already made
		while (queue.length) {
			const X = queue.shift()!;
			const ys = new Set<Grp>();
			for (const iv of X.items) {
				const Y = X.end < 0 ? iv.hi : iv.lo;
				if (okG(Y) && !Y.halves) ys.add(Y);
			}
			for (const Y of ys) {
				if (Y.halves) continue;
				// the shared lane nearest X's spin spot that a zone half reaches
				let pickC: { h: PNode; d: number; v: number } | null = null;
				for (const iv of X.items) {
					if ((X.end < 0 ? iv.hi : iv.lo) !== Y) continue;
					for (const h of X.halves!) {
						const d = (iv.v - h.v) * h.sgn;
						if (d < 0 || d > h.n.len) continue;
						if (!pickC || d < pickC.d) pickC = { h: h.n, d, v: iv.v };
					}
				}
				if (!pickC) continue;
				const c = pickC;
				commit(() => reachZone(Y, c.h, c.d, pointAt(c.h.pts, c.d).p, c.v));
				if (hasZone(Y)) queue.push(Y);
			}
		}
		added += nZ;
		if (twoStep) {
			// Two-step: one lane per line, from the zone at one end straight to the zone at the other, so
			// it can spin there and take the next lane straight back. Short stubs behind a zone, out to
			// the edge, are plowed in and backed out of.
			// only a zone half that got widened into a 3-pass strip has room to spin on
			const widened = (n: PNode) => nodes.some((o) => o.parent === n && o.kind === 'side');
			const halfAt0 = (g: Grp, v: number) => {
				for (const h of g.halves ?? []) {
					if (!widened(h.n)) continue;
					const d = (v - h.v) * h.sgn;
					if (d >= -1e-6 && d <= h.n.len + 1e-6) {
						const dd = Math.max(0, Math.min(h.n.len, d));
						// the zone must be cleared wide enough to spin there, or close by to curve over from
						for (let e = 0; e <= 1.5; e += 0.1)
							for (const sg of [1, -1]) {
								const x = dd + sg * e;
								if (x < 0 || x > h.n.len) continue;
								const q = pointAt(h.n.pts, x).p;
								if (spinG(q) && circleIn(q)) return { n: h.n, d: dd };
							}
						return null;
					}
				}
				return null;
			};
			// decided before any lane is added, from the zones alone
			const spots = new Map<string, { n: PNode; d: number } | null>();
			for (const g of groups) for (const iv of g.items) spots.set(groups.indexOf(g) + ':' + iv.v, halfAt0(g, iv.v));
			const halfAt = (g: Grp, v: number) => spots.get(groups.indexOf(g) + ':' + v) ?? null;
			const done = new Set<Iv>();
			let nL = 0;
			for (const g of groups) {
				if (!hasZone(g)) continue;
				for (const iv of g.items) {
					const ha = halfAt(g, iv.v);
					if (!ha) continue;
					const P0 = pointAt(ha.n.pts, ha.d).p,
						hU = g.end < 0 ? laneH : laneH + Math.PI,
						back = hU + Math.PI;
					commit(() => {
						family(ha.n);
						if (!done.has(iv)) {
							done.add(iv);
							const other = g.end < 0 ? iv.hi : iv.lo;
							let L = reach(P0, dir(hU));
							const ho = other && hasZone(other) ? halfAt(other, iv.v) : null;
							// to the far zone's centre line, where it can spin
							if (ho) L = Math.min(L, Math.abs(uOf(pointAt(ho.n.pts, ho.d).p) - uOf(P0)));
							if (L > 0.5) child({ kind: 'lane', pts: [P0, add(P0, mul(dir(hU), L))], parent: ha.n, attachD: ha.d, entry: 'spin', h0: hU, label: `Lane ${++nL}` });
						}
						const Lb = reach(P0, dir(back));
						if (Lb > s + hw + 0.3) child({ kind: 'lane', pts: [P0, add(P0, mul(dir(back), Lb))], parent: ha.n, attachD: ha.d, entry: 'spin', h0: back, label: STUB });
						endFamily();
					});
				}
			}
		}
		// lanes off every zone (and passes along it instead of short stubs behind it); two-step does
		// this only where a zone couldn't be widened to spin on (curves too wide for the room there)
		for (const g of groups)
			for (const h of g.halves ?? [])
				if (!twoStep || !nodes.some((o) => o.parent === h.n && o.kind === 'side'))
					commit(() => {
						bands(h.n);
						lanes(h.n);
					});
	}

	// ----- plan: hub pad, then greedily add whatever reaches the most unplowed ground -----
	// Candidates are new spines (or corridors) straight out of the turning pad in every direction, plus
	// branch families off anything already plowed. Nothing is fixed in advance.
	commit(entryFamily);
	if (ideal && !rake && !engine) {
		hubD = 0;
		hub = entry;
	}
	// Optimized lanes: two short widening passes beside the entry spine make a spin spot for much
	// less driving than a fan of pad ribs, where they fit.
	// (Trident turns: no turning pad; it plows straight in and turns with a trident at the end)
	if (laneLike && !noPad) {
		const sp = entrySpine!;
		const sLen = 2 * R * Math.sin(Math.acos(Math.max(-1, 1 - s / (2 * R))));
		const from = Math.min(0.5, sp.len / 4);
		for (let up = from + sLen + 2 * halfFoot; up <= sp.len + 1e-6; up += 0.5) {
			let found = -1;
			tryOut(() => {
				corridorSides(sp, from, up, 'pad');
				found = findSpin();
			});
			if (found >= 0) {
				commit(() => corridorSides(sp, from, up, 'pad'));
				hubD = findSpin();
				hub = pointAt(sp.pts, hubD).p;
				for (const n of nodes) if (n.parent === sp && n.kind === 'pad') n.label = n.label.replace('Widening pass', 'Turning pad pass');
				break;
			}
		}
	}
	// Widen the start until there is room to spin: try gentle pad ribs, longer each time.
	for (const [Lp, angDeg] of hubD >= 0 || noPad ? [] : [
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
	if (hubD < 0 && !noPad)
		warnings.push('There is no room to spin near the entry, so new spines and corridors can only branch off the entry spine on gentle curves. Try a bigger turning pad or a smaller curve radius.');
	const roots: PNode[] = [];
	const used = new Set<string>();
	const minGain = Math.max(0.4, 0.002 * g.nIn * cell * cell) / (cell * cell);
	// Optimized lanes: corridors only across the lane direction, so lanes off them run straight and long.
	const corr = P.mode !== 'curves';
	const rootStep = laneLike ? 180 : P.mode === 'spin' ? 10 : 7.5;
	const rot = laneLike ? (P.laneDir ?? laneAngle(A, s)) + Math.PI / 2 : P.rotation;
	let added = 0;
	// Fewest spin zones: the entry spine widened into a corridor, so it can turn anywhere along it
	// onto the lanes and outer lanes that cross it
	if (corners && !noPad && hubD >= 0 && entrySpine) commit(() => corridorSides(entrySpine!));
	if ((P.mode === 'zones' || twoStep) && hubD >= 0) zonesSkeleton(rot - Math.PI / 2);
	else if (P.mode === 'lanes' && hubD >= 0) {
		// a corridor straight across through the turning pad, lanes off it both ways...
		for (const deg of [0, 180]) {
			used.add('root' + deg);
			commit(() => {
				family(null);
				const c = rootLine(rot + (deg * Math.PI) / 180, 'corridor', `Corridor ${roots.length + 1}`);
				endFamily();
				if (!c) return;
				roots.push(c);
				corridor(c);
			});
		}
		// ...and for each lane direction, a long lane widened at its far end to reach a turning strip
		// across the lane ends. Lanes that still end at the border with no strip to turn on would each
		// be backed out of, so where enough of them are left, another strip goes across their ends.
		const segX = (a: Pt[], b: Pt[]) => {
			const [p, p2] = [a[0], a[a.length - 1]],
				[q, q2] = [b[0], b[b.length - 1]];
			const r = sub(p2, p),
				u = sub(q2, q),
				den = r[0] * u[1] - r[1] * u[0];
			if (Math.abs(den) < 1e-9) return false;
			const w = sub(q, p),
				t1 = (w[0] * u[1] - w[1] * u[0]) / den,
				t2 = (w[0] * r[1] - w[1] * r[0]) / den;
			return t1 >= 0 && t1 <= 1 && t2 >= 0 && t2 <= 1;
		};
		const MINL = 6,
			MINSUM = 40,
			MAXS = 1;
		const dirs: number[] = [];
		for (const c of roots) {
			const hc = pointAt(c.pts, c.len).h;
			for (const side of [1, -1]) {
				const hl = hc + (side * Math.PI) / 2;
				if (!dirs.some((x) => Math.abs(wrap(x - hl)) < 0.1)) dirs.push(hl);
			}
		}
		for (const hl of dirs) {
			const ls = nodes.filter((n) => roots.includes(n.parent!) && n.kind === 'lane' && n.pts.length === 2 && Math.abs(wrap(n.h0 - hl)) < 0.1 && n.len >= 4);
			const strips: PNode[] = [];
			for (let k = 0; k < MAXS && ls.length; k++) {
				const open = ls.filter((n) => !nodes.some((o) => o.parent === n) && !strips.some((st) => segX(n.pts, st.pts)));
				if (!open.length) break;
				if (k > 0) {
					const longOpen = open.filter((n) => n.len >= MINL);
					if (longOpen.reduce((m, n) => m + n.len, 0) < MINSUM) break;
				}
				const pool = k > 0 ? open.filter((n) => n.len >= MINL) : open;
				const maxL = Math.max(...pool.map((n) => n.len));
				// a long one, near the turning pad
				const con = pool.filter((n) => n.len >= 0.85 * maxL).reduce((a, b) => (len(sub(b.pts[0], hub)) < len(sub(a.pts[0], hub)) ? b : a));
				used.add('c' + con.id);
				con.label = `Way to the turning strip (${con.label.toLowerCase()})`;
				// widen only the far end, where it spins onto the strip, if that leaves room to spin
				const sLen = 2 * R * Math.sin(Math.acos(Math.max(-1, 1 - s / (2 * R))));
				let from = con.straightFrom;
				for (const f of [con.len - (sLen + 2 * halfFoot + 0.5), con.len - (sLen + 2 * halfFoot + 1.5)]) {
					if (f <= con.straightFrom) break;
					let ok = false;
					tryOut(() => {
						corridorSides(con, f);
						for (let d = con.len; d >= f && !ok; d -= 0.1) {
							const p = pointAt(con.pts, d).p;
							ok = spinG(p) && circleIn(p);
						}
					});
					if (ok) {
						from = f;
						break;
					}
				}
				commit(() => corridorSides(con, from));
				const n0 = nodes.length;
				commit(() => stripAt(con));
				const made = nodes.slice(n0).filter((n) => n.parent === con && n.kind === 'lane');
				if (!made.length) break;
				strips.push(...made);
				added++;
			}
		}
	}
	let minGainNow = minGain;
	/** the branch angle setting is the steepest a branch may leave at */
	const maxRib = P.allow90 ? Math.PI / 2 : P.ribAngle;
	for (let it = 0; it < (ideal || corners ? 0 : P.extra); it++) {
		const cands: { key: string; b: () => void }[] = [];
		for (let deg = 0; deg < 360; deg += rootStep) {
			const key = 'root' + deg;
			if (used.has(key)) continue;
			const h = rot + (deg * Math.PI) / 180;
			cands.push({
				key,
				b: () => {
					family(null);
					const name = corr ? `Corridor ${roots.length + 1}` : `Spine ${roots.length + 1}`;
					const c = rootLine(h, corr ? 'corridor' : 'spine', name);
					endFamily();
					if (!c) return;
					if (!trial) roots.push(c);
					if (corr) corridor(c);
					else {
						ribs(c, 1, maxRib);
						ribs(c, -1, maxRib);
					}
				}
			});
		}
		if (corr) {
			for (const nd of nodes)
				if (nd.kind === 'lane' && nd.len >= 2.5 && !used.has('c' + nd.id)) cands.push({ key: 'c' + nd.id, b: () => corridor(nd) });
			if (strict) minGainNow = Math.max(minGain, 1 / (cell * cell)); // only for pockets of 1 m² or more
		} else {
			// gentle turns need shorter arcs, so they still fit where a wide curve would leave the area
			// any angle up to the steepest allowed
			const angs = [...new Set([10, 20, 30, 45, 60, 75, 90].map((d) => (d * Math.PI) / 180).filter((a) => a <= maxRib + 1e-6).concat(maxRib))];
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
			if (gn < minGainNow) used.add(c.key); // coverage only grows, so it never becomes worth it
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
		if (!best || best.gn < minGainNow) break;
		used.add(best.key);
		commit(best.b);
		added++;
	}
	// Optimized lanes: pockets the lanes can't reach get gentle branches off any straight pass.
	if (strict && !corners)
		for (let it = 0; it < P.extra; it++) {
			let best: { gn: number; key: string; b: () => void } | null = null;
			const angs = [10, 20, 30, 45, 60, 90].map((d) => (d * Math.PI) / 180);
			for (const nd of nodes) {
				if (nd.kind === 'pad' || nd.len - nd.straightFrom < 1.5) continue;
				for (const side of [1, -1])
					for (const ang of angs) {
						const key = `r${nd.id}:${side}:${ang.toFixed(3)}`;
						if (used.has(key)) continue;
						const b = () => ribs(nd, side, ang);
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
	if (ideal) nodes.length = 0;
	const dOf = new Map<PNode, number>();
	const infra = (nd: PNode) => nd.kind === 'corridor' || nd.kind === 'side' || nodes.some((o) => o.parent === nd && o.kind === 'side');
	for (const nd of nodes) dOf.set(nd, nd.kind === 'pad' ? Infinity : strict && infra(nd) ? 1e9 + nodeD(nd) : nodeD(nd));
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
	const move = (kind: StepKind, pts: Pt[], label: string, h1?: number) => {
		if (polyLen(pts) > 0.01) raw.push(h1 === undefined ? { kind, pts, label } : { kind, pts, label, h1 });
	};
	const pivot = (at: Pt, heading: number, label: string) => {
		const onPad = hubD >= 0 && len(sub(at, hub)) < 0.05;
		raw.push({ kind: 'pivot', pts: [], at, heading, label: onPad ? 'Spin on the turning pad' : label, hub: onPad });
	};
	let inTrial = 0;
	/** On the way back along a cleared track: ease over a lane width, plow the snow beside it and ease
	 *  back onto the track at its end, if there is enough snow there to be worth it. */
	function plowBesideBack(back: Pt[], name: string, within: (q: Pt) => boolean = () => true): boolean {
		const bestLine = besideLine(back, within);
		if (!bestLine) return false;
		// the blower runs the whole way: forwards, it is always plowing
		raw.push({ kind: 'plow', pts: bestLine, label: name ? `Lane beside ${name.toLowerCase()}, plowed on the way back` : 'Plow the snow beside the way, instead of driving on cleared ground' });
		stampE(bestLine);
		lastPlow = null;
		syncPose();
		return true;
	}
	/** The line for plowBesideBack, or null where there isn't enough snow beside the track. */
	function besideLine(back: Pt[], within: (q: Pt) => boolean = () => true): Pt[] | null {
		// not while only trying a route out: the plow would mark the snow as gone
		if (inTrial) return null;
		const L = polyLen(back);
		let bestLine: Pt[] | null = null,
			bestF = 0;
		// the lane right beside first; if that is already clear, the next one over (a wider easing)
		for (const k of [1, 2, 3]) {
			// Keith: no curve on fresh snow tighter than the curve setting. It eases over on a gentle S
			// (a cosine, no tighter than R anywhere) that long
			const E2 = Math.PI * Math.sqrt((k * s * R) / 2);
			if (L < 2 * E2 + 1.5) break;
			for (const sg of [1, -1]) {
				const offAt = (d: number, o: number) => {
					const q = pointAt(back, d);
					return add(q.p, mul(left(dir(q.h)), sg * o));
				};
				const off = (d: number) => offAt(d, k * s);
				const mid: Pt[] = [];
				let ok = true;
				for (let d = E2; d <= L - E2 + 1e-9; d += 0.5) {
					const q = off(Math.min(d, L - E2));
					if (!within(q)) {
						ok = false;
						break;
					}
					if (!inside(q, A) || edgeDist(q) < P.margin + hw - 0.02) {
						ok = false;
						break;
					}
					mid.push(q);
				}
				if (!ok || mid.length < 2) continue;
				const fr = freshRange(mid);
				const f = fr ? fr[1] - fr[0] : 0;
				if (f > bestF + 0.5 && f >= Math.max(1.5, 0.4 * (L - 2 * E2))) {
					bestF = f;
					// on and off its own track a little way from each end, so it leaves heading the same way
					const ease = (d0: number, d1: number) => {
						const e: Pt[] = [];
						for (let x = 0.3; x < E2 - 1e-9; x += 0.3) e.push(offAt(d0 + ((d1 - d0) * x) / E2, (k * s * (1 - Math.cos((Math.PI * x) / E2))) / 2));
						return e;
					};
					bestLine = [back[0], ...ease(0, E2), ...mid, ...ease(L, L - E2).reverse(), back[back.length - 1]];
				}
			}
			if (bestLine) break;
		}
		if (!bestLine || !freshRange(bestLine)) return null;
		return bestLine;
	}
	/** Back along node nd from distance `from` to `to`. Keith's rule: where it can spin near `from` and
	 *  again at `to`, it turns round and drives there forwards instead of backing all the way. */
	function backAlong(nd: PNode, from: number, to: number) {
		const label = `Back up along ${nd.label.toLowerCase()}`;
		if (turnFirst && from - to > 2.5) {
			const At = pointAt(nd.pts, to);
			if (spinIn(At.p))
				for (let d = from; d >= Math.max(to + 1.5, from - PAD_BACK); d -= 0.1)
					if (spinIn(pointAt(nd.pts, d).p)) {
						if (from - d > 0.05) move('reverse', slice(nd.pts, from, d), label);
						const back = slice(nd.pts, d, to);
						pivot(back[0], angOf(sub(back[1], back[0])), 'Turn round where there is room');
						// Keith: never drive forwards over cleared ground when it could be plowing; so where
						// there is snow beside its own track, it eases over and plows that on the way back
						if (!plowBesideBack(back, nd.label)) move('transit', back, `Drive back along ${nd.label.toLowerCase()}, forwards`);
						pivot(At.p, At.h, 'Spin on cleared ground');
						return;
					}
		}
		// Keith: back up only until there is room to turn round; from there it turns and plows the snow
		// beside its track on the way, rather than backing the rest of the way over cleared ground
		if (turnFirst && from - to > 5) {
			// the last spot near `to` where it can spin back to face out along the pass again (it backs
			// the little rest of the way from there)
			let dBot = -1;
			for (let d = to; d <= from - 4; d += 0.1)
				if (spinIn(pointAt(nd.pts, d).p)) {
					dBot = d;
					break;
				}
			if (dBot >= 0)
				for (let d = from; d >= dBot + 4; d -= 0.1)
					if (spinIn(pointAt(nd.pts, d).p)) {
						const back = slice(nd.pts, d, dBot),
							line = besideLine(back);
						if (!line) break;
						if (from - d > 0.05) move('reverse', slice(nd.pts, from, d), label);
						pivot(back[0], angOf(sub(back[1], back[0])), 'Turn round where there is room');
						raw.push({ kind: 'plow', pts: line, label: `Lane beside ${nd.label.toLowerCase()}, plowed on the way back` });
						stampE(line);
						lastPlow = null;
						syncPose();
						const Ab = pointAt(nd.pts, dBot);
						pivot(Ab.p, Ab.h, 'Spin on cleared ground');
						if (dBot - to > 0.05) move('reverse', slice(nd.pts, dBot, to), label);
						return;
					}
		}
		move('reverse', slice(nd.pts, from, to), label);
	}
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
			backAlong(nd, from, 0);
			if (i > 0 && nd.entry === 'spin') pivot(nd.pts[0], pointAt(a[i - 1].pts, nd.attachD).h, 'Spin on the cleared corridor');
		}
		// along the shared node to where the target's branch leaves it
		if (c > 0) {
			const nd = b[c - 1],
				from = c === a.length ? curD : a[c].attachD,
				to = c === b.length ? d : b[c].attachD;
			if (to > from + 0.01) move('transit', slice(nd.pts, from, to), `Drive along cleared ${nd.label.toLowerCase()}`);
			else if (to < from - 0.01) backAlong(nd, from, to);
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
		stampE(nd.pts);
		if (!lanesMode) {
			// stay at the end: the next pass decides how far it has to back up
			curNode = nd;
			curD = nd.len;
			return;
		}
		backAlong(nd, nd.len, 0);
		if (pa && nd.entry === 'spin') pivot(pa.p, pa.h, 'Spin on the cleared corridor');
	}

	// Merge back-to-back spins and drop spins that don't change heading.
	const seq: Step[] = [];
	let hd: number | null = null;
	/** bumped whenever cleared ground or the step list changes, so cached routes are dropped */
	let navVer = 0;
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
			hd = st.h1 ?? (st.kind === 'reverse' ? Math.atan2(-d[1], -d[0]) : Math.atan2(d[1], d[0]));
			seq.push(st);
		}
		raw.length = 0;
		navVer++;
	}

	// ----- optimized lanes: drive anywhere over cleared ground, spin only where the circle is clear -----
	// Ground cleared so far, in driving order. A spin needs its whole circle inside the area and
	// cleared, since fresh snow on any side gets the machine stuck front or back.
	const lanesMode = laneLike;
	// every pattern finds its way over cleared ground on this grid
	const E = makeGrid(A, cell);
	// spins are checked on the fine grid, the same way the finished plan is checked
	const Ef = makeGrid(A, G.cell);
	const stampE = (pts: Pt[]) => {
		navVer++;
		// a cell counts as cleared only when the blade covers it, not just touches it
		stamp(E, pts, hw - 0.5 * E.cell, 1, false);
		stamp(Ef, pts, hw, 1, false);
	};
	const QUARTER = 3 * FT; // a 90° spin costs about as much battery as 3 ft of driving
	const spinR = halfFoot + 0.5 * E.cell;
	const stuckAt = area.stuck ?? [];
	/** a spin round c would reach a place where the real machine got stuck */
	const nearStuck = (c: Pt) => stuckAt.some((q) => len(sub(q, c)) < halfFoot + STUCK_R);
	function spinIn(p: Pt): boolean {
		if (hubD >= 0 && len(sub(p, hub)) < 0.05) return true; // the turning pad
		if (nearStuck(p)) return false;
		const F = Ef,
			rIn = halfFoot,
			rClr = halfFoot - F.cell;
		const i0 = Math.floor((p[0] - rIn - F.x0) / F.cell),
			i1 = Math.floor((p[0] + rIn - F.x0) / F.cell),
			j0 = Math.floor((p[1] - rIn - F.y0) / F.cell),
			j1 = Math.floor((p[1] + rIn - F.y0) / F.cell);
		if (i0 < 0 || j0 < 0 || i1 >= F.nx || j1 >= F.ny) return false;
		let snow = 0;
		for (let j = j0; j <= j1; j++)
			for (let i = i0; i <= i1; i++) {
				const cx = F.x0 + (i + 0.5) * F.cell - p[0],
					cy = F.y0 + (j + 0.5) * F.cell - p[1],
					r2 = cx * cx + cy * cy;
				if (r2 > rIn * rIn) continue;
				const k = j * F.nx + i;
				if (!F.ins[k]) return false; // the circle must stay inside the area
				if (r2 <= rClr * rClr && !isClear(F, k) && (snow += F.cell * F.cell) > (trident ? 0 : SLIVER)) return false;
			}
		return true;
	}
	/** a straight drive whose whole track is already cleared */
	function clearRun(a: Pt, b: Pt): boolean {
		const L = len(sub(b, a)),
			n = Math.max(1, Math.ceil(L / (E.cell * 0.7)));
		const t = L > 1e-9 ? mul(sub(b, a), 1 / L) : ([1, 0] as Pt),
			nn = left(t);
		// a small leftover piece of snow on the way is all right (Keith); the area's edge never is
		let snow = 0;
		const per = (L / n) * (2 * hw) / 3;
		for (let i = 0; i <= n; i++) {
			const c = add(a, mul(sub(b, a), i / n));
			for (const o of [-0.8 * hw, 0, 0.8 * hw]) {
				const k = cellAt(E, add(c, mul(nn, o)));
				if (k < 0 || !E.ins[k]) return false;
				if (!isClear(E, k) && (snow += per) > SLIVER) return false;
			}
		}
		return true;
	}
	/** Waypoints from a to b through spots where it can spin (A* on the grid), or null. */
	let flood: { ver: number; s0: number; g: Map<number, number>; came: Map<number, number> } | null = null;
	let freeVer = -1;
	const freeMemo = new Map<number, boolean>();
	function route(a: Pt, b: Pt): Pt[] | null {
		if (len(sub(a, b)) < 0.05) return [a];
		if (clearRun(a, b)) return [a, b];
		const step = E.cell,
			nx = E.nx,
			ny = E.ny;
		const id = (p: Pt) => Math.round((p[1] - E.y0) / step - 0.5) * nx + Math.round((p[0] - E.x0) / step - 0.5);
		const ctr = (k: number): Pt => [E.x0 + ((k % nx) + 0.5) * step, E.y0 + (Math.floor(k / nx) + 0.5) * step];
		// room to spin at each cell, kept until the cleared ground changes
		if (freeVer !== navVer) {
			freeVer = navVer;
			freeMemo.clear();
		}
		const ok = freeMemo;
		const free = (k: number) => {
			let v = ok.get(k);
			if (v === undefined) ok.set(k, (v = spinIn(ctr(k))));
			return v;
		};
		const s0 = id(a),
			t0 = id(b);
		if (corners) {
			// one search out from where it stands serves every target until the ground changes
			if (!flood || flood.ver !== navVer || flood.s0 !== s0) {
				const gF = new Map<number, number>([[s0, 0]]),
					cameF = new Map<number, number>();
				const q = new Heap();
				q.push(0, s0);
				while (q.size) {
					const k = q.pop(),
						i = k % nx,
						j = Math.floor(k / nx),
						g0 = gF.get(k)!;
					for (let di = -1; di <= 1; di++)
						for (let dj = -1; dj <= 1; dj++) {
							if (!di && !dj) continue;
							const ii = i + di,
								jj = j + dj;
							if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
							const kk = jj * nx + ii;
							if (!free(kk)) continue;
							const ng = g0 + Math.hypot(di, dj) * step;
							if (ng < (gF.get(kk) ?? Infinity)) {
								gF.set(kk, ng);
								cameF.set(kk, k);
								q.push(ng, kk);
							}
						}
				}
				flood = { ver: navVer, s0, g: gF, came: cameF };
			}
			let last = -1;
			if (flood.g.has(t0)) last = t0;
			else {
				// the target's own cell may not have room; step in from a neighbour that does
				let bd = Infinity;
				const i = t0 % nx,
					j = Math.floor(t0 / nx);
				for (let di = -1; di <= 1; di++)
					for (let dj = -1; dj <= 1; dj++) {
						const kk = (j + dj) * nx + i + di;
						const g = flood.g.get(kk);
						if (g !== undefined && g < bd) {
							bd = g;
							last = kk;
						}
					}
			}
			if (last < 0) return hopDrives.length ? hopRoute(a, b) : null;
			const cells: Pt[] = [];
			for (let k: number | undefined = last; k !== undefined && k !== s0; k = flood.came.get(k)) cells.unshift(ctr(k));
			const pts: Pt[] = [a, ...(last === t0 ? cells.slice(0, -1) : cells), b];
			// straighten: from each corner, on as far as a straight drive stays on cleared ground
			const out: Pt[] = [pts[0]];
			let i = 0;
			while (i < pts.length - 1) {
				let j = i + 1;
				while (j < pts.length - 1 && clearRun(pts[i], pts[j + 1])) j++;
				out.push(pts[j]);
				i = j;
			}
			return out;
		}
		const gS = new Map<number, number>([[s0, 0]]),
			came = new Map<number, number>();
		const open = new Heap();
		open.push(len(sub(a, b)), s0);
		const tb = ctr(t0);
		while (open.size) {
			const k = open.pop();
			if (k === t0) break;
			const i = k % nx,
				j = Math.floor(k / nx);
			for (let di = -1; di <= 1; di++)
				for (let dj = -1; dj <= 1; dj++) {
					if (!di && !dj) continue;
					const ii = i + di,
						jj = j + dj;
					if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
					const kk = jj * nx + ii;
					if (kk !== t0 && !free(kk)) continue;
					const ng = gS.get(k)! + Math.hypot(di, dj) * step;
					if (ng < (gS.get(kk) ?? Infinity)) {
						gS.set(kk, ng);
						came.set(kk, k);
						open.push(ng + len(sub(ctr(kk), tb)), kk);
					}
				}
			if (gS.size > 250000) return null;
		}
		if (!came.has(t0)) return hopDrives.length ? hopRoute(a, b) : null;
		const cells: Pt[] = [];
		for (let k: number | undefined = t0; k !== undefined && k !== s0; k = came.get(k)) cells.unshift(ctr(k));
		const pts: Pt[] = [a, ...cells.slice(0, -1), b];
		const out: Pt[] = [pts[0]];
		let i = 0;
		while (i < pts.length - 1) {
			let j = pts.length - 1;
			while (j > i + 1 && !clearRun(pts[i], pts[j])) j--;
			out.push(pts[j]);
			i = j;
		}
		return out;
	}
	/**
	 * Straight drives already plowed. When there's no chain of room to spin between two spots, it can
	 * still get there by driving along these from one spot it can spin on to the next.
	 */
	const hopDrives: Pt[][] = [];
	let hopKey = '',
		hopG: { nodes: Pt[]; adj: [number, number][][] } | null = null;
	function hopGraph() {
		const key = `${navVer}:${raw.length}:${hopDrives.length}`;
		if (hopG && key === hopKey) return hopG;
		const nodes: Pt[] = [];
		const line: number[] = [];
		const at: number[] = [];
		hopDrives.forEach((pl, li) => {
			const L = polyLen(pl);
			for (let d = 0; d <= L + 1e-9; d += 0.3) {
				const q = pointAt(pl, Math.min(d, L)).p;
				if (spinIn(q)) {
					nodes.push(q);
					line.push(li);
					at.push(Math.min(d, L));
				}
			}
		});
		/** the drive runs straight from one spot to the other: it can drive along its own track there */
		const straight = (i: number, j: number) => {
			const pl = hopDrives[line[i]],
				a = nodes[i],
				b = nodes[j],
				e = sub(b, a),
				Le = len(e) || 1e-9;
			for (let d = at[i]; d <= at[j]; d += 0.1) {
				const w = sub(pointAt(pl, d).p, a);
				if (Math.abs((w[0] * e[1] - w[1] * e[0]) / Le) > 0.04) return false;
			}
			return true;
		};
		const n = nodes.length;
		const adj: [number, number][][] = nodes.map(() => []);
		const link0 = (i: number, j: number) => {
			const c = len(sub(nodes[i], nodes[j]));
			adj[i].push([j, c]);
			adj[j].push([i, c]);
		};
		// along a drive, from one spot to the next
		for (let i = 1; i < n; i++) if (line[i] === line[i - 1] && (straight(i - 1, i) || clearRun(nodes[i - 1], nodes[i]))) link0(i - 1, i);
		// where drives meet
		const bucket = new Map<string, number[]>();
		const bk = (q: Pt) => `${Math.floor(q[0] / 0.5)},${Math.floor(q[1] / 0.5)}`;
		nodes.forEach((q, i) => {
			const k = bk(q);
			if (!bucket.has(k)) bucket.set(k, []);
			bucket.get(k)!.push(i);
		});
		for (let i = 0; i < n; i++) {
			const bx = Math.floor(nodes[i][0] / 0.5),
				by = Math.floor(nodes[i][1] / 0.5);
			for (let dx = -1; dx <= 1; dx++)
				for (let dy = -1; dy <= 1; dy++)
					for (const j of bucket.get(`${bx + dx},${by + dy}`) ?? [])
						if (j > i && line[i] !== line[j] && len(sub(nodes[i], nodes[j])) < 0.45 && clearRun(nodes[i], nodes[j])) link0(i, j);
		}
		hopKey = key;
		hopG = { nodes, adj };
		return hopG;
	}
	function hopRoute(a: Pt, b: Pt): Pt[] | null {
		const { nodes, adj: adj0 } = hopGraph();
		const n = nodes.length;
		if (!n) return null;
		const A0 = n,
			B0 = n + 1;
		const all = [...nodes, a, b];
		const adj: [number, number][][] = [...adj0, [], []];
		const extra = new Map<number, [number, number][]>();
		const link = (e: number, i: number) => {
			const c = len(sub(all[e], all[i]));
			adj[e].push([i, c]);
			if (!extra.has(i)) extra.set(i, []);
			extra.get(i)!.push([e, c]);
		};
		for (const e of [A0, B0]) {
			const near = nodes
				.map((q, i) => ({ i, d: len(sub(q, all[e])) }))
				.sort((x, y) => x.d - y.d)
				.slice(0, 40);
			for (const c of near) if (c.d < 0.05 || clearRun(all[e], nodes[c.i])) link(e, c.i);
		}
		const dist = new Float64Array(n + 2).fill(Infinity),
			prev = new Int32Array(n + 2).fill(-1);
		dist[A0] = 0;
		const open = new Heap();
		open.push(0, A0);
		while (open.size) {
			const k = open.pop();
			if (k === B0) break;
			for (const [j, c] of k < n ? adj[k].concat(extra.get(k) ?? []) : adj[k]) {
				// every corner is a spin: count it
				const nd = dist[k] + c + 0.6;
				if (nd < dist[j]) {
					dist[j] = nd;
					prev[j] = k;
					open.push(nd, j);
				}
			}
		}
		if (!isFinite(dist[B0])) return null;
		const pts: Pt[] = [];
		for (let k = B0; k >= 0; k = prev[k]) pts.unshift(all[k]);
		// straighten: skip spots where the drive goes straight on
		const out: Pt[] = [pts[0]];
		let i = 0;
		while (i < pts.length - 1) {
			let j = pts.length - 1;
			while (j > i + 1 && !clearRun(pts[i], pts[j])) j--;
			out.push(pts[j]);
			i = j;
		}
		return out;
	}
	const spinCost = (a: number, b: number) => (Math.abs(wrap(b - a)) / (Math.PI / 2)) * QUARTER;
	const mkPivot = (at: Pt, heading: number, label = 'Spin on cleared ground'): Step => {
		const onPad = hubD >= 0 && len(sub(at, hub)) < 0.05;
		return { kind: 'pivot', pts: [], at, heading, label: onPad ? 'Spin on the turning pad' : label, hub: onPad };
	};
	function poseAfter(list: Step[], p: Pt, h: number): { p: Pt; h: number } {
		for (const st of list) {
			if (st.kind === 'pivot') {
				p = st.centred ? add(st.at!, mul(dir(st.heading!), BACK)) : st.at!;
				h = st.heading!;
			} else if (st.pts.length >= 2) {
				const a = st.pts[st.pts.length - 2],
					b = st.pts[st.pts.length - 1];
				p = b;
				h = st.h1 ?? angOf(st.kind === 'reverse' ? sub(a, b) : sub(b, a));
			}
		}
		return { p, h };
	}
	function costOf(list: Step[], h: number) {
		let c = 0;
		for (const st of list) {
			if (st.kind === 'pivot') {
				c += spinCost(h, st.heading!);
				h = st.heading!;
			} else if (st.pts.length >= 2) {
				// with Keith's rule, backing up counts double: turning and going forwards wins where it can
				c += polyLen(st.pts);
				h = poseAfter([st], st.pts[0], h).h;
			}
		}
		return c;
	}
	let pose = { p: entry, h: h0 };
	let skipped = 0,
		forks = 0;
	const FORK_MIN = 3,
		FORK_MAX = 30,
		PAD_BACK = 4;
	const dot2 = (a: Pt, b: Pt) => a[0] * b[0] + a[1] * b[1];
	/** spots a fork just made room on (for the next lane to start from) */
	const forkSpots: Pt[] = [];
	let padC: Pt | null = null;
	let lastPlow: Pt[] | null = null;
	const syncPose = () => {
		pose = poseAfter(raw.length ? raw : seq.slice(-1), pose.p, pose.h);
	};
	/** Drive from the current pose to T facing hT over cleared ground, or null when there's no way. */
	/** where to turn from where it stands: right here, on along cleared ground ahead, or back along the
	 * pass just plowed (or straight back on cleared ground), whichever is nearer. The same for every
	 * target, so kept until it moves or plows. */
	let escKey = '',
		escVal: { out: Step[]; X: Pt } | null = null;
	/** From the front at p0 facing h0: curve off forwards over cleared ground (no spin on the way, the
	 *  body kept off snow) until there is room for a full spin. The tightest way there, or null. */
	function curveOff(p0: Pt, h0: number): { pts: Pt[]; X: Pt; c: number; h: number } | null {
		const c0 = add(p0, mul(dir(h0), -BACK)),
			behindL = P.machineLen - BACK;
		let res: { pts: Pt[]; X: Pt; c: number; h: number } | null = null;
		for (const r of [0.5, 0.9, 1.4, 2.5])
			for (const sg of [1, -1]) {
				const O = add(c0, mul(left(dir(h0)), sg * r));
				const pts: Pt[] = [p0];
				for (let th = 0.05; th <= Math.PI * 0.75; th += 0.05) {
					const v = sub(c0, O),
						cs = Math.cos(sg * th),
						sn = Math.sin(sg * th);
					const C: Pt = add(O, [v[0] * cs - v[1] * sn, v[0] * sn + v[1] * cs]),
						hh = h0 + sg * th;
					if (!spinWay(Ef, C, hh, hh, BACK, behindL, P.machineWid / 2)) break;
					pts.push(add(C, mul(dir(hh), BACK)));
					if (spinIn(C)) {
						if (!res || r * th < res.c) res = { pts, X: C, c: r * th, h: hh };
						break;
					}
				}
			}
		return res;
	}
	function escape(): { out: Step[]; X: Pt } | null {
		const { p, h } = pose;
		const key = `${navVer}:${raw.length}:${p[0]}:${p[1]}:${h}:${lastPlow ? lastPlow.length + ':' + lastPlow[0][0] : '-'}`;
		if (key === escKey) return escVal && { out: escVal.out.slice(), X: escVal.X };
		const out: Step[] = [];
		let X: Pt | null = null;
		if (spinIn(p)) X = p;
		else {
			let ahead: { q: Pt; d: number } | null = null,
				behind: { q: Pt; d: number; st: Step } | null = null;
			for (let d = 0.1; d <= 6; d += 0.1) {
				const q = add(p, mul(dir(h), d));
				if (!clearRun(p, q)) break;
				if (spinIn(q)) {
					ahead = { q, d };
					break;
				}
			}
			const own = !!lastPlow && len(sub(lastPlow[lastPlow.length - 1], p)) < 0.05;
			// back along the pass just plowed, and on straight back over cleared ground beyond its start
			let track: Pt[], ownL = 0;
			if (own) {
				track = lastPlow!.slice().reverse();
				ownL = polyLen(track);
				const a = track[track.length - 1],
					b = track[track.length - 2],
					v = sub(a, b),
					lv = len(v);
				if (lv > 1e-6) track.push(add(a, mul(v, 12 / lv)));
			} else track = [p, add(p, mul(dir(h), -15))];
			const L = polyLen(track);
			const tail = own ? pointAt(track, ownL).p : p;
			const ds: number[] = [];
			for (let d = 0.1; d <= Math.min(L, ahead ? ahead.d : Infinity); d += 0.1) {
				// the start of its own pass too, exactly: it may be the one spot with room
				if (ownL > 0 && d > ownL && ds[ds.length - 1] < ownL) ds.push(ownL);
				ds.push(d);
			}
			for (const d of ds) {
				const q = pointAt(track, d).p;
				if (d > ownL && !clearRun(tail, q)) break;
				if (spinIn(q)) {
					behind = { q, d, st: { kind: 'reverse', pts: slice(track, 0, d), label: own ? 'Back up along the pass just plowed' : 'Back up on cleared ground' } };
					break;
				}
			}
			// or a quarter turn toward cleared ground beside the track, where the body stays off the snow
			// as it turns, then on into room for a full spin: no need to back all the way out
			let aside: { q: Pt; Z: Pt; h2: number; c: number; st: Step | null } | null = null;
			const best = behind ? behind.d : ahead ? ahead.d : Infinity;
			for (let dd = BACK; dd <= Math.min(L, BACK + best); dd += 0.1) {
				// facing the way it came (the track runs backwards from here); without backing up at all, the
				// spin centre is straight behind the front, facing as it is now (the track may curve)
				const tq = pointAt(track, dd),
					still = dd <= BACK + 0.05,
					q = still ? add(p, mul(dir(h), -BACK)) : tq.p,
					hq = still ? h : tq.h + Math.PI;
				if (dd > ownL && !clearRun(tail, q)) break;
				for (const sg of [1, -1]) {
					const h2 = hq + (sg * Math.PI) / 2;
					if (!spinWay(Ef, q, hq, h2, BACK, P.machineLen - BACK, P.machineWid / 2)) continue;
					for (let e = 0.1; e <= 3; e += 0.1) {
						const Z = add(q, mul(dir(h2), e));
						if (!clearRun(q, Z)) break;
						if (spinIn(Z)) {
							const c = dd - BACK + QUARTER + e;
							if (!aside || c < aside.c) aside = { q, Z, h2, c, st: dd > BACK + 0.05 ? { kind: 'reverse', pts: slice(track, 0, dd), label: own ? 'Back up a little along the pass just plowed' : 'Back up a little on cleared ground' } : null };
							break;
						}
					}
				}
				if (aside) break;
			}
			// or curve off forwards onto cleared ground beside it (no spin on the way, the body stays on
			// cleared ground) until there is room for a full spin
			const arcOut = curveOff(p, h);
			// Keith: back only a little. Where the first room to spin is far back along the track, back up
			// a little (6 m at most) and curve off forwards onto the cleared ground beside it instead
			let backArc: { d: number; arc: { pts: Pt[]; X: Pt; c: number; h: number }; c: number } | null = null;
			if (Math.min(best, aside ? aside.c : Infinity, arcOut ? arcOut.c : Infinity) > 6)
				for (let d = 0.2; d <= Math.min(6, L) && !backArc; d += 0.2) {
					const tq = pointAt(track, d);
					if (d > ownL && !clearRun(tail, tq.p)) break;
					const a = curveOff(tq.p, tq.h + Math.PI);
					if (a) backArc = { d, arc: a, c: d + a.c };
				}
			const bestAside = aside ? aside.c : Infinity;
			if (backArc) {
				out.push({ kind: 'reverse', pts: slice(track, 0, backArc.d), label: own ? 'Back up a little along the pass just plowed' : 'Back up a little on cleared ground' });
				out.push({ kind: 'transit', pts: backArc.arc.pts, label: 'Curve off onto cleared ground', h1: backArc.arc.h });
				X = backArc.arc.X;
			} else if (arcOut && arcOut.c < Math.min(best, bestAside)) {
				out.push({ kind: 'transit', pts: arcOut.pts, label: 'Curve off onto cleared ground', h1: arcOut.h });
				X = arcOut.X;
			} else if (aside && aside.c < best) {
				if (aside.st) out.push(aside.st);
				else out.push({ kind: 'reverse', pts: [p, aside.q], label: 'Line up to turn' });
				out.push(mkPivot(aside.q, aside.h2, 'Quarter turn toward cleared ground'));
				out.push({ kind: 'transit', pts: [aside.q, aside.Z], label: 'Drive into room to spin' });
				X = aside.Z;
			} else if (behind) {
				X = behind.q;
				out.push(behind.st);
			} else if (ahead) {
				X = ahead.q;
				out.push({ kind: 'transit', pts: [p, ahead.q], label: 'Drive on over cleared ground' });
			}
		}
		escKey = key;
		escVal = X ? { out, X } : null;
		return escVal && { out: escVal.out.slice(), X: escVal.X };
	}
	function navPlan(T: Pt, hT: number, maxBack = 8): { steps: Step[]; cost: number } | null {
		const { p, h } = pose;
		const out: Step[] = [];
		if (len(sub(T, p)) < 0.05) {
			if (Math.abs(wrap(hT - h)) < 1e-3) return { steps: [], cost: 0 };
		} else if (Math.abs(wrap(angOf(sub(T, p)) - h)) < 0.02 && Math.abs(wrap(hT - h)) < 0.02 && clearRun(p, T))
			return { steps: [{ kind: 'transit', pts: [p, T], label: 'Drive on over cleared ground' }], cost: len(sub(T, p)) };
		// where to line up: the target itself, or a spin spot behind it with cleared ground up to it
		let Y: Pt | null = null;
		if (spinIn(T)) Y = T;
		else
			for (let d = 0.1; d <= maxBack; d += 0.1) {
				const q = add(T, mul(dir(hT), -d));
				if (!clearRun(q, T)) break;
				if (spinIn(q)) {
					Y = q;
					break;
				}
			}
		if (!Y) return null;
		const Yt = Y;
		const finish = (out: Step[], wp: Pt[]) => {
			for (let i = 1; i < wp.length; i++) {
				if (len(sub(wp[i], wp[i - 1])) < 0.02) continue;
				out.push(mkPivot(wp[i - 1], angOf(sub(wp[i], wp[i - 1]))));
				out.push({ kind: 'transit', pts: [wp[i - 1], wp[i]], label: 'Drive over cleared ground' });
			}
			out.push(mkPivot(Yt, hT));
			if (Yt !== T) out.push({ kind: 'transit', pts: [Yt, T], label: 'Drive over cleared ground' });
			return { steps: out, cost: costOf(out, h) };
		};
		let best: { steps: Step[]; cost: number } | null = null;
		const own = !!lastPlow && lastPlow.length >= 2 && len(sub(lastPlow[lastPlow.length - 1], p)) < 0.05;
		const esc = escape();
		if (esc) {
			const out: Step[] = [...esc.out];
			let wp = route(esc.X, Yt);
			// the nearest room to spin may lead nowhere (a pocket of a corridor): back out all the way
			// along the pass just plowed instead, to where it started from
			if (!wp && own && len(sub(lastPlow![0], esc.X)) > 0.05 && spinIn(lastPlow![0])) {
				wp = route(lastPlow![0], Yt);
				if (wp) {
					out.length = 0;
					out.push({ kind: 'reverse', pts: lastPlow!.slice().reverse(), label: 'Back up along the pass just plowed' });
				}
			}
			if (wp) best = finish(out, wp);
		}
		// Keith's rule: rather than back down its own pass, spin where there is room near its end (a
		// trident, or ground cleared beside it) and drive the pass forwards back to where it started
		if (turnFirst && own && !trident) {
			const lp = lastPlow!,
				Lp = polyLen(lp);
			let d0 = -1,
				dS = -1;
			for (let d = 0; d <= Math.min(4, Lp); d += 0.1)
				if (spinIn(pointAt(lp, d).p)) {
					d0 = d;
					break;
				}
			for (let d = Lp; d >= Math.max(0, Lp - PAD_BACK); d -= 0.1)
				if (spinIn(pointAt(lp, d).p)) {
					dS = d;
					break;
				}
			if (d0 >= 0 && dS > d0 + 0.3) {
				const O = pointAt(lp, d0).p,
					S = pointAt(lp, dS).p;
				const wp = route(O, Yt);
				if (wp) {
					const out: Step[] = [];
					if (Lp - dS > 0.05) out.push({ kind: 'reverse', pts: slice(lp, dS, Lp).reverse(), label: 'Back up a little along the pass just plowed' });
					const back = slice(lp, d0, dS).reverse();
					out.push(mkPivot(S, angOf(sub(back[1], back[0])), 'Turn round where there is room'));
					out.push({ kind: 'transit', pts: back, label: 'Drive back along its own pass, forwards' });
					const c = finish(out, wp);
					if (!best || c.cost < best.cost) best = c;
				}
			}
		}
		return best;
	}
	/** The tree route (back out along parents, out along the target's), tried without driving it. */
	function treeRoute(T: PNode | null, d: number) {
		const n0 = raw.length,
			cn = curNode,
			cd = curD;
		inTrial++;
		goTo(T, d);
		inTrial--;
		const st = raw.splice(n0);
		navVer++;
		curNode = cn;
		curD = cd;
		return { steps: st, cost: costOf(st, pose.h) };
	}
	function apply(list: Step[]) {
		for (const st of list) {
			if (st.kind === 'pivot' ? false : polyLen(st.pts) <= 0.01) continue;
			// Keith: never drive forwards over cleared ground when it could be plowing. A long straight
			// drive with snow a lane or two to the side plows that instead, easing over and back.
			if (st.kind === 'transit' && (turnFirst || ringMode || rake)) {
				const L = polyLen(st.pts);
				if (L >= 6 && len(sub(st.pts[st.pts.length - 1], st.pts[0])) > 0.98 * L) {
					syncPose();
					if (len(sub(pose.p, st.pts[0])) < 0.05 && Math.abs(wrap(pose.h - angOf(sub(st.pts[1], st.pts[0])))) < 0.05 && plowBesideBack(st.pts, '')) continue;
				}
			}
			raw.push(st);
		}
		if (list.length) lastPlow = null;
		syncPose();
	}
	/** Reverse distance from the end of a just-plowed pass to the first spot where it can spin. */
	function exitCost(pts: Pt[]) {
		E.gen++;
		Ef.gen++;
		stamp(E, pts, hw - 0.5 * E.cell, 1, true);
		stamp(Ef, pts, hw, 1, true);
		const L = polyLen(pts),
			rv = pts.slice().reverse();
		let c = L + QUARTER * 2;
		for (let d = 0; d <= L; d += 0.2)
			if (spinIn(pointAt(rv, d).p)) {
				c = d;
				break;
			}
		E.gen++;
		Ef.gen++;
		return c;
	}
	/** Where along a pass there is still snow under the blade: [first, last] distance, or null. */
	function freshRange(pts: Pt[]): [number, number] | null {
		const L = polyLen(pts),
			step = E.cell * 0.7;
		let d0 = -1,
			d1 = -1;
		for (let d = 0; d <= L + 1e-9; d += step) {
			const { p, h } = pointAt(pts, Math.min(d, L)),
				nn = left(dir(h));
			let n = 0;
			for (let o = -hw * 0.9; o <= hw * 0.9 + 1e-9; o += E.cell * 0.7) {
				const k = cellAt(E, add(p, mul(nn, o)));
				if (k >= 0 && E.ins[k] && !isClear(E, k)) n++;
			}
			if (n >= 2) {
				if (d0 < 0) d0 = d;
				d1 = d;
			}
		}
		return d0 < 0 ? null : [Math.max(0, d0 - 0.3), Math.min(L, d1 + 0.4)];
	}
	/** Second passes: where thrown-back snow lies along a pass, or null. */
	function snowRange(pts: Pt[]): [number, number] | null {
		const L = polyLen(pts),
			step = G.cell * 2;
		let d0 = -1,
			d1 = -1;
		for (let d = 0; d <= L + 1e-9; d += step) {
			const { p, h } = pointAt(pts, Math.min(d, L)),
				nn = left(dir(h));
			let sn = 0;
			for (let o = -hw; o <= hw + 1e-9; o += G.cell) {
				const k = cellAt(G, add(p, mul(nn, o)));
				if (k >= 0 && G.ins[k]) sn += snow[k];
			}
			if (sn >= 0.5) {
				if (d0 < 0) d0 = d;
				d1 = d;
			}
		}
		return d0 < 0 ? null : [Math.max(0, d0 - 0.5), Math.min(L, d1 + 0.5)];
	}
	/** Plow only where there's snow: cleared stretches before it are driven, after it are left out. */
	function plowFresh(pts: Pt[], label: string, warn: boolean | undefined, second: boolean, keepTail: boolean): { pts: Pt[]; d1: number } | null {
		const L = polyLen(pts);
		const fr = second ? snowRange(pts) : freshRange(pts);
		if (!fr) {
			if (keepTail) raw.push({ kind: 'transit', pts, label: 'Drive over cleared ground' });
			return null;
		}
		const [d0, d1] = fr;
		if (d0 > 0.05) raw.push({ kind: 'transit', pts: slice(pts, 0, d0), label: 'Drive over cleared ground' });
		const plowed = slice(pts, d0, d1);
		raw.push({ kind: 'plow', pts: plowed, label, warn, second });
		stampE(plowed);
		if (keepTail && d1 < L - 0.05) raw.push({ kind: 'transit', pts: slice(pts, d1, L), label: 'Drive on over cleared ground' });
		return { pts: plowed, d1 };
	}
	/** A straight lane whose spin spot isn't clear yet: spin a little along the parent and S-curve over. */
	function sEntry(nd: PNode): PNode | null {
		const par = nd.parent!;
		if (nd.pts.length !== 2) return null;
		for (let e = 0.1; e <= 3; e += 0.1)
			for (const sg of [1, -1]) {
				const dd = nd.attachD + sg * e;
				if (dd < par.straightFrom || dd > par.len) continue;
				const q = pointAt(par.pts, dd);
				if (!spinIn(q.p)) continue;
				const hl = nd.h0,
					shift = nd.attachD - dd,
					phi = Math.acos(Math.max(-1, 1 - Math.abs(shift) / (2 * R)));
				const L0 = left(dir(hl)),
					sgn = Math.sign((L0[0] * dir(q.h)[0] + L0[1] * dir(q.h)[1]) * shift) || 1;
				const a1 = arc(q.p, hl, sgn * phi, R),
					a2 = arc(a1[a1.length - 1], hl + sgn * phi, -sgn * phi, R),
					ap = a1.concat(a2.slice(1)),
					e2 = ap[ap.length - 1];
				const rest = (nd.pts[1][0] - e2[0]) * dir(hl)[0] + (nd.pts[1][1] - e2[1]) * dir(hl)[1];
				if (rest < 0.3 || !ap.every((x) => inside(x, A))) continue;
				const pts = ap.concat([add(e2, mul(dir(hl), rest))]);
				return { ...nd, pts, attachD: dd, len: polyLen(pts), straightFrom: polyLen(ap) };
			}
		return null;
	}
	function lanePass(nd0: PNode, second: boolean) {
		syncPose();
		// nothing left to plow on it: skip it (corridors and strips are always cleared in full)
		if (!second && !nodes.some((o) => o.parent === nd0 && o.kind === 'side') && nd0.kind !== 'side' && nd0.kind !== 'corridor' && !freshRange(nd0.pts)) return;
		if (second && !snowRange(nd0.pts)) return;
		const nd = nd0.entry === 'spin' && nd0.parent && nd0.kind === 'lane' && !spinIn(pointAt(nd0.parent.pts, nd0.attachD).p) ? (sEntry(nd0) ?? nd0) : nd0;
		const pa = nd.parent ? pointAt(nd.parent.pts, nd.attachD) : null;
		if (!pa || nd.kind === 'pad' || nd === entrySpine) return runPass(nd, second);
		const label = (second ? 'Second pass: ' : '') + nd.label;
		const hStart = nd.entry === 'spin' ? nd.h0 : pa.h;
		// forward from where the pass leaves its parent, by the tree or straight over cleared ground
		const tr = treeRoute(nd.parent, nd.attachD);
		if (nd.entry === 'spin') {
			tr.steps.push(mkPivot(pa.p, nd.h0, 'Spin on the cleared corridor'));
			tr.cost = costOf(tr.steps, pose.h);
		}
		// the tree route is only good if every spin on it is on cleared ground by now
		if (tr.steps.some((x) => x.kind === 'pivot' && !spinIn(x.at!))) tr.cost += 1e6;
		const nv = navPlan(pa.p, hStart);
		const fwd = nv && (nv.cost < tr.cost || (turnFirst && nv.cost <= tr.cost)) ? { ...nv, tree: false } : { ...tr, tree: true };
		const fwdCost = fwd.cost + nd.len + exitCost(nd.pts);
		// backward, for straight lanes: start on cleared ground near the far end and plow back to the parent
		let bwd: { steps: Step[]; cost: number; Q: Pt; dQ: number } | null = null;
		if (nd.kind === 'lane' && nd.pts.length === 2) {
			const u = mul(sub(nd.pts[1], nd.pts[0]), 1 / nd.len);
			for (let d = nd.len; d >= 1; d -= 0.1) {
				const Q = add(nd.pts[0], mul(u, d));
				if (!spinIn(Q)) continue;
				const stub = nd.len - d;
				const nq = navPlan(Q, stub > 0.1 ? angOf(u) : angOf(u) + Math.PI);
				if (nq) bwd = { steps: nq.steps, cost: nq.cost + 2 * stub + (stub > 0.1 ? 2 * QUARTER : 0) + d, Q, dQ: d };
				break;
			}
		}
		// no way in without spinning on snow: leave it rather than risk getting stuck
		if (fwd.cost >= 1e6 && !bwd) {
			skipped++;
			return;
		}
		if (bwd && bwd.cost < fwdCost) {
			apply(bwd.steps);
			const u = mul(sub(nd.pts[1], nd.pts[0]), 1 / nd.len),
				stub = nd.len - bwd.dQ;
			if (stub > 0.1) {
				const sp = plowFresh([bwd.Q, nd.pts[1]], label + ' (far end)', nd.warn, second, false);
				if (sp) raw.push({ kind: 'reverse', pts: [sp.pts[sp.pts.length - 1], bwd.Q], label: `Back up along ${nd.label.toLowerCase()}` });
				raw.push(mkPivot(bwd.Q, angOf(u) + Math.PI));
			}
			// on to the parent corridor even past the snow, so it can spin there
			plowFresh([bwd.Q, nd.pts[0]], label, nd.warn, second, true);
			lastPlow = null;
			curNode = nd.parent;
			curD = nd.attachD;
			syncPose();
			return;
		}
		if (fwd.tree) {
			goTo(nd.parent, nd.attachD);
			if (nd.entry === 'spin') pivot(pa.p, nd.h0, 'Spin on the cleared corridor');
		} else apply(fwd.steps);
		curNode = nd.parent;
		curD = nd.attachD;
		const plowed = plowFresh(nd.pts, label, nd.warn, second, false);
		if (!plowed) {
			// nothing left to plow after all: it stays where the pass leaves its parent
			lastPlow = null;
			syncPose();
			return;
		}
		const dEnd = plowed.d1;
		lastPlow = slice(nd.pts, 0, dEnd);
		curNode = nd;
		curD = dEnd;
		syncPose();
		// a dead end: turn round in a trident rather than back down the pass
		if (turnFirst && lastPlow) {
			padC = null;
			const n0 = raw.length;
			forkPad(lastPlow);
			forkSpots.length = 0;
			syncPose();
			// having turned, plow the snow beside it on the way back (Keith: not back over cleared ground)
			if (padC && raw.length > n0 && nd.kind === 'lane' && nd.pts.length === 2) backBeside(nd, padC);
		}
	}
	/** From the room a trident made beside lane nd, plow the line beside it back toward nd's start. */
	function backBeside(nd: PNode, C: Pt) {
		if (!spinIn(C)) return;
		const u = mul(sub(nd.pts[0], nd.pts[1]), 1 / nd.len),
			tEnd = dot2(sub(nd.pts[0], C), u),
			t = Math.min(rayHit(C, u, A).t - M, tEnd + 0.3);
		if (t < 1) return;
		const line: Pt[] = [C, add(C, mul(u, t))];
		const fr = freshRange(line);
		if (!fr || fr[1] - fr[0] < 0.8) return;
		const nv = navPlan(C, angOf(u));
		if (!nv) return;
		apply(nv.steps);
		const pl = plowFresh(line, `Lane beside ${nd.label.toLowerCase()}, plowed back from the trident`, false, false, false);
		if (!pl) return;
		lastPlow = slice(line, 0, pl.d1);
		curNode = nd.parent;
		curD = nd.attachD;
		syncPose();
	}
	/**
	 * At the end of a run with snow on both sides: rather than back out the whole run, plow a fork
	 * forward. Back up a little along its own track, plow a curve off to one side, back along it, the
	 * same to the other side and a little further back, until there is room to spin. Only when backing
	 * out would cost more than the fork is likely to.
	 */
	function forkPad(track: Pt[], force = false, side = 0) {
		const L = polyLen(track);
		if (L < 1.5) return;
		const room = () => {
			for (let d = 0; d <= Math.min(PAD_BACK, L); d += 0.1) if (spinIn(pointAt(track, L - d).p)) return true;
			return false;
		};
		if (!rake && room()) {
			return;
		}
		const esc = escape();
		const backCost = esc ? costOf(esc.out, pose.h) : Infinity;
		if (!trident && !rake && backCost < FORK_MIN) {
			return;
		}
		// ideal with turning spaces: the fans have their own curve (Keith), not the curve limits
		const Rf = rake ? Math.max(0.3, P.fanRadius ?? 1.5) : Math.min(R, P.zoneRadius ?? R);
		const tip = pointAt(track, L);
		// The fork only pays when it is where the next run starts: the lane beside this one, plowed back
		// from the fork. Otherwise it would have to drive back over this run anyway.
		const beside = (sg: number, d: number) => {
			const t = pointAt(track, L - d);
			return add(t.p, mul(left(dir(t.h)), sg * s));
		};
		const nb = [1, -1].filter((sg) => {
			const a = beside(sg, Math.min(rake ? 8 : 3, L - 0.2)),
				b = beside(sg, rake ? Math.min(1, L - 0.2) : 0.2);
			if (side && sg !== side) return false;
			// ideal with turning spaces: the next lane may end short of this one (a slanted edge)
			if (rake) {
				for (let d = 0.5; d <= Math.min(8, L - 0.2); d += 0.5) {
					const x = beside(sg, d),
						y = beside(sg, Math.min(L - 0.2, d + 1));
					if (inside(x, A) && inside(y, A) && freshRange([y, x])) return true;
				}
				return false;
			}
			return inside(a, A) && inside(b, A) && !!freshRange([a, b]);
		});
		if (!nb.length) {
			return;
		}
		const roomNext = () => {
			for (let d = 0.2; d <= Math.min(PAD_BACK, L); d += 0.1) for (const sg of nb) if (spinIn(beside(sg, d))) return true;
			return false;
		};
		// Room to turn into the next lane: a spin circle on this track and one on the next lane's line,
		// side by side, d back from the end (further back where the end is against an edge). Pick prongs
		// that clear the most of the snow in there for the driving they take, until it is all clear.
		type Prong = { b: number; ap: Pt[] };
		// Keith: at an edge the prongs turn until they run along it, at its angle, instead of a fixed
		// quarter turn (ideal with turning spaces)
		const endP = pointAt(track, L);
		let edgeH: number | null = null;
		if (rake) {
			let bd = Infinity;
			for (const [ea, eb] of edgeSegs) {
				const e = sub(eb, ea),
					L2 = e[0] * e[0] + e[1] * e[1] || 1e-12,
					t = Math.max(0, Math.min(1, dot2(sub(endP.p, ea), e) / L2)),
					dd = len(sub(endP.p, add(ea, mul(e, t))));
				if (dd < bd) {
					bd = dd;
					edgeH = angOf(e);
				}
			}
			if (bd > 3) edgeH = null;
		}
		const turnTo = (sg: number) => {
			if (edgeH === null) return sg * Math.PI * 0.5;
			// the edge's direction that leads off to this side
			const nJ = left(dir(endP.h)),
				hT = dot2(dir(edgeH), nJ) * sg >= 0 ? edgeH : edgeH + Math.PI,
				th = wrap(hT - endP.h);
			// a quarter turn, like the 90° turn it stands for, unless the edge turns further than that
			return Math.sign(th) === sg && Math.abs(th) > Math.PI * 0.5 && Math.abs(th) < 2.6 ? th : sg * Math.PI * 0.5;
		};
		const prongs = (sg: number): Prong[] => {
			const out: Prong[] = [];
			const th = turnTo(sg);
			for (let b = 0.3; b <= Math.min(rake ? 9 : 5, L - 0.3); b += 0.3) {
				const J = pointAt(track, L - b),
					nJ = left(dir(J.h));
				for (const rr of [Rf, Rf * 1.6, Rf * 2.5])
					for (const reach of [0.5, 0.8, 1.1, 1.4]) {
						const full = arc(J.p, J.h, th, rr);
						let cut = 1;
						while (cut < full.length && inside(full[cut], A) && edgeDist(full[cut]) >= M && Math.abs(dot2(sub(full[cut - 1], J.p), nJ)) < reach) cut++;
						let ap = full.slice(0, cut);
						// Keith: a prong that stops close to the edge goes on to it, so no strip of snow is left
						// between them (within the distance set; on along its last heading past a quarter turn)
						const st = rake ? (P.fanStretch ?? 0) : 0;
						if (st > 0 && ap.length >= 2) {
							const xt = full.slice();
							const hE = angOf(sub(full[full.length - 1], full[full.length - 2]));
							for (let e = 0.15; e <= st + 1e-9; e += 0.15) xt.push(add(full[full.length - 1], mul(dir(hE), e)));
							let c2 = cut,
								ex = 0;
							while (c2 < xt.length && inside(xt[c2], A) && edgeDist(xt[c2]) >= M && ex <= st) {
								ex += len(sub(xt[c2], xt[c2 - 1]));
								c2++;
							}
							if (c2 > cut && ex <= st && (c2 >= xt.length ? false : !inside(xt[c2], A) || edgeDist(xt[c2]) < M)) ap = xt.slice(0, c2);
						}
						if (ap.length >= 2 && polyLen(ap) >= 0.4) out.push({ b, ap });
					}
			}
			return out;
		};
		const cellsUnder = (ap: Pt[]) => {
			const ks = new Set<number>();
			for (let d = 0, Lp = polyLen(ap); d <= Lp; d += Ef.cell * 0.5) {
				const { p, h } = pointAt(ap, d),
					nn = left(dir(h));
				for (let o = -hw; o <= hw + 1e-9; o += Ef.cell * 0.5) {
					const k = cellAt(Ef, add(p, mul(nn, o)));
					if (k >= 0) ks.add(k);
				}
			}
			// only the cells the blade really covers (centre within its half width), as the stamp counts them
			const near = (k: number) => {
				const c: Pt = [Ef.x0 + ((k % Ef.nx) + 0.5) * Ef.cell, Ef.y0 + (Math.floor(k / Ef.nx) + 0.5) * Ef.cell];
				let m = Infinity;
				for (let i = 1; i < ap.length; i++) {
					const a = ap[i - 1],
						e = sub(ap[i], a),
						L2 = e[0] * e[0] + e[1] * e[1] || 1,
						u = Math.max(0, Math.min(1, dot2(sub(c, a), e) / L2));
					m = Math.min(m, len(sub(c, add(a, mul(e, u)))));
				}
				return m <= hw - 0.01;
			};
			for (const k of [...ks]) if (!near(k)) ks.delete(k);
			return ks;
		};
		let best: {
			plan: Prong[];
			cost: number;
			d: number;
			sg: number;
			score: number;
		} | null = null;
		for (const sg of nb) {
			const cand = prongs(sg).map((x) => ({ ...x, ks: cellsUnder(x.ap) }));
			for (let d = 0.8; d <= Math.min(rake ? 6 : PAD_BACK, L - 0.3); d += 0.4)
				for (let k = 1; k <= 3; k++) {
					const T = pointAt(track, L - d).p,
						C = beside(sg * k, d);
					// One wide spin zone beside this lane, centred on the next lane's line: it curves forward into
					// it, spins, and goes out the other side onto the lane after (one lane skipped). The way in
					// from its own track only needs to be as wide as the machine.
					// k > 1: a wider zone, a spin circle on each of the next k lane lines, so the lanes after this
					// one end in room that is already there (one long trident serving several lanes)
					const Cs = Array.from({ length: k }, (_, j) => beside(sg * (j + 1), d));
					if (Cs.some((c) => edgeDist(c) < halfFoot + 0.7 * Ef.cell)) continue;
					const need = new Set<number>();
					const qs: [Pt, number][] = [];
					for (let t = 0; t <= 1.0001; t += 0.1) qs.push([add(T, mul(sub(C, T), t)), hw + 0.15]);
					for (const c of Cs) qs.push([c, halfFoot]);
					// ideal with turning spaces: the next lane from its spin circle on out to the edge too, so it can
					// be joined there with nothing left behind it
					if (rake) {
						const u = dir(pointAt(track, L).h);
						for (let t = 0.2; t < 12; t += 0.2) {
							const q = add(Cs[0], mul(u, t));
							if (!inside(q, A) || edgeDist(q) < P.margin + hw - 0.05) break;
							qs.push([q, hw + 0.05]);
						}
					}
					for (const [q, rq] of qs) {
						const i0 = Math.floor((q[0] - rq - Ef.x0) / Ef.cell),
							i1 = Math.floor((q[0] + rq - Ef.x0) / Ef.cell),
							j0 = Math.floor((q[1] - rq - Ef.y0) / Ef.cell),
							j1 = Math.floor((q[1] + rq - Ef.y0) / Ef.cell);
						for (let j = j0; j <= j1; j++)
							for (let i = i0; i <= i1; i++) {
								if (i < 0 || j < 0 || i >= Ef.nx || j >= Ef.ny) continue;
								const cx = Ef.x0 + (i + 0.5) * Ef.cell - q[0],
									cy = Ef.y0 + (j + 0.5) * Ef.cell - q[1];
								if (cx * cx + cy * cy > (rq - Ef.cell) ** 2) continue;
								const k = j * Ef.nx + i;
								if (Ef.ins[k] && !isClear(Ef, k)) need.add(k);
							}
					}
					const plan: Prong[] = [];
					let cost = 0,
						at0 = L;
					while (need.size) {
						let pick: (typeof cand)[number] | null = null,
							pv = 0,
							pc = 0;
						for (const c of cand) {
							let n = 0;
							for (const k of c.ks) if (need.has(k)) n++;
							if (!n) continue;
							const cc = 2 * polyLen(c.ap) + Math.abs(at0 - (L - c.b)) + 0.3;
							if (n / cc > pv) {
								pv = n / cc;
								pick = c;
								pc = cc;
							}
						}
						if (!pick) break;
						plan.push(pick);
						cost += pc;
						at0 = L - pick.b;
						for (const k of pick.ks) need.delete(k);
						if (best && cost / k >= best.score) break;
					}
					if (need.size || (best && cost / k >= best.score)) continue;
					best = { plan, cost, d, sg, score: cost / k };
				}
		}
		if (!best || best.score > FORK_MAX || (!P.padAlways && !force && best.cost >= backCost)) return;
		// the prongs in the order they start along the track, from the end back
		const plan = best.plan.slice().sort((x, y) => x.b - y.b);
		let at = L,
			lastAp: Pt[] | null = null;
		const n0 = raw.length;
		for (const x of plan) {
			const ap = x.ap;
			if (![...cellsUnder(ap)].some((k) => Ef.ins[k] && !isClear(Ef, k))) continue;
			if (at > L - x.b + 0.02) move('reverse', slice(track, L - x.b, at).reverse(), 'Back up along its own track to the next prong');
			else if (at < L - x.b - 0.02) move('transit', slice(track, at, L - x.b), 'Drive on over cleared ground');
			syncPose();
			// the whole prong: the fine grid that spins are checked on can have snow past where the coarse
			// one sees the end of it
			const fr = freshRange(ap),
				La = polyLen(ap),
				d0 = fr ? Math.max(0, fr[0] - 0.3) : 0;
			if (d0 > 0.05)
				raw.push({
					kind: 'transit',
					pts: slice(ap, 0, d0),
					label: 'Drive over cleared ground'
				});
			const pts = slice(ap, d0, La);
			raw.push({ kind: 'plow', pts, label: 'Trident prong' });
			stampE(pts);
			move('reverse', ap.slice().reverse(), 'Back up along the prong just plowed');
			lastAp = ap;
			at = L - x.b;
			syncPose();
		}
		// Keith's rule: there must be room to spin on its own track, close to the end, or it would still
		// back down the whole pass. Where the trident left none, more curves off the track (a fan) until
		// there is.
		const roomOnTrack = () => {
			for (let d = 0; d <= Math.min(PAD_BACK, L); d += 0.1) if (spinIn(pointAt(track, L - d).p)) return true;
			return false;
		};
		if (turnFirst && !trident && !roomOnTrack())
			for (const b of [0.6, 1.0, 1.4, 1.8, 2.2, 2.6, 3.0, 3.4]) {
				if (roomOnTrack() || b > L - 0.3) break;
				for (const sg of [best.sg, -best.sg]) {
					if (roomOnTrack()) break;
					const J = pointAt(track, L - b);
					for (const rr of [Rf, Rf * 1.6]) {
						const full = arc(J.p, J.h, sg * 1.4, rr);
						let cut = 1;
						while (cut < full.length && inside(full[cut], A) && edgeDist(full[cut]) >= M) cut++;
						const ap = full.slice(0, cut);
						if (ap.length < 2 || polyLen(ap) < 0.4 || !freshRange(ap)) continue;
						if (at > L - b + 0.02) move('reverse', slice(track, L - b, at).reverse(), 'Back up along its own track to the next prong');
						else if (at < L - b - 0.02) move('transit', slice(track, at, L - b), 'Drive on over cleared ground');
						syncPose();
						raw.push({ kind: 'plow', pts: ap, label: 'Trident prong' });
						stampE(ap);
						move('reverse', ap.slice().reverse(), 'Back up along the prong just plowed');
						lastAp = ap;
						at = L - b;
						syncPose();
						break;
					}
				}
			}
		// the last prong: no backing all the way out of it. The trident is clear now, so it backs up only
		// as far as it needs to spin there and then goes on forwards into the next lane.
		const lr = raw[raw.length - 1];
		if (lastAp && lr && lr.kind === 'reverse' && lr.label === 'Back up along the prong just plowed') {
			raw.pop();
			lastPlow = slice(track, 0, at).concat(lastAp.slice(1));
		} else lastPlow = slice(track, 0, at);
		if (raw.length > n0) forks++;
		padC = beside(best.sg, best.d);
		for (let d = 0; d <= Math.min(PAD_BACK, L); d += 0.2) {
			forkSpots.push(pointAt(track, L - d).p);
			forkSpots.push(beside(best.sg, d));
		}
		// it's on its own track now: backing out from here, if it must, is along that track
		syncPose();
	}
	function goHome() {
		if (hubD >= 0) {
			syncPose();
			const tr = treeRoute(entrySpine, hubD);
			const nv = navPlan(hub, h0);
			if (nv && nv.cost < tr.cost) {
				apply(nv.steps);
				curNode = entrySpine;
				curD = hubD;
			}
			// Keith's rule: forwards out, not backing down the drive in. It turns round on the pad and
			// drives out (or stays on the pad, where the run goes on to another area from here).
			if (turnFirst && entrySpine) {
				goTo(entrySpine, hubD);
				if (P.stayAtHub) {
					endsAtHub = true;
					return;
				}
				const out = slice(entrySpine.pts, hubD, 0);
				if (polyLen(out) > 0.05) {
					pivot(hub, angOf(sub(out[1], out[0])), 'Turn round on the turning pad');
					move('transit', out, 'Drive out along the drive in');
				}
				curNode = null;
				curD = 0;
				return;
			}
		}
		goTo(null, 0);
	}
	/** back to the dock: forwards to it, turn round there and back in (how the Yarbo docks) */
	function dockIn() {
		if (!dock) return;
		if (endsAtHub && (ringMode || rake || engine)) return;
		if ((!turnFirst && !ringMode) || len(sub(entry, dock)) < 1.2) {
			move('reverse', [entry, dock], 'Back up to the dock');
			return;
		}
		const u = mul(sub(entry, dock), 1 / len(sub(entry, dock))),
			D1 = add(dock, mul(u, 1));
		move('transit', [entry, D1], 'Drive to the dock');
		pivot(D1, angOf(u), 'Turn round at the dock');
		move('reverse', [D1, dock], 'Back into the dock');
	}
	// every pattern: on to the next pass by the tree or straight over cleared ground, whichever is
	// shorter, and turn off into cleared room instead of backing all the way out where it can
	const pass = (nd: PNode, second: boolean) => lanePass(nd, second);

	// ----- edge laps: round every edge at the end, inside to outside, the last one along the edge -----
	// Each lap is the same ring pushed out a pass at a time. A ring with no sharp inside corner is one
	// loop: in from cleared ground on a gentle S-curve, round, then S-curve out onto the next lap. At a
	// sharp inside corner the lap can't curve round on fresh snow, so it runs on straight into the cleared
	// middle and the next stretch starts straight from there.
	const lapLabel = (j: number) => `Edge lap ${nLaps - j + 1} of ${nLaps}${j === 1 ? ', along the edge' : ''}`;
	/** vertices along ring v from index i covering about L metres */
	const span = (v: Pt[], L: number) => Math.max(2, Math.ceil(L / 0.25));
	/** S-curve length to move over by o onto the next lap (cosine profile, curves of about rhoL) */
	const sLenFor = (o: number) => Math.max(1.5, Math.PI * Math.sqrt((Math.abs(o) * rhoL) / 2));
	const prof = (x: number) => (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, x)))) / 2;
	function plowLap(pts: Pt[], label: string) {
		raw.push({ kind: 'plow', pts, label });
		stampE(pts);
		lastPlow = null;
		syncPose();
	}
	function lapLoop(L: LapRing): boolean {
		const v = L.v,
			N = v.length;
		const oIn = hw + halfFoot + 0.25;
		const nIn = span(v, sLenFor(oIn));
		// where to come in: try spots round the ring, keep the cheapest way there
		let best: { a: number; steps: Step[]; cost: number } | null = null;
		for (let q = 0; q < 12; q++) {
			const a = Math.floor((q * N) / 12);
			const lead = offsetStretch(v, a, a + nIn, (i) => -oIn * (1 - prof((i - a) / nIn)));
			const p0 = lead[0];
			if (!inside(p0, A)) continue;
			const nv = navPlan(p0, angOf(sub(lead[1], lead[0])));
			if (nv && (!best || nv.cost < best.cost)) best = { a, steps: nv.steps, cost: nv.cost };
		}
		if (!best) return false;
		apply(best.steps);
		let a = best.a;
		const lead = offsetStretch(v, a, a + nIn, (i) => -oIn * (1 - prof((i - a) / nIn)));
		a += nIn;
		const loop0 = offsetStretch(v, a, a + N, () => 0);
		const r0 = plowFresh(lead.concat(loop0.slice(1)), lapLabel(nLaps), false, false, true);
		if (!r0) return true;
		syncPose();
		for (let j = nLaps - 1; j >= 1; j--) {
			const o0 = (nLaps - j - 1) * s,
				nS = span(v, sLenFor(s));
			const sc = offsetStretch(v, a + N, a + N + nS, (i) => o0 + s * prof((i - a - N) / nS));
			a += nS;
			const loop = offsetStretch(v, a + N, a + 2 * N, () => o0 + s);
			plowLap(sc.concat(loop.slice(1)), lapLabel(j));
		}
		// off the last lap onto cleared ground where it can turn
		const oL = (nLaps - 1) * s,
			oOut = Math.max(0, halfFoot + 0.15 - (hw + P.margin + oL)) + 0.3;
		const nO = span(v, sLenFor(oOut));
		const out = offsetStretch(v, a + N, a + N + nO, (i) => oL - oOut * prof((i - a - N) / nO));
		raw.push({ kind: 'transit', pts: out, label: 'Drive in onto cleared ground' });
		lastPlow = null;
		syncPose();
		return true;
	}
	function lapRun(L: LapRing, run: [number, number], j: number): boolean {
		const v = L.v,
			o = (nLaps - j) * s;
		const mid = offsetStretch(v, run[0], run[1], () => o);
		if (polyLen(mid) < 0.3) return true;
		const t0 = sub(mid[1], mid[0]),
			t1 = sub(mid[mid.length - 1], mid[mid.length - 2]);
		const u0 = mul(t0, 1 / len(t0)),
			u1 = mul(t1, 1 / len(t1));
		const end = mid[mid.length - 1],
			ext = Math.min(band + 2 * halfFoot + 0.6, reach0(end, u1));
		for (const lead of [band + 1.2, band + 0.4, 1, 0.3]) {
			const Ld = Math.min(lead, reach0(mid[0], mul(u0, -1)));
			const p0 = add(mid[0], mul(u0, -Ld));
			const nv = navPlan(p0, angOf(u0));
			if (!nv) continue;
			apply(nv.steps);
			const pts = [p0, ...mid, add(end, mul(u1, ext))];
			plowFresh(pts, lapLabel(j), false, false, true);
			// it can back up along this stretch to the spot where it last spun
			const spun = nv.steps.filter((x) => x.kind === 'pivot').pop();
			lastPlow = spun && len(sub(spun.at!, p0)) > 0.05 ? [spun.at!, ...pts] : pts;
			syncPose();
			return true;
		}
		return false;
	}
	/** Straight passes in and back out into whatever snow is left, mostly corners the laps can't turn into. */
	function cornerPokes() {
		const minA = 0.12 / (E.cell * E.cell);
		// only snow the blade can reach: not the thin strip it always stops short of at the edge
		const want = new Uint8Array(E.ins.length);
		for (let k = 0; k < E.ins.length; k++)
			if (E.ins[k]) {
				const dd = edgeDist([E.x0 + ((k % E.nx) + 0.5) * E.cell, E.y0 + (Math.floor(k / E.nx) + 0.5) * E.cell]);
				if (dd > P.margin + E.cell) want[k] = 1;
			}
		const snowy = (k: number) => want[k] && !isClear(E, k);
		/** reachable snow under a straight pass */
		const gainOf = (a: Pt, b: Pt) => {
			let n = 0;
			const seen = new Set<number>(),
				L = len(sub(b, a)),
				u = mul(sub(b, a), 1 / Math.max(1e-9, L)),
				nn = left(u);
			for (let d = 0; d <= L; d += E.cell * 0.5)
				for (let o = -hw + 0.5 * E.cell; o <= hw - 0.5 * E.cell + 1e-9; o += E.cell * 0.5) {
					const k = cellAt(E, add(add(a, mul(u, d)), mul(nn, o)));
					if (k >= 0 && !seen.has(k)) {
						seen.add(k);
						if (snowy(k)) n++;
					}
				}
			return n;
		};
		const failed = new Set<number>();
		for (let it = 0; it < 80; it++) {
			syncPose();
			// patches of snow left in the edge band
			const seen = new Uint8Array(E.ins.length);
			let pick: number[] | null = null,
				pickD = Infinity;
			for (let k0 = 0; k0 < E.ins.length; k0++) {
				if (seen[k0] || !snowy(k0)) continue;
				const blob: number[] = [],
					st = [k0];
				seen[k0] = 1;
				while (st.length) {
					const k = st.pop()!;
					blob.push(k);
					const i = k % E.nx,
						jj = Math.floor(k / E.nx);
					for (let di = -1; di <= 1; di++)
						for (let dj = -1; dj <= 1; dj++) {
							const ii = i + di,
								j2 = jj + dj;
							if (ii < 0 || j2 < 0 || ii >= E.nx || j2 >= E.ny) continue;
							const kk = j2 * E.nx + ii;
							if (seen[kk] || !snowy(kk)) continue;
							seen[kk] = 1;
							st.push(kk);
						}
				}
				if (blob.length < minA || failed.has(Math.min(...blob))) continue;
				let d = Infinity;
				for (const k of blob) d = Math.min(d, len(sub([E.x0 + ((k % E.nx) + 0.5) * E.cell, E.y0 + (Math.floor(k / E.nx) + 0.5) * E.cell], pose.p)));
				if (d < pickD) {
					pickD = d;
					pick = blob;
				}
			}
			if (!pick) break;
			const ctr = (k: number): Pt => [E.x0 + ((k % E.nx) + 0.5) * E.cell, E.y0 + (Math.floor(k / E.nx) + 0.5) * E.cell];
			const targets = pick.filter((_, i) => i % Math.max(1, Math.floor(pick!.length / 10)) === 0).map(ctr);
			type Cand = { X: Pt; u: Pt; L: number; gain: number; est: number };
			const cands: Cand[] = [];
			for (const T of targets)
				for (let q = 0; q < 32; q++) {
					const u = dir((q * Math.PI) / 16);
					let X: Pt | null = null,
						dX = 0;
					for (let d = 0.3; d <= 8; d += 0.2) {
						const x = sub(T, mul(u, d));
						const kx = cellAt(E, x);
						if (kx < 0 || !E.ins[kx]) break;
						if (spinIn(x)) {
							X = x;
							dX = d;
							break;
						}
					}
					if (!X) continue;
					const L = Math.min(reach0(X, u), dX + 6);
					if (L < dX - 0.2) continue;
					const seg: Pt[] = [X, add(X, mul(u, L))];
					const fr = freshRange(seg);
					if (!fr) continue;
					const gain = gainOf(X, add(X, mul(u, fr[1])));
					if (gain < 3) continue;
					cands.push({ X, u, L: fr[1], gain, est: len(sub(X, pose.p)) + 2 * fr[1] });
				}
			cands.sort((x, y) => y.gain / y.est - x.gain / x.est);
			let best: { c: Cand; steps: Step[]; score: number } | null = null;
			for (const c of cands.slice(0, 6)) {
				const nv = navPlan(c.X, angOf(c.u));
				if (!nv) continue;
				const score = c.gain / (nv.cost + 2 * c.L + 1);
				if (!best || score > best.score) best = { c, steps: nv.steps, score };
			}
			if (!best) {
				failed.add(Math.min(...pick));
				continue;
			}
			apply(best.steps);
			const { X, u, L } = best.c;
			const r = plowFresh([X, add(X, mul(u, L))], 'Corner clean-up', false, false, false);
			if (r) raw.push({ kind: 'reverse', pts: [r.pts[r.pts.length - 1], X], label: 'Back up along the clean-up pass' });
			lastPlow = null;
			syncPose();
		}
	}
	function runLaps() {
		if (!nLaps || !lapRings.length) return;
		// Start where there's room to turn and drive on over cleared ground. If the last pass ended
		// where it can't (or on a turning pad with snow round it), go along the entry spine first.
		syncPose();
		const roomy = (p: Pt) => spinIn(p) && [0, 1, 2, 3].filter((q) => spinIn(add(p, mul(dir((q * Math.PI) / 2), 0.3)))).length >= 2;
		if (!roomy(pose.p)) {
			const sp = entrySpine!;
			for (let d = sp.len; d >= 0; d -= 0.25) {
				const q = pointAt(sp.pts, d);
				if (!roomy(q.p)) continue;
				const nv = navPlan(q.p, q.h);
				if (nv) apply(nv.steps);
				else {
					goTo(sp, d);
					syncPose();
				}
				break;
			}
		}
		const todo = lapRings.slice();
		let missed = 0;
		while (todo.length) {
			syncPose();
			const dTo = (L: LapRing) => Math.min(...L.v.map((p) => len(sub(p, pose.p))));
			const L = todo.reduce((x, y) => (dTo(y) < dTo(x) ? y : x));
			todo.splice(todo.indexOf(L), 1);
			if (!L.runs.length) {
				if (!lapLoop(L)) missed++;
				continue;
			}
			// the stretches in order round the ring, starting with the nearest
			const st = L.runs.map((r) => offsetStretch(L.v, r[0], r[0], () => 0)[0]);
			let s0 = 0;
			st.forEach((p, i) => {
				if (len(sub(p, pose.p)) < len(sub(st[s0], pose.p))) s0 = i;
			});
			for (let j = nLaps; j >= 1; j--)
				for (let q = 0; q < L.runs.length; q++)
					if (!lapRun(L, L.runs[(s0 + q) % L.runs.length], j)) {
						missed++;
					}
		}
		if (missed) warnings.push(`${missed} edge lap stretches can't start from cleared ground, so short straight passes in and back out clear that edge instead.`);
		cornerPokes();
		// back to where the way home starts
		syncPose();
		const sp = entrySpine!;
		if (hubD >= 0) {
			const nv = navPlan(hub, h0);
			if (nv) {
				apply(nv.steps);
				curNode = sp;
				curD = hubD;
				return;
			}
		}
		for (let d = sp.len; d >= 0; d -= 0.25) {
			const q = pointAt(sp.pts, d);
			if (!spinIn(q.p)) continue;
			const nv = navPlan(q.p, q.h);
			if (!nv) continue;
			apply(nv.steps);
			curNode = sp;
			curD = d;
			return;
		}
		warnings.push("After the edge laps there's no cleared way back to the entry spine.");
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
	let replowD = 0;
	/** length of a pass that still has fresh ground under the blade */
	function freshLen(pts: Pt[]) {
		let f = 0;
		for (let q = 1; q < pts.length; q++) {
			const a = pts[q - 1],
				e = sub(pts[q], a),
				L = len(e);
			if (L < 1e-9) continue;
			const t = mul(e, 1 / L),
				n = left(t),
				nu = Math.max(1, Math.ceil(L / st0));
			for (let u = 0; u < nu; u++) {
				const c = add(a, mul(t, (L * (u + 0.5)) / nu));
				let k2 = 0;
				for (let o = -hw * 0.9; o <= hw * 0.9 + 1e-9; o += G.cell) {
					const k = cellAt(G, add(c, mul(n, o)));
					if (k >= 0 && G.ins[k] && G.clr[k] < 0) k2++;
				}
				if (k2 >= 2) f += L / nu;
			}
		}
		return f;
	}
	function simulate(from: number) {
		for (let idx = from; idx < seq.length; idx++) {
			const st = seq[idx];
			// two-step: the blower runs while crossing cleared ground too, picking up what was thrown there
			const blowing = twoStep && st.kind === 'transit';
			if (st.kind !== 'plow' && !blowing) continue;
			st.idx = idx;
			if (blowing) st.blow = true;
			else if (!st.second) replowD += polyLen(st.pts) - freshLen(st.pts);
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
					// Aim the chute (straight ahead to 90° either side of travel, never backwards; three throw lengths) at the spot that
					// gets the snow over a throw line, or failing that furthest toward one, never onto a wrong edge.
					const here = Dat(c);
					let best: { score: number; land: Pt; q: number; out: boolean; wrong: boolean; rel: number } | null = null;
					for (const sg of [1, -1])
						for (let deg = sg > 0 ? 0 : 15; deg <= 90; deg += 15)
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

	// ----- ideal reference: back-and-forth lanes, spinning 90° anywhere as if it never got stuck -----
	// Not something the real machine can always do: it is the yardstick the other patterns are
	// measured against. Lanes run across the area one line apart, far from a throw line first, each
	// taken from whichever end is nearer; between lanes it spins, drives over and spins again.
	const ringOrderOut: number[] = [];
	const ringSegsOut: [Pt, Pt][] = [];
	function idealRun(redo?: Pt[][]) {
		type Seg = { a: Pt; b: Pt; d: number; part: number };
		const segs: Seg[] = [];
		const avgD = (a: Pt, b: Pt) => {
			const L = len(sub(b, a));
			let sum = 0,
				cnt = 0;
			for (let x = 0; x <= L; x += 0.5) {
				const dv = Dat(add(a, mul(sub(b, a), x / Math.max(1e-9, L))));
				if (isFinite(dv)) {
					sum += dv;
					cnt++;
				}
			}
			return cnt ? sum / cnt : 0;
		};
		const ring = ringMode && !redo;
		// the band: enough laps that a full spin fits in it, its middle the spin spot at each lane end
		const K = ring ? Math.max(2, Math.ceil((2 * halfFoot + 0.15) / s)) : 0,
			ringMid = P.margin + (K * s) / 2;
		if (!redo && !blockList) {
			// like Yarbo's Parallel pattern: split into parts, each back and forth in its own direction
			// (edge ring first: the lanes start with the middle of the tracks on the band's middle line)
			const Q = ring ? inset(rings0, ringMid + BACK) : inset(rings0, M);
			const parts = rake && P.rakeParts ? P.rakeParts.map((pt) => ({ rings: growPart(pt.rings, 0, Q), th: pt.th })).filter((pt) => pt.rings.length) : P.laneDir !== undefined ? [{ rings: Q, th: P.laneDir }] : splitParts(Q, s, hw, 2 * QUARTER + s);
			parts.forEach((pt, pi) => {
				const R = parts.length > 1 ? growPart(pt.rings, 0.15, Q) : pt.rings;
				// ideal with turning spaces, lanes along the way in: shift them so one starts right at the entry
				let sh: Pt = [0, 0];
				if (rake && Math.abs(Math.sin(pt.th - h0)) < 0.03) {
					const nn = left(dir(pt.th)),
						ve = dot2(entry, nn),
						vs = laneSegs(R, pt.th, s, hw).flatMap((l) => l.map(([a]) => dot2(a, nn)));
					if (vs.length) {
						const v0 = vs.reduce((x, y) => (Math.abs(y - ve) < Math.abs(x - ve) ? y : x));
						sh = mul(nn, ve - v0);
					}
				}
				const Rs = R.map((r) => r.map((q) => sub(q, sh)));
				for (const line of laneSegs(Rs, pt.th, s, hw)) for (const [a0, b0] of line) {
					const a = add(a0, sh),
						b = add(b0, sh);
					segs.push({ a, b, d: avgD(a, b), part: pi });
				}
			});
		}
		if (redo)
			for (const pts of redo) {
				const a = pts[0],
					b = pts[pts.length - 1];
				let sum = 0,
					cnt = 0;
				for (let x = 0; x <= len(sub(b, a)); x += 0.5) {
					const dv = Dat(add(a, mul(sub(b, a), x / Math.max(1e-9, len(sub(b, a))))));
					if (isFinite(dv)) {
						sum += dv;
						cnt++;
					}
				}
				segs.push({ a, b, d: cnt ? sum / cnt : 0, part: 0 });
			}
		// straight line kept inside the area
		const lineIn = (a: Pt, b: Pt) => {
			const L = len(sub(b, a)),
				k = Math.max(1, Math.ceil(L / (E.cell * 0.5)));
			for (let i = 0; i <= k; i++) {
				const q = add(a, mul(sub(b, a), i / k));
				if (!inside(q, A)) return false;
			}
			return true;
		};
		// shortest way inside the area (A* on the grid), as straight drives between turning spots
		const wayTo = (a: Pt, b: Pt): Pt[] => {
			if (lineIn(a, b)) return [a, b];
			const nx = E.nx,
				id = (q: Pt) => {
					const k = cellAt(E, q);
					return k;
				},
				ctr = (k: number): Pt => [E.x0 + ((k % nx) + 0.5) * E.cell, E.y0 + (Math.floor(k / nx) + 0.5) * E.cell];
			const s0 = id(a),
				t0 = id(b);
			if (s0 < 0 || t0 < 0) return [a, b];
			const gS = new Map<number, number>([[s0, 0]]),
				came = new Map<number, number>(),
				open = new Heap();
			open.push(0, s0);
			while (open.size) {
				const k = open.pop();
				if (k === t0) break;
				const i = k % nx,
					j = Math.floor(k / nx);
				for (let di = -1; di <= 1; di++)
					for (let dj = -1; dj <= 1; dj++) {
						if (!di && !dj) continue;
						const ii = i + di,
							jj = j + dj;
						if (ii < 0 || jj < 0 || ii >= nx || jj >= E.ny) continue;
						const kk = jj * nx + ii;
						if (!E.ins[kk]) continue;
						const g2 = gS.get(k)! + Math.hypot(di, dj) * E.cell;
						if (g2 < (gS.get(kk) ?? Infinity)) {
							gS.set(kk, g2);
							came.set(kk, k);
							open.push(g2 + len(sub(ctr(kk), b)), kk);
						}
					}
			}
			if (!came.has(t0)) return [a, b];
			const path: Pt[] = [b];
			for (let k = came.get(t0)!; k !== s0; k = came.get(k)!) path.unshift(ctr(k));
			path.unshift(a);
			// pull the string: keep only the corners it needs
			const out: Pt[] = [a];
			let i = 0;
			while (i < path.length - 1) {
				let j = path.length - 1;
				while (j > i + 1 && !lineIn(path[i], path[j])) j--;
				out.push(path[j]);
				i = j;
			}
			return out;
		};
		let p = entry,
			h = h0;
		// it spins round the middle of its tracks, BACK behind the blade
		const mid = (): Pt => add(p, mul(dir(h), -BACK));
		const turn = (to: number) => {
			if (Math.abs(wrap(to - h)) < 1e-3) return;
			const c = mid();
			raw.push({ kind: 'pivot', pts: [], at: c, heading: to, label: ringMode ? 'Spin 90°' : 'Spin 90° (ideal: allowed anywhere)', free: !ringMode, centred: true });
			h = to;
			p = add(c, mul(dir(to), BACK));
		};
		// drive (the middle of the tracks along the shortest way) until the blade is at T facing hT
		const goTo = (T: Pt, hT: number) => {
			const C = add(T, mul(dir(hT), -BACK));
			let c = mid();
			const w = wayTo(c, C);
			for (let i = 1; i < w.length; i++) {
				if (len(sub(w[i], c)) < 0.05) continue;
				const hh = angOf(sub(w[i], c));
				// a short hop backwards is quicker than turning round twice
				if (Math.abs(wrap(hh - h - Math.PI)) < 0.05 && len(sub(w[i], c)) < 1.5) {
					raw.push({ kind: 'reverse', pts: [p, add(w[i], mul(dir(h), BACK))], label: 'Back up a little' });
				} else {
					turn(hh);
					raw.push({ kind: 'transit', pts: [p, add(w[i], mul(dir(h), BACK))], label: 'Drive over to the next lane' });
				}
				c = w[i];
				p = add(c, mul(dir(h), BACK));
			}
			turn(hT);
		};
		// edge ring first: lap after lap inward from the edge, each closing its loop and curving gently
		// in onto the next, plowing forwards all the way (no spins until the band is done)
		// edge ring first: real moves, checked like every other pattern (spins only on cleared ground)
		const sync = () => {
			syncPose();
			p = pose.p;
			h = pose.h;
		};
		const plowR = (pts: Pt[], label: string, zone = false) => {
			const n0 = raw.length;
			const r = plowFresh(pts, label, false, false, true);
			if (zone) for (let i = n0; i < raw.length; i++) if (raw[i].kind === 'plow') raw[i].zone = true;
			sync();
			return r;
		};
		const moveR = (T: Pt, hT: number) => {
			sync();
			if (len(sub(T, p)) < 0.03 && Math.abs(wrap(hT - h)) < 0.02) return;
			const nv = navPlan(T, hT, 25);
			if (nv) {
				apply(nv.steps);
				sync();
			} else goTo(T, hT);
		};
		if (ring) {
			sync();
			const rz = P.ringRadius ? Math.max(0.3, P.ringRadius) : Math.max(1, Math.min(R, P.zoneRadius ?? R, rhoL));
			// lap j's line, corners rounded both ways so no lap turns sharply on fresh snow
			const lapLine = (j: number): Pt[] | null => {
				const rs = roundedRing(rings0, P.margin + hw + j * s, rz);
				let best: Pt[] | null = null;
				for (const r0 of rs) {
					const rr = inset(inset([r0], -rz), rz);
					const r = rr.length === 1 && rr[0].length >= 3 ? rr[0] : r0;
					if (r.length >= 3 && (!best || Math.abs(ringsArea([r])) > Math.abs(ringsArea([best])))) best = r;
				}
				return best;
			};
			// nearest point on a closed line, and the line started there going one way or the other
			const near = (r: Pt[], q: Pt) => {
				let bi = 0,
					bd = Infinity,
					bp: Pt = r[0];
				for (let i = 0; i < r.length; i++) {
					const a = r[i],
						e = sub(r[(i + 1) % r.length], a),
						L2 = e[0] * e[0] + e[1] * e[1] || 1e-12,
						w = sub(q, a),
						t = Math.max(0, Math.min(1, (w[0] * e[0] + w[1] * e[1]) / L2)),
						x = add(a, mul(e, t)),
						d = len(sub(q, x));
					if (d < bd) {
						bd = d;
						bi = i;
						bp = x;
					}
				}
				return { i: bi, p: bp, d: bd };
			};
			const loopFrom = (r: Pt[], q: Pt, fwd: boolean): Pt[] => {
				const { i, p: x } = near(r, q);
				const o = fwd ? [...r.slice(i + 1), ...r.slice(0, i + 1)] : [...r.slice(0, i + 1).reverse(), ...r.slice(i + 1).reverse()];
				return [x, ...o, x];
			};
			const runBand = (KK: number, nm = 'Edge ring') => {
			// in from the entry: straight, then a curve onto the innermost lap, plowing all the way
			const lines = Array.from({ length: KK }, (_, j) => lapLine(j));
			let jStart = KK - 1;
			while (jStart > 0 && !lines[jStart]) jStart--;
			let fwd = true;
			{
				const r = lines[jStart];
				let best: { pts: Pt[]; c: number; fwd: boolean } | null = null;
				if (r)
					for (const sg of [1, -1])
						for (let t = 0; t <= 4; t += 0.1) {
							const S = add(p, mul(dir(h), t)),
								ap = arc(S, h, (sg * Math.PI) / 2, rz),
								E = ap[ap.length - 1];
							if (!ap.every((q) => inside(q, A))) continue;
							const nr = near(r, E);
							const k2 = nr.i,
								tang = angOf(sub(r[(k2 + 1) % r.length], r[k2])),
								hE = h + (sg * Math.PI) / 2,
								f = Math.abs(wrap(tang - hE)) < Math.PI / 2;
							const c = nr.d * 4 + t + Math.abs(wrap(f ? tang - hE : tang + Math.PI - hE));
							if (!best || c < best.c) best = { pts: t > 0.05 ? [p, ...ap] : ap, c, fwd: f };
						}
				if (best && best.c < 4) {
					plowR(best.pts, `${nm}: in from the entry`, true);
					fwd = best.fwd;
				}
			}
			// then lap after lap outwards to the edge, each closing its loop and stepping out gently
			for (let j = jStart; j >= 0; j--) {
				const r = lines[j];
				if (!r) continue;
				const loop = loopFrom(r, p, fwd);
				if (len(sub(loop[0], p)) > 1.5) moveR(loop[0], angOf(sub(loop[1], loop[0])));
				else if (len(sub(loop[0], p)) > 0.05) plowR([p, loop[0]], `${nm}: out to the next lap`, true);
				plowR(loop, `${nm} lap ${jStart - j + 1} of ${jStart + 1}`, true);
				// a little way on along the lap just made, so the step out to the next is gentle
				if (j > 0) {
					const ws: Pt[] = [p];
					let L = 0;
					for (let i = 1; i < loop.length && L < 1.5; i++) {
						L += len(sub(loop[i], ws[ws.length - 1]));
						ws.push(loop[i]);
					}
					move('transit', ws, `${nm}: along the lap just made`);
					sync();
				}
			}
			};
			if (blockList) {
				// Keith's own blocks, one after another in his order
				const ringOf = (q: Pt[]) => (ringsArea([q]) < 0 ? q.slice().reverse() : q);
				// once laps round the edge are made, passes stop where the spin centre is on the laps' middle
				let edgeIn = M;
				const inArea = (q: Pt) => inside(q, A) && edgeDist(q) >= edgeIn - 0.02;
				// a pass kept to the stretches inside the area (clear of its edge by the margin)
				const clipIn = (a: Pt, b: Pt): [Pt, Pt][] => {
					const L = len(sub(b, a)),
						n = Math.max(1, Math.ceil(L / 0.05)),
						out: [Pt, Pt][] = [];
					let st: Pt | null = null,
						last: Pt | null = null;
					for (let i = 0; i <= n; i++) {
						const q = add(a, mul(sub(b, a), i / n));
						if (inArea(q)) {
							if (!st) st = q;
							last = q;
						} else if (st) {
							if (len(sub(last!, st)) > 0.3) out.push([st, last!]);
							st = null;
						}
					}
					if (st && len(sub(last!, st)) > 0.3) out.push([st, last!]);
					return out;
				};
				blockList.forEach((bk, bi) => {
					const nm = bk.name || `Block ${bi + 1}`;
					if (bk.type === 'boundary') {
						const n = Math.max(1, Math.round(bk.laps ?? K));
						// like the edge ring: in on a curve, innermost lap first, out to the edge
						runBand(n, nm);
						if (n * s >= 2 * halfFoot) edgeIn = Math.max(edgeIn, P.margin + (n * s) / 2 + BACK);
						return;
					}
					if (!bk.pts || bk.pts.length < 3) return;
					const poly = ringOf(bk.pts);
					let th = bk.angle;
					if (th === undefined) {
						let bl = -1;
						for (let i = 0; i < poly.length; i++) {
							const e = sub(poly[(i + 1) % poly.length], poly[i]);
							if (len(e) > bl) {
								bl = len(e);
								th = angOf(e);
							}
						}
					}
					const lines = laneSegs([poly], th!, s, hw)
						.map((line) => line.flatMap(([a, b]) => clipIn(a, b)))
						.filter((l) => l.length);
					if (!lines.length) {
						warnings.push(`${nm} has no room for a pass inside the area.`);
						return;
					}
					sync();
					// start at the side and the end nearest the machine
					const dS = (x: [Pt, Pt]) => Math.min(len(sub(x[0], p)), len(sub(x[1], p)));
					if (dS(lines[lines.length - 1][0]) < dS(lines[0][0])) lines.reverse();
					let fwd = len(sub(lines[0][0][0], p)) <= len(sub(lines[0][0][1], p));
					let k = 0;
					for (const line of lines) {
						for (const sg of fwd ? line : line.slice().reverse()) {
							const a = fwd ? sg[0] : sg[1],
								b = fwd ? sg[1] : sg[0];
							moveR(a, angOf(sub(b, a)));
							// on into the laps until the middle of the tracks is on their middle line
							let bb = b;
							if (edgeIn > M) {
								const u = dir(angOf(sub(b, a)));
								for (let e = 0.05; e <= 2 * BACK + 1e-9; e += 0.05) {
									const q = add(b, mul(u, e));
									if (!inside(q, A) || edgeDist(q) < P.margin + hw || edgeDist(q) > edgeIn + 0.3) break;
									bb = q;
								}
							}
							plowR([a, bb], `${nm}: pass ${++k}`);
							// a sidewalk: back out along its own track to where the pass started
							if (bk.type === 'sidewalk') {
								move('reverse', [bb, a], `${nm}: back out along the pass`);
								sync();
							}
						}
						// normal blocks go back and forth; sidewalks always go in from the same side
						if (bk.type === 'lanes') fwd = !fwd;
					}
				});
			} else runBand(K);
		}
		// the corners outside the rounded band (Keith): straight in to the edge from the band, plowing,
		// and back out along its own track
		const pokes: { S: Pt; E: Pt }[] = [];
		for (const ring0 of ring && !blockList ? rings0 : []) {
			const n = ring0.length;
			for (let i = 0; i < n; i++) {
				const V = ring0[i],
					a = sub(ring0[(i - 1 + n) % n], V),
					b = sub(ring0[(i + 1) % n], V),
					ua = mul(a, 1 / (len(a) || 1)),
					ub = mul(b, 1 / (len(b) || 1)),
					th = Math.acos(Math.max(-1, Math.min(1, dot2(ua, ub))));
				if (th > (150 * Math.PI) / 180 || th < 0.2) continue;
				let u = add(ua, ub);
				u = mul(u, 1 / (len(u) || 1));
				const E = add(V, mul(u, (P.margin + hw) / Math.sin(th / 2)));
				// it must be an outside corner (the bisector points into the area)
				if (!inside(E, A)) continue;
				const S = add(V, mul(u, (ringMid + hw) / Math.sin(th / 2) + BACK));
				if (!inside(S, A) || len(sub(S, E)) < 0.3) continue;
				pokes.push({ S, E });
			}
		}
		const doPoke = (q: { S: Pt; E: Pt }, maxCost: number) => {
			const { S, E } = q;
			const fr = freshRange([S, E]);
			if (!fr || fr[1] - fr[0] < 0.2) return true;
			sync();
			const nv = navPlan(S, angOf(sub(E, S)), 25);
			if (!nv || nv.cost > maxCost) return false;
			apply(nv.steps);
			sync();
			const pl = plowR([S, E], 'Into the corner');
			if (pl) {
				move('reverse', slice([S, E], 0, pl.d1).reverse(), 'Back out of the corner along its own track');
				sync();
			}
			return true;
		};
		const quarter = (a: number, b: number) => Math.round(Math.abs(wrap(b - a)) / (Math.PI / 2) - 1e-6);
		if (ring) for (const g of segs) ringSegsOut.push([g.a, g.b]);
		const left0 = segs.slice();
		let lastLane: Pt[] | null = null;
		let k = 0,
			curPart = -1;
		let rakeIn = false;
		let rakeForce: { sg: Seg; rev: boolean; a: Pt } | null = null;
		let rakeCurve: Pt[] | null = null;
		let rakeStub: { track: Pt[]; side: number; prev: { e: Pt; nl: Pt; side: number }; done: boolean; unstuck?: boolean } | null = null;
		// Where the prongs can't make a turning space (curves too wide, or no room for them): back up a
		// little and plow gentle S-curves over onto the next lanes, out to the edge, one after another, each
		// backed out along its own track, until the ends of four tracks side by side give room to spin.
		// Only curves the fresh-snow setting allows; nothing spins on snow.
		// Keith's sketch: at the end of the lane, prongs that curve a quarter turn toward the next lane and run
		// on sideways, one beside the other back from the end, until there's room to spin on this lane and on
		// the next one, and the next lane is clear from there out to the edge. Then spin, across, spin, and
		// plow the next lane back. Worked out in full first; nothing is plowed unless it all fits.
		const rakeTurn = (track: Pt[], a1: Pt, b1: Pt): Pt | null => {
			sync();
			const L = polyLen(track),
				E0 = pointAt(track, L),
				u = dir(E0.h);
			if (len(sub(E0.p, p)) > 0.1 || Math.abs(wrap(h - E0.h)) > 0.1) return null;
			const u1 = mul(sub(b1, a1), 1 / (len(sub(b1, a1)) || 1)),
				n1 = left(u1),
				onNext = (q: Pt) => add(a1, mul(u1, dot2(sub(q, a1), u1))),
				side = Math.sign(dot2(sub(a1, E0.p), left(u))) || 1,
				nrm = mul(left(u), side),
				rf = Math.max(0.3, P.fanRadius ?? 0.9);
			void n1;
			const roomOK = (q: Pt) => inside(q, A) && edgeDist(q) >= halfFoot + 0.03;
			let dX = -1,
				X: Pt = E0.p,
				Y: Pt = E0.p;
			for (let d = 0.3; d <= Math.min(6, L - 0.3); d += 0.1) {
				const x = pointAt(track, L - d).p,
					y = onNext(x);
				if (dot2(sub(y, a1), u1) < 0 || dot2(sub(y, a1), u1) > len(sub(b1, a1)) - 0.3) continue;
				if (roomOK(x) && roomOK(y)) {
					dX = d;
					X = x;
					Y = y;
					break;
				}
			}
			if (dX < 0) return null;
			// what must be clear: both spin circles, the way across, the next lane from Y out to its start
			const need: number[] = [];
			const addDisc = (q: Pt, rq: number) => {
				const i0 = Math.floor((q[0] - rq - Ef.x0) / Ef.cell),
					i1 = Math.floor((q[0] + rq - Ef.x0) / Ef.cell),
					j0 = Math.floor((q[1] - rq - Ef.y0) / Ef.cell),
					j1 = Math.floor((q[1] + rq - Ef.y0) / Ef.cell);
				for (let j = j0; j <= j1; j++)
					for (let i = i0; i <= i1; i++) {
						if (i < 0 || j < 0 || i >= Ef.nx || j >= Ef.ny) continue;
						const cx = Ef.x0 + (i + 0.5) * Ef.cell - q[0],
							cy = Ef.y0 + (j + 0.5) * Ef.cell - q[1];
						if (cx * cx + cy * cy > (rq - Ef.cell) ** 2) continue;
						const k = j * Ef.nx + i;
						if (Ef.ins[k] && !isClear(Ef, k)) need.push(k);
					}
			};
			addDisc(X, halfFoot);
			addDisc(Y, halfFoot);
			for (let t = 0; t <= 1.0001; t += 0.1) addDisc(add(X, mul(sub(Y, X), t)), hw + 0.1);
			const LY = dot2(sub(Y, a1), u1);
			for (let t = 0; t <= LY; t += 0.1) addDisc(add(a1, mul(u1, t)), hw - 0.05);
			const ctr = (k: number): Pt => [Ef.x0 + ((k % Ef.nx) + 0.5) * Ef.cell, Ef.y0 + (Math.floor(k / Ef.nx) + 0.5) * Ef.cell];
			const needU = [...new Set(need)];
			if (!needU.length) return Y;
			// depth (back from the lane's end) and reach to the side that the prongs must cover
			const dep = (q: Pt) => dot2(sub(E0.p, q), u),
				lat = (q: Pt) => dot2(sub(q, E0.p), nrm);
			const ds = needU.map((k) => dep(ctr(k))),
				lmax = Math.max(...needU.map((k) => lat(ctr(k))));
			const dmin = Math.min(...ds),
				dmax = Math.max(...ds);
			const prongs: { b: number; pts: Pt[] }[] = [];
			const okPt = (q: Pt) => inside(q, A) && edgeDist(q) >= P.margin + hw - 0.05;
			const st = P.fanStretch ?? 0;
			for (let dl = dmax - hw + 0.05; dl >= dmin - hw - 0.05; dl -= 2 * hw - 0.08) {
				const b = Math.max(0.05, dl + rf);
				if (b > L - 0.2) return null;
				const J = pointAt(track, L - b);
				const ap = arc(J.p, J.h, side * Math.PI * 0.5, rf);
				let cut = 1;
				while (cut < ap.length && okPt(ap[cut])) cut++;
				const pts = ap.slice(0, cut);
				if (cut === ap.length) {
					// on sideways until the need is covered, or to the edge if that's close
					const e0 = ap[ap.length - 1];
					let last = e0;
					for (let e = 0.1; e < 12; e += 0.1) {
						const q = add(e0, mul(nrm, e));
						if (!okPt(q)) break;
						last = q;
						if (lat(q) >= lmax - hw + 0.08) {
							// carry on to the edge when it's within the stretch distance
							let q2 = q;
							for (let x = 0.1; x <= st; x += 0.1) {
								const q3 = add(q, mul(nrm, x));
								if (!okPt(q3)) {
									last = q2;
									break;
								}
								q2 = q3;
								if (x + 0.1 > st) last = q;
							}
							break;
						}
					}
					if (len(sub(last, e0)) > 0.05) pts.push(last);
				}
				if (pts.length >= 2 && polyLen(pts) >= 0.3) prongs.push({ b, pts });
			}
			// everything needed is under a prong (a few slivers allowed): stamp them on trial, as plowing would
			Ef.gen++;
			for (const pr of prongs) stamp(Ef, pr.pts, hw, 1, true);
			let miss = 0;
			for (const k of needU) if (!isClear(Ef, k)) miss += Ef.cell * Ef.cell;
			const fits = spinOK(Ef, X, halfFoot - Ef.cell, Infinity, SLIVER) && spinOK(Ef, Y, halfFoot - Ef.cell, Infinity, SLIVER);
			Ef.gen++;
			if (!fits) return null;
			if (miss > 0.06) return null;
			// plow them, nearest the end first, backing out of each along its own track
			prongs.sort((x, y) => x.b - y.b);
			let at = L;
			for (const pr of prongs) {
				if (!freshRange(pr.pts)) continue;
				if (at > L - pr.b + 0.02) move('reverse', slice(track, L - pr.b, at).reverse(), 'Back up along the lane to the next prong');
				else if (at < L - pr.b - 0.02) move('transit', slice(track, at, L - pr.b), 'Drive on over cleared ground');
				sync();
				plowR(pr.pts, 'Turning space: prong');
				move('reverse', pr.pts.slice().reverse(), 'Back up along the prong just plowed');
				sync();
				at = L - pr.b;
			}
			// the prongs as plowed: both spins must keep the body off snow (as the rule checker sees it), or
			// it doesn't turn here
			{
				const hXY = len(sub(Y, X)) > 0.05 ? angOf(sub(Y, X)) : E0.h;
				const spinFits = (c: Pt, f: number, t: number) => spinOK(Ef, c, halfFoot, Infinity, SLIVER) || spinWay(Ef, c, f, t, BACK, P.machineLen - BACK, P.machineWid / 2) !== 0;
				if (!((len(sub(Y, X)) <= 0.05 || spinFits(X, E0.h, hXY)) && spinFits(Y, hXY, angOf(u1)))) {
					if (at < L - 0.02) move('transit', slice(track, at, L), 'Drive on over cleared ground');
					sync();
					return null;
				}
			}
			// to the spin spot on this lane, spin, straight across, spin onto the next lane
			if (at > L - dX + 0.02) move('reverse', slice(track, L - dX, at).reverse(), 'Back up into the turning space');
			else if (at < L - dX - 0.02) move('transit', slice(track, at, L - dX), 'Drive on into the turning space');
			sync();
			const hd = angOf(u1);
			const steps: Step[] = [];
			if (len(sub(Y, X)) > 0.05) {
				steps.push(mkPivot(X, angOf(sub(Y, X)), 'Spin in the turning space'));
				steps.push({ kind: 'transit', pts: [X, Y], label: 'Across the turning space' });
			}
			steps.push(mkPivot(Y, hd, 'Spin onto the next lane'));
			apply(steps);
			sync();
			return Y;
		};
		/** Keith: back up only a little (the rule checker allows 6 m in one go) */
		const MAX_BACK = 6;
		const stubPad = (track: Pt[], side: number) => {
			const L = polyLen(track),
				E = pointAt(track, L),
				u = dir(E.h),
				nl = mul(left(u), side);
			const okPt = (q: Pt) => inside(q, A) && edgeDist(q) >= P.margin + hw - 0.05;
			let prevStub: Pt[] | null = null,
				prevD = 0,
				made = 0;
			// outermost first, so it ends on the track next to its own lane, where the circle fits (the lane
			// before, on the other side, is cleared already)
			for (const j of [3, 2, 1]) {
				const off = j * s,
					Ls = Math.PI * Math.sqrt((off * R) / 2);
				// start it far enough back that a straight stretch long enough to spin on is left before the
				// edge (further back where the edge is slanted)
				let pts: Pt[] | null = null,
					D = 0;
				for (let ex = 0; ex <= 8 && !pts; ex += 0.5) {
					D = Ls + 2 * halfFoot + 0.3 + ex;
					if (D > L - 0.2) break;
					const S0 = pointAt(track, L - D).p,
						c: Pt[] = [];
					for (let x = 0; x <= Ls + 1e-9; x += 0.15) c.push(add(add(S0, mul(u, x)), mul(nl, (off * (1 - Math.cos((Math.PI * x) / Ls))) / 2)));
					if (!c.every(okPt)) continue;
					let q = c[c.length - 1];
					for (let e = 0.1; e < 40; e += 0.1) {
						const q2 = add(c[c.length - 1], mul(u, e));
						if (!okPt(q2)) break;
						q = q2;
					}
					if (len(sub(q, c[c.length - 1])) < 2 * halfFoot) continue;
					c.push(q);
					pts = c;
				}
				if (!pts) continue;
				// Keith: back only a little. It backs out of this curve and along the lane to the next one
				if (polyLen(pts) + Math.abs(D - prevD) > MAX_BACK) continue;
				// back along its own tracks to where this S-curve starts
				sync();
				if (prevStub) {
					move('reverse', prevStub.slice().reverse(), 'Back up along the curve just plowed');
					if (D > prevD + 0.02) move('reverse', slice(track, L - D, L - prevD).reverse(), 'Back up a little to make a turning space');
					else if (D < prevD - 0.02) move('transit', slice(track, L - prevD, L - D), 'Drive on over cleared ground');
				} else {
					// from wherever it is on the lane's track
					const a0 = track[track.length - 2],
						dp = Math.max(0, Math.min(L, L - len(sub(E.p, p)) * Math.sign(dot2(sub(E.p, p), u) || 1)));
					if (len(sub(pointAt(track, dp).p, p)) > 0.1 || Math.abs(wrap(h - E.h)) > 0.1 || !a0) break;
					if (dp > L - D + 0.02) move('reverse', slice(track, L - D, dp).reverse(), 'Back up a little to make a turning space');
					else if (dp < L - D - 0.02) move('transit', slice(track, dp, L - D), 'Drive on over cleared ground');
				}
				sync();
				if (!plowR(pts, 'Turning space: gentle curve over to the next lane')) break;
				rakeCurve = pts;
				prevStub = pts;
				prevD = D;
				made++;
			}
			return made;
		};
		// lanes it has plowed, and lane ends it has already tried crossing back to
		const rakeDone: Pt[][] = [],
			rakeTried = new Set<string>();
		// The lanes on the other side of where it started (or past a gap) can't be reached from the last
		// lane: drive back over cleared ground to the end of a plowed lane that has one of them right
		// beside it, and make the turning space there, as at any lane end
		// boxed in at the end of a lane with snow on both sides and no turning space that fits: back
		// along that lane, its own track, to the first spot with room to spin
		const unstick = () => {
			sync();
			if (escape()) return;
			// first out of a curve or prong it has just plowed, back onto the lane it came off
			const cv = lastPlow && lastPlow.length >= 2 ? lastPlow : rakeCurve;
			if (cv && len(sub(cv[cv.length - 1], p)) < 0.05 && Math.abs(wrap(angOf(sub(cv[cv.length - 1], cv[cv.length - 2])) - h)) < 0.15) {
				move('reverse', cv.slice().reverse(), 'Back up along the curve just plowed');
				sync();
				if (escape()) return;
			}
			for (let i = rakeDone.length - 1; i >= Math.max(0, rakeDone.length - 3); i--) {
				const T = rakeDone[i],
					L = polyLen(T);
				// where on this lane it is, facing along it
				let at = -1;
				for (let d = L; d >= 0; d -= 0.05) {
					const P2 = pointAt(T, d);
					if (len(sub(P2.p, p)) < 0.08 && Math.abs(wrap(P2.h - h)) < 0.1) {
						at = d;
						break;
					}
				}
				if (at < 0) continue;
				// Keith: never back a long way down a cleared lane. Back only a little, then curve off forwards
				// onto the cleared ground beside the lane (body kept off snow) into room to spin
				{
					let bestArc: { d: number; pts: Pt[]; h: number; c: number } | null = null;
					for (let d = at; d >= Math.max(0, at - MAX_BACK) && !bestArc; d -= 0.2) {
						const P2 = pointAt(T, d),
							a = curveOff(P2.p, P2.h);
						if (a) bestArc = { d, pts: a.pts, h: a.h, c: at - d + a.c };
					}
					if (bestArc) {
						if (at - bestArc.d > 0.05) move('reverse', slice(T, bestArc.d, at).reverse(), 'Back up a little along the lane');
						move('transit', bestArc.pts, 'Curve off onto cleared ground, into room to turn', bestArc.h);
						sync();
						return;
					}
				}
				for (let d = at - 0.2; d >= 0; d -= 0.1) {
					const q = pointAt(T, d).p;
					if (spinIn(q)) {
						move('reverse', slice(T, d, at).reverse(), 'Back up along the lane to room to turn');
						sync();
						return;
					}
				}
			}
		};
		const crossBack = (): boolean => {
			unstick();
			const cs: { T: Pt[]; x: Seg; side: number; c: number }[] = [];
			for (const L0 of rakeDone)
				for (const T of [L0, L0.slice().reverse()]) {
					const E = pointAt(T, polyLen(T)),
						key = `${E.p[0].toFixed(2)},${E.p[1].toFixed(2)}`;
					if (rakeTried.has(key)) continue;
					// the nearest lane still to do on either side, up to four lanes over (prongs from here
					// reach across the cleared lanes between)
					const nl = left(dir(E.h));
					for (const sd of [1, -1]) {
						let bx: Seg | null = null,
							bo = Infinity;
						for (const x of left0) {
							const ux = mul(sub(x.b, x.a), 1 / (len(sub(x.b, x.a)) || 1)),
								o = dot2(sub(x.a, E.p), nl) * sd,
								along = dot2(sub(E.p, x.a), ux);
							if (o < 0.6 * s || o > 4.4 * s || Math.abs(dot2(ux, dir(E.h))) < 0.95) continue;
							if (along < -3 || along > len(sub(x.b, x.a)) + 3) continue;
							if (o < bo) {
								bo = o;
								bx = x;
							}
						}
						if (bx) cs.push({ T, x: bx, side: sd, c: len(sub(E.p, p)) + 4 * bo });
					}
				}
			cs.sort((u, v) => u.c - v.c);
			for (const cnd of cs.slice(0, 24)) {
				const E = pointAt(cnd.T, polyLen(cnd.T));
				rakeTried.add(`${E.p[0].toFixed(2)},${E.p[1].toFixed(2)}`);
				const nv = navPlan(E.p, E.h, 25);
				if (!nv) continue;
				apply(nv.steps);
				sync();
				const x = cnd.x,
					rev = len(sub(x.b, E.p)) < len(sub(x.a, E.p));
				const Y = rakeTurn(cnd.T, rev ? x.b : x.a, rev ? x.a : x.b);
				if (Y) rakeForce = { sg: x, rev, a: Y };
				else forkPad(cnd.T, true, cnd.side);
				rakePrev = { e: E.p, nl: left(dir(E.h)), side: cnd.side };
				rakeStub = { track: cnd.T, side: cnd.side, prev: rakePrev, done: false };
				sync();
				return true;
			}
			return false;
		};
		let rakePrev: { e: Pt; nl: Pt; side: number } | null = null;
		let rakeNv: { steps: Step[]; cost: number } | null = null,
			rakeA: Pt | null = null,
			rakeLead: Pt[] | null = null;
		while (left0.length) {
			// Ideal with turning spaces: the turning space at the end of the lane just plowed first, on the
			// side of the next lane
			if (rake && !redo && lastLane) {
				// toward the lanes still to do: the side of the nearest one
				const e = lastLane[lastLane.length - 1],
					nl = left(dir(angOf(sub(e, lastLane[lastLane.length - 2]))));
				let side = 0,
					bd = Infinity;
				for (const x of left0) {
					const m = mul(add(x.a, x.b), 0.5),
						o = dot2(sub(m, e), nl),
						dd = Math.abs(o) + 0.2 * len(sub(m, e));
					if (Math.abs(o) > 0.05 && dd < bd) {
						bd = dd;
						side = Math.sign(o);
					}
				}
				// from the first lane, with lanes on both sides: the smaller side first. It ends that side at
				// the edge, where there's room to turn, and crosses back once; the other way round it would
				// end in the middle of the area with snow all round
				if (rakeDone.length <= 1) {
					const tot = [0, 0];
					for (const x of left0) {
						const o = dot2(sub(mul(add(x.a, x.b), 0.5), e), nl);
						if (Math.abs(o) > 0.05) tot[o > 0 ? 0 : 1] += len(sub(x.b, x.a));
					}
					if (tot[0] > 0 && tot[1] > 0) side = tot[0] < tot[1] ? 1 : -1;
				}
				// the lane right beside, on that side, started from this end
				rakeForce = null;
				for (const x of left0) {
					const m = mul(add(x.a, x.b), 0.5),
						o = dot2(sub(m, e), nl);
					if (Math.abs(o - side * s) > 0.6 * s) continue;
					const rev = len(sub(x.b, e)) < len(sub(x.a, e));
					const Y = rakeTurn(lastLane, rev ? x.b : x.a, rev ? x.a : x.b);
					if (Y) rakeForce = { sg: x, rev, a: Y };
					break;
				}
				if (!rakeForce) forkPad(lastLane, true, side);
				rakePrev = { e, nl, side };
				rakeStub = { track: lastLane, side, prev: rakePrev, done: false };
				lastLane = null;
				sync();
			}
			// finish the part it is in before starting another
			// (throw lines first: the whole area sweeps from the lanes furthest from a throw line toward it,
			// so every lane throws onto snow still to be plowed or over the line, never onto cleared ground)
			const pool = P.ringThrow ? left0 : left0.some((x) => x.part === curPart) ? left0.filter((x) => x.part === curPart) : left0;
			const top = Math.max(...pool.map((x) => x.d));
			let cand = (ring && !P.ringThrow) || (rake && !redo) ? pool : pool.filter((x) => x.d >= top - 2.5);
			// edge ring first (Keith): a new part starts with its outside lane furthest from the entry and
			// sweeps back towards it, and the part reaching furthest from the entry goes first, so it
			// finishes near the dock instead of crossing back at the end
			if (ring && !P.ringNear && !P.ringThrow && !left0.some((x) => x.part === curPart)) {
				const mid = (x: Seg) => mul(add(x.a, x.b), 0.5),
					far = (x: Seg) => len(sub(mid(x), entry));
				let pi = left0[0].part,
					fm = -1;
				for (const x of left0)
					if (far(x) > fm) {
						fm = far(x);
						pi = x.part;
					}
				const inPart = left0.filter((x) => x.part === pi),
					nn = left(dir(angOf(sub(inPart[0].b, inPart[0].a)))),
					cr = (x: Seg) => dot2(mid(x), nn),
					lo = Math.min(...inPart.map(cr)),
					hi = Math.max(...inPart.map(cr)),
					ends = [inPart.filter((x) => cr(x) < lo + 0.3), inPart.filter((x) => cr(x) > hi - 0.3)],
					meanFar = (g: Seg[]) => g.reduce((t, x) => t + far(x), 0) / Math.max(1, g.length);
				cand = meanFar(ends[0]) >= meanFar(ends[1]) ? ends[0] : ends[1];
			}
			let best: { sg: Seg; rev: boolean; c: number } | null = null;
			const opts: { sg: Seg; rev: boolean; c: number }[] = [];
			for (const sg of cand)
				for (const rev of [false, true]) {
					const a = rev ? sg.b : sg.a,
						b = rev ? sg.a : sg.b,
						hs = angOf(sub(b, a)),
						D = len(sub(a, p));
					let c: number;
					if (D < 0.05) c = quarter(h, hs) * QUARTER;
					else {
						const hm = angOf(sub(a, p));
						c = D * (lineIn(p, a) ? 1 : 1.6) + (quarter(h, hm) + quarter(hm, hs)) * QUARTER;
					}
					if (!best || c < best.c) best = { sg, rev, c };
					opts.push({ sg, rev, c });
				}
			// edge ring first: the cheapest lane it can really get onto (spinning only on cleared ground)
			let nvPick: { steps: Step[] } | null = null;
			if (ring) {
				sync();
				opts.sort((x, y) => x.c - y.c);
				// the repair pass: the lane order it was given, as far as it can follow it
				const given: typeof opts = [];
				if (P.ringOrder)
					for (const e of P.ringOrder) {
						const g = segs[Math.abs(e) - 1];
						if (g && left0.includes(g)) {
							given.push({ sg: g, rev: e < 0, c: 0 });
							break;
						}
					}
				// Keith's firm rule: never drive over cleared ground where it could be plowing; so of the
				// nearest lanes, take the one it really gets onto with the least driving (not the straight-line
				// guess), and only look further when none of those can be reached
				const tryNv = (o: (typeof opts)[number]) => {
					const a = o.rev ? o.sg.b : o.sg.a,
						b = o.rev ? o.sg.a : o.sg.b;
					return len(sub(a, p)) < 0.03 && Math.abs(wrap(angOf(sub(b, a)) - h)) < 0.02 ? { steps: [], cost: 0 } : navPlan(a, angOf(sub(b, a)), 25);
				};
				for (const o of given) {
					const nv = tryNv(o);
					if (nv) {
						best = o;
						nvPick = nv;
					}
				}
				if (!nvPick) {
					const NEAR = 8;
					let bc = Infinity;
					for (const o of opts.slice(0, NEAR)) {
						const nv = tryNv(o);
						if (nv && nv.cost < bc) {
							bc = nv.cost;
							best = o;
							nvPick = nv;
						}
					}
				}
				if (!nvPick)
					for (const o of opts.slice(8)) {
						const nv = tryNv(o);
						if (nv) {
							best = o;
							nvPick = nv;
							break;
						}
					}
			}
			// nothing it can get onto with spins on cleared ground only (a stuck spot in the way): those
			// lanes are left out rather than turned onto on snow
			if (ring && !nvPick) {
				warnings.push(`${left0.length} of the lanes can't be reached without spinning where it isn't cleared (or near a stuck spot), so they are left out.`);
				break;
			}
			if (rake && !redo) {
				sync();
				rakeNv = null;
				rakeA = null;
				rakeLead = null;
				// onto a lane where there's room to spin, nearest its start (the start itself is usually against
				// the edge, with no room for the whole circle); from the entry, a gentle S-curve onto the lane
				// the turning space: back along its own track to a spot with room, spin, straight across to the
				// spot on the next lane, spin onto it (what the space was cleared for)
				const backAcross = (Y: Pt, hd: number): { steps: Step[]; cost: number } | null => {
					if (!lastPlow || lastPlow.length < 2 || len(sub(lastPlow[lastPlow.length - 1], p)) > 0.05) return null;
					const tr = lastPlow.slice().reverse(),
						Lt = Math.min(polyLen(tr), 12);
					for (let d = 0; d <= Lt; d += 0.1) {
						const X = pointAt(tr, d).p;
						if (!spinIn(X) || !clearRun(X, Y)) continue;
						const out: Step[] = [];
						if (d > 0.05) out.push({ kind: 'reverse', pts: slice(tr, 0, d), label: 'Back up into the turning space' });
						if (len(sub(Y, X)) > 0.05) {
							out.push(mkPivot(X, angOf(sub(Y, X))));
							out.push({ kind: 'transit', pts: [X, Y], label: 'Across the turning space' });
						}
						out.push(mkPivot(Y, hd));
						return { steps: out, cost: costOf(out, h) };
					}
					return null;
				};
				const tryR = (o: (typeof opts)[number]) => {
					const a0 = o.rev ? o.sg.b : o.sg.a,
						b0 = o.rev ? o.sg.a : o.sg.b,
						hd = angOf(sub(b0, a0)),
						u = dir(hd),
						Ln = len(sub(b0, a0));
					if (len(sub(a0, p)) < 0.03 && Math.abs(wrap(hd - h)) < 0.02) return { nv: { steps: [], cost: 0 }, a: a0, lead: null };
					if (k === 0 && Math.abs(wrap(hd - h)) < 0.05) {
						const nl = left(u),
							off = dot2(sub(a0, p), nl),
							along0 = dot2(sub(p, a0), u);
						const phi = Math.acos(Math.max(-1, 1 - Math.abs(off) / (2 * R))),
							sl = Math.abs(off) < 0.02 ? 0 : 2 * R * Math.sin(phi);
						if (Math.abs(off) <= s && along0 > -1 && along0 + sl < Ln - 1) {
							const sg2 = Math.sign(off) || 1,
								a1 = sl ? arc(p, h, sg2 * phi, R) : [p],
								ap = sl ? a1.concat(arc(a1[a1.length - 1], h + sg2 * phi, -sg2 * phi, R).slice(1)) : [p];
							if (ap.every((q) => inside(q, A))) return { nv: { steps: [], cost: 0 }, a: a0, lead: ap };
						}
					}
					for (let t = 0; t <= Ln - 0.3; t += 0.1) {
						const q = add(a0, mul(u, t));
						// joined partway only where the lane before that is already cleared
						if (t > 0.3) {
							const fr = freshRange([a0, q]);
							if (fr && fr[1] - fr[0] > 1.0) break;
						}
						if (t > 0 && !spinIn(q)) continue;
						const nv = navPlan(q, hd, 25) ?? (t > 0 ? backAcross(q, hd) : null);
						if (nv) return { nv, a: q, lead: null };
					}
					// the lane starts where another part meets this one: start it back in the cleared part,
					// from a spot with room to spin, and plow straight on through any snow left at the seam
					for (let t = 0.2; t <= 4; t += 0.1) {
						const q = add(a0, mul(u, -t));
						if (!inside(q, A) || edgeDist(q) < P.margin + hw - 0.02) break;
						if (!spinIn(q)) continue;
						const nv = navPlan(q, hd, 25);
						if (nv) return { nv, a: q, lead: null };
					}
					return null;
				};
				opts.sort((x, y) => x.c - y.c);
				if (rakeForce) {
					best = { sg: rakeForce.sg, rev: rakeForce.rev, c: 0 };
					rakeNv = { steps: [], cost: 0 };
					rakeA = rakeForce.a;
				}
				// back and forth: the lane right beside the last one first
				const adj = rakePrev
					? opts.filter((o) => {
							const m = mul(add(o.sg.a, o.sg.b), 0.5),
								off = dot2(sub(m, rakePrev!.e), rakePrev!.nl);
							return Math.abs(off - rakePrev!.side * s) < 0.6 * s;
						})
					: [];
				rakePrev = null;
				let bc = rakeForce ? -1 : Infinity;
				rakeForce = null;
				if (bc === Infinity) for (const o of adj.length ? adj : opts.slice(0, 8)) {
					const r = tryR(o);
					if (r && r.nv.cost < bc) {
						bc = r.nv.cost;
						best = o;
						rakeNv = r.nv;
						rakeA = r.a;
						rakeLead = r.lead;
					}
				}
				if (!rakeNv && adj.length && bc === Infinity)
					for (const o of opts.slice(0, 8)) {
						const r = tryR(o);
						if (r && r.nv.cost < bc) {
							bc = r.nv.cost;
							best = o;
							rakeNv = r.nv;
							rakeA = r.a;
							rakeLead = r.lead;
						}
					}
				if (!rakeNv)
					for (const o of opts.slice(8)) {
						const r = tryR(o);
						if (r) {
							best = o;
							rakeNv = r.nv;
							rakeA = r.a;
							rakeLead = r.lead;
							break;
						}
					}
				// Keith: no 90° turns on snow in this pattern at all. From the entry, plow straight in and make a
				// turning space at the end of that; anywhere else, leave the lanes it can't reach and say so
				if (!rakeNv) {
					// Keith: back up only as far as the first spot to turn round, then see what it can reach
					// going forwards, before carving long curves backed out over cleared ground
					if (rakeStub && !rakeStub.done && !rakeStub.unstuck) {
						rakeStub.unstuck = true;
						const n0 = raw.length;
						unstick();
						if (raw.length > n0) continue;
					}
					if (rakeStub && !rakeStub.done && rakeStub.side) {
						rakeStub.done = true;
						sync();
						if (stubPad(rakeStub.track, rakeStub.side) > 0) {
							rakePrev = rakeStub.prev;
							continue;
						}
					}
					if (k === 0 && !rakeIn) {
						rakeIn = true;
						const u = dir(h);
						// (the entry is on the edge: the first stretch is closer to it than half the blower)
						let t = 0;
						const okIn = (q: Pt) => inside(q, A) && edgeDist(q) >= P.margin + hw - 0.02;
						while (t < 1 && !okIn(add(p, mul(u, t + 0.1)))) t += 0.1;
						while (t < 60 && okIn(add(p, mul(u, t + 0.1)))) t += 0.1;
						if (t > 1.5) {
							const line = [p, add(p, mul(u, t))];
							if (plowR(line, 'Straight in from the entry')) lastLane = line;
							continue;
						}
					}
					// the rest of this part can't be reached from here: go on with the other parts
					if (pool.length < left0.length) {
						curPart = -2;
						continue;
					}
					// boxed in where one part ends (snow all round): back out to room to turn, then look again
					{
						const n0 = raw.length;
						unstick();
						if (raw.length > n0) continue;
					}
					if (crossBack()) continue;
					warnings.push(`${left0.length} of the lanes can't be reached without a 90° turn on snow (no turning space fits), so they are left out.`);
					break;
				}
			}
			const { sg, rev } = best!;
			if (ring) ringOrderOut.push(rev ? -(segs.indexOf(sg) + 1) : segs.indexOf(sg) + 1);
			left0.splice(left0.indexOf(sg), 1);
			curPart = sg.part;
			let a = rev ? sg.b : sg.a;
			const
				b = rev ? sg.a : sg.b;
			if (rake && !redo) {
				if (rakeNv) {
					if (rakeA) a = rakeA;
					apply(rakeNv.steps);
				}
				sync();
			} else if (nvPick) {
				apply(nvPick.steps);
				sync();
			} else goTo(a, angOf(sub(b, a)));
			// edge ring first: on into the band until the middle of the tracks is on its middle line
			let bb = b;
			if (ring) {
				const u = dir(angOf(sub(b, a)));
				for (let e = 0.05; e <= 2 * BACK + 1e-9; e += 0.05) {
					const q = add(b, mul(u, e));
					if (!inside(q, A) || edgeDist(q) < P.margin) break;
					bb = q;
				}
			}
			if (rake && !redo) {
				const line = rakeLead ? [...rakeLead, bb] : [a, bb];
				const pl = plowR(line, `Lane ${++k}`);
				lastLane = pl ? line : null;
				if (pl) rakeDone.push(line);
			} else if (ring) {
				plowR([a, bb], `Lane ${++k}`);
				// a corner right beside where the lane ended: plow it now, not on a long drive back later
				for (let i = pokes.length - 1; i >= 0; i--)
					if (len(sub(pokes[i].S, p)) < 4 && doPoke(pokes[i], 6)) pokes.splice(i, 1);
			} else {
				raw.push({ kind: 'plow', pts: [a, bb], label: redo ? `Second pass: lane ${++k}` : `Lane ${++k}`, second: !!redo });
				p = bb;
			}
		}
		// edge laps, inside to outside, the last one along the edge, turning sharply at the corners
		for (let j = redo || ringMode ? 0 : nLaps; j >= 1; j--) {
			const rings = roundedRing(rings0, P.margin + hw + (j - 1) * s, 0.02);
			for (const r of rings) {
				if (r.length < 3) continue;
				let i0 = 0;
				r.forEach((q, i) => {
					if (len(sub(q, p)) < len(sub(r[i0], p))) i0 = i;
				});
				const loop = [...r.slice(i0), ...r.slice(0, i0), r[i0]];
				const first = loop.find((q) => len(sub(q, loop[0])) > 0.05);
				goTo(loop[0], first ? angOf(sub(first, loop[0])) : h);
				raw.push({ kind: 'plow', pts: loop, label: `Edge lap ${nLaps - j + 1} of ${nLaps}${j === 1 ? ', along the edge' : ''}` });
				p = loop[loop.length - 1];
				const lastQ = [...loop].reverse().find((q) => len(sub(q, p)) > 0.05);
				if (lastQ) h = angOf(sub(p, lastQ));
			}
		}
		// back to the entry, facing in, ready to back out to the dock
		if (ring) {
			// the corners outside the rounded band (Keith): straight in to the edges from the band, plowing,
			// and back out along its own track, nearest first, on the way back towards the entry
			{
				while (pokes.length) {
					sync();
					let bi = 0;
					pokes.forEach((q, i) => {
						if (len(sub(q.S, p)) + 0.5 * len(sub(q.S, entry)) < len(sub(pokes[bi].S, p)) + 0.5 * len(sub(pokes[bi].S, entry))) bi = i;
					});
					doPoke(pokes.splice(bi, 1)[0], Infinity);
				}
			}
			// a spot on the band near the entry to turn round on (the turning pad for the run on from here)
			const rz = P.ringRadius ? Math.max(0.3, P.ringRadius) : Math.max(1, Math.min(R, P.zoneRadius ?? R, rhoL));
			let Hp: Pt | null = null,
				bd = Infinity;
			for (const r of roundedRing(rings0, ringMid, rz))
				for (let i = 0; i < r.length; i++) {
					const a = r[i],
						e = sub(r[(i + 1) % r.length], a),
						L = len(e);
					for (let t = 0; t < L; t += 0.3) {
						const q = add(a, mul(e, t / (L || 1))),
							d = len(sub(q, entry));
						if (d < bd && spinIn(q)) {
							bd = d;
							Hp = q;
						}
					}
				}
			if (Hp) {
				moveR(Hp, angOf(sub(entry, Hp)));
				hub = Hp;
				hubD = 0;
				if (P.stayAtHub) endsAtHub = true;
				else if (len(sub(entry, Hp)) > 0.05) {
					move('transit', [Hp, entry], 'Drive out to the entry');
					sync();
				}
			} else moveR(entry, h0);
		} else if (rake && !redo) {
			// a spot near the entry with room to spin: the turning pad for the run on to other areas
			unstick();
			const cs: { q: Pt; d: number }[] = [];
			for (let k = 0; k < Ef.ins.length; k += 2) {
				if (!Ef.ins[k] || !isClear(Ef, k)) continue;
				const q: Pt = [Ef.x0 + ((k % Ef.nx) + 0.5) * Ef.cell, Ef.y0 + (Math.floor(k / Ef.nx) + 0.5) * Ef.cell];
				const d = len(sub(q, entry));
				if (d < 8) cs.push({ q, d });
			}
			cs.sort((x, y) => x.d - y.d);
			let Hp: Pt | null = null;
			// (with a little room to spare: the run on to the next area checks the full circle)
			for (const c of cs)
				if (spinOK(Ef, c.q, halfFoot + 0.2, Infinity, 0) && spinIn(c.q)) {
					Hp = c.q;
					break;
				}
			if (Hp && navPlan(Hp, angOf(sub(entry, Hp)), 25)) {
				moveR(Hp, angOf(sub(entry, Hp)));
				hub = Hp;
				hubD = 0;
				if (P.stayAtHub) endsAtHub = true;
				else if (len(sub(entry, Hp)) > 0.05) {
					move('transit', [Hp, entry], 'Drive out to the entry');
					sync();
				}
			} else moveR(entry, h0);
		} else goTo(entry, h0);
	}

	/** across position of each trident lane, for going on to the one beside it */
	const tridentV: number[] = [];
	/** the spine's three passes (middle first), when there is one */
	const spinePasses: Pt[][] = [];
	/** Trident turns: the ideal's lanes (parts, each back and forth in its own direction), no corridors */
	function tridentPlan(): CorridorPlan {
		const Q = inset(rings0, M);
		const parts = P.laneDir !== undefined ? [{ rings: Q, th: P.laneDir }] : splitParts(Q, s, hw, 2 * QUARTER + s);
		const lanes: Pt[][] = [],
			laneRun: number[] = [];
		tridentV.length = 0;
		parts.forEach((pt, pi) => {
			const Rg = parts.length > 1 ? growPart(pt.rings, 0.15, Q) : pt.rings;
			const nn = left(dir(pt.th));
			for (const line of laneSegs(Rg, pt.th, s, hw))
				for (const [a, b] of line) {
					lanes.push([a, b]);
					laneRun.push(pi);
					tridentV.push(dot2(mul(add(a, b), 0.5), nn));
				}
		});
		// the spine: three passes side by side, as far along as the edges allow
		spinePasses.length = 0;
		if (P.spineLine) {
			const [a, b] = P.spineLine,
				v = sub(b, a),
				L = len(v) || 1,
				uu = mul(v, 1 / L),
				nq = left(uu);
			const clip = (p0: Pt, p1: Pt): Pt[] | null => {
				const ok = (q: Pt) => inside(q, A) && edgeDist(q) >= M + hw - 0.05;
				const Lp = len(sub(p1, p0));
				// the longest stretch inside, along the line and a little past its ends
				let bestR: [number, number] | null = null,
					st: number | null = null;
				for (let d = -1.5; d <= Lp + 1.6; d += 0.1) {
					if (d <= Lp + 1.5 && ok(add(p0, mul(uu, d)))) {
						if (st === null) st = d;
					} else if (st !== null) {
						if (!bestR || d - 0.1 - st > bestR[1] - bestR[0]) bestR = [st, d - 0.1];
						st = null;
					}
				}
				if (!bestR || bestR[1] - bestR[0] < 2) return null;
				const [d0, d1] = bestR;
				return [add(p0, mul(uu, d0)), add(p0, mul(uu, d1))];
			};
			for (const o of [0, 1, -1]) {
				const c = clip(add(a, mul(nq, o * s)), add(b, mul(nq, o * s)));
				if (c) spinePasses.push(c);
			}
		}
		return { th: parts[0]?.th ?? 0, parts: [], corridors: [], zones: [], setup: [], setupKind: [], lanes, full: lanes, stubs: [], groups: [], laneRun, stubRun: [] };
	}

	// ----- fewest spin zones: make room first (green), then the lanes between the corridors (red) -----
	function cornersRun() {
		const cp: CorridorPlan = freeMode
			? { th: 0, parts: [], corridors: [], zones: [], setup: [], setupKind: [], lanes: [], full: [], stubs: [], groups: [], laneRun: [], stubRun: [] }
			: trident
				? tridentPlan()
				: corridorPlan(inset(rings0, M), s, hw, 2 * hw + 2 * s, halfFoot, 1.5, 2.5, 4, false);
		// carving the zones and corridors may use tighter curves than the lanes
		const Rz = Math.min(R, P.zoneRadius ?? R);
		type Sg = { pts: Pt[]; label: string; stage: number; tint?: 'green' | 'red'; run?: number; li?: number };
		// the lanes, plowed part by part once that part's corridors are made
		const todo: Sg[] = [
			...cp.lanes.map((pts, i) => ({ pts, label: `Lane ${i + 1}`, stage: 1, tint: trident ? undefined : ('red' as const), run: cp.laneRun[i], li: i })),
			...cp.stubs.map((pts, i) => ({ pts, label: 'Out past the corridor to the edge', stage: 1, tint: 'red' as const, run: cp.stubRun[i] }))
		];
		// spots it may be able to spin on: the turning pad, the corner zones, along the corridors, and
		// wherever it has spun already
		const spots: Pt[] = [hub];
		if (entrySpine) for (let d = 0; d <= entrySpine.len; d += 0.3) spots.push(pointAt(entrySpine.pts, d).p);
		// room a trident made before this (Trident turns: at the end of the drive in)
		spots.push(...forkSpots.splice(0));
		// how to get to a drive: straight there over cleared ground, or from a spot it can spin on on
		// the drive's line, behind it (plowing the snow on the way) or partway along it (plowing on from
		// there and leaving the stretch behind for later, the other way). A spot up to half a pass to
		// the side will do: the drive moves over that little.
		// the spots it can spin on right now, kept until the cleared ground changes
		let liveVer = -1,
			liveN = -1,
			liveSpots: Pt[] = [];
		const spotKeys = new Set<string>();
		const live = () => {
			if (liveVer !== navVer || liveN !== spots.length) {
				liveVer = navVer;
				const fresh: Pt[] = [];
				for (const q of spots) {
					const k = `${Math.round(q[0] / 0.15)},${Math.round(q[1] / 0.15)}`;
					if (spotKeys.has(k)) continue;
					spotKeys.add(k);
					fresh.push(q);
				}
				spots.length = 0;
				spots.push(...fresh);
				spotKeys.clear();
				liveSpots = spots.filter((q) => spinIn(q));
				liveN = spots.length;
			}
			return liveSpots;
		};
		// direct: only from the line's own start or behind it (a lane taken from its corridor, not
		// joined partway along)
		const reach = (pts: Pt[], R: number, direct = false, side = s / 2) => {
			const T = pts[0],
				hT = angOf(sub(pts[1], pts[0])),
				u0 = dir(hT),
				nn = left(u0);
			let best: { steps: Step[]; pts: Pt[]; cost: number; rest?: Pt[] } | null = null;
			const nv = navPlan(T, hT, 25);
			if (nv) best = { steps: nv.steps, pts, cost: nv.cost };
			// along the first straight stretch (a corridor's line may bend further on)
			const Ltot = polyLen(pts);
			let Lg = 0;
			for (let i = 1; i < pts.length; i++) {
				if (Math.abs(wrap(angOf(sub(pts[i], pts[i - 1])) - hT)) > 0.15) break;
				Lg += len(sub(pts[i], pts[i - 1]));
			}
			const cands = live()
				.map((X) => {
					const w = sub(X, T);
					return { X, d: w[0] * u0[0] + w[1] * u0[1], o: w[0] * nn[0] + w[1] * nn[1] };
				})
				.filter((c) => Math.abs(c.o) <= side && c.d > -15 && c.d < (direct ? 0.05 : Lg - 0.3))
				.sort((x, y) => Math.abs(x.d) - Math.abs(y.d));
			let tries = 0;
			for (const c of cands) {
				const extra = c.d < 0 ? -c.d : 0;
				if (best && extra >= best.cost) continue;
				if (!spinIn(c.X)) continue;
				if (++tries > 6) break;
				// the way back to it must be inside the area
				if (c.d < 0 && !inside(add(T, mul(u0, c.d / 2)), A)) continue;
				const ny = navPlan(c.X, hT);
				if (!ny || (best && ny.cost + extra >= best.cost)) continue;
				const moved = pts.map((q) => add(q, mul(nn, c.o)));
				if (c.d <= 0) best = { steps: ny.steps, pts: [c.X, ...moved], cost: ny.cost + extra };
				else best = { steps: ny.steps, pts: [c.X, ...slice(moved, c.d, Ltot).slice(1)], cost: ny.cost, rest: [c.X, moved[0]] };
			}
			// or spin on a spot beside the line and plow a gentle S-curve over onto it, then on along it.
			// The stretch of line before the curve meets it is left for later, the other way.
			if (direct) return best;
			if (!best || best.cost > 4) {
				const side = live()
					.map((X) => {
						const w = sub(X, T);
						return { X, d: w[0] * u0[0] + w[1] * u0[1], o: w[0] * nn[0] + w[1] * nn[1] };
					})
					.filter((c) => Math.abs(c.o) > s / 2 && Math.abs(c.o) <= 3.2 * s && c.d > -0.3)
					.sort((x, y) => x.d - y.d || Math.abs(x.o) - Math.abs(y.o));
				const tried = new Set<string>();
				for (const c of side) {
					const phi = Math.acos(Math.max(-1, 1 - Math.abs(c.o) / (2 * R))),
						sLen = 2 * R * Math.sin(phi);
					if (c.d + sLen > Lg - 0.5) continue;
					const key = `${Math.round(c.d / 0.6)}:${Math.round(c.o / 0.25)}`;
					if (tried.has(key)) continue;
					if (!spinIn(c.X)) continue;
					tried.add(key);
					if (tried.size > 12) break;
					const sg = -Math.sign(c.o);
					const a1 = arc(c.X, hT, sg * phi, R),
						a2 = arc(a1[a1.length - 1], hT + sg * phi, -sg * phi, R),
						ap = a1.concat(a2.slice(1));
					if (!ap.every((q) => inside(q, A))) continue;
					const cost0 = 1 + Math.max(0, c.d) * 0.3;
					if (best && cost0 >= best.cost) continue;
					const ny = navPlan(c.X, hT);
					if (!ny || (best && ny.cost + cost0 >= best.cost)) continue;
					const meet = ap[ap.length - 1],
						onLine = add(T, mul(u0, c.d + sLen));
					best = {
						steps: ny.steps,
						pts: ap.concat(slice(pts, c.d + sLen, Ltot).slice(1)),
						cost: ny.cost + cost0,
						rest: c.d + sLen > 0.6 ? [onLine, T] : undefined
					};
					void meet;
					break;
				}
			}
			// or on a gentle S-curve off a cleared drive beside it, plowing the curve
			if (!best || best.cost > 8)
				for (const o of [s, -s, 2 * s, -2 * s].flatMap((b) => [0, 0.12, -0.12, 0.24, -0.24].map((e) => b + e))) {
					// a quick look first: it must start on cleared ground
					{
						const ph = Math.acos(Math.max(-1, 1 - Math.abs(o) / (2 * R))),
							P0 = add(add(T, mul(u0, -2 * R * Math.sin(ph))), mul(nn, -o)),
							k = cellAt(E, P0);
						if (k < 0 || !E.ins[k] || !isClear(E, k)) continue;
					}
					const phi = Math.acos(Math.max(-1, 1 - Math.abs(o) / (2 * R))),
						sLen = 2 * R * Math.sin(phi);
					if (best && sLen >= best.cost) continue;
					const sg = Math.sign(o);
					const P = add(add(T, mul(u0, -sLen)), mul(nn, -o));
					if (!inside(P, A)) continue;
					const a1 = arc(P, hT, sg * phi, R),
						a2 = arc(a1[a1.length - 1], hT + sg * phi, -sg * phi, R),
						ap = a1.concat(a2.slice(1));
					if (!ap.every((q) => inside(q, A))) continue;
					// it must be able to line up there over cleared ground
					const np = navPlan(P, hT, 25);
					if (!np || (best && np.cost + sLen >= best.cost)) continue;
					best = { steps: np.steps, pts: ap.concat(pts.slice(1)), cost: np.cost + sLen };
				}
			return best;
		};
		if (entrySpine) hopDrives.push(entrySpine.pts);
		for (const nd of order) hopDrives.push(nd.pts);
		// ----- first the spin zones and corridors, one corridor at a time -----
		/** plow a set-up drive (green) */
		const green = (pts: Pt[], label: string) => {
			const n0 = raw.length;
			hopDrives.push(pts);
			const pl = plowFresh(pts, label, false, false, false);
			for (let i = n0; i < raw.length; i++) if (raw[i].kind === 'plow') raw[i].tint = 'green';
			for (let d = 0, L = polyLen(pts); d <= L; d += 0.3) spots.push(pointAt(pts, d).p);
			lastPlow = pl ? slice(pts, 0, pl.d1) : null;
			syncPose();
			return pl;
		};
		const roomAt = (Z: Pt) => spinIn(Z);
		/**
		 * The machine is at the end of `track`, its own fresh track. Carve room to spin round Z: back up
		 * along the track, plow forward on a curve to one side, back along the curve, and again to the
		 * other side and further back, until there is room.
		 */
		const fan = (Z: Pt, track: Pt[]) => {
			const L = polyLen(track);
			let at = L;
			for (const b of [0.8, 1.4, 2.0, 2.6, 3.2, 3.8]) {
				if (roomAt(Z) || b > L - 0.2) break;
				for (const side of [1, -1]) {
					if (roomAt(Z)) break;
					const J = pointAt(track, L - b);
					const full = arc(J.p, J.h, side * 1.4, Rz);
					let cut = 1;
					while (cut < full.length && inside(full[cut], A) && edgeDist(full[cut]) >= M) cut++;
					const ap = full.slice(0, cut);
					if (ap.length < 2 || polyLen(ap) < 0.4 || !freshRange(ap)) continue;
					if (at > L - b + 0.02) move('reverse', slice(track, L - b, at).reverse(), 'Back up along its own track to carve the spin zone wider');
					else if (at < L - b - 0.02) move('transit', slice(track, at, L - b), 'Drive on over cleared ground');
					syncPose();
					const pl = green(ap, 'Carve a spin zone');
					if (pl) move('reverse', slice(ap, 0, pl.d1).reverse(), 'Back up along the curve just plowed');
					at = L - b;
					syncPose();
				}
			}
			lastPlow = slice(track, 0, at);
			syncPose();
			return roomAt(Z);
		};
		/** one straight drive out from a spot it can spin on, through Z, to the edge beyond */
		const laneU = dir(cp.th);
		const approach = (Z: Pt): Pt[] | null => {
			let best: { steps: Step[]; pts: Pt[]; cost: number } | null = null;
			const cands = live()
				.map((X) => ({ X, d: len(sub(Z, X)) }))
				.filter((c) => c.d > 0.8)
				.sort((x, y) => x.d - y.d)
				// only spots with a straight way through Z (a cheap check, before the costly one)
				.map((c) => {
					const h = angOf(sub(Z, c.X)),
						u = dir(h);
					return { ...c, h, u, t: rayHit(c.X, u, A).t - M };
				})
				.filter((c) => c.t >= c.d + 0.3)
				.slice(0, 150);
			for (const c of cands) {
				if (best && c.d >= best.cost) break;
				const { h, u, t } = c;
				const nv = navPlan(c.X, h);
				if (!nv) continue;
				// along the lanes is best: the drive out plows a lane on the way
				const cost = nv.cost + t + (freeMode ? 0 : 3 * Math.abs(u[0] * laneU[1] - u[1] * laneU[0]));
				if (!best || cost < best.cost) best = { steps: nv.steps, pts: [c.X, add(c.X, mul(u, t))], cost };
			}
			if (!best) return null;
			apply(best.steps);
			syncPose();
			const pl = green(best.pts, 'Drive out to a corner spin zone');
			return pl ? slice(best.pts, 0, pl.d1) : null;
		};
		let unmade = 0;
		const corridor = (g: (typeof cp.groups)[number], iz: number) => {
			const Z1 = g.zones[iz],
				Z2 = g.zones.length > 1 ? g.zones[1 - iz] : null;
			if (!roomAt(Z1)) {
				const tr = approach(Z1);
				if (!tr || !fan(Z1, tr)) {
					unmade++;
					return;
				}
			}
			spots.push(Z1);
			const orient = (pl: Pt[]) => (len(sub(pl[0], Z1)) <= len(sub(pl[pl.length - 1], Z1)) ? pl : pl.slice().reverse());
			const mine: Sg[] = [];
			g.passes.forEach((pl0raw, k) => {
				const pl0 = stretch(pl0raw);
				let r = reach(orient(pl0), Rz, false, 0.08) ?? reach(orient(pl0), Rz);
				if (!r && k > 0) r = reach(orient(pl0).slice().reverse(), Rz, false, 0.08) ?? reach(orient(pl0).slice().reverse(), Rz);
				if (!r) {
					unmade++;
					return;
				}
				apply(r.steps);
				syncPose();
				const pl = green(r.pts, 'Spin corridor pass');
				if (r.rest) mine.push({ pts: r.rest, label: 'Spin corridor pass', stage: 0, tint: 'green' });
				// the middle pass ends where the partner zone goes: carve it there
				if (k === 0 && pl && Z2 && !roomAt(Z2)) {
					if (fan(Z2, slice(r.pts, 0, pl.d1))) spots.push(Z2);
					else {
						unmade++;
					}
				}
			});
			// finish it before going on: the bits left where a pass started partway along, then more
			// passes alongside the first three wherever snow is left in the corridor or its zones
			const [pa, pb] = [g.passes[1], g.passes[2]];
			if (pa && pb && pa.length === pb.length)
				for (const t of [0.5, 0, 1, 0.25, 0.75, -0.3, 1.3])
					mine.push({ pts: stretch(pa.map((q, i) => add(q, mul(sub(pb[i], q), t)))), label: 'Spin corridor: clearing what is left', stage: 0, tint: 'green' });
			for (let round = 0; round < 2; round++)
				for (const x of mine) {
					const snowy = (q: Pt[]) => {
						const fr = freshRange(q);
						return fr && fr[1] - fr[0] > 0.3 ? fr : null;
					};
					if (!snowy(x.pts)) continue;
					const r = reach(orient(x.pts), Rz, false, 0.08) ?? reach(orient(x.pts).slice().reverse(), Rz, false, 0.08) ?? reach(orient(x.pts), Rz) ?? reach(orient(x.pts).slice().reverse(), Rz);
					if (!r || !freshRange(r.pts)) continue;
					apply(r.steps);
					syncPose();
					green(r.pts, x.label);
					if (r.rest) x.pts = r.rest;
				}
		};
		// a corridor pass runs on past the outer lanes to the corridor's ends, as far as the edge allows
		const stretch = (pl: Pt[]) => {
			if (pl.length < 2) return pl;
			const out = pl.slice();
			for (const end of [0, 1]) {
				const a = end ? out[out.length - 1] : out[0],
					b = end ? out[out.length - 2] : out[1],
					v = sub(a, b),
					L = len(v) || 1;
				let e = 0;
				for (let d = 0.1; d <= 0.6 + 1e-9; d += 0.1) {
					const q = add(a, mul(v, d / L));
					if (!inside(q, A) || edgeDist(q) < M) break;
					e = d;
				}
				if (e > 0) {
					const q = add(a, mul(v, e / L));
					if (end) out.push(q);
					else out.unshift(q);
				}
			}
			return out;
		};
		{
			syncPose();
			if (hubD >= 0 && entrySpine && len(sub(pose.p, hub)) > 0.05) {
				goTo(entrySpine, hubD);
				lastPlow = null;
				syncPose();
			}
		}
		// trident turns with a spine: a long trident first, the middle prong from the near end to the far
		// end, then one prong either side of it the same way, so it can spin anywhere along it
		if (trident && spinePasses.length) {
			const near = len(sub(spinePasses[0][0], pose.p)) <= len(sub(spinePasses[0][1], pose.p));
			const ord = (q: Pt[]) => (near ? q : q.slice().reverse());
			const names = ['Spine: middle prong', 'Spine: prong beside it', 'Spine: prong on the other side'];
			const extra: Pt[][] = [];
			spinePasses.forEach((q, k) => {
				let r = reach(ord(q), Rz, false, 0.08) ?? reach(ord(q), Rz);
				// no way onto it: a straight drive out to its near end, and a spin zone carved there first
				if (!r && k === 0) {
					const Z = ord(q)[0];
					if (!spinIn(Z)) {
						const tr = approach(Z);
						if (tr && fan(Z, tr)) spots.push(Z);
					} else spots.push(Z);
					r = reach(ord(q), Rz, false, 0.08) ?? reach(ord(q), Rz);
				}
				r ??= reach(ord(q).slice().reverse(), Rz);
				if (!r) return;
				apply(r.steps);
				syncPose();
				green(r.pts, names[k]);
				if (r.rest) extra.push(r.rest);
			});
			// whatever is left in it: the bits behind where a prong started partway, and between the prongs
			if (spinePasses.length === 3) for (const t of [0.5, -0.5]) extra.push(spinePasses[0].map((q, i) => add(q, mul(sub(spinePasses[t > 0 ? 1 : 2][i], q), Math.abs(t) * 2 * 0.5))));
			for (const x of extra) {
				const fr = freshRange(x);
				if (!fr || fr[1] - fr[0] < 0.3) continue;
				const r = reach(x, Rz, false, 0.08) ?? reach(x.slice().reverse(), Rz, false, 0.08) ?? reach(x, Rz) ?? reach(x.slice().reverse(), Rz);
				if (!r || !freshRange(r.pts)) continue;
				apply(r.steps);
				syncPose();
				green(r.pts, 'Spine: clearing what is left');
			}
			syncPose();
		}

		// ----- then the lanes between the corridors -----
		let stuck = 0,
			fellBack = false;
		// a hard stop, so an odd shape can never keep it going round for ever
		let guard = 30 * (todo.length + cp.full.length) + 500;
		// the lanes loop end to end: up one, spin in the corridor, down the next. The lane that carries
		// the loop on (starting right here, the other way round from the last one) gets a little
		// head start, so a lane the same way round only wins when the loop really can't go on
		let lastDir: Pt | null = null,
			lastLi = -1;
		const loopOn = (pts: Pt[]) => {
			if (!lastDir || len(sub(pts[0], pose.p)) > 2.5) return 0;
			const d = sub(pts[pts.length - 1], pts[0]),
				L = len(d);
			return L > 2 && (d[0] * lastDir[0] + d[1] * lastDir[1]) / L < -0.5 ? 4 : 0;
		};
		// it mustn't get stuck at the far end: room to spin there (a little way on, into the corridor),
		// or a spot to spin on where it started, to back out to
		const canLeave = (pts: Pt[], steps: Step[]) => {
			if (spinIn(pts[0])) return true;
			// where it last spins before the lane: known to lead back out
			let from: Pt | null = null;
			for (const st of steps) if (st.kind === 'pivot') from = st.at!;
			const e = pts[pts.length - 1],
				u = dir(angOf(sub(e, pts[pts.length - 2])));
			for (let d = 0; d <= 1.6; d += 0.2) {
				const q = add(e, mul(u, d));
				if (!inside(q, A) || (d > 0.4 && !clearRun(add(e, mul(u, 0.4)), q))) break;
				// room there that leads somewhere, not a pocket of a corridor
				if (spinIn(q)) return !from || !!route(q, from) || (hubD >= 0 && !!route(q, hub));
			}
			return false;
		};
		// the lanes in a list, as far as they can be reached
		const runLoop = (todo: Sg[], last: boolean) => {
		while (todo.length && guard-- > 0) {
			syncPose();
			// what has snow left on it, either way round
			const opts = (x: Sg) => [x.pts, x.pts.slice().reverse()].filter((q) => freshRange(q)).map((q) => ({ x, pts: q }));
			for (let i = todo.length - 1; i >= 0; i--) if (!opts(todo[i]).length) todo.splice(i, 1);
			if (!todo.length) break;
			// making room first: a lane only once no setup drive can be reached
			let pick: { x: Sg; plan: NonNullable<ReturnType<typeof reach>>; cost: number } | null = null;
			for (const stage of [0, 1]) {
				// it can't get onto a drive for less than the straight distance to it
				const near = (pts: Pt[]) => {
					let m = Infinity;
					for (let i = 1; i < pts.length; i++) {
						const a = pts[i - 1],
							e = sub(pts[i], a),
							L2 = e[0] * e[0] + e[1] * e[1] || 1e-12,
							w = sub(pose.p, a),
							t = Math.max(0, Math.min(1, (w[0] * e[0] + w[1] * e[1]) / L2));
						m = Math.min(m, len(sub(pose.p, add(a, mul(e, t)))));
					}
					return m;
				};
				let all = todo
					.filter((x) => x.stage === stage)
					.flatMap(opts)
					.map((c) => ({ ...c, lb: near(c.pts) }));
				// trident turns: the lane beside the last one next, back and forth like the ideal
				if (trident && lastLi >= 0) {
					const sameRun = all.filter((c) => c.x.li !== undefined && c.x.run === cp.laneRun[lastLi]);
					if (sameRun.length) {
						const dv = (c: (typeof all)[number]) => Math.abs(tridentV[c.x.li!] - tridentV[lastLi]);
						const nextOnes = sameRun.filter((c) => dv(c) < 2 * s + 0.1);
						// just made a pad: the lane on its far side first (one lane skipped), starting from the pad,
						// so the skipped lane later runs into this pad from the other end
						const pc = padC;
						const skip = pc ? nextOnes.filter((c) => dv(c) > 1.5 * s && len(sub(c.pts[0], pc)) < 2.5 && !!reach(c.pts, R)) : [];
						const tryFirst = skip.length ? skip : nextOnes.filter((c) => !!reach(c.pts, R));
						if (tryFirst.length) all = tryFirst;
					}
				}
				all.sort((a, b) => len(sub(a.pts[0], pose.p)) - len(sub(b.pts[0], pose.p)));
				// the nearest few first, then the rest; lanes taken from their corridor first, joined
				// partway along only when none can be
				for (const direct of stage === 1 ? [true, false] : [false]) {
					for (const chunk of [all.slice(0, 8), all.slice(8)]) {
						for (const c of chunk) {
							const extra = c.x.stage === 1 ? -loopOn(c.pts) : 0;
							if (pick && c.lb + extra >= pick.cost) continue;
							const r = reach(c.pts, c.x.stage === 0 ? Rz : R, direct);
											if (r && (!pick || r.cost + extra < pick.cost) && (last || trident || canLeave(r.pts, r.steps))) pick = { x: c.x, plan: r, cost: r.cost + extra };
						}
						if (pick) break;
					}
					if (pick) break;
				}
				if (pick) break;
			}
			if (!pick) {
				if (!last) break;
				stuck += todo.length;
				todo.length = 0;
				break;
			}
			todo.splice(todo.indexOf(pick.x), 1);
			// the stretch left behind comes back later, but only when this one does plow something
			const fresh = !!freshRange(pick.plan.pts);
			if (pick.plan.rest && fresh) todo.push({ ...pick.x, pts: pick.plan.rest });
			apply(pick.plan.steps);
			for (const st of pick.plan.steps) if (st.kind === 'pivot') spots.push(st.at!);
			// anywhere along what it plows may become room to spin once the neighbours are done
			for (let d = 0, L = polyLen(pick.plan.pts); d <= L; d += 0.3) spots.push(pointAt(pick.plan.pts, d).p);
			const n0 = raw.length;
			hopDrives.push(pick.plan.pts);
			const plowed = plowFresh(pick.plan.pts, pick.x.label, false, false, false);
			if (pick.x.tint) for (let i = n0; i < raw.length; i++) if (raw[i].kind === 'plow') raw[i].tint = pick.x.tint;
			lastPlow = plowed ? slice(pick.plan.pts, 0, plowed.d1) : null;
			// trident turns: a fork at the end of the lane, to turn round into the next one
			if (lastPlow && (trident ? pick.x.stage === 1 : turnFirst)) {
				syncPose();
				padC = null;
				forkPad(lastPlow);
				spots.push(...forkSpots.splice(0));
				syncPose();
			}
			if (pick.x.li !== undefined) lastLi = pick.x.li;
			if (pick.x.stage === 1 && polyLen(pick.plan.pts) > 2) {
				const q = pick.plan.pts,
					d = sub(q[q.length - 1], q[0]);
				lastDir = mul(d, 1 / (len(d) || 1));
			}
			syncPose();
		}
		};
		// every corridor first, one at a time and finished, nearest next from its nearer zone
		{
			const leftG = cp.groups.filter((g) => g.zones.length && g.passes.length);
			while (leftG.length) {
				syncPose();
				let bi = 0,
					bz = 0,
					bd = Infinity;
				leftG.forEach((g, i) =>
					g.zones.forEach((z, j) => {
						const d = len(sub(z, pose.p));
						if (d < bd) {
							bd = d;
							bi = i;
							bz = j;
						}
					})
				);
				corridor(leftG.splice(bi, 1)[0], bz);
			}
		}
		// ----- free search: no set pattern -----
		// A pool of straight passes in every direction (every 15°, a pass apart). Each time, of the few
		// that look cheapest, the one with the least driving (getting there plus plowing) per metre of
		// fresh snow it clears. Every move is a legal one: getting there is by reach(), which only
		// drives forward on fresh snow, backs up along its own track and spins on cleared ground.
		function freeLoop() {
			let seed = (P.seed ?? 0) * 2654435761 + 1;
			const rnd = () => {
				seed = (seed + 0x6d2b79f5) | 0;
				let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
				x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
				return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
			};
			const noise = P.seed ? 0.35 : 0,
				off = P.seed ? rnd() * 15 : 0,
				forks = !!P.seed && rnd() < 0.5;
			const Q = inset(rings0, M);
			let pool: Pt[][] = [];
			/** each pass's direction (index) and across position, for the strips */
			const meta = new Map<Pt[], { di: number; v: number }>();
			// passes every 15°, and along each edge longer than 2 m (the way the patterns line their lanes up)
			const ths: number[] = [];
			for (let d = 0; d < 180; d += 15) ths.push(((d + off) * Math.PI) / 180);
			for (let k = 0; k < A.outer.length; k++) {
				const e = sub(A.outer[(k + 1) % A.outer.length], A.outer[k]);
				if (len(e) < 2) continue;
				let th = Math.atan2(e[1], e[0]);
				th = ((th % Math.PI) + Math.PI) % Math.PI;
				if (ths.every((t) => Math.abs(wrap(2 * (t - th))) > 0.07)) ths.push(th);
			}
			for (let di = 0; di < ths.length; di++) {
				const th = ths[di],
					nn: Pt = [-Math.sin(th), Math.cos(th)];
				for (const line of laneSegs(Q, th, s, hw))
					for (const [a, b] of line)
						if (len(sub(b, a)) > 0.6) {
							const q: Pt[] = [a, b];
							pool.push(q);
							meta.set(q, { di, v: dot2(mul(add(a, b), 0.5), nn) });
						}
			}
			let lastU: Pt | null = null;
			let gi = 0;
			// ----- stage 1: where it could make spin zones: a spin circle's width in from the edge, every
			// 2.5 m along each edge, and at each corner -----
			const zr = halfFoot + M + 0.15;
			const zoneSpots: Pt[] = [];
			if (P.zones) {
				const no = A.outer.length;
				for (let k = 0; k < no; k++) {
					const a = A.outer[k],
						b = A.outer[(k + 1) % no],
						u = sub(b, a),
						L = len(u);
					if (L < 0.5) continue;
					const nIn = left(mul(u, 1 / L)); // the area is counter-clockwise: inward is to the left
					for (let d = Math.min(zr, L / 2); d <= L - Math.min(zr, L / 2) + 1e-6; d += 2.5) zoneSpots.push(add(add(a, mul(u, d / L)), mul(nIn, zr)));
					// the corner at b, along its bisector
					const c = A.outer[(k + 2) % no],
						u2 = sub(c, b),
						L2 = len(u2) || 1,
						bis = add(nIn, left(mul(u2, 1 / L2))),
						lb = len(bis);
					if (lb > 0.2) zoneSpots.push(add(b, mul(bis, (zr * 2) / lb)));
				}
				for (let i = zoneSpots.length - 1; i >= 0; i--) if (!inside(zoneSpots[i], A) || edgeDist(zoneSpots[i]) < zr - 0.1) zoneSpots.splice(i, 1);
			}
			// real corners: where the edge turns by more than 30°
			const corners = A.outer.filter((v, k, o) => {
				const a = sub(v, o[(k + o.length - 1) % o.length]),
					b = sub(o[(k + 1) % o.length], v);
				return Math.abs(wrap(angOf(b) - angOf(a))) > Math.PI / 6;
			});
			const isCorner = (Z: Pt) => corners.some((v) => len(sub(v, Z)) < 2.2 * zr + 0.3);
			/** the spin zones on offer: their inputs, best first (and "no more zones") */
			const zoneOptions = (made: Pt[], k: number) => {
				syncPose();
				const nZ = FREE_NW;
				const opts: { Z: Pt | null; f: number[]; eff: number }[] = [];
				for (const Z of zoneSpots) {
					if (spinIn(Z) || made.some((m) => len(sub(m, Z)) < 2 * zr)) continue;
					let ends = 0;
					for (const q of pool) if (len(sub(q[0], Z)) < 1.8 || len(sub(q[q.length - 1], Z)) < 1.8) ends++;
					const near = made.length ? Math.min(...made.map((m) => len(sub(m, Z)))) : 30;
					const zf = [Math.log1p(len(sub(Z, pose.p))), Math.log1p(ends) / 3, Math.min(3, Number.isFinite(Dat(Z)) ? Dat(Z) / 10 : 3), Math.min(3, near / 10), isCorner(Z) ? 1 : 0, 0, 0];
					const f = [...new Array(nZ).fill(0), ...zf];
					let sc = 0;
					for (let i = 0; i < zf.length; i++) sc += (Wt[nZ + i] ?? FREE_W0[nZ + i]) * zf[i];
					opts.push({ Z, f, eff: sc + Math.log1p(noise * rnd()) });
				}
				const stopF = [...new Array(nZ).fill(0), 0, 0, 0, 0, 0, 1, made.length / 5];
				opts.push({ Z: null, f: stopF, eff: (Wt[nZ + 5] ?? FREE_W0[nZ + 5]) + ((Wt[nZ + 6] ?? FREE_W0[nZ + 6]) * made.length) / 5 });
				opts.sort((x, y) => x.eff - y.eff);
				offered = opts.map((o) => o.f);
				// "no more zones" is always among the choices
				const top = opts.slice(0, k);
				if (!top.some((o) => !o.Z)) top[top.length - 1] = opts.find((o) => !o.Z)!;
				return top;
			};
			/** carve a spin zone at Z: a drive out to it, then a fan of curves round it; false if it can't */
			const carveZone = (Z: Pt): boolean => {
				const tr = approach(Z);
				if (!tr) return false;
				const ok = fan(Z, tr);
				if (ok) spots.push(Z);
				return ok;
			};
			type C = { q: Pt[]; fresh: number; key: number };
			type Pick = { c: C; r: NonNullable<ReturnType<typeof reach>>; eff: number; f: number[] };
			const Wt = P.model?.w ?? FREE_W0,
				Vt = P.model?.v ?? FREE_V0;
			const snowLeft = () => {
				let n = 0;
				for (let k = 0; k < E.ins.length; k++) if (E.ins[k] && E.clr[k] < 0) n++;
				return n * E.cell * E.cell;
			};
			/** the snow beside a pass, one pass width to each side: less, then more (a thin strip of snow
			 *  left between passes costs a pass of its own later) */
			const sliver = (q: Pt[]): number[] => {
				const a = q[0],
					b = q[q.length - 1],
					u = sub(b, a),
					L = len(u) || 1,
					nn: Pt = [-u[1] / L, u[0] / L];
				const sh = [1, -1].map((sg) => {
					const o = mul(nn, sg * s);
					return freshShare(E, [add(a, o), add(b, o)], hw).share;
				});
				return [Math.min(...sh), Math.max(...sh)];
			};
			/** what was on offer at the last options() call, for the record */
			let offered: number[][] = [];
			/** the next passes worth taking from here, best first */
			const options = (k: number): Pick[] => {
				syncPose();
				const snow = snowLeft();
				const cs: C[] = [];
				for (let i = pool.length - 1; i >= 0; i--) {
					let any = false;
					for (const q of [pool[i], pool[i].slice().reverse()]) {
						const fr = freshRange(q);
						if (!fr || fr[1] - fr[0] < 0.4) continue;
						any = true;
						const fresh = (fr[1] - fr[0]) * freshShare(E, slice(q, fr[0], fr[1]), hw).share;
						if (fresh < 0.3) continue;
						const lb = len(sub(q[0], pose.p));
						cs.push({ q, fresh, key: ((lb + fr[1]) / fresh) * (1 + noise * rnd()) });
					}
					if (!any) pool.splice(i, 1);
				}
				cs.sort((x, y) => x.key - y.key);
				// following another route: the candidate passes lying along its next pass with snow come first
				let gm: ((q: Pt[]) => number) | null = null;
				if (P.guide) {
					while (gi < P.guide.length) {
						const g = P.guide[gi];
						if (polyLen(g) > 0.4 && freshShare(E, g, hw).share > 0.25) break;
						gi++;
					}
					const g = P.guide[gi];
					if (g) {
						const a = g[0],
							b = g[g.length - 1],
							u = sub(b, a),
							L = len(u) || 1;
						const un: Pt = [u[0] / L, u[1] / L],
							nn: Pt = [-un[1], un[0]];
						gm = (q) => {
							const v = sub(q[q.length - 1], q[0]),
								cs1 = dot2(v, un) / (len(v) || 1);
							if (Math.abs(cs1) < 0.9) return 0;
							const m = sub(mul(add(q[0], q[q.length - 1]), 0.5), a);
							if (Math.abs(dot2(m, nn)) > 0.6 * s) return 0;
							const t0 = dot2(sub(q[0], a), un),
								t1 = dot2(sub(q[q.length - 1], a), un);
							const ov = Math.min(L, Math.max(t0, t1)) - Math.max(0, Math.min(t0, t1));
							return ov <= 0.2 ? 0 : (cs1 > 0 ? 2 : 1) + ov / L;
						};
						const gs = new Map(cs.map((c) => [c, gm!(c.q)]));
						cs.sort((x, y) => gs.get(y)! - gs.get(x)! || x.key - y.key);
					}
				}
				const out: Pick[] = [];
				// the few that look cheapest; further down the list only while none of those can be reached
				for (const [ci, c] of cs.entries()) {
					if (ci >= 14 && (out.length || ci >= 200)) break;
					const rd = reach(c.q, R, true),
						r = rd ?? reach(c.q, R);
					if (!r) continue;
					const fr = freshRange(r.pts);
					if (!fr) continue;
					const got = (fr[1] - fr[0]) * freshShare(E, slice(r.pts, fr[0], fr[1]), hw).share;
					if (got < 0.3) continue;
					// and getting out again: with the pass plowed (trial marks), back up only as far as the
					// first spot it can spin on, or all the way out where there is none
					E.gen++;
					Ef.gen++;
					const pl = slice(r.pts, 0, fr[1]);
					stamp(E, pl, hw - 0.5 * E.cell, 1, true);
					stamp(Ef, pl, hw, 1, true);
					let back = fr[1] - fr[0];
					for (let d = 0; d <= fr[1] - fr[0]; d += 0.2)
						if (spinIn(pointAt(pl, fr[1] - d).p)) {
							back = d;
							break;
						}
					E.gen++;
					Ef.gen++;
					// keeping on with the pass beside the last one (the way a person would) is a little
					// favoured, so it doesn't leave slivers between passes in different directions
					const u = sub(c.q[c.q.length - 1], c.q[0]),
						par = lastU ? Math.abs(dot2(lastU, u) / (len(u) || 1)) : 0,
						side = par > 0.97 && len(sub(c.q[0], pose.p)) < 2.5 ? 1 : 0;
					// the features the learning weighs (FREE_W0 gives the hand-made rule)
					const pL = Math.max(0.1, polyLen(r.pts)),
						dA = Dat(r.pts[0]),
						dB = Dat(r.pts[r.pts.length - 1]),
						dM = Dat(pointAt(r.pts, pL / 2).p);
					const fin = (x: number) => (Number.isFinite(x) ? x : 0);
					const f = [
						Math.log((r.cost + fr[1] + back) / got),
						side,
						Math.log1p(r.cost),
						Math.log1p(back),
						Math.log1p(got),
						Math.min(1, (got * s) / Math.max(0.5, snow)),
						par,
						Math.min(3, fin(dM) / 10),
						Math.max(-1, Math.min(1, fin(dB - dA) / pL)),
						rd ? 1 : 0,
						...sliver(c.q)
					];
					let sc = 0;
					for (let i = 0; i < f.length; i++) sc += (Wt[i] ?? 0) * f[i];
					out.push({ c, r, eff: sc + Math.log1p(noise * rnd()), f });
				}
				out.sort((x, y) => x.eff - y.eff);
				if (gm) {
					const gs = new Map(out.map((o) => [o, gm!(o.c.q)]));
					const top = out.reduce((bi, o, i) => (gs.get(o)! > gs.get(out[bi])! ? i : bi), 0);
					if (gs.get(out[top])! > 0) out.unshift(...out.splice(top, 1));
				}
				offered = out.map((o) => o.f);
				return out.slice(0, k);
			};
			/** Strips: in each direction, the pass with snow nearest to where it is, and the next few beside it */
			const B = P.strip ?? 4;
			const strips = (): Pt[][][] => {
				syncPose();
				const live0 = pool.filter((q) => {
					const fr = freshRange(q);
					return fr && fr[1] - fr[0] >= 0.4;
				});
				const out: Pt[][][] = [];
				const dis = [...new Set(live0.map((q) => meta.get(q)!.di))];
				for (const di of dis) {
					const ls = live0.filter((q) => meta.get(q)!.di === di).sort((x, y) => meta.get(x)!.v - meta.get(y)!.v);
					const near = (q: Pt[]) => Math.min(len(sub(q[0], pose.p)), len(sub(q[1], pose.p)));
					const i0 = ls.reduce((bi, q, i) => (near(q) < near(ls[bi]) ? i : bi), 0);
					for (const sg of [1, -1]) {
						const st: Pt[][] = [];
						for (let i = i0; i >= 0 && i < ls.length && st.length < B; i += sg) st.push(ls[i]);
						if (st.length) out.push(st);
					}
				}
				return out;
			};
			/** run a strip, pass by pass, each from whichever end it gets to more cheaply; false if none could be */
			const runStrip = (st: Pt[][]): boolean => {
				let any = false;
				for (const q of st) {
					syncPose();
					const opts2 = [q, q.slice().reverse()].filter((x) => freshRange(x));
					let best: { q: Pt[]; r: NonNullable<ReturnType<typeof reach>> } | null = null;
					for (const x of opts2) {
						const r = reach(x, R, true) ?? reach(x, R);
						if (r && (!best || r.cost < best.r.cost)) best = { q: x, r };
					}
					if (!best) continue;
					take({ c: { q: best.q, fresh: 0, key: 0 }, r: best.r, eff: 0, f: [] });
					any = true;
				}
				return any;
			};
			const take = (pick: Pick, fork = forks) => {
				apply(pick.r.steps);
				for (const st of pick.r.steps) if (st.kind === 'pivot') spots.push(st.at!);
				for (let d = 0, L = polyLen(pick.r.pts); d <= L; d += 0.3) spots.push(pointAt(pick.r.pts, d).p);
				hopDrives.push(pick.r.pts);
				const plowed = plowFresh(pick.r.pts, 'Free pass', false, false, false);
				const u = sub(pick.c.q[pick.c.q.length - 1], pick.c.q[0]);
				lastU = mul(u, 1 / (len(u) || 1));
				lastPlow = plowed ? slice(pick.r.pts, 0, plowed.d1) : null;
				if ((fork || turnFirst) && lastPlow) {
					syncPose();
					forkPad(lastPlow);
					spots.push(...forkSpots.splice(0));
				}
				syncPose();
			};
			// Beam search: keep the few best part-made routes, each grown by its best next passes, judged
			// by the driving so far plus what the snow left will take at least.
			type Hist = FreeRecord['steps'][number];
			type Snap = { E: Int32Array; Ef: Int32Array; raw: Step[]; spots: Pt[]; hop: Pt[][]; lastPlow: Pt[] | null; lastU: Pt | null; pool: Pt[][]; cost: number; h: number; g: number[]; hist: Hist[] };
			const snap = (hist: Hist[] = []): Snap => {
				let cost = 0;
				for (const st of raw) cost += st.kind === 'pivot' ? QUARTER : polyLen(st.pts);
				// the snow left: its area, the length of its edge against cleared ground, how far it is
				// to the nearest pass still to plow, and how many there are
				let left0 = 0,
					edge = 0;
				const nx = E.nx;
				for (let k = 0; k < E.ins.length; k++)
					if (E.ins[k] && E.clr[k] < 0) {
						left0++;
						for (const k2 of [k - 1, k + 1, k - nx, k + nx]) if (k2 >= 0 && k2 < E.ins.length && E.ins[k2] && E.clr[k2] >= 0) edge++;
					}
				syncPose();
				let near = Infinity;
				for (const q of pool) near = Math.min(near, len(sub(q[0], pose.p)), len(sub(q[q.length - 1], pose.p)));
				const g = [(left0 * E.cell * E.cell) / s, edge * E.cell, Number.isFinite(near) ? near : 0, pool.length / 10, left0 ? 1 : 0];
				// what the snow left takes at least: by hand, plowing it at a pass width plus as much again
				// to get round (lanes take about twice the plowing); or the learned guess
				let h = 0;
				for (let i = 0; i < g.length; i++) h += (Vt[i] ?? 0) * g[i];
				return { E: E.clr.slice(), Ef: Ef.clr.slice(), raw: raw.slice(), spots: spots.slice(), hop: hopDrives.slice(), lastPlow, lastU, pool: pool.slice(), cost, h: Math.max(0, h), g, hist };
			};
			const restore = (x: Snap) => {
				E.clr.set(x.E);
				Ef.clr.set(x.Ef);
				raw.length = 0;
				raw.push(...x.raw);
				spots.length = 0;
				spots.push(...x.spots);
				hopDrives.length = 0;
				hopDrives.push(...x.hop);
				lastPlow = x.lastPlow;
				lastU = x.lastU;
				pool = x.pool.slice();
				navVer++;
				syncPose();
			};
			const W = P.guide ? 1 : (P.beam ?? (P.seed ? 1 : 4)),
				K = W > 1 ? 3 : 1;
			const f = (x: Snap) => x.cost + x.h;
			let done: Snap[] = [];
			let beam: Snap[] = [];
			const stops: Hist[] = [];
			// stage 1 (two-stage mode): spin zones one at a time, in the order the model ranks them, each
			// carved forward. Each count of zones (none first, then one, two ...) is plowed out in stage 2,
			// and the cheapest finished route wins: a zone pays only through the passes it saves later.
			let prefix: Snap | null = snap();
			const made: Pt[] = [];
			let bestAll: Snap | null = null,
				bestStops = 0;
			for (let nz = 0; prefix && nz <= (P.zones && zoneSpots.length ? (P.maxZones ?? 4) : 0); nz++) {
			if (nz > 0) {
				restore(prefix);
				const zo = zoneOptions(made, 99);
				const cand = offered;
				let next: Snap | null = null;
				for (const o of zo) {
					if (!o.Z) continue;
					if (!carveZone(o.Z)) {
						restore(prefix);
						zoneSpots.splice(zoneSpots.indexOf(o.Z), 1);
						continue;
					}
					made.push(o.Z);
					next = snap(P.record ? [...prefix.hist, { cand, pick: cand.indexOf(o.f), state: prefix.g, costAt: prefix.cost }] : prefix.hist);
					// the start before this one, had it stopped there: "no more zones"
					stops.push({ cand, pick: cand.findIndex((x) => x[FREE_NW + 5] === 1), state: prefix.g, costAt: prefix.cost });
					break;
				}
				prefix = next;
				if (!prefix) break;
			}
			const stops0 = stops.length;
			const st = prefix;
			beam = [st];
			done = [];
			/** a finished route: the snow it couldn't get to counts at eight times what plowing it would
			 *  take, not at the guess of the work left, so a route never wins by giving up early */
			const finish = (x: Snap) => {
				x.h = 8 * x.g[0];
				done.push(x);
			};
			for (let guard = 0; guard < 2000 && beam.length; guard++) {
				const next: Snap[] = [];
				for (const b of beam) {
					restore(b);
					if (P.strip) {
						// only the strips whose first pass is among the best next passes from here
						const firsts = options(4);
						const sts: Pt[][][] = [];
						for (const o of firsts) {
							const p0 = pool.find((x) => (x[0] === o.c.q[0] && x[1] === o.c.q[1]) || (x[0] === o.c.q[1] && x[1] === o.c.q[0]));
							if (!p0) continue;
							const m0 = meta.get(p0)!;
							const same = pool.filter((x) => meta.get(x)!.di === m0.di && freshRange(x));
							for (const sg of [1, -1]) {
								const side = same.filter((x) => sg * (meta.get(x)!.v - m0.v) > 0.05).sort((a, b) => sg * (meta.get(a)!.v - meta.get(b)!.v));
								// the passes right beside it, one after another (no gaps)
								const st: Pt[][] = [o.c.q];
								let v = m0.v;
								for (const x of side) {
									if (st.length >= B || Math.abs(meta.get(x)!.v - v) > s * 1.5) break;
									st.push(x);
									v = meta.get(x)!.v;
								}
								sts.push(st);
							}
						}
						let n = 0;
						for (const st of sts) {
							restore(b);
							if (!runStrip(st)) continue;
							next.push(snap());
							n++;
						}
						if (!n) finish(b);
						continue;
					}
					const opts = options(K);
					// nothing more it can get to: a finished route
					if (!opts.length) {
						finish(b);
						continue;
					}
					// each move two ways where it ends with snow both sides: backing out, or a trident turn
					// (the last input says which)
					const cand = P.tridents ? [...offered.map((x) => [...x, 0]), ...offered.map((x) => [...x, 1])] : offered;
					for (const o of opts)
						for (const fk of P.tridents ? [0, 1] : [forks ? 1 : 0]) {
							restore(b);
							const n0 = raw.length;
							take(o, !!fk);
							if (fk && P.tridents && !raw.slice(n0).some((st) => st.label === 'Trident prong')) continue;
							const i = offered.indexOf(o.f) + (P.tridents ? fk * offered.length : 0);
							next.push(snap(P.record ? [...b.hist, { cand, pick: i, state: b.g, costAt: b.cost }] : b.hist));
						}
				}
				next.sort((x, y) => f(x) - f(y));
				// no point going on with routes already worse than a finished one
				const cut = done.length ? Math.min(...done.map(f)) : Infinity;
				beam = next.filter((x) => f(x) < cut).slice(0, W);
			}
			const best0 = (done.length ? done : beam).reduce((x, y) => (f(y) < f(x) ? y : x));
			if (!bestAll || f(best0) < f(bestAll)) {
				bestAll = best0;
				bestStops = stops0;
			}
			}
			const best = bestAll!;
			restore(best);
			// where it stopped making zones (if a later count was tried): a choice to learn too
			const stopRec = stops[bestStops];
			P.record?.({ steps: stopRec && stopRec.pick >= 0 ? [...best.hist, stopRec] : best.hist, cost: f(best) });
		}

		if (unmade) warnings.push(`${unmade} of the planned spin zones and corridor passes can't be made with these curves, so the lanes there run on to the edge and back out.`);
		if (freeMode) freeLoop();
		for (;;) {
		runLoop(todo, fellBack);
		if (!todo.length || fellBack || guard <= 0) break;
		// a corridor it can't get to: run the lanes on through where it would have been, out to the
		// edge, and back out of them along their own track
		// (only the lanes it couldn't get to, not the ones already done between the corridors)
		fellBack = true;
		const stuckLanes = new Set(todo.map((x) => /^Lane (\d+)$/.exec(x.label)?.[1]).filter((v): v is string => !!v).map(Number));
		// and the others only where a real stretch of snow is still left on them
		const snowy = (pts: Pt[]) => {
			let n = 0;
			for (let d = 0, L = polyLen(pts); d <= L; d += 0.2) {
				const { p, h } = pointAt(pts, d),
					nn = left(dir(h));
				let k = 0;
				for (const o of [-hw * 0.6, 0, hw * 0.6]) {
					const c = cellAt(E, add(p, mul(nn, o)));
					if (c >= 0 && E.ins[c] && !isClear(E, c)) k++;
				}
				if (k >= 2) n++;
			}
			return n * 0.2;
		};
		for (const [i, pts] of cp.full.entries())
			if (stuckLanes.has(i + 1) || snowy(pts) >= 1) todo.push({ pts, label: `Lane ${i + 1} out to the edge`, stage: 1, tint: trident ? undefined : 'red' });
		}
		if (stuck) warnings.push(`${stuck} of the planned drives can't be reached over cleared ground without spinning on snow, so they are left out.`);
		// back to the turning pad over cleared ground: the tree of spines doesn't know where it is
		syncPose();
		// (no turning pad: onto the drive in, facing in, wherever along it it can get to)
		if (hubD < 0 && entrySpine) {
			for (let d = entrySpine.len; d >= 0; d -= 0.25) {
				const q = pointAt(entrySpine.pts, d);
				const nv = navPlan(q.p, q.h, 25);
				if (!nv) continue;
				apply(nv.steps);
				curNode = entrySpine;
				curD = d;
				break;
			}
		}
		if (hubD >= 0 && len(sub(pose.p, hub)) > 0.05) {
			const nv = navPlan(hub, h0, 25);
			if (nv) apply(nv.steps);
			else warnings.push(`It can't find a way back to the turning pad over cleared ground from where it ends.`);
			curNode = entrySpine;
			curD = hubD;
		}
		goHome();
	}

	if (dock) move('transit', [dock, entry], 'Drive in from the dock');
	if (engine) {
		const t = P.engineTry ?? { dirs: [P.laneDir ?? h0], neat: 1, stop: 0.8, regular: 0, edgeFirst: 0, far: 0, extra: 0 };
		const r = runEngine({
			outer: A.outer,
			holes: A.holes,
			entry,
			h0,
			width: P.width,
			pass: s,
			margin: P.margin,
			machineLen: P.machineLen,
			machineWid: P.machineWid,
			back: BACK,
			fanRadius: Math.max(0.6, P.fanRadius ?? 0.9),
			maxBack: 6,
			stuck: stuckAt,
			stuckR: halfFoot + STUCK_R,
			throwDist: Dat,
			...t
		});
		raw.push(...r.steps);
		// (the older patterns' advice about spines and turning pads doesn't apply)
		for (let i = warnings.length - 1; i >= 0; i--) if (warnings[i].startsWith('There is no room to spin near the entry')) warnings.splice(i, 1);
		if (r.hub) {
			hub = r.hub;
			hubD = 0;
			endsAtHub = true;
		} else warnings.push('There is no room to turn anywhere near where the pathway comes in, so the engine has no safe first move. Aim the pathway at more open ground.');
	} else if (ideal) idealRun();
	else if (corners) {
		// the drive in and the turning pad: part of getting out to the first spin zone
		const n0 = raw.length;
		// (Trident turns: the drive in is plowed and left for the trident at its end, not backed out of)
		const es = entrySpine as PNode | null;
		for (const nd of order) {
			if (noPad && nd === es) {
				plowFresh(nd.pts, nd.label, false, false, false);
				curNode = nd;
				curD = nd.len;
			} else pass(nd, false);
		}
		if (!trident && !freeMode) for (let i = n0; i < raw.length; i++) if (raw[i].kind === 'plow') raw[i].tint = 'green';
		// Trident turns: a trident at the end of the drive in, to turn there instead of backing out
		if (noPad && entrySpine) {
			syncPose();
			const last = raw[raw.length - 1];
			if (last && last.kind === 'plow') {
				lastPlow = last.pts;
				forkPad(last.pts, true);
				syncPose();
			}
		}
		cornersRun();
	} else if (lanesMode) {
		// a pass whose spin spot isn't cleared yet waits until it is
		const ready = (nd: PNode) => nd.entry !== 'spin' || !nd.parent || spinIn(pointAt(nd.parent.pts, nd.attachD).p);
		const left0 = order.slice(),
			waited = new Set<PNode>();
		// Among passes about as far from a throw line as the farthest one left (within 2.5 m), take the
		// one that starts nearest, so neighbouring lanes go one after another, back and forth.
		while (left0.length) {
			const ok = left0.filter((nd) => (deps.get(nd) ?? []).every((x) => !left0.includes(x)) && ready(nd));
			let pick = left0[0];
			if (!ok.length) {
				// nothing can start on cleared ground: put one that waits for a spin spot to the back, once
				const w = left0.find((nd) => !waited.has(nd) && (deps.get(nd) ?? []).every((x) => !left0.includes(x)));
				if (w) {
					waited.add(w);
					left0.splice(left0.indexOf(w), 1);
					left0.push(w);
					continue;
				}
			}
			if (ok.length) {
				syncPose();
				const top = Math.max(...ok.map((nd) => dOf.get(nd)!));
				const near = (nd: PNode) => {
					const a = nd.parent ? pointAt(nd.parent.pts, nd.attachD).p : nd.pts[0];
					const b = nd.kind === 'lane' && nd.pts.length === 2 ? nd.pts[1] : a;
					return Math.min(len(sub(a, pose.p)), len(sub(b, pose.p)));
				};
				// two-step: once the spin zones are cleared, simply the nearest lane next, either way round
				const spread = twoStep && top < 1e9 ? Infinity : 2.5;
				// and a stub behind a zone only while it's right there, so the lanes go back and forth
				const cost = (nd: PNode) => {
					const d = near(nd);
					return twoStep && nd.label === STUB && d > 0.3 ? d + 1 : d;
				};
				pick = ok.filter((nd) => dOf.get(nd)! >= top - spread).reduce((x, y) => (cost(y) < cost(x) ? y : x));
				// Snow on the way: if getting to that pass is a long drive and a lane starting right here
				// heads toward it and ends where it can legally spin, plow that lane on the way instead of
				// driving over cleared ground.
				// (only where it has room to spin right here, so it doesn't back out of a spot it just made)
				const roomHere = (() => {
					for (let e = 0; e <= 3; e += 0.2) if (spinIn(add(pose.p, mul(dir(pose.h), -e)))) return true;
					return false;
				})();
				if (roomHere && near(pick) > 3) {
					const ends = (nd: PNode): [Pt, Pt] => [nd.parent ? pointAt(nd.parent.pts, nd.attachD).p : nd.pts[0], nd.kind === 'lane' && nd.pts.length === 2 ? nd.pts[1] : nd.pts[nd.pts.length - 1]];
					const [ta, tb] = ends(pick),
						// a straight lane can be plowed from either end; anything else starts where it branches off
						T = pick.kind === 'lane' && pick.pts.length === 2 && len(sub(tb, pose.p)) < len(sub(ta, pose.p)) ? tb : ta,
						dT = len(sub(T, pose.p));
					let way: PNode | null = null,
						wayD = Infinity;
					for (const nd of ok) {
						if (nd === pick || nd.kind !== 'lane' || nd.pts.length !== 2 || near(nd) > (turnFirst ? 3 : 1.5) || !freshRange(nd.pts)) continue;
						const [a, b] = ends(nd),
							far = len(sub(a, pose.p)) > len(sub(b, pose.p)) ? a : b,
							dF = len(sub(far, T));
						// a spin spot at the far end, or just short of it on the lane
						const u = mul(sub(far, a === far ? b : a), 1 / Math.max(1e-9, len(sub(a, b))));
						let spinEnd = false;
						for (let e = 0; e <= 2 && !spinEnd; e += 0.2) spinEnd = spinIn(sub(far, mul(u, e)));
						// and it really heads that way, not off to the side
						const toT = sub(T, pose.p),
							along = (u[0] * toT[0] + u[1] * toT[1]) / Math.max(1e-9, dT);
						// heading toward it, or at least ending no farther from it than here: plowing a lane
						// forward from a spot it can turn on beats backing out over cleared ground
						// Keith's rule: any lane right here that ends no farther from where it's going is plowed on
						// the way, rather than driving there over cleared ground
						if (spinEnd && (turnFirst ? along > 0.3 && dF < dT - 0.5 : along > 0.85 && dF < dT - 2) && dF < wayD) {
							way = nd;
							wayD = dF;
						}
					}
					if (way) pick = way;
				}
			}
			left0.splice(left0.indexOf(pick), 1);
			const n0 = raw.length;
			pass(pick, false);
			if (dOf.get(pick)! >= 1e9 || pick.kind === 'pad') for (let i = n0; i < raw.length; i++) if (raw[i].kind === 'plow') raw[i].zone = true;
		}
	} else {
		// Among passes about as far from a throw line as the farthest one left, take the one the
		// machine gets to with the least driving along plowed passes, so it backs up only as far as
		// it needs to before branching off again.
		const left1 = order.slice();
		const treeDist = (nd: PNode) => {
			const a = chain(curNode),
				b = chain(nd.parent);
			let c = 0;
			while (c < a.length && c < b.length && a[c] === b[c]) c++;
			let d = 0;
			for (let i = a.length - 1; i >= c; i--) d += i === a.length - 1 ? curD : a[i + 1].attachD;
			if (c > 0) {
				const from = c === a.length ? curD : a[c].attachD,
					to = c === b.length ? nd.attachD : b[c].attachD;
				d += Math.abs(to - from);
			}
			for (let i = c; i < b.length; i++) d += i === b.length - 1 ? nd.attachD : b[i + 1].attachD;
			return d;
		};
		while (left1.length) {
			const ok = left1.filter((nd) => (deps.get(nd) ?? []).every((x) => !left1.includes(x)));
			if (!ok.length) {
				pass(left1.shift()!, false);
				continue;
			}
			const top = Math.max(...ok.map((nd) => dOf.get(nd)!));
			const pick = ok.filter((nd) => dOf.get(nd)! >= top - 2.5).reduce((x, y) => (treeDist(y) < treeDist(x) ? y : x));
			left1.splice(left1.indexOf(pick), 1);
			pass(pick, false);
		}
	}
	if (!ideal) runLaps();
	if (!ringMode && !engine) goHome();
	dockIn();
	flush();
	simulate(0);

	// ----- second passes: re-plow cleared ground that got snow thrown back on it, far ones first -----
	let secondPasses = 0;
	const cellsOf = new Map<object, number[]>();
	const swept = (nd: { pts: Pt[] }) => {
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
	for (let round = 0; ideal && !ringMode && !rake && !engine && round < 3; round++) {
		// ideal reference: plow again any lane with snow thrown back onto it
		const lanes = seq.filter((st) => st.kind === 'plow' && st.pts.length === 2);
		const redo = lanes.filter((st) => swept(st).reduce((s0, k) => s0 + snow[k], 0) >= minRedo);
		if (!redo.length) break;
		const start = seq.length;
		if (dock) move('transit', [dock, entry], 'Drive in from the dock');
		idealRun(redo.map((st) => st.pts));
		dockIn();
		flush();
		simulate(start);
		secondPasses += redo.length;
	}
	for (let round = 0; !ideal && round < 3; round++) {
		const redo = order.filter((nd) => swept(nd).reduce((s0, k) => s0 + snow[k], 0) >= minRedo);
		if (!redo.length) break;
		// far from the throw line first again; parents keep their place before children
		redo.sort((x, y) => dOf.get(y)! - dOf.get(x)!);
		const start = seq.length;
		if (dock) move('transit', [dock, entry], 'Drive in from the dock');
		for (const nd of redo) pass(nd, true);
		goHome();
		dockIn();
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
		// the way round that keeps the body off snow, if the shorter way doesn't
		const way = spinWay(G, st.at!, st.from ?? st.heading!, st.heading!, BACK, P.machineLen - BACK, P.machineWid / 2, idx);
		if (way) st.way = way;
		// safe when the whole circle is cleared, or the body's sweep that way is
		st.ok = (spinOK(G, st.at!, halfFoot - G.cell, idx, SLIVER) || !!way) && !nearStuck(st.at!);
		if (!st.ok) badSpin++;
	});
	if (skipped) warnings.push(`${skipped} short lanes are left out because the machine can't turn into them without spinning on snow.`);
	if (ideal && !ringMode && !rake && !engine) warnings.push(`Ideal reference: it spins and backs up anywhere, as if it never got stuck. ${badSpin} of its spins are on snow (orange), where the real machine might get stuck.`);
	else if (badSpin) warnings.push(`${badSpin} spins happen where the ground isn't fully cleared yet (red circles).`);

	const plowN = seq.filter((x) => x.kind === 'plow').length;
	const badThrow = seq.filter((x) => x.badThrow).length;
	if (!throwSet.size) warnings.push('No throw lines are marked, so snow is thrown toward the nearest edge. Mark throw edges to steer it.');
	if (snowWrong / total > 0.01) warnings.push(`${Math.round((100 * snowWrong) / total)}% of the snow goes over an edge that isn't a throw line or into a no-go zone (red ticks). Usually the throw is longer than the gap to that edge.`);
	if (snowLeft / total > 0.02) warnings.push(`${Math.round((100 * snowLeft) / total)}% of the snow is still on the ground at the end, mostly thrown back onto cleared ground.`);

	let plowD = 0,
		revD = 0,
		trD = 0,
		piv = 0,
		turns = 0;
	for (const st of seq) {
		if (st.kind === 'pivot') {
			piv++;
			turns += Math.abs(wrap(st.heading! - (st.from ?? st.heading!))) / (Math.PI / 2);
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

	// no turning pad (Trident turns): by the end, the first spot along the drive in with room to spin
	// serves as one, for the way on to the next area
	if (hubD < 0 && noPad && entrySpine) {
		const es = entrySpine as PNode;
		for (let d = halfFoot; d <= es.len; d += 0.1) {
			const q = pointAt(es.pts, d).p;
			if (spinOK(G, q, halfFoot + 0.5 * G.cell)) {
				hub = q;
				hubD = d;
				break;
			}
		}
	}
	return {
		steps: seq,
		grid: G,
		entry,
		h0,
		hub: hubD >= 0 ? hub : null,
		hubD,
		endsAtHub,
		ringOrder: ringMode ? ringOrderOut : undefined,
		ringSegs: ringMode ? ringSegsOut : undefined,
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
			secondPasses,
			turns,
			replowD
		}
	};
}

