// What a saved layout plans with, shared by the page and the overnight search script, so both
// plan exactly the same thing and agree on when a search result still fits the layout.
import { DEFAULTS, FT, IN, type PlanOptions, type Pt } from './planner';
import { LocalFrame, type LL } from './geo';
import { PDEF, type AreaState, type Params, type SiteState } from './store';
import type { OptInput } from './optimise';

export const paramsOf = (S: SiteState): Params => ({ ...PDEF, ...S.params });

/** the areas in the run being planned */
export const runIdsOf = (S: SiteState): string[] => {
	const run = S.runs.find((r) => r.id === S.activeRun);
	return run ? run.areaIds.filter((id) => S.areas.some((a) => a.id === id)) : S.areas.map((a) => a.id);
};

/** the planner's options from the page's settings (feet, inches and degrees to metres and radians) */
export function optsOf(p: Params): Partial<PlanOptions> {
	return {
		mode: p.mode === 'best' ? 'lanes' : p.mode,
		overlap: p.overlap * IN,
		radius: p.radius * FT,
		pad: p.pad * FT,
		ribAngle: (p.ribAngle * Math.PI) / 180,
		margin: p.margin * IN,
		throwDist: p.throwDist * FT,
		extra: p.extra,
		spinFallback: p.spinFallback,
		allow90: p.allow90 ?? false,
		padAlways: p.padAlways ?? false,
		fanStretch: (p.fanStretch ?? 3) * FT,
		fanRadius: (p.fanRadius ?? 3) * FT,
		turnFirst: p.turnFirst ?? true,
		spine: p.spine ?? true,
		edgeLaps: p.edgeLaps ?? 0,
		zoneAccess: p.zoneAccess ?? 'lane',
		zoneRadius: (p.zoneRadius ?? 10) * FT,
		ringRadius: (p.ringRadius ?? 5) * FT
	};
}

/** what a search result depends on: the layout and the machine settings, not the pattern */
export function optSigOf(S: SiteState): string {
	const p = paramsOf(S);
	return JSON.stringify([
		S.areas.map((a) => [a.id, a.outer, a.holes, a.throwEdges, a.stuck ?? [], a.blocks ?? []]),
		S.paths.map((x) => x.pts),
		S.dock,
		runIdsOf(S),
		[p.overlap, p.radius, p.pad, p.ribAngle, p.margin, p.throwDist, p.extra, p.spinFallback, p.edgeLaps, p.allow90, p.zoneRadius, p.turnFirst ?? true, p.ringRadius ?? 5, p.fanStretch ?? 3, p.fanRadius ?? 3]
	]);
}

/** an area's own blocks of paths in metres, in their order */
export const blocksXY = (a: AreaState, f: LocalFrame) =>
	(a.blocks ?? []).map((b) => ({ type: b.type, name: b.name, laps: b.laps, pts: b.pts?.map(f.toXY) }));

/** the planner's input for the whole run, in metres on a local frame */
export function planInput(S: SiteState): OptInput | null {
	const areas = S.areas.filter((a) => a.outer.length >= 3);
	if (!areas.length || !S.dock) return null;
	const p = paramsOf(S);
	const f = new LocalFrame([...areas.flatMap((a) => a.outer), S.dock] as LL[]);
	return {
		areas: areas.map((a) => ({ id: a.id, name: a.name, outer: a.outer.map(f.toXY), holes: a.holes.map((h) => h.map(f.toXY)), throwEdges: [...a.throwEdges], stuck: (a.stuck ?? []).map(f.toXY), blocks: blocksXY(a, f) })),
		paths: S.paths.map((x) => ({ id: x.id, name: x.name, pts: x.pts.map(f.toXY) })),
		dock: f.toXY(S.dock as LL),
		runIds: runIdsOf(S),
		opts: optsOf(p),
		full: { radius: p.radius * FT, width: DEFAULTS.width, throwDist: p.throwDist * FT, machineLen: DEFAULTS.machineLen, machineWid: DEFAULTS.machineWid }
	};
}

/** a short fingerprint of optSigOf, so a search result can say which layout it fits without
 *  carrying the layout's map position */
export function sigHash(sig: string): string {
	let a = 0x811c9dc5,
		b = 0x01000193 ^ 0x5bd1e995;
	for (let i = 0; i < sig.length; i++) {
		const c = sig.charCodeAt(i);
		a = Math.imul(a ^ c, 0x01000193);
		b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
	}
	return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** what "Search overnight" sends: the plan input in metres from an arbitrary local origin, with no
 *  latitude or longitude, plus the layout's fingerprint */
export function searchInput(S: SiteState): { v: 1; sig: string; input: OptInput } | null {
	const inp = planInput(S);
	if (!inp) return null;
	const r = (q: Pt): Pt => [Math.round(q[0] * 1e4) / 1e4, Math.round(q[1] * 1e4) / 1e4];
	return {
		v: 1,
		sig: sigHash(optSigOf(S)),
		input: {
			...inp,
			areas: inp.areas.map((a) => ({ ...a, outer: a.outer.map(r), holes: a.holes.map((h) => h.map(r)) })),
			paths: inp.paths.map((x) => ({ ...x, pts: x.pts.map(r) })),
			dock: inp.dock && r(inp.dock)
		}
	};
}
