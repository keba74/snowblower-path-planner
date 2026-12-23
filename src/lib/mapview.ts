import type * as Leaflet from 'leaflet';
import type { LL, LocalFrame } from './geo';
import type { Grid, Pt, Step } from './planner';
import { CORE, pivotBack } from './planner';
import type { CorridorPlan } from './cells';
import type { SiteState } from './store';

export type Tool = 'area' | 'nogo' | 'path' | 'dock' | 'entry' | 'throw' | 'stuck' | 'block' | 'rect' | null;

export interface MapHandlers {
	click(ll: LL): void;
	vertexMoved(poly: number, i: number, ll: LL, done: boolean): void; // poly -1 = outer
	vertexDeleted(poly: number, i: number): void;
	vertexInserted(poly: number, i: number, ll: LL): void;
	edgeToggled(i: number): void;
	holeDeleted(i: number): void;
	dockMoved(ll: LL, done: boolean): void;
	areaSelected(id: string): void;
	pathVertexMoved(id: string, i: number, ll: LL, done: boolean): void;
	pathVertexDeleted(id: string, i: number): void;
	draftClosed(): void;
	blockSelected(areaId: string, id: string): void;
	blockEdited(areaId: string, id: string, pts: LL[], done: boolean): void;
}

const C = { plow: '#ff7a1a', zone: '#4fc3ff', rev: '#b48cff', tr: '#e6eef2', bad: '#ff3b4e', risk: '#ffb020', ok: '#3ddc97', ice: '#bfe6ff' };

export class MapView {
	map: Leaflet.Map;
	private L: typeof Leaflet;
	private h: MapHandlers;
	private gShape: Leaflet.LayerGroup;
	private gEdit: Leaflet.LayerGroup;
	private gPath: Leaflet.LayerGroup;
	private gArea: Leaflet.LayerGroup;
	private gThrow: Leaflet.LayerGroup;
	private gSpin: Leaflet.LayerGroup;
	private gZone: Leaflet.LayerGroup;
	private gBot: Leaflet.LayerGroup;
	private cov: Leaflet.LayerGroup | null = null;
	dragging = false;
	tilesFailed = false;
	onTiles: (ok: boolean) => void = () => {};

