// The optimiser and heavy plans run here, away from the page, so the page stays usable meanwhile.
import { optimise, type OptInput } from './optimise';
import { buildRun } from './run';
import type { PlanOptions } from './planner';

type Msg = ({ type?: 'optimise' } & OptInput) | ({ type: 'run'; kind?: string; key: string; areaOpts: Record<string, Partial<PlanOptions>> } & OptInput);

self.onmessage = (e: MessageEvent<Msg>) => {
	const m = e.data;
	if (m.type === 'run') {
		const r = buildRun(m.areas, m.paths, m.dock, m.runIds, m.opts, m.full, m.areaOpts);
		self.postMessage({ type: 'run', kind: m.kind, key: m.key, result: r });
		return;
	}
	const it = optimise(m);
	for (;;) {
		const n = it.next();
		self.postMessage({ ...n.value, final: !!n.done });
		if (n.done) break;
	}
};
