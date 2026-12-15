// One worker for scripts/learn.ts: plans the practice shapes it is sent with the free planner and
// the current model, and sends back what the best route did at each step.
import { plan, FT, IN, type FreeModel, type FreeRecord } from '../src/lib/planner';
import { randomShape, rng } from '../src/lib/learn';

type Job = { id: number; shapeSeed: number; idx: number; model: FreeModel; beam: number; tries: number; lanes: boolean; zones?: boolean };
const effort = (s: { plowD: number; revD: number; trD: number; turns: number }) => s.plowD + s.revD + s.trD + s.turns * 3 * FT;

process.on('message', (job: Job) => {
	const p = randomShape(rng(job.shapeSeed), job.idx);
	// the machine's gentlest allowed curve varies by owner: 10, 30 or 60 ft, by shape
	const base = { radius: [10, 30, 60][job.shapeSeed % 3] * FT, zoneRadius: 10 * FT, margin: 4 * IN };
	let best: { rec: FreeRecord | null; effort: number; coverage: number; bad: number } | null = null;
	for (let seed = 0; seed < job.tries; seed++) {
		let rec: FreeRecord | null = null;
		try {
			const r = plan(p.area, p.entry, { ...base, mode: 'free', seed, beam: job.beam, model: job.model, zones: job.zones, maxZones: 3, record: (x) => (rec = x) }, p.dock);
			if ('error' in r) continue;
			const e = { rec, effort: effort(r.stats), coverage: r.stats.coverage, bad: r.stats.badSpin };
			if (!best || e.coverage > best.coverage + 0.01 || (e.coverage > best.coverage - 0.01 && e.effort < best.effort)) best = e;
		} catch {
			/* a shape it can't plan: skipped */
		}
	}
	let lanes: { effort: number; coverage: number } | null = null;
	if (job.lanes)
		try {
			const r = plan(p.area, p.entry, { ...base, mode: 'lanes' }, p.dock);
			if (!('error' in r)) lanes = { effort: effort(r.stats), coverage: r.stats.coverage };
		} catch {
			/* no lanes to compare */
		}
	process.send!({ id: job.id, name: p.name, best, lanes });
});
