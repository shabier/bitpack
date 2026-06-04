// Benchmark createCodec (the production path used in README.md) vs
// URLSearchParams on the same four-field state. Mirrors the schema and
// config in the README so the numbers reported here match the table there.
//
// Run: make bench (rebuilds the demo bundle, then runs this script).
import { createCodec, bitsFor } from "./dev/demo/bitpack.js";
import { performance } from "node:perf_hooks";

const THEMES = ["light", "dark", "auto", "hc"];
const SORTS = ["new", "top", "hot"];
const COMPACT = [false, true];

// Same schema as README.md / dev/bitpack.test.ts / dev/demo/index.html.
const SCHEMA = [
  { key: "theme",   bits: bitsFor(4, 4), values: THEMES },
  { key: "sort",    bits: bitsFor(3, 1), values: SORTS },
  { key: "page",    bits: bitsFor(1000), min: 0, max: 999 },
  { key: "compact", bits: bitsFor(2),    values: COMPACT },
  { key: "_reserved", bits: 36, reserved: true },
];

const codec = createCodec({
  schema: SCHEMA,
  totalBits: 58,
  checksumBits: 6,
});

const codecBase62 = createCodec({
  schema: SCHEMA,
  totalBits: 58,
  checksumBits: 6,
  alphabet: "base62",
});

// ---------- Conventional baseline: query-string encode/decode --------------

function qsEncode(state) {
  const p = new URLSearchParams();
  p.set("theme", state.theme);
  p.set("sort", state.sort);
  p.set("page", String(state.page));
  p.set("compact", state.compact ? "1" : "0");
  return p.toString();
}

function qsDecode(qs) {
  const p = new URLSearchParams(qs);
  return {
    theme: p.get("theme"),
    sort: p.get("sort"),
    page: Number(p.get("page")),
    compact: p.get("compact") === "1",
  };
}

// ---------- Sample states (every state of the 4 active fields, 24,000) -----

const M = 4 * 3 * 1000 * 2; // 24,000
const states = new Array(M);
for (let i = 0; i < M; i++) {
  const theme = THEMES[i % 4];
  const sort = SORTS[Math.floor(i / 4) % 3];
  const page = Math.floor(i / 12) % 1000;
  const compact = COMPACT[Math.floor(i / 12000) % 2];
  states[i] = { theme, sort, page, compact };
}

// ---------- Size measurements ----------------------------------------------

let bpSum = 0,
  bpMin = Infinity,
  bpMax = 0,
  qsSum = 0,
  qsMin = Infinity,
  qsMax = 0;
for (let i = 0; i < M; i++) {
  const bp = codec.pack(states[i]);
  const qs = qsEncode(states[i]);
  bpSum += bp.length;
  qsSum += qs.length;
  if (bp.length > bpMax) bpMax = bp.length;
  if (bp.length < bpMin) bpMin = bp.length;
  if (qs.length > qsMax) qsMax = qs.length;
  if (qs.length < qsMin) qsMin = qs.length;
}

// ---------- Timing helpers --------------------------------------------------

function bench(label, fn, iters) {
  // warmup
  for (let i = 0; i < Math.min(iters, 5000); i++) fn(i % M);
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < iters; i++) acc ^= fn(i % M);
  const t1 = performance.now();
  const ms = t1 - t0;
  const ops = (iters / ms) * 1000;
  const usPerCall = (ms * 1000) / iters;
  return { label, ms, iters, ops, usPerCall, sink: acc };
}

const packBp = (i) => codec.pack(states[i]).length;
const packBp62 = (i) => codecBase62.pack(states[i]).length;
const packQs = (i) => qsEncode(states[i]).length;

const bpCodes = states.map((s) => codec.pack(s));
const bpCodes62 = states.map((s) => codecBase62.pack(s));
const qsCodes = states.map((s) => qsEncode(s));
const unpackBp = (i) => {
  const o = codec.unpack(bpCodes[i]);
  return o.page | 0;
};
const unpackBp62 = (i) => {
  const o = codecBase62.unpack(bpCodes62[i]);
  return o.page | 0;
};
const unpackQs = (i) => {
  const o = qsDecode(qsCodes[i]);
  return o.page | 0;
};

const ITERS = 1_000_000;

const results = [
  bench("pack (base64url)", packBp, ITERS),
  bench("pack (base62)", packBp62, ITERS),
  bench("URLSearchParams.encode", packQs, ITERS),
  bench("unpack (base64url)", unpackBp, ITERS),
  bench("unpack (base62)", unpackBp62, ITERS),
  bench("URLSearchParams.decode", unpackQs, ITERS),
];

// ---------- Format ----------------------------------------------------------

const fmt = (n, digits = 0) =>
  n.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });

console.log("");
console.log("bitpack vs URLSearchParams (README example schema)");
console.log("totalBits =", codec.totalBits, " checksumBits =", codec.checksumBits, " LEN =", codec.LEN, " Node", process.version);
console.log("");

console.log("Code size (chars), over all", fmt(M), "states");
console.log("┌──────────────────────┬──────────┬─────────┬─────────┐");
console.log("│ encoding             │  avg     │   min   │   max   │");
console.log("├──────────────────────┼──────────┼─────────┼─────────┤");
console.log(
  `│ bitpack              │ ${fmt(bpSum / M, 2).padStart(8)} │ ${String(bpMin).padStart(7)} │ ${String(bpMax).padStart(7)} │`,
);
console.log(
  `│ URLSearchParams      │ ${fmt(qsSum / M, 2).padStart(8)} │ ${String(qsMin).padStart(7)} │ ${String(qsMax).padStart(7)} │`,
);
console.log("└──────────────────────┴──────────┴─────────┴─────────┘");
console.log(
  `bitpack is ${(qsSum / bpSum).toFixed(2)}x shorter on average ` +
    `(saves ${fmt((qsSum - bpSum) / M, 2)} chars/state).`,
);
console.log("");

console.log("Throughput,", fmt(ITERS), "iterations each");
console.log("┌─────────────────────────────────────┬─────────────┬──────────────┬──────────────┐");
console.log("│ operation                           │       ms    │     ops/sec  │  µs per call │");
console.log("├─────────────────────────────────────┼─────────────┼──────────────┼──────────────┤");
for (const r of results) {
  console.log(
    `│ ${r.label.padEnd(35)} │ ${fmt(r.ms, 1).padStart(11)} │ ${fmt(r.ops).padStart(12)} │ ${fmt(r.usPerCall, 2).padStart(12)} │`,
  );
}
console.log("└─────────────────────────────────────┴─────────────┴──────────────┴──────────────┘");
console.log("");
