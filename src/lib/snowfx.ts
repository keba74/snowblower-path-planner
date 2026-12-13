import type * as Leaflet from 'leaflet';
import type { LocalFrame } from './geo';
import type { Pt } from './planner';

/** One shot of snow from the chute: leaves `from` at time t (timeline units), lands at `to`. */
export interface Throw {
	t: number;
	from: Pt;
	to: Pt;
	bad: boolean;
	/** when a later pass picks this snow up again (timeline units), if it does */
	gone?: number;
}

const PILE = 0.5; // metres per pile cell

/**
 * Draws snow arcing out of the chute and piling up where it lands, on a canvas over the map.
 * State is a pure function of the playback position, so scrubbing backwards works.
 */
/** A stretch of plowing on the playback timeline. */
export interface PlowSeg {
	t0: number;
	t1: number;
	a: Pt;
	b: Pt;
	/** colour of a pass in Fewest spin zones: green makes room, red are the lanes */
	tint?: 'green' | 'red';
}

export class SnowFx {
	private map: Leaflet.Map;
	private cv: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private throws: Throw[] = [];
	private frame: LocalFrame | null = null;
	private lastT = 0;
	private lastFlight = 1;
	private shapes: { outer: Pt[]; holes: Pt[][] }[] = [];
	private segs: PlowSeg[] = [];
	private width = 0.61;
	/** spin corridors (rings) and spin zones (circles) shaded over the snow, or nothing */
	zones: { rings: Pt[][]; circles: { c: Pt; r: number }[] } | null = null;
	enabled = true;
	/** Playback view: snow over the area, erased behind the blade, with the passes still to come drawn on it. */
	cover = false;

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
	}

	setPlan(shapes: { outer: Pt[]; holes: Pt[][] }[], segs: PlowSeg[], width: number) {
		this.shapes = shapes;
		this.segs = segs;
		this.width = width;
	}

	private drawCover(t: number) {
		const { ctx, map } = this,
			F = this.frame!;
		const px = (p: Pt) => map.latLngToContainerPoint(F.toLL(p));
		const ring = (r: Pt[]) => {
			r.forEach((p, i) => {
				const c = px(p);
				if (i) ctx.lineTo(c.x, c.y);
				else ctx.moveTo(c.x, c.y);
			});
			ctx.closePath();
		};
		// fresh snow over the whole area
		ctx.save();
		ctx.beginPath();
		for (const sh of this.shapes) {
			ring(sh.outer);
			sh.holes.forEach(ring);
		}
		ctx.fillStyle = 'rgba(244,250,255,0.82)';
		ctx.fill('evenodd');
		// erase what the blade has cleared so far
		ctx.globalCompositeOperation = 'destination-out';
		ctx.lineWidth = Math.max(2, this.width / this.metresPerPixel());
		ctx.lineCap = 'butt';
		ctx.lineJoin = 'round';
		ctx.strokeStyle = '#000';
		ctx.beginPath();
		for (const s of this.segs) {
			if (s.t0 >= t) continue;
			const f = Math.min(1, (t - s.t0) / (s.t1 - s.t0 || 1));
			const a = px(s.a),
				b = px([s.a[0] + (s.b[0] - s.a[0]) * f, s.a[1] + (s.b[1] - s.a[1]) * f]);
			ctx.moveTo(a.x, a.y);
			ctx.lineTo(b.x, b.y);
		}
		ctx.stroke();
		ctx.restore();
		// the planned spin corridors and zones, shaded over the snow
		if (this.zones) {
			const mpp = this.metresPerPixel();
			ctx.save();
			ctx.fillStyle = 'rgba(61,220,151,0.22)';
			ctx.strokeStyle = 'rgba(61,220,151,0.8)';
			ctx.lineWidth = 1;
			ctx.beginPath();
			for (const r of this.zones.rings) ring(r);
			ctx.fill('evenodd');
			ctx.stroke();
			ctx.fillStyle = 'rgba(61,220,151,0.4)';
			ctx.lineWidth = 2;
			for (const z of this.zones.circles) {
				const c = px(z.c);
				ctx.beginPath();
				ctx.arc(c.x, c.y, z.r / mpp, 0, Math.PI * 2);
				ctx.fill();
				ctx.stroke();
			}
			ctx.restore();
		}
		// passes still to come, in their own colour where they have one
		for (const [tint, col] of [
			[undefined, 'rgba(255,122,26,0.9)'],
			['green', 'rgba(61,220,151,0.95)'],
			['red', 'rgba(255,59,78,0.95)']
		] as const) {
			ctx.save();
			ctx.strokeStyle = col;
			ctx.lineWidth = 2;
			ctx.beginPath();
			for (const s of this.segs) {
				if (s.t1 <= t || s.tint !== tint) continue;
				const f = s.t0 >= t ? 0 : (t - s.t0) / (s.t1 - s.t0 || 1);
				const a = px([s.a[0] + (s.b[0] - s.a[0]) * f, s.a[1] + (s.b[1] - s.a[1]) * f]),
					b = px(s.b);
				ctx.moveTo(a.x, a.y);
				ctx.lineTo(b.x, b.y);
			}
			ctx.stroke();
			ctx.restore();
		}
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
		if (!this.frame) return;
		if (this.cover && this.shapes.length) this.drawCover(t);
		if (!this.enabled || !this.throws.length) return;
		const F = this.frame;

		// Piles: snow that has landed by now and hasn't been picked up again by a later pass.
		const T = this.throws;
		const piles = new Map<string, { p: Pt; n: number; bad: number }>();
		for (const th of T) {
			if (th.t + flight > t) break;
			if (th.gone != null && th.gone <= t) continue;
			const key = `${Math.round(th.to[0] / PILE)},${Math.round(th.to[1] / PILE)}`;
			const pile = piles.get(key);
			if (pile) {
				pile.n++;
				if (th.bad) pile.bad++;
			} else piles.set(key, { p: [Math.round(th.to[0] / PILE) * PILE, Math.round(th.to[1] / PILE) * PILE], n: 1, bad: th.bad ? 1 : 0 });
		}
		const px = (p: Pt) => map.latLngToContainerPoint(F.toLL(p));
		const mPerPx = this.metresPerPixel();
		for (const pile of piles.values()) {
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
