# Story

How bitpack got to its current shape.

## The starting point

bitpack started as a hypothesis: a fixed-schema set of query params can be encoded into a short, opaque, fully reversible, serverless share code, with no backend and no lookup table. Four properties had to hold:

1. **Bijection.** Every state maps to exactly one code; no collisions.
2. **Short.** Fixed length, `ceil(log2(M) / 6)` characters for base64url.
3. **Opaque.** Adjacent states don't produce adjacent codes.
4. **Stateless.** The schema (shipped in the bundle) is the only shared artifact.

A reference implementation came with the hypothesis: vanilla JS, BigInt, zero dependencies. The job was to port it to TypeScript, validate empirically, and prove or disprove the four properties.

## What I built first

The port was about 200 lines of TypeScript. The structure:

```
M   = product of domain sizes
LEN = smallest n such that 64^n >= M
pack:   state -> indices -> mixed-radix int x -> scramble y = (x * K) mod M -> base64url
unpack: code -> y -> x = (y * K_inv) mod M -> field values
```

I derived K from the golden-ratio integer scaled to M, then walked it forward until coprime with M. The modular inverse came from a one-shot extended Euclidean. All BigInt, no floating point.

The test harness enumerated all 24,000 states of the example schema (`theme/sort/page/compact`), encoded each, asserted the set of codes had exactly 24,000 unique entries, and round-tripped every one. Plus the opacity, URL-safety, determinism, stability, and robust-decode checks. The full eight criteria passed.

I called it validated and moved on. That was a mistake.

## What I realized I'd built wrong

The codec worked. It was also useless for the actual use case.

Anyone who ships shareable URLs is going to want to add a new option later. The first version made K a function of M (the product of all domain sizes). The moment any enum gained a value, M changed, K changed, every previously-shipped code decoded to garbage. For a "share this view" feature, that means every old link in a DM, every bookmark, every share card becomes a broken link the day you ship the new option.

The fix is to change what M is. Stop tying it to the product of domain sizes. Fix it to `2^totalBits`. K becomes any odd number coprime with that (trivially: any odd number). K is now derived from `totalBits` alone, so it stays constant across schema changes.

Each field gets a fixed-width bit slice instead of a mixed-radix slot. New fields get carved from a `_reserved` headroom field. The bit layout of any single field never changes once URLs have shipped.

That's the property that lets old codes survive schema evolution: a new field's bits were zero in the old code (because the old code wrote zeros to the reserved region), so decoding the old code under the new schema reads zeros for the new field and resolves to `values[0]` of its domain. No special-case logic. Just arithmetic.

## What external review caught

The bit-budgeted codec landed cleanly: tests passed, the migration story checked out. Then external review caught the first real bug.

The bug: I'd required `totalBits` to be a multiple of 6, which made `code_space = 2^totalBits = 64^LEN = value_space` exactly. The earlier integer-range guard (decoded integer >= M throws) was traded away for nothing. A tampered or typo'd URL could silently decode to a plausible-but-wrong configuration. That's the worst failure mode for share-by-URL.

Three things fixed in one pass:

1. **Drop the multiple-of-6 constraint.** Pick `totalBits < LEN * 6` to reintroduce the surplus. The integer-range guard works again, rejecting about 75% of random codes before any other check runs.
2. **Add a checksum.** Top bits of the encoded integer hold a hash of the payload. First try used a Fibonacci hash; measured 11.7% accept on single-char tampers, way above the 1.6% baseline. Swapped to a Murmur3-style finalizer with proper avalanche; dropped to 0.8%.
3. **Make the legacy-default rule explicit.** When a new field is carved from `_reserved`, `values[0]` is what older links will decode to. Choose accordingly.

A second review pass caught the framing. The checksum is *error detection, not a MAC*. Anyone with the schema can compute a valid checksum for any state. It catches accidental corruption (typos, transmission errors) and not deliberate forgery. The framing matters even when nobody is attacking you, because it leaks into how the team thinks about codes.

A third review caught a foot-gun in the widen-field recipe. The original "add `page2` field, read with `state.page2 || state.page`" recipe was brittle on `page === 0`, and the suggested `??` fix would have broken old links (because the codec writes defined values for every active field, so `??` never falls through). The fix is a 1-bit version flag carved alongside the new field. The README now recommends that pattern explicitly. [what-didnt-work.md](what-didnt-work.md) has the full walk-through.

## Where it landed

Today bitpack is one TypeScript file, no runtime dependencies, about 4 KB gzipped. The recommended config is 10 characters per code, using the base62 alphabet (`A-Z a-z 0-9`, no `-` or `_`), with a 6-bit checksum. You get:

- Codes are 10 characters, always.
- Capacity per schema generation: about 4.5 quadrillion distinct states.
- About 99% of corrupted or tampered codes get rejected on decode.
- Sub-microsecond pack and unpack (1.4 to 2 million ops/sec on Node 22).
- About 3.7× shorter than the equivalent query string.

The bit-sizing helper `bitsFor(currentValues, headroom)` makes picking field widths explicit. A browser demo wires the codec to a form and `?c=…` query param so you can watch the round-trip live.

The test suite is 42 tests. The README example state encodes to `A5iT1NGqsJ`. That code is pinned in a fixture, so any change to the codec that would alter the README example fails three specific tests with a diff pointing at exactly what drifted.

## What I'd do next time

Three patterns from this project I'd carry forward into anything similar:

- **A schema-evolution story is not optional for share-by-URL.** The first version of the codec was elegant and useless. Whoever ships shareable URLs is going to want to add an option later. The day-one design has to be the one that survives that.
- **The first post-hoc explanation of why something broke is often wrong.** Measure-swap-remeasure is the loop. The Fibonacci-to-Murmur fix was driven by the measurement; the explanation I wrote at the time was off, and the fix worked anyway.
- **External eyes catch framing drift the author can't see.** "We have a checksum, it catches tampering" reads correctly to the author and reads as tamper-proofing to a stranger. The doc is the interface; the doc has to lead with the right framing.

The codec-side patterns (bijection-as-first-test, committed fixtures, layered integrity) live in [what-didnt-work.md](what-didnt-work.md), where they fit the register better.

## What I wouldn't change

The bit-budgeted pivot was the right call. So was keeping a multiplicative scramble instead of a keyed Feistel: the client-side use case has no good place for a key, so unguessability isn't on the table either way. So was keeping the library as a single file. Copy `bitpack.ts` into your project, and you're done. No npm publish overhead, no transitive dependencies, no maintenance surface.

The codec does what the original brief promised, plus a few things it didn't (schema evolution, an integrity stack, a `bitsFor` helper, two alphabets). It's small enough to read in an afternoon and short enough to vendor without ceremony.
