# Aggregation limit bench

`/front/api/search` takes a `limit` (backend default `DEFAULT_LIMIT = 40`). In
`aggregation_service.get_search_results` that one number does three jobs:

1. **Pin threshold**: if the box holds fewer than `limit` churches, they are
   all shown as pins.
2. **Aggregation cap**: otherwise churches are grouped by municipality or
   parish, and if that gives more than `limit` groups, the whole view falls
   back to dioceses.
3. **Payload size**: pins carry their events, so the response grows with it.

The diocese fallback is the cliff: Paris at zoom 12 on a phone goes from
44 municipality bubbles to 4 diocese bubbles. Raising `limit` moves the
cliffs; it does not remove them. Diocese markers are not capped by `limit`
(the France view renders about 90).

## Two harnesses

**`sweep.mjs`: grouping quality, API only, about 2 min.** It runs every
scenario in `scenarios.mjs` against prod for each candidate limit and
checks the rules at the top of the file (no dioceses from zoom 11 up, a
minimum number of markers, a marker budget, p95 latency), plus one
invariant: zooming in never makes the grouping coarser.
Viewports are approximated from the center and zoom.

```sh
node bench/aggregation-limit/sweep.mjs                 # all limits, 3 runs each
node bench/aggregation-limit/sweep.mjs --limits 60,80,100 --runs 1
```

**`render.mjs`: cost on a slow phone, real app.** It runs a prod build with
6x CPU throttling and rewrites the app's `/search` requests to add `limit=N`,
so no code change is needed to try a value. For each scenario it measures
how long the markers take to settle, the main-thread blocking time on load,
and the blocking time and frames over 100 ms during six drags. It also
records the bounds the app really requests (the active area, not the full
screen).

```sh
pnpm build && pnpm next start -p 3100
node bench/aggregation-limit/render.mjs --limits 40,60,80,100 --runs 5
node bench/aggregation-limit/render.mjs --no-basemap ...   # markers only
```

Throttle only the CPU, not the network: network throttling stops Chrome
from caching the pmtiles range responses, so later loads pay for them again.
One run is noisy. Use at least 5 runs before comparing two limits.

`--synthetic pins,aggs` serves exactly N pins or N bubbles (N = each
"limit"), drawn from real churches, to measure what N elements cost no
matter what the backend would return.

**`simulate.mjs`: other grouping strategies, API only.** It compares
today's API at several limits, separate caps for pins and groups (simulated
exactly with today's API), and a pixel-grid clustering. For each one it
reports how many elements end up on screen and what share overlap.

Results are written to `results/`. Commit the runs that justify the chosen
value, and explain the choice in `REPORT.md`, so the next person tuning it
can see the evidence.

## Picking a value

1. Run `sweep.mjs` and shortlist the smallest limits where violations level off.
2. Run `render.mjs` on the shortlist, including the worst case for each
   limit: the scenario with the most pins (`pins` close to `limit`).
3. Pick the largest limit whose worst case stays within budget on the
   throttled phone. Then check it on a real low-end Android phone during the
   pre-release mobile pass.
