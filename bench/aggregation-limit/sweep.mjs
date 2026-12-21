// Grouping quality per limit, from the API alone (no browser).
// Usage: node bench/aggregation-limit/sweep.mjs [--limits 40,60,100] [--runs 3] [--out dir]
import { mkdir, writeFile } from "node:fs/promises";
import { LIMITS, scenarios, searchUrl } from "./scenarios.mjs";

// Judgement calls, not measurements: edit them before reading the verdicts.
export const RULES = {
  // From this zoom up the view is a city or smaller: dioceses say nothing.
  noDioceseFromZoom: 11,
  // A view with at least this many churches should show at least this many markers.
  minMarkers: 8,
  // Marker budget for a low-end phone; render.mjs is what justifies it.
  maxMarkers: 100,
  p95LatencyMs: 800,
};

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const limits = arg("limits", LIMITS.join(",")).split(",").map(Number);
const runs = Number(arg("runs", 3));
const outDir = arg("out", "bench/aggregation-limit/results");

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const percentile = (xs, p) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

const fetchOnce = async (url) => {
  const t = performance.now();
  const res = await fetch(url, { headers: { "user-agent": "confessio-bench/1.0" } });
  const body = await res.text();
  const ms = performance.now() - t;
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return { ms, bytes: body.length, data: JSON.parse(body) };
};

const measure = async (scenario, limit) => {
  const url = searchUrl(scenario.bounds, limit);
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await fetchOnce(url));
  const { data, bytes } = samples[0];
  const aggs = data.aggregations;
  const pins = data.churches.length;
  const inAggs = aggs.reduce((n, a) => n + a.church_count, 0);
  return {
    scenario: scenario.id,
    zoom: scenario.zoom,
    limit,
    mode: aggs.length ? aggs[0].type : "pins",
    aggs: aggs.length,
    pins,
    markers: aggs.length + pins,
    churchesInView: inAggs + pins,
    bytes,
    ms: Math.round(median(samples.map((s) => s.ms))),
  };
};

const violations = (row) => {
  const v = [];
  if (row.mode === "diocese" && row.zoom >= RULES.noDioceseFromZoom) v.push("diocese");
  if (row.churchesInView >= RULES.minMarkers && row.markers < RULES.minMarkers)
    v.push("too-few");
  if (row.markers > RULES.maxMarkers) v.push("too-many");
  return v;
};

// Zooming in must never make the grouping coarser.
const RANK = { diocese: 0, parish: 1, municipality: 1, pins: 2 };
const regressions = (rows) => {
  const out = [];
  const byTrack = new Map();
  for (const r of rows) {
    const [place, , device] = r.scenario.split("/");
    const key = `${place}/${device}/${r.limit}`;
    if (!byTrack.has(key)) byTrack.set(key, []);
    byTrack.get(key).push(r);
  }
  for (const [key, track] of byTrack) {
    track.sort((a, b) => a.zoom - b.zoom);
    for (let i = 1; i < track.length; i++) {
      if (RANK[track[i].mode] < RANK[track[i - 1].mode])
        out.push({
          limit: track[i].limit,
          text: `${key}: z${track[i - 1].zoom} ${track[i - 1].mode} -> z${track[i].zoom} ${track[i].mode}`,
        });
    }
  }
  return out;
};

const rows = [];
const list = scenarios();
for (const scenario of list) {
  for (const limit of limits) {
    const row = await measure(scenario, limit);
    row.violations = violations(row).join(" ");
    rows.push(row);
    process.stderr.write(".");
  }
}
process.stderr.write("\n");

const pad = (s, n) => String(s).padEnd(n);
const lines = [];
lines.push(`# Aggregation limit sweep — ${new Date().toISOString()}`, "");
lines.push(`Rules: ${JSON.stringify(RULES)}`, "");
lines.push("## Per limit", "");
lines.push("| limit | diocese@city | too-few | too-many | zoom regressions | max markers | max KB | p50 ms | p95 ms |");
lines.push("|---|---|---|---|---|---|---|---|---|");
const regs = regressions(rows);
for (const limit of limits) {
  const rs = rows.filter((r) => r.limit === limit);
  const count = (tag) => rs.filter((r) => r.violations.includes(tag)).length;
  const ms = rs.map((r) => r.ms);
  lines.push(
    `| ${limit} | ${count("diocese")} | ${count("too-few")} | ${count("too-many")} | ${regs.filter((r) => r.limit === limit).length} | ${Math.max(...rs.map((r) => r.markers))} | ${Math.round(Math.max(...rs.map((r) => r.bytes)) / 1024)} | ${median(ms)} | ${percentile(ms, 0.95)}${percentile(ms, 0.95) > RULES.p95LatencyMs ? " ⚠" : ""} |`,
  );
}
lines.push("", "## Per scenario (mode aggs+pins)", "");
lines.push(`| scenario | ${limits.join(" | ")} |`);
lines.push(`|---|${limits.map(() => "---").join("|")}|`);
for (const scenario of list) {
  const cells = limits.map((limit) => {
    const r = rows.find((x) => x.scenario === scenario.id && x.limit === limit);
    const flag = r.violations ? " ✗" : "";
    return `${r.mode} ${r.aggs}+${r.pins}${flag}`;
  });
  lines.push(`| ${pad(scenario.id, 24)} | ${cells.join(" | ")} |`);
}
if (regs.length) lines.push("", "## Zoom regressions", "", ...regs.map((r) => `- ${r.text}`));

await mkdir(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
await writeFile(`${outDir}/sweep-${stamp}.json`, JSON.stringify(rows, null, 2));
await writeFile(`${outDir}/sweep-${stamp}.md`, lines.join("\n") + "\n");
console.log(lines.join("\n"));
