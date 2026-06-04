import { describe, it, expect } from "vitest";
import {
  createCodec,
  bitsFor,
  type Schema,
} from "../bitpack.ts";

const ALPHA =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

describe("createCodec: README example fixture", () => {
  const README_SCHEMA: Schema = [
    { key: "theme",   bits: 3, values: ["light", "dark", "auto", "hc"] },
    { key: "sort",    bits: 2, values: ["new", "top", "hot"] },
    { key: "page",    bits: 10, min: 0, max: 999 },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "_reserved", bits: 36, reserved: true },
  ];
  const codec = createCodec({
    schema: README_SCHEMA,
    totalBits: 58,
    checksumBits: 6,
  });
  const STATE = { theme: "dark", sort: "top", page: 437, compact: true };
  const CODE = "AspO_P8gYZ";

  it("encodes the README example state to the README code", () => {
    expect(codec.pack(STATE)).toBe(CODE);
  });

  it("decodes the README code back to the README state", () => {
    expect(codec.unpack(CODE)).toEqual(STATE);
  });

  it("the V2 migration example (monogram carved from _reserved) decodes V1 codes with monogram=false", () => {
    const V2_SCHEMA: Schema = [
      { key: "theme",     bits: 3, values: ["light", "dark", "auto", "hc"] },
      { key: "sort",      bits: 2, values: ["new", "top", "hot"] },
      { key: "page",      bits: 10, min: 0, max: 999 },
      { key: "compact",   bits: 1, values: [false, true] },
      { key: "monogram",  bits: 1, values: [false, true] },
      { key: "_reserved", bits: 35, reserved: true },
    ];
    const v2 = createCodec({
      schema: V2_SCHEMA,
      totalBits: 58,
      checksumBits: 6,
    });
    expect(v2.unpack(CODE)).toEqual({ ...STATE, monogram: false });
  });
});

describe("createCodec: small exhaustive (totalBits=18, checksumBits=6)", () => {
  const COLORS = ["red", "blue", "green"] as const;
  const SIZES = ["s", "m", "l"] as const;
  // schemaBits = 18 - 6 = 12.
  const BIT_SCHEMA: Schema = [
    { key: "color", bits: 2, values: COLORS },        // 3 of 4 indices valid
    { key: "size", bits: 2, values: SIZES },          // 3 of 4 indices valid
    { key: "compact", bits: 1, values: [false, true] },
    { key: "page", bits: 3, min: 0, max: 7 },         // 8 of 8 indices valid
    { key: "_reserved", bits: 4, reserved: true },    // 16-slot growth pool
  ];

  const bit = createCodec({ schema: BIT_SCHEMA, totalBits: 18 });

  it("sizes and capacity", () => {
    expect(bit.totalBits).toBe(18);
    expect(bit.checksumBits).toBe(6);
    expect(bit.schemaBits).toBe(12);
    expect(bit.LEN).toBe(3);
    expect(bit.capacity).toBe(1n << 18n);
    expect(bit.codeCapacity).toBe(1n << 18n); // 18 = LEN*6 here, no range guard
    expect(bit.K % 2n).toBe(1n);
  });

  it("bijection across all real states (3*3*2*8 = 144) with reserved=0", () => {
    const codes = new Set<string>();
    for (let c = 0; c < 3; c++) {
      for (let s = 0; s < 3; s++) {
        for (let cm = 0; cm < 2; cm++) {
          for (let p = 0; p < 8; p++) {
            const state = {
              color: COLORS[c],
              size: SIZES[s],
              compact: cm === 1,
              page: p,
            };
            const code = bit.pack(state);
            expect(code.length).toBe(3);
            expect(/^[A-Za-z0-9_-]+$/.test(code)).toBe(true);
            expect(codes.has(code)).toBe(false);
            codes.add(code);
            expect(bit.unpack(code)).toEqual(state);
          }
        }
      }
    }
    expect(codes.size).toBe(144);
  });

  it("decode acceptance rate matches the formula", () => {
    // Enumerate all 64^3 = 262144 possible 3-char codes.
    // Valid codes need: enum indices in domain × checksum matches.
    // - Schema payloads (12 bits): 3*3*2*8 = 144 "real" tuples × 16 reserved = 2304
    //   payloads have all enum/int indices valid.
    // - Each valid payload has exactly 1 valid checksum.
    // So 2304 of 262144 codes decode. Rest throw.
    let ok = 0,
      threw = 0;
    for (let i = 0; i < 64; i++) {
      for (let j = 0; j < 64; j++) {
        for (let k = 0; k < 64; k++) {
          try {
            bit.unpack(ALPHA[i] + ALPHA[j] + ALPHA[k]);
            ok++;
          } catch {
            threw++;
          }
        }
      }
    }
    expect(ok + threw).toBe(262144);
    expect(ok).toBe(2304);
  });

  it("rejects malformed input and out-of-domain encodes", () => {
    expect(() => bit.unpack("AA")).toThrow();
    expect(() => bit.unpack("AAAA")).toThrow();
    expect(() => bit.unpack("A.A")).toThrow();
    expect(() => bit.pack({ color: "purple", size: "m", compact: false, page: 0 })).toThrow();
    expect(() => bit.pack({ color: "red", size: "m", compact: false, page: 8 })).toThrow();
  });

  it("encode is deterministic", () => {
    const s = { color: "red", size: "m", compact: true, page: 4 };
    const codes = new Set<string>();
    for (let i = 0; i < 50; i++) codes.add(bit.pack(s));
    expect(codes.size).toBe(1);
  });
});

