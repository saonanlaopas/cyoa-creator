import { describe, expect, it } from "vitest";
import { canonical, parsedPublicationBytes, parsedPublicationFingerprint, serializedBytes, stableFingerprint } from "../src/canonical.js";

function legacyFingerprint(value: unknown): string {
  const bytes = new TextEncoder().encode(canonical(value));
  return [0xcbf29ce484222325n, 0x84222325cbf29ce4n].map(seed => {
    let hash = seed;
    for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    return hash.toString(16).padStart(16, "0");
  }).join("");
}

function expectPublicationParity(value: unknown) {
  const reference = legacyFingerprint(value);
  expect(stableFingerprint(value)).toBe(reference);
  expect(parsedPublicationFingerprint(value)).toBe(reference);
  expect(parsedPublicationBytes(value)).toBe(serializedBytes(value));
}

describe("canonical identity parity", () => {
  it("retains ordering and JSON escaping across Unicode and byte boundaries", () => {
    for (const offset of [4_095, 4_096, 16_382, 16_383, 16_384, 32_767]) {
      for (const special of ["😀", "\ud800", "\udc00", "\u0000\r\n\b\t\f\"\\", "\u2028\u2029", "中", "e\u0301"]) {
        const prefix = "a".repeat(offset);
        const long = prefix + special + "界".repeat(6_000);
        expectPublicationParity(JSON.parse(JSON.stringify({
          [long]: [long, null, -0, Number.MAX_VALUE, Number.MIN_VALUE], "é": true, "e\u0301": false, "12": -1, "2": 1,
        })));
      }
    }
    expectPublicationParity(JSON.parse('{"__proto__":5,"constructor":[3,4]}'));
    expectPublicationParity({ optional: undefined, items: [undefined, 0, Infinity, NaN] });
  });

  it("matches the legacy algorithm on deterministic randomized parsed values", () => {
    let seed = 2202;
    function number() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    }
    function text() {
      let value = "";
      for (let i = 0, length = number() % 65; i < length; i++) value += String.fromCharCode(number() & 0xffff);
      return value;
    }
    for (let id = 0; id < 512; id++) {
      const key = text(), value = text();
      expectPublicationParity(JSON.parse(JSON.stringify({ [key]: [value, number() / 321], nested: { [value]: [id, key, "\ud800"] } })));
    }
  });

  it("keeps raw JavaScript canonicalization semantics", () => {
    const values = [1, 2];
    Object.defineProperty(values, "map", { value: () => [99] });
    expect(canonical(values)).toBe("[99]");
    expect(serializedBytes(values)).toBe(4);
    expect(stableFingerprint(values)).toBe(legacyFingerprint([99]));
    expect(stableFingerprint(undefined)).toBe(legacyFingerprint(undefined));
    expect(stableFingerprint([1, , undefined, 2])).toBe(legacyFingerprint([1, , undefined, 2]));
  });
});
