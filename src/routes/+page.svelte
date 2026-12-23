<script lang="ts">
	import { onMount } from 'svelte';
	import 'leaflet/dist/leaflet.css';
	import { FT, IN, engineScore, DEFAULTS, pivotBack, spinRadius, polyLen, inside, type Pt, type Step, type FreeModel, type PlanOptions } from '../lib/planner';
	import { startModel } from '../lib/learn';
	import { buildRun, extendInto, type RunResult } from '../lib/run';
	import { describe as describeOpt } from '../lib/optimise';
	import { blocksXY, optsOf, optSigOf, planInput, searchInput, sigHash } from '../lib/sitecalc';
	import { corridorPlan, type CorridorPlan } from '../lib/cells';
	import { inset, shapeRings } from '../lib/laps';
	import { LocalFrame, type LL } from '../lib/geo';
	import { MapView, type Tool } from '../lib/mapview';
	import { SnowFx, type Throw, type PlowSeg } from '../lib/snowfx';
	import { PDEF, emptySite, normalise, loadLast, saveLast, hadLast, listSites, writeSites, uid, type Params, type SiteState, type SavedSite, type AreaState } from '../lib/store';

	let S = $state<SiteState>(emptySite());
	let tool = $state<Tool>(null);
	let draft = $state<LL[]>([]);
	/** the block being moved, resized or turned on the map */
	let selBlock = $state<string | null>(null);
	let result = $state.raw<RunResult | null>(null);
	let error = $state('');
	let hint = $state('Pick “New area”, then tap the corners of the area on the map.');
	let showCov = $state(true);
	let showThrow = $state(false);
	let showLines = $state(true);
	let showZones = $state(true);
	/** area edges, pathways and the dock can't be dragged until unlocked */
	let locked = $state(true);
	let sites = $state<SavedSite[]>([]);
	let siteName = $state('');
	let io = $state('');
	let query = $state('');
	let tilesOk = $state(true);
	let panelOpen = $state(true);
	let busy = $state(false);
	// how long the current plan has been working, for the map's "Planning…" card
	let busySince = 0,
		busySecs = $state(0);
	$effect(() => {
		if (!busy) return;
		busySince = Date.now();
		busySecs = 0;
		const iv = setInterval(() => (busySecs = Math.floor((Date.now() - busySince) / 1000)), 1000);
		return () => clearInterval(iv);
	});

	let mapEl: HTMLDivElement;
	let mv: MapView | null = null;
	let fx: SnowFx | null = null;
	let showSnow = $state(true);
	let frame: LocalFrame | null = null;

	const p = $derived<Params>({ ...PDEF, ...S.params });
	const DOCK_ENTRY = 'dock-entry';
	const dockEntry = $derived(S.paths.find((x) => x.id === DOCK_ENTRY) ?? null);
	const active = $derived(S.areas.find((a) => a.id === S.activeArea) ?? null);
	const activeRun = $derived(S.runs.find((r) => r.id === S.activeRun) ?? null);
	const runIds = $derived(activeRun ? activeRun.areaIds.filter((id) => S.areas.some((a) => a.id === id)) : S.areas.map((a) => a.id));

	const HINT: Record<string, string> = {
		area: 'Tap each corner of the new area. Tap the first point or press Finish to close it.',
		nogo: 'Tap the corners of an obstacle inside the selected area. Right-click or long-press a no-go zone to delete it.',
		dock: 'Tap where the charging dock is. Then use Set dock entry to say where it drives into its area.',
		entry: 'Tap the point inside the area where the robot drives in from the dock. It drives there straight, forward only.',
		path: 'A pathway joins two areas, or the dock and an area. Tap its start, the bends and its end; ends just short of an area are carried in. Press Finish when done.',
		throw: 'Tap edges of the selected area where snow may be thrown out (green). Tap again to remove.',
		block: 'Tap each corner of the block, over the area it belongs to. Tap the first point or press Finish to close it.',
		rect: 'A rectangle block: tap two corners along one side, then a third tap sets how wide it is.',
		stuck: 'Tap where your Yarbo really got stuck, inside the selected area. The plans never spin near these spots (red). Tap a spot again to remove it.',
		none: 'Tap an area to select it. Untick “Lock edges” to move points: drag white corners to adjust, tap a small dot to add a corner, right-click or long-press to delete one. Yellow pathway points drag too.'
	};

	type Slider = { k: keyof Params; label: string; unit: string; min: number; max: number; step: number; note?: string; modes?: string[] };
	const sliders: Slider[] = [
		{ k: 'radius', label: 'Tightest curve on fresh snow', unit: 'ft radius', min: 1, max: 60, step: 0.5, note: 'Every curve on fresh snow, pathways included, uses at least this radius.' },
		{ k: 'zoneRadius', label: 'Tightest curve while carving spin zones', unit: 'ft radius', min: 1, max: 60, step: 0.5, modes: ['corners', 'trident'], note: 'Fewest spin zones and Trident turns: used only for the green drives that make the spin zones and corridors. The lanes keep the curve above. Set it to what your Yarbo can manage in fresh snow; never more than the curve above.' },
		{ k: 'fanRadius', label: 'Fan curve', unit: 'ft radius', min: 1, max: 20, step: 0.5, modes: ['rake', 'engine'], note: 'Path engine and Ideal with turning spaces: how tightly each fan prong curves, on its own, not limited by the curve settings above. Each prong turns 90°, like the turn it replaces, or further where it follows an edge that turns more.' },
		{ k: 'fanStretch', label: 'Prongs reach on to the edge within', unit: 'ft', min: 0, max: 10, step: 0.5, modes: ['rake'], note: 'Ideal with turning spaces: a prong that would stop this close to the edge carries on to it, so no strip of snow is left between the prongs and the edge. 0 turns it off.' },
		{ k: 'ringRadius', label: 'Edge ring corner curve', unit: 'ft radius', min: 1, max: 60, step: 0.5, modes: ['ring', 'blocks'], note: 'Edge ring first and boundary laps follow the edge, but where it turns tighter than this the laps round the corner off at this radius. Bigger is safer but leaves more snow in tight corners, and narrow parts may not fit a ring at all.' },
		{ k: 'ribAngle', label: 'Steepest branch angle', unit: '°', min: 15, max: 90, step: 5, modes: ['curves'], note: 'Branches leave at any angle up to this, whichever clears most for the least driving.' },
		{ k: 'pad', label: 'Turning pad rib length', unit: 'ft', min: 1, max: 15, step: 0.5, modes: ['curves', 'spin', 'lanes', 'zones', 'twostep'], note: 'Short gentle ribs off the entry spine, out and back, until there is room to spin.' },
		{ k: 'overlap', label: 'Overlap between passes', unit: 'in', min: 0, max: 12, step: 0.5 },
		{ k: 'margin', label: 'Stop short of edges by', unit: 'in', min: 0, max: 24, step: 1 },
		{ k: 'throwDist', label: 'Snow throw distance', unit: 'ft', min: 3, max: 50, step: 1 },
		{ k: 'edgeLaps', label: 'Edge laps at the end', unit: 'laps', min: 0, max: 3, step: 1, note: 'Laps round every edge as the last step, inside to outside, the last one right along the edge. A band this wide is left along the edges for them. Fewer laps where the area is too narrow.' },
		{ k: 'extra', label: 'Most spines and branches per area', unit: '', min: 1, max: 80, step: 1, modes: ['curves', 'spin', 'lanes', 'zones', 'twostep'], note: 'They are added automatically wherever snow is left.' }
	];

	function setParam(k: keyof Params, v: number | string | boolean) {
		S.params = { ...S.params, [k]: v };
		changed();
	}

	// distance in metres between two lat/lngs
	const metres = (a: LL, b: LL) => Math.hypot((a[1] - b[1]) * 111320 * Math.cos((a[0] * Math.PI) / 180), (a[0] - b[0]) * 110574);

	// ---------- drawing ----------
	function nextName(prefix: string, names: string[]) {
		let n = names.length + 1;
		while (names.includes(`${prefix} ${n}`)) n++;
		return `${prefix} ${n}`;
	}
	function commitDraft(): string | null {
		let made: string | null = null;
		if (tool === 'area' && draft.length >= 3) {
			const id = uid();
			S.areas = [...S.areas, { id, name: nextName('Area', S.areas.map((a) => a.name)), outer: draft, holes: [], throwEdges: [] }];
			S.activeArea = id;
			// a new area joins the run being edited
			if (activeRun) activeRun.areaIds = [...activeRun.areaIds, id];
			made = 'area';
		} else if (tool === 'nogo' && draft.length >= 3 && active) {
			active.holes = [...active.holes, draft];
			made = 'nogo';
		} else if ((tool === 'block' || tool === 'rect') && draft.length >= 3) {
			const pts = tool === 'rect' ? rectOf(draft) : draft;
			const a = areaAt(pts[0]) ?? active;
			if (a) {
				a.blocks = [...(a.blocks ?? []), { id: uid(), name: nextName('Block', (a.blocks ?? []).map((b) => b.name)), type: 'lanes', pts }];
				S.activeArea = a.id;
				made = 'block';
			}
		} else if (tool === 'path' && draft.length >= 2) {
			S.paths = [...S.paths, { id: uid(), name: nextName('Path', S.paths.map((x) => x.name)), pts: draft }];
			made = 'path';
		}
		draft = [];
		return made;
	}
	/** a rectangle from two corners along one side and a tap that sets its width */
	function rectOf(d: LL[]): LL[] {
		const [a, b, c] = d,
			k = Math.cos((a[0] * Math.PI) / 180),
			X = (q: LL) => [(q[1] - a[1]) * k, q[0] - a[0]],
			Y = (v: number[]): LL => [a[0] + v[1], a[1] + v[0] / k],
			B = X(b),
			C = X(c),
			L = Math.hypot(B[0], B[1]) || 1e-12,
			n = [-B[1] / L, B[0] / L],
			w = C[0] * n[0] + C[1] * n[1];
		return [a, b, Y([B[0] + n[0] * w, B[1] + n[1] * w]), Y([n[0] * w, n[1] * w])];
	}
	function moveBlock(a: AreaState, i: number, d: number) {
		const l = [...(a.blocks ?? [])],
			j = i + d;
		if (j < 0 || j >= l.length) return;
		[l[i], l[j]] = [l[j], l[i]];
		a.blocks = l;
		changed();
	}
	function addBoundary() {
		if (!active) return;
		active.blocks = [...(active.blocks ?? []), { id: uid(), name: 'Boundary', type: 'boundary', laps: 4 }];
		changed();
	}
	function setTool(t: Tool, force = false) {
		if (draft.length) {
			commitDraft();
			changed();
		}
		if (t === 'nogo' || t === 'throw' || t === 'block' || t === 'rect') {
			if (!active) {
				hint = 'Select an area first: tap it on the map or in the list.';
				return;
			}
		}
		tool = force ? t : tool === t ? null : t;
		hint = HINT[tool ?? 'none'];
		redrawShape();
	}
	function finish() {
		const made = commitDraft();
		changed();
		setTool(null, true);
		if (made === 'block') hint = 'Block added. Set its type and order in the list, and pick the “My blocks” pattern to run them.';
		if (made === 'area') hint = 'Area added. Pathways are separate: add them with New pathway whenever you like.';
	}
	const minDraft = $derived(tool === 'path' ? 2 : 3);
	const rectDone = () => tool === 'rect' && draft.length === 3;
	function undoPoint() {
		draft = draft.slice(0, -1);
		redrawShape();
	}
	let clearArmed = $state(false);
	function clearAll() {
		if (!clearArmed) {
			clearArmed = true;
			setTimeout(() => (clearArmed = false), 3000);
			return;
		}
		clearArmed = false;
		S = emptySite(S.params);
		draft = [];
		changed();
	}
	const polyOf = (poly: number) => (poly < 0 ? active!.outer : active!.holes[poly]);

	// ---------- areas, pathways, runs ----------
	/** which area a point is in; a pathway end just short of an area counts, as the planner carries it on in */
	function areaAt(ll: LL, before?: LL): AreaState | null {
		const shapes = S.areas.filter((a) => a.outer.length >= 3);
		if (!shapes.length) return null;
		const f = new LocalFrame(shapes[0].outer as LL[]);
		const xy = shapes.map((a) => ({ a, outer: a.outer.map(f.toXY), holes: a.holes.map((h) => h.map(f.toXY)) }));
		let q = f.toXY(ll);
		if (before) q = extendInto([f.toXY(before), q], xy).at(-1)!;
		return xy.find((s) => inside(q, s))?.a ?? null;
	}
	const endOf = (x: { pts: LL[] }) => areaAt(x.pts[x.pts.length - 1], x.pts[x.pts.length - 2]);
	const startOf = (x: { pts: LL[] }) => areaAt(x.pts[0], x.pts[1]);
	function endName(x: { pts: LL[] }, start: boolean) {
		const ll = start ? x.pts[0] : x.pts[x.pts.length - 1];
		if (start && S.dock && metres(ll, S.dock) < 3) return 'Dock';
		return (start ? startOf(x) : endOf(x))?.name ?? (S.dock && metres(ll, S.dock) < 3 ? 'Dock' : 'nowhere');
	}
	function selectArea(id: string) {
		S.activeArea = id;
		changed(false);
	}
	function deleteArea(id: string) {
		S.areas = S.areas.filter((a) => a.id !== id);
		for (const r of S.runs) r.areaIds = r.areaIds.filter((x) => x !== id);
		if (S.activeArea === id) S.activeArea = S.areas[0]?.id ?? null;
		changed();
	}
	function deletePath(id: string) {
		S.paths = S.paths.filter((x) => x.id !== id);
		changed();
	}
	function newRun() {
		const id = uid();
		S.runs = [...S.runs, { id, name: nextName('Run', S.runs.map((r) => r.name)), areaIds: S.areas.map((a) => a.id) }];
		S.activeRun = id;
		changed();
	}
	function deleteRun() {
		S.runs = S.runs.filter((r) => r.id !== S.activeRun);
		S.activeRun = null;
		changed();
	}
	function toggleRunArea(id: string, on: boolean) {
		if (!activeRun) return;
		activeRun.areaIds = on ? [...activeRun.areaIds, id] : activeRun.areaIds.filter((x) => x !== id);
		changed();
	}

	// ---------- planning ----------
	let timer: ReturnType<typeof setTimeout> | undefined;
	function schedule(fast = false) {
		clearTimeout(timer);
		busy = true;
		timer = setTimeout(replan, fast ? 120 : 200);
	}
	function changed(plan = true) {
		saveLast($state.snapshot(S) as SiteState);
		redrawShape();
		if (plan) schedule();
	}
	function redrawShape() {
		mv?.drawShape($state.snapshot(S) as SiteState, tool, $state.snapshot(draft) as LL[], locked, selBlock);
	}
	function opts() {
		return optsOf(p);
	}
	function clearPlan() {
		frame = null;
		zonePlans = null;
		mv?.drawZoneAreas(null, null, 0);
		if (fx) fx.zones = null;
		mv?.drawPlan(null, null, showCov, showThrow);
		mv?.drawBot(null, 0, null, 0, 0, 0);
		fx?.set([], null);
		fx?.draw(0, 1);
	}
	type Mode = Params['mode'];
	// ---------- heavy plans (Best found, and the learned planner): worked out in a worker ----------
	type Heavy = 'best' | 'free';
	const heavyCache: Record<Heavy, { key: string; r: RunResult } | null> = { best: null, free: null };
	const heavyPending: Record<Heavy, string> = { best: '', free: '' };
	let runWorker: Worker | null = null;
	/** the learned model for the free planner, from the training on GitHub (null: not loaded yet) */
	let learned = $state.raw<{ model: FreeModel; rounds: number; shapes: number; ratio: number; updated: string } | null>(null);
	const LEARN_URL = 'https://raw.githubusercontent.com/keba74/snowblower-path-planner/learning/out/free-model.json';
	async function loadLearned() {
		try {
			const r = await fetch(`${LEARN_URL}?t=${Math.floor(Date.now() / 600000)}`, { cache: 'no-store' });
			if (!r.ok) throw new Error(String(r.status));
			const j = await r.json();
			if (!Array.isArray(j?.model?.w)) throw new Error('no model');
			learned = { model: j.model, rounds: j.rounds ?? 0, shapes: j.shapes ?? 0, ratio: j.test?.ratio ?? NaN, updated: j.updated ?? '' };
		} catch {
			// no training yet: the hand-made rule the training starts from
			learned = { model: startModel(), rounds: 0, shapes: 0, ratio: NaN, updated: '' };
		}
		if (p.mode === 'free') replan();
	}
	function heavyOpts(kind: Heavy): Record<string, Partial<PlanOptions>> | null {
		if (kind === 'best') return optOk ? ($state.snapshot(p.opt!.areaOpts) as Record<string, Partial<PlanOptions>>) : null;
		if (!learned) return null;
		return Object.fromEntries(runIds.map((id) => [id, { mode: 'free' as const, model: learned!.model, beam: 4, freeTries: 2 }]));
	}
	const heavyKey = (kind: Heavy) => kind + optSig + JSON.stringify(heavyOpts(kind));
	/** a heavy plan if it's worked out already; otherwise starts working it out and returns null */
	function heavyRun(kind: Heavy): RunResult | null {
		const ao = heavyOpts(kind);
		if (!ao) return null;
		const key = heavyKey(kind);
		if (heavyCache[kind]?.key === key) return heavyCache[kind]!.r;
		if (heavyPending[kind] === key) return null;
		const inp = planInput($state.snapshot(S) as SiteState);
		if (!inp) return null;
		heavyPending[kind] = key;
		if (!runWorker) {
			runWorker = new Worker(new URL('../lib/opt.worker.ts', import.meta.url), { type: 'module' });
			runWorker.onmessage = (e) => {
				if (e.data.type !== 'run') return;
				const k: Heavy = e.data.kind;
				heavyPending[k] = '';
				heavyCache[k] = { key: e.data.key, r: e.data.result };
				if (e.data.key !== heavyKey(k)) return;
				if (p.mode === k) replan();
				else compare = compare.map((c) => (c.k === k ? { ...c, s: e.data.result.steps.length ? e.data.result.stats : null } : c));
			};
		}
		runWorker.postMessage({ type: 'run', kind, key, areaOpts: ao, ...inp });
		return null;
	}
	/** what buildRun needs for a pattern, as plain data a worker can take */
	function runArgs(f: LocalFrame, areas: AreaState[], mode: Mode) {
		const [base, ao] = mode === 'best' ? (['lanes', optOk ? $state.snapshot(p.opt!.areaOpts) : {}] as const) : ([mode, {}] as const);
		return {
			areas: areas.map((a) => ({ id: a.id, name: a.name, outer: a.outer.map(f.toXY), holes: a.holes.map((h) => h.map(f.toXY)), throwEdges: [...a.throwEdges], stuck: (a.stuck ?? []).map(f.toXY), blocks: blocksXY(a, f) })),
			paths: S.paths.map((x) => ({ id: x.id, name: x.name, pts: x.pts.map(f.toXY) })),
			dock: S.dock ? f.toXY(S.dock as LL) : null,
			runIds: [...runIds],
			opts: { ...$state.snapshot(opts()), mode: base },
			full: { radius: p.radius * FT, width: DEFAULTS.width, throwDist: p.throwDist * FT, machineLen: DEFAULTS.machineLen, machineWid: DEFAULTS.machineWid },
			areaOpts: ao as Record<string, Partial<PlanOptions>>
		};
	}
	// Plans are worked out in workers, so the page never freezes. A new change stops the old work.
	let mainWorker: Worker | null = null,
		cmpWorker: Worker | null = null,
		planSeq = 0;
	const newWorker = () => new Worker(new URL('../lib/opt.worker.ts', import.meta.url), { type: 'module' });
	// ---------- the optimiser: tries the patterns and their options, area by area, in a worker ----------
	/** what the optimiser's result depends on: the layout and the machine settings, not the pattern */
	const optSig = $derived(optSigOf(S));
	const optOk = $derived(!!p.opt && p.opt.sig === optSig);
	let optRun = $state.raw<{ done: number; total: number; trying: string; effort: number } | null>(null);
	let optWorker: Worker | null = null;
	function startOpt() {
		const areas = S.areas.filter((a) => a.outer.length >= 3);
		if (!areas.length || !S.dock) return;
		const f = new LocalFrame([...areas.flatMap((a) => a.outer), S.dock] as LL[]);
		const sig = optSig;
		optWorker?.terminate();
		optWorker = new Worker(new URL('../lib/opt.worker.ts', import.meta.url), { type: 'module' });
		optRun = { done: 0, total: 1, trying: 'Starting…', effort: NaN };
		optWorker.onmessage = (e) => {
			const v = e.data;
			optRun = { done: v.done, total: v.total, trying: v.trying, effort: v.best.effort };
			if (v.final) {
				optWorker?.terminate();
				optWorker = null;
				optRun = null;
				const b = v.best;
				S.params = { ...S.params, mode: 'best', opt: { sig, areaOpts: b.areaOpts, effort: b.effort, over: b.over, coverage: b.coverage, start: { effort: b.start.effort, over: b.start.over, coverage: b.start.coverage } } };
				changed();
			}
		};
		optWorker.onerror = (e) => {
			optWorker?.terminate();
			optWorker = null;
			optRun = null;
			error = `The optimiser hit a problem (${e.message}).`;
		};
		optWorker.postMessage(planInput($state.snapshot(S) as SiteState));
	}
	// ---------- the overnight search: GitHub's servers search for hours, the site loads the result ----------
	const REPO = 'keba74/snowblower-path-planner';
	const SEARCH_URL = `https://github.com/${REPO}/actions/workflows/search.yml`;
	const RESULT_URL = `https://raw.githubusercontent.com/${REPO}/search-results/out/latest.json`;
	let overnightMsg = $state('');
	/** copy the layout for the search page; the link itself opens that page */
	function copyForSearch() {
		const si = searchInput($state.snapshot(S) as SiteState);
		if (!si) return;
		const text = JSON.stringify(si);
		io = text;
		navigator.clipboard?.writeText(text).then(
			() => (overnightMsg = 'Layout copied. On the GitHub page tap “Run workflow”, paste it into Layout and tap the green “Run workflow”. Come back in a few hours and tap “Load overnight result”.'),
			() => (overnightMsg = 'Couldn’t copy by itself: the layout is in the box under Save, copy it from there.')
		);
	}
	async function loadOvernight() {
		overnightMsg = 'Loading…';
		try {
			const r = await fetch(`${RESULT_URL}?t=${Date.now()}`, { cache: 'no-store' });
			if (!r.ok) throw new Error(r.status === 404 ? 'none yet' : `error ${r.status}`);
			const res = await r.json();
			if (!res?.opt?.areaOpts) throw new Error('not a search result');
			const when = res.updated ? new Date(res.updated).toLocaleString() : 'unknown time';
			if (res.sig !== sigHash(optSig)) {
				overnightMsg = `The overnight result (saved ${when}) is for a different layout or different settings, so it wasn't loaded. Search again with this layout, or put back the settings it was run with.`;
				return;
			}
			S.params = { ...S.params, mode: 'best', opt: { ...res.opt, sig: optSig } };
			changed();
			overnightMsg = `Loaded the overnight result from ${when}, after ${Math.round(res.minutes ?? 0)} minutes of searching.`;
		} catch (e) {
			const m = e instanceof Error ? e.message : String(e);
			overnightMsg = m === 'none yet' ? 'No overnight result saved yet. If a search is running, it saves its best so far every 20 minutes.' : `Couldn't load the overnight result (${m}).`;
		}
	}
	function stopOpt() {
		optWorker?.terminate();
		optWorker = null;
		optRun = null;
	}
	// ---------- the patterns side by side ----------
	const MODES: { k: Mode; label: string }[] = [
		{ k: 'engine', label: 'Path engine' },
		{ k: 'curves', label: 'Gentle curves' },
		{ k: 'spin', label: 'Spin corridors' },
		{ k: 'lanes', label: 'Straight lanes' },
		{ k: 'zones', label: 'Spin zones' },
		{ k: 'twostep', label: 'Two-step' },
		{ k: 'corners', label: 'Fewest spin zones' },
		{ k: 'trident', label: 'Trident turns (experiment)' },
		{ k: 'rake', label: 'Ideal with turning spaces (experiment)' },
		{ k: 'ring', label: 'Edge ring first' },
		{ k: 'blocks', label: 'My blocks' },
		{ k: 'free', label: 'Learned planner (experiment)' },
		{ k: 'ideal', label: 'Ideal (reference)' }
	];
	let zonePlans: CorridorPlan[] | null = null;
	/** Fewest spin zones: shade the planned spin corridors and zones on the map and in Play */
	let showAreas = $state(true);
	function showZoneAreas() {
		const on = showAreas && !!zonePlans && !!frame;
		const r = spinRadius(DEFAULTS.machineLen, DEFAULTS.machineWid);
		mv?.drawZoneAreas(on ? zonePlans : null, frame, r);
		if (fx) fx.zones = on ? { rings: zonePlans!.flatMap((c) => c.corridors.flatMap((k) => k.rings)), circles: zonePlans!.flatMap((c) => c.zones.map((z) => ({ c: z, r }))) } : null;
		fx?.draw(tPos, 0.35 * Math.max(4, speed));
	}
	let preview = $state.raw<{ name: string; parts: number; corridors: number; zones: number }[]>([]);
	let compare = $state.raw<{ k: Mode; label: string; s: RunResult['stats'] | null }[]>([]);
	let cmpTimer: ReturnType<typeof setTimeout> | undefined;
	function scheduleCompare(f: LocalFrame, areas: AreaState[], main: RunResult) {
		clearTimeout(cmpTimer);
		cmpWorker?.terminate();
		cmpWorker = null;
		const modes = optOk ? [...MODES, { k: 'best' as Mode, label: 'Best found (optimiser)' }] : MODES;
		compare = modes.map((m) => ({ ...m, s: m.k === p.mode ? main.stats : m.k === 'engine' && instead ? instead.stats : null }));
		if (!main.steps.length) return (compare = []);
		const todo = modes.filter((m) => m.k !== p.mode && !(m.k === 'engine' && instead));
		const seq = planSeq;
		const w = (cmpWorker = newWorker());
		const next = () => {
			if (seq !== planSeq) return;
			const m = todo.shift();
			if (!m) {
				w.terminate();
				if (cmpWorker === w) cmpWorker = null;
				return;
			}
			if (m.k === 'best' || m.k === 'free') {
				const b = heavyRun(m.k);
				const st = b && b.steps.length ? b.stats : null;
				if (b) compare = compare.map((c) => (c.k === m.k ? { ...c, s: st } : c));
				return next();
			}
			w.onmessage = (e) => {
				if (seq !== planSeq) return;
				const r = e.data.result as RunResult;
				const st = r.steps.length ? r.stats : null;
				compare = compare.map((c) => (c.k === m.k ? { ...c, s: st } : c));
				next();
			};
			w.onerror = (e) => {
				e.preventDefault();
				// a worker that hit a problem can't go on: a fresh one for the rest
				w.terminate();
				compare = compare.map((c) => (c.k === m.k ? { ...c, s: null } : c));
				if (seq === planSeq) scheduleRest(f, areas, todo, seq);
			};
			w.postMessage({ type: 'run', kind: m.k, key: '', ...runArgs(f, areas, m.k) });
		};
		next();
	}
	/** the comparisons still to do, in a fresh worker after one hit a problem */
	function scheduleRest(f: LocalFrame, areas: AreaState[], todo: { k: Mode; label: string }[], seq: number) {
		if (!todo.length || seq !== planSeq) return;
		const m = todo.shift()!;
		const w = (cmpWorker = newWorker());
		w.onmessage = (e) => {
			w.terminate();
			if (seq !== planSeq) return;
			const r = e.data.result as RunResult;
			compare = compare.map((c) => (c.k === m.k ? { ...c, s: r.steps.length ? r.stats : null } : c));
			scheduleRest(f, areas, todo, seq);
		};
		w.onerror = (e) => {
			e.preventDefault();
			w.terminate();
			scheduleRest(f, areas, todo, seq);
		};
		if (m.k === 'best' || m.k === 'free') {
			w.terminate();
			return scheduleRest(f, areas, todo, seq);
		}
		w.postMessage({ type: 'run', kind: m.k, key: '', ...runArgs(f, areas, m.k) });
	}
	function replan() {
		busy = false;
		instead = null;
		brokeBy = null;
		stopAhead();
		ahead = null;
		planSeq++;
		cmpWorker?.terminate();
		cmpWorker = null;
		clearTimeout(cmpTimer);
		compare = [];
		stop();
		result = null;
		error = '';
		const areas = S.areas.filter((a) => a.outer.length >= 3);
		if (!areas.length) return clearPlan();
		const all: LL[] = [...areas.flatMap((a) => a.outer), ...(S.dock ? [S.dock] : [])] as LL[];
		const f = new LocalFrame(all);
		frame = f;
		zonePlans = null;
		if (p.mode === 'corners') {
			// how each area is split: parts, spin corridors and corner spin zones
			const hw = DEFAULTS.width / 2,
				sp = DEFAULTS.width - p.overlap * IN;
			const inRun = areas.filter((a) => runIds.includes(a.id));
			zonePlans = inRun.map((a) => corridorPlan(inset(shapeRings(a.outer.map(f.toXY), a.holes.map((h) => h.map(f.toXY))), p.margin * IN), sp, hw, 2 * hw + 2 * sp, spinRadius(DEFAULTS.machineLen, DEFAULTS.machineWid)));
			preview = zonePlans.map((c, i) => ({ name: inRun[i].name, parts: c.parts.length, corridors: c.corridors.length, zones: c.zones.length }));
		} else preview = [];
		showZoneAreas();
		let r: RunResult;
		if ((p.mode === 'best' && optOk) || p.mode === 'free') {
			const b = heavyRun(p.mode);
			if (!b) {
				busy = true;
				return;
			}
			r = b;
			result = r;
			if (r.steps.length) {
				if (fallsShort(r)) return useEngine(r, f, areas);
				mv?.drawPlan(r, f, showCov, showThrow);
				buildTimeline();
				scheduleCompare(f, areas, r);
			}
			return;
		}
		const seq = planSeq;
		mainWorker?.terminate();
		mainWorker = null;
		aheadEngine(f, areas);
		if (p.mode === 'engine') {
			const a = ahead!;
			busy = true;
			a.then = () => {
				if (seq !== planSeq) return;
				busy = false;
				if (a.r) return showPlan(a.r, f, areas);
				error = 'The path engine hit a problem. Try moving a pathway end a little.';
				clearPlan();
			};
			return;
		}
		const w = (mainWorker = newWorker());
		busy = true;
		w.onmessage = (e) => {
			w.terminate();
			if (mainWorker === w) mainWorker = null;
			if (seq !== planSeq) return;
			busy = false;
			const r = e.data.result as RunResult;
			if (r.steps.length && fallsShort(r)) useEngine(r, f, areas);
			else showPlan(r, f, areas);
		};
		w.onerror = (e) => {
			e.preventDefault();
			w.terminate();
			if (mainWorker === w) mainWorker = null;
			if (seq !== planSeq) return;
			busy = false;
			console.error(e.message);
			error = `The planner hit a problem (${e.message || 'unknown'}). Try moving a pathway end a little.`;
			clearPlan();
		};
		w.postMessage({ type: 'run', kind: p.mode, key: '', ...runArgs(f, areas, p.mode) });
	}
	/** Keith: showing where a path breaks the rules doesn't help, something has to make the right path.
	 *  The chosen pattern broke a rule here, so the path engine builds one that doesn't. */
	const fallsShort = (r: RunResult) => r.violations.length > 0 || r.areas.some((a) => a.coverage < 0.9);
	let instead = $state.raw<RunResult | null>(null);
	let brokeBy = $state<{ label: string; what: string } | null>(null);
	// the engine works alongside the chosen pattern, so there is less to wait for when it is needed
	type Ahead = { ws: Worker[]; r: RunResult | null; done: boolean; then: (() => void) | null };
	let ahead: Ahead | null = null;
	const stopAhead = () => ahead?.ws.forEach((w) => w.terminate());
	/** the engine in a few workers at once, each trying other preferences: the best path of them all */
	function aheadEngine(f: LocalFrame, areas: AreaState[]) {
		stopAhead();
		const n = Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - (p.mode === 'engine' ? 0 : 1)));
		const a: Ahead = { ws: [], r: null, done: false, then: null };
		ahead = a;
		let left = n;
		const end = (w: Worker, r: RunResult | null) => {
			w.terminate();
			const worse = (x: RunResult, y: RunResult) => x.violations.length - y.violations.length || y.areas.filter((q) => !q.error).length - x.areas.filter((q) => !q.error).length || engineScore(x.stats) - engineScore(y.stats);
			if (r?.steps.length && (!a.r?.steps.length || worse(r, a.r) < 0)) a.r = r;
			else a.r ??= r;
			if (--left) return;
			a.done = true;
			a.then?.();
		};
		for (let k = 0; k < n; k++) {
			const w = newWorker(),
				args = runArgs(f, areas, 'engine');
			a.ws.push(w);
			w.onmessage = (e) => end(w, e.data.result as RunResult);
			w.onerror = (e) => {
				e.preventDefault();
				end(w, null);
			};
			w.postMessage({ type: 'run', kind: 'engine', key: '', ...args, opts: { ...args.opts, engineShare: { k, n } } });
		}
	}
	function useEngine(r: RunResult, f: LocalFrame, areas: AreaState[]) {
		const seq = planSeq;
		const low = r.areas.reduce((x, y) => (y.coverage < x.coverage ? y : x));
		brokeBy = { label: [...MODES, { k: 'best' as Mode, label: 'Best found' }].find((m) => m.k === p.mode)?.label ?? 'This pattern', what: r.violations.length ? `breaks your rules ${r.violations.length} ${r.violations.length === 1 ? 'time' : 'times'} here` : `clears only ${Math.round(low.coverage * 100)}% of ${low.name}` };
		result = null;
		mv?.drawPlan(null, null, showCov, showThrow);
		if (!ahead) aheadEngine(f, areas);
		const a = ahead!;
		busy = true;
		const then = () => {
			if (seq !== planSeq) return;
			busy = false;
			const b = a.r;
			// (nothing better: the chosen pattern's own plan, or where it breaks the rules)
			if (!b || !b.steps.length || b.violations.length || (!r.violations.length && b.stats.coverage < r.stats.coverage)) {
				brokeBy = null;
				return showPlan(r, f, areas);
			}
			instead = b;
			result = b;
			mv?.drawPlan(b, f, showCov, showThrow);
			buildTimeline();
			scheduleCompare(f, areas, r);
		};
		if (a.done) then();
		else a.then = then;
	}
	function showPlan(r: RunResult, f: LocalFrame, areas: AreaState[]) {
		if (ahead && !ahead.done) stopAhead();
		result = r;
		if (!r.steps.length) {
			mv?.drawPlan(null, null, showCov, showThrow);
			mv?.drawBot(null, 0, null, 0, 0, 0);
			fx?.set([], null);
			fx?.draw(0, 1);
			return;
		}
		if (drawBreaks(r, f)) {
			scheduleCompare(f, areas, r);
			return;
		}
		mv?.drawPlan(r, f, showCov, showThrow);
		buildTimeline();
		scheduleCompare(f, areas, r);
	}
	/** Keith 2026-12-23: a plan that breaks any rule is not shown. Only its rule breaks are marked, so he sees where every try failed. */
	function drawBreaks(r: RunResult, f: LocalFrame): boolean {
		if (!r.violations.length) return false;
		const vs = r.violations.map((v) => ({ ...v, note: `${v.note} (${r.steps[v.step]?.label ?? ''})`, step: -1 }));
		mv?.drawPlan({ steps: [], grids: [], violations: vs }, f, false, false);
		mv?.drawBot(null, 0, null, 0, 0, 0);
		fx?.set([], null);
		fx?.draw(0, 1);
		TL = [];
		return true;
	}
	/** rule breaks per area, from the area name at the start of each move's label */
	function breaksByArea(r: RunResult): string {
		const n = new Map<string, number>();
		for (const v of r.violations) {
			const m = /^([^:]+):/.exec(r.steps[v.step]?.label ?? '');
			const k = m ? m[1] : 'drives between areas';
			n.set(k, (n.get(k) ?? 0) + 1);
		}
		return [...n].map(([k, c]) => `${k} ${c}`).join(', ');
	}

	// ---------- playback ----------
	type Seg = { si: number; t0: number; t1: number; pivot?: boolean; c?: boolean; at?: Pt; h0?: number; dh?: number; a?: Pt; b?: Pt; h?: number; s0?: number };
	/** a plan is drawn and can be played only when it breaks none of the rules */
	const planShown = $derived(!!result?.steps.length && !result.violations?.length);
	let TL: Seg[] = [];
	let tlLen = $state(0);
	let tPos = $state(0);
	let playing = $state(false);
	let speed = $state(20);
	let stepText = $state('');
	let raf = 0,
		lastT = 0;
	const ML = 42 * IN,
		MW = 28 * IN;
	function buildTimeline() {
		TL = [];
		let t = 0;
		result!.steps.forEach((st: Step, si) => {
			if (st.kind === 'pivot') {
				const from = st.from ?? st.heading!;
				let d = Math.atan2(Math.sin(st.heading! - from), Math.cos(st.heading! - from));
				// the planner may send it the long way round, to keep the body off snow
				if (st.way && Math.abs(d) > 1e-6 && Math.sign(d) !== st.way) d += st.way * 2 * Math.PI;
				const dur = Math.abs(d) * 0.6 + 0.3;
				TL.push({ si, t0: t, t1: t + dur, pivot: true, c: !!st.centred, at: st.at, h0: from, dh: d });
				t += dur;
				return;
			}
			let s0 = 0;
			for (let q = 1; q < st.pts.length; q++) {
				const a = st.pts[q - 1],
					b = st.pts[q],
					L = Math.hypot(b[0] - a[0], b[1] - a[1]);
				if (L < 1e-6) continue;
				let h = Math.atan2(b[1] - a[1], b[0] - a[0]);
				if (st.kind === 'reverse') h += Math.PI;
				TL.push({ si, t0: t, t1: t + L, a, b, h, s0 });
				t += L;
				s0 += L;
			}
		});
		tlLen = t;
		tPos = 0;
		buildThrows();
		showPose();
	}
	// Snow leaves the chute where the planner aimed it (see throwMarks), timed by distance along the pass.
	function buildThrows() {
		const out: Throw[] = [];
		const start = new Map<number, number>();
		for (const e of TL) if (!e.pivot && !start.has(e.si)) start.set(e.si, e.t0);
		result!.steps.forEach((st, si) => {
			if (st.kind !== 'plow' || !st.throwMarks) return;
			const t0 = start.get(si) ?? 0;
			for (const m of st.throwMarks)
				if (m.amount > 1)
					out.push({
						t: t0 + m.d,
						from: m.p,
						to: m.to,
						bad: m.q < 0,
						gone: m.pickedStep != null ? (start.get(m.pickedStep) ?? 0) + (m.pickedD ?? 0) : undefined
					});
		});
		out.sort((a, b) => a.t - b.t);
		fx?.set(out, frame);
		const segs: PlowSeg[] = TL.filter((e) => !e.pivot && result!.steps[e.si].kind === 'plow').map((e) => ({ t0: e.t0, t1: e.t1, a: e.a!, b: e.b!, tint: result!.steps[e.si].tint }));
		const f = frame!;
		const shapes = S.areas.filter((a) => runIds.includes(a.id) && a.outer.length >= 3).map((a) => ({ outer: a.outer.map(f.toXY), holes: a.holes.map((h) => h.map(f.toXY)) }));
		fx?.setPlan(shapes, segs, DEFAULTS.width);
	}

	const BACK = pivotBack(DEFAULTS.machineLen);
	/** the point distance d along a polyline, or null when d is off either end */
	function along(pts: Pt[], d: number): Pt | null {
		if (d < 0) return null;
		for (let i = 1; i < pts.length; i++) {
			const L = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
			if (d <= L) return L < 1e-9 ? pts[i] : [pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * d) / L, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * d) / L];
			d -= L;
		}
		return null;
	}
	function poseAt(t: number) {
		let lo = 0,
			hi = TL.length - 1;
		while (lo < hi) {
			const m = (lo + hi) >> 1;
			if (TL[m].t1 < t) lo = m + 1;
			else hi = m;
		}
		const e = TL[lo];
		if (!e) return null;
		const f = Math.max(0, Math.min(1, (t - e.t0) / (e.t1 - e.t0 || 1)));
		if (e.pivot) {
			// it spins round the middle of its tracks, so the blower swings round it
			const h = e.h0! + e.dh! * f;
			const p: Pt = e.c ? [e.at![0] + BACK * Math.cos(h), e.at![1] + BACK * Math.sin(h)] : e.at!;
			return { p, h, si: e.si };
		}
		const p: Pt = [e.a![0] + (e.b![0] - e.a![0]) * f, e.a![1] + (e.b![1] - e.a![1]) * f];
		// the body trails the blower along the track it drove, so it lines up with the middle of the tracks
		const st = result!.steps[e.si],
			sNow = e.s0! + (e.t1 - e.t0) * f,
			rev = st.kind === 'reverse',
			q = along(st.pts, rev ? sNow + BACK : sNow - BACK);
		const h = q && Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.2 ? Math.atan2(p[1] - q[1], p[0] - q[0]) : e.h!;
		return { p, h, si: e.si };
	}
	function showPose() {
		if (!result || !result.steps.length || !TL.length) {
			stepText = '';
			mv?.drawBot(null, 0, null, 0, 0, 0);
			fx?.set([], null);
			fx?.draw(0, 1);
			return;
		}
		const watching = playing || tPos > 1e-3;
		mv?.layers(showCov, showThrow, !watching, showLines, showZones);
		if (fx) {
			fx.cover = watching;
			fx.enabled = showSnow;
			fx.draw(tPos, 0.35 * Math.max(4, speed));
		}
		const ps = poseAt(tPos);
		if (!ps) return;
		mv?.drawBot(ps.p, ps.h, frame, ML, MW, DEFAULTS.width);
		const st = result.steps[ps.si];
		const what = { plow: 'Plowing forward', reverse: 'Backing up on cleared snow', transit: 'Driving on cleared snow', pivot: 'Spinning in place' }[st.kind];
		stepText = `Step ${ps.si + 1} of ${result.steps.length}. ${what}: ${st.label}${st.chute ? `, chute ${st.chute}` : ''}.`;
	}
	function tick(now: number) {
		if (!playing) return;
		const dt = Math.min(0.1, (now - lastT) / 1000);
		lastT = now;
		tPos += dt * 0.5 * speed;
		if (tPos >= tlLen) {
			tPos = tlLen;
			stop();
		}
		showPose();
		raf = requestAnimationFrame(tick);
	}
	function stop() {
		playing = false;
		cancelAnimationFrame(raf);
	}
	function togglePlay() {
		if (!result) return;
		if (playing) return stop();
		if (tPos >= tlLen) tPos = 0;
		playing = true;
		lastT = performance.now();
		raf = requestAnimationFrame(tick);
	}
	function jump(d: number) {
		if (!result || !TL.length) return;
		stop();
		const cur = poseAt(tPos)!.si,
			target = Math.max(0, Math.min(result.steps.length - 1, cur + d));
		const e = TL.find((x) => x.si === target) ?? TL[0];
		tPos = e.t0 + 1e-6;
		showPose();
	}
	const scrub = $derived(tlLen ? Math.round((tPos / tlLen) * 1000) : 0);

	// ---------- saves ----------
	function save() {
		if (!S.areas.length) return (hint = 'Draw an area before saving.');
		const name = siteName.trim() || `Site ${new Date().toLocaleString()}`;
		const l = listSites(),
			i = l.findIndex((s) => s.name === name);
		const rec: SavedSite = { name, saved: Date.now(), data: $state.snapshot(S) as SiteState };
		if (i >= 0) l[i] = rec;
		else l.push(rec);
		writeSites(l);
		sites = l;
		hint = `Saved “${name}” in this browser. Use Export saves to keep a backup.`;
	}
	function load(site: SavedSite) {
		S = normalise(structuredClone(site.data));
		siteName = site.name;
		changed();
		mv?.fit($state.snapshot(S) as SiteState);
	}
	let armedDelete = $state(-1);
	function del(i: number) {
		if (armedDelete !== i) return (armedDelete = i);
		const l = listSites();
		l.splice(i, 1);
		writeSites(l);
		sites = l;
		armedDelete = -1;
	}
	function download(name: string, text: string, type: string) {
		io = text;
		try {
			const a = document.createElement('a');
			a.href = URL.createObjectURL(new Blob([text], { type }));
			a.download = name;
			document.body.appendChild(a);
			a.click();
			a.remove();
		} catch {
			/* the text stays in the box */
		}
	}
	function importSaves() {
		try {
			const arr = JSON.parse(io);
			// one layout (from "Show current layout"): open it
			if (!Array.isArray(arr) && arr && (Array.isArray(arr.areas) || Array.isArray(arr.outer))) {
				S = normalise(arr);
				changed();
				hint = 'Layout loaded.';
				return;
			}
			if (!Array.isArray(arr)) throw new Error('not a list');
			const l = listSites();
			for (const s of arr)
				if (s?.name && (Array.isArray(s?.data?.outer) || Array.isArray(s?.data?.areas))) {
					const i = l.findIndex((x) => x.name === s.name);
					if (i >= 0) l[i] = s;
					else l.push(s);
				}
			writeSites(l);
			sites = l;
			hint = `Imported. You now have ${l.length} saved areas.`;
		} catch {
			hint = 'That text is not a saves export.';
		}
	}
	function exportGeo() {
		if (!result?.steps.length || !frame) return;
		const f = frame;
		const ll = (pt: Pt) => {
			const q = f.toLL(pt);
			return [+q[1].toFixed(7), +q[0].toFixed(7)];
		};
		const fc = {
			type: 'FeatureCollection',
			features: result.steps.map((st, i) =>
				st.kind === 'pivot'
					? { type: 'Feature', properties: { order: i + 1, kind: 'spin', heading_deg: +(90 - (st.heading! * 180) / Math.PI).toFixed(1) }, geometry: { type: 'Point', coordinates: ll(st.at!) } }
					: { type: 'Feature', properties: { order: i + 1, kind: st.kind, label: st.label, chute: st.chute ?? null }, geometry: { type: 'LineString', coordinates: st.pts.map(ll) } }
			)
		};
		download('snowblower-path.geojson', JSON.stringify(fc), 'application/geo+json');
	}
	function passList() {
		if (!result?.steps.length || !frame) return;
		const f = frame;
		const brg = (a: Pt, b: Pt) => (((90 - (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI) % 360) + 360) % 360;
		io = result.steps
			.filter((s) => s.kind === 'plow')
			.map((st, i) => {
				const A = f.toLL(st.pts[0]),
					B = f.toLL(st.pts[st.pts.length - 1]);
				return `${i + 1}. ${st.label}: ${Math.round(polyLen(st.pts) / FT)} ft heading ${Math.round(brg(st.pts[st.pts.length - 2], st.pts[st.pts.length - 1]))}°, chute ${st.chute ?? '-'}, from ${A[0].toFixed(6)},${A[1].toFixed(6)} to ${B[0].toFixed(6)},${B[1].toFixed(6)}`;
			})
			.join('\n');
	}

	// ---------- location ----------
	function locate() {
		if (!navigator.geolocation) return (hint = 'This browser cannot share your location. Type an address instead.');
		hint = 'Finding you…';
		navigator.geolocation.getCurrentPosition(
			(pos) => {
				mv?.map.setView([pos.coords.latitude, pos.coords.longitude], 19);
				hint = HINT[tool ?? 'none'];
			},
			() => (hint = 'Location was blocked. Type your address or “lat, lng” above.'),
			{ enableHighAccuracy: true, timeout: 15000 }
		);
	}
	async function search() {
		const q = query.trim();
		if (!q) return;
		const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
		if (m) return mv?.map.setView([+m[1], +m[2]], 19);
		try {
			hint = 'Searching…';
			const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q));
			const j = await r.json();
			if (j[0]) {
				mv?.map.setView([+j[0].lat, +j[0].lon], 19);
				hint = HINT[tool ?? 'none'];
			} else hint = 'No match. Try a fuller address.';
		} catch {
			hint = 'Search failed. Try “lat, lng”, or Use my location.';
		}
	}

	const throwLabel = $derived(S.areas.some((a) => a.throwEdges.length) ? 'of the snow thrown over a throw line' : 'of the snow thrown out over an edge');
	const fmtFt = (m: number) => `${Math.round(m / FT).toLocaleString()} ft`;
	const stats = $derived.by(() => {
		if (!result?.steps.length) return [];
		const s = result.stats;
		return [
			[`${(s.coverage * 100).toFixed(1)}%`, result.areas.length > 1 ? `cleared over ${result.areas.length} areas` : 'of the area cleared'],
			[`${Math.round(s.areaM2 / (FT * FT)).toLocaleString()} sq ft`, 'area'],
			...(s.pathD > 0 ? [[fmtFt(s.pathD), 'of pathways plowed']] : []),
			[fmtFt(s.plowD), 'plowing forward'],
			[fmtFt(s.revD), 'backing up on cleared snow'],
			[fmtFt(s.overD), 'in all over ground already cleared'],
			[fmtFt(s.trD), 'driving on cleared snow'],
			[`${s.pivots}`, `spins (${Math.round(s.turns)} quarter turns)`],
			[`${Math.round(s.snowOut * 100)}%`, throwLabel],
			[`${Math.round(s.snowLeft * 100)}%`, 'of the snow left on the ground'],
			[`${s.passes}`, `plowing passes (${s.secondPasses} second passes)`],
			[`${s.added}`, p.mode === 'curves' ? 'spines and branch groups added' : 'corridors and strips added']
		];
	});

	onMount(() => {
		let cancelled = false;
		loadLearned();
		(async () => {
			const L = (await import('leaflet')).default;
			if (cancelled) return;
			mv = new MapView(mapEl, L, {
				click(ll) {
					if (tool === 'area' || tool === 'nogo' || tool === 'path' || tool === 'block' || tool === 'rect') {
						// a pathway's first point snaps to the dock when it is close
						if (tool === 'path' && !draft.length && S.dock && metres(ll, S.dock) < 4) ll = [...S.dock] as LL;
						draft = [...draft, ll];
						if (rectDone()) {
							finish();
							return;
						}
						redrawShape();
					} else if (tool === 'stuck') {
						if (!active) return;
						const a = active;
						const list = a.stuck ?? [];
						const near = list.findIndex((q) => metres(q, ll) < 1.5);
						if (near >= 0) a.stuck = list.filter((_, i) => i !== near);
						else if (areaAt(ll)?.id === a.id) a.stuck = [...list, ll];
						else {
							hint = 'Tap inside the selected area.';
							return;
						}
						changed();
					} else if (tool === 'entry') {
						if (!S.dock) {
							hint = 'Set the dock first, then the entry point.';
							return;
						}
						const a = areaAt(ll);
						if (!a) {
							hint = 'Tap inside the area the robot drives into from the dock.';
							return;
						}
						const entry = { id: DOCK_ENTRY, name: 'Dock entry', pts: [[...S.dock], ll] as LL[] };
						S.paths = [entry, ...S.paths.filter((x) => x.id !== DOCK_ENTRY)];
						setTool(null, true);
						hint = `The robot drives from the dock straight into “${a.name}” here. Drag the yellow point to move it.`;
						changed();
					} else if (tool === 'dock') {
						S.dock = ll;
						setTool(dockEntry ? null : 'entry', true);
						changed();
					}
				},
				areaSelected: selectArea,
				vertexMoved(poly, i, ll, done) {
					if (!active) return;
					polyOf(poly)[i] = ll;
					if (done) changed();
					else {
						redrawShape();
						schedule(true);
					}
				},
				vertexDeleted(poly, i) {
					if (!active) return;
					const arr = polyOf(poly);
					if (arr.length <= 3) return;
					arr.splice(i, 1);
					if (poly < 0) {
						const n = arr.length + 1;
						active.throwEdges = active.throwEdges.filter((e) => e !== i && e !== (i - 1 + n) % n).map((e) => (e > i ? e - 1 : e));
					}
					changed();
				},
				vertexInserted(poly, i, ll) {
					if (!active) return;
					polyOf(poly).splice(i + 1, 0, ll);
					if (poly < 0) active.throwEdges = active.throwEdges.flatMap((e) => (e < i ? [e] : e === i ? [i, i + 1] : [e + 1]));
					changed();
				},
				edgeToggled(i) {
					if (!active) return;
					active.throwEdges = active.throwEdges.includes(i) ? active.throwEdges.filter((e) => e !== i) : [...active.throwEdges, i];
					changed();
				},
				holeDeleted(i) {
					if (!active) return;
					active.holes = active.holes.filter((_, k) => k !== i);
					changed();
				},
				dockMoved(ll, done) {
					// pathway points sitting on the dock move with it
					const old = S.dock;
					S.dock = ll;
					if (old) for (const x of S.paths) if (x.pts.length && metres(x.pts[0], old) < 0.05) x.pts[0] = ll;
					if (done) changed();
					else {
						redrawShape();
						schedule(true);
					}
				},
				pathVertexMoved(id, i, ll, done) {
					const x = S.paths.find((q) => q.id === id);
					if (!x) return;
					x.pts[i] = ll;
					if (done) changed();
					else {
						redrawShape();
						schedule(true);
					}
				},
				pathVertexDeleted(id, i) {
					const x = S.paths.find((q) => q.id === id);
					if (!x || x.pts.length <= 2) return;
					x.pts.splice(i, 1);
					changed();
				},
				draftClosed: finish,
				blockSelected(areaId, id) {
					if (S.activeArea !== areaId) selectArea(areaId);
					selBlock = selBlock === id ? null : id;
					hint = selBlock ? 'Drag a corner to resize or reshape the block, the square in the middle to move it, the round handle to turn it. Tap the block again when done.' : HINT[tool ?? 'none'];
					redrawShape();
				},
				blockEdited(areaId, id, pts, done) {
					const b = S.areas.find((a) => a.id === areaId)?.blocks?.find((x) => x.id === id);
					if (!b) return;
					b.pts = pts;
					if (done) changed();
					else redrawShape();
				}
			});
			mv.onTiles = (ok) => (tilesOk = ok);
			fx = new SnowFx(mv.map);
			setTimeout(() => {
				if (!cancelled && mv && !mv.map.getContainer().querySelector('.leaflet-tile-loaded')) tilesOk = false;
			}, 8000);
			const fresh = !hadLast();
			S = loadLast();
			// ?safe: open on Straight lanes, in case the saved pattern won't plan on this device
			if (new URLSearchParams(location.search).has('safe')) S.params = { ...S.params, mode: 'lanes' };
			sites = listSites();
			changed();
			if (S.areas.length) mv.fit($state.snapshot(S) as SiteState);
			else if (fresh) locate();
		})();
		return () => {
			cancelled = true;
			stop();
			fx?.destroy();
			mv?.map.remove();
		};
	});

	$effect(() => {
		mv?.layers(showCov, showThrow, !(playing || tPos > 1e-3), showLines, showZones);
	});
	$effect(() => {
		// the map needs to know when the panel changes its size
		void panelOpen;
		setTimeout(() => mv?.map.invalidateSize(), 50);
	});
