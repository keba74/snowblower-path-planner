// A run: the dock, pathways and several areas, cleared one after another.
//
// The robot leaves the dock along a pathway into the first area, clears it with the single-area
// planner, then drives over that cleared ground to the start of each pathway onward, plows the
// pathway forward into the next area, clears that, and so on. Coming home it backs up along
// pathways it has already plowed. Where an area has several pathways onward, the farthest branch
// goes first. The robot never reverses onto snow it hasn't plowed.

import { verifyRun, summary, type Violation } from './verify';
import { plan, STUCK_R, slice, pointAt, centreSpins, pivotBack, spinRadius, inside, polyLen, spinOK, cellAt, arc, Heap, type Pt, type Step, type Grid, type PlanOptions, type PlanResult, type ThrowMark, type Block } from './planner';

export interface AreaXY {
	id: string;
	name: string;
	outer: Pt[];
	holes: Pt[][];
	throwEdges: number[];
	stuck?: Pt[];
	blocks?: Block[];
}

export interface PathXY {
	id: string;
	name: string;
	pts: Pt[];
}

export interface AreaReport {
	id: string;
	name: string;
	coverage: number;
	areaM2: number;
	error?: string;
}

export interface RunStats {
	coverage: number;
	areaM2: number;
	plowD: number;
	revD: number;
	trD: number;
	pathD: number;
	pivots: number;
	fieldSpins: number;
	passes: number;
	secondPasses: number;
	added: number;
	snowOut: number;
	snowLeft: number;
	snowWrong: number;
	badSpin: number;
	/** all spinning, in quarter turns */
	turns: number;
	/** battery estimate: metres driven, with a 90° spin counted as 3 ft */
	effort: number;
	/** driving or plowing over ground that is already cleared */
	overD: number;
	/** places the rule checker found the run breaking a rule */
	ruleBreaks: number;
}

export interface RunResult {
	steps: Step[];
	grids: Grid[];
	warnings: string[];
	stats: RunStats;
	areas: AreaReport[];
	/** run areas that no chain of pathways from the dock reaches */
	unreached: string[];
	/** where the finished run breaks the rules (the rule checker, independent of the planners) */
	violations: Violation[];
}

type Node = 'dock' | string;

const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
const mul = (a: Pt, s: number): Pt => [a[0] * s, a[1] * s];
const len = (a: Pt) => Math.hypot(a[0], a[1]);
const angOf = (v: Pt) => Math.atan2(v[1], v[0]);
const dir = (a: number): Pt => [Math.cos(a), Math.sin(a)];
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

function segDist(p: Pt, a: Pt, b: Pt) {
	const e = sub(b, a),
		L2 = e[0] * e[0] + e[1] * e[1] || 1e-12;
	const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1]) / L2));
	return len(sub(p, add(a, mul(e, t))));
}
function nearArea(p: Pt, a: AreaXY, tol: number) {
	if (inside(p, { outer: a.outer, holes: [] })) return true;
	return a.outer.some((q, i) => segDist(p, q, a.outer[(i + 1) % a.outer.length]) <= tol);
}

/**
 * A pathway drawn to stop just short of an area (or ending right on its edge) is carried on
 * along its last stretch, up to 5 m, until it is half a metre inside.
 */
export function extendInto(pts: Pt[], areas: { outer: Pt[]; holes: Pt[][] }[]): Pt[] {
	if (pts.length < 2) return pts;
	const b = pts[pts.length - 1],
		a = pts[pts.length - 2],
		L = len(sub(b, a));
	if (L < 1e-6) return pts;
	const u = mul(sub(b, a), 1 / L);
	const deep = (q: Pt) => areas.some((A) => inside(q, A) && inside(add(q, mul(u, -0.5)), A));
	if (deep(b)) return pts;
	for (let t = 0.1; t <= 5.5; t += 0.1) {
		const q = add(b, mul(u, t));
		if (deep(q)) return pts.slice(0, -1).concat([q]);
	}
	return pts;
}

