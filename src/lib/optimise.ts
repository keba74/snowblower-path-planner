import { buildRun, type RunResult } from './run';
import type { PlanOptions } from './planner';

type Pt = [number, number];
type Full = Parameters<typeof buildRun>[5];
export type AreaOpts = Record<string, Partial<PlanOptions>>;
export interface OptInput {
	areas: Parameters<typeof buildRun>[0];
	paths: Parameters<typeof buildRun>[1];
	dock: Pt | null;
	runIds: string[];
	opts: Partial<PlanOptions>;
	full: Full;
}
export interface OptStep {
	done: number;
	total: number;
	/** what it is trying now, in words */
	trying: string;
	best: { areaOpts: AreaOpts; effort: number; over: number; score: number; coverage: number; start: { effort: number; over: number; score: number; coverage: number } };
}

const DEG = Math.PI / 180;
const FT = 0.3048;
/** metres of plowing per square metre cleared (one 21 in lane) */
const LANE_W = 0.533;
const LANE_LIKE = new Set(['lanes', 'zones', 'twostep', 'corners', 'trident']);
const NAMES: Record<string, string> = {
	engine: 'Path engine',
	curves: 'Gentle curves',
	spin: 'Spin corridors',
	lanes: 'Straight lanes',
	zones: 'Spin zones',
	twostep: 'Two-step',
	corners: 'Fewest spin zones',
	trident: 'Trident turns',
	free: 'Free search'
};

/** In words, what one area's settings are */
export function describe(o: Partial<PlanOptions>): string {
	const bits = [NAMES[o.mode ?? ''] ?? String(o.mode)];
	if (o.laneDir !== undefined) bits.push(`lanes at ${Math.round(((o.laneDir / DEG) % 180 + 180) % 180)}°`);
	if (o.mode === 'trident') {
		if (o.spine === false) bits.push('no spine');
		if (o.padAlways) bits.push('a trident at every lane end');
		if (o.entryPad) bits.push('turning pad at the entry');
	}
	if (o.mode === 'free') bits.push(`searched ${o.beam ?? 4} routes wide${o.strip ? `, in strips of ${o.strip}` : ''}`);
	if (o.mode === 'twostep' && o.zoneAccess === 'own') bits.push('its own drive out to each zone');
	if ((o.mode === 'trident' || o.mode === 'corners') && o.zoneRadius !== undefined) bits.push(`${Math.round(o.zoneRadius / FT)} ft carving`);
	return bits.join(', ');
}

/**
 * Tries plan settings area by area and keeps the cheapest run (battery) that still clears as much
 * as the best one tried, less 1%. Machine limits (curve radius, edge laps, sizes) stay as they are.
 * A generator, so the caller can show progress and stop between tries.
 */
