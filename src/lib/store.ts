import type { LL } from './geo';
import type { Mode } from './planner';

export interface Params {
	mode: Mode;
	overlap: number; // in
	radius: number; // ft
	pad: number; // ft
	ribAngle: number; // deg
	margin: number; // in
	throwDist: number; // ft
	extra: number;
	spinFallback: boolean;
}

export interface SiteState {
	outer: LL[];
	holes: LL[][];
	hub: LL | null; // entry point into the area
	dock?: LL | null; // charging station, usually outside the area
	throwEdges: number[];
	params: Partial<Params>;
}

export interface SavedSite {
	name: string;
	saved: number;
	data: SiteState;
}

export const PDEF: Params = { mode: 'curves', overlap: 3, radius: 10, pad: 6, ribAngle: 45, margin: 4, throwDist: 20, extra: 40, spinFallback: true };

// Keys kept from the first single-file version so earlier saves still load.
const KEY = 'yarbo-path-sites-v1';
const LAST = 'yarbo-path-last-v1';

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

export const emptySite = (params: Partial<Params> = {}): SiteState => ({ outer: [], holes: [], hub: null, dock: null, throwEdges: [], params });

export function normalise(s: Partial<SiteState> | null | undefined): SiteState {
	return { ...emptySite(), ...(s ?? {}), params: { ...(s?.params ?? {}) } } as SiteState;
}

export const loadLast = () => normalise(get<SiteState | null>(LAST, null));
export const saveLast = (s: SiteState) => set(LAST, s);
export const hadLast = () => get<SiteState | null>(LAST, null) !== null;
export const listSites = () => get<SavedSite[]>(KEY, []);
export const writeSites = (l: SavedSite[]) => set(KEY, l);
