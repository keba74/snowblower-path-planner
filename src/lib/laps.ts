// Geometry for the edge laps: rings at a set distance in from the edges, with convex corners rounded
// to the curve radius, split into runs where the ring would turn sharply round an inside corner.
import { inflatePathsD, JoinType, EndType, type PathsD } from 'clipper2-ts';

type Pt = [number, number];

const toD = (rings: Pt[][]): PathsD => rings.map((r) => r.map(([x, y]) => ({ x, y })));
const fromD = (p: PathsD): Pt[][] => p.map((r) => r.map((q) => [q.x, q.y] as Pt)).filter((r) => r.length >= 3);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export function signedArea(r: Pt[]): number {
	let a = 0;
	for (let i = 0; i < r.length; i++) {
		const p = r[i],
			q = r[(i + 1) % r.length];
		a += p[0] * q[1] - q[0] * p[1];
	}
	return a / 2;
}
export const ringsArea = (rings: Pt[][]) => rings.reduce((s, r) => s + signedArea(r), 0);
export const ringLen = (r: Pt[]) => r.reduce((s, p, i) => s + Math.hypot(r[(i + 1) % r.length][0] - p[0], r[(i + 1) % r.length][1] - p[1]), 0);
export const ringsLen = (rings: Pt[][]) => rings.reduce((s, r) => s + ringLen(r), 0);

/** Outer edge counter-clockwise and no-go zones clockwise, so the area is always on the left. */
export function shapeRings(outer: Pt[], holes: Pt[][]): Pt[][] {
	const o = signedArea(outer) >= 0 ? outer.slice() : outer.slice().reverse();
	return [o, ...holes.filter((h) => h.length >= 3).map((h) => (signedArea(h) <= 0 ? h.slice() : h.slice().reverse()))];
}

/** Everything at least d in from the edges (d < 0 grows it), with round corners where it grows. */
export function inset(rings: Pt[][], d: number): Pt[][] {
	if (!rings.length) return [];
	return fromD(inflatePathsD(toD(rings), -d, JoinType.Round, EndType.Polygon, 2, 3, 0.01));
}

/** The ring c in from the edges, with every outward corner rounded to radius rho. */
export const roundedRing = (rings: Pt[][], c: number, rho: number) => inset(inset(rings, c + rho), -rho);

function resample(ring: Pt[], step: number): Pt[] {
	const out: Pt[] = [];
	for (let i = 0; i < ring.length; i++) {
		const a = ring[i],
			b = ring[(i + 1) % ring.length],
			L = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (L < 1e-6) continue;
		const n = Math.max(1, Math.ceil(L / step));
		for (let k = 0; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
	}
	return out;
}

export interface LapRing {
	/** closed ring, area on the left */
	v: Pt[];
	/** the stretches between sharp inside corners, as vertex index ranges (i1 may pass the end and wrap); none: one closed loop */
	runs: [number, number][];
}

/** Split a ring where it turns right (round an inside corner) more sharply than radius rho. */
export function lapRing(ring: Pt[], rho: number): LapRing {
	const v = resample(ring, 0.25),
		N = v.length;
	const h = v.map((p, i) => Math.atan2(v[(i + 1) % N][1] - p[1], v[(i + 1) % N][0] - p[0]));
	const turn = v.map((_, i) => wrap(h[i] - h[(i - 1 + N) % N]));
	const seg = (i: number) => Math.hypot(v[(i + 1) % N][0] - v[i][0], v[(i + 1) % N][1] - v[i][1]);
	// start the scan just after a vertex that isn't turning right, so no section wraps round the start
	let s0 = turn.findIndex((t) => t > -0.02);
	if (s0 < 0) return { v, runs: [] };
	const sections: [number, number][] = [];
	let i = 1;
	while (i <= N) {
		const k = (s0 + i) % N;
		if (turn[k] > -0.02) {
			i++;
			continue;
		}
		// a stretch of right turns, allowing short straight gaps
		let j = i,
			ang = 0,
			L = 0,
			last = i;
		while (j <= N) {
			const kk = (s0 + j) % N;
			if (turn[kk] <= -0.02) {
				ang -= turn[kk];
				last = j;
			} else if (L > 0 && j - last > 2) break;
			L += seg(kk);
			j++;
		}
		const lenSec = Math.max(0.05, L - (j - 1 - last) * 0.25);
		if (ang > (20 * Math.PI) / 180 && lenSec / ang < rho * 0.9) sections.push([s0 + i, s0 + last]);
		i = last + 1;
	}
	if (!sections.length) return { v, runs: [] };
	const runs: [number, number][] = [];
	for (let q = 0; q < sections.length; q++) {
		const a = sections[q][1],
			b = q + 1 < sections.length ? sections[q + 1][0] : sections[0][0] + N;
		if (b - a >= 2) runs.push([a, b]);
	}
	return { v, runs };
}

/**
 * Points of a ring stretch, each pushed out (to the right of travel, toward the edge) by o(i).
 * Indices may run past the end of the ring and wrap; closed rings use the corner bisector.
 */
export function offsetStretch(v: Pt[], i0: number, i1: number, o: (i: number) => number): Pt[] {
	const N = v.length,
		at = (i: number) => v[((i % N) + N) % N];
	const out: Pt[] = [];
	for (let i = i0; i <= i1; i++) {
		const p = at(i),
			a = at(i - 1),
			b = at(i + 1);
		const t1 = norm([p[0] - a[0], p[1] - a[1]]),
			t2 = norm([b[0] - p[0], b[1] - p[1]]);
		const r1: Pt = [t1[1], -t1[0]],
			r2: Pt = [t2[1], -t2[0]];
		let bis = norm([r1[0] + r2[0], r1[1] + r2[1]]);
		if (!isFinite(bis[0])) bis = r2;
		const m = 1 / Math.max(0.35, bis[0] * r2[0] + bis[1] * r2[1]);
		const d = o(i) * m;
		out.push([p[0] + bis[0] * d, p[1] + bis[1] * d]);
	}
	return out;
}
function norm(a: Pt): Pt {
	const L = Math.hypot(a[0], a[1]);
	return L > 1e-12 ? [a[0] / L, a[1] / L] : [NaN, NaN];
}
