# What didn't work

Dead ends from building bitpack, roughly in the order they cost me time. The point is to save the next person (or future me) from walking into the same wall.

## Linear congruential generator for sampling

I needed to validate the codec across a state space too big to enumerate exhaustively. The plan was to sample 20,000 distinct integers across the value space and verify they all round-trip. First attempt was a classic LCG: `x = (x * 1103515245n + 12345n) % M`.

Those constants come from glibc's `rand()`, which is tuned for `mod 2^31`. Over an M near 2.4 × 10^10, the LCG's effective period collapses. The orbit revisits values within 20,000 steps. The test's inner uniqueness assertion tripped on the sample generator before the codec ever got involved. I spent half an hour suspecting the codec before reading the error carefully.

The fix is a coprime-stride walk. `x_{i+1} = (x_i + STEP) % M` where `gcd(STEP, M) = 1`. Because the step is coprime with the modulus, the orbit visits N distinct residues mod M before any repeat. STEP is `7 * 11 * 13 * 17 * 19 * 23 = 7,436,429`. All those primes are absent from M's factorization (`2^6 * 3 * 5^3 * 101 * 9901`), guaranteed coprime. The test passes deterministically now. An inner-loop assertion checks that sample inputs are themselves unique, so if M ever gains a factor that overlaps with STEP, the test fails loudly instead of silently becoming a weaker test.

What I'd keep in mind: a randomness primitive that "works in practice" for small inputs can collapse silently on bigger ones. If your test depends on distinctness, assert it explicitly. Don't rely on it as a side effect.

## `totalBits` as a multiple of 6

The first version of the bit-budgeted codec required `totalBits` to be a multiple of 6, because LEN was `totalBits / 6` exactly. Clean math. Codes always pack the full bit budget.

It silently traded away the integer-range guard. The earlier draft of the codec had `M < 64^LEN`, so any decoded integer `>= M` would throw. That caught tampered codes like `?c=___` that were in the URL-character range but outside the schema's value range. With `totalBits` constrained to multiples of 6, `code_space = 2^totalBits = 64^LEN = value_space` exactly. Every alphabet-valid string decoded to some in-range integer. The only remaining defense was per-field domain checks. Those can miss when a tampered code happens to land on all-valid enum indices.

For URLs that get bookmarked and shared for months, this was the worst possible failure mode. A typo'd or tampered URL silently decodes to a plausible-but-wrong configuration. The user can't tell the difference.

The fix is to drop the constraint. `LEN = ceil(totalBits / 6)`, so picking `totalBits < LEN * 6` reintroduces the surplus. At `totalBits=58`, LEN=10, code space is `64^10 = 2^60`, valid space is `2^58`. 75% of random codes fail the range guard before any other check runs. Combined with the checksum added in the same pass, the realistic accept rate is under 1%.

What I'd keep in mind: "clean math" is suspect when it removes a defense by accident. The earlier codec's 75% rejection rate wasn't a theoretical property. It was the integrity stack's first layer. Removing it for symmetry was a regression hidden inside a refactor.

## Fibonacci hash as the checksum

The first checksum used a Fibonacci hash: `(payload * golden_ratio_integer) >> (64 - checksumBits)`. Simple, fast, well-known in the literature for general-purpose hashing.

Measured single-character URL-tamper accept rate was 11.7%, against a theoretical baseline of about 1.6% for a 6-bit checksum. The mismatch said the hash was leaking something. The diagnosis I wrote at the time was hand-wavy ("top bits insensitive to low-bit perturbations"); the more precise version is that multiplicative hashes can have fine high-bit distribution and still fail avalanche for any specific truncation window. The Fibonacci hash's output window for 6 bits happened to be poorly mixed.

The fix is a Murmur3-style finalizer: three rounds of xor-shift plus multiplicative mix. Proper avalanche. A single input-bit flip propagates to roughly half the output bits. Measured single-char tamper accept rate dropped to about 0.8%, below the 1/64 theoretical baseline. (The codec also rejects out-of-domain enum indices, which catches some of the tampers the checksum lets through.)

What I'd keep in mind: measure-swap-remeasure is the loop for hashes. The post-hoc explanation of why a hash is bad is often wrong. Trust the accept rate, not the theory. The first explanation I wrote for this fix was off; the swap worked anyway, because the swap was driven by the measurement.

