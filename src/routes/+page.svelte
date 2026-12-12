<script lang="ts">
	import { onMount } from 'svelte';
	import 'leaflet/dist/leaflet.css';
	import { plan, FT, IN, DEFAULTS, polyLen, type PlanResult, type Pt, type Step } from '../lib/planner';
	import { LocalFrame, type LL } from '../lib/geo';
	import { MapView, type Tool } from '../lib/mapview';
	import { SnowFx, type Throw, type PlowSeg } from '../lib/snowfx';
	import { PDEF, emptySite, normalise, loadLast, saveLast, hadLast, listSites, writeSites, type Params, type SiteState, type SavedSite } from '../lib/store';

	let S = $state<SiteState>(emptySite());
	let tool = $state<Tool>(null);
	let draft = $state<LL[]>([]);
	let result = $state.raw<PlanResult | null>(null);
	let error = $state('');
	let hint = $state('Pick “Draw area”, then tap the corners of the area on the map.');
	let showCov = $state(true);
	let showThrow = $state(false);
	let sites = $state<SavedSite[]>([]);
	let siteName = $state('');
	let io = $state('');
	let query = $state('');
	let tilesOk = $state(true);
	let panelOpen = $state(true);
	let busy = $state(false);

	let mapEl: HTMLDivElement;
	let mv: MapView | null = null;
	let fx: SnowFx | null = null;
	let showSnow = $state(true);
	let frame: LocalFrame | null = null;

	const p = $derived<Params>({ ...PDEF, ...S.params });

	const HINT: Record<string, string> = {
		area: 'Tap each corner of the area. Tap the first point or press Finish to close it.',
		nogo: 'Tap the corners of an obstacle to avoid. Right-click or long-press a no-go zone to delete it.',
		hub: 'Tap just inside the area where the dock path comes in. You can drag it later.',
		dock: 'Tap where the charging dock is, usually outside the area. The machine drives in from it in a straight line.',
		throw: 'Tap the edges where snow may be thrown out (green). Tap again to remove.',
		none: 'Drag white corners to adjust. Tap a small dot to add a corner. Right-click or long-press a corner to delete it.'
	};

	type Slider = { k: keyof Params; label: string; unit: string; min: number; max: number; step: number; note?: string; modes?: string[] };
	const sliders: Slider[] = [
		{ k: 'radius', label: 'Tightest curve on fresh snow', unit: 'ft radius', min: 1, max: 60, step: 0.5, note: 'Every curve on fresh snow uses at least this radius.' },
		{ k: 'ribAngle', label: 'Branch angle off a spine', unit: '°', min: 15, max: 90, step: 5, modes: ['curves'], note: 'Smaller = gentler branching, longer drives.' },
		{ k: 'pad', label: 'Turning pad rib length', unit: 'ft', min: 1, max: 15, step: 0.5, note: 'Short gentle ribs off the entry spine, out and back, until there is room to spin.' },
		{ k: 'overlap', label: 'Overlap between passes', unit: 'in', min: 0, max: 12, step: 0.5 },
		{ k: 'margin', label: 'Stop short of edges by', unit: 'in', min: 0, max: 24, step: 1 },
		{ k: 'throwDist', label: 'Snow throw distance', unit: 'ft', min: 3, max: 50, step: 1 },
		{ k: 'extra', label: 'Most spines and branches to add', unit: '', min: 1, max: 80, step: 1, note: 'They are added automatically wherever snow is left.' }
	];

	function setParam(k: keyof Params, v: number | string | boolean) {
		S.params = { ...S.params, [k]: v };
		changed();
	}

	// ---------- drawing ----------
	function commitDraft() {
		if (draft.length >= 3) {
			if (tool === 'area') {
				S.outer = draft;
				S.throwEdges = [];
			} else if (tool === 'nogo') S.holes = [...S.holes, draft];
		}
		draft = [];
	}
	function setTool(t: Tool, force = false) {
		if (draft.length) {
			commitDraft();
			changed();
		}
		tool = force ? t : tool === t ? null : t;
		hint = HINT[tool ?? 'none'];
		redrawShape();
	}
	function finish() {
		const t = tool;
		commitDraft();
		setTool(t === 'area' && !S.dock ? 'dock' : t === 'area' && !S.hub ? 'hub' : null, true);
		changed();
	}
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
	const polyOf = (poly: number) => (poly < 0 ? S.outer : S.holes[poly]);

	// ---------- planning ----------
	let timer: ReturnType<typeof setTimeout> | undefined;
	function schedule(fast = false) {
		clearTimeout(timer);
		busy = true;
		timer = setTimeout(replan, fast ? 120 : 200);
	}
	function changed() {
		saveLast($state.snapshot(S) as SiteState);
		redrawShape();
		schedule();
	}
	function redrawShape() {
		mv?.drawShape($state.snapshot(S) as SiteState, tool, $state.snapshot(draft) as LL[]);
	}
	function opts() {
		return {
			mode: p.mode,
			overlap: p.overlap * IN,
			radius: p.radius * FT,
			pad: p.pad * FT,
			ribAngle: (p.ribAngle * Math.PI) / 180,
			margin: p.margin * IN,
			throwDist: p.throwDist * FT,
			extra: p.extra,
			spinFallback: p.spinFallback
		};
	}
	function replan() {
		busy = false;
		stop();
		result = null;
		error = '';
		if (S.outer.length < 3 || !S.hub) {
			frame = null;
			mv?.drawPlan(null, null, showCov, showThrow);
			mv?.drawBot(null, 0, null, 0, 0, 0);
			fx?.set([], null);
			fx?.draw(0, 1);
			return;
		}
		const f = new LocalFrame(S.outer as LL[]);
		frame = f;
		const area = { outer: S.outer.map(f.toXY), holes: S.holes.map((h) => h.map(f.toXY)), throwEdges: [...S.throwEdges] };
		let r: ReturnType<typeof plan>;
		try {
			r = plan(area, f.toXY(S.hub as LL), opts(), S.dock ? f.toXY(S.dock as LL) : null);
		} catch (e) {
			console.error(e);
			r = { error: `The planner hit a problem with this shape (${e instanceof Error ? e.message : String(e)}). Try moving the entry point a little.` };
		}
		if ('error' in r) {
			error = r.error;
			mv?.drawPlan(null, null, showCov, showThrow);
			return;
		}
		result = r;
		mv?.drawPlan(r, f, showCov, showThrow);
		buildTimeline();
	}

	// ---------- playback ----------
	type Seg = { si: number; t0: number; t1: number; pivot?: boolean; at?: Pt; h0?: number; dh?: number; a?: Pt; b?: Pt; h?: number };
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
				const d = Math.atan2(Math.sin(st.heading! - from), Math.cos(st.heading! - from));
				const dur = Math.abs(d) * 0.6 + 0.3;
				TL.push({ si, t0: t, t1: t + dur, pivot: true, at: st.at, h0: from, dh: d });
				t += dur;
				return;
			}
			for (let q = 1; q < st.pts.length; q++) {
				const a = st.pts[q - 1],
					b = st.pts[q],
					L = Math.hypot(b[0] - a[0], b[1] - a[1]);
				if (L < 1e-6) continue;
				let h = Math.atan2(b[1] - a[1], b[0] - a[0]);
				if (st.kind === 'reverse') h += Math.PI;
				TL.push({ si, t0: t, t1: t + L, a, b, h });
				t += L;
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
		const segs: PlowSeg[] = TL.filter((e) => !e.pivot && result!.steps[e.si].kind === 'plow').map((e) => ({ t0: e.t0, t1: e.t1, a: e.a!, b: e.b! }));
		const f = frame!;
		fx?.setPlan(S.outer.map(f.toXY), S.holes.map((h) => h.map(f.toXY)), segs, DEFAULTS.width);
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
		if (e.pivot) return { p: e.at!, h: e.h0! + e.dh! * f, si: e.si };
		return { p: [e.a![0] + (e.b![0] - e.a![0]) * f, e.a![1] + (e.b![1] - e.a![1]) * f] as Pt, h: e.h!, si: e.si };
	}
	function showPose() {
		if (!result || !TL.length) {
			stepText = '';
			mv?.drawBot(null, 0, null, 0, 0, 0);
			fx?.set([], null);
			fx?.draw(0, 1);
			return;
		}
		const watching = playing || tPos > 1e-3;
		mv?.layers(showCov, showThrow, !watching);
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
		if (S.outer.length < 3) return (hint = 'Draw an area before saving.');
		const name = siteName.trim() || `Area ${new Date().toLocaleString()}`;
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
			if (!Array.isArray(arr)) throw new Error('not a list');
			const l = listSites();
			for (const s of arr)
				if (s?.name && Array.isArray(s?.data?.outer)) {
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
		if (!result || !frame) return;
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
		if (!result || !frame) return;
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

	const throwLabel = $derived(S.throwEdges.length ? 'of the snow thrown over a throw line' : 'of the snow thrown out over an edge');
	const fmtFt = (m: number) => `${Math.round(m / FT).toLocaleString()} ft`;
	const stats = $derived.by(() => {
		if (!result) return [];
		const s = result.stats;
		return [
			[`${(s.coverage * 100).toFixed(1)}%`, 'of the area cleared'],
			[`${Math.round(s.areaM2 / (FT * FT)).toLocaleString()} sq ft`, 'area'],
			[fmtFt(s.plowD), 'plowing forward'],
			[fmtFt(s.revD), 'backing up on cleared snow'],
			[fmtFt(s.trD), 'driving on cleared snow'],
			[`${s.pivots - s.fieldSpins} / ${s.fieldSpins}`, 'spins on the turning pad / on corridors'],
			[`${Math.round(s.snowOut * 100)}%`, throwLabel],
			[`${Math.round(s.snowLeft * 100)}%`, 'of the snow left on the ground'],
			[`${s.passes}`, `plowing passes (${s.secondPasses} second passes)`],
			[`${s.added}`, p.mode === 'spin' ? 'corridors added' : 'spines and branch groups added']
		];
	});

	onMount(() => {
		let cancelled = false;
		(async () => {
			const L = (await import('leaflet')).default;
			if (cancelled) return;
			mv = new MapView(mapEl, L, {
				click(ll) {
					if (tool === 'area' || tool === 'nogo') {
						draft = [...draft, ll];
						redrawShape();
					} else if (tool === 'hub') {
						S.hub = ll;
						setTool(null, true);
						changed();
					} else if (tool === 'dock') {
						S.dock = ll;
						setTool(S.hub ? null : 'hub', true);
						changed();
					}
				},
				vertexMoved(poly, i, ll, done) {
					polyOf(poly)[i] = ll;
					if (done) changed();
					else {
						redrawShape();
						schedule(true);
					}
				},
				vertexDeleted(poly, i) {
					const arr = polyOf(poly);
					if (arr.length <= 3) return;
					arr.splice(i, 1);
					if (poly < 0) {
						const n = arr.length + 1;
						S.throwEdges = S.throwEdges.filter((e) => e !== i && e !== (i - 1 + n) % n).map((e) => (e > i ? e - 1 : e));
					}
					changed();
				},
				vertexInserted(poly, i, ll) {
					polyOf(poly).splice(i + 1, 0, ll);
					if (poly < 0) S.throwEdges = S.throwEdges.flatMap((e) => (e < i ? [e] : e === i ? [i, i + 1] : [e + 1]));
					changed();
				},
				edgeToggled(i) {
					S.throwEdges = S.throwEdges.includes(i) ? S.throwEdges.filter((e) => e !== i) : [...S.throwEdges, i];
					changed();
				},
				holeDeleted(i) {
					S.holes = S.holes.filter((_, k) => k !== i);
					changed();
				},
				dockMoved(ll, done) {
					S.dock = ll;
					if (done) changed();
					else {
						redrawShape();
						schedule(true);
					}
				},
				hubMoved(ll, done) {
					S.hub = ll;
					if (done) changed();
					else schedule(true);
				},
				draftClosed: finish
			});
			mv.onTiles = (ok) => (tilesOk = ok);
			fx = new SnowFx(mv.map);
			setTimeout(() => {
				if (!cancelled && mv && !mv.map.getContainer().querySelector('.leaflet-tile-loaded')) tilesOk = false;
			}, 8000);
			const fresh = !hadLast();
			S = loadLast();
			sites = listSites();
			changed();
			if (S.outer.length >= 3) mv.fit($state.snapshot(S) as SiteState);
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
		mv?.layers(showCov, showThrow, !(playing || tPos > 1e-3));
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

		<h2>2. Draw</h2>
		<div class="row">
			<button class:on={tool === 'area'} onclick={() => setTool('area')}>Draw area</button>
			<button class:on={tool === 'nogo'} onclick={() => setTool('nogo')}>Add no-go zone</button>
		</div>
		<div class="row">
			<button class:on={tool === 'dock'} onclick={() => setTool('dock')}>Set dock</button>
			<button class:on={tool === 'hub'} onclick={() => setTool('hub')}>Set entry</button>
		</div>
		<div class="row">
			<button class:on={tool === 'throw'} onclick={() => setTool('throw')}>Throw edges</button>
		</div>
		<div class="row">
			<button onclick={finish} disabled={draft.length < 3}>Finish</button>
			<button onclick={undoPoint} disabled={!draft.length}>Undo point</button>
			<button onclick={clearAll}>{clearArmed ? 'Tap again to clear' : 'Clear all'}</button>
		</div>
		<p class="hint">{hint}</p>

		<h2>3. Pattern</h2>
		<div class="seg" role="radiogroup" aria-label="Pattern">
			<button role="radio" aria-checked={p.mode === 'curves'} class:on={p.mode === 'curves'} onclick={() => setParam('mode', 'curves')}>
				<b>Gentle curves</b><span>Spines from the turning pad with branching ribs on gentle arcs.</span>
			</button>
			<button role="radio" aria-checked={p.mode === 'spin'} class:on={p.mode === 'spin'} onclick={() => setParam('mode', 'spin')}>
				<b>Spin corridors</b><span>Wide cleared corridors, then straight lanes at 90° with spins on the corridor.</span>
			</button>
		</div>
		<p class="hint">Spines and corridors are placed automatically, one at a time, wherever the most snow is still left.</p>
		{#if p.mode === 'curves'}
			<label class="check"
				><input type="checkbox" checked={p.spinFallback} onchange={(e) => setParam('spinFallback', (e.currentTarget as HTMLInputElement).checked)} /> Where no curve fits, widen a spine into a spin corridor</label
			>
		{/if}
		{#each sliders.filter((s) => !s.modes || s.modes.includes(p.mode)) as s (s.k)}
			<div class="sl">
				<label for={'s_' + String(s.k)}>{s.label}</label>
				<output>{p[s.k]} {s.unit}</output>
				<input id={'s_' + String(s.k)} type="range" min={s.min} max={s.max} step={s.step} value={p[s.k]} oninput={(e) => setParam(s.k, +(e.currentTarget as HTMLInputElement).value)} />
				{#if s.note}<small>{s.note}</small>{/if}
			</div>
		{/each}

		<h2>4. Result {#if busy}<span class="busy">updating…</span>{/if}</h2>
		{#if error}<div class="warn">{error}</div>{/if}
		{#if !result && !error}<p class="hint">{S.outer.length < 3 ? 'Draw an area to see a path.' : 'Set the entry point to see a path.'}</p>{/if}
		<div class="stats">
			{#each stats as [b, t] (t)}<div class="stat"><b>{b}</b><span>{t}</span></div>{/each}
		</div>
		{#each result?.warnings ?? [] as w (w)}<div class="warn">{w}</div>{/each}
		<div class="legend">
			<div><i style="border-color:var(--plow)"></i>Plow forward on fresh snow</div>
			<div><i style="border-color:var(--rev);border-top-style:dashed"></i>Back up on just-cleared snow</div>
			<div><i style="border-color:var(--tr);border-top-width:2px"></i>Drive forward on cleared snow</div>
			<div><i class="dot"></i>Spin on cleared corridor (red = not clear yet)</div>
			<div><i style="border-color:var(--ok);border-top-width:2px"></i>Throw over a throw line (blue: relayed toward one, red: onto cleared ground)</div>
			<div><i class="sq"></i>Snow the plan doesn't reach</div>
		</div>
		<label class="check"><input type="checkbox" bind:checked={showCov} /> Show cleared and missed ground</label>
		<label class="check"><input type="checkbox" bind:checked={showThrow} /> Show throw ticks</label>

		<h2>5. Watch it run</h2>
		<div class="row">
			<button onclick={togglePlay} disabled={!result}>{playing ? 'Pause' : 'Play'}</button>
			<button onclick={() => jump(-1)} disabled={!result}>◀ Step</button>
			<button onclick={() => jump(1)} disabled={!result}>Step ▶</button>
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
		<p class="hint">While playing, the area shows as snow. Ground disappears from it as it is plowed, and orange lines show the passes still to come. Rewind to the start to see the whole plan again.</p>
		<div class="row"><button onclick={() => { stop(); tPos = 0; showPose(); }} disabled={!result}>Back to the whole plan</button></div>
		<p class="step">{stepText}</p>

		<h2>6. Save</h2>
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
			<button onclick={exportGeo} disabled={!result}>Path as GeoJSON</button>
			<button onclick={passList} disabled={!result}>Pass list</button>
		</div>
		<textarea bind:value={io} placeholder="Exports appear here. Paste a saves export here, then press Import saves."></textarea>

		<h2>Assumptions</h2>
		<p class="assume">
			The machine drives straight in from the dock to the entry point on a cleared path and never spins until short gentle ribs off the entry spine have cleared a full spin circle (the turning pad). If no dock is set, it heads from the entry toward the middle of the area. The path point is the front centre of the 24 in blower; the body is 42 × 28 in. A spin needs
			its whole 25 in radius circle cleared. Passes run farthest-from-the-throw-line first, and the chute (30° to 150° either side of travel, full, two-thirds or 40% throw) always aims the snow toward the nearest throw line, so it gets relayed until a pass throws it over. Ground that gets snow thrown back on it gets a second pass. Yarbo can't import paths, so use the pass list as a guide for drawing
			sidewalks in the Yarbo app.
		</p>
	</aside>

	<div class="mapwrap">
		<div class="map" bind:this={mapEl}></div>
		{#if error || (result && result.stats.coverage < 0.5)}
			<div class="mapmsg">{error || `Only ${Math.round((result?.stats.coverage ?? 0) * 100)}% of the area is reached. ${result?.warnings[0] ?? ''}`}</div>
		{:else if S.outer.length >= 3 && !S.hub}
			<div class="mapmsg info">Tap Set entry, then tap where the dock path comes into the area.</div>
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
</style>
