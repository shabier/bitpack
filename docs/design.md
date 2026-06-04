# Design

How bitpack turns app state into a short URL code, and why it works that way.

## The problem

URLs that carry app state get long fast. `?theme=dark&sort=top&page=437&compact=true` is fine in a browser. Outside the browser, it isn't. Share cards truncate it. SMS previews ellipsize. QR codes pay for every character. Add three more options and it stops being shareable.

Plenty of consumer apps fix this by swapping the query string for a short opaque token. The token decodes back to the same state. That's what bitpack does, client-side, with no server.

## How encoding works

`pack(state)` does three things:

1. Every field value becomes its index in the field's domain. Those indices pack LSB-first into one big integer.
2. Multiply that integer by an odd constant K modulo `2^totalBits`. Any odd K is a bijection in mod-2^N arithmetic, so this is a reversible scramble. Adjacent states stop producing adjacent codes.
3. Render the result in base62 (or base64url), left-padded to the fixed length.

`unpack(code)` reverses the steps. Parse to integer, multiply by K's modular inverse, split the bits back into field values.

The scramble isn't a cipher. It's a cosmetic permutation. Anyone with the schema can compute K and reverse it. That's fine here. The schema ships in your bundle, so there's nothing to hide.

## Why bit-budgeted

An earlier draft computed K from `M = product of domain_sizes`. Tightest possible code length, and useless. The moment any enum gained a value, M changed, K changed, every old URL decoded to garbage. Bookmark a link, ship a feature, link breaks.

The fix is to stop tying M to the schema at all. Fix it to `2^totalBits`. Now K depends only on `totalBits`. You pick `totalBits` once, never change it. K stays stable forever.

Each field gets a fixed-width slice. New fields are carved from a `_reserved` headroom area that starts large. The bit positions of every shipped field stay where you put them.

That's the property that makes old codes survive. When you add a field later, it occupies bits that used to belong to `_reserved`. Old codes wrote zeros to those bits. Decode an old code under the new schema, and the new field reads zero, which decodes to `values[0]` of its domain. No version registry. No migration code path.

## Migration rules

The bit-budget trick only works if a few things stay frozen:

