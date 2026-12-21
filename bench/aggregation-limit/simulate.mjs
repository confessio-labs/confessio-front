// Compares grouping strategies on the sweep's viewports: how many elements
// each puts on screen, and how many of them overlap another one.
//   single L      today's API with limit=L
//   split P/A     pins below P churches, else groups capped at A (simulated
//                 exactly with today's API, see splitResult)
//   grid Cpx      one element per C x C pixel cell (pin if the cell holds one
//                 church, else a bubble at the centroid)
// Usage: node bench/aggregation-limit/simulate.mjs [--device phone] [--out dir]
import { mkdir, writeFile } from "node:fs/promises";
import { scenarios, searchUrl } from "./scenarios.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const device = arg("device", "phone");
const outDir = arg("out", "bench/aggregation-limit/results");

const SINGLE = [40, 100, 150];
const SPLIT = [[100, 150], [100, 200]];
const GRID = [48, 64];

// Rendered sizes from globals.css: a time pill is about 50x24, a dot 14x14,
// a bubble 28x28.
const SIZE = { pill: [50, 24], dot: [14, 14], bubble: [28, 28] };

const get = async (bounds, limit) => {
  const res = await fetch(searchUrl(bounds, limit), {
    headers: { "user-agent": "confessio-bench/1.0" },
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
};

const toPx = ([lat, lng], zoom) => {
  const scale = 256 * 2 ** zoom;
  const sin = Math.sin((lat * Math.PI) / 180);
  return [
    ((lng + 180) / 360) * scale,
    (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  ];
};

const pinKind = (church) => (church.events?.length ? "pill" : "dot");

const fromResponse = (body) => [
  ...body.aggregations.map((a) => ({
    kind: "bubble",
    at: [a.centroid_latitude, a.centroid_longitude],
  })),
  ...body.churches.map((c) => ({ kind: pinKind(c), at: [c.latitude, c.longitude] })),
];

const overlapShare = (elements, zoom) => {
  const boxes = elements.map((e) => {
    const [x, y] = toPx(e.at, zoom);
    const [w, h] = SIZE[e.kind];
    return [x - w / 2, y - h / 2, x + w / 2, y + h / 2];
  });
  let hit = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = 0; j < boxes.length; j++) {
      if (i === j) continue;
      const [a, b] = [boxes[i], boxes[j]];
      if (a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]) {
        hit++;
        break;
      }
    }
  }
  return boxes.length ? hit / boxes.length : 0;
};

const label = (body) => (body.aggregations.length ? body.aggregations[0].type : "pins");

// A view is aggregated under P/A exactly when it holds at least P churches.
// Groups at municipality or parish level then exist; the only question is
// whether they number more than A, which a limit=A call answers. If that call
// returns pins instead, the box holds fewer than A churches, so the groups do
// too, and a call with limit = that church count returns them.
const splitResult = async (bounds, p, a, cache) => {
  const atP = cache[p] ?? (cache[p] = await get(bounds, p));
  if (label(atP) !== "diocese") return atP;
  const atA = cache[a] ?? (cache[a] = await get(bounds, a));
  if (label(atA) !== "pins") return atA;
  return get(bounds, atA.churches.length);
};

const grid = (churches, zoom, cell) => {
  const cells = new Map();
  for (const c of churches) {
    const [x, y] = toPx([c.latitude, c.longitude], zoom);
    const key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(c);
  }
  return [...cells.values()].map((group) =>
    group.length === 1
      ? { kind: pinKind(group[0]), at: [group[0].latitude, group[0].longitude] }
      : {
          kind: "bubble",
          at: [
            group.reduce((s, c) => s + c.latitude, 0) / group.length,
            group.reduce((s, c) => s + c.longitude, 0) / group.length,
          ],
        },
  );
};

const columns = [
  ...SINGLE.map((l) => `single ${l}`),
  ...SPLIT.map(([p, a]) => `split ${p}/${a}`),
  ...GRID.map((c) => `grid ${c}px`),
];
const rows = [];
for (const s of scenarios().filter((x) => x.device === device)) {
  const all = await get(s.bounds, 5000);
  if (all.aggregations.length) {
    process.stderr.write(`\nskip ${s.id}: more than 5000 churches\n`);
    continue;
  }
  const cache = {};
  const results = [];
  for (const l of SINGLE) {
    cache[l] = await get(s.bounds, l);
    results.push({ mode: label(cache[l]), elements: fromResponse(cache[l]) });
  }
  for (const [p, a] of SPLIT) {
    const body = await splitResult(s.bounds, p, a, cache);
    results.push({ mode: label(body), elements: fromResponse(body) });
  }
  for (const c of GRID) {
    results.push({ mode: "grid", elements: grid(all.churches, s.zoom, c) });
  }
  rows.push({
    scenario: s.id,
    churches: all.churches.length,
    results: results.map((r) => ({
      mode: r.mode,
      elements: r.elements.length,
      pins: r.elements.filter((e) => e.kind !== "bubble").length,
      overlap: Math.round(overlapShare(r.elements, s.zoom) * 100),
    })),
  });
  process.stderr.write(".");
}
process.stderr.write("\n");

const lines = [
  `# Strategy simulation (${device}) — ${new Date().toISOString()}`,
  "",
  "Cells: elements on screen (pins), % overlapping another element.",
  "",
  `| scenario | churches | ${columns.join(" | ")} |`,
  `|---|---|${columns.map(() => "---").join("|")}|`,
  ...rows.map(
    (r) =>
      `| ${r.scenario} | ${r.churches} | ${r.results
        .map((x) => `${x.mode === "diocese" ? "**dioc** " : ""}${x.elements} (${x.pins}) ${x.overlap}%`)
        .join(" | ")} |`,
  ),
  "",
  `| total | | ${columns
    .map((_, i) => {
      const xs = rows.map((r) => r.results[i]);
      const dioc = xs.filter((x) => x.mode === "diocese").length;
      const med = [...xs.map((x) => x.elements)].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      const max = Math.max(...xs.map((x) => x.elements));
      return `median ${med}, max ${max}, ${dioc} dioc`;
    })
    .join(" | ")} |`,
];
await mkdir(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
await writeFile(`${outDir}/simulate-${device}-${stamp}.json`, JSON.stringify(rows, null, 2));
await writeFile(`${outDir}/simulate-${device}-${stamp}.md`, lines.join("\n") + "\n");
console.log(lines.join("\n"));
