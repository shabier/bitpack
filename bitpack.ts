// bitpack: short, opaque, reversible serverless share codes from a fixed schema.
// Zero runtime deps. Runs in browsers (ESM) and Node >= 20.

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const ALPHA_INDEX: Record<string, number> = (() => {
  const m: Record<string, number> = {};
  for (let i = 0; i < ALPHABET.length; i++) m[ALPHABET[i]] = i;
  return m;
})();

export type AlphabetName = "base64url" | "base62";

const ALPHABETS: Record<AlphabetName, string> = {
  base64url: ALPHABET,
  base62:
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
};

const ALPHABET_INDEXES: Record<AlphabetName, Record<string, number>> = {
  base64url: ALPHA_INDEX,
  base62: indexAlphabet(ALPHABETS.base62),
};

const ALPHABET_REGEXES: Record<AlphabetName, RegExp> = {
  base64url: /^[A-Za-z0-9_-]+$/,
  base62: /^[A-Za-z0-9]+$/,
};

function indexAlphabet(s: string): Record<string, number> {
  const m: Record<string, number> = {};
  for (let i = 0; i < s.length; i++) m[s[i]] = i;
  return m;
}

/**
 * Compute the `bits` value for a schema field that needs to fit
 * `currentValues` distinct values now, optionally with room for `headroom`
 * more added later. Returns ceil(log2(currentValues + headroom)), with a
 * floor of 1 (a single-value field still gets 1 bit).
 *
 * Headroom counts in slots, not bits: bitsFor(4, 4) means "4 current
 * values plus room for 4 more = 8 slots = 3 bits."
 *
 * Examples:
 *   bitsFor(2)        // 1  -- exactly fits a boolean
 *   bitsFor(4)        // 2  -- exactly fits 4 values
 *   bitsFor(4, 4)     // 3  -- 4 values plus 4 future slots
 *   bitsFor(1000)     // 10 -- exactly fits 1000 (next power of two is 1024)
 *   bitsFor(5, 3)     // 3  -- 5 values plus 3 future slots = 8 total
 */
export function bitsFor(currentValues: number, headroom = 0): number {
  if (!Number.isInteger(currentValues) || currentValues < 1) {
    throw new Error(
      `bitsFor: currentValues must be a positive integer (got ${currentValues})`,
    );
  }
  if (!Number.isInteger(headroom) || headroom < 0) {
    throw new Error(
      `bitsFor: headroom must be a non-negative integer (got ${headroom})`,
    );
  }
  const total = currentValues + headroom;
  if (total < 2) return 1; // a single-slot field still needs 1 bit
  // ceil(log2(total)) without Math.log2 (avoids floating-point off-by-one
  // at boundaries like log2(8) = 2.9999999... in some engines).
  let bits = 0;
  let n = total - 1;
  while (n > 0) {
    bits++;
    n >>>= 1;
  }
  return bits;
}

export type State = Record<string, unknown>;

function modInverse(a: bigint, m: bigint): bigint {
  let [oldR, r] = [((a % m) + m) % m, m];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) throw new Error("modular inverse does not exist");
  return ((oldS % m) + m) % m;
}

// Base-N conversion. Uses BigInt multiply/divide so any base works, about
// 1.5x slower than a bit-shift path would be, still sub-microsecond per
// call at typical configurations.
function intToBaseN(y: bigint, len: number, alphabet: string): string {
  const base = BigInt(alphabet.length);
  const out = new Array<string>(len);
  let v = y;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = alphabet[Number(v % base)];
    v = v / base;
  }
  if (v !== 0n) throw new Error("integer exceeds code capacity");
  return out.join("");
}

function baseNToInt(
  s: string,
  alphabet: string,
  indexMap: Record<string, number>,
): bigint {
  const base = BigInt(alphabet.length);
  let v = 0n;
  for (let i = 0; i < s.length; i++) {
    const idx = indexMap[s[i]];
    if (idx === undefined) throw new Error(`invalid character: ${s[i]}`);
    v = v * base + BigInt(idx);
  }
  return v;
}

// Smallest LEN such that alphabet.length ** LEN >= 2 ** totalBits.
function lenForBitsAlphabet(totalBits: number, alphabetLen: number): number {
  if (totalBits <= 0) return 1;
  const target = 1n << BigInt(totalBits);
  const base = BigInt(alphabetLen);
  let len = 1;
  let cap = base;
  while (cap < target) {
    len++;
    cap *= base;
  }
  return len;
}

