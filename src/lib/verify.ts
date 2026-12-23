// The rule checker: replays a finished run move by move on its own grid, independent of the planners
// that made it, and lists every place it breaks Keith's rules.
//
// Rules checked:
// - spin: a spin only where the body's sweep (or its whole spin circle) is over cleared ground
// - backInSnow: backing up only over cleared ground, never into snow
// - backOverEdge: never backing out over an area's edge (pathways and the dock are fine)
// - longBack: back only a little (a turning space and forwards instead of backing down a whole path)
// - driveOnSnow: a drive (not plowing) only over cleared ground
// - tightCurve: no curve tighter than the fresh-snow curve setting while plowing fresh snow (the fan
//   prongs of Ideal with turning spaces use their own Fan curve setting)

import type { Pt, Step } from './planner';

export type Rule = 'spin' | 'backInSnow' | 'backOverEdge' | 'longBack' | 'driveOnSnow' | 'tightCurve';

export interface Violation {
	rule: Rule;
	/** index of the move in the run's steps */
	step: number;
	at: Pt;
	note: string;
}

export const RULE_TEXT: Record<Rule, string> = {
	spin: 'spins on snow',
	backInSnow: 'backs into snow',
	backOverEdge: 'backs out over an edge',
	longBack: 'long back-ups down a cleared path',
	driveOnSnow: 'drives over snow without plowing',
	tightCurve: 'curves too tight on fresh snow'
};

export interface VerifyInput {
	steps: Step[];
	areas: { outer: Pt[]; holes: Pt[][] }[];
	paths: Pt[][];
	dock: Pt | null;
	/** clearing width, machine length and width, fresh-snow curve radius, fan curve radius (m) */
	width: number;
	machineLen: number;
	machineWid: number;
	/** distance from the blower's front to the middle of the tracks (the spin centre) */
	back: number;
	radius: number;
	fanRadius: number;
	/** longest back-up allowed down a cleared path (m) */
	maxBack?: number;
}

const CELL = 0.1;
// a few small slivers of snow don't stop a spin or a back-up (Keith): about 1 sq ft
const SLIVER = 0.1;

function inRing(p: Pt, r: Pt[]) {
	let c = false;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
		const a = r[i],
			b = r[j];
		if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
	}
	return c;
}
function segDist(p: Pt, a: Pt, b: Pt) {
	const ex = b[0] - a[0],
		ey = b[1] - a[1],
		L2 = ex * ex + ey * ey || 1,
		t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / L2));
	return Math.hypot(p[0] - a[0] - ex * t, p[1] - a[1] - ey * t);
}
const len = (pts: Pt[]) => pts.reduce((s, q, i) => (i ? s + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0), 0);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** Points every `ds` metres along a polyline, with the heading there. */
function walk(pts: Pt[], ds: number): { p: Pt; h: number }[] {
	const out: { p: Pt; h: number }[] = [];
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1],
			b = pts[i],
			L = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (L < 1e-9) continue;
		const h = Math.atan2(b[1] - a[1], b[0] - a[0]),
			n = Math.max(1, Math.ceil(L / ds));
		for (let k = i === 1 ? 0 : 1; k <= n; k++) out.push({ p: [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n], h });
	}
	return out;
}

