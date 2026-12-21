// Splitting an area into parts, each plowed back and forth in its own lane direction, the way
// Yarbo's own "Parallel" planner does: a part gets its own direction where that saves enough turns.
import { intersectD, unionD, inflatePathsD, simplifyPathsD, FillRule, JoinType, EndType, type PathsD } from 'clipper2-ts';
import { signedArea } from './laps';

type Pt = [number, number];
const toD = (rings: Pt[][]): PathsD => rings.map((r) => r.map(([x, y]) => ({ x, y })));
const fromD = (p: PathsD): Pt[][] => p.map((r) => r.map((q) => [q.x, q.y] as Pt)).filter((r) => r.length >= 3);
const area = (rings: Pt[][]) => rings.reduce((a, r) => a + signedArea(r), 0);

/** Where the line p0 + t·d crosses the rings, as sorted t values (even-odd). */
export function crossings(rings: Pt[][], p0: Pt, d: Pt): number[] {
	const ts: number[] = [];
	for (const r of rings)
		for (let i = 0; i < r.length; i++) {
			const a = r[i],
				b = r[(i + 1) % r.length],
				e: Pt = [b[0] - a[0], b[1] - a[1]],
				den = d[0] * e[1] - d[1] * e[0];
			if (Math.abs(den) < 1e-12) continue;
			const w: Pt = [a[0] - p0[0], a[1] - p0[1]],
				t = (w[0] * e[1] - w[1] * e[0]) / den,
				u = (w[0] * d[1] - w[1] * d[0]) / den;
			if (u >= 0 && u < 1) ts.push(t);
		}
	return ts.sort((x, y) => x - y);
}

/** The lane lines across a part at angle th, one pass apart, the outer ones half a pass in. */
export function laneOffsets(rings: Pt[][], th: number, s: number, hw: number): number[] {
	const n: Pt = [-Math.sin(th), Math.cos(th)];
	let lo = Infinity,
		hi = -Infinity;
	for (const r of rings)
		for (const p of r) {
			const v = p[0] * n[0] + p[1] * n[1];
			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
		}
	const a = lo + Math.min(hw, (hi - lo) / 2),
		b = hi - Math.min(hw, (hi - lo) / 2);
	const out: number[] = [];
	for (let v = a; v <= b + 1e-6; v += s) out.push(v);
	if (!out.length) out.push((a + b) / 2);
	else if (b - out[out.length - 1] > 0.15) out.push(b);
	return out;
}

/** Lanes across a part: [start, end] pairs along each line. */
export function laneSegs(rings: Pt[][], th: number, s: number, hw: number, minLen = 0.3): [Pt, Pt][][] {
	const u: Pt = [Math.cos(th), Math.sin(th)],
		n: Pt = [-u[1], u[0]];
	return laneOffsets(rings, th, s, hw).map((v) => {
		const p0: Pt = [n[0] * v, n[1] * v],
			ts = crossings(rings, p0, u),
			out: [Pt, Pt][] = [];
		for (let k = 0; k + 1 < ts.length; k += 2)
			if (ts[k + 1] - ts[k] >= minLen)
				out.push([
					[p0[0] + u[0] * ts[k], p0[1] + u[1] * ts[k]],
					[p0[0] + u[0] * ts[k + 1], p0[1] + u[1] * ts[k + 1]]
				]);
		return out;
	});
}

/** Rough cost of plowing a part back and forth at angle th: lane length plus a turn-around per lane. */
function partCost(rings: Pt[][], th: number, s: number, hw: number, turn: number) {
	let c = 0;
	for (const line of laneSegs(rings, th, s, hw, 0.05))
		for (const [a, b] of line) {
			const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
			// very short lanes cost a whole turn-around for little snow
			c += L + turn;
		}
	return c;
}
function bestDir(rings: Pt[][], s: number, hw: number, turn: number) {
	let best = { th: 0, c: Infinity };
	for (let deg = 0; deg < 180; deg += 5) {
		const th = (deg * Math.PI) / 180,
			c = partCost(rings, th, s, hw, turn);
		if (c < best.c - 1e-6) best = { th, c };
	}
	return best;
}

