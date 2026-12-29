import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, link } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const fromRepo = relative => import(pathToFileURL(join(repository, relative)).href);
const serverRequire = createRequire(join(repository, "apps/server/package.json"));
const sharp = serverRequire("sharp");
const { build } = serverRequire("esbuild"), { unzipSync } = serverRequire("fflate");
const { playerFixture, playerConfigInput } = await fromRepo("packages/runtime/test/native-player-fixture.ts");
const { peopleFixture } = await fromRepo("packages/runtime/test/people-fixture.ts");
const { nativeBundleFingerprint, createNativePlayerConfig, loadNativeGame, NATIVE_PUBLICATION_PAYLOAD_ID, initialWorldState } = await fromRepo("packages/runtime/src/index.ts");
const { PublicationExportService } = await fromRepo("apps/server/src/services/publication-export-service.ts");
const { openDatabase, PortableProjectRepository } = await fromRepo("packages/persistence/src/index.ts");

const variantOnly = ["--add-directory", "--add-bitmap"].includes(process.argv[2]);
const localDirectory = process.argv[2] === "--add-directory";
const parent = resolve(process.argv[2] ?? ".");
const count = Number(process.argv[3] ?? 2048);
const matched = Number(process.argv[4] ?? 120);
assert(variantOnly || (Number.isSafeInteger(count) && count >= matched && count <= 2500 && matched >= 24 && matched <= 145));
const root = variantOnly ? resolve(process.argv[3]) : await mkdtemp(join(parent, "pf024b1-disposable-"));
assert(root.split("/").at(-1).startsWith("pf024b1-disposable-"));
const media = join(root, "raw");
if (!variantOnly) await mkdir(media);
console.error("Disposable fixture", root);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const safeJson = value => JSON.stringify(value).replaceAll("<", "\\u003c");
const assets = {};
const sizes = [[640, 384], [800, 450], [1024, 576], [720, 480], [1280, 720]];
sharp.concurrency(2);

async function raster(id, width, height, seed, role) {
  let entropy = seed;
  const pixels = Buffer.allocUnsafe(width * height * 3);
  const horizon = height * (.39 + (seed % 11) / 90);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    entropy ^= entropy << 13; entropy ^= entropy >>> 17; entropy ^= entropy << 5;
    const ridge = horizon + 40 * Math.sin(x / (width / 9) + seed) + 19 * Math.cos(x / (width / 31) - seed);
    const shadow = y > ridge ? 35 : 0;
    const center = role === "portrait" && Math.hypot((x - width / 2) * 1.4, y - height * .46) < width * .38 ? 54 : 0;
    const road = role === "map" && ((x + y * 2) % 77 < 4 || (x - y + width) % 95 < 4) ? 71 : 0;
    const grain = entropy & 15, variation = Math.trunc((x / width + y / height) * 30) + seed % 57;
    const offset = (y * width + x) * 3;
    pixels[offset] = 47 + variation - shadow + center + road + grain;
    pixels[offset + 1] = 77 + variation - shadow + center + road + grain;
    pixels[offset + 2] = 120 + variation - shadow + center + grain;
  }
  const image = await sharp(pixels, { raw: { width, height, channels: 3 } }).png({ palette: true, colours: 128, dither: 0, compressionLevel: 4 }).toBuffer();
  const digest = sha(image);
  assets[id] = { digest, bytes: image.length, width, height, altText: `${role} ${id}`, credit: "Disposable synthetic artwork", license: "CC0 fixture" };
  await writeFile(join(media, `${digest}.png`), image, { flag: "wx" });
}
const portraitCount = 64;
if (!variantOnly) {
  for (let i = 0; i < count; i++) await raster(`bg-${i}`, ...sizes[i % sizes.length], 1253 + i * 37, "background");
  for (let i = 0; i < portraitCount; i++) await raster(`portrait-${i}`, 320, 384, 62947 + i * 43, "portrait");
  await raster("map-town", 1024, 768, 69331, "map");
}

function scenarios(size) {
  const scenes = {};
  for (let i = 0; i < size; i++) scenes[`passage-${i}`] = {
    background: `bg-${i}`, portraits: [
      { id: `portrait-${i % portraitCount}`, character: "Guide", side: "left" },
      { id: `portrait-${(i + 7) % portraitCount}`, character: "Traveler", side: "right" },
    ],
    dialogue: "The signal marks the next crossing.",
    ...(i < size - 1 && { next: `bg-${i + 1}` }),
  };
  return scenes;
}

