# Snowblower path planner

Plans a coverage path for a tracked snowblower (built around a Yarbo: 42 × 28 in body, 24 in clearing width) that never makes a sharp turn on fresh snow and only ever reverses along the track it has just cleared.

Live: https://keba74.github.io/snowblower-path-planner/

## Patterns

- **Gentle curves**: spines straight out from the turning pad, with herringbone ribs that leave them on a gentle arc. The machine backs up each rib and spine along its own track.
- **Spin corridors**: corridors three passes wide (the side passes are entered by gentle S-curves), then straight lanes at 90° with spins only on the cleared corridor. Lanes can become new corridors.

The machine drives in from the dock to the entry point and plows straight ahead first (the entry spine). It never spins until short gentle ribs off that spine have cleared a full spin circle, the turning pad. After that, spines, corridors and branches are added automatically, one at a time, wherever the most snow is still left.

## Develop

```sh
npm install
npm run dev
npm run check
```

SvelteKit (Svelte 5, TypeScript) with `adapter-static`, Leaflet for the map. The planner is plain TypeScript in `src/lib/planner.ts` and has no browser dependencies. Pushing to `main` deploys to GitHub Pages through `.github/workflows/deploy.yml`.
