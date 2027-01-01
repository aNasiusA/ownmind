// Search benchmark: does recall find the right memory, and how high does it rank it?
// Runs the server from src/ in-process against your database, calling only recall and get_memory, so it measures the
// code on disk, not what is deployed. Your memories aren't changed. With search by meaning on, the searches go to
// Cloudflare, and memories without an up-to-date embedding get one, as in any search.
//
//   npm run bench:search -- --words-only  disable embedding requests and refreshes, use separate search-words-* reports
//   npm run bench:search                 run, save as bench/results/search-latest.json, compare with search-baseline.json
//   npm run bench:search -- --save NAME  also save as bench/results/search-NAME.json (use "baseline" for the first run)
//   npm run bench:search -- --vs NAME    compare with another saved run
//   npm run bench:search -- --misses     list every search that missed the top 3
//
// Cases come from bench/search.local.json (git-ignored: it names your memories), else the example file. Each is
//   { "type": "reworded", "q": "subtitles", "alt": ["captions"], "expect": [12] }
// where any id in `expect` counts as found, and an empty `expect` means no memory answers it, so anything
// returned is noise. Every case runs twice: the query alone, then with `alt` passed as recall's alternatives.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { readEnv } from "../scripts/env.mjs";

Object.assign(process.env, readEnv());
const wordsOnly = process.argv.includes("--words-only");
if (wordsOnly) {
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
}
const prefix = wordsOnly ? "search-words" : "search";
console.log = ((log) => (...a) => { if (!String(a[0]).startsWith('{"event":"tool_call"')) log(...a); })(console.log);
const { default: app } = await import("../src/index.ts");

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const flag = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const caseFile = fs.existsSync(here("search.local.json")) ? "search.local.json" : "search.example.json";
const cases = JSON.parse(fs.readFileSync(here(caseFile), "utf8"));
const LIMIT = 10;   // recall's default, so what an AI normally sees