describe("createCodec: tampering rejection", () => {
  // Every single-character flip of a known-good code should throw, with
  // very high probability. (Theoretical accept rate per flip ≈ 1/64 from
  // the checksum, times whatever fraction stay in-domain for enums.)
  const SCHEMA: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green", "amber", "pink"] },
    { key: "size", bits: 3, values: ["s", "m", "l", "xl"] },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "page", bits: 6, min: 0, max: 63 },
    { key: "_reserved", bits: 10, reserved: true },
  ];
  const bit = createCodec({ schema: SCHEMA, totalBits: 30 }); // LEN=5

  it("at least 90% of single-char tampers throw", () => {
    const good = bit.pack({ color: "red", size: "m", compact: false, page: 7 });
    expect(good.length).toBe(5);
    let mutated = 0;
    let accepted = 0;
    for (let pos = 0; pos < good.length; pos++) {
      for (let ch = 0; ch < 64; ch++) {
        const c = ALPHA[ch];
        if (c === good[pos]) continue;
        const tampered = good.slice(0, pos) + c + good.slice(pos + 1);
        mutated++;
        try {
          bit.unpack(tampered);
          accepted++;
        } catch {
          /* threw, expected */
        }
      }
    }
    expect(mutated).toBe(good.length * 63);
    const acceptRate = accepted / mutated;
    // Theoretical baseline ≈ 1/64 from the checksum × enum-domain pass-through.
    // Measured: ~0.8% over 50k tampers across 160 starting states. Assert
    // <2% as a tight-but-robust regression guard.
    expect(acceptRate).toBeLessThan(0.02);
  });
});

describe("createCodec: sub-LEN range guard (totalBits < LEN*6)", () => {
  // totalBits=22, LEN=ceil(22/6)=4. capacity=2^22, codeCapacity=2^24.
  // Free integer-range rejection: 3/4 of all 4-char strings have y >= 2^22.
  const SCHEMA: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green"] },
    { key: "size", bits: 3, values: ["s", "m", "l"] },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "_reserved", bits: 8, reserved: true },
  ];
  const bit = createCodec({ schema: SCHEMA, totalBits: 22, checksumBits: 6 });

  it("exposes both capacities", () => {
    expect(bit.LEN).toBe(4);
    expect(bit.totalBits).toBe(22);
    expect(bit.capacity).toBe(1n << 22n);
    expect(bit.codeCapacity).toBe(1n << 24n);
  });

  it("rejects codes whose decoded integer exceeds 2^totalBits", () => {
    // "____" decodes to 64^4 - 1 = 16777215, which is well above 2^22 = 4194304.
    expect(() => bit.unpack("____")).toThrow(/range/);
  });

  it("free rejection means most random 4-char codes throw before checksum even runs", () => {
    // Of all 64^4 = 16,777,216 possible codes, only ~2^22 / 64^4 = 25% pass
    // the range guard. Of those, only 1/64 pass the checksum. Of those,
    // most still fail enum-domain checks. Net accept rate should be tiny.
    const SAMPLE = 50_000;
    let accepted = 0;
    for (let i = 0; i < SAMPLE; i++) {
      // Build a pseudo-random 4-char code (deterministic).
      const seed = (i * 2654435761) >>> 0;
      const code =
        ALPHA[seed & 63] +
        ALPHA[(seed >> 6) & 63] +
        ALPHA[(seed >> 12) & 63] +
        ALPHA[(seed >> 18) & 63];
      try {
        bit.unpack(code);
        accepted++;
      } catch {
        /* expected */
      }
    }
    // Net realistic accept rate is well under 1%.
    expect(accepted / SAMPLE).toBeLessThan(0.01);
  });
});

