// The optimiser runs here, away from the page, so the page stays usable while it searches.
import { optimise, type OptInput } from './optimise';

self.onmessage = (e: MessageEvent<OptInput>) => {
	const it = optimise(e.data);
	for (;;) {
		const n = it.next();
		self.postMessage({ ...n.value, final: !!n.done });
		if (n.done) break;
	}
};
