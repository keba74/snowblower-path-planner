// Teaches the free planner on random driveway shapes, for as long as it's given.
//
//   npx tsx scripts/learn.ts [--minutes 300] [--model in.json] [--out out/free-model.json]
//
// Each round it plans a batch of new practice shapes with the current model (a few tries each, one
// without randomness), keeps each shape's best route, and trains the model to pick the moves those
// routes picked and to guess the work left. A model is kept only if it does better on a fixed test
// set of shapes it never trains on, measured against Straight lanes on the same shapes. Every route
// is planned by the same rule-checked planner; the model only ranks the moves it offers.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startModel, train } from '../src/lib/learn';
import type { FreeModel, FreeRecord } from '../src/lib/planner';

const args = process.argv.slice(2);
const arg = (k: string, d: string) => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : d;
};
const minutes = +arg('--minutes', '300');
const outFile = arg('--out', 'out/free-model.json');
const inFile = arg('--model', '');
const batch = +arg('--batch', '24');
const testN = +arg('--test', '16');
const beam = +arg('--beam', '4');
/** the teacher: a much wider search on each practice shape than the planner gets on the site */
const teachBeam = +arg('--teach-beam', '12');
const tries = +arg('--tries', '3');
/** two-stage practice: spin zones first (chosen by the model), then the passes */
const zones = args.includes('--zones');
const t0 = Date.now();
const timeLeft = () => minutes * 60000 - (Date.now() - t0);
const stamp = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`;

type Res = { id: number; name: string; best: { rec: FreeRecord | null; effort: number; coverage: number; bad: number } | null; lanes: { effort: number; coverage: number } | null };
type Saved = { model: FreeModel; updated: string; rounds: number; shapes: number; test: { ratio: number; coverage: number; lanesCoverage: number; beat: number; n: number }; history: { round: number; ratio: number; coverage: number; kept: boolean; at: string }[] };

// ---------- workers ----------
const here = path.dirname(fileURLToPath(import.meta.url));
const nW = Math.max(1, Math.min(+arg('--workers', String(os.cpus().length)), 16));
const workers: ChildProcess[] = [];
for (let i = 0; i < nW; i++) workers.push(fork(path.join(here, 'learn-worker.ts'), [], { execArgv: ['--import', 'tsx'] }));
let nextId = 0;
const pending = new Map<number, (r: Res) => void>();
for (const w of workers) w.on('message', (r: Res) => pending.get(r.id)?.(r));
async function runAll(jobs: { shapeSeed: number; idx: number; model: FreeModel; tries: number; lanes: boolean; beam?: number }[]): Promise<Res[]> {
	const out: Res[] = new Array(jobs.length);
	let k = 0;
	await Promise.all(
		workers.map(async (w) => {
			while (k < jobs.length) {
				const j = k++;
				const id = nextId++;
				out[j] = await new Promise<Res>((res) => {
					pending.set(id, res);
					w.send({ id, beam, zones, ...jobs[j] });
				});
				pending.delete(id);
			}
		})
	);
	return out;
}

// ---------- the fixed test set: shapes 900000+, never trained on ----------
const TEST = Array.from({ length: testN }, (_, i) => ({ shapeSeed: 900000 + i, idx: i }));
let lanesTest: (Res['lanes'] | null)[] = [];
async function test(model: FreeModel) {
	const rs = await runAll(TEST.map((t) => ({ ...t, model, tries: 1, lanes: !lanesTest.length })));
	if (!lanesTest.length) lanesTest = rs.map((r) => r.lanes);
	let ratio = 0,
		cov = 0,
		lcov = 0,
		beat = 0,
		n = 0;
	for (let i = 0; i < rs.length; i++) {
		const b = rs[i].best,
			l = lanesTest[i];
		if (!l) continue;
		n++;
		lcov += l.coverage;
		if (!b) {
			ratio += 2; // a shape it couldn't plan counts as twice the lanes
			continue;
		}
		// snow left behind counts heavily: each 1% left adds 5% to the battery
		const pen = (c: number) => 5 * Math.max(0, 0.99 - c);
		ratio += (b.effort * (1 + pen(b.coverage))) / (l.effort * (1 + pen(l.coverage)));
		cov += b.coverage;
		if (b.effort < l.effort && b.coverage >= l.coverage - 0.01) beat++;
	}
	return { ratio: ratio / Math.max(1, n), coverage: cov / Math.max(1, n), lanesCoverage: lcov / Math.max(1, n), beat, n };
}

// ---------- the rounds ----------
const prev: Saved | null = inFile && fs.existsSync(inFile) ? JSON.parse(fs.readFileSync(inFile, 'utf8')) : null;
// a model saved before more features were added: the new ones start at the hand-made rule
const pad = (m: FreeModel): FreeModel => {
	const s0 = startModel();
	return { w: s0.w.map((x, i) => m.w[i] ?? x), v: s0.v.map((x, i) => m.v[i] ?? x) };
};
let model: FreeModel = prev ? pad(prev.model) : startModel();
let saved: Saved;
const save = () => {
	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	fs.writeFileSync(outFile, JSON.stringify(saved, null, 1));
};
const fmt = (t: { ratio: number; coverage: number; beat: number; n: number }) => `${(t.ratio * 100).toFixed(1)}% of lanes' battery, ${(t.coverage * 100).toFixed(1)}% cleared, better than lanes on ${t.beat} of ${t.n}`;

