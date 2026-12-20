import type { LL } from './geo';
import type { Mode, PlanOptions } from './planner';

/** What the optimiser found: per-area plan settings, for the layout and settings it was run on */
export interface OptResult {
	sig: string;
	areaOpts: Record<string, Partial<PlanOptions>>;
	effort: number;
	over: number;
	coverage: number;
	start: { effort: number; over: number; coverage: number };
}

export interface Params {
	/** 'best': the optimiser's choices, area by area */
	mode: Mode | 'best';
	opt?: OptResult;
	overlap: number; // in
	radius: number; // ft
	pad: number; // ft
	ribAngle: number; // deg
	margin: number; // in
	throwDist: number; // ft
	extra: number;
	spinFallback: boolean;
	edgeLaps: number;
	zoneAccess: 'lane' | 'own';
	allow90: boolean;
	padAlways?: boolean;
	fanStretch?: number;
	fanRadius?: number; // ft, Ideal with turning spaces: the fans' own curve // ft, prongs that stop this close to the edge go on to it
	/** turn in a trident rather than back down a path (Keith's rule, on unless unticked) */
	turnFirst?: boolean;
	spine?: boolean;
	zoneRadius?: number; // ft, Fewest spin zones: tightest curve while carving zones and corridors
	ringRadius?: number; // ft, Edge ring first / boundary laps: tightest corner on the band
}

export interface AreaState {
	id: string;
	name: string;
	outer: LL[];
	holes: LL[][];
	throwEdges: number[];
	/** places where the real machine got stuck: no spins there */
	stuck?: LL[];
	/** Keith's own blocks of paths in this area, run in this order (pattern "My blocks") */
	blocks?: BlockState[];
}

/** A block of paths: lanes back and forth, sidewalk passes in and back out, or laps round the edge. */
export interface BlockState {
	id: string;
	name: string;
	type: 'lanes' | 'sidewalk' | 'boundary';
	/** the shape; none for a boundary block (it is the area's edge) */
	pts?: LL[];
	/** boundary: laps, each a pass width in with the overlap */
	laps?: number;
}

/** A pathway: a line the robot plows from the dock or one area into another. */
export interface PathState {
	id: string;
	name: string;
	pts: LL[];
}

export interface RunState {
	id: string;
	name: string;
	areaIds: string[];
}

export interface SiteState {
	version: 2;
	areas: AreaState[];
	paths: PathState[];
	runs: RunState[];
	dock: LL | null;
	activeArea: string | null;
	/** null: every area */
	activeRun: string | null;
	params: Partial<Params>;
}

export interface SavedSite {
	name: string;
	saved: number;
	data: SiteState;
}

export const PDEF: Params = { mode: 'curves', overlap: 3, radius: 10, pad: 6, ribAngle: 45, margin: 4, throwDist: 20, extra: 40, spinFallback: true, edgeLaps: 0, zoneAccess: 'lane', allow90: false, zoneRadius: 10, ringRadius: 5, fanStretch: 3, fanRadius: 3 };

// Keys kept from the first versions so earlier saves still load.
const KEY = 'yarbo-path-sites-v1';
const LAST = 'yarbo-path-last-v1';

export const uid = () => Math.random().toString(36).slice(2, 9);

function get<T>(k: string, d: T): T {
	try {
		const v = localStorage.getItem(k);
		return v ? (JSON.parse(v) as T) : d;
	} catch {
		return d;
	}
}
function set(k: string, v: unknown) {
	try {
		localStorage.setItem(k, JSON.stringify(v));
	} catch {
		/* storage full or blocked */
	}
}

export const emptySite = (params: Partial<Params> = {}): SiteState => ({
	version: 2,
	areas: [],
	paths: [],
	runs: [],
	dock: null,
	activeArea: null,
	activeRun: null,
	params
});

interface LegacySite {
	outer?: LL[];
	holes?: LL[][];
	hub?: LL | null;
	dock?: LL | null;
	throwEdges?: number[];
	params?: Partial<Params>;
}

/** Accepts the current format or the single-area format of the first versions. */
export function normalise(raw: unknown): SiteState {
	const r = (raw ?? {}) as Partial<SiteState> & LegacySite;
	if (r.version === 2) {
		const s = { ...emptySite(), ...r } as SiteState;
		s.areas = (s.areas ?? []).map((a) => ({ ...a, holes: a.holes ?? [], throwEdges: a.throwEdges ?? [] }));
		s.paths = s.paths ?? [];
		s.runs = s.runs ?? [];
		s.params = { ...(s.params ?? {}) };
		if (s.activeArea && !s.areas.some((a) => a.id === s.activeArea)) s.activeArea = s.areas[0]?.id ?? null;
		if (s.activeRun && !s.runs.some((x) => x.id === s.activeRun)) s.activeRun = null;
		return s;
	}
	const s = emptySite({ ...(r.params ?? {}) });
	if (r.outer && r.outer.length >= 3) {
		const id = uid();
		s.areas.push({ id, name: 'Area 1', outer: r.outer, holes: r.holes ?? [], throwEdges: r.throwEdges ?? [] });
		s.activeArea = id;
		if (r.hub) {
			let dock = r.dock ?? null;
			if (!dock) {
				// no dock was set: put one a couple of metres outside, behind the old start point
				const c = r.outer.reduce((m, p) => [m[0] + p[0] / r.outer!.length, m[1] + p[1] / r.outer!.length], [0, 0]);
				const dx = r.hub[0] - c[0],
					dy = r.hub[1] - c[1],
					d = Math.hypot(dx, dy) || 1;
				dock = [r.hub[0] + (dx / d) * 0.00003, r.hub[1] + (dy / d) * 0.00003];
			}
			s.dock = dock;
			s.paths.push({ id: 'dock-entry', name: 'Dock entry', pts: [dock, r.hub] });
		}
	}
	return s;
}

export const loadLast = () => normalise(get<unknown>(LAST, null));
export const saveLast = (s: SiteState) => set(LAST, s);
export const hadLast = () => get<unknown>(LAST, null) !== null;
export const listSites = () => get<SavedSite[]>(KEY, []);
export const writeSites = (l: SavedSite[]) => set(KEY, l);