export function* optimise(inp: OptInput): Generator<OptStep, OptStep> {
	const cur: AreaOpts = {};
	const evalRun = (ao: AreaOpts) => {
		let r: RunResult;
		try {
			r = buildRun(inp.areas, inp.paths, inp.dock, inp.runIds, inp.opts, inp.full, ao);
		} catch {
			return null;
		}
		if (!r.steps.length) return null;
		const cov = new Map(r.areas.map((a) => [a.id, a.coverage]));
		const st = r.stats;
		// the score: battery, plus driving over cleared ground counted a second time (plow as it goes,
		// don't ride along cleared tracks), plus snow left behind at three times what plowing it would take
		const missed = (1 - st.coverage) * st.areaM2;
		const score = st.effort + st.overD + (3 * missed) / LANE_W;
		return { effort: st.effort, over: st.overD, score, coverage: st.coverage, cov, bad: st.ruleBreaks };
	};
	const s0 = evalRun(cur);
	const start = { effort: s0?.effort ?? Infinity, over: s0?.over ?? Infinity, score: s0?.score ?? Infinity, coverage: s0?.coverage ?? 0 };
	let best: OptStep['best'] = { areaOpts: {}, ...start, start };
	// biggest areas first: they matter most
	const ids = inp.runIds.filter((id) => inp.areas.some((a) => a.id === id));
	const size = (id: string) => {
		const o = inp.areas.find((a) => a.id === id)!.outer;
		let s = 0;
		for (let i = 0; i < o.length; i++) {
			const a = o[i],
				b = o[(i + 1) % o.length];
			s += a[0] * b[1] - b[0] * a[1];
		}
		return Math.abs(s / 2);
	};
	ids.sort((a, b) => size(b) - size(a));
	const zr = Math.min(inp.full.radius, inp.opts.zoneRadius ?? inp.full.radius);
	const zrs = [...new Set([3 * FT, 5 * FT, 10 * FT].filter((z) => z <= inp.full.radius + 1e-9).concat([zr]))];
	const perArea = 8 + 3 * (zrs.length + 2) + 3 * 36 + 2;
	const total = ids.length * perArea;
	let done = 0;
	const name = (id: string) => inp.areas.find((a) => a.id === id)!.name;

	for (const id of ids) {
		const tried: { o: Partial<PlanOptions>; r: NonNullable<ReturnType<typeof evalRun>> }[] = [];
		const key = (o: Partial<PlanOptions>) => JSON.stringify(o, Object.keys(o).sort());
		const seen = new Set<string>();
		function* tryOne(o: Partial<PlanOptions>) {
			if (seen.has(key(o))) return;
			seen.add(key(o));
			const r = evalRun({ ...cur, [id]: o });
			done++;
			if (r) tried.push({ o, r });
			yield { done, total, trying: `${name(id)}: ${describe(o)}`, best };
		}
		// the lowest score among the runs that break the fewest of Keith's rules (the rule checker),
		// clearing this area within 1% of the most any of them cleared, so it can't save battery by
		// leaving snow
		const pick = () => {
			if (!tried.length) return null;
			const minBad = Math.min(...tried.map((t) => t.r.bad)),
				pool = tried.filter((t) => t.r.bad === minBad);
			const floor = Math.max(...pool.map((t) => t.r.cov.get(id) ?? 0)) - 0.01;
			return pool.filter((t) => (t.r.cov.get(id) ?? 0) >= floor).reduce((x, y) => (y.r.score < x.r.score ? y : x));
		};
		// 1. every pattern, as it picks things itself
		for (const mode of ['engine', 'ring', 'lanes', 'trident', 'corners', 'zones', 'twostep', 'curves', 'spin'] as const) yield* tryOne({ mode });
		// 2. the pattern-specific switches on the best two patterns
		const floor0 = Math.max(...tried.map((t) => t.r.cov.get(id) ?? 0)) - 0.01;
		const top = [...new Set(tried.filter((t) => (t.r.cov.get(id) ?? 0) >= floor0 - 0.02).sort((a, b) => a.r.score - b.r.score).map((t) => t.o.mode))].slice(0, 3);
		for (const mode of top) {
			if (mode === 'trident') {
				for (const z of zrs) yield* tryOne({ mode, zoneRadius: z });
				yield* tryOne({ mode, spine: false });
				yield* tryOne({ mode, padAlways: true });
				yield* tryOne({ mode, entryPad: true });
			}
			if (mode === 'corners') for (const z of zrs) yield* tryOne({ mode, zoneRadius: z });
			if (mode === 'twostep') yield* tryOne({ mode, zoneAccess: inp.opts.zoneAccess === 'own' ? 'lane' : 'own' });
		}
		// 3. the lane direction, every 5°, for the best setting of each of the best three patterns
		const bestOf = (mode: string) => tried.filter((t) => t.o.mode === mode && t.r.bad === Math.min(...tried.map((x) => x.r.bad)) && (t.r.cov.get(id) ?? 0) >= floor0).reduce<(typeof tried)[number] | null>((x, y) => (!x || y.r.score < x.r.score ? y : x), null);
		for (const mode of top) {
			if (!LANE_LIKE.has(mode!)) continue;
			const bm = bestOf(mode!);
			if (!bm) continue;
			for (let d = 0; d < 180; d += 5) yield* tryOne({ ...bm.o, laneDir: d * DEG });
		}
		// 4. and 2.5° either side of the best direction
		let b = pick();
		if (b && b.o.laneDir !== undefined) for (const dd of [-2.5, 2.5]) yield* tryOne({ ...b.o, laneDir: b.o.laneDir + dd * DEG });
		b = pick();
		if (b) {
			cur[id] = b.o;
			best = { areaOpts: { ...cur }, effort: b.r.effort, over: b.r.over, score: b.r.score, coverage: b.r.coverage, start };
		}
		done = Math.max(done, (ids.indexOf(id) + 1) * perArea);
		yield { done, total, trying: `${name(id)}: done`, best };
	}
	const fin = evalRun(cur);
	if (fin) best = { ...best, effort: fin.effort, over: fin.over, score: fin.score, coverage: fin.coverage };
	return { done: total, total, trying: 'Done', best };
}