const tinyDisplay = await sharp({ create: { width: 1, height: 1, channels: 3, background: "#778" } }).png().toBuffer();
const ref = async (id, embed = true) => {
  const { digest, altText, credit, license } = assets[id];
  const buffer = embed ? await readFile(join(media, `${digest}.png`)) : tinyDisplay;
  return { id, altText, credit, license, dataUrl: `data:image/png;base64,${buffer.toString("base64")}` };
};
async function game(size, eager) {
  const bundle = playerFixture(size);
  bundle.gameId = `disposable-pf024b1-${size}`;
  bundle.world = structuredClone(peopleFixture().world);
  bundle.world.locations.unshift({ id: "town", name: "Harbor", parentId: null, passageId: null, mapImage: "map-town", marker: null, hours: null });
  bundle.world.locations.slice(1).forEach((location, i) => {
    location.parentId = "town";
    location.marker = { x: 20 + 30 * i, y: 35 + 17 * i };
  });
  bundle.world.connections.push({ id: "cafe-station", from: "cafe", to: "station", minutes: 20 });
  bundle.world.waitUntil = true;
  bundle.world.assets = [await ref("map-town", eager)];
  bundle.initialState.world = initialWorldState(bundle.world);
  const scenes = scenarios(size);
  if (eager) {
    const ids = new Set(Object.values(scenes).flatMap(scene => [scene.background, ...scene.portraits.map(portrait => portrait.id)]));
    bundle.illustratedPresentation = {
      schemaId: "cyoa.illustrated-presentation", schemaVersion: 1, assets: await Promise.all([...ids].map(id => ref(id))),
      scenes: Object.entries(scenes).map(([passageId, scene]) => ({
        passageId, background: scene.background,
        portraits: scene.portraits.map(portrait => ({ character: portrait.character, expression: "attentive", position: portrait.side, image: portrait.id })),
        dialogue: [{ speaker: "Guide", text: scene.dialogue }],
      })),
    };
  }
  bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
  const config = createNativePlayerConfig({ ...playerConfigInput(bundle), rewindPolicy: { kind: "bounded-last-n", steps: 20 } }, bundle);
  return { bundle, config, scenes };
}

const nativePath = join(repository, "apps/web/src/features/player");
const styles = join(nativePath, "illustrated-scene.css");
const appAssets = await build({
  stdin: { contents: `import ${JSON.stringify(styles)}; import { openNativePublicationJson } from "@story-to-cyoa/runtime";
import { mountPublishedPlayer } from "./published-player.tsx";
mountPublishedPlayer(async () => openNativePublicationJson({ payload: document.getElementById("pf-bundle").textContent }));`,
  resolveDir: join(repository, "apps/web/src"), loader: "ts", sourcefile: "bench-entry.ts" },
  bundle: true, write: false, outdir: "pf-bench-assets", format: "iife", minify: true, platform: "browser",
  jsx: "automatic", conditions: ["development", "browser"], nodePaths: [join(repository, "apps/web/node_modules")],
  plugins: [{ name: "disposable-native-renderer-adapter", setup(builder) {
    builder.onLoad({ filter: /(?:NativePlayer|PlayerWorldActions)\.tsx$/ }, async ({ path }) => {
      const native = await readFile(path, "utf8");
      const scene = path.endsWith("/NativePlayer.tsx");
      const original = scene ? '{!focusedOutcome && !secondaryView && installation.illustratedPresentation && <IllustratedScene presentation={installation.illustratedPresentation} passageId={view.passage.id} />}'
        : '<img src={image.dataUrl} alt={image.altText} onError={() => setFailed(old => [...old, image.id])} />';
      const replacement = scene ? '{!focusedOutcome && !secondaryView && <DeferredScene passageId={view.passage.id} />}' : '<DeferredImage assetId={image.id} alt={image.altText} onError={() => setFailed(old => [...old, image.id])} />';
      assert(native.includes(original), `Unexpected reviewed source at ${path}`);
      return { contents: `import { ${scene ? "DeferredScene" : "DeferredImage"} } from ${JSON.stringify(join(here, "deferred.tsx"))};\n` + native.replace(original, replacement), loader: "tsx" };
    });
  } }],
});
const playerJs = appAssets.outputFiles.find(file => file.path.endsWith(".js")).contents;
const playerCss = appAssets.outputFiles.find(file => file.path.endsWith(".css")).contents;
const deliveryScript = 'parent.postMessage(document.getElementById("bytes").textContent,"*")';
const deliveryCsp = createHash("sha256").update(deliveryScript).digest("base64");
async function createDeferred(name, size, carrier) {
  const { bundle, config, scenes } = await game(size, false);
  const refs = new Set(["map-town", ...Object.values(scenes).flatMap(scene => [scene.background, ...scene.portraits.map(portrait => portrait.id)])]);
  const inventory = Object.fromEntries([...refs].map(id => [id, assets[id]]));
  const dir = join(root, name);
  await mkdir(join(dir, "media"), { recursive: true });
  const gameplay = safeJson({ bundle, config });
  const catalog = safeJson({ artwork: inventory, scenes, carrier });
  const policy = carrier === "folder" ? "connect-src 'none';frame-src file:" : "connect-src 'self';frame-src 'none'";
  const index = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'self' file:;style-src 'self' file: 'unsafe-inline';img-src blob:;${policy};object-src 'none';base-uri 'none';form-action 'none'"><title>Disposable B1 native player</title><link rel="stylesheet" href="./player.css"></head><body><div id="root"></div><script id="pf-bundle" type="application/json">${gameplay}</script><script id="artwork-catalog" type="application/json">${catalog}</script><script src="./player.js" defer></script></body></html>`;
  await writeFile(join(dir, "index.html"), index);
  await writeFile(join(dir, "player.css"), playerCss);
  await writeFile(join(dir, "player.js"), playerJs);
  let deliveryBytes = 0;
  for (const digest of new Set(Object.values(inventory).map(item => item.digest))) {
    const source = join(media, `${digest}.png`);
    if (carrier === "http") {
      await link(source, join(dir, "media", `${digest}.png`));
    } else {
      const data = await readFile(source);
      const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'sha256-${deliveryCsp}'"><script id="bytes" type="application/octet-stream">${data.toString("base64")}</script><script>${deliveryScript}</script>`;
      await writeFile(join(dir, "media", `${digest}.html`), html);
      deliveryBytes += Buffer.byteLength(html);
    }
  }
  const binaryBytes = Object.values(inventory).reduce((sum, asset) => sum + asset.bytes, 0);
  const startupBytes = Buffer.byteLength(index) + playerJs.byteLength + playerCss.byteLength;
  return {
    name, carrier, artObjects: refs.size, artReferences: size * 3 + 1, bundleFingerprint: bundle.bundleFingerprint,
    binaryBytes, gameplayBytes: Buffer.byteLength(gameplay), catalogBytes: Buffer.byteLength(catalog), startupBytes,
    extractedBytes: startupBytes + (carrier === "folder" ? deliveryBytes : binaryBytes),
  };
}