function halfPlane(rings: Pt[][], p0: Pt, d: Pt, side: 1 | -1): Pt[][] {
	const n: Pt = [-d[1] * side, d[0] * side],
		B = 1e4;
	const box: Pt[] = [
		[p0[0] - d[0] * B, p0[1] - d[1] * B],
		[p0[0] + d[0] * B, p0[1] + d[1] * B],
		[p0[0] + d[0] * B + n[0] * B, p0[1] + d[1] * B + n[1] * B],
		[p0[0] - d[0] * B + n[0] * B, p0[1] - d[1] * B + n[1] * B]
	];
	if (signedArea(box) < 0) box.reverse();
	return fromD(intersectD(toD(rings), toD([box]), FillRule.EvenOdd, 4));
}

export interface Part {
	rings: Pt[][];
	th: number;
}

/**
 * Two parts cut at an inside corner (an L or a T): the cut runs on from one of the corner's edges right
 * across. Each part gets its own best lane direction (`turn` = what a turn-around costs). Cheapest first.
 */
export function cornerSplits(rings0: Pt[][], s: number, hw: number, turn: number, extra: number[] = [], minArea = 6): { parts: Part[]; c: number; cut: number }[] {
	const rings = fromD(simplifyPathsD(toD(rings0), 0.3, true));
	const out: { parts: Part[]; c: number; cut: number }[] = [];
	for (const r of rings) {
		const n = r.length,
			ccw = signedArea(r) > 0;
		for (let i = 0; i < n; i++) {
			const a = r[(i + n - 1) % n],
				v = r[i],
				b = r[(i + 1) % n];
			const cr = (v[0] - a[0]) * (b[1] - v[1]) - (v[1] - a[1]) * (b[0] - v[0]);
			// an inside (reflex) corner turns against the ring's direction
			if (ccw ? cr >= -1e-6 : cr <= 1e-6) continue;
			// along either of the corner's edges, or any other way every 15°
			const es: Pt[] = [
				[v[0] - a[0], v[1] - a[1]],
				[b[0] - v[0], b[1] - v[1]]
			];
			for (let deg = 0; deg < 180; deg += 15) es.push([Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]);
			for (const t of extra) es.push([Math.cos(t), Math.sin(t)]);
			for (const e of es) {
				const L = Math.hypot(e[0], e[1]);
				if (L < 1e-6) continue;
				const d: Pt = [e[0] / L, e[1] / L];
				const A = halfPlane(rings, v, d, 1),
					B = halfPlane(rings, v, d, -1);
				if (area(A) < minArea || area(B) < minArea) continue;
				const da = bestDir(A, s, hw, turn),
					db = bestDir(B, s, hw, turn);
				out.push({ parts: [{ rings: A, th: da.th }, { rings: B, th: db.th }], c: da.c + db.c, cut: Math.atan2(d[1], d[0]) });
			}
		}
	}
	return out.sort((x, y) => x.c - y.c);
}

/**
 * Split the ground the lanes cover into parts with their own lane direction, wherever a straight
 * cut saves more than `penalty` metres of driving (turn-arounds included), up to `depth` cuts deep.
 */
