// Disposable package/verification fixture. Run with the repository's built packages.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const parent = process.argv[2];
if (!parent) throw new Error("Supply an existing owned lab directory");
const root = await mkdtemp(join(resolve(parent), "deferred-foundation-bench-"));
const repository = process.cwd();
const load = path => import(pathToFileURL(resolve(repository, path)).href);
const { playerFixture, playerConfigInput } = await load("packages/runtime/test/native-player-fixture.ts");
const { createNativePlayerConfig } = await load("packages/runtime/dist/index.js");
const { encodeAssetPng, validateImageFile } = await load("packages/persistence/dist/index.js");
const { verifyDeferredPackage, writeDeferredPackage } = await load("apps/server/dist/services/deferred-publication-package.js");

const assets = [];
const media = new Map();
const usage = start => ({ seconds: (performance.now() - start) / 1000, peakRssKiB: process.resourceUsage().maxRSS });
try {
  const seedStart = performance.now();
  let retained = 0;
  for (let index = 0; index < 1200; index++) {
    const [width, height] = [[160, 128], [192, 144], [224, 160]][index % 3];
    const pixels = Buffer.allocUnsafe(width * height * 4);
    let noise = 17 + index * 517;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      noise ^= noise << 13;
      noise ^= noise >>> 17;
      noise ^= noise << 5;
      pixels[offset] = noise & 255;
      pixels[offset + 1] = (noise >>> 8) & 255;
      pixels[offset + 2] = (noise >>> 16) & 255;
      pixels[offset + 3] = 255;
    }
    const { base64, ...descriptor } = encodeAssetPng(width, height, pixels);
    const path = join(root, `${descriptor.sha256}.png`);
    await writeFile(path, Buffer.from(base64, "base64"), { flag: "wx" });
    media.set(descriptor.sha256, { descriptor, path });
    retained += descriptor.bytes;
    assets.push({ versionId: `approved-${index}`, assetId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      fileSha256: descriptor.sha256 });
  }
  const { debug: _debug, ...bundle } = playerFixture(2050);
  const playerConfig = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const pin = (i) => {
    const { versionId, assetId } = assets[i % assets.length];
    return { versionId, assetId };
  };
  const scenes = bundle.passages.map((passage, index) => ({
    versionId: `scene-${index}`,
    content: {
      schemaId: "cyoa.illustrated-scene", schemaVersion: 1, layout: "illustrated", passageId: passage.id,
      passageVersionId: passage.source.passageVersionId, background: pin(3 * index),
      portraits: [
        { character: "Guide", position: "left", expression: "Ready", image: pin(3 * index + 1) },
        { character: "Visitor", position: "right", expression: "Curious", image: pin(3 * index + 2) },
      ],
      dialogue: [{ speaker: "Guide", text: "The station opens at dawn." }],
    },
  }));
  const refs = new Map(assets.map(asset => [asset.versionId, asset]));
  const artifacts = {
    getVersion(id) {
      const asset = refs.get(id);
      return { id, projectId: bundle.gameId, artifactId: `image-asset:${asset.assetId}`, artifactType: "image-asset",
        schemaVersion: 1, content: { schemaId: "cyoa.image-asset", schemaVersion: 1, status: "approved", assetId: asset.assetId,
          baseVersionId: null, reviewedCandidateVersionId: "synthetic", fileSha256: asset.fileSha256, thumbnailSha256: asset.fileSha256,
          metadata: { title: "Fixture", description: "Synthetic display", altText: "Synthetic harbor", credit: "Lab fixture", license: "CC0", tags: [] },
          provenance: { kind: "user-upload", sourceName: "private-synthetic.png", sourceSha256: "a".repeat(64),
            sourceMimeType: "image/png", normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 },
        } };
    },
    readArtworkFile(project, digest, id) {
      assert.equal(project, bundle.gameId);
      assert.equal(refs.get(id).fileSha256, digest);
      const { descriptor, path } = media.get(digest);
      return validateImageFile({ ...descriptor, base64: readFileSync(path).toString("base64") });
    },
  };
  const seed = usage(seedStart);
  const path = join(root, "publication.zip");
  const writeStarted = performance.now();
  const written = await writeDeferredPackage(path, artifacts, { bundle, playerConfig, scenes, world: undefined,
    sourceInputFingerprint: bundle.source.inputFingerprint, inputArtifactVersionId: null, playerConfigVersionId: null });
  const write = usage(writeStarted);
  const verifyStarted = performance.now();
  const verified = await verifyDeferredPackage(path);
  const verify = usage(verifyStarted);
  assert.equal(verified.manifest.identities.release, written.manifest.identities.release);
  assert.deepEqual(verified.counts, { scenes: 2050, maps: 0, references: 6150, artworkVersions: 1200, artworkObjects: 1200 });
  console.log(JSON.stringify({ node: process.version, oldGenerationLimitMiB: process.execArgv.find(arg => arg.startsWith("--max-old-space-size="))?.split("=")[1],
    retainedBytes: retained, archiveBytes: written.bytes, counts: verified.counts, seed, write, verify,
    rssInterpretation: "Cumulative process maximum sampled at each phase boundary.", fullCreatorCompilation: false }));
} finally { await rm(root, { recursive: true, force: true }); }
