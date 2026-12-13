// Splitting an area into parts, each plowed back and forth in its own lane direction, the way
// Yarbo's own "Parallel" planner does: a part gets its own direction where that saves enough turns.
import { intersectD, inflatePathsD, simplifyPathsD, FillRule, JoinType, EndType, type PathsD } from 'clipper2-ts';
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