## `state.page2 || state.page` as the widen-field recipe

The original recipe was: add a `page2` field carved from `_reserved`, and on decode use `state.page2 || state.page` so old links fall back to the legacy field.

An external reviewer caught that `||` falls through on `page2 === 0`, which is a valid value the user might pick for a min-0 field. They proposed `??` as the fix. The catch was right; the fix wasn't.

`??` doesn't help because the codec writes a defined value for every active field on decode. `page2` is always a number, often 0, never `null` or `undefined`. The "prefer `??` over `||`" rule assumes a nullable left side. For an old link decoded under the new schema: `page = 437` (the legacy value), `page2 = 0` (carved bits were zero). Then:

- `page2 || page` becomes `0 || 437` becomes `437` (the real page).
- `page2 ?? page` becomes `0 ?? 437` becomes `0` (silently wrong).

Switching to `??` would have broken every old link.

What `||` actually relied on was an unstated convention: new clients writing `page2` had to leave `page` at 0. A misbehaving client writing `page=437, page2=0` returns 437 when the user wanted 0. The reviewer's instinct that the recipe was brittle was correct. Both operators were the wrong place to fix it.

The fix is a version-flag pattern. Carve a 1-bit `pageVersion` flag from `_reserved` alongside `page2`:

```ts
{ key: "pageVersion", bits: 1, values: [false, true] },
{ key: "page2",       bits: 14, min: 0, max: 9999 },

// on decode:
const page = state.pageVersion ? state.page2 : state.page;
```

Old links default `pageVersion` to `false` (the values[0] default rule) and read `page`. New clients flip the flag and read `page2`. No edge cases, no client discipline. Costs one bit out of `_reserved`.

What I'd keep in mind: operator shortcuts that work via client-side convention are foot-guns even when they pass tests. "Did the old client set this?" is a question that needs a dedicated bit, not a sentinel value or a nullable check. The codec's "every active field is always defined" guarantee, which is useful elsewhere, makes the standard JS `??` idiom actively wrong here.

## Reserving explicit version bits up front

I considered reserving 2-3 bits at the top of every schema as an explicit version field. Bump on any incompatible change. Pros: explicit, decoder branches cleanly on version. Cons: permanent overhead, awkward when the schema doesn't actually need versioning.

I didn't ship it because LEN already serves as a version signal across generations. Different `totalBits` means different code length, which is self-identifying. The one case it doesn't cover is *same-LEN incompatible layout*: being forced to widen a field while keeping LEN=10. The version-flag-per-widened-field pattern handles that case at the cost of 1 bit, and only when widening actually happens. The math doesn't favor reserving up-front for a hypothetical use.

What I'd keep in mind: a pre-emptive complexity tax is rarely worth it for the case where the alternative is "do the work only when the problem actually shows up." The cost of building the version-flag pattern when widening became real was lower than the cost of carrying 2-3 unused bits forever.

## Patterns worth carrying forward

A few patterns from all of the above, expressed once:

- **An exhaustive bijection test, when the state space allows it, is the make-or-break first test.** If it fails, every other test is moot. The 24,000-state primary schema was small enough that "encode every state, assert M unique codes" was tractable. That should be the default whenever feasible.
- **Committed `{state -> code}` fixtures are the cheapest canary against accidental refactor drift.** Six examples catch a scramble-constant change, a packing-order change, or an alphabet change before any subtler test does.
- **The decode integrity stack is layered.** Length, charset, range, checksum, domain. Each catches a different class of corruption, rejecting faster than the next. Removing any layer is a real loss even if "the others would catch it."
- **A schema-evolution story is not optional for share-by-URL.** Whoever ships shareable URLs is going to want to add an option later. The day-one design has to be the one that survives that.
- **Index 0 of any enum is the value older links decode to (because they were written before that field existed).** List values accordingly. Reordering or renaming enum values is the silent-wrong-state foot-gun.
- **A non-cryptographic checksum is enough for accidental corruption.** It's not enough for adversarial tampering. The distinction matters even when no one is attacking you, because the framing leaks into how the team thinks about codes.
- **"Use `??` instead of `||`" is good JS advice that doesn't apply when the left side is never `null`/`undefined`.** In this codec, decoded fields are always defined. `??` would never fall through. When the question is "did the old client set this?", the answer needs a dedicated bit, not an operator.
