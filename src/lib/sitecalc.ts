// What a saved layout plans with, shared by the page and the overnight search script, so both
// plan exactly the same thing and agree on when a search result still fits the layout.
import { DEFAULTS, FT, IN, type PlanOptions } from './planner';
import { LocalFrame, type LL } from './geo';
import { PDEF, type Params, type SiteState } from './store';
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
		spine: p.spine ?? true,
		edgeLaps: p.edgeLaps ?? 0,
		zoneAccess: p.zoneAccess ?? 'lane',
		zoneRadius: (p.zoneRadius ?? 10) * FT
	};
}

/** what a search result depends on: the layout and the machine settings, not the pattern */
export function optSigOf(S: SiteState): string {
	const p = paramsOf(S);
	return JSON.stringify([
		S.areas.map((a) => [a.id, a.outer, a.holes, a.throwEdges]),
		S.paths.map((x) => x.pts),
		S.dock,
		runIdsOf(S),
		[p.overlap, p.radius, p.pad, p.ribAngle, p.margin, p.throwDist, p.extra, p.spinFallback, p.edgeLaps, p.allow90, p.zoneRadius]
	]);
}

/** the planner's input for the whole run, in metres on a local frame */
export function planInput(S: SiteState): OptInput | null {
	const areas = S.areas.filter((a) => a.outer.length >= 3);
	if (!areas.length || !S.dock) return null;
	const p = paramsOf(S);
	const f = new LocalFrame([...areas.flatMap((a) => a.outer), S.dock] as LL[]);
	return {
		areas: areas.map((a) => ({ id: a.id, name: a.name, outer: a.outer.map(f.toXY), holes: a.holes.map((h) => h.map(f.toXY)), throwEdges: [...a.throwEdges] })),
		paths: S.paths.map((x) => ({ id: x.id, name: x.name, pts: x.pts.map(f.toXY) })),
		dock: f.toXY(S.dock as LL),
		runIds: runIdsOf(S),
		opts: optsOf(p),
		full: { radius: p.radius * FT, width: DEFAULTS.width, throwDist: p.throwDist * FT, machineLen: DEFAULTS.machineLen, machineWid: DEFAULTS.machineWid }
	};
}