export function verifyRun(V: VerifyInput): Violation[] {
	const out: Violation[] = [];
	// the grid over everything
	const all: Pt[] = [...V.areas.flatMap((a) => a.outer), ...V.paths.flat(), ...(V.dock ? [V.dock] : [])];
	for (const st of V.steps) for (const q of st.pts) all.push(q);
	if (!all.length) return out;
	const pad = 3;
	const x0 = Math.min(...all.map((q) => q[0])) - pad,
		y0 = Math.min(...all.map((q) => q[1])) - pad,
		nx = Math.ceil((Math.max(...all.map((q) => q[0])) + pad - x0) / CELL),
		ny = Math.ceil((Math.max(...all.map((q) => q[1])) + pad - y0) / CELL);
	const ins = new Uint8Array(nx * ny),
		clr = new Uint8Array(nx * ny);
	for (let j = 0; j < ny; j++)
		for (let i = 0; i < nx; i++) {
			const p: Pt = [x0 + (i + 0.5) * CELL, y0 + (j + 0.5) * CELL];
			if (V.areas.some((a) => inRing(p, a.outer) && !a.holes.some((h) => inRing(p, h)))) ins[j * nx + i] = 1;
		}
	const cell = (p: Pt) => {
		const i = Math.floor((p[0] - x0) / CELL),
			j = Math.floor((p[1] - y0) / CELL);
		return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i;
	};
	const hw = V.width / 2;
	// plowing clears its width; ground outside the areas (pathways) counts as cleared once driven
	const stamp = (pts: Pt[]) => {
		for (const { p, h } of walk(pts, CELL * 0.6)) {
			const n: Pt = [-Math.sin(h), Math.cos(h)];
			for (let v = -hw; v <= hw + 1e-9; v += CELL * 0.6) {
				const k = cell([p[0] + n[0] * v, p[1] + n[1] * v]);
				if (k >= 0) clr[k] = 1;
			}
		}
	};
	const snowAt = (k: number) => k >= 0 && ins[k] === 1 && !clr[k];
	const edgeDist = (p: Pt) => {
		let m = Infinity;
		for (const a of V.areas)
			for (const r of [a.outer, ...a.holes]) for (let i = 0; i < r.length; i++) m = Math.min(m, segDist(p, r[i], r[(i + 1) % r.length]));
		return m;
	};
	const onPath = (p: Pt) => (V.dock && Math.hypot(p[0] - V.dock[0], p[1] - V.dock[1]) < 1.5) || V.paths.some((pp) => pp.some((q, i) => i > 0 && segDist(p, pp[i - 1], q) <= hw + 0.3));
	const insideAny = (p: Pt) => {
		const k = cell(p);
		return k >= 0 && ins[k] === 1;
	};
	/** snow (m²) under a strip of the given half width along pts */
	const snowUnder = (pts: Pt[], half: number) => {
		const seen = new Set<number>();
		let first: Pt | null = null;
		for (const { p, h } of walk(pts, CELL * 0.6)) {
			const n: Pt = [-Math.sin(h), Math.cos(h)];
			for (let v = -half; v <= half + 1e-9; v += CELL * 0.6) {
				const q: Pt = [p[0] + n[0] * v, p[1] + n[1] * v],
					k = cell(q);
				if (snowAt(k) && !seen.has(k)) {
					seen.add(k);
					first ??= q;
				}
			}
		}
		return { m2: seen.size * CELL * CELL, first };
	};
	/** snow (m²) under the body as it turns from h0 to h1 round c (the way given, or the shorter way):
	 *  a cell counts when its centre passes under the body */
	const sweepSnow = (c: Pt, h0: number, h1: number, way?: number) => {
		let d = wrap(h1 - h0);
		if (way && Math.sign(d) !== way && Math.abs(d) > 1e-6) d += way * 2 * Math.PI;
		const n = Math.max(1, Math.ceil(Math.abs(d) / 0.05));
		const front = V.back,
			rear = V.machineLen - V.back,
			side = V.machineWid / 2,
			R = Math.hypot(Math.max(front, rear), side);
		let m2 = 0;
		for (let j = Math.floor((c[1] - R - y0) / CELL); j <= Math.floor((c[1] + R - y0) / CELL); j++)
			for (let i = Math.floor((c[0] - R - x0) / CELL); i <= Math.floor((c[0] + R - x0) / CELL); i++) {
				if (i < 0 || j < 0 || i >= nx || j >= ny || !snowAt(j * nx + i)) continue;
				const dx = x0 + (i + 0.5) * CELL - c[0],
					dy = y0 + (j + 0.5) * CELL - c[1];
				if (dx * dx + dy * dy > R * R) continue;
				for (let s = 0; s <= n; s++) {
					const h = h0 + (d * s) / n,
						a = Math.cos(h) * dx + Math.sin(h) * dy,
						b = -Math.sin(h) * dx + Math.cos(h) * dy;
					if (a <= front && a >= -rear && Math.abs(b) <= side) {
						m2 += CELL * CELL;
						break;
					}
				}
			}
		return m2;
	};
	const circleSnow = (c: Pt, r: number) => {
		let m2 = 0;
		for (let j = Math.floor((c[1] - r - y0) / CELL); j <= Math.floor((c[1] + r - y0) / CELL); j++)
			for (let i = Math.floor((c[0] - r - x0) / CELL); i <= Math.floor((c[0] + r - x0) / CELL); i++) {
				if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
				if (Math.hypot(x0 + (i + 0.5) * CELL - c[0], y0 + (j + 0.5) * CELL - c[1]) > r) continue;
				if (snowAt(j * nx + i)) m2 += CELL * CELL;
			}
		return m2;
	};
	const maxBack = V.maxBack ?? 6;
	const spinR = Math.hypot(V.machineWid / 2, Math.max(V.back, V.machineLen - V.back));
	let backRun = 0,
		backStart = -1;
	const endBack = () => {
		if (backRun > maxBack && backStart >= 0) {
			const st = V.steps[backStart];
			out.push({ rule: 'longBack', step: backStart, at: st.pts[0], note: `backs up ${(backRun / 0.3048).toFixed(0)} ft in one go` });
		}
		backRun = 0;
		backStart = -1;
	};
	let heading: number | null = null;
	V.steps.forEach((st, idx) => {
		if (st.kind === 'pivot') {
			const c = st.at!;
			const h0 = st.from ?? heading ?? st.heading!;
			// it can turn either way: fine if either keeps the body off snow
			if (Math.abs(wrap(st.heading! - h0)) > 1e-3 && circleSnow(c, spinR - CELL) > SLIVER && Math.min(sweepSnow(c, h0, st.heading!, 1), sweepSnow(c, h0, st.heading!, -1)) > SLIVER)
				out.push({ rule: 'spin', step: idx, at: c, note: `spins ${Math.round((Math.abs(wrap(st.heading! - h0)) * 180) / Math.PI)}° with the body over snow` });
			heading = st.heading!;
			return;
		}
		if (st.pts.length < 2) return;
		const L = len(st.pts);
		const path = /pathway|dock/i.test(st.label);
		// a sliver along the blade's edge (one grid cell, 4 in) doesn't count: Keith, small slivers don't
		// block a back-up
		const edgeIn = hw - 2 * CELL;
		if (st.kind === 'reverse') {
			const sn = snowUnder(st.pts, edgeIn);
			if (sn.m2 > SLIVER) out.push({ rule: 'backInSnow', step: idx, at: sn.first!, note: `backs over ${(sn.m2 * 10.764).toFixed(0)} sq ft of snow` });
			// (a hair over, where a lane runs right up to the edge, is the grid, not the machine)
			const outside = walk(st.pts, 0.2).find((q) => !insideAny(q.p) && !onPath(q.p) && edgeDist(q.p) > 0.2);
			if (outside) out.push({ rule: 'backOverEdge', step: idx, at: outside.p, note: 'backs out over the edge of the area' });
			if (!path) {
				if (backStart < 0) backStart = idx;
				backRun += L;
			} else endBack();
		} else {
			endBack();
			if (st.kind === 'transit') {
				const sn = snowUnder(st.pts, edgeIn);
				if (sn.m2 > SLIVER) out.push({ rule: 'driveOnSnow', step: idx, at: sn.first!, note: `drives over ${(sn.m2 * 10.764).toFixed(0)} sq ft of snow without plowing` });
			} else {
				// curves on fresh snow: the turn between the metre before and the metre after each point (about
				// the machine's length, so a jog of a few centimetres isn't read as a sharp turn), where the
				// ground is still snow
				const fan = /prong|turning space|fan|trident/i.test(st.label);
				const lim = (fan ? V.fanRadius : V.radius) * 0.8;
				const w = walk(st.pts, 0.05);
				const win = 20;
				for (let i = win; i + win < w.length; i += 2) {
					const a = w[i - win].p,
						m = w[i].p,
						b = w[i + win].p;
					const dh = Math.abs(wrap(Math.atan2(b[1] - m[1], b[0] - m[0]) - Math.atan2(m[1] - a[1], m[0] - a[0])));
					if (dh < 1e-3) continue;
					const r = (Math.hypot(b[0] - m[0], b[1] - m[1]) + Math.hypot(m[0] - a[0], m[1] - a[1])) / 2 / dh;
					if (r < lim && snowAt(cell(w[i].p))) {
						out.push({ rule: 'tightCurve', step: idx, at: w[i].p, note: `curves at ${(r / 0.3048).toFixed(0)} ft on fresh snow (limit ${((fan ? V.fanRadius : V.radius) / 0.3048).toFixed(0)} ft)` });
						break;
					}
				}
				stamp(st.pts);
			}
		}
		const a = st.pts[st.pts.length - 2],
			b = st.pts[st.pts.length - 1];
		heading = st.h1 ?? (st.kind === 'reverse' ? Math.atan2(a[1] - b[1], a[0] - b[0]) : Math.atan2(b[1] - a[1], b[0] - a[0]));
	});
	endBack();
	return out;
}

/** One line for the warnings: how many times each rule is broken. */
export function summary(v: Violation[]): string | null {
	if (!v.length) return null;
	const n = new Map<Rule, number>();
	for (const x of v) n.set(x.rule, (n.get(x.rule) ?? 0) + 1);
	const parts = [...n].map(([r, c]) => `${c} ${RULE_TEXT[r]}`);
	return `Rule check: this plan breaks your rules ${v.length} time${v.length > 1 ? 's' : ''} (${parts.join(', ')}). Each spot is marked ✕ on the map.`;
}
