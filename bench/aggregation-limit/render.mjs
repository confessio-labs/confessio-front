// Render cost per limit on a throttled phone, against a running prod build.
//   pnpm build && pnpm next start -p 3100
//   node bench/aggregation-limit/render.mjs [--limits 40,60,100] [--runs 3] [--cpu 6]
//     [--scenarios start-view/phone,paris/z13/phone] [--no-basemap] [--base http://localhost:3100]
// With --synthetic pins,aggs (either or both), each "limit" is instead the exact number of
// elements served, drawn from real churches, and each pan brings a quarter of
// them new: the cost of N elements, whatever the backend would do.
import { mkdir, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { chromium } from "@playwright/test";
import { API, DEVICES, LIMITS, boundsAt, scenarios, searchUrl } from "./scenarios.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(`--${name}`);

const base = arg("base", "http://localhost:3100");
const limits = arg("limits", LIMITS.join(",")).split(",").map(Number);
const runs = Number(arg("runs", 3));
const cpu = Number(arg("cpu", 6));
const outDir = arg("out", "bench/aggregation-limit/results");
const wanted = arg(
  "scenarios",
  "start-view/phone,paris/z12/phone,paris/z13/phone,lyon/z12/phone,france/z6/phone",
).split(",");
const all = scenarios();
const picked = wanted.map((id) => {
  const s = all.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown scenario ${id}`);
  return s;
});

const synthetic = arg("synthetic", null)?.split(",");

const PAN_STEPS = [
  [160, 0],
  [0, 120],
  [-160, 0],
  [0, -120],
  [160, 120],
  [-160, -120],
];
const JANK_FRAME_MS = 100;
const LONG_TASK_MS = 50;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Frame gaps and long tasks, readable with window.__perf.take().
const instrument = () => {
  const frames = [];
  const longTasks = [];
  let last = performance.now();
  const loop = (t) => {
    frames.push(t - last);
    last = t;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) longTasks.push(e.duration);
  }).observe({ type: "longtask", buffered: true });
  window.__perf = {
    take: () => ({
      frames: frames.splice(0),
      longTasks: longTasks.splice(0),
    }),
  };
};

const summarize = ({ frames, longTasks }) => ({
  jankMs: Math.round(frames.filter((f) => f > JANK_FRAME_MS).reduce((a, b) => a + b, 0)),
  blockingMs: Math.round(
    longTasks.reduce((a, d) => a + Math.max(0, d - LONG_TASK_MS), 0),
  ),
  maxTaskMs: Math.round(Math.max(0, ...longTasks)),
});

let pool = null;
const loadPool = async () => {
  const center = [48.8566, 2.3522];
  const url = searchUrl(boundsAt(center, 10, DEVICES.desktop), 5000);
  const body = await (await fetch(url)).json();
  if (body.aggregations.length) throw new Error("Pool box is aggregated, raise its limit");
  const d = (c) => (c.latitude - center[0]) ** 2 + (c.longitude - center[1]) ** 2;
  pool = body.churches.sort((a, b) => d(a) - d(b));
};

const syntheticBody = (kind, count, request) => {
  const start = Math.round((count / 4) * request);
  const churches = pool.slice(start, start + count);
  if (churches.length < count) throw new Error(`Pool too small for ${count}`);
  if (kind === "pins") return { churches, aggregations: [] };
  return {
    churches: [],
    aggregations: churches.map((c, i) => ({
      type: "municipality",
      name: `synthetic ${start + i}`,
      church_count: 5,
      church_with_event_count: 3,
      centroid_latitude: c.latitude,
      centroid_longitude: c.longitude,
      min_latitude: c.latitude - 0.005,
      max_latitude: c.latitude + 0.005,
      min_longitude: c.longitude - 0.005,
      max_longitude: c.longitude + 0.005,
      identifiers: [String(start + i)],
    })),
  };
};

const runOnce = async (browser, { scenario, limit, kind }) => {
  const context = await browser.newContext({
    viewport: DEVICES[scenario.device],
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.addInitScript(instrument);

  let pending = 0;
  let requests = 0;
  let lastResponse = null;
  await page.route(`${API}/search?*`, async (route) => {
    pending++;
    try {
      const url = new URL(route.request().url());
      url.searchParams.set("limit", String(limit));
      const request = requests++;
      const body = synthetic
        ? syntheticBody(kind, limit, request)
        : await (await route.fetch({ url: url.toString() })).json();
      lastResponse = body;
      await route.fulfill({
        json: body,
        headers: { "access-control-allow-origin": "*" },
      });
    } finally {
      pending--;
    }
  });
  if (flag("no-basemap")) {
    await page.route(/\.pmtiles$/, (route) => route.abort());
  }

  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });

  const markers = () => page.locator(".leaflet-marker-icon").count();
  const settle = async () => {
    const deadline = Date.now() + 30_000;
    let stableSince = Date.now();
    let previous = -1;
    while (Date.now() < deadline) {
      const n = await markers();
      if (n !== previous || pending > 0 || !lastResponse) {
        previous = n;
        stableSince = Date.now();
      } else if (Date.now() - stableSince > 800) {
        return n;
      }
      await page.waitForTimeout(100);
    }
    throw new Error(`${scenario.id} limit=${limit}: markers never settled`);
  };

  const { south, west, north, east } = scenario.bounds;
  const t0 = Date.now();
  const startsBare = scenario.id.startsWith("start-view/");
  await page.goto(startsBare ? base : `${base}/?bounds=${south},${west},${north},${east}`);
  const markerCount = await settle();
  const settleMs = Date.now() - t0 - 800;
  const load = summarize(await page.evaluate(() => window.__perf.take()));
  // Counted on the page: a response the app aborted still reaches the route.
  const bubbles = await page.locator(".aggregation-marker-count").count();
  const loadRequests = requests;

  const box = await page.locator(".leaflet-container").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height * 0.3;
  await page.evaluate(() => window.__perf.take());
  for (const [dx, dy] of PAN_STEPS) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 12 });
    await page.mouse.up();
    await settle();
  }
  const pan = summarize(await page.evaluate(() => window.__perf.take()));

  await context.close();
  return {
    aggs: bubbles,
    pins: markerCount - bubbles,
    panRequests: requests - loadRequests,
    markers: markerCount,
    settleMs,
    loadBlockingMs: load.blockingMs,
    loadJankMs: load.jankMs,
    loadMaxTaskMs: load.maxTaskMs,
    panBlockingMs: pan.blockingMs,
    panJankMs: pan.jankMs,
    panMaxTaskMs: pan.maxTaskMs,
  };
};

if (synthetic) await loadPool();
const browser = await chromium.launch({
  args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
});
const cases = picked.flatMap((scenario) =>
  limits.flatMap((limit) =>
    (synthetic ?? [null]).map((kind) => ({ scenario, limit, kind })),
  ),
);
const samples = new Map(cases.map((c) => [c, []]));
const shuffle = (xs) => {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};
// Rounds in random order, so background load on the machine spreads over
// every case instead of skewing whichever ran during it.
try {
  for (let round = 0; round < runs; round++) {
    for (const c of shuffle(cases)) {
      let sample;
      try {
        sample = await runOnce(browser, c);
      } catch (error) {
        console.error(`retrying after: ${error.message}`);
        sample = await runOnce(browser, c);
      }
      samples.get(c).push({ ...sample, load: loadavg()[0] });
    }
    console.error(`round ${round + 1}/${runs} done`);
  }
} finally {
  await browser.close();
}

const rows = cases.map((c) => {
  const xs = samples.get(c);
  const pick = (k) => median(xs.map((x) => x[k]));
  return {
    scenario: c.scenario.id + (c.kind ? ` (${c.kind})` : ""),
    limit: c.limit,
    aggs: pick("aggs"),
    pins: pick("pins"),
    panRequests: pick("panRequests"),
    markers: pick("markers"),
    settleMs: pick("settleMs"),
    loadBlockingMs: pick("loadBlockingMs"),
    loadJankMs: pick("loadJankMs"),
    loadMaxTaskMs: pick("loadMaxTaskMs"),
    panBlockingMs: pick("panBlockingMs"),
    panJankMs: pick("panJankMs"),
    panMaxTaskMs: pick("panMaxTaskMs"),
    maxLoadAvg: Math.max(...xs.map((x) => x.load)).toFixed(1),
    samples: xs,
  };
});

const lines = [
  `# Render sweep — ${new Date().toISOString()} — CPU ${cpu}x, ${runs} runs, basemap ${flag("no-basemap") ? "off" : "on"}${synthetic ? `, synthetic ${synthetic.join("+")}` : ""}`,
  "",
  "| scenario | limit | bubbles+pins | pan requests | settle ms | load blocking ms | load max task ms | pan blocking ms | pan jank ms | pan max task ms | max load avg |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map(
    (r) =>
      `| ${r.scenario} | ${r.limit} | ${r.aggs}+${r.pins} | ${r.panRequests} | ${r.settleMs} | ${r.loadBlockingMs} | ${r.loadMaxTaskMs} | ${r.panBlockingMs} | ${r.panJankMs} | ${r.panMaxTaskMs} | ${r.maxLoadAvg} |`,
  ),
];
await mkdir(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
await writeFile(`${outDir}/render-${stamp}.json`, JSON.stringify(rows, null, 2));
await writeFile(`${outDir}/render-${stamp}.md`, lines.join("\n") + "\n");
console.log(lines.join("\n"));