// ---------------------------------------------------------------------------
// createCodec builds a codec for a schema that may need to evolve over time.
//
// `totalBits` is fixed up front; LEN = ceil(totalBits / 6) chars for
// base64url, or the equivalent for the chosen alphabet. Choosing totalBits
// strictly less than LEN * 6 gets you a free integer-range rejection filter
// on decode. With totalBits=58 and LEN=10 on base64url, about three quarters
// of random 10-char strings are rejected before any other check runs.
//
// Schema bits sum to (totalBits - checksumBits). The top `checksumBits` of
// the encoded integer hold a hash of the payload bits, verified on decode
// so corrupted or tampered URLs throw instead of silently resolving to a
// plausible-but-wrong state. Default checksumBits=6 gives about 1.6%
// false-accept on random tampering at the checksum step alone; combined
// with the range guard and the per-field domain checks the realistic
// accept rate is well under 1%.
//
// The scramble constant K is derived from `totalBits` only, not from the
// schema or `checksumBits`. That's the property that makes old codes keep
// decoding cleanly under a newer schema: a newly-carved field's bits were
// zero in the old code, so they decode to the first value of the new
// field's domain.
//
// Migration invariants. These replace what a version registry would do.
// Break any of them and old URLs silently decode wrong, with no error.
//
//   1. Never change totalBits or checksumBits.
//   2. Never resize a field's `bits`.
//   3. Never reorder fields.
//   4. Within an enum, only append to `values[]` (existing indices stable).
//   5. New fields' `values[0]` must be the desired legacy default. Old
//      codes always decode that field to index 0, so order accordingly.
//   6. Add new fields by carving bits from `_reserved`.
//
// Decode throws on: wrong length, characters outside the chosen alphabet,
// integer >= 2^totalBits, checksum mismatch, or any active field decoding
// to an out-of-domain index. Bits inside a `_reserved` field absorb any
// pattern silently; that's what the growth pool is for.
//
// The checksum is error detection, not a MAC. It catches accidental
// corruption (typos, truncation, transmission flips, mass random URL
// probes) and provides no protection against deliberate forgery, because
// the hash is non-secret. If a code needs to be unforgeable or unguessable,
// swap the checksum for a truncated keyed HMAC, the scramble for a small
// keyed Feistel, or both. Both require a server-side secret and are out
// of scope for purely client-side use.
// ---------------------------------------------------------------------------

export type EnumField<V = unknown> = {
  readonly key: string;
  readonly bits: number;
  readonly values: readonly V[];
};

export type IntField = {
  readonly key: string;
  readonly bits: number;
  readonly min: number;
  readonly max: number;
};

export type ReservedField = {
  readonly key: string;
  readonly bits: number;
  readonly reserved: true;
};

export type Field = EnumField | IntField | ReservedField;
export type Schema = readonly Field[];

export interface CodecConfig {
  readonly schema: Schema;
  readonly totalBits: number;
  // Bits at the top of the encoded integer reserved for an integrity check
  // over the payload bits. Default 6 (~1.6% false-accept on random tampering).
  // Set to 0 to disable entirely (not recommended for shared URLs).
  readonly checksumBits?: number;
  // The character set used to render the encoded integer. "base64url"
  // (default) uses A-Za-z0-9-_. "base62" drops `-` and `_` for a cleaner
  // look at the cost of a slightly weaker range guard (~66% of random
  // codes rejected vs ~75% for base64url at totalBits=58, LEN=10). Both
  // alphabets pack the same totalBits into the same number of characters
  // at the recommended config.
  readonly alphabet?: AlphabetName;
}

export interface Codec<S extends State = State> {
  readonly totalBits: number;
  readonly checksumBits: number;
  readonly schemaBits: number;
  readonly LEN: number;
  readonly capacity: bigint;     // 2^totalBits (valid encoded-integer range)
  readonly codeCapacity: bigint; // alphabet.length ^ LEN (raw string space)
  readonly alphabet: AlphabetName;
  readonly K: bigint;
  pack(state: S): string;
  unpack(code: string): S;
}

function isReservedField(f: Field): f is ReservedField {
  return (f as ReservedField).reserved === true;
}

function isEnumField(f: Field): f is EnumField {
  return !isReservedField(f) && (f as EnumField).values !== undefined;
}

