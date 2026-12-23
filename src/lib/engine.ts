// The path engine: builds a path one move at a time from Keith's rules. A move is tried out on a copy
// of the ground first and is only added when all of it keeps to the rules, including the way out of the
// spot it ends in. So it never has to be repaired afterwards: where one move breaks a rule, it takes
// the next best one instead. It goes on until no move that keeps to the rules clears more snow.
//
// A move: over cleared ground to a spot with room to spin, turn, plow forward, and get to room to spin
// again: further ahead, a little back along its own track, or by carving a small turning space there.
//
// The finished run is still checked by verify.ts, which shares no code with this file.

import type { Pt, Step } from './planner';

export interface EngineInput {
	outer: Pt[];
	holes: Pt[][];
	/** where the front of the machine comes in, and which way it faces */
	entry: Pt;
	h0: number;
	/** clearing width and distance between passes (m) */
	width: number;
	pass: number;
	/** how far passes stay from the edges (m) */
	margin: number;
	machineLen: number;
	machineWid: number;
	/** from the blower's front to the middle of the tracks */
	back: number;
	/** how tightly the prongs of a turning space curve (m) */
	fanRadius: number;
	/** farthest it may back up in one go (m) */
	maxBack: number;
	/** places where the real machine got stuck, and how far spins stay from them */
	stuck: Pt[];
	stuckR: number;
	/** directions for the passes across the middle, besides the ones along the edges */
	dirs: number[];
	/** what stopping and setting off again counts as, on top of the driving (m): more makes for longer passes */
	stop: number;
	/** after the first plan: how many moves it may try in going back to earlier ones and on another way */
	extra: number;
	/** how strongly it prefers snow further from a throw line (0: not at all), and that distance */
	far: number;
	throwDist: (p: Pt) => number;
	/** how much more a move along an edge is worth: a cleared band round the edge has room to turn */
	edgeFirst: number;
	/** how much a move is worth for leaving the snow in one piece with short sides, in cells per cell of
	 *  side (0: not at all): it plows along what is cleared already and leaves no strips behind */
	neat: number;
	/** how much longer a pass off the regular lines counts as (0: no longer): they are there to open up room,
	 *  and make for a tangle where rows would do */
	regular: number;
}

export interface EngineResult {
	steps: Step[];
	/** where it ends: the middle of the tracks, with room to spin and a clear straight way to the entry */
	hub: Pt | null;
	/** share of the area cleared */
	coverage: number;
	/** metres driven, a quarter turn counted as 3 ft */
	cost: number;
}

const CELL = 0.1;
const SPIN_COST = 0.9144;
/** what a square metre left uncleared counts as, in metres of driving: a bit more than the last ones cost */
export const LEFT_COST = 20;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const dirOf = (h: number): Pt => [Math.cos(h), Math.sin(h)];
const at = (p: Pt, h: number, d: number): Pt => [p[0] + Math.cos(h) * d, p[1] + Math.sin(h) * d];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const lengthOf = (pts: Pt[]) => pts.reduce((m, p, i) => (i ? m + dist(p, pts[i - 1]) : 0), 0);
const turnCost = (a: number) => (Math.abs(wrap(a)) / (Math.PI / 2)) * SPIN_COST;

function inRing(p: Pt, r: Pt[]) {
	let c = false;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
		const a = r[i],
			b = r[j];
		if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
	}
	return c;
}

/** the machine: the middle of its tracks and which way it faces */
interface Pose {
	c: Pt;
	h: number;
}
/** the way out of the end of a pass, to a spot with room to spin */
interface Exit {
	steps: Step[];
	pose: Pose;
	cost: number;
	/** what its prongs clear */
	stamps: number[];
}
interface Line {
	p: Pt;
	h: number;
	edge: boolean;
	/** not one of the regular lines: only to open up room */
	free?: boolean;
}
interface Move {
	line: Line;
	start: Pose;
	/** the curve from the start onto the line, front points (empty: it starts on the line) */
	join: Pt[];
	joinCost: number;
	/** the straight part, front points: over cleared ground from, plowing from, to */
	a: Pt;
	s: Pt;
	e: Pt;
	exit: Exit;
	cells: number[];
	fresh: number;
	cost: number;
	score: number;
}