/** Round every corner of a pathway with the gentlest arc that fits; reports corners tighter than R. */
function fillet(pts: Pt[], R: number): { pts: Pt[]; tight: boolean } {
	if (pts.length < 3) return { pts: pts.slice(), tight: false };
	const out: Pt[] = [pts[0]];
	let tight = false;
	for (let i = 1; i < pts.length - 1; i++) {
		const a = pts[i - 1],
			b = pts[i],
			c = pts[i + 1];
		const h1 = angOf(sub(b, a)),
			h2 = angOf(sub(c, b)),
			th = wrap(h2 - h1);
		if (Math.abs(th) < 1e-3) {
			out.push(b);
			continue;
		}
		const room = Math.min(len(sub(b, a)), len(sub(c, b))) / 2;
		let r = R,
			T = r * Math.tan(Math.abs(th) / 2);
		if (T > room) {
			r = room / Math.tan(Math.abs(th) / 2);
			T = room;
			tight = true;
		}
		const start = add(b, mul(dir(h1), -T));
		out.push(...arc(start, h1, th, r));
	}
	out.push(pts[pts.length - 1]);
	return { pts: out, tight };
}

/** Min-heap of (priority, value). */

function headingAtEnd(pts: Pt[]) {
	return angOf(sub(pts[pts.length - 1], pts[pts.length - 2]));
}