let rpcId = 0;
async function call(name, args) {
  const res = await app.fetch(new Request("http://bench/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${process.env.MEMORY_API_KEY}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  }));
  const raw = await res.text();
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const msg = JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? raw);
  const text = msg.result?.content?.map((c) => c.text).join("\n") ?? "";
  // A failed search must stop the run: counted as "nothing found", it would look like a bad score.
  if (msg.error || msg.result?.isError) throw new Error(`${name}: ${msg.error?.message ?? text}`);
  return text;
}

// An expected memory that was archived or merged would count as a miss for ever, so say so up front.
const gold = [...new Set(cases.flatMap((c) => c.expect))];
const gone = [];
for (let i = 0; i < gold.length; i += 20) {
  const missing = (await call("get_memory", { ids: gold.slice(i, i + 20) })).match(/No active memory (.*)\.$/)?.[1];
  if (missing) gone.push(missing);
}

const MODES = ["alone", "synonyms"];
const search = async (q, alternatives) => {
  const out = await call("recall", { query: q, limit: LIMIT, ...(alternatives?.length ? { alternatives } : {}) });
  return [...out.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
};
const run = async (c) => {
  const row = { type: c.type, q: c.q };
  for (const mode of MODES) {
    const ids = await search(c.q, mode === "synonyms" ? c.alt : undefined);
    // rank: 1 is the top result, 0 is not found
    row[mode] = { rank: ids.findIndex((id) => c.expect.includes(id)) + 1, returned: ids.length };
  }
  return row;
};
// Five at a time: the server's pool has five connections, so more would only queue.
const rows = [];
for (let i = 0; i < cases.length; i += 5) rows.push(...await Promise.all(cases.slice(i, i + 5).map(run)));

const summarise = (list, mode) => {
  const share = (test) => Math.round((list.filter((r) => test(r[mode])).length / list.length) * 100);
  return {
    top1: share((r) => r.rank === 1), top3: share((r) => r.rank && r.rank <= 3), found: share((r) => r.rank > 0),
    mrr: list.reduce((s, r) => s + (r[mode].rank ? 1 / r[mode].rank : 0), 0) / list.length,
    returned: list.reduce((s, r) => s + r[mode].returned, 0) / list.length,
  };
};
const answerable = rows.filter((r, i) => cases[i].expect.length);
const unanswerable = rows.filter((r, i) => !cases[i].expect.length);
const types = [...new Set(answerable.map((r) => r.type))];
const summary = Object.fromEntries(MODES.map((mode) => [mode, {
  ...Object.fromEntries(types.map((t) => [t, summarise(answerable.filter((r) => r.type === t), mode)])),
  ...(answerable.length ? { all: summarise(answerable, mode) } : {}),
}]));
const noise = Object.fromEntries(MODES.map((mode) => [mode, {
  clean: unanswerable.filter((r) => !r[mode].returned).length,
  returned: unanswerable.reduce((s, r) => s + r[mode].returned, 0) / (unanswerable.length || 1),
}]));
const result = { wordsOnly, at: new Date().toISOString(), cases: caseFile, summary, noise, rows };

// ---- save
fs.mkdirSync(here("results"), { recursive: true });
const save = (name) => fs.writeFileSync(here(`results/${prefix}-${name}.json`), JSON.stringify(result, null, 2));
save("latest");
if (flag("--save")) save(flag("--save"));

// ---- report
const vsName = flag("--vs") ?? "baseline";
const vsFile = here(`results/${prefix}-${vsName}.json`);
const vs = fs.existsSync(vsFile) && flag("--save") !== vsName ? JSON.parse(fs.readFileSync(vsFile, "utf8")) : null;
const pad = (v, w) => String(v).padEnd(w);
const was = (now, then) => (then === undefined || then === now ? "" : ` (was ${then})`);

console.log(`\nOwnMind search benchmark${wordsOnly ? " (words only)" : ""}  ·  ${rows.length} searches  ·  ${caseFile}`);
if (gone.length) console.log(`Note: no longer active, so can't be found: ${gone.join(", ")}. Update the cases.`);
for (const mode of MODES) {
  console.log(`\n${mode === "alone" ? "Query alone" : "Query with synonyms"}`);
  console.log(pad("type", 12) + pad("searches", 10) + pad("1st %", 16) + pad("top 3 %", 16) + pad(`top ${LIMIT} %`, 16) + pad("MRR", 18) + "results shown");
  for (const [type, s] of Object.entries(summary[mode])) {
    const o = vs?.summary[mode]?.[type];
    const n = type === "all" ? answerable.length : answerable.filter((r) => r.type === type).length;
    console.log(pad(type, 12) + pad(n, 10) + pad(s.top1 + was(s.top1, o?.top1), 16) + pad(s.top3 + was(s.top3, o?.top3), 16) +
      pad(s.found + was(s.found, o?.found), 16) + pad(s.mrr.toFixed(2) + was(s.mrr.toFixed(2), o?.mrr.toFixed(2)), 18) + s.returned.toFixed(1));
  }
  if (unanswerable.length) console.log(`No answer exists: ${noise[mode].clean}/${unanswerable.length}${was(noise[mode].clean, vs?.noise[mode].clean)} ` +
    `correctly returned nothing, ${noise[mode].returned.toFixed(1)} unrelated results on average`);
}
if (process.argv.includes("--misses")) {
  for (const mode of MODES) {
    console.log(`\nMissed the top 3, ${mode === "alone" ? "query alone" : "with synonyms"}:`);
    for (const r of answerable) if (!r[mode].rank || r[mode].rank > 3)
      console.log(`  ${pad(r.type, 10)}${pad(r.q, 50)}${r[mode].rank ? `rank ${r[mode].rank}` : "not found"}, ${r[mode].returned} shown`);
  }
}
if (vs) {
  console.log(`\nCompared with "${vsName}" from ${vs.at.slice(0, 16).replace("T", " ")}`);
  if (vs.rows.length !== rows.length || vs.rows.some((r, i) => r.q !== rows[i].q)) console.log("Note: the searches changed since then, so the scores are not directly comparable.");
} else if (!flag("--save")) console.log(`\nNo "${vsName}" run to compare with yet: run with --save baseline first.`);
process.exit(0);
