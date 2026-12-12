import type * as Leaflet from 'leaflet';
import type { LocalFrame } from './geo';
import type { Pt } from './planner';

/** One shot of snow from the chute: leaves `from` at time t (timeline units), lands at `to`. */
export interface Throw {
	t: number;
	from: Pt;
	to: Pt;
	bad: boolean;
}

const PILE = 0.5; // metres per pile cell

/**
 * Draws snow arcing out of the chute and piling up where it lands, on a canvas over the map.
 * State is a pure function of the playback position, so scrubbing backwards works.
 */
export class SnowFx {
	private map: Leaflet.Map;
	private cv: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private throws: Throw[] = [];
	private frame: LocalFrame | null = null;
	private piles = new Map<string, { p: Pt; n: number; bad: number }>();
	private landed = 0; // throws[0..landed) are in piles
	private lastT = 0;
	private lastFlight = 1;
	enabled = true;

	constructor(map: Leaflet.Map) {
		this.map = map;
		this.cv = document.createElement('canvas');
		Object.assign(this.cv.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '450' });
		map.getContainer().appendChild(this.cv);
		this.ctx = this.cv.getContext('2d')!;
		map.on('move zoom resize', () => this.draw(this.lastT, this.lastFlight));
	}

	set(throws: Throw[], frame: LocalFrame | null) {
		this.throws = throws;
		this.frame = frame;
		this.reset();
	}

	private reset() {
		this.piles.clear();
		this.landed = 0;
	}

	/** t: playback position; flight: how long a throw stays in the air, in the same units. */
	draw(t: number, flight: number) {
		this.lastT = t;
		this.lastFlight = flight;
		const { cv, ctx, map } = this;
		const size = map.getSize(),
			dpr = window.devicePixelRatio || 1;
		if (cv.width !== size.x * dpr || cv.height !== size.y * dpr) {
			cv.width = size.x * dpr;
			cv.height = size.y * dpr;
			cv.style.width = size.x + 'px';
			cv.style.height = size.y + 'px';
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, size.x, size.y);
		if (!this.enabled || !this.frame || !this.throws.length) return;
		const F = this.frame;

		// Piles: everything that has landed by now. Rebuild when playback went backwards.
		const T = this.throws;
		if (this.landed > 0 && this.landed <= T.length && T[this.landed - 1].t + flight > t) this.reset();
		while (this.landed < T.length && T[this.landed].t + flight <= t) {
			const th = T[this.landed++];
			const key = `${Math.round(th.to[0] / PILE)},${Math.round(th.to[1] / PILE)}`;
			const pile = this.piles.get(key);
			if (pile) {
				pile.n++;
				if (th.bad) pile.bad++;
			} else this.piles.set(key, { p: [Math.round(th.to[0] / PILE) * PILE, Math.round(th.to[1] / PILE) * PILE], n: 1, bad: th.bad ? 1 : 0 });
		}
		const px = (p: Pt) => map.latLngToContainerPoint(F.toLL(p));
		const mPerPx = this.metresPerPixel();
		for (const pile of this.piles.values()) {
			const c = px(pile.p),
				r = Math.min(PILE * 1.1, 0.18 + 0.07 * Math.sqrt(pile.n)) / mPerPx;
			if (c.x < -r || c.y < -r || c.x > size.x + r || c.y > size.y + r) continue;
			ctx.beginPath();
			ctx.arc(c.x, c.y, Math.max(1.5, r), 0, Math.PI * 2);
			ctx.fillStyle = pile.bad > pile.n / 2 ? 'rgba(255,190,200,0.85)' : `rgba(255,255,255,${Math.min(0.95, 0.6 + 0.05 * pile.n)})`;
			ctx.fill();
		}

		// Snow in the air: binary search for throws that left within the last `flight`.
		let lo = 0,
			hi = T.length;
		while (lo < hi) {
			const m = (lo + hi) >> 1;
			if (T[m].t < t - flight) lo = m + 1;
			else hi = m;
		}
		for (let i = lo; i < T.length && T[i].t <= t; i++) {
			const th = T[i],
				f = (t - th.t) / flight;
			if (f < 0 || f > 1) continue;
			const g: Pt = [th.from[0] + (th.to[0] - th.from[0]) * f, th.from[1] + (th.to[1] - th.from[1]) * f];
			const ground = px(g);
			const dist = Math.hypot(th.to[0] - th.from[0], th.to[1] - th.from[1]);
			const lift = (4 * f * (1 - f) * dist * 0.35) / mPerPx; // parabola, peak at a third of the distance
			// shadow on the ground, then the snow clump above it
			ctx.fillStyle = 'rgba(0,0,0,0.25)';
			ctx.beginPath();
			ctx.arc(ground.x, ground.y, 2, 0, Math.PI * 2);
			ctx.fill();
			for (let k = 0; k < 3; k++) {
				const jx = Math.sin(i * 12.9898 + k * 78.233) * 3,
					jy = Math.cos(i * 4.1414 + k * 3.7) * 3;
				ctx.fillStyle = th.bad ? 'rgba(255,210,215,0.95)' : 'rgba(255,255,255,0.95)';
				ctx.beginPath();
				ctx.arc(ground.x + jx, ground.y - lift + jy, 2.2, 0, Math.PI * 2);
				ctx.fill();
			}
		}
	}

	private metresPerPixel() {
		const c = this.map.getCenter(),
			p = this.map.latLngToContainerPoint(c),
			q = this.map.containerPointToLatLng([p.x + 100, p.y]);
		return Math.max(1e-4, this.map.distance(c, q) / 100);
	}

	destroy() {
		this.cv.remove();
	}
}
