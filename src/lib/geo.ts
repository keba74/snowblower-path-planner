import type { Pt } from './planner';

/** [lat, lng] */
export type LL = [number, number];

/** Equirectangular projection around an origin; accurate to centimetres over a yard. */
export class LocalFrame {
	la: number;
	ln: number;
	kx: number;
	ky = 110574;
	constructor(points: LL[]) {
		this.la = points.reduce((a, p) => a + p[0], 0) / points.length;
		this.ln = points.reduce((a, p) => a + p[1], 0) / points.length;
		this.kx = 111320 * Math.cos((this.la * Math.PI) / 180);
	}
	toXY = (ll: LL): Pt => [(ll[1] - this.ln) * this.kx, (ll[0] - this.la) * this.ky];
	toLL = (p: Pt): LL => [this.la + p[1] / this.ky, this.ln + p[0] / this.kx];
}
