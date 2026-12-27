import {
  base64Length, COMPACT_PUBLICATION_LIMITS, CompactPublicationPayloadSchema, openCompactNativePublication, pngDimensions,
  type CompactArtworkEntry,
} from "@story-to-cyoa/runtime";
import { decodeBase64 } from "./features/player/publication-payload.js";
import { mountPublishedPlayer } from "./published-player.js";

const digest = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");

async function inflate(bytes: Uint8Array<ArrayBuffer>, size: number) {
  if (typeof DecompressionStream !== "function") throw new Error("This browser cannot inflate Compact artwork. Use an up-to-date browser or the Standalone HTML export");
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const output = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > size) throw new Error("Artwork expands past its declared size");
      output.set(value, offset);
      offset += value.byteLength;
    }
  } finally { await reader.cancel(); }
  if (offset !== size) throw new Error("Expanded artwork length does not match its declaration");
  return output;
}

function encodeBase64(bytes: Uint8Array<ArrayBuffer>) {
  const modern = bytes as Uint8Array<ArrayBuffer> & { toBase64?: () => string };
  if (typeof modern.toBase64 === "function") return modern.toBase64();
  let result = "";
  // All full blocks are multiples of three, so only the final block is padded.
  for (let offset = 0; offset < bytes.byteLength; offset += 24_576) {
    result += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576)));
  }
  return result;
}

async function recoverArtwork(hash: string, entry: CompactArtworkEntry, encoded: string) {
  const stored = decodeBase64(encoded);
  if (stored.byteLength !== entry.storedBytes || await digest(stored) !== entry.storedSha256) throw new Error("Stored artwork is damaged");
  const png = entry.encoding === "deflate" ? await inflate(stored, entry.bytes) : stored;
  if (png.byteLength !== entry.bytes || (entry.encoding === "deflate" ? await digest(png) : entry.storedSha256) !== hash) {
    throw new Error("Original artwork digest does not match the package");
  }
  const { width, height } = pngDimensions(png);
  if (width !== entry.width || height !== entry.height) throw new Error("Artwork dimensions do not match the package");
  return entry.encoding === "deflate" ? encodeBase64(png) : encoded;
}

async function checkStylesheet() {
  const stylesheet = document.querySelector<HTMLLinkElement>("link#cyoa-compact-style");
  if (!stylesheet) throw new Error("Packaged stylesheet is missing");
  if (!stylesheet.dataset.state) await new Promise<void>(resolve => {
    stylesheet.addEventListener("load", () => resolve(), { once: true });
    stylesheet.addEventListener("error", () => resolve(), { once: true });
  });
  if (stylesheet.dataset.state !== "loaded") throw new Error("Packaged stylesheet could not be loaded");
}

async function loadCompactPublication() {
  try {
    await checkStylesheet();
    if (!globalThis.crypto?.subtle) throw new Error("This browser cannot verify local Compact files. Open the package in a supported browser");
    const game = document.querySelector<HTMLScriptElement>("script#cyoa-compact-game[type='application/json']");
    const content = game?.textContent;
    const media = document.querySelector("script#cyoa-compact-artwork[type='application/json']")?.textContent;
    const limit = COMPACT_PUBLICATION_LIMITS.extractedBytes;
    if (!game || !content || !media) throw new Error("Package content is missing");
    if (content.length + media.length > limit) throw new Error("Package exceeds the extracted size limit");
    const bytes = new TextEncoder().encode(content);
    // The artwork table consists of ASCII keys and Base64 from the exporter.
    // Per-entry lengths and the exact decompression limits are checked below.
    if (bytes.byteLength + media.length > limit || await digest(bytes) !== game.dataset.sha256) throw new Error("Game data is damaged");
    const payload = CompactPublicationPayloadSchema.parse(JSON.parse(content));
    const art: unknown = JSON.parse(media);
    const hashes = Object.keys(payload.artwork);
    if (!art || typeof art !== "object" || Array.isArray(art) || hashes.length > COMPACT_PUBLICATION_LIMITS.assetsPerTable * 2
      || Object.keys(art).length !== hashes.length) throw new Error("Invalid artwork catalog");
    const entries = art as Record<string, unknown>;
    for (const hash of hashes) {
      const entry = payload.artwork[hash]!;
      const encoded = entries[hash];
      if (!Object.hasOwn(entries, hash) || typeof encoded !== "string") throw new Error("Referenced artwork is missing");
      if (encoded.length !== base64Length(entry.storedBytes) || entry.storedBytes > entry.bytes
        || entry.width * entry.height > COMPACT_PUBLICATION_LIMITS.artworkPixels || /[^A-Za-z0-9+/=]/.test(encoded)) {
        throw new Error("Invalid artwork encoding or size");
      }
    }
    // Drop the packed DOM text after taking ownership. Each recovered entry is
    // released from the encoded catalog as the validator rebuilds the bundle.
    game.remove();
    document.getElementById("cyoa-compact-artwork")?.remove();
    const installation = await openCompactNativePublication(payload, async (hash, entry) => {
      const encoded = entries[hash] as string;
      delete entries[hash];
      return recoverArtwork(hash, entry, encoded);
    });
    if (installation.gameId !== payload.gameId || installation.bundleFingerprint !== payload.bundleFingerprint
      || installation.sourceInputFingerprint !== payload.sourceInputFingerprint
      || installation.config.configFingerprint !== payload.playerConfigFingerprint) throw new Error("Package build identity does not match the game");
    return installation;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown publication error";
    throw new Error(`Compact ZIP could not start. ${message}. Re-extract the complete ZIP or download it again.`);
  }
}

mountPublishedPlayer(loadCompactPublication);
