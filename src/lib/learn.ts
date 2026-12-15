// Learning for the free planner: random driveway shapes to practise on, and the training of its
// model (FreeModel) from the routes its own search found. The model only ranks the moves the
// planner offers and guesses the work left; every move is still checked against the rules.
import type { Area, FreeModel, FreeRecord, Pt } from './planner';
import { FREE_V0, FREE_W0 } from './planner';

export type Rnd = () => number;
export function rng(seed: number): Rnd {
	let a = seed * 2654435761 + 0x9e3779b9;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
}

export interface Practice {
	name: string;
	area: Area;
	entry: Pt;
	dock: Pt;
}

const rot = (p: Pt, a: number): Pt => [p[0] * Math.cos(a) - p[1] * Math.sin(a), p[0] * Math.sin(a) + p[1] * Math.cos(a)];

/** a random driveway-like area: rectangles, L, T and U shapes, tapers and blobs, 20 to 400 m²,
 *  with throw lines on one to three sides and a dock just outside one edge */
export function randomShape(rnd: Rnd, i = 0): Practice {
	const kind = Math.floor(rnd() * 6);
	const W = 4 + rnd() * 16,
		H = 4 + rnd() * 22;
	let outer: Pt[];
	let name: string;
	if (kind === 0) {
		name = 'rect';
		outer = [[0, 0], [W, 0], [W, H], [0, H]];
	} else if (kind === 1) {
		name = 'L';
		const a = W * (0.3 + rnd() * 0.4),
			b = H * (0.3 + rnd() * 0.4);
		outer = [[0, 0], [W, 0], [W, b], [a, b], [a, H], [0, H]];
	} else if (kind === 2) {
		name = 'T';
		const a = W * (0.25 + rnd() * 0.2),
			b = W * (0.55 + rnd() * 0.2),
			c = H * (0.6 + rnd() * 0.25);
		outer = [[a, 0], [b, 0], [b, c], [W, c], [W, H], [0, H], [0, c], [a, c]];
	} else if (kind === 3) {
		name = 'U';
		const a = W * (0.25 + rnd() * 0.15),
			b = W * (0.6 + rnd() * 0.15),
			c = H * (0.3 + rnd() * 0.3);
		outer = [[0, 0], [W, 0], [W, H], [b, H], [b, c], [a, c], [a, H], [0, H]];
	} else if (kind === 4) {
		name = 'taper';
		const d = (rnd() - 0.5) * W * 0.8,
			t = W * (0.3 + rnd() * 0.5);
		outer = [[0, 0], [W, 0], [W / 2 + d + t / 2, H], [W / 2 + d - t / 2, H]];
	} else {
		name = 'blob';
		const n = 5 + Math.floor(rnd() * 6);
		outer = [];
		for (let k = 0; k < n; k++) {
			const a = (k / n) * 2 * Math.PI + (rnd() - 0.5) * (Math.PI / n);
			const r = 0.6 + rnd() * 0.4;
			outer.push([(W / 2) * r * Math.cos(a), (H / 2) * r * Math.sin(a)]);
		}
	}
	const ang = rnd() * Math.PI * 2;
	outer = outer.map((p) => rot(p, ang));
	// counter-clockwise, as the planner draws them
	let sa = 0;
	for (let k = 0; k < outer.length; k++) {
		const p = outer[k],
			q = outer[(k + 1) % outer.length];
		sa += p[0] * q[1] - q[0] * p[1];
	}
	if (sa < 0) outer.reverse();
	const n = outer.length;
	const lenE = (k: number) => Math.hypot(outer[(k + 1) % n][0] - outer[k][0], outer[(k + 1) % n][1] - outer[k][1]);
	// throw lines: a few of the longer edges
	const order = [...Array(n).keys()].sort((a, b) => lenE(b) - lenE(a));
	const nt = 1 + Math.floor(rnd() * Math.min(3, n - 1));
	const throwEdges = order.slice(0, Math.max(1, Math.floor(nt + rnd() * 0.5))).filter(() => rnd() < 0.85);
	if (!throwEdges.length) throwEdges.push(order[0]);
	// dock outside an edge that isn't a throw line where one exists, with room to drive in at least 3 m
	const nonThrow = [...Array(n).keys()].filter((k) => !throwEdges.includes(k) && lenE(k) > 1.5);
	const edges = nonThrow.length ? nonThrow : [...Array(n).keys()];
	const inPoly = (q: Pt) => {
		let c = false;
		for (let k = 0, j = n - 1; k < n; j = k++) {
			const a = outer[k],
				b = outer[j];
			if (a[1] > q[1] !== b[1] > q[1] && q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
		}
		return c;
	};
	let m: Pt = [0, 0],
		out: Pt = [0, 1];
	for (let tryN = 0; tryN < 40; tryN++) {
		const e = edges[Math.floor(rnd() * edges.length)];
		const a = outer[e],
			b = outer[(e + 1) % n];
		const t = 0.2 + rnd() * 0.6;
		m = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
		const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
		out = [(b[1] - a[1]) / L, -(b[0] - a[0]) / L]; // right of a counter-clockwise edge is outside
		let ok = true;
		// straight in for 4 m, with 1.5 m to each side once inside (room to turn)
		for (let d = 0.3; d <= 4; d += 0.3) if (!inPoly([m[0] - out[0] * d, m[1] - out[1] * d])) ok = false;
		for (const sd of [-1.5, 1.5]) if (!inPoly([m[0] - out[0] * 2.5 + out[1] * sd, m[1] - out[1] * 2.5 - out[0] * sd])) ok = false;
		if (ok) break;
	}
	return {
		name: `${name}${i}`,
		area: { outer, holes: [], throwEdges },
		entry: [m[0] - out[0] * 0.5, m[1] - out[1] * 0.5],
		dock: [m[0] + out[0] * 2, m[1] + out[1] * 2]
	};
}

export const startModel = (): FreeModel => ({ w: [...FREE_W0], v: [...FREE_V0] });

/** One round of training on recorded routes:
 *  - the move scores, so the move the good route took scores lowest among those on offer
 *    (softmax cross-entropy over the offer);
 *  - the guess of the work left, against what the route really still drove (squared error,
 *    weighted down for long remainders). */
export function train(model: FreeModel, recs: FreeRecord[], epochs = 200, lr = 0.05, l2 = 1e-3): { model: FreeModel; policyLoss: number; valueErr: number } {
	const w = [...model.w],
		v = [...model.v];
	const steps = recs.flatMap((r) => r.steps.filter((st) => st.pick >= 0 && st.cand.length > 1));
	const vals = recs.flatMap((r) => r.steps.map((st) => ({ g: st.state, y: r.cost - st.costAt })));
	let policyLoss = 0,
		valueErr = 0;
	// Adam for both
	const mw = w.map(() => 0),
		sw = w.map(() => 0),
		mv = v.map(() => 0),
		sv = v.map(() => 0);
	for (let ep = 1; ep <= epochs; ep++) {
		const gw = w.map(() => 0),
			gv = v.map(() => 0);
		policyLoss = 0;
		for (const st of steps) {
			const sc = st.cand.map((f) => -f.reduce((a, x, i) => a + x * (w[i] ?? 0), 0));
			const mx = Math.max(...sc);
			const ex = sc.map((x) => Math.exp(x - mx));
			const Z = ex.reduce((a, b) => a + b, 0);
			policyLoss -= Math.log(ex[st.pick] / Z);
			// -log p_pick = w·f_pick + log sum_c exp(-w·f_c), so its gradient is f_pick - sum_c p_c f_c
			for (let c = 0; c < st.cand.length; c++) {
				const p = ex[c] / Z;
				for (let i = 0; i < w.length; i++) gw[i] -= p * (st.cand[c][i] ?? 0);
			}
			for (let i = 0; i < w.length; i++) gw[i] += st.cand[st.pick][i] ?? 0;
		}
		valueErr = 0;
		for (const x of vals) {
			const h = x.g.reduce((a, gi, i) => a + gi * (v[i] ?? 0), 0);
			const wt = 1 / (10 + x.y);
			valueErr += Math.abs(h - x.y);
			for (let i = 0; i < v.length; i++) gv[i] += 2 * wt * (h - x.y) * (x.g[i] ?? 0);
		}
		const nP = Math.max(1, steps.length),
			nV = Math.max(1, vals.length);
		const b1 = 0.9,
			b2 = 0.999;
		for (let i = 0; i < w.length; i++) {
			const g = gw[i] / nP + l2 * (w[i] - (FREE_W0[i] ?? 0));
			mw[i] = b1 * mw[i] + (1 - b1) * g;
			sw[i] = b2 * sw[i] + (1 - b2) * g * g;
			w[i] -= (lr * (mw[i] / (1 - b1 ** ep))) / (Math.sqrt(sw[i] / (1 - b2 ** ep)) + 1e-8);
		}
		for (let i = 0; i < v.length; i++) {
			const g = gv[i] / nV;
			mv[i] = b1 * mv[i] + (1 - b1) * g;
			sv[i] = b2 * sv[i] + (1 - b2) * g * g;
			v[i] -= (lr * (mv[i] / (1 - b1 ** ep))) / (Math.sqrt(sv[i] / (1 - b2 ** ep)) + 1e-8);
		}
		policyLoss /= nP;
		valueErr /= nV;
	}
	return { model: { w, v }, policyLoss, valueErr };
}