	constructor(el: HTMLElement, L: typeof Leaflet, h: MapHandlers) {
		this.L = L;
		this.h = h;
		this.map = L.map(el, { maxZoom: 22, doubleClickZoom: false }).setView([59.33, 18.07], 17);
		// Esri serves a "Map data not yet available" picture past its real detail level,
		// so cap the native zoom at 18 and let Leaflet enlarge those tiles.
		const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
			maxNativeZoom: 18,
			maxZoom: 22,
			attribution: 'Imagery © Esri, Maxar, Earthstar Geographics'
		});
		const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxNativeZoom: 19, maxZoom: 22, attribution: '© OpenStreetMap contributors' });
		sat.addTo(this.map);
		L.control.layers({ Satellite: sat, Street: osm }).addTo(this.map);
		L.control.scale({ imperial: true, metric: true }).addTo(this.map);
		let ok = false,
			err = 0;
		for (const l of [sat, osm]) {
			l.on('tileload', () => {
				ok = true;
				this.onTiles(true);
			});
			l.on('tileerror', () => {
				if (!ok && ++err > 3) this.onTiles(false);
			});
		}
		this.gShape = L.layerGroup().addTo(this.map);
		this.gArea = L.layerGroup().addTo(this.map);
		this.gPath = L.layerGroup().addTo(this.map);
		this.gThrow = L.layerGroup();
		this.gSpin = L.layerGroup().addTo(this.map);
		this.gZone = L.layerGroup().addTo(this.map);
		this.gEdit = L.layerGroup().addTo(this.map);
		this.gBot = L.layerGroup().addTo(this.map);
		this.map.on('click', (e: Leaflet.LeafletMouseEvent) => h.click([e.latlng.lat, e.latlng.lng]));
	}

	private icon(cls: string, s: number) {
		return this.L.divIcon({ className: cls, iconSize: [s, s] });
	}

	drawShape(S: SiteState, tool: Tool, draft: LL[], locked = false, selBlock: string | null = null) {
		const { L, h } = this;
		this.gShape.clearLayers();
		if (!this.dragging) this.gEdit.clearLayers();
		this.map.getContainer().style.cursor = tool && tool !== 'throw' ? 'crosshair' : '';
		const active = S.areas.find((a) => a.id === S.activeArea) ?? null;
		for (const a of S.areas) {
			if (a.outer.length < 3) continue;
			const on = a === active;
			const poly = L.polygon(a.outer, { color: on ? C.ice : '#8fb3c6', weight: on ? 3 : 2, fillOpacity: on ? 0.08 : 0.04, dashArray: on ? undefined : '6 4' }).addTo(this.gShape);
			poly.bindTooltip(a.name, { sticky: true });
			poly.on('click', (e: Leaflet.LeafletMouseEvent) => {
				if (tool) return; // drawing: let the map take the click
				L.DomEvent.stopPropagation(e);
				h.areaSelected(a.id);
			});
			a.outer.forEach((p, i) => {
				const q = a.outer[(i + 1) % a.outer.length];
				if (a.throwEdges.includes(i)) L.polyline([p, q], { color: C.ok, weight: 7, opacity: 0.9, interactive: false }).addTo(this.gShape);
				if (on && tool === 'throw' && !this.dragging)
					L.polyline([p, q], { color: '#fff', weight: 22, opacity: 0.01 })
						.addTo(this.gEdit)
						.on('click', (e: Leaflet.LeafletMouseEvent) => {
							L.DomEvent.stopPropagation(e);
							h.edgeToggled(i);
						});
			});
			// places where the real machine got stuck: no spins near them
			for (const q of a.stuck ?? []) {
				L.circle(q, { radius: 0.6, color: C.bad, weight: 2, fillColor: C.bad, fillOpacity: 0.35, interactive: false }).addTo(this.gShape);
				L.circleMarker(q, { radius: 4, color: '#fff', weight: 1, fillColor: C.bad, fillOpacity: 1, interactive: false }).addTo(this.gShape);
			}
			// Keith's own blocks of paths, numbered in their order
			let bn = 0;
			for (const b of a.blocks ?? []) {
				bn++;
				if (!b.pts || b.pts.length < 3) continue;
				const col = b.type === 'sidewalk' ? '#c77dff' : '#4cc9f0';
				const sel = b.id === selBlock;
				const bp = L.polygon(b.pts, { color: col, weight: sel ? 3 : on ? 2 : 1, dashArray: sel ? undefined : '4 4', fillOpacity: sel ? 0.15 : 0.06, interactive: !tool }).addTo(this.gShape);
				bp.on('click', (e: Leaflet.LeafletMouseEvent) => {
					L.DomEvent.stopPropagation(e);
					h.blockSelected(a.id, b.id);
				});
				const c = b.pts.reduce((m, q) => [m[0] + q[0] / b.pts!.length, m[1] + q[1] / b.pts!.length], [0, 0]);
				L.marker(c as LL, { interactive: false, icon: L.divIcon({ className: '', html: `<div style="color:${col};font:600 12px system-ui;text-shadow:0 0 3px #000;white-space:nowrap">${bn}. ${b.name}</div>`, iconSize: [0, 0] }) }).addTo(this.gShape);
			}
			a.holes.forEach((hole, hi) => {
				L.polygon(hole, { color: C.bad, weight: 2, fillColor: C.bad, fillOpacity: 0.25 })
					.addTo(this.gShape)
					.on('contextmenu', () => on && !locked && h.holeDeleted(hi));
			});
		}
		// pathways
		for (const pth of S.paths) {
			if (pth.pts.length < 2) continue;
			L.polyline(pth.pts, { color: '#ffd166', weight: 6, opacity: 0.85, dashArray: '1 9', lineCap: 'round', interactive: false }).addTo(this.gShape);
			L.polyline(pth.pts, { color: '#ffd166', weight: 2, opacity: 0.9 }).bindTooltip(pth.name, { sticky: true }).addTo(this.gShape);
		}
		if (this.dragging) return;
		// the selected block: drag a corner to resize or reshape, the middle to move, the round handle to rotate
		const selA = S.areas.find((a) => a.blocks?.some((b) => b.id === selBlock));
		const selB = selA?.blocks?.find((b) => b.id === selBlock);
		if (!tool && selA && selB?.pts && selB.pts.length >= 3) {
			const pts0 = selB.pts.map((q) => [...q] as LL);
			const c0: LL = [pts0.reduce((t, q) => t + q[0], 0) / pts0.length, pts0.reduce((t, q) => t + q[1], 0) / pts0.length];
			const k = Math.cos((c0[0] * Math.PI) / 180);
			const toXY = (q: LL) => [(q[1] - c0[1]) * k, q[0] - c0[0]];
			const fromXY = (v: number[], c: LL = c0): LL => [c[0] + v[1], c[1] + v[0] / k];
			const edit = (pts: LL[], done: boolean) => h.blockEdited(selA.id, selB.id, pts, done);
			const drag = (m: Leaflet.Marker, f: (ll: LL) => LL[]) => {
				m.on('dragstart', () => (this.dragging = true));
				m.on('drag', () => {
					const ll = m.getLatLng();
					edit(f([ll.lat, ll.lng]), false);
				});
				m.on('dragend', () => {
					this.dragging = false;
					const ll = m.getLatLng();
					edit(f([ll.lat, ll.lng]), true);
				});
			};
			pts0.forEach((p, i) => {
				const m = L.marker(p, { icon: this.icon('vtx', 16), draggable: true }).addTo(this.gEdit);
				drag(m, (ll) => pts0.map((q, j) => (j === i ? ll : q)));
			});
			const mc = L.marker(c0, { icon: this.icon('bmove', 22), draggable: true }).bindTooltip('Drag to move').addTo(this.gEdit);
			drag(mc, (ll) => pts0.map((q) => [q[0] + ll[0] - c0[0], q[1] + ll[1] - c0[1]] as LL));
			// a fixed distance above the middle handle on screen, so it's always in view next to it
			const cp = this.map.latLngToContainerPoint(c0 as Leaflet.LatLngTuple);
			const hl = this.map.containerPointToLatLng([cp.x, cp.y - 48]);
			const hr: LL = [hl.lat, hl.lng];
			const mr = L.marker(hr, { icon: this.icon('brot', 20), draggable: true }).bindTooltip('Drag to rotate').addTo(this.gEdit);
			const a0 = Math.atan2(...(toXY(hr).reverse() as [number, number]));
			drag(mr, (ll) => {
				const v = toXY(ll),
					d = Math.atan2(v[1], v[0]) - a0,
					cs = Math.cos(d),
					sn = Math.sin(d);
				return pts0.map((q) => {
					const w = toXY(q);
					return fromXY([w[0] * cs - w[1] * sn, w[0] * sn + w[1] * cs]);
				});
			});
		}
		// locked: the points can't be dragged by mistake
		if (!tool && active && !locked) {
			[active.outer, ...active.holes].forEach((arr, k) => {
				const poly = k - 1;
				if (arr.length < 3) return;
				arr.forEach((p, i) => {
					const m = L.marker(p, { icon: this.icon('vtx', 16), draggable: true }).addTo(this.gEdit);
					m.on('dragstart', () => (this.dragging = true));
					m.on('drag', () => {
						const ll = m.getLatLng();
						h.vertexMoved(poly, i, [ll.lat, ll.lng], false);
					});
					m.on('dragend', () => {
						this.dragging = false;
						const ll = m.getLatLng();
						h.vertexMoved(poly, i, [ll.lat, ll.lng], true);
					});
					m.on('contextmenu', () => h.vertexDeleted(poly, i));
					const q = arr[(i + 1) % arr.length],
						mid: LL = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
					L.marker(mid, { icon: this.icon('mid', 12) })
						.addTo(this.gEdit)
						.on('click', () => h.vertexInserted(poly, i, mid));
				});
			});
		}
		if (!tool && !locked)
			for (const pth of S.paths)
				pth.pts.forEach((p, i) => {
					const m = L.marker(p, { icon: this.icon('pvtx', 14), draggable: true }).addTo(this.gEdit);
					m.on('dragstart', () => (this.dragging = true));
					m.on('drag', () => {
						const ll = m.getLatLng();
						h.pathVertexMoved(pth.id, i, [ll.lat, ll.lng], false);
					});
					m.on('dragend', () => {
						this.dragging = false;
						const ll = m.getLatLng();
						h.pathVertexMoved(pth.id, i, [ll.lat, ll.lng], true);
					});
					m.on('contextmenu', () => h.pathVertexDeleted(pth.id, i));
				});
		if (draft.length) {
			const color = tool === 'nogo' ? C.bad : tool === 'path' ? '#ffd166' : C.plow;
			L.polyline(draft, { color, weight: 2, dashArray: '6 4' }).addTo(this.gEdit);
			draft.forEach((p, i) =>
				L.marker(p, { icon: this.icon('vtx', 14) })
					.addTo(this.gEdit)
					.on('click', () => i === 0 && tool !== 'path' && h.draftClosed())
			);
		}
		if (S.dock) {
			const dm = L.marker(S.dock, { icon: this.icon('dock', 22), draggable: !locked, zIndexOffset: 1000 }).addTo(this.gEdit);
			dm.bindTooltip('Dock');
			// the marker would swallow the tap, so a pathway can start on the dock
			const dock = S.dock;
			dm.on('click', () => tool && tool !== 'throw' && h.click(dock));
			dm.on('dragstart', () => (this.dragging = true));
			dm.on('drag', () => {
				const ll = dm.getLatLng();
				h.dockMoved([ll.lat, ll.lng], false);
			});
			dm.on('dragend', () => {
				this.dragging = false;
				const ll = dm.getLatLng();
				h.dockMoved([ll.lat, ll.lng], true);
			});
		}
	}

	drawPlan(r: { steps: Step[]; grids: Grid[]; violations?: { at: Pt; note: string; step: number }[] } | null, F: LocalFrame | null, showCov: boolean, showThrow: boolean) {
		const { L } = this;
		this.gPath.clearLayers();
		this.gThrow.clearLayers();
		this.gSpin.clearLayers();
		this.gZone.clearLayers();
		if (this.cov) {
			this.map.removeLayer(this.cov);
			this.cov = null;
		}
		if (!r || !F) return;
		this.cov = L.layerGroup();
		for (const g of r.grids) {
			const cv = document.createElement('canvas');
			cv.width = g.nx;
			cv.height = g.ny;
			const cx = cv.getContext('2d')!,
				im = cx.createImageData(g.nx, g.ny);
			for (let j = 0; j < g.ny; j++)
				for (let i = 0; i < g.nx; i++) {
					const k = j * g.nx + i;
					if (!g.ins[k]) continue;
					const o = ((g.ny - 1 - j) * g.nx + i) * 4;
					im.data.set(g.clr[k] >= 0 ? [200, 235, 255, 60] : [255, 40, 60, 175], o);
				}
			cx.putImageData(im, 0, 0);
			const sw = F.toLL([g.x0, g.y0]),
				ne = F.toLL([g.x0 + g.nx * g.cell, g.y0 + g.ny * g.cell]);
			L.imageOverlay(cv.toDataURL(), [sw, ne], { interactive: false, className: 'cov' }).addTo(this.cov);
		}
		if (showCov) this.cov.addTo(this.map);

		const ll = (pts: Pt[]) => pts.map(F.toLL);
		for (const st of r.steps) {
			if (st.kind === 'plow')
				L.polyline(ll(st.pts), { color: st.warn ? C.bad : st.tint === 'green' ? '#3ddc97' : st.tint === 'red' ? '#ff3b4e' : st.zone ? C.zone : C.plow, weight: 5, opacity: 0.9 })
					.bindTooltip(st.label + (st.chute ? `, chute ${st.chute}` : ''))
					.addTo(st.zone || st.tint === 'green' ? this.gZone : this.gPath);
			else if (st.kind === 'transit') L.polyline(ll(st.pts), { color: C.tr, weight: 2, opacity: 0.8, interactive: false }).addTo(this.gPath);
			else if (st.kind === 'pivot' && !st.hub)
				L.circleMarker(F.toLL(st.at!), { radius: 5, color: st.ok ? C.ice : st.free ? C.risk : C.bad, weight: 2, fillOpacity: st.ok ? 0.2 : 0.6 })
					.bindTooltip(st.ok ? 'Spin on cleared ground' : st.free ? 'Spin on snow: the real machine might get stuck here' : 'Spin on ground that is not fully cleared')
					.addTo(this.gSpin);
			st.throwMarks?.forEach((t, i) => {
				if (i % 2 && t.q >= 0) return; // thin out the good ones
				const dx = t.to[0] - t.p[0],
					dy = t.to[1] - t.p[1],
					d = Math.hypot(dx, dy) || 1,
					k = Math.min(1, 2.5 / d);
				const end: Pt = [t.p[0] + dx * k, t.p[1] + dy * k];
				L.polyline([F.toLL(t.p), F.toLL(end)], { color: t.q < 0 ? C.bad : t.q === 2 ? C.ok : C.ice, weight: t.q < 0 ? 3 : 1.5, interactive: false }).addTo(this.gThrow);
			});
		}
		// the rule checker's finds
		for (const v of r.violations ?? [])
			L.marker(F.toLL(v.at), { icon: L.divIcon({ className: 'rulex', html: '✕', iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 900 })
				.bindTooltip(`Breaks a rule: ${v.note}` + (r.steps[v.step] ? ` (${r.steps[v.step].label})` : ''))
				.addTo(this.gPath);
		const seen = new Set<string>();
		for (const st of r.steps)
			if (st.kind === 'reverse') {
				const key = st.pts
					.map((p) => p.map((v) => v.toFixed(2)).join(','))
					.sort()
					.join('|');
				if (seen.has(key)) continue;
				seen.add(key);
				L.polyline(ll(st.pts), { color: C.rev, weight: 1.5, dashArray: '3 7', opacity: 0.95, interactive: false }).addTo(this.gPath);
			}
		if (showThrow) this.gThrow.addTo(this.map);
	}

	/** Fewest spin zones preview: the parts, the spin corridors across their ends, and the corner spin zones. */
	/** Fewest spin zones: the parts, spin corridors and corner spin zones, shaded under the paths. */
	drawZoneAreas(plans: CorridorPlan[] | null, F: LocalFrame | null, spinR: number) {
		const { L } = this;
		this.gArea.clearLayers();
		if (!plans || !F) return;
		const ll = (r: Pt[]) => r.map(F.toLL);
		for (const cp of plans) {
			cp.parts.forEach((pt) => {
				for (const r of pt.rings) L.polygon(ll(r), { color: '#fff', weight: 1.5, dashArray: '5 5', fill: false, interactive: false }).addTo(this.gArea);
			});
			for (const c of cp.corridors)
				for (const r of c.rings)
					L.polygon(ll(r), { color: '#3ddc97', weight: 1, opacity: 0.8, fillColor: '#3ddc97', fillOpacity: 0.22 }).bindTooltip('Spin corridor: cleared first, forward only').addTo(this.gArea);
			for (const z of cp.zones)
				L.circle(F.toLL(z), { radius: spinR, color: '#3ddc97', weight: 2, fillColor: '#3ddc97', fillOpacity: 0.4 }).bindTooltip('Corner spin zone').addTo(this.gArea);
		}
	}

	/** showLines: the passes and drives; showZones: where it clears room to spin, and its spins */
	areas(show: boolean) {
		show ? this.gArea.addTo(this.map) : this.map.removeLayer(this.gArea);
	}
	layers(showCov: boolean, showThrow: boolean, showPath = true, showLines = true, showZones = true) {
		if (this.cov) showCov && showPath ? this.cov.addTo(this.map) : this.map.removeLayer(this.cov);
		showThrow && showPath ? this.gThrow.addTo(this.map) : this.map.removeLayer(this.gThrow);
		showPath && showLines ? this.gPath.addTo(this.map) : this.map.removeLayer(this.gPath);
		for (const g of [this.gZone, this.gSpin]) showPath && showZones ? g.addTo(this.map) : this.map.removeLayer(g);
	}

	/**
	 * Draw the machine from above, to scale: the Yarbo Core (67 x 56 cm, its two tracks along the sides)
	 * with the snow blower module out front (72 cm wide, 106 cm long overall). p is the blower's front
	 * centre; the dot is the middle of the tracks, which it spins round.
	 */
	drawBot(p: Pt | null, h: number, F: LocalFrame | null, len: number, wid: number, blade: number) {
		this.gBot.clearLayers();
		if (!p || !F) return;
		const L = this.L,
			c = Math.cos(h),
			s = Math.sin(h);
		const k = (x: number, y: number) => F.toLL([p[0] + c * x - s * y, p[1] + s * x + c * y]);
		const box = (x0: number, x1: number, w: number, opt: Leaflet.PolylineOptions, y = 0) =>
			L.polygon([k(x0, y + w / 2), k(x1, y + w / 2), k(x1, y - w / 2), k(x0, y - w / 2)], { weight: 1, fillOpacity: 1, interactive: false, ...opt }).addTo(this.gBot);
		const coreL = CORE.len,
			coreW = CORE.wid,
			tw = 0.13,
			nose = len - coreL;
		// tracks, then the Core body between them
		for (const sd of [1, -1]) box(-len, -nose, tw, { color: '#05080b', fillColor: '#1b2229' }, sd * (coreW / 2 - tw / 2));
		box(-len + 0.04, -nose - 0.02, coreW - 2 * tw, { color: '#05080b', fillColor: '#5d6b77' });
		// the blower module: housing out front, sitting back over the Core
		box(-nose - 0.17, 0, wid, { color: '#0f1c26', fillColor: C.plow });
		box(-nose - 0.17, -nose + 0.02, coreW - 0.06, { color: '#0f1c26', fillColor: '#d9630f' });
		// the auger opening along the front, and the chute on top
		L.polyline([k(-0.02, blade / 2), k(-0.02, -blade / 2)], { color: '#fff', weight: 3, interactive: false }).addTo(this.gBot);
		L.circleMarker(k(-nose * 0.55, 0), { radius: 3, color: '#0f1c26', weight: 1, fillColor: '#ffd9b8', fillOpacity: 1, interactive: false }).addTo(this.gBot);
		// middle of the tracks: where it spins
		L.circleMarker(k(-pivotBack(len), 0), { radius: 2, color: '#fff', weight: 1, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(this.gBot);
	}

	fit(S: SiteState) {
		const pts: LL[] = [...S.areas.flatMap((a) => a.outer), ...S.paths.flatMap((p) => p.pts), ...(S.dock ? [S.dock] : [])];
		if (pts.length >= 2) this.map.fitBounds(this.L.latLngBounds(pts), { padding: [30, 30], maxZoom: 21 });
		else if (pts.length) this.map.setView(pts[0], 19);
	}
}