export function runEngine(I: EngineInput): EngineResult {
	const hw = I.width / 2,
		BACK = I.back,
		rear = I.machineLen - BACK,
		side = I.machineWid / 2,
		// the machine's own turning circle, and a little for the grid
		spinR = Math.hypot(Math.max(BACK, rear), side) + 0.02,
		rings = [I.outer, ...I.holes].filter((r) => r.length >= 3);

	// ----- the ground: 0 snow, 1 cleared, 2 outside the area -----
	const xs = I.outer.map((p) => p[0]),
		ys = I.outer.map((p) => p[1]);
	const x0 = Math.min(...xs) - 1.5,
		y0 = Math.min(...ys) - 1.5,
		nx = Math.ceil((Math.max(...xs) + 1.5 - x0) / CELL),
		ny = Math.ceil((Math.max(...ys) + 1.5 - y0) / CELL),
		N = nx * ny;
	const G = new Uint8Array(N);
	const ctr = (k: number): Pt => [x0 + ((k % nx) + 0.5) * CELL, y0 + (Math.floor(k / nx) + 0.5) * CELL];
	const cellAt = (x: number, y: number) => {
		const i = Math.floor((x - x0) / CELL),
			j = Math.floor((y - y0) / CELL);
		return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i;
	};
	const insideP = (p: Pt) => inRing(p, I.outer) && !I.holes.some((h) => inRing(p, h));
	let nIn = 0;
	for (let k = 0; k < N; k++) {
		if (insideP(ctr(k))) nIn++;
		else G[k] = 2;
	}
	const isOut = (x: number, y: number) => {
		const k = cellAt(x, y);
		return k < 0 || G[k] === 2;
	};
	const underIn = new Uint32Array(N);
	let underId = 0;
	/** snow cells under the blade along a line of front points (not marked) */
	const under = (pts: Pt[], half: number) => {
		const out: number[] = [],
			id = ++underId;
		for (let q = 1; q < pts.length; q++) {
			const a = pts[q - 1],
				b = pts[q],
				L = dist(a, b);
			if (L < 1e-9) continue;
			const ux = (b[0] - a[0]) / L,
				uy = (b[1] - a[1]) / L;
			const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - half - x0) / CELL)),
				i1 = Math.min(nx - 1, Math.floor((Math.max(a[0], b[0]) + half - x0) / CELL)),
				j0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - half - y0) / CELL)),
				j1 = Math.min(ny - 1, Math.floor((Math.max(a[1], b[1]) + half - y0) / CELL));
			for (let j = j0; j <= j1; j++) {
				const dy = y0 + (j + 0.5) * CELL - a[1];
				// only the cells of this row near the line
				let lo = i0,
					hi = i1;
				if (Math.abs(uy) > 0.05) {
					const m = a[0] + (dy * ux) / uy,
						w = half / Math.abs(uy) + CELL;
					lo = Math.max(lo, Math.floor((m - w - x0) / CELL));
					hi = Math.min(hi, Math.floor((m + w - x0) / CELL));
				}
				for (let i = lo; i <= hi; i++) {
					const k = j * nx + i;
					if (G[k] !== 0) continue;
					const dx = x0 + (i + 0.5) * CELL - a[0],
						t = dx * ux + dy * uy,
						v = -dx * uy + dy * ux;
					if (t >= -0.03 && t <= L + 0.03 && Math.abs(v) <= half + 1e-6 && underIn[k] !== id) {
						underIn[k] = id;
						out.push(k);
					}
				}
			}
		}
		return out;
	};

	// ----- room to spin: how far every spot is from snow or the edge -----
	const D = new Float32Array(N);
	const f = new Float64Array(Math.max(nx, ny)),
		dd = new Float64Array(Math.max(nx, ny)),
		vv = new Int32Array(Math.max(nx, ny)),
		zz = new Float64Array(Math.max(nx, ny) + 1);
	const line1 = (n: number) => {
		let k = 0;
		vv[0] = 0;
		zz[0] = -1e20;
		zz[1] = 1e20;
		for (let q = 1; q < n; q++) {
			let s = (f[q] + q * q - (f[vv[k]] + vv[k] * vv[k])) / (2 * q - 2 * vv[k]);
			while (s <= zz[k]) {
				k--;
				s = (f[q] + q * q - (f[vv[k]] + vv[k] * vv[k])) / (2 * q - 2 * vv[k]);
			}
			k++;
			vv[k] = q;
			zz[k] = s;
			zz[k + 1] = 1e20;
		}
		k = 0;
		for (let q = 0; q < n; q++) {
			while (zz[k + 1] < q) k++;
			dd[q] = (q - vv[k]) * (q - vv[k]) + f[vv[k]];
		}
	};
	const edt = () => {
		for (let i = 0; i < nx; i++) {
			for (let j = 0; j < ny; j++) f[j] = G[j * nx + i] === 1 ? 1e9 : 0;
			line1(ny);
			for (let j = 0; j < ny; j++) D[j * nx + i] = dd[j];
		}
		for (let j = 0; j < ny; j++) {
			for (let i = 0; i < nx; i++) f[i] = D[j * nx + i];
			line1(nx);
			for (let i = 0; i < nx; i++) D[j * nx + i] = Math.sqrt(dd[i]) * CELL;
		}
	};
	// ground a move is about to clear, for looking ahead: `extra` counts it as cleared already
	const exIn = new Uint32Array(N);
	let exId = 0;
	const lookAhead = (ks: number[]) => {
		exId++;
		for (const k of ks) exIn[k] = exId;
	};
	const nearStuck = (c: Pt) => I.stuck.some((q) => dist(q, c) < I.stuckR);
	// on the grid every spot is a cell's middle, so the circle is a hair larger for the rounding
	const roomCell = (k: number) => k >= 0 && D[k] >= spinR && (!I.stuck.length || !nearStuck(ctr(k)));
	/** the cells of the machine's turning circle, as offsets, from the middle of a cell */
	const rc = Math.ceil((spinR + 0.08) / CELL) + 1;
	/** room to spin round c, with `extra` cleared as well */
	const roomAt = (c: Pt, extra = false) => {
		const ci = Math.floor((c[0] - x0) / CELL),
			cj = Math.floor((c[1] - y0) / CELL);
		for (let j = cj - rc; j <= cj + rc; j++)
			for (let i = ci - rc; i <= ci + rc; i++) {
				const dx = x0 + (i + 0.5) * CELL - c[0],
					dy = y0 + (j + 0.5) * CELL - c[1];
				if (dx * dx + dy * dy > spinR * spinR) continue;
				if (i < 0 || j < 0 || i >= nx || j >= ny) return false;
				const k = j * nx + i;
				if (G[k] === 2 || (G[k] === 0 && !(extra && exIn[k] === exId))) return false;
			}
		return !I.stuck.length || !nearStuck(c);
	};
	/** the body (the blower as wide as it is, the tracks behind it narrower) over cleared ground only */
	const bodyAt: [number, number][] = [[BACK, side - 0.03], [BACK, 0.03 - side], [-rear, side - 0.08], [-rear, 0.08 - side]];
	// (the corners first: most misses show there)
	for (let a = -rear; a <= BACK + 1e-9; a += CELL * 0.8) {
		const w = a > BACK - 0.4 ? side - 0.03 : side - 0.08;
		for (let b = -w; b <= w + 1e-9; b += w / 4) bodyAt.push([a, b]);
	}
	const bodyF = Float64Array.from(bodyAt.flat());
	const bodyClear = (c: Pt, h: number, extra = false) => {
		const ux = Math.cos(h) / CELL,
			uy = Math.sin(h) / CELL,
			cx = (c[0] - x0) / CELL,
			cy = (c[1] - y0) / CELL;
		for (let q = 0; q < bodyF.length; q += 2) {
			const a = bodyF[q],
				b = bodyF[q + 1],
				i = Math.floor(cx + ux * a - uy * b),
				j = Math.floor(cy + uy * a + ux * b);
			if (i < 0 || j < 0 || i >= nx || j >= ny) return false;
			const k = j * nx + i;
			if (G[k] === 2 || (G[k] === 0 && !(extra && exIn[k] === exId))) return false;
		}
		return true;
	};

	// ----- over cleared ground: the middle of the tracks stays where it could spin -----
	const nav = new Float32Array(N),
		from = new Int32Array(N);
	const heapK: number[] = [],
		heapC: number[] = [];
	const hpush = (c: number, k: number) => {
		let i = heapC.length;
		heapC.push(c);
		heapK.push(k);
		while (i > 0) {
			const p = (i - 1) >> 1;
			if (heapC[p] <= c) break;
			heapC[i] = heapC[p];
			heapK[i] = heapK[p];
			i = p;
		}
		heapC[i] = c;
		heapK[i] = k;
	};
	const hpop = () => {
		const k = heapK[0],
			c = heapC.pop()!,
			kk = heapK.pop()!,
			n = heapC.length;
		if (n) {
			let i = 0;
			for (;;) {
				let j = 2 * i + 1;
				if (j >= n) break;
				if (j + 1 < n && heapC[j + 1] < heapC[j]) j++;
				if (heapC[j] >= c) break;
				heapC[i] = heapC[j];
				heapK[i] = heapK[j];
				i = j;
			}
			heapC[i] = c;
			heapK[i] = kk;
		}
		return k;
	};
	const roomLine = (a: Pt, b: Pt) => {
		const n = Math.max(1, Math.ceil(dist(a, b) / (CELL * 0.7)));
		for (let i = 0; i <= n; i++) if (!roomAt([a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n])) return false;
		return true;
	};
	const navigate = (c: Pt) => {
		nav.fill(Infinity);
		heapK.length = heapC.length = 0;
		const k0 = cellAt(c[0], c[1]);
		nav[k0] = 0;
		from[k0] = -1;
		hpush(0, k0);
		// (it may stand between the grid's spots: the ones right by it)
		for (let k = 0, r = 3, i0 = k0 % nx, j0 = Math.floor(k0 / nx); k < (2 * r + 1) ** 2; k++) {
			const i = i0 - r + (k % (2 * r + 1)),
				j = j0 - r + Math.floor(k / (2 * r + 1));
			if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
			const q = j * nx + i;
			if (q === k0 || !roomCell(q)) continue;
			const p = ctr(q),
				d = dist(c, p);
			if (d < nav[q] && roomLine(c, p)) {
				nav[q] = d;
				from[q] = k0;
				hpush(d, q);
			}
		}
		while (heapC.length) {
			const d = heapC[0],
				k = hpop();
			if (d > nav[k] + 1e-6) continue;
			const i = k % nx,
				j = (k - i) / nx;
			for (let dj = -1; dj <= 1; dj++)
				for (let di = -1; di <= 1; di++) {
					if ((!di && !dj) || i + di < 0 || j + dj < 0 || i + di >= nx || j + dj >= ny) continue;
					const q = k + dj * nx + di;
					if (!roomCell(q)) continue;
					const n = d + (di && dj ? 1.4142 : 1) * CELL;
					if (n < nav[q] - 1e-6) {
						nav[q] = n;
						from[q] = k;
						hpush(n, q);
					}
				}
		}
	};
	/** the way to b as few straight stretches as it can (from the last navigate), or null */
	const wayTo = (a: Pt, b: Pt): Pt[] | null => {
		if (dist(a, b) < 0.03) return [a];
		if (roomLine(a, b)) return [a, b];
		let k = cellAt(b[0], b[1]);
		if (nav[k] === Infinity) return null;
		const pts: Pt[] = [b];
		while ((k = from[k]) >= 0 && from[k] >= 0) pts.push(ctr(k));
		pts.push(a);
		pts.reverse();
		const out = [a];
		let i = 0;
		while (i < pts.length - 1) {
			let j = pts.length - 1;
			while (j > i + 1 && !roomLine(pts[i], pts[j])) j = j - i > 12 ? i + Math.floor((j - i) * 0.8) : j - 1;
			out.push(pts[j]);
			i = j;
		}
		return out;
	};

	// ----- steps -----
	const steps: Step[] = [];
	let total = 0;
	const spin = (c: Pt, h: number, label: string): Step => ({ kind: 'pivot', pts: [], at: c, heading: h, label, centred: true });
	/** an arc of the machine: the middle of the tracks on radius r, sg 1 left, -1 right; front points */
	const arcFrom = (p: Pose, r: number, sg: number, th: number): { pts: Pt[]; end: Pose } => {
		const O: Pt = [p.c[0] - Math.sin(p.h) * sg * r, p.c[1] + Math.cos(p.h) * sg * r];
		const pts: Pt[] = [];
		const n = Math.max(1, Math.ceil(th / 0.08));
		let end = p;
		for (let i = 0; i <= n; i++) {
			const h = p.h + (sg * th * i) / n;
			end = { c: [O[0] + Math.sin(h) * sg * r, O[1] - Math.cos(h) * sg * r], h };
			pts.push(at(end.c, h, BACK));
		}
		return { pts, end };
	};
	/** forwards on a curve over cleared ground until there is room to spin */
	const curveOff = (p: Pose, extra: boolean): { pts: Pt[]; end: Pose; cost: number } | null => {
		let best: { pts: Pt[]; end: Pose; cost: number } | null = null;
		for (const r of [0.6, 0.9, 1.4, 2.5])
			for (const sg of [1, -1])
				for (let th = 0.1; th <= 2; th += 0.1) {
					if (best && r * th >= best.cost) break;
					const a = arcFrom(p, r, sg, th);
					if (!bodyClear(a.end.c, a.end.h, extra)) break;
					if (roomAt(a.end.c, extra)) {
						best = { pts: a.pts, end: a.end, cost: r * th };
						break;
					}
				}
		return best;
	};

	/** a point on the track `d` back from its end, and the way it faces there */
	const backOn = (track: Pt[], d: number): { p: Pt; h: number; rest: Pt[] } => {
		const rest: Pt[] = [track[track.length - 1]];
		for (let i = track.length - 1; i > 0; i--) {
			const a = track[i],
				b = track[i - 1],
				L = dist(a, b);
			const h = Math.atan2(a[1] - b[1], a[0] - b[0]);
			if (d <= L + 1e-9 || i === 1) {
				const t = Math.min(1, d / Math.max(L, 1e-9)),
					p: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
				if (dist(p, a) > 1e-6) rest.push(p);
				return { p, h, rest };
			}
			d -= L;
			rest.push(b);
		}
		return { p: track[0], h: 0, rest };
	};

	/** out of the end of a track it has just driven, by what is cleared already: ahead, back a little,
	 *  or back a little and off on a curve */
	const wayOut = (track: Pt[], extra: boolean, used = 0): Exit | null => {
		const L = lengthOf(track),
			E = track[track.length - 1];
		const h = backOn(track, 0.01).h;
		const c = at(E, h, -BACK);
		if (roomAt(c, extra)) return { steps: [], pose: { c, h }, cost: 0, stamps: [] };
		let best: Exit | null = null;
		for (let d = 0.1; d <= 2.5; d += 0.1) {
			const q = at(c, h, d);
			if (!bodyClear(q, h, extra)) break;
			if (roomAt(q, extra)) {
				best = { steps: [{ kind: 'transit', pts: [E, at(E, h, d)], label: 'Drive on into room to turn' }], pose: { c: q, h }, cost: d, stamps: [] };
				break;
			}
		}
		const lim = Math.min(L, I.maxBack - used - 0.05);
		// (and right back to where it started, which may be the one exact spot with room)
		const ds: number[] = [];
		for (let d = 0; d <= lim; d += 0.2) ds.push(d);
		if (L <= I.maxBack - used - 0.05) ds.push(L);
		for (const d of ds) {
			if (best && d >= best.cost) break;
			const b = backOn(track, d),
				q = at(b.p, b.h, -BACK);
			const rev: Step[] = d > 0.01 ? [{ kind: 'reverse', pts: b.rest, label: 'Back up a little to room to turn' }] : [];
			if (roomAt(q, extra)) {
				best = { steps: rev, pose: { c: q, h: b.h }, cost: d, stamps: [] };
				break;
			}
			const a = curveOff({ c: q, h: b.h }, extra);
			if (a && (!best || d + a.cost < best.cost))
				best = { steps: [...rev, { kind: 'transit', pts: a.pts, label: 'Curve off onto cleared ground', h1: a.end.h }], pose: a.end, cost: d + a.cost, stamps: [] };
		}
		return best;
	};

	/** a turning space at the end of a track: prongs curving off it, each backed out of, until there is
	 *  room to spin */
	const leftIn = new Uint32Array(N);
	let leftId = 0;
	const carve = (track: Pt[], extra0: number[], budget: number): Exit | null => {
		lookAhead(extra0);
		const L = lengthOf(track),
			rf = I.fanRadius;
		let best: Exit | null = null;
		const maxB = Math.min(L - 0.05, 4);
		// the prongs that could help
		interface Prong {
			b: number;
			pts: Pt[];
			len: number;
			cells: number[] | null;
		}
		const prongs: Prong[] = [];
		for (let b = 0; b <= maxB; b += 0.2) {
			const s = backOn(track, b);
			for (const sg of [1, -1])
				for (const ang of [0.5, 0.9, 1.3, 1.65]) {
					const pts: Pt[] = [s.p];
					const O = at(s.p, s.h + (sg * Math.PI) / 2, rf);
					let ok = true,
						h = s.h;
					const okAt = (p: Pt, hh: number) => {
						const n = dirOf(hh + Math.PI / 2),
							w = hw - 0.08;
						return !isOut(p[0], p[1]) && !isOut(p[0] + n[0] * w, p[1] + n[1] * w) && !isOut(p[0] - n[0] * w, p[1] - n[1] * w);
					};
					for (let th = 0.1; th <= ang + 1e-9; th += 0.1) {
						h = s.h + sg * th;
						const p = at(O, h - (sg * Math.PI) / 2, rf);
						if (!okAt(p, h)) {
							ok = false;
							break;
						}
						pts.push(p);
					}
					if (pts.length < 4) continue;
					const add = (q: Pt[]) => {
						const len = lengthOf(q);
						if (len + 0.4 > I.maxBack - 0.2) return;
						prongs.push({ b, pts: q, len, cells: null });
					};
					add(pts.slice());
					if (!ok) continue;
					const e = pts[pts.length - 1];
					for (let x = 0.4; x <= 1.6; x += 0.4) {
						const q = at(e, h, x);
						if (!okAt(q, h)) break;
						add([...pts, q]);
					}
				}
		}
		// where it will spin: a spot on its own track
		for (let bX = 0; bX <= Math.min(maxB, 2.6); bX += 0.4) {
			const t = backOn(track, bX);
			const X = at(t.p, t.h, -BACK);
			const need: number[] = [];
			let out = false;
			const ci = Math.floor((X[0] - x0) / CELL),
				cj = Math.floor((X[1] - y0) / CELL);
			for (let j = cj - rc; j <= cj + rc && !out; j++)
				for (let i = ci - rc; i <= ci + rc; i++) {
					const p: Pt = [x0 + (i + 0.5) * CELL, y0 + (j + 0.5) * CELL];
					// (a little more than it needs, so it can move about in there)
					const r = dist(p, X);
					if (r > spinR + 0.08) continue;
					const k = cellAt(p[0], p[1]);
					if (k < 0 || G[k] === 2) {
						if (r > spinR) continue;
						out = true;
						break;
					}
					if (G[k] === 0 && exIn[k] !== exId) need.push(k);
				}
			if (out || nearStuck(X)) continue;
			// the one that clears the most of what is needed for its driving, again and again
			const picked: Prong[] = [];
			const id = ++leftId;
			for (const k of need) leftIn[k] = id;
			let left = need.length,
				c = 0;
			const gain = (pr: Prong) => {
				let n = 0;
				for (const k of pr.cells!) if (leftIn[k] === id) n++;
				return n < 2 ? 0 : n / (2 * pr.len + 0.6);
			};
			// (what a prong adds only gets less as others are picked, so its last score is the most it can be)
			const pool: { pr: Prong; sc: number }[] = [];
			for (const pr of prongs) {
				// only the ones that get near it are worth looking at
				if (dist(pr.pts[pr.pts.length >> 1], X) > spinR + 1.4) continue;
				pr.cells ??= under(pr.pts, hw).filter((k) => exIn[k] !== exId);
				const sc = gain(pr);
				if (sc > 0) pool.push({ pr, sc });
			}
			pool.sort((p, q) => q.sc - p.sc);
			while (left && picked.length < 9 && c <= budget) {
				let bi = -1,
					bs = 0;
				for (let i = 0; i < pool.length; i++) {
					if (pool[i].sc <= bs) continue;
					const sc = (pool[i].sc = gain(pool[i].pr));
					if (sc > bs) {
						bs = sc;
						bi = i;
					}
				}
				if (bi < 0) break;
				const bp = pool[bi].pr;
				picked.push(bp);
				c += 2 * bp.len;
				for (const k of bp.cells!)
					if (leftIn[k] === id) {
						leftIn[k] = 0;
						left--;
					}
			}
			if (left || c > budget) continue;
			// nearest the end first, so it only ever goes back along the track
			picked.sort((p, q) => p.b - q.b);
			const st: Step[] = [],
				stamps = new Set<number>();
			let b = 0,
				run = 0,
				bad = false;
			const go = (to: number) => {
				if (to > b + 0.02) {
					const p = backOn(track, b),
						q = backOn(track, to);
					run += to - b;
					if (run > I.maxBack - 0.05) bad = true;
					// (the part of the track between the two)
					const mid = q.rest.filter((x) => dist(x, track[track.length - 1]) > b + 1e-6 || b < 1e-6);
					st.push({ kind: 'reverse', pts: b < 1e-6 ? q.rest : [p.p, ...mid.filter((x) => dist(x, p.p) > 1e-6)], label: 'Back up a little to the next prong' });
				} else if (to < b - 0.02) {
					const p = backOn(track, b),
						q = backOn(track, to);
					run = 0;
					st.push({ kind: 'transit', pts: [p.p, q.p], label: 'Drive on in the turning space' });
				}
				c += Math.abs(to - b);
				b = to;
			};
			for (const pr of picked) {
				go(pr.b);
				st.push({ kind: 'plow', pts: pr.pts, label: 'Turning space: prong', zone: true });
				run = 0;
				st.push({ kind: 'reverse', pts: pr.pts.slice().reverse(), label: 'Back up along the prong just plowed' });
				run += pr.len;
				for (const k of pr.cells!) stamps.add(k);
			}
			go(bX);
			if (bad) continue;
			if (!best || c < best.cost) best = { steps: st, pose: { c: X, h: t.h }, cost: c, stamps: [...stamps] };
		}
		return best;
	};

	// ----- the lines it may plow: along every edge, and across the area -----
	const lines: Line[] = [];
	const edgeH: number[] = [];
	for (const r of rings)
		for (let i = 0; i < r.length; i++) {
			const a = r[i],
				b = r[(i + 1) % r.length],
				L = dist(a, b);
			if (L < 0.8) continue;
			const h = Math.atan2(b[1] - a[1], b[0] - a[0]);
			edgeH.push(h);
			const m: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
				sg = insideP(at(m, h + Math.PI / 2, 0.1)) ? 1 : -1;
			for (let j = 0; j < 4; j++) lines.push({ p: at(m, h + (sg * Math.PI) / 2, I.margin + hw + j * I.pass), h, edge: true });
		}
	for (const h of I.dirs) {
		const n = dirOf(h + Math.PI / 2);
		let lo = Infinity,
			hi = -Infinity;
		for (const p of I.outer) {
			const v = p[0] * n[0] + p[1] * n[1];
			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
		}
		const u = dirOf(h),
			mid = I.outer.reduce((m, p) => m + p[0] * u[0] + p[1] * u[1], 0) / I.outer.length;
		const W = hi - lo - 2 * I.margin - I.width,
			cnt = Math.max(1, Math.ceil(W / I.pass));
		for (let i = 0; i <= cnt; i++) {
			const v = lo + I.margin + hw + (W * i) / cnt;
			lines.push({ p: [n[0] * v + u[0] * mid, n[1] * v + u[1] * mid], h, edge: false });
		}
	}
	/** the stretches of a line where the blade is inside the area, as distances from its point */
	const bladeOK = (p: Pt, h: number) => {
		const n = dirOf(h + Math.PI / 2),
			w = hw - 0.12 + I.margin;
		return !isOut(p[0], p[1]) && (!isOut(p[0] + n[0] * w, p[1] + n[1] * w) || !isOut(p[0] - n[0] * w, p[1] - n[1] * w));
	};
	const DS = 0.1;
	interface Track {
		line: Line;
		t0: number;
		n: number;
	}
	const tracks: Track[] = [];
	const addTracks = (ln: Line, reachR: number) => {
		let s: number | null = null;
		for (let t = -reachR; t <= reachR + DS; t += DS) {
			const p = at(ln.p, ln.h, t);
			const ok = t <= reachR && bladeOK(p, ln.h);
			if (ok && s === null) s = t;
			if (!ok && s !== null) {
				const n = Math.round((t - DS - s) / DS);
				if (n >= 4) tracks.push({ line: ln, t0: s, n });
				s = null;
			}
		}
	};
	const span = Math.hypot(nx, ny) * CELL;
	for (const ln of lines) addTracks(ln, span);

	/** and lines through the spots it can turn on that are nearest the snow, so it can always open up more room */
	const freeTracks = (here: Pt): Track[] => {
		const n0 = tracks.length,
			spots: Pt[] = [here];
		const ks: number[] = [];
		for (let k = 0; k < N; k++) if (D[k] >= spinR && D[k] < spinR + CELL * 1.5 && nav[k] < 12) ks.push(k);
		ks.sort((p, q) => nav[p] - nav[q]);
		for (const k of ks) {
			const c = ctr(k);
			if (spots.every((q) => dist(q, c) > 0.8)) spots.push(c);
			if (spots.length >= 8) break;
		}
		const hs: number[] = [];
		for (const h of [...I.dirs, ...edgeH].flatMap((x) => [x, x + Math.PI / 2])) if (hs.every((x) => Math.abs(Math.sin(x - h)) > 0.17)) hs.push(h);
		for (const p of spots) for (const h of hs) addTracks({ p, h, edge: false, free: true }, 9);
		// from where it stands, any way it could face
		for (let i = 0; i < 12; i++) {
			const h = hs[0] + (i * Math.PI) / 12;
			if (hs.every((x) => Math.abs(Math.sin(x - h)) > 0.1)) addTracks({ p: here, h, edge: false, free: true }, 9);
		}
		return tracks.splice(n0);
	};

	/** how much of the blade's width is over snow at a front point */
	const snowAcross = (p: Pt, h: number) => {
		const n = dirOf(h + Math.PI / 2);
		let c = 0;
		for (let v = -hw + 0.03; v <= hw; v += 0.0915) {
			const k = cellAt(p[0] + n[0] * v, p[1] + n[1] * v);
			if (k >= 0 && G[k] === 0) c++;
		}
		return c;
	};

	/** all the ways to start on a line at front point s (facing h) from a spot with room to spin */
	const startsAt = (s: Pt, h: number): { pose: Pose; join: Pt[]; a: Pt; cost: number } | null => {
		// straight on: the nearest spot behind it on the line
		let best: { pose: Pose; join: Pt[]; a: Pt; cost: number } | null = null,
			bs = Infinity;
		const c0 = at(s, h, -BACK);
		for (let d = 0; d <= 5; d += 0.1) {
			const c = at(c0, h, -d);
			if (d > 0 && !bodyClear(c, h)) {
				// (the front may reach over the last of the snow it starts on)
				if (d > 0.35) break;
			}
			const k = cellAt(c[0], c[1]);
			if (k < 0 || G[k] !== 1) break;
			// where it stands now may be the one exact spot with room
			if (pose && dist(c, pose.c) <= 0.051) {
				const v = Math.abs((pose.c[0] - c[0]) * Math.sin(h) - (pose.c[1] - c[1]) * Math.cos(h));
				if (v < 0.01) {
					best = { pose: { c: [pose.c[0], pose.c[1]], h }, join: [], a: at(pose.c, h, BACK), cost: d };
					bs = d;
					break;
				}
			}
			if (roomAt(c) && nav[k] < Infinity) {
				best = { pose: { c, h }, join: [], a: at(c, h, BACK), cost: d };
				bs = nav[k] + d;
				break;
			}
		}
		// or a curve onto it over cleared ground
		for (const r of [0.6, 0.9, 1.4])
			for (const sg of [1, -1])
				for (const d of [0, 0.4, 1])
					for (let th = 0.3; th <= 1.6; th += 0.15) {
						const e: Pose = { c: at(c0, h, -d), h };
						// (backwards along the arc from its end)
						const O: Pt = [e.c[0] - Math.sin(h) * sg * r, e.c[1] + Math.cos(h) * sg * r],
							h1 = h - sg * th,
							c: Pt = [O[0] + Math.sin(h1) * sg * r, O[1] - Math.cos(h1) * sg * r];
						const k = cellAt(c[0], c[1]);
						if (k < 0 || nav[k] === Infinity) continue;
						const cost = nav[k] + d + r * th + 0.4;
						if (cost >= bs || !roomAt(c)) continue;
						const a = arcFrom({ c, h: h1 }, r, sg, th);
						let ok = true;
						const n = Math.ceil(th / 0.15);
						for (let i = 1; i <= n && ok; i++) {
							const q = arcFrom({ c, h: h1 }, r, sg, (th * i) / n).end;
							ok = bodyClear(q.c, q.h);
						}
						if (!ok) continue;
						best = { pose: { c, h: h1 }, join: a.pts, a: a.pts[a.pts.length - 1], cost: d + r * th };
						bs = cost;
					}
		return best;
	};

	/** what clearing these cells is worth: how many they are, and how much shorter it makes the sides of
	 *  the snow that is left (or longer: then it is worth less) */
	let neat = I.neat,
		stop = I.stop;
	const markIn = new Uint32Array(N);
	let markId = 0;
	const worth = (...sets: Iterable<number>[]) => {
		let n = 0,
			sides = 0;
		const id = ++markId;
		for (const s of sets)
			for (const k of s)
				if (markIn[k] !== id) {
					markIn[k] = id;
					n++;
				}
		if (!neat) return n;
		const did = ++markId;
		for (const s of sets)
			for (const k of s) {
				if (markIn[k] !== id) continue;
				for (const o of [1, -1, nx, -nx]) {
					const q = k + o;
					if (G[q] !== 0) sides++;
					else if (markIn[q] !== id && markIn[q] !== did) sides--;
				}
				markIn[k] = did;
			}
		return Math.max(n * 0.15, n + neat * sides);
	};

	/** plow from s along h as far as it goes, and out again: the best stop, or null */
	/** turning spaces worked out before, and where the ground has changed since (boxes, one a move) */
	const carved = new Map<string, { n: number; ex: Exit | null }>(),
		changes: [number, number, number, number][] = [];
	interface Later {
		bound: number;
		run: () => Move | null;
	}
	const tryLine = (tr: Track, rev: boolean, pose: Pose, later: Later[], cut: () => number): Move | null => {
		const h = rev ? tr.line.h + Math.PI : tr.line.h;
		const P = (i: number): Pt => at(tr.line.p, tr.line.h, tr.t0 + (rev ? tr.n - i : i) * DS);
		let best: Move | null = null;
		let i = 0,
			tries = 0;
		while (i <= tr.n && tries < 3) {
			while (i <= tr.n && snowAcross(P(i), h) < 2) i++;
			if (i > tr.n) break;
			// this stretch of snow, on over short gaps
			let j = i,
				last = i;
			while (j <= tr.n && j - last < 15) {
				if (snowAcross(P(j), h) >= 2) last = j;
				j++;
			}
			const i0 = i;
			i = last + 16;
			tries++;
			const s = P(Math.max(0, i0 - 1)),
				endAt = Math.min(tr.n, last + 1),
				full = P(endAt);
			const plowAll = under([s, full], hw);
			if (plowAll.length < 4) continue;
			let w = 1;
			if (tr.line.edge) w *= 1 + I.edgeFirst;
			if (I.far) {
				const t = I.throwDist([(s[0] + full[0]) / 2, (s[1] + full[1]) / 2]);
				if (isFinite(t)) w *= Math.exp(I.far * t);
			}
			// the least it could cost, before working out how to get there and out again
			const least = Math.max(0, dist(pose.c, s) - BACK - 0.5) + 0.8,
				len = dist(s, full);
			const most0 = worth(plowAll);
			if (Math.min((least + len) / (most0 * w), (least + len + 4) / ((most0 + 60) * w)) >= cut()) continue;
			const st = startsAt(s, h);
			if (!st) continue;
			const kS = cellAt(st.pose.c[0], st.pose.c[1]),
				d1 = dist(pose.c, st.pose.c),
				hd = d1 > 0.05 ? Math.atan2(st.pose.c[1] - pose.c[1], st.pose.c[0] - pose.c[0]) : st.pose.h;
			const before = (d1 < 0.02 ? 0 : nav[kS]) + turnCost(hd - pose.h) + turnCost(st.pose.h - hd) + st.cost;
			if (Math.min((before + len) / (most0 * w), (before + len + 4) / ((most0 + 60) * w)) >= cut()) continue;
			const consider = (e: Pt, mayCarve: boolean) => {
				const plow = e === full ? plowAll : under([s, e], hw);
				if (plow.length < 4) return;
				lookAhead(plow);
				const L = dist(s, e);
				const make = (ex: Exit): Move => {
					const cost = before + L * (tr.line.free ? 1 + I.regular : 1) + ex.cost,
						fresh = plow.length + ex.stamps.length;
					// (every stop and start costs a little too)
					return { line: tr.line, start: st.pose, join: st.join, joinCost: st.cost, a: st.a, s, e, exit: ex, cells: plow, fresh, cost, score: (cost + stop) / (worth(plow, ex.stamps) * w) };
				};
				const track = (st.join.length ? [...st.join, s, e] : [st.a, s, e]).filter((q, qi, all) => !qi || dist(q, all[qi - 1]) > 1e-3);
				const ex = wayOut(track, true);
				if (ex) {
					const m = make(ex);
					if (!best || m.score < best.score) best = m;
				}
				if (mayCarve && (!ex || ex.cost > 3))
					later.push({
						// at best: a couple of short prongs
						bound: (before + L + 4.8) / ((worth(plow) + 60) * w),
						run: () => {
							// (the same as last time, unless the ground round there has changed since)
							const key = `${st.a[0].toFixed(2)},${st.a[1].toFixed(2)},${e[0].toFixed(2)},${e[1].toFixed(2)}`;
							let was = carved.get(key);
							if (!was || changes.slice(was.n).some((b) => e[0] > b[0] - 6.5 && e[0] < b[2] + 6.5 && e[1] > b[1] - 6.5 && e[1] < b[3] + 6.5)) carved.set(key, (was = { n: 0, ex: carve([st.a, e], plow, 26) }));
							was.n = changes.length;
							const cv = was.ex;
							return cv && (!ex || cv.cost < ex.cost) ? make(cv) : null;
						}
					});
			};
			consider(full, true);
			// only as far as it can back out of, where the end has no way to turn
			const most = I.maxBack - 0.3 - dist(st.a, s);
			if (dist(s, full) > most) for (const x of [most, most * 0.6]) if (x > 0.5) consider(at(s, h, x), false);
		}
		return best;
	};

	const stampCells = (ks: Iterable<number>) => {
		const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const k of ks) {
			if (G[k] === 0) G[k] = 1;
			const p = ctr(k);
			b[0] = Math.min(b[0], p[0]);
			b[1] = Math.min(b[1], p[1]);
			b[2] = Math.max(b[2], p[0]);
			b[3] = Math.max(b[3], p[1]);
		}
		if (b[0] < Infinity) changes.push(b);
	};
	/** scraps of a few cells don't stop a spin (Keith: small slivers are fine) */
	const seen = new Uint8Array(N);
	const dropSlivers = () => {
		seen.fill(0);
		for (let k = 0; k < N; k++) {
			if (G[k] !== 0 || seen[k]) continue;
			const comp = [k];
			seen[k] = 1;
			for (let q = 0; q < comp.length; q++)
				for (const o of [1, -1, nx, -nx]) {
					const m = comp[q] + o;
					if (m >= 0 && m < N && G[m] === 0 && !seen[m]) {
						seen[m] = 1;
						comp.push(m);
					}
				}
			if (comp.length <= 2) for (const m of comp) G[m] = 1;
		}
	};

	const emitWay = (pose: Pose, to: Pt) => {
		const w = wayTo(pose.c, to);
		if (!w) return false;
		let h = pose.h;
		for (let i = 1; i < w.length; i++) {
			const h1 = Math.atan2(w[i][1] - w[i - 1][1], w[i][0] - w[i - 1][0]);
			if (Math.abs(wrap(h1 - h)) > 1e-3) steps.push(spin(w[i - 1], h1, 'Spin on cleared ground'));
			steps.push({ kind: 'transit', pts: [at(w[i - 1], h1, BACK), at(w[i], h1, BACK)], label: 'Drive over cleared ground' });
			total += turnCost(h1 - h) + dist(w[i], w[i - 1]);
			h = h1;
		}
		pose.c = to;
		pose.h = h;
		return true;
	};

	// ----- in from the entry: straight ahead, then a turning space -----
	let pose: Pose | null = null;
	interface Opening {
		e: Pt;
		ex: Exit;
		plow: number[];
		score: number;
	}
	const openings: Opening[] = [];
	{
		let far = 0;
		while (far < span && bladeOK(at(I.entry, I.h0, far + 0.1), I.h0)) far += 0.1;
		// the entry itself may be reached over a pathway: it can back up onto that a little
		const back = at(I.entry, I.h0, -0.6);
		for (let d = 0.8; d <= Math.min(far, 9); d += 0.2) {
			const e = at(I.entry, I.h0, d),
				plow = under([at(I.entry, I.h0, -0.35), e], hw);
			const ex = carve([back, e], plow, 60);
			if (ex) openings.push({ e, ex, plow, score: ((d + ex.cost) / (plow.length + ex.stamps.length)) * (1 + 0.1 * d) });
		}
		openings.sort((p, q) => p.score - q.score);
	}
	if (!openings.length) return { steps: [], hub: null, coverage: 0, cost: 0 };
	const G0 = G.slice();
	const open = (o: Opening): Pose => {
		G.set(G0);
		steps.length = 0;
		steps.push({ kind: 'plow', pts: [I.entry, o.e], label: 'Straight in from the entry' }, ...o.ex.steps);
		stampCells(o.plow);
		stampCells(o.ex.stamps);
		total = dist(I.entry, o.e) + o.ex.cost;
		return { c: o.ex.pose.c, h: o.ex.pose.h };
	};
	pose = open(openings[0]);

	const idle = new Uint8Array(N);
	/** a straight drive over cleared ground, too narrow to spin on, to ground it can't get to otherwise */
	const hop = (): { a: Pt; b: Pt; h: number } | null => {
		const spots: Pt[] = [pose!.c];
		for (let k = 0; k < N; k++) if (nav[k] < Infinity && D[k] < spinR + CELL * 1.5 && k % 3 === 0) spots.push(ctr(k));
		let best: { a: Pt; b: Pt; h: number } | null = null,
			bc = Infinity;
		const stepN = Math.max(1, Math.floor(spots.length / 80));
		for (let i = 0; i < spots.length; i += stepN)
			for (let q = 0; q < 72; q++) {
				const a = spots[i],
					h = (q * Math.PI) / 36,
					n0 = nav[cellAt(a[0], a[1])];
				for (let d = 0.1; n0 + d < bc; d += 0.1) {
					const c = at(a, h, d);
					if (!bodyClear(c, h)) break;
					const k = cellAt(c[0], c[1]);
					if (nav[k] === Infinity && !idle[k] && roomCell(k) && roomAt(ctr(k)) && roomAt(c)) {
						bc = n0 + d;
						best = { a, b: c, h };
						break;
					}
				}
			}
		return best;
	};

	// ----- move by move -----
	// Where it runs out of moves with a good piece of snow left, it takes its last move back and tries
	// the next best one there, a limited number of times, and keeps the furthest it got.
	interface Saved {
		G: Uint8Array;
		steps: number;
		pose: Pose;
		total: number;
		left: number;
		lane: number;
		key: string;
		banned: Set<string>;
	}
	const stack: Saved[] = [],
		used = new Set<Opening>([openings[0]]);
	let lane = 0,
		banned = new Set<string>(),
		backs = 0,
		allBacks = 0,
		furthest: { left: number; G: Uint8Array; steps: Step[]; pose: Pose; total: number } | null = null;
	const keyOf = (m: Move) => [m.s[0], m.s[1], m.e[0], m.e[1]].map((v) => v.toFixed(1)).join();
	const snowLeft = () => {
		let n = 0;
		for (let k = 0; k < N; k++) if (G[k] === 0) n++;
		return n;
	};
	const takeBack = () => {
		const left = snowLeft();
		if (!furthest || left < furthest.left) furthest = { left, G: G.slice(), steps: steps.slice(), pose: { ...pose! }, total };
		if (left < Math.max(100, 0.04 * nIn)) return false;
		if (allBacks >= 60) return false;
		if (backs >= 25 || !stack.length) {
			// nothing works from here: another way of opening up the area, somewhere else along the way in
			const o = openings.find((x) => openings.indexOf(x) > 0 && !used.has(x) && [...used].every((y) => dist(x.e, y.e) > 0.7));
			if (!o || used.size >= 5) return false;
			used.add(o);
			pose = open(o);
			stack.length = 0;
			banned = new Set();
			backs = 0;
			lane = 0;
			idle.fill(0);
			carved.clear();
			return true;
		}
		// a dead end right after a move: that move; the same trouble again and again: further back
		const n = Math.min(stack.length, 1 + (backs % 8 === 7 ? 3 : 0));
		let q = stack.pop()!;
		for (let i = 1; i < n; i++) q = stack.pop()!;
		backs++;
		allBacks++;
		G.set(q.G);
		steps.length = q.steps;
		pose = q.pose;
		total = q.total;
		lane = q.lane;
		banned = q.banned;
		banned.add(q.key);
		idle.fill(0);
		carved.clear();
		return true;
	};
	let tried = 0;
	const goOn = (stuck: () => boolean, enough: () => boolean) => {
	for (let guard = 0; guard < 1500; guard++) {
		if (enough()) return false;
		tried++;
		dropSlivers();
		edt();
		navigate(pose!.c);
		let best: Move | null = null;
		const later: Later[] = [];
		const here = pose!.c,
			near = (t: Track) => Math.min(dist(here, at(t.line.p, t.line.h, t.t0)), dist(here, at(t.line.p, t.line.h, t.t0 + t.n * DS)));
		// (nearest first: a good one early on rules most of the others out)
		for (const tr of [...tracks.map((t) => ({ t, d: near(t) })).sort((p, q) => p.d - q.d).map((x) => x.t), ...freeTracks(here)])
			for (const rev of [false, true]) {
				const m = tryLine(tr, rev, pose!, later, () => best?.score ?? Infinity);
				if (m && (!best || m.score < best.score) && !banned.has(keyOf(m))) best = m;
			}
		// turning spaces take the longest to work out: only while one could still beat the best so far
		later.sort((p, q) => p.bound - q.bound);
		for (const l of later) {
			if (best && l.bound >= best.score) break;
			const m = l.run();
			if (m && (!best || m.score < best.score) && !banned.has(keyOf(m))) best = m;
		}
		if (!best || best.fresh < 6) {
			// nothing left to clear from here: through to other cleared ground, if a straight drive gets there
			// (and not back to where it has already found nothing to do)
			for (let k = 0; k < N; k++) if (nav[k] < Infinity) idle[k] = 1;
			const h = hop();
			if (!h || !emitWay(pose!, h.a)) {
				if (stuck()) continue;
				break;
			}
			steps.push(spin(h.a, h.h, 'Spin on cleared ground'));
			steps.push({ kind: 'transit', pts: [at(h.a, h.h, BACK), at(h.b, h.h, BACK)], label: 'Drive through over cleared ground' });
			total += turnCost(h.h - pose!.h) + dist(h.a, h.b);
			pose = { c: h.b, h: h.h };
			continue;
		}
		const m: Move = best;
		idle.fill(0);
		stack.push({ G: G.slice(), steps: steps.length, pose: { c: pose!.c, h: pose!.h }, total, left: snowLeft(), lane, key: keyOf(m), banned });
		if (stack.length > 400) stack.shift();
		if (!emitWay(pose!, m.start.c)) {
			if (stuck()) continue;
			break;
		}
		banned = new Set();
		if (Math.abs(wrap(m.start.h - pose!.h)) > 1e-3) {
			steps.push(spin(m.start.c, m.start.h, 'Spin on cleared ground'));
			total += turnCost(m.start.h - pose!.h);
		}
		const h = Math.atan2(m.e[1] - m.s[1], m.e[0] - m.s[0]);
		if (m.join.length) steps.push({ kind: 'transit', pts: m.join, label: 'Curve onto the next pass over cleared ground', h1: h });
		if (dist(m.a, m.s) > 0.02) steps.push({ kind: 'transit', pts: [m.a, m.s], label: 'Drive on over cleared ground', h1: h });
		steps.push({ kind: 'plow', pts: [m.s, m.e], label: `Pass ${++lane}${m.line.edge ? ' along an edge' : ''}` });
		steps.push(...m.exit.steps);
		total += m.joinCost + dist(m.s, m.e) * (m.line.free ? 1 + I.regular : 1) + m.exit.cost;
		stampCells(m.cells);
		stampCells(m.exit.stamps);
		pose = { c: m.exit.pose.c, h: m.exit.pose.h };
	}
	return true;
	};
	goOn(takeBack, () => false);

	const top = furthest as { left: number; G: Uint8Array; steps: Step[]; pose: Pose; total: number } | null;
	if (top && top.left < snowLeft()) {
		G.set(top.G);
		steps.splice(0, steps.length, ...top.steps);
		pose = top.pose;
		total = top.total;
	}

	// ----- and better: back to an earlier move, another one there, and on again from it -----
	// What it did after that point is kept only when the whole plan gets shorter for the snow it clears.
	if (I.extra && stack.length > 3) {
		const SNOW = LEFT_COST * CELL * CELL,
			SLACK = 12;
		let seed = 7;
		tried = 0;
		const rnd = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		let bestJ = total + SNOW * snowLeft(),
			kept = { G: G.slice(), steps: steps.slice(), pose: pose as Pose, total, stack: stack.slice() };
		for (let r = 0; tried < I.extra && r < 400; r++) {
			const n = kept.stack.length,
				i = Math.max(1, Math.floor(n * (1 - Math.pow(rnd(), 1.5) * 0.95)) - 1),
				q = kept.stack[i];
			G.set(q.G);
			steps.splice(0, steps.length, ...kept.steps.slice(0, q.steps));
			pose = { ...q.pose };
			total = q.total;
			lane = q.lane;
			stack.splice(0, stack.length, ...kept.stack.slice(0, i));
			banned = new Set([...q.banned, q.key]);
			q.banned = new Set(banned);
			idle.fill(0);
			carved.clear();
			neat = I.neat * (0.5 + 1.3 * rnd());
			stop = I.stop * (0.5 + 2 * rnd());
			// (given up once it is well behind the best plan at the same amount of snow left)
			const behind = () => {
				const left = snowLeft();
				let j = i;
				while (j < n - 1 && kept.stack[j].left > left) j++;
				return total > kept.stack[j].total + SLACK || total + (left * CELL * CELL) / I.width >= bestJ;
			};
			if (!goOn(() => false, behind)) continue;
			const J = total + SNOW * snowLeft();
			if (J < bestJ - 0.1) {
				bestJ = J;
				kept = { G: G.slice(), steps: steps.slice(), pose: pose as Pose, total, stack: stack.slice() };
			}
		}
		G.set(kept.G);
		steps.splice(0, steps.length, ...kept.steps);
		pose = kept.pose;
		total = kept.total;
	}

	// ----- back to where it can turn and drive straight out -----
	edt();
	navigate(pose.c);
	let hub: Pt | null = null;
	const clearOut = (c: Pt) => {
		const n = Math.ceil(dist(c, I.entry) / 0.07),
			h = Math.atan2(I.entry[1] - c[1], I.entry[0] - c[0]);
		if (n < 2) return true;
		const v = dirOf(h + Math.PI / 2);
		for (let i = 0; i <= n; i++) {
			const p: Pt = [c[0] + ((I.entry[0] - c[0]) * i) / n, c[1] + ((I.entry[1] - c[1]) * i) / n];
			for (const w of [-hw + 0.05, 0, hw - 0.05]) {
				const k = cellAt(p[0] + v[0] * w, p[1] + v[1] * w);
				if (k >= 0 && G[k] === 0) return false;
			}
		}
		return true;
	};
	for (let r = 0; r <= 45 && !hub; r++) {
		let bd = Infinity;
		const ci = Math.floor((I.entry[0] - x0) / CELL),
			cj = Math.floor((I.entry[1] - y0) / CELL);
		for (let j = cj - r; j <= cj + r; j++)
			for (let i = ci - r; i <= ci + r; i++) {
				if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r || i < 0 || j < 0 || i >= nx || j >= ny) continue;
				const k = j * nx + i;
				if (D[k] < spinR + 0.05 || nav[k] === Infinity) continue;
				const c = ctr(k),
					d = dist(c, I.entry);
				if (d < bd && clearOut(c)) {
					bd = d;
					hub = c;
				}
			}
	}
	if (hub) emitWay(pose, hub);
	let clr = 0;
	for (let k = 0; k < N; k++) if (G[k] === 1) clr++;
	return { steps, hub, coverage: clr / Math.max(1, nIn), cost: total };
}