export function splitParts(rings0: Pt[][], s: number, hw: number, turn: number, penalty = 6, depth = 3, minArea = 6): Part[] {
	const rings = fromD(simplifyPathsD(toD(rings0), 0.05, true));
	const whole = bestDir(rings, s, hw, turn);
	if (depth <= 0 || area(rings) < 2 * minArea) return [{ rings, th: whole.th }];
	let lo = [Infinity, Infinity],
		hi = [-Infinity, -Infinity];
	for (const r of rings)
		for (const p of r) {
			lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1])];
			hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1])];
		}
	let best: { c: number; a: Pt[][]; b: Pt[][] } | null = null;
	const ctr: Pt = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2],
		R = Math.hypot(hi[0] - lo[0], hi[1] - lo[1]) / 2;
	for (let deg = 0; deg < 180; deg += 15) {
		const t = (deg * Math.PI) / 180,
			d: Pt = [Math.cos(t), Math.sin(t)],
			n: Pt = [-d[1], d[0]];
		for (let off = -R; off <= R; off += 1) {
			const p0: Pt = [ctr[0] + n[0] * off, ctr[1] + n[1] * off];
			const a = halfPlane(rings, p0, d, 1),
				b = halfPlane(rings, p0, d, -1);
			if (area(a) < minArea || area(b) < minArea) continue;
			const da = bestDir(a, s, hw, turn),
				db = bestDir(b, s, hw, turn);
			// only worth it where the parts really run another way
			const apart = (x: number) => Math.abs(Math.atan2(Math.sin(2 * (x - whole.th)), Math.cos(2 * (x - whole.th)))) / 2;
			if (Math.max(apart(da.th), apart(db.th)) < (20 * Math.PI) / 180) continue;
			const c = da.c + db.c + penalty;
			if (c < whole.c && (!best || c < best.c)) best = { c, a, b };
		}
	}
	if (!best) return [{ rings, th: whole.th }];
	return [...splitParts(best.a, s, hw, turn, penalty, depth - 1, minArea), ...splitParts(best.b, s, hw, turn, penalty, depth - 1, minArea)];
}

/** A part grown a little so its lanes overlap the neighbours' at the seams, kept inside `within`. */
export function growPart(rings: Pt[][], by: number, within: Pt[][]): Pt[][] {
	const g = inflatePathsD(toD(rings), by, JoinType.Miter, EndType.Polygon, 2, 4);
	return fromD(intersectD(g, toD(within), FillRule.EvenOdd, 4));
}

// ---------- fewest spin zones: near-rectangles with a spin corridor across each end ----------

/** The smallest rectangle round the rings: its long side's angle, length, width and area. */
export function minRect(rings: Pt[][]) {
	let best = { th: 0, L: 0, W: 0, A: Infinity, u0: 0, u1: 0, v0: 0, v1: 0 };
	for (let deg = 0; deg < 180; deg += 1) {
		const t = (deg * Math.PI) / 180,
			c = Math.cos(t),
			s = Math.sin(t);
		let u0 = Infinity,
			u1 = -Infinity,
			v0 = Infinity,
			v1 = -Infinity;
		for (const r of rings)
			for (const [x, y] of r) {
				const u = x * c + y * s,
					v = -x * s + y * c;
				u0 = Math.min(u0, u);
				u1 = Math.max(u1, u);
				v0 = Math.min(v0, v);
				v1 = Math.max(v1, v);
			}
		const A = (u1 - u0) * (v1 - v0);
		if (A < best.A - 1e-9) {
			const long = u1 - u0 >= v1 - v0;
			best = long ? { th: t, L: u1 - u0, W: v1 - v0, A, u0, u1, v0, v1 } : { th: t + Math.PI / 2, L: v1 - v0, W: u1 - u0, A, u0: v0, u1: v1, v0: -u1, v1: -u0 };
		}
	}
	return best;
}

/**
 * Split into as few near-rectangles as it takes: a straight cut is kept where it leaves much less
 * ground outside the parts' rectangles (the slanted and notched bits that make for short lanes).
 */