(async () => {
	console.log(`${nW} workers, ${minutes} minutes, batches of ${batch}, teaching with beam ${teachBeam} and ${tries} tries per shape, testing with beam ${beam}.`);
	let bestTest = await test(model);
	console.log(`${stamp()} start: ${fmt(bestTest)} (lanes clear ${(bestTest.lanesCoverage * 100).toFixed(1)}%)`);
	saved = prev ? { ...prev, test: bestTest } : { model, updated: new Date().toISOString(), rounds: 0, shapes: 0, test: bestTest, history: [] };
	save();
	const data: FreeRecord[][] = [];
	let round = saved.rounds;
	// a round takes about a batch plus a test set of plans; stop with room for one more
	let roundMs = 0;
	while (timeLeft() > Math.max(5 * 60000, roundMs * 1.3)) {
		const tr = Date.now();
		round++;
		const rs = await runAll(Array.from({ length: batch }, (_, i) => ({ shapeSeed: round * 1000 + i, idx: i, model, tries, lanes: false, beam: teachBeam })));
		const recs = rs.flatMap((r) => (r.best?.rec && r.best.bad === 0 ? [r.best.rec] : []));
		data.push(recs);
		if (data.length > 4) data.shift();
		const t = train(model, data.flat(), 300);
		const cand = await test(t.model);
		const kept = cand.ratio < bestTest.ratio && cand.coverage >= bestTest.coverage - 0.005;
		console.log(`${stamp()} round ${round}: ${recs.length} routes, ${recs.reduce((a, r) => a + r.steps.length, 0)} moves; move loss ${t.policyLoss.toFixed(3)}, work-left error ${t.valueErr.toFixed(1)} m; test ${fmt(cand)}${kept ? ' (kept)' : ''}`);
		if (kept) {
			model = t.model;
			bestTest = cand;
		}
		saved = { model, updated: new Date().toISOString(), rounds: round, shapes: saved.shapes + batch, test: bestTest, history: [...saved.history, { round, ratio: cand.ratio, coverage: cand.coverage, kept, at: new Date().toISOString() }].slice(-200) };
		save();
		roundMs = Date.now() - tr;
	}
	console.log(`${stamp()} done. Best: ${fmt(bestTest)}`);
	console.log(JSON.stringify(model));
	for (const w of workers) w.kill();
})();