</script>

<svelte:head>
	<title>Snowblower path planner</title>
	<meta name="description" content="Plan a coverage path for a tracked snowblower that never turns sharply or reverses on fresh snow." />
</svelte:head>

<div class="app" class:closed={!panelOpen}>
	<aside>
		<header>
			<h1>Snowblower path planner</h1>
			<button class="ghost" onclick={() => (panelOpen = false)}>Hide</button>
		</header>
		<p class="sub">Plow forward only. Back up only on snow it just cleared. Spin only on cleared ground.</p>

		<h2>1. Find your place</h2>
		<div class="row">
			<input type="text" placeholder="Address or lat, lng" bind:value={query} onkeydown={(e) => e.key === 'Enter' && search()} />
			<button onclick={search}>Go</button>
		</div>
		<div class="row"><button onclick={locate}>Use my location</button></div>

		<h2>2. Draw areas and pathways</h2>
		<div class="row">
			<button class:on={tool === 'area'} onclick={() => setTool('area')}>New area</button>
			<button class:on={tool === 'dock'} onclick={() => setTool('dock')}>{S.dock ? 'Move dock' : 'Set dock'}</button>
		</div>
		<div class="row">
			<button class:on={tool === 'entry'} onclick={() => setTool('entry')} disabled={!S.dock}>{dockEntry ? 'Move dock entry' : 'Set dock entry'}</button>
		</div>
		<div class="row">
			<button class:on={tool === 'path'} onclick={() => setTool('path')}>New pathway</button>
			<button class:on={tool === 'nogo'} onclick={() => setTool('nogo')} disabled={!active}>No-go zone</button>
		</div>
		<div class="row">
			<button class:on={tool === 'throw'} onclick={() => setTool('throw')} disabled={!active}>Throw edges</button>
			<button class:on={tool === 'stuck'} onclick={() => setTool('stuck')} disabled={!active}>Stuck spots</button>
		</div>
		<div class="row">
			<button class:on={tool === 'rect'} onclick={() => setTool('rect')} disabled={!active}>Block: rectangle</button>
			<button class:on={tool === 'block'} onclick={() => setTool('block')} disabled={!active}>Block: own shape</button>
		</div>
		<label class="check"
			><input type="checkbox" bind:checked={locked} onchange={redrawShape} /> Lock edges, pathways and dock (untick to move their points)</label
		>
		<div class="row">
			<button onclick={finish} disabled={draft.length < minDraft}>Finish</button>
			<button onclick={undoPoint} disabled={!draft.length}>Undo point</button>
			<button onclick={clearAll}>{clearArmed ? 'Tap again to clear' : 'Clear all'}</button>
		</div>
		<p class="hint">{hint}</p>

		<h3>Areas</h3>
		<ul class="items">
			{#each S.areas as a (a.id)}
				<li class:on={a.id === S.activeArea}>
					<input type="radio" name="area" checked={a.id === S.activeArea} onchange={() => selectArea(a.id)} aria-label={'Select ' + a.name} />
					<input type="text" value={a.name} onchange={(e) => { a.name = (e.currentTarget as HTMLInputElement).value.trim() || a.name; changed(); }} aria-label="Area name" />
					{#if result?.unreached.includes(a.name)}<span class="tag bad" title="No pathway in this run gets here">no way in</span>{/if}
					<button class="x" onclick={() => deleteArea(a.id)} aria-label={'Delete ' + a.name}>✕</button>
				</li>
			{:else}
				<li class="hint">No areas yet.</li>
			{/each}
		</ul>
		<h3>Pathways</h3>
		<ul class="items">
			{#each S.paths as x (x.id)}
				<li>
					<input type="text" value={x.name} onchange={(e) => { x.name = (e.currentTarget as HTMLInputElement).value.trim() || x.name; changed(); }} aria-label="Pathway name" />
					<span class="tag">{endName(x, true)} → {endName(x, false)}</span>
					<button class="x" onclick={() => deletePath(x.id)} aria-label={'Delete ' + x.name}>✕</button>
				</li>
			{:else}
				<li class="hint">No pathways yet. Add as many as you like; each joins two areas or the dock and an area.</li>
			{/each}
		</ul>

		<h3>Blocks{active ? ` in ${active.name}` : ''}</h3>
		{#if active}
			<ul class="items">
				{#each active.blocks ?? [] as b, i (b.id)}
					<li class="blk">
						<button class="x" class:on={selBlock === b.id} onclick={() => { selBlock = selBlock === b.id ? null : b.id; hint = selBlock ? 'Drag a corner to resize or reshape the block, the square in the middle to move it, the round handle to turn it. Tap the block again when done.' : HINT[tool ?? 'none']; redrawShape(); }} disabled={!b.pts} aria-label={'Edit ' + b.name} title="Move, resize or turn on the map">{i + 1}</button>
						<input type="text" value={b.name} onchange={(e) => { b.name = (e.currentTarget as HTMLInputElement).value.trim() || b.name; changed(); }} aria-label="Block name" />
						<button class="x" onclick={() => { active.blocks = (active.blocks ?? []).filter((x) => x.id !== b.id); changed(); }} aria-label={'Delete ' + b.name}>✕</button>
						<span class="brk"></span>
						<select value={b.type} onchange={(e) => { b.type = (e.currentTarget as HTMLSelectElement).value as typeof b.type; changed(); }} aria-label="Block type">
							{#if b.pts}
								<option value="lanes">Normal (back and forth)</option>
								<option value="sidewalk">Sidewalk (in and back out)</option>
							{:else}
								<option value="boundary">Boundary laps</option>
							{/if}
						</select>
						{#if b.type === 'boundary'}
							<input class="laps" type="number" min="1" max="10" value={b.laps ?? 4} onchange={(e) => { b.laps = Math.max(1, Math.round(+(e.currentTarget as HTMLInputElement).value || 1)); changed(); }} aria-label="Laps" />
						{/if}
						<button class="x" onclick={() => moveBlock(active, i, -1)} disabled={i === 0} aria-label="Move up">↑</button>
						<button class="x" onclick={() => moveBlock(active, i, 1)} disabled={i === (active.blocks?.length ?? 0) - 1} aria-label="Move down">↓</button>
					</li>
				{:else}
					<li class="hint">No blocks yet. Draw rectangles or your own shapes over this area; they run in this list's order with the “My blocks” pattern.</li>
				{/each}
			</ul>
			<div class="row"><button onclick={addBoundary}>Add boundary laps</button></div>
		{:else}
			<p class="hint">Select an area to draw its blocks.</p>
		{/if}

		<h2>3. Run</h2>
		<div class="row">
			<select value={S.activeRun ?? ''} onchange={(e) => { S.activeRun = (e.currentTarget as HTMLSelectElement).value || null; changed(); }} aria-label="Run">
				<option value="">All areas</option>
				{#each S.runs as r (r.id)}<option value={r.id}>{r.name}</option>{/each}
			</select>
			<button onclick={newRun}>New run</button>
		</div>
		{#if activeRun}
			<div class="row">
				<input type="text" value={activeRun.name} onchange={(e) => { activeRun.name = (e.currentTarget as HTMLInputElement).value.trim() || activeRun.name; changed(false); }} aria-label="Run name" />
				<button onclick={deleteRun}>Delete run</button>
			</div>
			{#each S.areas as a (a.id)}
				<label class="check"><input type="checkbox" checked={activeRun.areaIds.includes(a.id)} onchange={(e) => toggleRunArea(a.id, (e.currentTarget as HTMLInputElement).checked)} /> {a.name}</label>
			{/each}
		{/if}
		{#if result?.unreached.length}
			<div class="warn">
				No pathway gets to {result.unreached.map((n) => `“${n}”`).join(', ')}. Draw one from the dock or from another area in this run.
				<div class="row"><button class="primary" onclick={() => setTool('path', true)}>Draw a pathway</button></div>
			</div>
		{/if}
		<p class="hint">The robot clears one area at a time. It leaves the dock along its pathway, clears that area, then plows each pathway onward, farthest branch first, and comes home by backing up along pathways it has already plowed.</p>

		<h2>4. Pattern</h2>
		<div class="seg" role="radiogroup" aria-label="Pattern">
			<button role="radio" aria-checked={p.mode === 'engine'} class:on={p.mode === 'engine'} onclick={() => setParam('mode', 'engine')}>
				<b>Path engine (builds from your rules)</b><span>No fixed pattern. It builds the path one move at a time and tries each move against your rules first. A move that breaks one is thrown away and the next best is tried; at a dead end it takes moves back. It is also used when another pattern breaks a rule or leaves a big part of an area.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'curves'} class:on={p.mode === 'curves'} onclick={() => setParam('mode', 'curves')}>
				<b>Gentle curves</b><span>Spines from the turning pad with branching ribs on gentle arcs.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'spin'} class:on={p.mode === 'spin'} onclick={() => setParam('mode', 'spin')}>
				<b>Spin corridors</b><span>Wide cleared corridors, then straight lanes at 90° with spins on the corridor.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'lanes'} class:on={p.mode === 'lanes'} onclick={() => setParam('mode', 'lanes')}>
				<b>Straight lanes (optimized)</b><span>Long straight lanes between a corridor and a turning strip. It turns on cleared ground instead of backing up, and backs up only where it can't turn.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'zones'} class:on={p.mode === 'zones'} onclick={() => setParam('mode', 'zones')}>
				<b>Spin zones</b><span>A cleared spin zone at each end of the lanes, carved where it arrives and stretched along the lane ends, so lanes turn at both ends.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'twostep'} class:on={p.mode === 'twostep'} onclick={() => setParam('mode', 'twostep')}>
				<b>Two-step (spin zones first)</b><span>Part 1 clears a spin zone at each end of the lanes. Part 2 runs one lane per line from zone to zone, back and forth, taking whichever lane is nearest next. The blower keeps running when it crosses cleared ground.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'ideal'} class:on={p.mode === 'ideal'} onclick={() => setParam('mode', 'ideal')}>
				<b>Ideal (reference)</b><span>Plain back-and-forth lanes like Yarbo's own planner, spinning 90° and backing up a little anywhere, as if it never got stuck. The other patterns are measured against it. Spins on snow are orange.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'corners'} class:on={p.mode === 'corners'} onclick={() => setParam('mode', 'corners')}>
				<b>Fewest spin zones</b><span>Splits each area into near-rectangles with the lanes along their long side, and a spin corridor across each end, carved forward only from a spin zone at each corner. Green: making room first. Red: the lanes between the corridors.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'ring'} class:on={p.mode === 'ring'} onclick={() => setParam('mode', 'ring')}>
				<b>Edge ring first</b><span>The fewest turn spots: first a band of laps round the edge, plowed forwards all the way and wide enough to spin anywhere in it. Then straight lanes from edge to edge, turning 90° in the band at each end, so it never backs out of a lane. Where the band doesn't fit (a small area), that area uses the best other pattern.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'blocks'} class:on={p.mode === 'blocks'} onclick={() => setParam('mode', 'blocks')}>
				<b>My blocks</b><span>Your own plan: the blocks you drew in each area, in your order. Normal: back and forth, turning at the ends. Sidewalk: each pass forward in and back out along its own track, then over to the next. Boundary: laps round the edge. Runs as drawn; spins on snow show red. Areas with no blocks use Straight lanes.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'trident'} class:on={p.mode === 'trident'} onclick={() => setParam('mode', 'trident')}>
				<b>Trident turns (experiment)</b><span>Back-and-forth lanes like the ideal. At the end of each lane, instead of spinning on snow, it plows a few short curved prongs (a trident) to make room to turn into the next lane, then plows that lane back.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'rake'} class:on={p.mode === 'rake'} onclick={() => setParam('mode', 'rake')}>
				<b>Ideal with turning spaces (experiment)</b><span>Your sketch: the Ideal's back-and-forth lanes, but instead of the 90° turns, at the end of each lane it plows a few short curved prongs toward the next lane to make a small turning space, spins there on cleared ground and plows the next lane back. No spine, no corridors, and no edge laps (the lanes and fans go right to the edges). Spins on snow show red.</span>
			</button>
		</div>
		<label class="check"
			><input type="checkbox" checked={p.turnFirst ?? true} onchange={(e) => setParam('turnFirst', (e.currentTarget as HTMLInputElement).checked)} /> Turn in a trident instead of backing down a path (backs up only where no trident fits; not the Ideal)</label
		>
		{#if p.mode === 'trident'}
			<p class="hint">The prongs use the "Tightest curve while carving spin zones" slider below. A spin needs a cleared circle about 1.6 m across, so each trident reaches about three lanes wide. After the last prong it spins in the trident and drives forward into the next lane. Where backing up a short way to cleared ground is cheaper than a trident, it does that instead, unless you tick the box below.</p>
			<label class="check"
				><input type="checkbox" checked={p.padAlways ?? false} onchange={(e) => setParam('padAlways', (e.currentTarget as HTMLInputElement).checked)} /> Trident at every lane end that needs one (uses more battery)</label
			>
			<label class="check"
				><input type="checkbox" checked={p.spine ?? true} onchange={(e) => setParam('spine', (e.currentTarget as HTMLInputElement).checked)} /> Spine between throw lines that face each other (a 3-prong trident first, then passes across it)</label
			>
		{/if}
		{#if p.mode === 'corners'}
			<p class="hint">Green comes first, one corridor at a time: one drive out to a corner, back-and-forth curves there to carve the spin zone, then the corridor across to its partner zone (carved the same way where it ends), three passes wide. Then the same at the other end. Red are the lanes, end to end, spinning in the cleared corridors. Where a zone won't fit (a pointed corner) or can't be reached, the lanes there run on to the edge and back out.</p>
			<label class="check"><input type="checkbox" bind:checked={showAreas} onchange={showZoneAreas} /> Show the spin zones and corridors (shaded green), also in Play</label>
			{#each preview as a (a.name)}<p class="hint"><b>{a.name}:</b> {a.parts} {a.parts === 1 ? 'part' : 'parts'}, {a.corridors} spin {a.corridors === 1 ? 'corridor' : 'corridors'}, {a.zones} spin zones.</p>{/each}
		{:else}
		<p class="hint">{p.mode === 'engine' ? 'It tries several plans for each area and keeps the one that clears the most for the least driving. The finished path is still checked by the separate rule checker.' : p.mode === 'ideal' ? 'The lane direction is picked automatically. This pattern ignores the curve radius and the spin rules, so the real machine may get stuck at the orange spins.' : p.mode === 'lanes' || p.mode === 'rake' || p.mode === 'zones' || p.mode === 'twostep' ? 'The lane direction is picked automatically to give the fewest turns. A spin only happens where its whole circle is inside the area and already cleared.' : 'Spines and corridors are placed automatically, one at a time, wherever the most snow is still left.'}</p>
		{/if}
		{#if p.mode === 'curves'}
			<label class="check"
				><input type="checkbox" checked={p.spinFallback} onchange={(e) => setParam('spinFallback', (e.currentTarget as HTMLInputElement).checked)} /> Where no curve fits, widen a spine into a spin corridor</label
			>
			<label class="check"
				><input type="checkbox" checked={p.allow90} onchange={(e) => setParam('allow90', (e.currentTarget as HTMLInputElement).checked)} /> Allow 90° turns (branches at up to 90°, still on gentle curves)</label
			>
		{/if}
		{#if p.mode === 'twostep'}
			<div class="sl">
				<label for="s_zoneAccess">Drive out to each spin zone</label>
				<select id="s_zoneAccess" value={p.zoneAccess} onchange={(e) => setParam('zoneAccess', (e.currentTarget as HTMLSelectElement).value)}>
					<option value="lane">Along one of the lanes (recommended)</option>
					<option value="own">On its own straight drive</option>
				</select>
			</div>
		{/if}
		{#each sliders.filter((s) => !s.modes || s.modes.includes(p.mode)) as s (s.k)}
			<div class="sl">
				<label for={'s_' + String(s.k)}>{s.label}</label>
				<output>{p[s.k]} {s.unit}</output>
				<input id={'s_' + String(s.k)} type="range" min={s.min} max={s.max} step={s.step} value={p[s.k]} oninput={(e) => setParam(s.k, +(e.currentTarget as HTMLInputElement).value)} />
				{#if s.note}<small>{s.note}</small>{/if}
			</div>
		{/each}

		<h2>5. Result {#if busy}<span class="busy">updating…</span>{/if}</h2>
		{#if error}<div class="warn">{error}</div>{/if}
		{#if !result?.steps.length && !error}<p class="hint">{!S.areas.length ? 'Draw an area to see a path.' : !S.dock ? 'Set the dock to see a path.' : 'Draw a pathway from the dock into an area to see a path.'}</p>{/if}
		{#if compare.length}
			<table class="cmp">
				<thead><tr><th>Pattern</th><th>Battery*</th><th>vs ideal</th><th>Over cleared**</th><th>Spins</th><th>Rule breaks</th><th>Cleared</th></tr></thead>
				<tbody>
					{#each compare as c (c.k)}
						{@const best = Math.min(...compare.filter((x) => x.s && x.k !== 'ideal').map((x) => x.s!.effort))}
						{@const ref = compare.find((x) => x.k === 'ideal')?.s}
						<tr class:on={c.k === p.mode} onclick={() => setParam('mode', c.k)}>
							<td>{c.label}</td>
							{#if c.s}
								<td class:best={c.s.effort === best}>{fmtFt(c.s.effort)}</td>
								<td>{c.k === 'ideal' ? 'ref.' : ref ? `+${Math.round((100 * (c.s.effort - ref.effort)) / ref.effort)}%` : '…'}</td>
								<td>{fmtFt(c.s.overD)}</td>
								<td>{c.s.pivots}</td>
								<td class:bad={!!c.s.ruleBreaks}>{c.s.ruleBreaks ?? '–'}</td>
								<td>{(c.s.coverage * 100).toFixed(1)}%</td>
							{:else}
								<td colspan="6" class="dim">working…</td>
							{/if}
						</tr>
					{/each}
				</tbody>
			</table>
			<p class="hint">*All driving, forward and backward, with each 90° spin counted as 3 ft. **Driving, backing up or plowing over ground that's already cleared. "vs ideal" is how much more battery a pattern takes than the ideal reference, which spins anywhere. Rule breaks: places where the rule checker, which replays each finished plan move by move, finds it breaking one of your rules (marked ✕ on the map). Tap a row to switch pattern.</p>
		{/if}
		{#if result?.steps.length || optRun}
			<div class="opt">
				{#if optRun}
					<p><b>Finding the best plan…</b> {optRun.done} of {optRun.total} tries{Number.isFinite(optRun.effort) ? `, best so far ${fmtFt(optRun.effort)}` : ''}</p>
					<progress max={optRun.total} value={optRun.done}></progress>
					<p class="hint">{optRun.trying}</p>
					<button onclick={stopOpt}>Stop</button>
				{:else}
					<button onclick={startOpt}>{optOk ? 'Search again' : 'Find the best plan'}</button>
					{#if optOk}
						<p class="hint">
							Best found: <b>{fmtFt(p.opt!.effort)}</b> of battery, {fmtFt(p.opt!.over)} over cleared ground, {(p.opt!.coverage * 100).toFixed(1)}% cleared (Straight lanes as it is: {fmtFt(p.opt!.start.effort)}, {fmtFt(p.opt!.start.over)}). It's the “Best found” row in the table.
							{#each S.areas.filter((a) => p.opt!.areaOpts[a.id]) as a (a.id)}<br />{a.name}: {describeOpt(p.opt!.areaOpts[a.id])}{/each}
						</p>
					{:else}
						<p class="hint">{p.opt ? 'The layout or settings changed since the last search, so run it again. ' : ''}Tries every pattern, its options and lane directions every 5°, area by area, and keeps the plan that uses least battery, counting driving over cleared ground twice and snow left behind three times over. Every rule still applies, and it never spins on snow. A few minutes; you can keep using the page.</p>
					{/if}
					<p class="overnight">
						<a class="btn" href={SEARCH_URL} target="_blank" rel="noopener" onclick={copyForSearch}>Search overnight</a>
						<button onclick={loadOvernight}>Load overnight result</button>
					</p>
					<p class="hint">{overnightMsg || 'Search overnight runs a much longer search on GitHub’s servers, up to about 5½ hours, including the free planner that builds routes move by move. Your phone can be off.'}</p>
				{/if}
			</div>
		{/if}
		<div class="stats">
			{#each stats as [b, t] (t)}<div class="stat"><b>{b}</b><span>{t}</span></div>{/each}
		</div>
		{#if (result?.areas.length ?? 0) > 1}
			<ul class="items">
				{#each result!.areas as a (a.id)}<li><span>{a.name}</span><span class="tag" class:bad={!!a.error}>{a.error ? `not cleared: ${a.error}` : `${(a.coverage * 100).toFixed(1)}% cleared`}</span></li>{/each}
			</ul>
		{/if}
		{#each (result?.warnings ?? []).filter((w) => !w.startsWith('No pathway reaches')) as w (w)}<div class="warn">{w}</div>{/each}
		<div class="legend">
			<div><i style="border-color:var(--plow)"></i>Plow forward on fresh snow</div>
			<div><i style="border-color:#ffd166;border-top-style:dotted"></i>Pathway you drew</div>
			<div><i style="border-color:var(--rev);border-top-style:dashed"></i>Back up on just-cleared snow</div>
			<div><i style="border-color:var(--tr);border-top-width:2px"></i>Drive forward on cleared snow</div>
			<div><i class="dot"></i>Spin on cleared corridor (red = not clear yet, orange = ideal reference on snow)</div>
			<div><i style="border-color:var(--ok);border-top-width:2px"></i>Throw over a throw line (blue: relayed toward one, red: onto cleared ground)</div>
			<div><i class="sq"></i>Snow the plan doesn't reach</div>
		</div>
		<label class="check"><input type="checkbox" bind:checked={showCov} /> Show cleared and missed ground</label>
		<label class="check"><input type="checkbox" bind:checked={showThrow} /> Show throw ticks</label>
		<label class="check"><input type="checkbox" bind:checked={showLines} /> Show plow lines and drives</label>
		<label class="check"><input type="checkbox" bind:checked={showZones} /> Show spin zones and spins (blue)</label>

		<h2>6. Watch it run</h2>
		<div class="row">
			<button onclick={togglePlay} disabled={!planShown}>{playing ? 'Pause' : 'Play'}</button>
			<button onclick={() => jump(-1)} disabled={!planShown}>◀ Step</button>
			<button onclick={() => jump(1)} disabled={!planShown}>Step ▶</button>
		</div>
		<div class="sl">
			<label for="spd">Playback speed</label><output>{speed}×</output>
			<input id="spd" type="range" min="1" max="100" bind:value={speed} />
		</div>
		<input
			class="scrub"
			type="range"
			min="0"
			max="1000"
			value={scrub}
			aria-label="Position in the run"
			oninput={(e) => {
				stop();
				tPos = (+(e.currentTarget as HTMLInputElement).value / 1000) * tlLen;
				showPose();
			}}
		/>
		<label class="check"><input type="checkbox" bind:checked={showSnow} onchange={showPose} /> Show thrown snow and the piles it leaves</label>
		<p class="hint">While playing, the area shows as snow. Ground disappears from it as it is plowed, and orange lines show the passes still to come (green and red in Fewest spin zones). Rewind to the start to see the whole plan again.</p>
		<div class="row"><button onclick={() => { stop(); tPos = 0; showPose(); }} disabled={!planShown}>Back to the whole plan</button></div>
		<p class="step">{stepText}</p>

		<h2>7. Save</h2>
		<div class="row">
			<input type="text" placeholder="Name, e.g. Driveway" bind:value={siteName} />
			<button onclick={save}>Save</button>
		</div>
		<ul class="sites">
			{#each sites as s, i (s.name)}
				<li><span>{s.name}</span><button onclick={() => load(s)}>Load</button><button onclick={() => del(i)}>{armedDelete === i ? 'Sure?' : 'Delete'}</button></li>
			{:else}
				<li class="hint">No saved areas yet.</li>
			{/each}
		</ul>
		<div class="row">
			<button onclick={() => download('snowblower-areas.json', JSON.stringify(listSites(), null, 1), 'application/json')}>Export saves</button>
			<button onclick={importSaves}>Import saves</button>
		</div>
		<div class="row">
			<button onclick={() => { io = JSON.stringify($state.snapshot(S)); hint = 'Your current layout is in the box below. Copy it to share it.'; }}>Show current layout</button>
		</div>
		<div class="row">
			<button onclick={exportGeo} disabled={!planShown}>Path as GeoJSON</button>
			<button onclick={passList} disabled={!planShown}>Pass list</button>
		</div>
		<textarea bind:value={io} placeholder="Exports appear here. Paste a saves export or a layout here, then press Import saves."></textarea>

		<h2>Assumptions</h2>
		<p class="assume">
			Each area is entered by a pathway; the pathway's last stretch sets the heading the machine drives in on. The machine drives in on a cleared path and never spins until short gentle ribs off the entry spine have cleared a full spin circle (the turning pad). If no dock is set, it heads from the entry toward the middle of the area. The machine is a Yarbo Core (26 × 22 in, on two tracks) with the snow blower module out front (28 in wide, 42 in long overall). The path point is the front centre of the 24 in blower. It spins round the middle of its tracks, 28.5 in behind that point, so a spin needs
			its whole 32 in radius circle cleared, out to the blower's front corners. Passes run farthest-from-the-throw-line first, and the chute (straight ahead to 90° either side of travel, never backwards; full, two-thirds or 40% throw) always aims the snow toward the nearest throw line, so it gets relayed until a pass throws it over. Ground that gets snow thrown back on it gets a second pass. Yarbo can't import paths, so use the pass list as a guide for drawing
			sidewalks in the Yarbo app.
		</p>
	</aside>

	<div class="mapwrap">
		<div class="map" bind:this={mapEl}></div>
		{#if error}
			<div class="mapmsg">{error}</div>
		{:else if S.areas.length && !S.dock}
			<div class="mapmsg info">Tap Set dock, then tap where the charging dock is.</div>
		{:else if brokeBy && instead && !playing && tPos < 1e-3}
			<div class="mapmsg info">{brokeBy.label} {brokeBy.what}. This is the path engine's path instead: it breaks no rules.</div>
		{:else if result && result.violations?.length}
			<div class="mapmsg">
				No plan passes all your rules here, so no path is shown. The best try with this pattern broke them {result.violations.length} times ({breaksByArea(result)}).
				Each ✕ marks a spot: tap it to see which rule. The pattern table below shows how close each pattern gets.
			</div>
		{:else if result && !result.steps.length && result.warnings.length}
			<div class="mapmsg">{result.warnings[0]}</div>
		{:else if result?.areas.some((a) => a.error)}
			<div class="mapmsg">
				{result.areas.filter((a) => a.error).map((a) => `“${a.name}” isn't cleared: ${a.error!.replace(/\.$/, "")}.`).join(' ')}
				{result.warnings.find((w) => w.startsWith("Can't drive") || w.includes('planned but')) ?? ''}
			</div>
		{:else if result?.unreached.length}
			<div class="mapmsg info">No pathway gets to {result.unreached.map((n) => `“${n}”`).join(', ')}. Tap New pathway to draw one.</div>
		{:else if result && result.steps.length && result.stats.coverage < 0.5}
			<div class="mapmsg">Only {Math.round(result.stats.coverage * 100)}% of the area is reached. {result.warnings[0] ?? ''}</div>
		{/if}
		{#if busy}
			<div class="planning" role="status" aria-live="polite">
				<span class="spinner" aria-hidden="true"></span>
				<span>{brokeBy ? `${brokeBy.label} ${brokeBy.what}. The path engine is building a better path… ` : 'Planning the path… '}{busySecs}s{busySecs >= 10 ? '. This can take about a minute.' : ''}</span>
			</div>
		{/if}
		{#if !tilesOk}<div class="nomap">The map imagery isn't loading. Check your connection, or switch to Street with the layers button.</div>{/if}
		{#if !panelOpen}<button class="primary showpanel" onclick={() => (panelOpen = true)}>Show panel</button>{/if}
	</div>
</div>

<style>
	:global(:root) {
		--bg: #0f1c26;
		--panel: #13242f;
		--line: #24404f;
		--ink: #eef6fa;
		--dim: #9db4c0;
		--ice: #bfe6ff;
		--plow: #ff7a1a;
		--rev: #b48cff;
		--tr: #e6eef2;
		--bad: #ff3b4e;
		--ok: #3ddc97;
		color-scheme: dark;
	}
	:global(*) {
		box-sizing: border-box;
		min-width: 0;
	}
	:global(html, body) {
		height: 100%;
		margin: 0;
	}
	:global(body) {
		background: var(--bg);
		color: var(--ink);
		font: 15px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif;
		overflow: hidden;
	}
	.app {
		display: grid;
		grid-template-columns: 340px minmax(0, 1fr);
		height: 100dvh;
		width: 100%;
	}
	.app.closed {
		grid-template-columns: minmax(0, 1fr);
	}
	.app.closed aside {
		display: none;
	}
	aside {
		background: var(--panel);
		border-right: 1px solid var(--line);
		overflow-y: auto;
		overflow-x: hidden;
		padding: 14px 16px 40px;
	}
	header {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	h1 {
		font-size: 22px;
		line-height: 1.1;
		margin: 0;
		flex: 1;
	}
	.sub {
		color: var(--dim);
		font-size: 13px;
		margin: 6px 0 12px;
	}
	h2 {
		font-size: 14px;
		margin: 18px 0 8px;
		color: var(--ice);
		font-weight: 600;
	}
	.busy {
		color: var(--dim);
		font-weight: 400;
		margin-left: 6px;
	}
	button,
	input[type='text'] {
		font: inherit;
		font-size: 16px;
		color: var(--ink);
		background: #1b3341;
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 8px 10px;
		min-height: 44px;
	}
	button {
		cursor: pointer;
	}
	button:disabled {
		opacity: 0.45;
		cursor: default;
	}
	button:hover:not(:disabled) {
		background: #21404f;
	}
	button:focus-visible,
	input:focus-visible {
		outline: 2px solid var(--ice);
		outline-offset: 1px;
	}
	button.on {
		background: var(--plow);
		border-color: var(--plow);
		color: #111;
	}
	.primary {
		background: var(--ice);
		color: var(--bg);
		border-color: var(--ice);
		font-weight: 600;
	}
	.primary:hover:not(:disabled) {
		background: #d8f0ff;
	}
	.ghost {
		background: transparent;
		font-size: 14px;
		min-height: 36px;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-bottom: 6px;
	}
	.row > * {
		flex: 1 1 0;
	}
	.row > input {
		flex: 3 1 0;
	}
	.hint {
		font-size: 13px;
		color: var(--dim);
		margin: 4px 0 8px;
	}
	.seg {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 6px;
		margin-bottom: 4px;
	}
	.seg button {
		text-align: left;
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 8px;
	}
	.seg b {
		font-size: 15px;
	}
	.seg span {
		font-size: 12px;
		line-height: 1.3;
		opacity: 0.85;
	}
	.sl {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 0 8px;
		margin: 6px 0 2px;
		font-size: 14px;
	}
	.sl output {
		color: var(--ice);
		font-variant-numeric: tabular-nums;
	}
	.sl input,
	.scrub {
		grid-column: 1/-1;
		width: 100%;
		accent-color: var(--plow);
		min-height: 28px;
	}
	.scrub {
		accent-color: var(--ice);
	}
	.sl small {
		grid-column: 1/-1;
		color: var(--dim);
		font-size: 12px;
	}
	.stats {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 6px;
	}
	.stat {
		background: var(--bg);
		border-radius: 8px;
		padding: 8px;
	}
	.stat b {
		display: block;
		font-size: 19px;
	}
	.stat span {
		font-size: 12px;
		color: var(--dim);
	}
	.warn {
		background: #3a1820;
		border-left: 3px solid var(--bad);
		padding: 6px 8px;
		margin: 6px 0;
		font-size: 13px;
		border-radius: 4px;
	}
	.legend {
		margin-top: 8px;
	}
	.legend div {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
		margin: 3px 0;
	}
	.legend i {
		display: inline-block;
		width: 28px;
		height: 0;
		border-top: 4px solid;
		flex: none;
	}
	.legend i.dot {
		width: 12px;
		height: 12px;
		border: 2px solid var(--ice);
		border-radius: 50%;
		margin: 0 8px;
	}
	.legend i.sq {
		height: 12px;
		border: 0;
		background: rgba(255, 40, 60, 0.7);
	}
	h3 {
		font-size: 13px;
		margin: 12px 0 4px;
		color: var(--dim);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	select {
		flex: 1;
		background: var(--bg);
		color: var(--ink);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 8px;
		font: inherit;
	}
	.cmp {
		width: 100%;
		border-collapse: collapse;
		font-size: 13px;
		margin: 6px 0 2px;
	}
	.cmp th {
		text-align: left;
		color: var(--dim);
		font-weight: 500;
		padding: 3px 4px;
	}
	.cmp td {
		padding: 5px 4px;
		border-top: 1px solid var(--line);
	}
	.cmp tr {
		cursor: pointer;
	}
	.cmp tr.on td {
		background: #1c3442;
	}
	.cmp td.best {
		color: var(--ok);
		font-weight: 600;
	}
	.cmp td.dim {
		color: var(--dim);
	}
	.items {
		list-style: none;
		padding: 0;
		margin: 0 0 6px;
	}
	.items li {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 3px 4px;
		border-radius: 6px;
	}
	.items li.blk {
		flex-wrap: wrap;
	}
	.items li.blk .brk {
		flex-basis: 100%;
		height: 0;
	}
	.items li.blk select {
		flex: 1;
	}
	.items li.blk .laps {
		width: 3.5em;
	}
	.items li.on {
		background: #1c3442;
	}
	.items li > input[type='text'],
	.items li > span:first-child {
		flex: 1;
		background: transparent;
		color: var(--ink);
		border: 1px solid transparent;
		border-radius: 6px;
		padding: 4px 6px;
		font: inherit;
	}
	.items li > input[type='text']:focus {
		border-color: var(--line);
	}
	.tag {
		font-size: 12px;
		color: var(--dim);
		white-space: nowrap;
	}
	.tag.bad {
		color: var(--bad);
	}
	.items .x {
		padding: 2px 8px;
	}
	.check {
		display: flex;
		gap: 8px;
		align-items: center;
		font-size: 14px;
		margin: 6px 0;
	}
	.check input {
		width: 20px;
		height: 20px;
	}
	.step {
		font-size: 13px;
		color: var(--ice);
		min-height: 2.6em;
	}
	.sites {
		list-style: none;
		padding: 0;
		margin: 0 0 6px;
	}
	.sites li {
		display: flex;
		gap: 6px;
		align-items: center;
		margin: 4px 0;
	}
	.sites li span {
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.sites li button {
		min-height: 36px;
		padding: 4px 10px;
		font-size: 14px;
	}
	textarea {
		width: 100%;
		height: 90px;
		font: 12px monospace;
		background: var(--bg);
		color: var(--ink);
		border: 1px solid var(--line);
		border-radius: 6px;
	}
	.assume {
		font-size: 12px;
		color: var(--dim);
	}
	.mapwrap {
		position: relative;
		height: 100%;
		min-height: 0;
	}
	.map {
		position: absolute;
		inset: 0;
	}
	.nomap {
		position: absolute;
		right: 12px;
		top: 60px;
		max-width: 300px;
		z-index: 1000;
		background: #3a1820;
		border: 1px solid var(--bad);
		padding: 10px 12px;
		border-radius: 8px;
		font-size: 14px;
	}
	.mapmsg {
		position: absolute;
		left: 60px;
		right: 60px;
		top: 12px;
		z-index: 1000;
		background: #3a1820;
		border: 1px solid var(--bad);
		padding: 10px 12px;
		border-radius: 8px;
		font-size: 14px;
	}
	.planning {
		position: absolute;
		left: 50%;
		bottom: 34px;
		transform: translateX(-50%);
		z-index: 1001;
		display: flex;
		align-items: center;
		gap: 10px;
		width: max-content;
		max-width: min(420px, calc(100% - 24px));
		box-sizing: border-box;
		background: #13242f;
		border: 1px solid var(--ice);
		padding: 10px 14px;
		border-radius: 8px;
		font-size: 14px;
		box-shadow: 0 2px 10px rgba(0, 0, 0, 0.5);
	}
	.spinner {
		flex: none;
		width: 18px;
		height: 18px;
		border: 3px solid rgba(255, 255, 255, 0.25);
		border-top-color: var(--ice);
		border-radius: 50%;
		animation: spin 0.9s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	.mapmsg.info {
		background: #13242f;
		border-color: var(--ice);
	}
	.showpanel {
		position: absolute;
		left: 12px;
		bottom: 34px;
		z-index: 1000;
	}
	:global(.leaflet-container) {
		background: #1b2a33;
		font: inherit;
	}
	:global(.vtx) {
		background: #fff;
		border: 2px solid var(--plow);
		border-radius: 50%;
	}
	:global(.bmove) {
		background: #4cc9f0;
		border: 3px solid #fff;
		border-radius: 4px;
	}
	:global(.brot) {
		background: #fff;
		border: 4px solid #4cc9f0;
		border-radius: 50%;
	}
	:global(.mid) {
		background: rgba(255, 255, 255, 0.55);
		border: 1px solid #333;
		border-radius: 50%;
	}
	:global(.dock) {
		background: var(--plow);
		border: 3px solid var(--bg);
		border-radius: 4px;
		box-shadow: 0 0 0 2px var(--plow);
	}
	:global(.hubi) {
		background: var(--ice);
		border: 3px solid var(--bg);
		border-radius: 50%;
		box-shadow: 0 0 0 2px var(--ice);
	}
	:global(.cov) {
		image-rendering: pixelated;
	}
	:global(.rulex) {
		color: #ff3b4e;
		font: 700 16px/18px system-ui, sans-serif;
		text-align: center;
		text-shadow: 0 0 3px #000, 0 0 3px #000;
	}
	@media (max-width: 760px) {
		.app {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: 55dvh minmax(0, 1fr);
		}
		.app.closed {
			grid-template-rows: minmax(0, 1fr);
		}
		aside {
			grid-row: 2;
			border-right: 0;
			border-top: 1px solid var(--line);
		}
		.mapwrap {
			grid-row: 1;
		}
	}
	.opt {
		margin: 0.6rem 0;
		padding: 0.6rem;
		border: 1px solid #2c4256;
		border-radius: 8px;
	}
	.overnight {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
		align-items: center;
	}
	.overnight .btn {
		display: inline-block;
		padding: 0.35rem 0.7rem;
		border: 1px solid #4a6a88;
		border-radius: 6px;
		color: inherit;
		text-decoration: none;
	}
	.opt progress {
		width: 100%;
	}
</style>