export function rectParts(rings0: Pt[][], depth = 3, minArea = 6, fill = 0.86): Part[] {
	const rings = fromD(simplifyPathsD(toD(rings0), 0.05, true));
	const A = area(rings),
		mr = minRect(rings);
	const leaf = [{ rings, th: mr.th }];
	if (depth <= 0 || A < 2 * minArea || A / mr.A >= fill) return leaf;
	const waste0 = mr.A - A;
	let lo = [Infinity, Infinity],
		hi = [-Infinity, -Infinity];
	for (const r of rings)
		for (const p of r) {
			lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1])];
			hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1])];
		}
	const ctr: Pt = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2],
		R = Math.hypot(hi[0] - lo[0], hi[1] - lo[1]) / 2;
	let best: { w: number; a: Pt[][]; b: Pt[][] } | null = null;
	// cuts along and across the whole's rectangle, and every 15°
	const angs = new Set<number>([mr.th, mr.th + Math.PI / 2]);
	for (let deg = 0; deg < 180; deg += 15) angs.add((deg * Math.PI) / 180);
	for (const t of angs) {
		const d: Pt = [Math.cos(t), Math.sin(t)],
			n: Pt = [-d[1], d[0]];
		for (let off = -R; off <= R; off += 0.5) {
			const p0: Pt = [ctr[0] + n[0] * off, ctr[1] + n[1] * off];
			const a = halfPlane(rings, p0, d, 1),
				b = halfPlane(rings, p0, d, -1);
			const Aa = area(a),
				Ab = area(b);
			if (Aa < minArea || Ab < minArea) continue;
			// waste outside the rectangles, plus a little per part so it doesn't split for nothing
			const w = minRect(a).A - Aa + minRect(b).A - Ab + 0.03 * A;
			if (!best || w < best.w) best = { w, a, b };
		}
	}
	if (!best || best.w > 0.6 * waste0) return leaf;
	return [...rectParts(best.a, depth - 1, minArea, fill), ...rectParts(best.b, depth - 1, minArea, fill)];
}

export interface CorridorPlan {
	/** lane direction for the whole area */
	th: number;
	/** parts: runs of neighbouring lanes whose ends line up, so each end can have one straight-ish corridor */
	parts: Part[];
	/** spin corridors: a band across each end of every part, joined where parts line up */
	corridors: { rings: Pt[][]; th: number }[];
	/** where the corner spin zones go: the middle of the tracks for a full spin */
	zones: Pt[];
	/** drives that make room first, forward only: carving each zone, the corridor passes, and the
	 * outer lane of each part that links its corridors */
	setup: Pt[][];
	/** what each setup drive is for */
	setupKind: ('zone' | 'corridor' | 'link')[];
	/** the lanes then plowed between the corridors */
	lanes: Pt[][];
	/** the same lanes, full length (for when a corridor can't be reached) */
	full: Pt[][];
	/** the tips of lanes beyond a corridor, each from the corridor out to the edge */
	stubs: Pt[][];
	/** each corridor: its spin zones (one at each end, or one when short), its three passes, and the
	 * parts whose lanes end on it */
	groups: { zones: Pt[]; passes: Pt[][]; runs: number[] }[];
	/** which part each lane (and each stub) belongs to */
	laneRun: number[];
	stubRun: number[];
}

const rectOf = (a: Pt, b: Pt, half: number): Pt[] => {
	const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1,
		n: Pt = [(-(b[1] - a[1]) / L) * half, ((b[0] - a[0]) / L) * half];
	const r: Pt[] = [
		[a[0] + n[0], a[1] + n[1]],
		[b[0] + n[0], b[1] + n[1]],
		[b[0] - n[0], b[1] - n[1]],
		[a[0] - n[0], a[1] - n[1]]
	];
	return signedArea(r) < 0 ? r.reverse() : r;
};
const unionAll = (polys: Pt[][], clip: Pt[][]) => fromD(intersectD(unionD(toD(polys), [], FillRule.NonZero, 4), toD(clip), FillRule.EvenOdd, 4));

/**
 * The fewest spin zones to reach every part. The lanes all run one way; neighbouring lanes whose
 * ends line up (within `jump`) make a part, so a part is a near-rectangle (or a slanted one) with a
 * spin corridor `wc` deep across each end. Corridors of neighbouring parts that meet on the same
 * line are joined. Each corridor is carved forward only from a spin zone at each of its ends, `rz`
 * in from them.
 */
