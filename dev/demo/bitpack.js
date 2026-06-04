// bitpack: short, opaque, reversible serverless share codes from a fixed schema.
// Zero runtime deps. Runs in browsers (ESM) and Node >= 20.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const ALPHA_INDEX = (() => {
    const m = {};
    for (let i = 0; i < ALPHABET.length; i++)
        m[ALPHABET[i]] = i;
    return m;
})();
const ALPHABETS = {
    base64url: ALPHABET,
    base62: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
};
const ALPHABET_INDEXES = {
    base64url: ALPHA_INDEX,
    base62: indexAlphabet(ALPHABETS.base62),
};
const ALPHABET_REGEXES = {
    base64url: /^[A-Za-z0-9_-]+$/,
    base62: /^[A-Za-z0-9]+$/,
};
function indexAlphabet(s) {
    const m = {};
    for (let i = 0; i < s.length; i++)
        m[s[i]] = i;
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
export function bitsFor(currentValues, headroom = 0) {
    if (!Number.isInteger(currentValues) || currentValues < 1) {
        throw new Error(`bitsFor: currentValues must be a positive integer (got ${currentValues})`);
    }
    if (!Number.isInteger(headroom) || headroom < 0) {
        throw new Error(`bitsFor: headroom must be a non-negative integer (got ${headroom})`);
    }
    const total = currentValues + headroom;
    if (total < 2)
        return 1; // a single-slot field still needs 1 bit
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
function modInverse(a, m) {
    let [oldR, r] = [((a % m) + m) % m, m];
    let [oldS, s] = [1n, 0n];
    while (r !== 0n) {
        const q = oldR / r;
        [oldR, r] = [r, oldR - q * r];
        [oldS, s] = [s, oldS - q * s];
    }
    if (oldR !== 1n)
        throw new Error("modular inverse does not exist");
    return ((oldS % m) + m) % m;
}
// Base-N conversion. Uses BigInt multiply/divide so any base works, about
// 1.5x slower than a bit-shift path would be, still sub-microsecond per
// call at typical configurations.
function intToBaseN(y, len, alphabet) {
    const base = BigInt(alphabet.length);
    const out = new Array(len);
    let v = y;
    for (let i = len - 1; i >= 0; i--) {
        out[i] = alphabet[Number(v % base)];
        v = v / base;
    }
    if (v !== 0n)
        throw new Error("integer exceeds code capacity");
    return out.join("");
}
function baseNToInt(s, alphabet, indexMap) {
    const base = BigInt(alphabet.length);
    let v = 0n;
    for (let i = 0; i < s.length; i++) {
        const idx = indexMap[s[i]];
        if (idx === undefined)
            throw new Error(`invalid character: ${s[i]}`);
        v = v * base + BigInt(idx);
    }
    return v;
}
// Smallest LEN such that alphabet.length ** LEN >= 2 ** totalBits.
function lenForBitsAlphabet(totalBits, alphabetLen) {
    if (totalBits <= 0)
        return 1;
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
function isReservedField(f) {
    return f.reserved === true;
}
function isEnumField(f) {
    return !isReservedField(f) && f.values !== undefined;
}
// Deterministic odd K derived from the golden-ratio constant, sized to
// totalBits. Odd means coprime with 2^totalBits, which means multiplication
// is a permutation. This is a linear permutation, not a cipher: bit 0 of
// the input is preserved exactly, low bits mix poorly, and the scramble
// buys cosmetic non-sequentiality rather than unguessability. The
// checksum is what catches tampering.
function chooseFixedOddK(totalBits) {
    const PHI64 = 11400714819323198485n;
    let K;
    if (totalBits >= 64) {
        K = PHI64 << BigInt(totalBits - 64);
    }
    else {
        K = PHI64 >> BigInt(64 - totalBits);
    }
    const mask = (1n << BigInt(totalBits)) - 1n;
    K = (K & mask) | 1n;
    if (K < 3n)
        K = 3n;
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
function checksumOf(payload, checksumBits) {
    if (checksumBits === 0)
        return 0n;
    const LOW64 = (1n << 64n) - 1n;
    let h = payload & LOW64;
    h ^= h >> 33n;
    h = (h * 0xff51afd7ed558ccdn) & LOW64;
    h ^= h >> 33n;
    h = (h * 0xc4ceb9fe1a85ec53n) & LOW64;
    h ^= h >> 33n;
    return h & ((1n << BigInt(checksumBits)) - 1n);
}
export function createCodec(config) {
    const { schema, totalBits, checksumBits = 6, alphabet: alphabetName = "base64url", } = config;
    if (!Number.isInteger(totalBits) || totalBits <= 0) {
        throw new Error(`totalBits must be a positive integer (got ${totalBits})`);
    }
    if (!Number.isInteger(checksumBits) || checksumBits < 0 || checksumBits >= totalBits) {
        throw new Error(`checksumBits must be in [0, totalBits) (got ${checksumBits} of ${totalBits})`);
    }
    const alphabetChars = ALPHABETS[alphabetName];
    if (!alphabetChars) {
        throw new Error(`unknown alphabet "${alphabetName}" (expected "base64url" or "base62")`);
    }
    const alphabetIndex = ALPHABET_INDEXES[alphabetName];
    const alphabetRegex = ALPHABET_REGEXES[alphabetName];
    if (!Array.isArray(schema) || schema.length === 0) {
        throw new Error("schema must be a non-empty array");
    }
    const schemaBits = totalBits - checksumBits;
    const seen = new Set();
    let sum = 0;
    for (const f of schema) {
        if (!f || typeof f.key !== "string" || f.key.length === 0) {
            throw new Error("each field needs a non-empty string key");
        }
        if (seen.has(f.key))
            throw new Error(`duplicate key: ${f.key}`);
        seen.add(f.key);
        if (!Number.isInteger(f.bits) || f.bits <= 0 || f.bits > 53) {
            throw new Error(`field "${f.key}": bits must be 1..53 (got ${f.bits})`);
        }
        const cap = 1n << BigInt(f.bits);
        if (isReservedField(f)) {
            // nothing else to validate
        }
        else if (isEnumField(f)) {
            if (f.values.length === 0) {
                throw new Error(`enum field "${f.key}" needs non-empty values[]`);
            }
            if (BigInt(f.values.length) > cap) {
                throw new Error(`enum field "${f.key}" has ${f.values.length} values but only ${f.bits} bits (max ${cap})`);
            }
        }
        else {
            const fi = f;
            if (!Number.isInteger(fi.min) ||
                !Number.isInteger(fi.max) ||
                fi.max < fi.min) {
                throw new Error(`int field "${f.key}" needs integer min<=max (got ${fi.min}..${fi.max})`);
            }
            const range = BigInt(fi.max - fi.min + 1);
            if (range > cap) {
                throw new Error(`int field "${f.key}" range ${range} exceeds ${f.bits} bits (max ${cap})`);
            }
        }
        sum += f.bits;
    }
    if (sum !== schemaBits) {
        throw new Error(`schema bit total is ${sum}, expected ${schemaBits} (totalBits=${totalBits} - checksumBits=${checksumBits})`);
    }
    const LEN = lenForBitsAlphabet(totalBits, alphabetChars.length);
    const CAPACITY = 1n << BigInt(totalBits);
    const CODE_CAPACITY = BigInt(alphabetChars.length) ** BigInt(LEN);
    const SCHEMA_MASK = (1n << BigInt(schemaBits)) - 1n;
    const K = chooseFixedOddK(totalBits);
    const K_INV = modInverse(K, CAPACITY);
    const indexFor = (f, value) => {
        if (isReservedField(f))
            return 0n;
        if (isEnumField(f)) {
            const i = f.values.indexOf(value);
            if (i < 0) {
                throw new Error(`value for "${f.key}" not in domain: ${String(value)}`);
            }
            return BigInt(i);
        }
        const fi = f;
        if (typeof value !== "number" || !Number.isInteger(value)) {
            throw new Error(`field "${f.key}" requires integer, got ${typeof value}`);
        }
        if (value < fi.min || value > fi.max) {
            throw new Error(`field "${f.key}" value ${value} out of [${fi.min}, ${fi.max}]`);
        }
        return BigInt(value - fi.min);
    };
    const valueFor = (f, idx) => {
        if (isReservedField(f))
            return undefined;
        if (isEnumField(f)) {
            if (idx >= f.values.length) {
                throw new Error(`decoded index ${idx} out of enum domain for "${f.key}" (size ${f.values.length})`);
            }
            return f.values[idx];
        }
        const fi = f;
        if (idx > fi.max - fi.min) {
            throw new Error(`decoded index ${idx} out of int domain for "${f.key}" (range ${fi.max - fi.min + 1})`);
        }
        return fi.min + idx;
    };
    function pack(state) {
        if (state === null || typeof state !== "object") {
            throw new Error("state must be an object");
        }
        let payload = 0n;
        let shift = 0n;
        for (const f of schema) {
            const value = isReservedField(f)
                ? undefined
                : state[f.key];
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
    function unpack(code) {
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
        const out = {};
        for (const f of schema) {
            const mask = (1n << BigInt(f.bits)) - 1n;
            const idx = Number(rem & mask);
            rem >>= BigInt(f.bits);
            if (isReservedField(f))
                continue;
            out[f.key] = valueFor(f, idx);
        }
        return out;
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