// Deterministic odd K derived from the golden-ratio constant, sized to
// totalBits. Odd means coprime with 2^totalBits, which means multiplication
// is a permutation. This is a linear permutation, not a cipher: bit 0 of
// the input is preserved exactly, low bits mix poorly, and the scramble
// buys cosmetic non-sequentiality rather than unguessability. The
// checksum is what catches tampering.
function chooseFixedOddK(totalBits: number): bigint {
  const PHI64 = 11400714819323198485n;
  let K: bigint;
  if (totalBits >= 64) {
    K = PHI64 << BigInt(totalBits - 64);
  } else {
    K = PHI64 >> BigInt(64 - totalBits);
  }
  const mask = (1n << BigInt(totalBits)) - 1n;
  K = (K & mask) | 1n;
  if (K < 3n) K = 3n;
  return K;
}

// Murmur3-style finalizer, truncated to checksumBits. Three rounds of
// xor-shift plus multiplicative mix give proper avalanche: a single
// input-bit flip propagates to about half the output bits, so the
// truncation to 6 bits stays close to the 1/64 theoretical baseline.
// A simpler multiplicative hash (e.g. Fibonacci, `payload * phi >> N`)
// is tempting and faster but has poor avalanche to a small truncation
// window: measured 11.7% single-char-tamper accept rate vs ~0.8% for
// this finalizer on the same test.
function checksumOf(payload: bigint, checksumBits: number): bigint {
  if (checksumBits === 0) return 0n;
  const LOW64 = (1n << 64n) - 1n;
  let h = payload & LOW64;
  h ^= h >> 33n;
  h = (h * 0xff51afd7ed558ccdn) & LOW64;
  h ^= h >> 33n;
  h = (h * 0xc4ceb9fe1a85ec53n) & LOW64;
  h ^= h >> 33n;
  return h & ((1n << BigInt(checksumBits)) - 1n);
}