describe("createCodec: int field decode range check", () => {
  // page in 10 bits with range 0..999 leaves indices 1000..1023 invalid.
  // Verify decode throws when the unscrambled int field lands out of domain.
  const SCHEMA: Schema = [
    { key: "page", bits: 10, min: 0, max: 999 },
    { key: "_reserved", bits: 2, reserved: true },
  ];
  const bit = createCodec({ schema: SCHEMA, totalBits: 18, checksumBits: 6 });

  it("every valid (page, reserved) tuple round-trips", () => {
    for (let p = 0; p < 1000; p++) {
      const code = bit.pack({ page: p });
      expect(bit.unpack(code)).toEqual({ page: p });
    }
  });

  it("forcing an out-of-domain int index throws on decode", () => {
    // We can't construct such a code via encode (it'd throw first), so we
    // hand-build the scrambled integer with page=1023 (invalid) and verify
    // decode catches it.
    const payload = 1023n; // page bits = max-out-of-range; reserved = 0
    const cs = checksumOfTestHelper(payload, 6);
    const combined = payload | (cs << 12n);
    const y = (combined * bit.K) % bit.capacity;
    const ALPHA_LOCAL = ALPHA;
    const chars: string[] = [];
    let v = y;
    for (let i = bit.LEN - 1; i >= 0; i--) {
      chars[i] = ALPHA_LOCAL[Number(v & 63n)];
      v >>= 6n;
    }
    const code = chars.join("");
    expect(() => bit.unpack(code)).toThrow(/int domain/);
  });
});

// Mirror of the codec's private checksumOf, used only by the
// "construct an invalid code" test above so we can verify decode-side
// validation independently of encode.
function checksumOfTestHelper(payload: bigint, checksumBits: number): bigint {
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

describe("createCodec: forward migration with checksum", () => {
  // V1 and V2 share totalBits=24, checksumBits=6, schemaBits=18.
  // V2 carves a `monogram` field from V1's _reserved.
  const V1: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green"] },
    { key: "size", bits: 3, values: ["s", "m", "l"] },
    { key: "_reserved", bits: 11, reserved: true },
  ];
  const V2: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green"] },
    { key: "size", bits: 3, values: ["s", "m", "l"] },
    { key: "monogram", bits: 1, values: [false, true] }, // Rule #5: values[0]=false is the legacy default
    { key: "_reserved", bits: 10, reserved: true },
  ];

  const v1 = createCodec({ schema: V1, totalBits: 24 });
  const v2 = createCodec({ schema: V2, totalBits: 24 });

  it("v1 and v2 share K (depends only on totalBits)", () => {
    expect(v1.K).toBe(v2.K);
    expect(v1.LEN).toBe(4);
    expect(v2.LEN).toBe(4);
    expect(v1.schemaBits).toBe(18);
    expect(v2.schemaBits).toBe(18);
  });

  it("every v1 code decodes under v2 with monogram=false (Rule #5 default)", () => {
    const colors = ["red", "blue", "green"] as const;
    const sizes = ["s", "m", "l"] as const;
    for (const color of colors) {
      for (const size of sizes) {
        const v1Code = v1.pack({ color, size });
        expect(v2.unpack(v1Code)).toEqual({ color, size, monogram: false });
      }
    }
  });

  it("v2 code with monogram=true round-trips under v2", () => {
    const state = { color: "blue", size: "l", monogram: true };
    expect(v2.unpack(v2.pack(state))).toEqual(state);
  });

  it("v2 code (monogram=true) decoded under v1 absorbs the bit into _reserved", () => {
    // The checksum is computed over raw payload bits; both codecs compute
    // the same checksum because schemaBits is identical and the bit values
    // are unchanged. v1 just doesn't have a "monogram" field, so the bit
    // falls into its larger _reserved and disappears.
    const code = v2.pack({ color: "red", size: "s", monogram: true });
    expect(v1.unpack(code)).toEqual({ color: "red", size: "s" });
  });
});