export function corridorPlan(rings: Pt[][], s: number, hw: number, wc: number, rz: number, jump = 1.5, bend = 2.5, minLanes = 4, links = true): CorridorPlan {
	const build = (th: number) => {
		const u: Pt = [Math.cos(th), Math.sin(th)];
		const proj = (p: Pt) => p[0] * u[0] + p[1] * u[1];
		type Seg = { a: Pt; b: Pt; ua: number; ub: number; edge?: boolean };
		type Run = { segs: Seg[] };
		const nn: Pt = [-u[1], u[0]];
		const vOf = (g: Seg) => ((g.a[0] + g.b[0]) / 2) * nn[0] + ((g.a[1] + g.b[1]) / 2) * nn[1];
		// points (v, w) within `bend` of their best straight line
		const straight = (pv: number[][]) => {
			const k = pv.length;
			if (k < 3) return true;
			let sx = 0,
				sy = 0,
				sxx = 0,
				sxy = 0;
			for (const [x, y] of pv) {
				sx += x;
				sy += y;
				sxx += x * x;
				sxy += x * y;
			}
			const den = k * sxx - sx * sx,
				m = Math.abs(den) < 1e-9 ? 0 : (k * sxy - sx * sy) / den,
				c = (sy - m * sx) / k;
			return pv.every(([x, y]) => Math.abs(y - (m * x + c)) <= bend);
		};
		const runs: Run[] = [];
		let open: Run[] = [];
		for (const line of laneSegs(rings, th, s, hw, 0.3)) {
			const next: Run[] = [];
			for (const [a, b] of line) {
				const sg: Seg = { a, b, ua: proj(a), ub: proj(b) };
				// carry on the part whose last lane this one overlaps with both ends close
				const r = open.find((x) => {
					const l = x.segs[x.segs.length - 1];
					if (next.includes(x) || Math.abs(l.ua - sg.ua) > jump || Math.abs(l.ub - sg.ub) > jump || Math.min(l.ub, sg.ub) - Math.max(l.ua, sg.ua) <= 0.3) return false;
					// and both ends still on about a straight line, so each end gets one straight corridor
					const all = [...x.segs, sg];
					return straight(all.map((g) => [vOf(g), g.ua])) && straight(all.map((g) => [vOf(g), g.ub]));
				});
				if (r) {
					r.segs.push(sg);
					next.push(r);
				} else {
					const nr = { segs: [sg] };
					runs.push(nr);
					next.push(nr);
				}
			}
			open = next;
		}
		// a run of a few lanes along an edge joins the part next to it, rather than getting
		// corridors of its own
		const big = runs.filter((r) => r.segs.length > minLanes);
		if (big.length)
			for (const r of runs) {
				if (r.segs.length > minLanes) continue;
				const v = vOf(r.segs[0]),
					mid = (r.segs[0].ua + r.segs[0].ub) / 2;
				const host = big.reduce((x, y) => {
					const d = (q: Run) => Math.min(...q.segs.map((g) => Math.abs(vOf(g) - v) + 0.2 * Math.abs((g.ua + g.ub) / 2 - mid)));
					return d(y) < d(x) ? y : x;
				});
				host.segs.push(...r.segs.map((g) => ({ ...g, edge: true })));
			}
		return { th, runs: big.length ? big : runs };
	};
	// the lane direction with the fewest parts, then the fewest lanes
	let best: ReturnType<typeof build> | null = null,
		bestC = Infinity;
	for (let deg = 0; deg < 180; deg += 3) {
		const b = build((deg * Math.PI) / 180),
			n = b.runs.reduce((k, r) => k + r.segs.length, 0),
			// every lane costs a turn-around and its share of two corridors, every part its corner zones
			c = b.runs.length * 12 + n * 6;
		if (c < bestC) {
			bestC = c;
			best = b;
		}
	}
	const { th, runs } = best!;
	const u: Pt = [Math.cos(th), Math.sin(th)];
	const half = s / 2 + 0.02;
	const parts: Part[] = runs.map((r) => ({ rings: unionAll(r.segs.map((g) => rectOf(g.a, g.b, half)), rings), th }));
	// a corridor across each end: each lane's first and last wc
	type Band = { polys: Pt[][]; ends: Pt[]; ins: number[]; ws: number[]; lo: number; hi: number; runs: Set<number> };
	const bands: Band[] = [];
	const nn0: Pt = [-u[1], u[0]];
	const along0 = (g: { a: Pt; b: Pt }) => ((g.a[0] + g.b[0]) / 2) * nn0[0] + ((g.a[1] + g.b[1]) / 2) * nn0[1];
	// an end with no corridor: the lanes there run on to the edge and back out
	const open = new Set<string>();
	/** where the corridor's outer edge meets each lane (run:lane:end), and the tips beyond it */
	const cpos = new Map<string, number>();
	const stubs: Pt[][] = [],
		stubRun: number[] = [];
	for (const [ri, r] of runs.entries())
		for (const end of [0, 1]) {
			// lanes side by side whose ends line up; where the ends jump (a step in the edge, or a
			// sliver joined on), the corridor stops
			const order = r.segs.map((g, i) => i).sort((a, b) => along0(r.segs[a]) - along0(r.segs[b]));
			const at = (i: number) => (end ? r.segs[i].ub : r.segs[i].ua);
			const chunks: number[][] = [];
			for (const i of order) {
				const c = chunks[chunks.length - 1];
				if (c && Math.abs(at(i) - at(c[c.length - 1])) <= jump) c.push(i);
				else chunks.push([i]);
			}
			for (const c of chunks) {
				if (c.length <= minLanes) {
					for (const i of c) open.add(`${ri}:${i}:${end}`);
					continue;
				}
				const polys: Pt[][] = [],
					ends: Pt[] = [],
					ins: number[] = [],
					ws: number[] = [];
				// the corridor runs straight across: a line fitted to the lane ends, moved in until every
				// lane reaches it (a pointed or bent end gets a straight corridor below the point, and the
				// tips beyond are cleared afterwards by short passes out from it)
				const vs = c.map((i) => along0(r.segs[i])),
					ats = c.map(at),
					mv = vs.reduce((x, y) => x + y, 0) / vs.length,
					ma = ats.reduce((x, y) => x + y, 0) / ats.length;
				let sxy = 0,
					sxx = 0;
				vs.forEach((v, j) => {
					sxy += (v - mv) * (ats[j] - ma);
					sxx += (v - mv) * (v - mv);
				});
				const slope = sxx > 1e-9 ? sxy / sxx : 0;
				const res = vs.map((v, j) => ats[j] - (ma + slope * (v - mv)));
				const shift = end ? Math.min(...res) : Math.max(...res);
				for (const [j, i] of c.entries()) {
					const g = r.segs[i];
					const L = g.ub - g.ua,
						w = Math.min(wc, L / 2);
					const cu = ma + shift + slope * (vs[j] - mv); // where the corridor's outer edge meets this lane
					const onLane = (uu: number): Pt => [g.a[0] + u[0] * (uu - g.ua), g.a[1] + u[1] * (uu - g.ua)];
					cpos.set(`${ri}:${i}:${end}`, cu);
					const p = onLane(cu),
						q = onLane(end ? cu - w : cu + w);
					polys.push(rectOf(p, q, half));
					ends.push(onLane(end ? cu - w / 2 : cu + w / 2));
					ins.push(end ? -1 : 1);
					ws.push(w);
					// the tip beyond the corridor, plowed out from it
					if (Math.abs((end ? g.ub : g.ua) - cu) > 0.3) {
						stubs.push(end ? [p, g.b] : [p, g.a]);
						stubRun.push(ri);
					}
				}
				const us = c.map(at);
				bands.push({ polys, ends, ins, ws, lo: Math.min(...us), hi: Math.max(...us), runs: new Set([ri]) });
			}
		}
	// join bands that touch and sit on about the same line
	const n: Pt = [-u[1], u[0]];
	const along = (p: Pt) => p[0] * n[0] + p[1] * n[1];
	const groups: Band[] = [];
	for (const b of bands) {
		const g = groups.find((x) => ![...b.runs].some((ri) => x.runs.has(ri)) && x.ends.some((e) => b.ends.some((f) => Math.abs(along(e) - along(f)) <= s * 1.5 && Math.abs(e[0] * u[0] + e[1] * u[1] - (f[0] * u[0] + f[1] * u[1])) <= wc)));
		if (g) {
			g.polys.push(...b.polys);
			g.ends.push(...b.ends);
			g.ins.push(...b.ins);
			g.ws.push(...b.ws);
			g.lo = Math.min(g.lo, b.lo);
			g.hi = Math.max(g.hi, b.hi);
			for (const ri of b.runs) g.runs.add(ri);
		} else groups.push({ polys: [...b.polys], ends: [...b.ends], ins: [...b.ins], ws: [...b.ws], lo: b.lo, hi: b.hi, runs: new Set(b.runs) });
	}
	const corridors = groups.map((g) => ({ rings: unionAll(g.polys, rings), th }));
	// a spin zone near each end of a corridor, on its middle line, as far out as a full spin fits
	const zones: Pt[] = [];
	const gz: Pt[][] = [];
	for (const g of groups) {
		const es = g.ends.slice().sort((a, b) => along(a) - along(b));
		const first = es[0],
			last = es[es.length - 1];
		const span = along(last) - along(first) + 2 * hw;
		const inward = (p: Pt, sg: number): Pt => {
			const want = rz - hw; // from the lane's middle to where the circle clears the corridor's end
			// the nearest corridor middle point that far in
			const tgt = along(p) + sg * want;
			return es.reduce((x, y) => (Math.abs(along(y) - tgt) < Math.abs(along(x) - tgt) ? y : x));
		};
		if (span <= 2 * rz + 0.2) {
			zones.push(es[Math.floor(es.length / 2)]);
			gz.push([es[Math.floor(es.length / 2)]]);
		} else {
			zones.push(inward(first, 1), inward(last, -1));
			gz.push([inward(first, 1), inward(last, -1)]);
		}
	}
	const setup: Pt[][] = [],
		setupKind: CorridorPlan['setupKind'] = [],
		lanes: Pt[][] = [],
		full: Pt[][] = [],
		laneRun: number[] = [];
	// three passes along each corridor, from zone to zone
	const out: CorridorPlan['groups'] = [];
	for (const [gi, g] of groups.entries()) {
		const ix = g.ends.map((_, i) => i).sort((a, b) => along(g.ends[a]) - along(g.ends[b]));
		const passes: Pt[][] = [];
		// the middle one first: it runs from zone to zone
		for (const k of [0, -1, 1]) {
			const pl = ix.map((i): Pt => [g.ends[i][0] + u[0] * g.ins[i] * k * (g.ws[i] / 3), g.ends[i][1] + u[1] * g.ins[i] * k * (g.ws[i] / 3)]);
			if (pl.length >= 2) {
				setup.push(pl);
				setupKind.push('corridor');
				passes.push(pl);
			}
		}
		out.push({ zones: gz[gi], passes, runs: [...g.runs] });
	}
	// the outer lane of each part links its two corridors; the rest are plowed between them
	// the three outer lanes on each side of a part, plowed full length, link its corridors and
	// clear the corner spin zones where they meet them
	for (const [ri, r] of runs.entries()) {
		const vs = r.segs.map((g) => along([(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]));
		const rank = vs.map((v) => vs.filter((w) => w < v).length);
		const nL = vs.length,
			k = Math.max(1, Math.ceil((rz + hw) / s));
		r.segs.forEach((g, i) => {
			if (links && (rank[i] < k || rank[i] >= nL - k)) {
				setup.push([g.a, g.b]);
				setupKind.push('link');
				return;
			}
			const w = Math.min(wc, (g.ub - g.ua) / 2),
				c0 = cpos.get(`${ri}:${i}:0`),
				c1 = cpos.get(`${ri}:${i}:1`),
				u0 = c0 === undefined ? g.ua : c0 + w,
				u1 = c1 === undefined ? g.ub : c1 - w;
			if (u1 - u0 > 0.3) {
				lanes.push([[g.a[0] + u[0] * (u0 - g.ua), g.a[1] + u[1] * (u0 - g.ua)], [g.a[0] + u[0] * (u1 - g.ua), g.a[1] + u[1] * (u1 - g.ua)]]);
				full.push([g.a, g.b]);
				laneRun.push(ri);
			}
		});
	}
	return { th, parts, corridors, zones, setup, setupKind, lanes, full, groups: out, stubs, laneRun, stubRun };
}
