# Search limit: pick 150, sent by the front

2026-12-21. Goal: as many elements on the map as a low-end phone handles.

## Recommendation

- Send `limit=150` on the map's `/search` calls from the front
  (`fetchChurchesWithWebsites`). Do not change the backend `DEFAULT_LIMIT`:
  the legacy Django pages and the diocese and home endpoints also use it.
- One backend change is worth making: clamp `limit` server-side, for
  example to 200, the way `/cities` already clamps its own limit. Today
  `limit=5000` returns 2,058 churches with their events (760 KB) for a
  zoom-10 Paris box.
- Other API changes are not justified by this data (see below).

## What 150 changes (phone viewports, `simulate-phone-*`)

| | limit 40 (today) | limit 100 | limit 150 |
|---|---|---|---|
| median elements on screen | 19 | 39 | 60 |
| max elements | 39 | 99 | 145 |
| views that fall back to dioceses (out of 29) | 9 | 4 | 1 |
| first screen (Paris, phone) | 6 diocese bubbles | 6 diocese bubbles | 94 bubbles + 28 pins |

In the real app (`render-real-*`) the first screen goes from 6 markers to 122
at 150. Your original complaint only goes away at 150: the start view still
shows dioceses at 100.

The only diocese view left at 150 is Paris zoomed out to the whole Île-de-France
region (970 churches, zoom 10). No single limit under about 300 fixes it.

## What it costs (`render-synthetic-*`)

Measured on a prod build, 6x CPU throttle, phone viewport. Each case was
served exactly N pins or N bubbles from real churches, and each of the six
drags brought a quarter of them new. 5 runs, interleaved in random order,
machine quiet (load average ≤ 5 on 11 cores).

| elements | load blocking, pins | load blocking, bubbles | longest task while panning, pins |
|---|---|---|---|
| 50 | 408 ms | 365 ms | 0 ms in all 5 runs |
| 100 | 440 | 397 | 0 ms in all 5 runs |
| 150 | 475 | 377 | 94 ms at worst |
| 200 | 540 | 386 | 164 ms at worst |
| 300 | 522 | 362 | 96 ms at worst |

- About 360 ms of load blocking is the floor: hydration and the basemap,
  whatever is on the map.
- Bubbles cost nothing measurable, even at 300.
- Pins add about 0.5–0.7 ms each on load: 150 pins add roughly 70 ms. From 200
  pins on, pans start to block the main thread, but no task reached 200 ms
  (the threshold for a "good" INP).
- In the real app, panning cost zero blocking time in nearly every case at
  every limit, because most churches stay in view and the markers are
  memoized (`da4cc75`).

Performance is no longer what limits the element count. Up to 150 pins the
cost is small; past 200 it starts to show while panning.

## What actually limits it: overlap

Time pills are about 50×24 px. In the simulation, once a view shows 60 or
more pins, 30–64% of them overlap another element (Marseille at zoom 11:
78 pins, 64% overlapping). Raising the limit past 150 would mostly add
pills stacked on top of each other, not more readable information. That is
why I stop at 150 and not 200 or 300, even though the phone could take more.

## API changes considered

- **Separate caps for pins and groups.** This only helps if pins cost much
  more than bubbles. They cost a bit more, but at 150 pins the difference is
  about 100 ms of load blocking on a slow phone. In the simulation, a 100-pin
  cap with a 150 or 200 group cap never put more elements on screen than a
  plain 150. **Not worth it.**
- **Pixel-grid clustering**: one element per 48 px cell, a pin if the cell
  holds one church, a bubble otherwise. It removes every diocese fallback
  (0 out of 29 views, including zoom 10), keeps the element count steady
  across zooms, and cuts overlap (mostly under 25% at 48 px, under 10% at 64 px). But its median is 47 elements against 60 for a plain 150, and it is
  a new API mode (the front ignores group names, but other clients may not).
  **Relevant only if overlap or the zoom-10 view becomes the complaint.** It
  doesn't serve "as many elements as possible".
- **Clamp `limit`**: cheap and relevant. Once the front relies on the
  parameter, nothing stops a client from asking for 5,000.

## Caveats

- 6x throttling on an M-series Mac stands in for a mid-to-low-end Android
  phone. On a very slow phone (10x or more), 150 pins would cost about 120 ms
  on load. Check one real phone during the pre-release mobile pass.
- The network was not throttled (see the pmtiles caching note in the
  README). At 150 the largest response was about 126 KB, against about 30 KB
  at 40, because pins carry their events. On a slow 3G connection that adds
  about a second to the first search.
- `sweep.mjs` and `simulate.mjs` estimate viewports from the center and
  zoom. The app sends the bounds of its active area, which is about 15%
  shorter on a phone. The browser runs use the real bounds.
- `render-real-*` ran while other sessions loaded the machine (load average
  up to 30). Its "aggs+pins" column is wrong: it came from the last response
  to arrive, even when the app had cancelled that request. Use its DOM
  marker count. That was fixed before the synthetic run.
  The noisy first synthetic run was thrown away.
