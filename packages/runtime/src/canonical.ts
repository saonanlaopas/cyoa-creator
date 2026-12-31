export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

const encoder = new TextEncoder();
const LOW_PRIME = 435;
const hex = (word: number) => (word >>> 0).toString(16).padStart(8, "0");
type ConsumeBytes = (bytes: Uint8Array, length: number) => void;

function fingerprint(write: (consume: ConsumeBytes) => void): string {
  let highA = 0xcbf29ce4 | 0, lowA = 0x84222325 | 0;
  let highB = 0x84222325 | 0, lowB = 0xcbf29ce4 | 0;
  write((bytes, length) => {
    let hiA = highA, loA = lowA, hiB = highB, loB = lowB;
    for (let i = 0; i < length; i++) {
      const xorA = loA ^ bytes[i]!, xorB = loB ^ bytes[i]!;
      // FNV-1a's prime is 435 + 2^40. Split the low word at 16 bits to
      // propagate its exact carry while retaining only the low 64 bits.
      const bottomA = (xorA & 0xffff) * LOW_PRIME;
      const bottomB = (xorB & 0xffff) * LOW_PRIME;
      const middleA = (xorA >>> 16) * LOW_PRIME + (bottomA >>> 16);
      const middleB = (xorB >>> 16) * LOW_PRIME + (bottomB >>> 16);
      hiA = (Math.imul(hiA, LOW_PRIME) + (xorA << 8) + (middleA >>> 16)) | 0;
      hiB = (Math.imul(hiB, LOW_PRIME) + (xorB << 8) + (middleB >>> 16)) | 0;
      loA = (middleA << 16) | (bottomA & 0xffff);
      loB = (middleB << 16) | (bottomB & 0xffff);
    }
    highA = hiA;
    lowA = loA;
    highB = hiB;
    lowB = loB;
  });
  return hex(highA) + hex(lowA) + hex(highB) + hex(lowB);
}

export function stableFingerprint(value: unknown): string {
  const bytes = encoder.encode(canonical(value));
  return fingerprint(consume => consume(bytes, bytes.length));
}

export function serializedBytes(value: unknown): number {
  return encoder.encode(canonical(value)).byteLength;
}

const BLOCK_UNITS = 16_384;
const escapeOrNonAscii = /[\u0000-\u001f"\\\u0080-\uffff]/;
const nonAscii = /[^\u0000-\u007f]/;

function* quotedParts(value: string): IterableIterator<string> {
  if (value.length <= BLOCK_UNITS) {
    yield JSON.stringify(value);
    return;
  }
  yield '"';
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + BLOCK_UNITS, value.length);
    if (end < value.length) {
      const lastUnit = value.charCodeAt(end - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;
    }
    const part = value.slice(start, end);
    yield escapeOrNonAscii.test(part) ? JSON.stringify(part).slice(1, -1) : part;
    start = end;
  }
  yield '"';
}

// Only use for data parsed in the publication loader and its plain-data
// projections. The general JS serializer still honors array methods and holes.
function* publicationParts(value: unknown, undefinedValue = ""): IterableIterator<string> {
  if (typeof value === "string") {
    yield* quotedParts(value);
  } else if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ",";
      yield* publicationParts(value[i]);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    for (let i = 0; i < entries.length; i++) {
      const [key, item] = entries[i]!;
      if (i > 0) yield ",";
      yield* quotedParts(key);
      yield ":";
      yield* publicationParts(item, "undefined");
    }
    yield "}";
  } else {
    yield JSON.stringify(value) ?? undefinedValue;
  }
}

export function parsedPublicationFingerprint(value: unknown): string {
  return fingerprintPublicationParts(publicationParts(value));
}

/** The caller supplies an already serialized plain-data canonical projection. */
export function fingerprintPublicationParts(parts: Iterable<string>): string {
  return fingerprint(consume => {
    const buffer = new Uint8Array(BLOCK_UNITS);
    let pending = "";
    for (const part of parts) {
      pending += part;
      if (pending.length < 4096) continue;
      write(pending);
      pending = "";
    }
    if (pending) write(pending);

    function write(text: string) {
      for (let offset = 0; offset < text.length;) {
        const { read, written } = encoder.encodeInto(text.slice(offset), buffer);
        consume(buffer, written);
        offset += read;
      }
    }
  });
}

export function parsedPublicationBytes(value: unknown): number {
  let total = 0;
  for (const part of publicationParts(value)) {
    total += nonAscii.test(part) ? encoder.encode(part).byteLength : part.length;
  }
  return total;
}