async function legacy() {
  const { bundle, config } = await game(matched, true);
  const database = openDatabase();
  try {
    const service = new PublicationExportService(new PortableProjectRepository(database), { compile: () => ({ bundle, playerConfig: config }) });
    loadNativeGame(bundle);
    const output = [];
    for (const format of ["standalone", "static", "compact"]) {
      const start = performance.now();
      const dir = join(root, format);
      await mkdir(dir);
      const publication = format === "standalone" ? await service.exportStandalone("fixture")
        : format === "static" ? await service.exportStatic("fixture") : await service.exportCompact("fixture");
      const buildMs = performance.now() - start;
      const files = "html" in publication ? { "index.html": Buffer.from(publication.html) } : unzipSync(publication.bytes);
      for (const [path, bytes] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), bytes);
      }
      output.push({ format, buildMs, packageBytes: publication.bytes?.length ?? files["index.html"].length,
        extractedBytes: Object.values(files).reduce((sum, file) => sum + file.length, 0), bundleFingerprint: bundle.bundleFingerprint });
    }
    return output;
  } finally { database.close(); }
}

async function createCarrierVariant() {
  const name = localDirectory ? "large-directory" : "large-bitmap-http";
  const output = join(root, name);
  await mkdir(output);
  const template = await readFile(join(root, "large-http/index.html"), "utf8");
  const catalog = /(<script id="artwork-catalog" type="application\/json">)([^<]+)(<\/script>)/g;
  let objectDigests;
  const indexed = template.replace(catalog, (_whole, opening, value, closing) => {
    const parsed = JSON.parse(value);
    assert.equal(parsed.carrier, "http");
    objectDigests = new Set(Object.values(parsed.artwork).map(item => item.digest));
    return opening + safeJson(localDirectory ? { ...parsed, carrier: "directory" } : { ...parsed, decoder: "bitmap" }) + closing;
  });
  const html = localDirectory ? indexed.replace("connect-src 'self';frame-src 'none'", "connect-src 'none';frame-src 'none'")
    .replace('<div id="root">', '<label>Choose artwork media folder <input id="artwork-directory" type="file" webkitdirectory multiple></label><p id="artwork-directory-status" role="status"></p><div id="root">') : indexed;
  assert(objectDigests?.size > 0);
  await mkdir(join(output, "media"));
  for (const digest of objectDigests) {
    assert(/^[0-9a-f]{64}$/.test(digest));
    await link(join(media, `${digest}.png`), join(output, "media", `${digest}.png`));
  }
  await writeFile(join(output, "index.html"), html);
  await writeFile(join(output, "player.js"), playerJs);
  await writeFile(join(output, "player.css"), playerCss);
  console.log(JSON.stringify({ name, artObjects: objectDigests.size, startupBytes: Buffer.byteLength(html) + playerJs.length + playerCss.length }));
}

async function createOriginalFixtures() {
  const formats = [
    await createDeferred("matched-folder", matched, "folder"),
    await createDeferred("matched-http", matched, "http"),
    await createDeferred("large-folder", count, "folder"),
    await createDeferred("large-http", count, "http"),
  ];
  const meta = {
    matched, count, formats, legacy: await legacy(),
    largeV1Rejection: "IllustratedPresentation v1 has at most 200 artwork rows. Large deferred fixture intentionally does not construct a v1 inline projection.",
    startupPayloadId: NATIVE_PUBLICATION_PAYLOAD_ID,
  };
  await writeFile(join(root, "fixture.json"), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify({ root, ...meta }));
}
if (variantOnly) await createCarrierVariant();
else await createOriginalFixtures();