// ===========================================================================
// createCodec: base62 alphabet (opt-in via { alphabet: "base62" }).
// ===========================================================================

const BASE62_ALPHA =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

describe("createCodec: base62 alphabet, README example fixture", () => {
  // Same schema as the base64url README fixture but with alphabet: "base62".
  // If this test fails, the base62 example code in the README is wrong.
  const SCHEMA: Schema = [
    { key: "theme",   bits: 3, values: ["light", "dark", "auto", "hc"] },
    { key: "sort",    bits: 2, values: ["new", "top", "hot"] },
    { key: "page",    bits: 10, min: 0, max: 999 },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "_reserved", bits: 36, reserved: true },
  ];
  const codec = createCodec({
    schema: SCHEMA,
    totalBits: 58,
    checksumBits: 6,
    alphabet: "base62",
  });
  const STATE = { theme: "dark", sort: "top", page: 437, compact: true };
  const CODE = "A5iT1NGqsJ";

  it("exposes alphabet and the correct LEN", () => {
    expect(codec.alphabet).toBe("base62");
    expect(codec.LEN).toBe(10);
    expect(codec.totalBits).toBe(58);
    expect(codec.checksumBits).toBe(6);
  });

  it("encodes the README state to the pinned base62 code", () => {
    expect(codec.pack(STATE)).toBe(CODE);
  });

  it("decodes the pinned base62 code back to the README state", () => {
    expect(codec.unpack(CODE)).toEqual(STATE);
  });

  it("the code contains only [A-Za-z0-9] (no - or _)", () => {
    expect(/^[A-Za-z0-9]{10}$/.test(CODE)).toBe(true);
    // Also check a few other states.
    for (const s of [
      { theme: "light", sort: "new", page: 0, compact: false },
      { theme: "hc", sort: "hot", page: 999, compact: true },
      { theme: "auto", sort: "top", page: 12, compact: false },
    ]) {
      expect(/^[A-Za-z0-9]{10}$/.test(codec.pack(s))).toBe(true);
    }
  });
});

describe("createCodec: base62 small exhaustive (totalBits=18, checksumBits=6)", () => {
  const COLORS = ["red", "blue", "green"] as const;
  const SIZES = ["s", "m", "l"] as const;
  const SCHEMA: Schema = [
    { key: "color", bits: 2, values: COLORS },
    { key: "size", bits: 2, values: SIZES },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "page", bits: 3, min: 0, max: 7 },
    { key: "_reserved", bits: 4, reserved: true },
  ];
  const codec = createCodec({
    schema: SCHEMA,
    totalBits: 18,
    checksumBits: 6,
    alphabet: "base62",
  });

  it("bijection across all real states (3*3*2*8 = 144)", () => {
    const codes = new Set<string>();
    for (let c = 0; c < 3; c++) {
      for (let s = 0; s < 3; s++) {
        for (let cm = 0; cm < 2; cm++) {
          for (let p = 0; p < 8; p++) {
            const state = {
              color: COLORS[c],
              size: SIZES[s],
              compact: cm === 1,
              page: p,
            };
            const code = codec.pack(state);
            expect(code.length).toBe(codec.LEN);
            expect(/^[A-Za-z0-9]+$/.test(code)).toBe(true);
            expect(codes.has(code)).toBe(false);
            codes.add(code);
            expect(codec.unpack(code)).toEqual(state);
          }
        }
      }
    }
    expect(codes.size).toBe(144);
  });

  it("LEN follows the formula for base62 (ceil(log62(2^totalBits)))", () => {
    // 2^18 = 262144; 62^3 = 238328 (too small), 62^4 = 14776336 (fits).
    expect(codec.LEN).toBe(4);
    expect(codec.capacity).toBe(1n << 18n);
    expect(codec.codeCapacity).toBe(62n ** 4n);
  });

  it("rejects codes with base64url-only chars (- or _)", () => {
    // "A_AA" has an underscore, which isn't in base62.
    expect(() => codec.unpack("A_AA")).toThrow(/base62 alphabet/);
    expect(() => codec.unpack("A-AA")).toThrow(/base62 alphabet/);
  });
});

