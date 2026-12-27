import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { deflate } from "node:zlib";
import { strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import {
  COMPACT_PUBLICATION_LIMITS, COMPACT_PUBLICATION_SCHEMA_ID, PNG_DATA_URL, canonical, pngDimensions,
  type CompactArtworkEntry, type CompactPublicationPayload, type NativeGameBundle, type NativePlayerConfig,
} from "@story-to-cyoa/runtime";

const deflatePng = promisify(deflate);
const fixedDate = new Date(1980, 0, 1);
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const inHtml = (text: string) => text.replaceAll("<", "\\u003c");
const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const paths = ["index.html", "assets/player.js", "assets/player.css", "manifest.json"] as const;
type CompactPath = typeof paths[number];
type FileIdentity = { bytes: number; sha256: string };

type CompactMeaning = Pick<CompactPublicationPayload, "gameId" | "bundleFingerprint" | "playerConfigFingerprint" | "sourceInputFingerprint">
  & { title: string; compilationInputArtifactVersionId: string; playerConfigArtifactVersionId: string; exportContractVersion: number; playerVersion: string; format: string };

export async function renderCompactPublication(bundle: NativeGameBundle, config: NativePlayerConfig, meaning: CompactMeaning,
  fingerprint: string, player: { js: Uint8Array; css: Uint8Array }) {
  const unique = new Map<string, { raw: Buffer; base64: string; entry: CompactArtworkEntry }>();
  const encodedDigests = new Map<string, string>();
  const detach = <T extends { dataUrl: string }>(asset: T) => {
    const data = asset.dataUrl.slice(PNG_DATA_URL.length);
    let hash = encodedDigests.get(data);
    if (!hash) {
      const raw = Buffer.from(data, "base64");
      if (!asset.dataUrl.startsWith(PNG_DATA_URL) || raw.byteLength > COMPACT_PUBLICATION_LIMITS.artworkBytes || raw.toString("base64") !== data) {
        throw new Error("Compact ZIP needs bounded, canonical PNG artwork. Use Standalone HTML for this build");
      }
      hash = sha256(raw);
      const dimensions = pngDimensions(raw);
      encodedDigests.set(data, hash);
      unique.set(hash, { raw, base64: data, entry: { ...dimensions, mimeType: "image/png", bytes: raw.byteLength,
        storedBytes: raw.byteLength, storedSha256: hash, encoding: "png" } });
    }
    return { ...asset, dataUrl: hash };
  };
  const skeleton = { ...bundle,
    ...(bundle.illustratedPresentation && { illustratedPresentation: { ...bundle.illustratedPresentation, assets: bundle.illustratedPresentation.assets.map(detach) } }),
    ...(bundle.world && { world: { ...bundle.world, assets: bundle.world.assets.map(detach) } }),
  };
  const header = { schemaId: COMPACT_PUBLICATION_SCHEMA_ID, schemaVersion: 1 as const, gameId: meaning.gameId,
    sourceInputFingerprint: meaning.sourceInputFingerprint, bundleFingerprint: meaning.bundleFingerprint,
    playerConfigFingerprint: meaning.playerConfigFingerprint, publicationFingerprint: fingerprint,
    bundle: canonical(skeleton), config: canonical(config) };
  const ordered = [...unique].sort(([left], [right]) => left.localeCompare(right));
  const plain = new Map(ordered.map(([id, item]) => [id, { entry: item.entry, base64: item.base64 }]));
  const mixed = new Map(plain);
  let compressed = false;
  for (const [id, image] of ordered) {
    const stored = await deflatePng(image.raw, { level: 9 });
    if (stored.byteLength >= 33 && stored.byteLength <= image.raw.byteLength * 0.95) {
      mixed.set(id, { entry: { ...image.entry, encoding: "deflate", storedBytes: stored.byteLength, storedSha256: sha256(stored) }, base64: stored.toString("base64") });
      compressed = true;
    }
  }
  const rawArchive = pack(plain);
  const compressedArchive = compressed ? pack(mixed) : undefined;
  const chosen = compressedArchive && (!rawArchive || compressedArchive.bytes.byteLength < rawArchive.bytes.byteLength) ? compressedArchive : rawArchive;
  if (!chosen) throw new Error("Compact ZIP exceeds the package size limit. Use fewer or smaller images and export again");
  verifyCompactArchive(chosen.bytes, chosen.files);
  return { bytes: chosen.bytes, fingerprint };

  function pack(catalog: typeof plain) {
    const artwork = Object.fromEntries([...catalog].map(([id, asset]) => [id, asset.entry]));
    const payload = inHtml(JSON.stringify({ ...header, artwork }));
    const media = JSON.stringify(Object.fromEntries([...catalog].map(([id, asset]) => [id, asset.base64])));
    const payloadSha256 = sha256(payload);
    const source = {
      "index.html": strToU8(compactHtml(meaning.title, fingerprint, payload, payloadSha256, media)),
      "assets/player.js": player.js, "assets/player.css": player.css,
    };
    const identities = Object.fromEntries(Object.entries(source).map(([name, bytes]) => [name, identify(bytes)]));
    const manifest = strToU8(canonical({ schemaId: COMPACT_PUBLICATION_SCHEMA_ID, schemaVersion: 1, ...meaning,
      publicationFingerprint: fingerprint, payloadSha256, artwork, files: identities }));
    const entries = { ...source, "manifest.json": manifest };
    if (Object.values(entries).reduce((sum, item) => sum + item.byteLength, 0) > COMPACT_PUBLICATION_LIMITS.extractedBytes) return undefined;
    const files = { ...identities, "manifest.json": identify(manifest) } as Record<CompactPath, FileIdentity>;
    const input: Zippable = Object.fromEntries(Object.entries(entries).map(([name, data]) => [name, [data, { mtime: fixedDate }]]));
    const bytes = zipSync(input, { level: 9 });
    return bytes.byteLength <= COMPACT_PUBLICATION_LIMITS.archiveBytes ? { bytes, files } : undefined;
  }
}

function identify(bytes: Uint8Array): FileIdentity { return { bytes: bytes.byteLength, sha256: sha256(bytes) }; }

export function verifyCompactArchive(bytes: Uint8Array, expected: Record<CompactPath, FileIdentity>) {
  if (bytes.byteLength > COMPACT_PUBLICATION_LIMITS.archiveBytes) throw new Error("Compact ZIP exceeds the archive size limit");
  const seen = new Set<string>();
  let expandedBytes = 0;
  const unpacked = unzipSync(bytes, { filter: ({ name, originalSize }) => {
    if (!paths.includes(name as CompactPath) || seen.has(name) || expected[name as CompactPath]?.bytes !== originalSize) {
      throw new Error("Compact ZIP has unexpected or damaged files");
    }
    seen.add(name);
    expandedBytes += originalSize;
    if (expandedBytes > COMPACT_PUBLICATION_LIMITS.extractedBytes) throw new Error("Compact ZIP exceeds the extracted size limit");
    return true;
  } });
  for (const name of paths) {
    const file = unpacked[name];
    if (!file || file.byteLength !== expected[name].bytes || sha256(file) !== expected[name].sha256) throw new Error(`Compact ZIP failed read-back verification for ${name}`);
  }
}

function compactHtml(title: string, fingerprint: string, payload: string, hash: string, media: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="cyoa-publication-fingerprint" content="${fingerprint}"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' file: 'unsafe-inline'; style-src 'self' file:; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>${escapeHtml(title)}</title><link id="cyoa-compact-style" rel="stylesheet" href="./assets/player.css" onload="this.dataset.state='loaded'" onerror="this.dataset.state='error'"></head><body><div id="root"><p role="status" id="cyoa-compact-start">Loading Compact ZIP…</p></div><script id="cyoa-compact-game" type="application/json" data-sha256="${hash}">${payload}</script><script id="cyoa-compact-artwork" type="application/json">${media}</script><script src="./assets/player.js" defer onerror="const notice=document.getElementById('cyoa-compact-start');notice.setAttribute('role','alert');notice.textContent='Compact ZIP player is missing. Re-extract the complete ZIP.'"></script></body></html>`;
}