export function buildRun(
	areas: AreaXY[],
	paths: PathXY[],
	dock: Pt | null,
	runAreaIds: string[],
	opts: Partial<PlanOptions>,
	full: Required<Pick<PlanOptions, 'radius' | 'width' | 'throwDist' | 'machineLen' | 'machineWid'>>,
	/** per-area plan settings on top of opts (the optimiser's choices), by area id */
	areaOpts: Record<string, Partial<PlanOptions>> = {}
): RunResult {
	const warnings: string[] = [];
	const byId = new Map(areas.map((a) => [a.id, a]));
	const runSet = new Set(runAreaIds.filter((id) => byId.has(id)));
	const halfFoot = spinRadius(full.machineLen, full.machineWid);
	/** Keith's rule (on unless unticked, not the Ideal): forwards home, turning round to back into the dock */
	const fwdHome = opts.turnFirst !== false && opts.mode !== 'ideal';
	const empty: RunResult = {
		steps: [],
		grids: [],
		warnings,
		areas: [],
		unreached: [...runSet].map((id) => byId.get(id)!.name),
		violations: [],
		stats: { coverage: 0, areaM2: 0, plowD: 0, revD: 0, trD: 0, pathD: 0, pivots: 0, fieldSpins: 0, passes: 0, secondPasses: 0, added: 0, snowOut: 0, snowLeft: 0, snowWrong: 0, badSpin: 0, turns: 0, effort: 0, overD: 0, ruleBreaks: 0 }
	};
	if (!dock) {
		warnings.push('Set the dock, then draw a pathway from it into an area.');
		return empty;
	}

	// ----- what each pathway connects -----
	const nodeAt = (p: Pt, isStart: boolean): Node | null => {
		if (isStart && len(sub(p, dock)) < 3) return 'dock';
		for (const a of areas) if (inside(p, a)) return a.id;
		for (const a of areas) if (nearArea(p, a, 1.5)) return a.id;
		if (!isStart && len(sub(p, dock)) < 3) return 'dock';
		return null;
	};
	interface Link {
		path: PathXY;
		from: Node;
		to: Node;
		pts: Pt[]; // oriented from -> to
	}
	const links: Link[] = [];
	for (const p0 of paths) {
		if (p0.pts.length < 2) continue;
		// both ends are carried into the area they stop short of, unless the start is at the dock
		let pts = extendInto(p0.pts, areas);
		if (len(sub(pts[0], dock)) >= 3) pts = extendInto(pts.slice().reverse(), areas).reverse();
		const p = { ...p0, pts };
		const a = nodeAt(p.pts[0], true),
			b = nodeAt(p.pts[p.pts.length - 1], false);
		if (!a || !b || a === b) {
			warnings.push(`Pathway “${p.name}” doesn't join the dock or an area to another area at both ends.`);
			continue;
		}
		links.push({ path: p, from: a, to: b, pts: p.pts });
		if (b !== 'dock') links.push({ path: p, from: b, to: a, pts: p.pts.slice().reverse() });
	}

	// ----- shortest pathway tree from the dock, through run areas only -----
	const dist = new Map<Node, number>([['dock', 0]]);
	const via = new Map<string, Link>();
	const queue: Node[] = ['dock'];
	while (queue.length) {
		queue.sort((x, y) => dist.get(x)! - dist.get(y)!);
		const n = queue.shift()!;
		for (const l of links) {
			if (l.from !== n || l.to === 'dock' || !runSet.has(l.to)) continue;
			const d = dist.get(n)! + polyLen(l.pts);
			if (d < (dist.get(l.to) ?? Infinity)) {
				dist.set(l.to, d);
				via.set(l.to, l);
				queue.push(l.to);
			}
		}
	}
	const unreached = [...runSet].filter((id) => !via.has(id)).map((id) => byId.get(id)!.name);
	if (unreached.length) warnings.push(`No pathway reaches ${unreached.map((n) => `“${n}”`).join(', ')}. Draw one from the dock or from an area in this run.`);
	const children = (n: Node) => [...via.entries()].filter(([, l]) => l.from === n).map(([id]) => id);
	// farthest branch first: the deepest pathway distance in each subtree
	const reach = (id: string): number => Math.max(dist.get(id)!, ...children(id).map(reach));

	// ----- plan each reached area from where its pathway comes in -----
	interface AreaPlan {
		area: AreaXY;
		res: PlanResult;
		link: Link;
		pathPts: Pt[]; // pathway as driven, filleted, ending at the entry
	}
	const plans = new Map<string, AreaPlan>();
	const reports: AreaReport[] = [];
	for (const [id, link] of via) {
		const area = byId.get(id)!;
		// cut the pathway where it first comes inside the area, a little way in
		const raw = link.pts;
		let cut: Pt[] | null = null;
		outer: for (let i = 1; i < raw.length; i++) {
			const a = raw[i - 1],
				b = raw[i],
				L = len(sub(b, a));
			for (let t = 0; t <= L; t += 0.05) {
				const q = add(a, mul(sub(b, a), t / L));
				if (inside(q, area)) {
					const q2 = add(q, mul(sub(b, a), Math.min(0.3, L - t) / L));
					cut = raw.slice(0, i).concat([inside(q2, area) ? q2 : q]);
					break outer;
				}
			}
		}
		if (!cut || cut.length < 2) {
			reports.push({ id, name: area.name, coverage: 0, areaM2: 0, error: 'Its pathway never gets inside it.' });
			continue;
		}
		const f = fillet(cut, full.radius);
		if (f.tight) warnings.push(`Pathway “${link.path.name}” has a corner tighter than your curve radius; it is rounded as much as it fits.`);
		let pathPts = f.pts;
		const entry = pathPts[pathPts.length - 1],
			h = headingAtEnd(pathPts);
		const ao = { ...opts, ...(areaOpts[id] ?? {}) };
		// Keith's rule: where the run goes on from here to other areas, it waits on the turning pad
		// rather than driving out and back in again
		const stay = fwdHome && children(id).length > 0;
		let res = plan(area, entry, { ...ao, entryHeading: h, stayAtHub: stay }, null);
		// Too little room straight ahead (a small area, or a pathway aimed at a near edge):
		// curve the end of the pathway toward open ground, as gently as fits.
		if ('error' in res && res.error.startsWith('Driving straight in')) {
			let tries = 0;
			bend: for (const deg of [20, -20, 40, -40, 60, -60, 90, -90])
				for (const Rr of [full.radius, full.radius / 2, 0.6]) {
					if (Rr > full.radius) continue;
					const th = (deg * Math.PI) / 180,
						a = arc(entry, h, th, Rr);
					if (!a.every((q) => inside(q, area))) continue;
					if (tries++ > 10) break bend;
					const r2 = plan(area, a[a.length - 1], { ...ao, entryHeading: h + th, stayAtHub: stay }, null);
					if ('error' in r2) continue;
					res = r2;
					pathPts = pathPts.concat(a.slice(1));
					if (Rr < full.radius - 1e-6) warnings.push(`Pathway “${link.path.name}” has to curve tighter than your curve radius to get into ${area.name}.`);
					break bend;
				}
		}
		if ('error' in res) {
			res.error = res.error.replace('Driving straight in from the dock', 'Driving straight in along its pathway').replace('Move the dock or the entry point so the line from the dock through the entry runs into open ground.', 'Aim the end of the pathway at open ground in the area.');
			reports.push({ id, name: area.name, coverage: 0, areaM2: 0, error: res.error });
			warnings.push(`${area.name}: ${res.error}`);
			continue;
		}
		plans.set(id, { area, res, link, pathPts });
		reports.push({ id, name: area.name, coverage: res.stats.coverage, areaM2: res.stats.areaM2 });
		for (const w of res.warnings) warnings.push(runSet.size > 1 ? `${area.name}: ${w}` : w);
	}

	// ----- routes over an area's cleared ground, spinning only where the spin circle is clear -----
	// places where the real machine got stuck: no spins near them, on any route
	const allStuck = areas.flatMap((a) => a.stuck ?? []);
	function spinnable(g: Grid, p: Pt) {
		if (allStuck.some((q) => len(sub(q, p)) < halfFoot + STUCK_R)) return false;
		const k = cellAt(g, p);
		// the ideal reference spins anywhere inside the area
		if (opts.mode === 'ideal') return k >= 0 && g.ins[k] === 1;
		return k >= 0 && g.ins[k] === 1 && spinOK(g, p, halfFoot, Infinity);
	}
	function clearLine(g: Grid, a: Pt, b: Pt, needSpin: boolean) {
		const L = len(sub(b, a)),
			n = Math.max(1, Math.ceil(L / (g.cell * 0.7)));
		for (let i = 0; i <= n; i++) {
			const p = add(a, mul(sub(b, a), i / n));
			if (needSpin) {
				if (!spinnable(g, p)) return false;
			} else {
				const k = cellAt(g, p);
				if (k < 0 || !g.ins[k] || g.clr[k] < 0) return false;
			}
		}
		return true;
	}
	/** Waypoints from a to b through spinnable cells (A* on a coarse lattice), or null. */
	function route(g: Grid, a: Pt, b: Pt): Pt[] | null {
		if (clearLine(g, a, b, true)) return [a, b];
		const step = g.cell;
		const x0 = g.x0,
			y0 = g.y0,
			nx = Math.ceil((g.nx * g.cell) / step),
			ny = Math.ceil((g.ny * g.cell) / step);
		const id = (p: Pt) => Math.round((p[1] - y0) / step) * nx + Math.round((p[0] - x0) / step);
		const ctr = (k: number): Pt => [x0 + (k % nx) * step, y0 + Math.floor(k / nx) * step];
		const ok = new Map<number, boolean>();
		const free = (k: number) => {
			let v = ok.get(k);
			if (v === undefined) ok.set(k, (v = spinnable(g, ctr(k))));
			return v;
		};
		const s = id(a),
			t = id(b);
		const gS = new Map<number, number>([[s, 0]]),
			came = new Map<number, number>();
		const open = new Heap();
		open.push(len(sub(a, b)), s);
		const tb = ctr(t);
		while (open.size) {
			const k = open.pop();
			if (k === t) break;
			const i = k % nx,
				j = Math.floor(k / nx);
			for (let di = -1; di <= 1; di++)
				for (let dj = -1; dj <= 1; dj++) {
					if (!di && !dj) continue;
					const ii = i + di,
						jj = j + dj;
					if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
					const kk = jj * nx + ii;
					if (kk !== t && !free(kk)) continue;
					const ng = gS.get(k)! + Math.hypot(di, dj) * step;
					if (ng < (gS.get(kk) ?? Infinity)) {
						gS.set(kk, ng);
						came.set(kk, k);
						open.push(ng + len(sub(ctr(kk), tb)), kk);
					}
				}
			if (gS.size > 200000) return null;
		}
		if (!came.has(t)) return null;
		const cells: Pt[] = [];
		for (let k: number | undefined = t; k !== undefined && k !== s; k = came.get(k)) cells.unshift(ctr(k));
		const pts: Pt[] = [a, ...cells.slice(0, -1), b];
		// straighten: keep a waypoint only where a straight line no longer stays on spinnable ground
		const out: Pt[] = [pts[0]];
		let i = 0;
		while (i < pts.length - 1) {
			let j = pts.length - 1;
			while (j > i + 1 && !clearLine(g, pts[i], pts[j], true)) j--;
			out.push(pts[j]);
			i = j;
		}
		return out;
	}

	// ----- assemble the run -----
	const steps: Step[] = [];
	const grids: Grid[] = [];
	const multi = runSet.size > 1;
	const push = (st: Step) => steps.push(st);
	const pivot = (at: Pt, heading: number, label: string, hub = false) => push({ kind: 'pivot', pts: [], at, heading, label, hub });
	let pathD = 0;

	/** Plow a pathway forward. Snow goes to the side that keeps it off cleared ground. */
	function plowPath(name: string, pts: Pt[], clearedAreas: AreaXY[], laterAreas: AreaXY[]) {
		const marks: ThrowMark[] = [];
		let d = 0;
		const r = full.throwDist * 0.66;
		for (let i = 1; i < pts.length; i++) {
			const a = pts[i - 1],
				b = pts[i],
				L = len(sub(b, a));
			if (L < 1e-9) continue;
			const h = angOf(sub(b, a));
			for (let x = 0.2; x < L; x += 0.4) {
				const p = add(a, mul(sub(b, a), x / L));
				let best = { q: -9, to: p };
				for (const sg of [1, -1]) {
					const to = add(p, mul(dir(h + (sg * Math.PI) / 2), r));
					const q = clearedAreas.some((A) => inside(to, A)) ? -1 : laterAreas.some((A) => inside(to, A)) ? 1 : 2;
					if (q > best.q) best = { q, to };
				}
				marks.push({ d: d + x, p, to: best.to, q: best.q, amount: 24 });
			}
			d += L;
		}
		pathD += d;
		push({ kind: 'plow', pts, label: `Pathway ${name}`, throwMarks: marks, chute: 'right' });
	}

	const cleared: AreaXY[] = [];
	const visited = new Set<string>();
	function visit(id: string) {
		const ap = plans.get(id)!;
		visited.add(id);
		const offset = steps.length;
		grids.push(ap.res.grid);
		for (const st of ap.res.steps) {
			const c: Step = { ...st, label: multi ? `${ap.area.name}: ${st.label}` : st.label };
			if (c.throwMarks) c.throwMarks = c.throwMarks.map((m) => (m.pickedStep != null ? { ...m, pickedStep: m.pickedStep + offset } : m));
			push(c);
		}
		cleared.push(ap.area);
		const kids = children(id)
			.filter((k) => plans.has(k))
			.sort((x, y) => reach(y) - reach(x));
		const { entry, h0, hub } = ap.res;
		let atHub = !!ap.res.endsAtHub;
		for (const k of kids) {
			const cp = plans.get(k)!;
			const S = cp.pathPts[0],
				hs = angOf(sub(cp.pathPts[1], cp.pathPts[0]));
			const g = ap.res.grid;
			// a spin point behind the pathway start, on cleared ground. Nearest first, straight behind
			// first, then up to 30° off. From there it drives straight to the start, plowing any snow
			// left on the way (forward on fresh snow is fine; only spins need cleared ground).
			// the turning pad itself may sit a little short of room to spin (the area's own planner checks it
			// a bit more loosely): start the routes from the nearest spot that has it, a straight drive away
			let H = hub;
			if (hub && !spinnable(ap.res.grid, hub)) {
				H = null;
				let bd = Infinity;
				for (let dy = -2; dy <= 2; dy += 0.1)
					for (let dx = -2; dx <= 2; dx += 0.1) {
						const q: Pt = [hub[0] + dx, hub[1] + dy],
							d = Math.hypot(dx, dy);
						if (d < bd && d <= 2 && spinnable(ap.res.grid, q) && clearLine(ap.res.grid, hub, q, false)) {
							bd = d;
							H = q;
						}
					}
			}
			let P: Pt | null = null,
				tries = 0;
			search: for (let kk = 0; kk <= 15; kk += 0.1)
				for (const off of [0, 10, -10, 20, -20, 30, -30]) {
					if (kk < 0.05 && off) continue;
					const q = add(S, mul(dir(hs + (off * Math.PI) / 180), -kk));
					if (spinnable(g, q) && tries++ < 25 && (!hub || (H && route(g, H, q)))) {
						P = q;
						break search;
					}
				}
			const wh = hub && H && P ? route(g, H, P) : null;
			const wp = wh && hub && H && H !== hub ? [hub, ...wh] : wh;
			if (!hub || !P || !wp) {
				warnings.push(`Can't drive over cleared ground in ${ap.area.name} to the start of pathway “${cp.link.path.name}” without spinning on snow. Start that pathway somewhere more open, or nearer the turning pad.`);
				continue;
			}
			// out: entry spine to the pad, then waypoints, then line up with the pathway
			if (!atHub) push({ kind: 'transit', pts: [entry, hub], label: `${ap.area.name}: drive to the turning pad` });
			for (let i = 1; i < wp.length; i++) {
				pivot(wp[i - 1], angOf(sub(wp[i], wp[i - 1])), `${ap.area.name}: spin on cleared ground`, i === 1);
				push({ kind: 'transit', pts: [wp[i - 1], wp[i]], label: `${ap.area.name}: drive over cleared ground` });
			}
			pivot(P, len(sub(S, P)) > 0.01 ? angOf(sub(S, P)) : hs, `${ap.area.name}: line up with pathway ${cp.link.path.name}`);
			if (len(sub(S, P)) > 0.01) {
				if (clearLine(g, P, S, false)) push({ kind: 'transit', pts: [P, S], label: `${ap.area.name}: drive to pathway ${cp.link.path.name}` });
				else push({ kind: 'plow', pts: [P, S], label: `${ap.area.name}: plow straight to pathway ${cp.link.path.name}` });
			}
			plowPath(cp.link.path.name, cp.pathPts, cleared, kids.filter((x) => x !== k).map((x) => byId.get(x)!));
			visit(k);
			// back home to this area's entry: back along the pathway (forwards, Keith's rule: the area
			// behind it ends facing out), retrace the route
			if (fwdHome) {
				push({ kind: 'transit', pts: cp.pathPts.slice().reverse(), label: `Drive back along pathway ${cp.link.path.name}` });
				if (len(sub(S, P)) > 0.01) push({ kind: 'transit', pts: [S, P], label: `${ap.area.name}: drive off the pathway` });
			} else {
				push({ kind: 'reverse', pts: cp.pathPts.slice().reverse(), label: `Back up along pathway ${cp.link.path.name}` });
				if (len(sub(S, P)) > 0.01) push({ kind: 'reverse', pts: [S, P], label: `${ap.area.name}: back up off the pathway` });
			}
			for (let i = wp.length - 1; i >= 1; i--) {
				pivot(wp[i], angOf(sub(wp[i - 1], wp[i])), `${ap.area.name}: spin on cleared ground`);
				push({ kind: 'transit', pts: [wp[i], wp[i - 1]], label: `${ap.area.name}: drive over cleared ground` });
			}
			if (ap.res.endsAtHub) {
				atHub = true;
				continue;
			}
			pivot(hub, h0, `${ap.area.name}: spin on the turning pad`, true);
			push({ kind: 'reverse', pts: [hub, entry], label: `${ap.area.name}: back up to where the pathway comes in` });
		}
		// done here: turn round on the pad and drive out to where the pathway comes in
		if (ap.res.endsAtHub && hub) {
			pivot(hub, angOf(sub(entry, hub)), `${ap.area.name}: turn round on the turning pad`, true);
			push({ kind: 'transit', pts: [hub, entry], label: `${ap.area.name}: drive out to the pathway` });
		}
	}

	const firsts = children('dock')
		.filter((k) => plans.has(k))
		.sort((x, y) => reach(y) - reach(x));
	firsts.forEach((k, i) => {
		const cp = plans.get(k)!;
		if (i > 0) pivot(dock, angOf(sub(cp.pathPts[1], cp.pathPts[0])), 'Turn at the dock', true);
		plowPath(cp.link.path.name, cp.pathPts, cleared, []);
		visit(k);
		if (fwdHome && polyLen(cp.pathPts) > 1.2) {
			// forwards to the dock, turn round there and back in (how the Yarbo docks)
			const back = cp.pathPts.slice().reverse(),
				L = polyLen(back),
				D1 = pointAt(back, L - 1).p;
			push({ kind: 'transit', pts: slice(back, 0, L - 1), label: `Drive back along pathway ${cp.link.path.name} to the dock` });
			pivot(D1, angOf(sub(D1, dock)), 'Turn round at the dock', true);
			push({ kind: 'reverse', pts: [D1, dock], label: 'Back into the dock' });
		} else push({ kind: 'reverse', pts: cp.pathPts.slice().reverse(), label: `Back up along pathway ${cp.link.path.name} to the dock` });
	});

	// headings before each spin, and drop spins that change nothing
	const seq: Step[] = [];
	const remap = new Map<number, number>();
	let hd: number | null = null;
	steps.forEach((st, i) => {
		if (st.kind === 'pivot') {
			if (hd !== null && Math.abs(wrap(st.heading! - hd)) < 1e-3) return;
			remap.set(i, seq.length);
			seq.push({ ...st, from: hd });
			hd = st.heading!;
			return;
		}
		remap.set(i, seq.length);
		const p = st.pts,
			d = sub(p[p.length - 1], p[p.length - 2]);
		hd = st.h1 ?? (st.kind === 'reverse' ? Math.atan2(-d[1], -d[0]) : Math.atan2(d[1], d[0]));
		seq.push(st);
	});
	for (const st of seq)
		if (st.throwMarks) st.throwMarks = st.throwMarks.map((m) => (m.pickedStep != null ? { ...m, pickedStep: remap.get(m.pickedStep) ?? m.pickedStep } : m));
	// it spins round the middle of its tracks: line the drives up with that
	centreSpins(seq, pivotBack(full.machineLen));

	// ----- totals -----
	const st = empty.stats;
	let area = 0;
	for (const [id, { res }] of plans) {
		if (!visited.has(id)) continue;
		const s = res.stats,
			A = s.areaM2;
		area += A;
		st.coverage += s.coverage * A;
		st.snowOut += s.snowOut * A;
		st.snowLeft += s.snowLeft * A;
		st.snowWrong += s.snowWrong * A;
		st.secondPasses += s.secondPasses;
		st.added += s.added;
		st.badSpin += s.badSpin;
		st.fieldSpins += s.fieldSpins;
		st.overD += s.replowD;
	}
	if (area) for (const k of ['coverage', 'snowOut', 'snowLeft', 'snowWrong'] as const) st[k] /= area;
	st.areaM2 = area;
	st.pathD = pathD;
	for (const x of seq) {
		if (x.kind === 'pivot') {
			st.pivots++;
			st.turns += Math.abs(wrap(x.heading! - (x.from ?? x.heading!))) / (Math.PI / 2);
		}
		else if (x.kind === 'plow') {
			st.plowD += polyLen(x.pts);
			st.passes++;
		} else if (x.kind === 'reverse') st.revD += polyLen(x.pts);
		else st.trD += polyLen(x.pts);
	}
	st.effort = st.plowD + st.revD + st.trD + st.turns * 0.9144;
	st.overD += st.revD + st.trD;
	for (const r of reports) if (plans.has(r.id) && !visited.has(r.id)) r.error = 'not reached over cleared ground';
	for (const [id, { area }] of plans) if (!visited.has(id)) warnings.push(`“${area.name}” is planned but the robot can't get to it over cleared ground, so it is left out.`);
	if (!plans.size && !unreached.length && runSet.size) warnings.push('None of the areas in this run could be planned.');
	// the rule checker: replay the finished run on its own and list every rule it breaks
	const violations = verifyRun({
		steps: seq,
		areas: [...visited].map((id) => plans.get(id)!.area).map((a) => ({ outer: a.outer, holes: a.holes })),
		paths: paths.map((x) => x.pts),
		dock,
		width: full.width,
		machineLen: full.machineLen,
		machineWid: full.machineWid,
		back: pivotBack(full.machineLen),
		radius: full.radius,
		fanRadius: opts.fanRadius ?? 0.9
	});
	const sm = summary(violations);
	if (sm) warnings.unshift(sm);
	st.ruleBreaks = violations.length;
	return { steps: seq, grids, warnings, stats: st, areas: reports, unreached, violations };
}