describe("createCodec: base62 tampering rejection", () => {
  const SCHEMA: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green", "amber", "pink"] },
    { key: "size", bits: 3, values: ["s", "m", "l", "xl"] },
    { key: "compact", bits: 1, values: [false, true] },
    { key: "page", bits: 6, min: 0, max: 63 },
    { key: "_reserved", bits: 10, reserved: true },
  ];
  const codec = createCodec({
    schema: SCHEMA,
    totalBits: 30,
    checksumBits: 6,
    alphabet: "base62",
  });

  it("single-char tamper accept rate is comparable to base64url (<3%)", () => {
    const good = codec.pack({ color: "red", size: "m", compact: false, page: 7 });
    expect(good.length).toBe(codec.LEN);
    let mutated = 0;
    let accepted = 0;
    for (let pos = 0; pos < good.length; pos++) {
      for (let ch = 0; ch < BASE62_ALPHA.length; ch++) {
        const c = BASE62_ALPHA[ch];
        if (c === good[pos]) continue;
        const tampered = good.slice(0, pos) + c + good.slice(pos + 1);
        mutated++;
        try {
          codec.unpack(tampered);
          accepted++;
        } catch {
          /* expected */
        }
      }
    }
    expect(mutated).toBeGreaterThan(0);
    // Slightly higher than base64url's ~0.8% because the range guard is
    // a bit weaker (~66% vs ~75% rejection of random codes). Still small.
    expect(accepted / mutated).toBeLessThan(0.03);
  });
});

describe("createCodec: base62 forward migration", () => {
  // Same migration story as base64url: K depends on totalBits, not alphabet.
  const V1: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green"] },
    { key: "size", bits: 3, values: ["s", "m", "l"] },
    { key: "_reserved", bits: 11, reserved: true },
  ];
  const V2: Schema = [
    { key: "color", bits: 4, values: ["red", "blue", "green"] },
    { key: "size", bits: 3, values: ["s", "m", "l"] },
    { key: "monogram", bits: 1, values: [false, true] },
    { key: "_reserved", bits: 10, reserved: true },
  ];

  const v1 = createCodec({
    schema: V1, totalBits: 24, checksumBits: 6, alphabet: "base62",
  });
  const v2 = createCodec({
    schema: V2, totalBits: 24, checksumBits: 6, alphabet: "base62",
  });

  it("v1 and v2 share K and LEN", () => {
    expect(v1.K).toBe(v2.K);
    expect(v1.LEN).toBe(v2.LEN);
    expect(v1.alphabet).toBe("base62");
  });

  it("every v1 code decodes under v2 with monogram=false", () => {
    const colors = ["red", "blue", "green"] as const;
    const sizes = ["s", "m", "l"] as const;
    for (const color of colors) {
      for (const size of sizes) {
        const v1Code = v1.pack({ color, size });
        expect(v2.unpack(v1Code)).toEqual({ color, size, monogram: false });
      }
    }
  });
});

