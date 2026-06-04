# Benchmarks

What was measured, how, and where bitpack sits versus `URLSearchParams` on the same state.

## Setup

All numbers come from the recommended config: `totalBits: 58`, `checksumBits: 6`, and the four-field example schema from the README. Node 22, 1,000,000 iterations per operation, 5,000-iteration warmup before each measurement. The whole bench lives in `bench.mjs` at the repo root; it rebuilds the web bundle and runs end-to-end, so the numbers reflect the actual shipping code.

Bench measures three things:

- **Code length.** Encode every state of the example schema, record min/max/avg character count.
- **Throughput.** Time pack and unpack loops over the full state space, report ops/sec and µs per call.
- **Tampering rejection.** Take a known-good code, mutate every character to every other valid alphabet character, count how many tampered codes pass decode.

## Code size

Same four-field state (`theme`, `sort`, `page`, `compact`), encoded both ways, across all 24,000 distinct states:

| encoding | avg chars | min | max |
|---|---|---|---|
| bitpack (recommended config) | 10.00 | 10 | 10 |
| `URLSearchParams` | 37.64 | 34 | 39 |

bitpack codes are 3.76× shorter on average, and constant-width by construction. `URLSearchParams` varies by 5 chars because the field labels (`theme`, `sort`, `page`, `compact`) and the value strings have different lengths.

## Throughput

1,000,000 iterations per operation, Node 22:

| operation | ms | ops/sec | µs per call |
|---|---|---|---|
| `pack` (base64url) | 488 | 2,047,000 | 0.49 |
| `pack` (base62) | 507 | 1,973,000 | 0.51 |
| `URLSearchParams.encode` | 193 | 5,176,000 | 0.19 |
| `unpack` (base64url) | 536 | 1,865,000 | 0.54 |
| `unpack` (base62) | 696 | 1,438,000 | 0.70 |
| `URLSearchParams.decode` | 211 | 4,738,000 | 0.21 |

Both bitpack and `URLSearchParams` run in sub-microsecond per call. `URLSearchParams` is a few times faster in raw throughput. You won't notice the difference in any UI code path.

base62 unpack is about 30% slower than base64url in this micro-bench because the base conversion uses BigInt multiply/divide instead of bit shift/mask. Pack is within noise. For a UI that produces a code per user interaction, that's a 0.16 µs gap per call. Not measurable in real workloads.

## Range-guard rejection

The decode integrity stack starts by rejecting decoded integers that exceed `2^totalBits`. This is free when the alphabet's code space is larger than the valid value space. At `totalBits = 58`, LEN = 10:

| Alphabet | Code space | Valid space | Rejected |
|---|---|---|---|
| base64url | `64^10 = 2^60` | `2^58` | 75.0% |
| base62 | `62^10 ≈ 8.4 × 10^17` | `2^58 ≈ 2.9 × 10^17` | 65.7% |

Each row shows the fraction of random alphabet-valid strings that fail the range guard before any other check runs. base64url's number is exact (valid space is exactly 1/4 of code space). base62's is approximate but stable.

## Tampering rejection

Single-character tampering of a known-good code, all character substitutions enumerated:

| Configuration | Mutations tested | Accepted | Rate |
|---|---|---|---|
| base64url, `checksumBits: 6` | 1,890 (per starting state) | ~15 | ~0.8% |
| base62, `checksumBits: 6` | 1,830 (per starting state) | ~50 | <3% |
| base64url, across 160 starting states | 50,400 | 413 | 0.8% measured |

The single-state tests live in `dev/bitpack.test.ts`. The multi-state aggregate came from an ad-hoc run during development. The theoretical baseline for a 6-bit checksum alone is 1/64 ≈ 1.6%. The realistic rate is lower because the codec also rejects out-of-domain enum/integer indices and codes outside `2^totalBits`.

You can tune `checksumBits` for tighter or looser rejection, at the cost of payload bits:

| `checksumBits` | Theoretical false-accept (checksum only) | Cost vs default |
|---|---|---|
| 6 (default) | ~1.6% | baseline |
| 8 | ~0.4% | -2 payload bits (=> 2^48 fewer expressible states) |
| 12 | ~0.024% | -6 payload bits |

For typical share-by-URL use, 6 is fine. Bump it if the residual matters to you.

## How to reproduce

From a clone of the repo:

```sh
make bench
```

(Or `bun bench.mjs` if you've already built `dev/demo/bitpack.js`.)

`bench.mjs` prints the size table, throughput table, and per-operation timings. Numbers will vary with your machine. The ratios between bitpack and `URLSearchParams`, and between base64url and base62, stay stable.

The tampering rejection test is in `dev/bitpack.test.ts` (`describe("createCodec: tampering rejection", ...)` and the base62 equivalent). `make test` runs them along with the rest of the suite.

## What isn't benchmarked

- **Browser performance.** All numbers are Node 22. V8, JavaScriptCore, and SpiderMonkey should perform similarly because the codec is BigInt arithmetic with no DOM or platform-specific calls. Per-browser timings haven't been measured. If you care, run the demo (`make serve`) with devtools' Performance tab.
- **Cold-start cost.** The warmup masks JIT cost. For one-shot use (pack once on page load), the first call may be slower; subsequent calls hit the warm path.
- **Memory.** bitpack allocates a few BigInts per call. No persistent state, no caches. Memory pressure is negligible.
- **Larger schemas.** All numbers use the four-field example. A schema with more fields packs the same `totalBits`, so per-call time stays roughly flat. The work is dominated by the BigInt multiply, not by field count.

## Caveats

The bench file is a tool, not a precision instrument. Run it a few times if the difference between two configurations matters. Absolute timings drift by about 5% between runs depending on what else the machine is doing. Relative comparisons stay stable across runs.
