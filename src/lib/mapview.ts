import type * as Leaflet from 'leaflet';
import type { LL, LocalFrame } from './geo';
import type { PlanResult, Pt } from './planner';
import type { SiteState } from './store';

export type Tool = 'area' | 'nogo' | 'hub' | 'dock' | 'throw' | null;

export interface MapHandlers {
	click(ll: LL): void;
	vertexMoved(poly: number, i: number, ll: LL, done: boolean): void; // poly -1 = outer
	vertexDeleted(poly: number, i: number): void;
	vertexInserted(poly: number, i: number, ll: LL): void;
	edgeToggled(i: number): void;
	holeDeleted(i: number): void;
	hubMoved(ll: LL, done: boolean): void;
	dockMoved(ll: LL, done: boolean): void;
	draftClosed(): void;
}

const C = { plow: '#ff7a1a', rev: '#b48cff', tr: '#e6eef2', bad: '#ff3b4e', ok: '#3ddc97', ice: '#bfe6ff' };

export class MapView {
	map: Leaflet.Map;
	private L: typeof Leaflet;
	private h: MapHandlers;
	private gShape: Leaflet.LayerGroup;
	private gEdit: Leaflet.LayerGroup;
	private gPath: Leaflet.LayerGroup;
	private gThrow: Leaflet.LayerGroup;
	private gSpin: Leaflet.LayerGroup;
	private gBot: Leaflet.LayerGroup;
	private cov: Leaflet.ImageOverlay | null = null;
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
		this.gPath = L.layerGroup().addTo(this.map);
		this.gThrow = L.layerGroup();
		this.gSpin = L.layerGroup().addTo(this.map);
		this.gEdit = L.layerGroup().addTo(this.map);
		this.gBot = L.layerGroup().addTo(this.map);
		this.map.on('click', (e: Leaflet.LeafletMouseEvent) => h.click([e.latlng.lat, e.latlng.lng]));
	}

	private icon(cls: string, s: number) {
		return this.L.divIcon({ className: cls, iconSize: [s, s] });
	}

	drawShape(S: SiteState, tool: Tool, draft: LL[]) {
		const { L, h } = this;
		this.gShape.clearLayers();
		if (!this.dragging) this.gEdit.clearLayers();
		const el = this.map.getContainer();
		el.style.cursor = tool && tool !== 'throw' ? 'crosshair' : '';
		if (S.outer.length >= 3) {
			L.polygon(S.outer, { color: C.ice, weight: 2, fillOpacity: 0.06, interactive: false }).addTo(this.gShape);
			S.outer.forEach((p, i) => {
				const q = S.outer[(i + 1) % S.outer.length];
				if (S.throwEdges.includes(i)) L.polyline([p, q], { color: C.ok, weight: 7, opacity: 0.9, interactive: false }).addTo(this.gShape);
				if (tool === 'throw' && !this.dragging)
					L.polyline([p, q], { color: '#fff', weight: 22, opacity: 0.01 })
						.addTo(this.gEdit)
						.on('click', () => h.edgeToggled(i));
			});
		}
		S.holes.forEach((hole, hi) => {
			L.polygon(hole, { color: C.bad, weight: 2, fillColor: C.bad, fillOpacity: 0.25 })
				.addTo(this.gShape)
				.on('contextmenu', () => h.holeDeleted(hi));
		});
		if (this.dragging) return;
		if (!tool) {
			[S.outer, ...S.holes].forEach((arr, k) => {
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
		if (draft.length) {
			L.polyline(draft, { color: tool === 'nogo' ? C.bad : C.plow, weight: 2, dashArray: '6 4' }).addTo(this.gEdit);
			draft.forEach((p, i) =>
				L.marker(p, { icon: this.icon('vtx', 14) })
					.addTo(this.gEdit)
					.on('click', () => i === 0 && h.draftClosed())
			);
		}
		if (S.dock) {
			if (S.hub) L.polyline([S.dock, S.hub], { color: C.ice, weight: 3, dashArray: '2 6', interactive: false }).addTo(this.gEdit);
			const dm = L.marker(S.dock, { icon: this.icon('dock', 22), draggable: true, zIndexOffset: 1000 }).addTo(this.gEdit);
			dm.bindTooltip('Dock');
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
		if (S.hub) {
			const m = L.marker(S.hub, { icon: this.icon('hubi', 20), draggable: true, zIndexOffset: 1000 }).addTo(this.gEdit);
			m.bindTooltip('Entry point');
			m.on('dragstart', () => (this.dragging = true));
			m.on('drag', () => {
				const ll = m.getLatLng();
				h.hubMoved([ll.lat, ll.lng], false);
			});
			m.on('dragend', () => {
				this.dragging = false;
				const ll = m.getLatLng();
				h.hubMoved([ll.lat, ll.lng], true);
			});
		}
	}

	drawPlan(r: PlanResult | null, F: LocalFrame | null, showCov: boolean, showThrow: boolean) {
		const { L } = this;
		this.gPath.clearLayers();
		this.gThrow.clearLayers();
		this.gSpin.clearLayers();
		if (this.cov) {
			this.map.removeLayer(this.cov);
			this.cov = null;
		}
		if (!r || !F) return;
		const g = r.grid,
			cv = document.createElement('canvas');
		cv.width = g.nx;
		cv.height = g.ny;
		const cx = cv.getContext('2d')!,
			im = cx.createImageData(g.nx, g.ny);
		for (let j = 0; j < g.ny; j++)
			for (let i = 0; i < g.nx; i++) {
				const k = j * g.nx + i;
				if (!g.ins[k]) continue;
				const o = ((g.ny - 1 - j) * g.nx + i) * 4;
				const px = g.clr[k] >= 0 ? [200, 235, 255, 60] : [255, 40, 60, 175];
				im.data.set(px, o);
			}
		cx.putImageData(im, 0, 0);
		const sw = F.toLL([g.x0, g.y0]),
			ne = F.toLL([g.x0 + g.nx * g.cell, g.y0 + g.ny * g.cell]);
		this.cov = L.imageOverlay(cv.toDataURL(), [sw, ne], { interactive: false, className: 'cov' });
		if (showCov) this.cov.addTo(this.map);

		const ll = (pts: Pt[]) => pts.map(F.toLL);
		for (const st of r.steps) {
			if (st.kind === 'plow')
				L.polyline(ll(st.pts), { color: st.warn ? C.bad : C.plow, weight: 5, opacity: 0.9 })
					.bindTooltip(st.label + (st.chute ? `, chute ${st.chute}` : ''))
					.addTo(this.gPath);
			else if (st.kind === 'transit') L.polyline(ll(st.pts), { color: C.tr, weight: 2, opacity: 0.8, interactive: false }).addTo(this.gPath);
			else if (st.kind === 'pivot' && !st.hub)
				L.circleMarker(F.toLL(st.at!), { radius: 5, color: st.ok ? C.ice : C.bad, weight: 2, fillOpacity: st.ok ? 0.2 : 0.6 })
					.bindTooltip(st.ok ? 'Spin on cleared corridor' : 'Spin on ground that is not fully cleared')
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

	layers(showCov: boolean, showThrow: boolean, showPath = true) {
		if (this.cov) showCov && showPath ? this.cov.addTo(this.map) : this.map.removeLayer(this.cov);
		showThrow && showPath ? this.gThrow.addTo(this.map) : this.map.removeLayer(this.gThrow);
		for (const g of [this.gPath, this.gSpin]) showPath ? g.addTo(this.map) : this.map.removeLayer(g);
	}

	/** Draw the 42 x 28 in machine; p is the blower's front centre. */
	drawBot(p: Pt | null, h: number, F: LocalFrame | null, len: number, wid: number, blade: number) {
		this.gBot.clearLayers();
		if (!p || !F) return;
		const c = Math.cos(h),
			s = Math.sin(h);
		const k = (x: number, y: number) => F.toLL([p[0] + c * x - s * y, p[1] + s * x + c * y]);
		this.L.polygon([k(0, wid / 2), k(0, -wid / 2), k(-len, -wid / 2), k(-len, wid / 2)], {
			color: '#0f1c26',
			weight: 1,
			fillColor: C.plow,
			fillOpacity: 1,
			interactive: false
		}).addTo(this.gBot);
		this.L.polyline([k(0, blade / 2), k(0, -blade / 2)], { color: '#fff', weight: 3, interactive: false }).addTo(this.gBot);
	}

	fit(S: SiteState) {
		if (S.outer.length >= 3) this.map.fitBounds(this.L.polygon(S.outer).getBounds(), { padding: [30, 30], maxZoom: 21 });
		else if (S.hub) this.map.setView(S.hub, 19);
	}
}