describe("createCodec: alphabet option validation", () => {
  it("rejects unknown alphabet names", () => {
    expect(() =>
      createCodec({
        schema: [{ key: "f", bits: 12, min: 0, max: 4095 }],
        totalBits: 18,
        checksumBits: 6,
        alphabet: "base32" as unknown as "base62",
      }),
    ).toThrow(/unknown alphabet/);
  });

  it("defaults to base64url when alphabet is omitted", () => {
    const codec = createCodec({
      schema: [
        { key: "f", bits: 12, min: 0, max: 4095 },
        { key: "_reserved", bits: 40, reserved: true },
      ],
      totalBits: 58,
      checksumBits: 6,
    });
    expect(codec.alphabet).toBe("base64url");
  });
});

// ===========================================================================
// bitsFor: helper for picking the `bits` value for a schema field.
// ===========================================================================

describe("bitsFor", () => {
  it("returns the minimum bits needed to fit N distinct values", () => {
    expect(bitsFor(1)).toBe(1); // single-value field still gets 1 bit
    expect(bitsFor(2)).toBe(1); // boolean
    expect(bitsFor(3)).toBe(2);
    expect(bitsFor(4)).toBe(2); // exact power of two
    expect(bitsFor(5)).toBe(3);
    expect(bitsFor(8)).toBe(3); // exact power of two
    expect(bitsFor(9)).toBe(4);
    expect(bitsFor(100)).toBe(7);
    expect(bitsFor(128)).toBe(7); // exact power of two
    expect(bitsFor(129)).toBe(8);
    expect(bitsFor(1000)).toBe(10);
    expect(bitsFor(1024)).toBe(10); // exact power of two
    expect(bitsFor(1025)).toBe(11);
  });

  it("adds headroom slots before computing bits", () => {
    expect(bitsFor(4, 4)).toBe(3); // 4 + 4 = 8 slots = 3 bits
    expect(bitsFor(3, 1)).toBe(2); // 3 + 1 = 4 slots = 2 bits
    expect(bitsFor(5, 3)).toBe(3); // 5 + 3 = 8 slots = 3 bits
    expect(bitsFor(5, 4)).toBe(4); // 5 + 4 = 9 slots = 4 bits
    expect(bitsFor(1, 0)).toBe(1); // headroom=0 doesn't change behavior
  });

  it("headroom = 0 is equivalent to omitting it", () => {
    for (const n of [1, 2, 4, 5, 100, 1024]) {
      expect(bitsFor(n, 0)).toBe(bitsFor(n));
    }
  });

  it("scales to the largest currently-supported field (53 bits)", () => {
    // 2^53 is the max bits a single field can use (Number.MAX_SAFE_INTEGER edge).
    // bitsFor with values up to ~2^53 returns sensible values.
    expect(bitsFor(2 ** 20)).toBe(20);
    expect(bitsFor(2 ** 30)).toBe(30);
    expect(bitsFor(2 ** 30 + 1)).toBe(31);
  });

  it("throws on non-integer or non-positive currentValues", () => {
    expect(() => bitsFor(0)).toThrow(/positive integer/);
    expect(() => bitsFor(-1)).toThrow(/positive integer/);
    expect(() => bitsFor(3.5)).toThrow(/positive integer/);
    expect(() => bitsFor(NaN)).toThrow(/positive integer/);
  });

  it("throws on non-integer or negative headroom", () => {
    expect(() => bitsFor(4, -1)).toThrow(/non-negative integer/);
    expect(() => bitsFor(4, 1.5)).toThrow(/non-negative integer/);
    expect(() => bitsFor(4, NaN)).toThrow(/non-negative integer/);
  });

  it("integrates with createCodec for a real schema", () => {
    // Reproduce the README example using bitsFor.
    const SCHEMA: Schema = [
      { key: "theme",   bits: bitsFor(4, 4), values: ["light", "dark", "auto", "hc"] },
      { key: "sort",    bits: bitsFor(3, 1), values: ["new", "top", "hot"] },
      { key: "page",    bits: bitsFor(1000), min: 0, max: 999 },
      { key: "compact", bits: bitsFor(2),    values: [false, true] },
      { key: "_reserved", bits: 36, reserved: true },
    ];
    const codec = createCodec({
      schema: SCHEMA,
      totalBits: 58,
      checksumBits: 6,
      alphabet: "base62",
    });
    // Same pinned code as the README anchor fixture.
    expect(codec.pack({ theme: "dark", sort: "top", page: 437, compact: true })).toBe(
      "A5iT1NGqsJ",
    );
  });
});

