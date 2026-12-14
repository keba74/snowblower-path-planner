// Overnight search: tries far more plans than the page can, for as long as it's given, and keeps
// the best one it finds for each area. Every plan still follows the rules (forward on fresh snow,
// backing up only along its own fresh track, spinning only on cleared ground).
//
//   npx tsx scripts/overnight.ts layout.json --minutes 300 --out out/latest.json
//
// The output file is rewritten whenever the result improves, so stopping it early keeps the best so
// far. The site loads it with "Load overnight result".
import fs from 'node:fs';
import path from 'node:path';
import { buildRun } from '../src/lib/run';
import { optimise, describe, type AreaOpts, type OptInput } from '../src/lib/optimise';
import { normalise } from '../src/lib/store';
import { searchInput } from '../src/lib/sitecalc';
import type { PlanOptions } from '../src/lib/planner';

const args = process.argv.slice(2);
const arg = (k: string, d: string) => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : d;
};
const file = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--'));
if (!file) {
	console.error('Usage: npx tsx scripts/overnight.ts layout.json [--minutes 300] [--out out/latest.json]');
	process.exit(1);
}
const minutes = +arg('--minutes', '300');
const outFile = arg('--out', 'out/latest.json');
const t0 = Date.now();
const timeLeft = () => minutes * 60000 - (Date.now() - t0);
const stamp = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`;

// a pasted layout may come wrapped in quotes or with the page's {data: ...} around it
let raw = fs.readFileSync(file, 'utf8').trim();
if (raw.startsWith('"')) raw = JSON.parse(raw);
let parsed = JSON.parse(raw);
if (parsed.data && parsed.data.areas) parsed = parsed.data;
// the page sends searchInput() (metres, no map position); a saved layout works too
const si = parsed.v === 1 && parsed.input ? parsed : searchInput(normalise(parsed));
if (!si) {
	console.error('The layout needs at least one area and a dock.');
	process.exit(1);
}
const inp: OptInput = si.input;
const sig: string = si.sig;
const nameOf = (id: string) => inp.areas.find((a) => a.id === id)?.name ?? id;
console.log(`Layout: ${inp.areas.length} areas, run of ${inp.runIds.length}. Searching for ${minutes} minutes.`);

type Ev = { effort: number; over: number; score: number; coverage: number; cov: Map<string, number>; bad: number };
const evalRun = (ao: AreaOpts): Ev | null => {
	try {
		const r = buildRun(inp.areas, inp.paths, inp.dock, inp.runIds, inp.opts, inp.full, ao);
		if (!r.steps.length) return null;
		const st = r.stats;
		const missed = (1 - st.coverage) * st.areaM2;
		return { effort: st.effort, over: st.overD, score: st.effort + st.overD + (3 * missed) / 0.533, coverage: st.coverage, cov: new Map(r.areas.map((a) => [a.id, a.coverage])), bad: st.badSpin };
	} catch (e) {
		console.log('  (a try failed:', e instanceof Error ? e.message : e, ')');
		return null;
	}
};

let start: Ev | null = null;
let cur: AreaOpts = {};
let best: Ev | null = null;
const save = (note: string) => {
	if (!best || !start) return;
	const out = {
		sig,
		updated: new Date().toISOString(),
		minutes: +((Date.now() - t0) / 60000).toFixed(1),
		note,
		areas: Object.fromEntries(Object.entries(cur).map(([id, o]) => [nameOf(id), describe(o)])),
		opt: { sig, areaOpts: cur, effort: best.effort, over: best.over, coverage: best.coverage, start: { effort: start.effort, over: start.over, coverage: start.coverage } }
	};
	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
};

// 1. the same search as the page's "Find the best plan": every pattern and its options
{
	const it = optimise(inp);
	let n = it.next();
	while (!n.done) n = it.next();
	cur = { ...n.value.best.areaOpts };
	start = evalRun({});
	best = evalRun(cur);
	console.log(`${stamp()}: patterns done. Straight lanes ${start?.effort.toFixed(0)} m, best ${best?.effort.toFixed(0)} m.`);
	for (const [id, o] of Object.entries(cur)) console.log(`  ${nameOf(id)}: ${describe(o)}`);
	save('Best mix of the patterns');
}
if (!best) process.exit(0);

// 2. free search: routes built pass by pass, wider and wider searches, each area in turn, as long as
// there's time. A free route only wins if it clears at least as much (less 1%) as the best pattern.
const ids = inp.runIds.filter((id) => inp.areas.some((a) => a.id === id));
const floor = new Map(ids.map((id) => [id, (best!.cov.get(id) ?? 0) - 0.01]));
const tries: Partial<PlanOptions>[] = [];
for (const beam of [4, 8, 16, 32, 64, 128, 256])
	for (const strip of [0, 3])
		for (let seed = 0; seed < (beam <= 16 ? 4 : 2); seed++) tries.push({ mode: 'free', freeTries: 1, beam, strip, seed });
outer: for (const o of tries)
	for (const id of ids) {
		if (timeLeft() < 10 * 60000) break outer;
		const t1 = Date.now();
		const ao = { ...cur, [id]: o };
		const r = evalRun(ao);
		const name = nameOf(id);
		const ok = r && r.bad === 0 && (r.cov.get(id) ?? 0) >= floor.get(id)!;
		console.log(`${stamp()}: ${name}: free search beam ${o.beam}${o.strip ? `, strips of ${o.strip}` : ''}, try ${o.seed}: ${r ? `${r.effort.toFixed(0)} m, ${((r.cov.get(id) ?? 0) * 100).toFixed(1)}%` : 'failed'} (${((Date.now() - t1) / 1000).toFixed(0)} s)${ok && r!.score < best!.score ? '  <- new best' : ''}`);
		if (ok && r!.score < best!.score) {
			cur = ao;
			best = r;
			save(`Free search found a better route for ${name}`);
		}
	}
console.log(`${stamp()}: done. Best ${best.effort.toFixed(0)} m (Straight lanes ${start!.effort.toFixed(0)} m).`);
save('Finished');