export function createCodec<S extends State = State>(
  config: CodecConfig,
): Codec<S> {
  const {
    schema,
    totalBits,
    checksumBits = 6,
    alphabet: alphabetName = "base64url",
  } = config;

  if (!Number.isInteger(totalBits) || totalBits <= 0) {
    throw new Error(`totalBits must be a positive integer (got ${totalBits})`);
  }
  if (!Number.isInteger(checksumBits) || checksumBits < 0 || checksumBits >= totalBits) {
    throw new Error(
      `checksumBits must be in [0, totalBits) (got ${checksumBits} of ${totalBits})`,
    );
  }
  const alphabetChars = ALPHABETS[alphabetName];
  if (!alphabetChars) {
    throw new Error(
      `unknown alphabet "${alphabetName}" (expected "base64url" or "base62")`,
    );
  }
  const alphabetIndex = ALPHABET_INDEXES[alphabetName];
  const alphabetRegex = ALPHABET_REGEXES[alphabetName];
  if (!Array.isArray(schema) || schema.length === 0) {
    throw new Error("schema must be a non-empty array");
  }

  const schemaBits = totalBits - checksumBits;

  const seen = new Set<string>();
  let sum = 0;
  for (const f of schema) {
    if (!f || typeof f.key !== "string" || f.key.length === 0) {
      throw new Error("each field needs a non-empty string key");
    }
    if (seen.has(f.key)) throw new Error(`duplicate key: ${f.key}`);
    seen.add(f.key);

    if (!Number.isInteger(f.bits) || f.bits <= 0 || f.bits > 53) {
      throw new Error(`field "${f.key}": bits must be 1..53 (got ${f.bits})`);
    }
    const cap = 1n << BigInt(f.bits);

    if (isReservedField(f)) {
      // nothing else to validate
    } else if (isEnumField(f)) {
      if (f.values.length === 0) {
        throw new Error(`enum field "${f.key}" needs non-empty values[]`);
      }
      if (BigInt(f.values.length) > cap) {
        throw new Error(
          `enum field "${f.key}" has ${f.values.length} values but only ${f.bits} bits (max ${cap})`,
        );
      }
    } else {
      const fi = f as IntField;
      if (
        !Number.isInteger(fi.min) ||
        !Number.isInteger(fi.max) ||
        fi.max < fi.min
      ) {
        throw new Error(
          `int field "${f.key}" needs integer min<=max (got ${fi.min}..${fi.max})`,
        );
      }
      const range = BigInt(fi.max - fi.min + 1);
      if (range > cap) {
        throw new Error(
          `int field "${f.key}" range ${range} exceeds ${f.bits} bits (max ${cap})`,
        );
      }
    }
    sum += f.bits;
  }

  if (sum !== schemaBits) {
    throw new Error(
      `schema bit total is ${sum}, expected ${schemaBits} (totalBits=${totalBits} - checksumBits=${checksumBits})`,
    );
  }

  const LEN = lenForBitsAlphabet(totalBits, alphabetChars.length);
  const CAPACITY = 1n << BigInt(totalBits);
  const CODE_CAPACITY = BigInt(alphabetChars.length) ** BigInt(LEN);
  const SCHEMA_MASK = (1n << BigInt(schemaBits)) - 1n;
  const K = chooseFixedOddK(totalBits);
  const K_INV = modInverse(K, CAPACITY);

  const indexFor = (f: Field, value: unknown): bigint => {
    if (isReservedField(f)) return 0n;
    if (isEnumField(f)) {
      const i = f.values.indexOf(value);
      if (i < 0) {
        throw new Error(
          `value for "${f.key}" not in domain: ${String(value)}`,
        );
      }
      return BigInt(i);
    }
    const fi = f as IntField;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new Error(
        `field "${f.key}" requires integer, got ${typeof value}`,
      );
    }
    if (value < fi.min || value > fi.max) {
      throw new Error(
        `field "${f.key}" value ${value} out of [${fi.min}, ${fi.max}]`,
      );
    }
    return BigInt(value - fi.min);
  };

  const valueFor = (f: Field, idx: number): unknown => {
    if (isReservedField(f)) return undefined;
    if (isEnumField(f)) {
      if (idx >= f.values.length) {
        throw new Error(
          `decoded index ${idx} out of enum domain for "${f.key}" (size ${f.values.length})`,
        );
      }
      return f.values[idx];
    }
    const fi = f as IntField;
    if (idx > fi.max - fi.min) {
      throw new Error(
        `decoded index ${idx} out of int domain for "${f.key}" (range ${fi.max - fi.min + 1})`,
      );
    }
    return fi.min + idx;
  };

  function pack(state: S): string {
    if (state === null || typeof state !== "object") {
      throw new Error("state must be an object");
    }
    let payload = 0n;
    let shift = 0n;
    for (const f of schema) {
      const value = isReservedField(f)
        ? undefined
        : (state as State)[f.key];
      const idx = indexFor(f, value);
      payload |= idx << shift;
      shift += BigInt(f.bits);
    }
    // payload occupies the low schemaBits; checksum sits above it.
    const cs = checksumOf(payload, checksumBits);
    const combined = payload | (cs << BigInt(schemaBits));
    const y = (combined * K) % CAPACITY;
    return intToBaseN(y, LEN, alphabetChars);
  }

  function unpack(code: string): S {
    if (typeof code !== "string") {
      throw new Error("code must be a string");
    }
    if (code.length !== LEN) {
      throw new Error(`code must be length ${LEN}, got ${code.length}`);
    }
    if (!alphabetRegex.test(code)) {
      throw new Error(`code contains characters outside the ${alphabetName} alphabet`);
    }
    const y = baseNToInt(code, alphabetChars, alphabetIndex);
    // Free range guard: the alphabet's code-space (CODE_CAPACITY) is larger
    // than the valid value-space (CAPACITY = 2^totalBits), so a chunk of
    // random codes get rejected here before the checksum or schema decode
    // runs. Exact rejection rate is 1 - CAPACITY / CODE_CAPACITY.
    if (y >= CAPACITY) {
      throw new Error("code exceeds totalBits range");
    }
    const combined = (y * K_INV) % CAPACITY;
    const payload = combined & SCHEMA_MASK;
    const cs = combined >> BigInt(schemaBits);
    if (cs !== checksumOf(payload, checksumBits)) {
      throw new Error("checksum mismatch: code corrupted or tampered");
    }
    let rem = payload;
    const out: State = {};
    for (const f of schema) {
      const mask = (1n << BigInt(f.bits)) - 1n;
      const idx = Number(rem & mask);
      rem >>= BigInt(f.bits);
      if (isReservedField(f)) continue;
      out[f.key] = valueFor(f, idx);
    }
    return out as S;
  }

  return {
    totalBits,
    checksumBits,
    schemaBits,
    LEN,
    capacity: CAPACITY,
    codeCapacity: CODE_CAPACITY,
    alphabet: alphabetName,
    K,
    pack,
    unpack,
  };
}