// ===========================================================================
// Widen-field pattern (pageVersion flag): the recipe the README's
// "No clean way to widen an existing field" bullet recommends.
// ===========================================================================

describe("createCodec: widen-field via pageVersion flag", () => {
  // V1: page is 0..999 (10 bits).
  const V1: Schema = [
    { key: "page", bits: 10, min: 0, max: 999 },
    { key: "_reserved", bits: 8, reserved: true },
  ];
  const v1 = createCodec({ schema: V1, totalBits: 24, checksumBits: 6 });

  // V2: legacy page stays in place; new page2 + pageVersion flag carved
  // from _reserved. Total bits unchanged (page=10, pageVersion=1, page2=7
  // sums to 18 = schemaBits, no _reserved left). page2 is 7 bits here so
  // the schema still fits totalBits=24; a real V2 might widen page2 more
  // by setting a larger totalBits or reclaiming more _reserved.
  const V2: Schema = [
    { key: "page", bits: 10, min: 0, max: 999 },
    { key: "pageVersion", bits: 1, values: [false, true] }, // default values[0]=false
    { key: "page2", bits: 7, min: 0, max: 127 },
  ];
  const v2 = createCodec({ schema: V2, totalBits: 24, checksumBits: 6 });

  const readPage = (s: { page: number; pageVersion?: boolean; page2?: number }) =>
    s.pageVersion ? s.page2! : s.page;

  it("V2 schema sums to the same bit budget as V1 (no totalBits change)", () => {
    expect(v1.K).toBe(v2.K); // K depends only on totalBits, not schema
    expect(v1.LEN).toBe(v2.LEN);
  });

  it("old V1 links decode under V2 with pageVersion=false (default values[0])", () => {
    for (const p of [0, 1, 437, 999]) {
      const oldCode = v1.pack({ page: p });
      const v2State = v2.unpack(oldCode);
      expect(v2State).toEqual({ page: p, pageVersion: false, page2: 0 });
      // Reader logic: branch on the flag.
      expect(readPage(v2State as { page: number; pageVersion: boolean; page2: number })).toBe(p);
    }
  });

  it("new V2 links resolve to page2 when pageVersion=true", () => {
    // Range 0..127 for this test (7-bit page2).
    for (const p2 of [0, 1, 42, 127]) {
      const code = v2.pack({ page: 0, pageVersion: true, page2: p2 });
      const decoded = v2.unpack(code);
      expect(readPage(decoded as { page: number; pageVersion: boolean; page2: number })).toBe(p2);
    }
  });

  it("the page2 === 0 case the || shortcut got wrong: user picks page 0 on new schema, gets 0", () => {
    // This is the exact edge case the reviewer flagged.
    // With ||: state.page2 || state.page === 0 || (whatever page is) → falls through.
    // With the version flag: pageVersion=true means "use page2", and page2=0 is honored.
    const code = v2.pack({ page: 0, pageVersion: true, page2: 0 });
    const decoded = v2.unpack(code) as { page: number; pageVersion: boolean; page2: number };
    expect(decoded.pageVersion).toBe(true);
    expect(decoded.page2).toBe(0);
    expect(readPage(decoded)).toBe(0); // correct: user picked page 0
  });

  it("?? on the same data would silently return the wrong value", () => {
    // Document why ?? doesn't help. For an old V1 link decoded under V2:
    // page = 437 (real), page2 = 0 (carved bits zero), pageVersion = false.
    // page2 ?? page === 0 ?? 437 === 0 (wrong).
    const oldCode = v1.pack({ page: 437 });
    const v2State = v2.unpack(oldCode) as { page: number; page2: number; pageVersion: boolean };
    // The flag-based read returns the correct value:
    expect(readPage(v2State)).toBe(437);
    // The ?? shortcut would return the wrong value (page2 is 0, not null/undefined):
    expect(v2State.page2 ?? v2State.page).toBe(0); // documents the bug
    // The || shortcut works for this specific case but is brittle in others:
    expect(v2State.page2 || v2State.page).toBe(437);
  });
});