1. `totalBits` and `checksumBits` never change after you ship.
2. A field's `bits` never changes.
3. Fields never get reordered.
4. Enum `values[]` only ever gets appended to. Old codes store the index, not the value name. Reorder the array and you silently relabel every old code.
5. When you add a new field, `values[0]` is what older links (the ones that didn't have the field) will decode to. Pick accordingly. List `["matte", "gloss"]` and old links read as matte. List `["gloss", "matte"]` and they read as gloss.
6. New fields come from `_reserved`. That's the only way to grow without disturbing positions.

## Widening an existing field

Rules 2 and 4 forbid the obvious fix for "I need `page` to accept more values." You can't change `bits`, and you can't reorder the enum. Instead, you add a parallel field plus a version flag.

To go from `page: 0..999` to `page: 0..9999`:

```ts
// both carved from _reserved:
{ key: "pageVersion", bits: 1, values: [false, true] },
{ key: "page2",       bits: 14, min: 0, max: 9999 },

// on decode:
const page = state.pageVersion ? state.page2 : state.page;
```

Old links default `pageVersion` to `false` (because of the `values[0]` rule) and read the legacy `page`. New clients flip the flag and read `page2`.

Two shortcuts to avoid. `state.page2 || state.page` looks tempting but breaks the moment the user picks page 0. `0` is falsy, the OR falls through, you get the wrong number. `state.page2 ?? state.page` doesn't help either. The codec writes a defined value for every active field, so `page2` is always a number, never `null` or `undefined`. The "did the old client set this?" question needs a dedicated bit, not an operator.

## Decode integrity

`unpack(code)` runs five rejection layers in order. Each catches a different kind of bad code, rejecting faster than the next.

1. **Length.** Wrong character count, throw. Catches truncation.
2. **Character set.** Anything outside the alphabet, throw. Catches URL-escape mistakes.
3. **Integer range.** Decoded integer `>= 2^totalBits`, throw. This is free when `totalBits < LEN * bits_per_char`. At the recommended `totalBits=58`, base64url rejects about 75% of random codes here, base62 about 66%.
4. **Checksum.** The top `checksumBits` of the encoded integer hold a hash of the payload (Murmur3-style finalizer, three rounds of xor-shift + multiplicative mix). On decode, recompute and compare. Default 6 bits gives ~1.6% theoretical false-accept at the checksum step alone.
5. **Per-field domain.** Each active field's decoded index has to be within its declared domain. An enum with 5 values in 3 bits has 3 invalid indices; they throw here. `_reserved` bits absorb anything.

You end up with a realistic accept rate under 1% for random tampering on a typical schema. Single-character URL flips measure around 0.8% accept in the test suite.

The checksum is error detection, not authentication. The hash is non-secret. Anyone with the schema can compute a valid checksum for any state. It catches accidental corruption: typos, transmission errors, truncated URLs. It doesn't catch deliberate forgery.

If you need forgery resistance, sign the code with a server-side HMAC. If you need state secrecy from anyone who reads your bundle, the multiplicative scramble would have to become a small keyed Feistel cipher. Both need a server-side secret. Both are out of scope here.

## Alphabets

Two are supported.

| Alphabet | Characters | Bits/char | LEN at totalBits=58 |
|---|---|---|---|
| base64url (default) | `A-Z a-z 0-9 - _` | 6.00 | 10 |
| base62 | `A-Z a-z 0-9` | 5.95 | 10 |

base62 drops `-` and `_` for codes that look cleaner in URLs. Same length at the recommended config. The range guard is a bit weaker (66% vs 75% rejection of random codes), and decode is about 30% slower in absolute terms (0.7 µs vs 0.5 µs per call). Both still sub-microsecond. You won't feel either.

base64url remains the codec default. If you want the cleaner look, opt in with `{ alphabet: "base62" }`.

## What bitpack doesn't do

- **Schema versioning.** No version field. Schema changes are bounded by the rules above. If you need a wholesale layout change, you bump `totalBits` (which changes LEN), ship both codecs side-by-side, and let old URLs age out.
- **Free-text fields.** Every field needs a known set of values or a numeric range. Search queries, free-form filters, arbitrary timestamps. None of those fit. Use `URLSearchParams` instead.
- **Cryptographic guarantees.** No secrecy, no forgery resistance, no replay protection. bitpack is a codec, not a security primitive.
- **Cross-team coordination.** The schema is the contract. Fine when both ends are your own code. Less fine when a third party has to construct or parse URLs independently.

## Where this could go

A few extensions that aren't in the codec today but would fit cleanly:

- **Keyed Feistel scramble.** A small keyed Feistel network in place of the multiplicative scramble would give you unguessability: without the key, you can't reverse a code. Cost: a key parameter, a slightly bigger codec. Not done because the client-side use case has no good place to put the key.
- **HMAC checksum.** Truncated HMAC keyed by a server secret would give forgery resistance. Same problem: nowhere to put the key client-side.
- **Type inference from the schema.** Right now `pack()` takes `Record<string, unknown>`. A const-asserted schema with type-level inference (zod-style) would give you compile-time field unions at the call site. Clean extension; not in scope yet.
- **Smaller alphabets.** Crockford base32 (no I/L/O/U, case-insensitive) trades two characters of length for printability and voice-friendliness. Opt-in via the same `alphabet:` extension if you need it.

## What it optimizes for

bitpack is small. One TypeScript file, no runtime dependencies, about 4 KB gzipped. It fits the corner of the design space where:

- The state is small and bounded.
- The code has to travel through hostile channels (DMs, share cards, QR, SMS) and stay readable.
- The schema will grow over the product's life, but maintaining a version registry is more machinery than you want to carry.
- You don't need cryptographic guarantees, just integrity against typos and transmission errors.

If any of those don't hold, bitpack is the wrong tool. See the README's Limitations section for the fit cases.
