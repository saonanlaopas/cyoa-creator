// Run from the repository root after pnpm build, with Node 24 and Playwright Chromium.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect } from "playwright/test";

const parent = process.argv[2];
if (!parent) throw new Error("Supply an existing disposable lab directory.");
const reuse = process.argv[3] === "--reuse";
const root = reuse ? resolve(parent) : await mkdtemp(join(resolve(parent), "deferred-renderer-bench-"));
assert(root.split("/").at(-1).startsWith("deferred-renderer-bench-"));
const load = path => import(pathToFileURL(resolve(path)).href);
const requireServer = createRequire(resolve("apps/server/package.json"));
const { unzipSync } = requireServer("fflate");
const { playerFixture, playerConfigInput } = await load("packages/runtime/test/native-player-fixture.ts");
const { peopleFixture } = await load("packages/runtime/test/people-fixture.ts");
const { createNativePlayerConfig, nativeBundleFingerprint, initialWorldState } = await load("packages/runtime/dist/index.js");
const { encodeAssetPng } = await load("packages/persistence/dist/index.js");
const { StoredZipSpoolReader } = await load("apps/server/dist/services/recovery/zip64.js");
const { writeDeferredPackage, verifyDeferredPackage } = await load("apps/server/dist/services/deferred-publication-package.js");
const { deferredPublicationPlayerKit } = await load("apps/server/dist/services/deferred-publication-player.js");

const mib = value => Math.round(value / 1048576 * 100) / 100;
const elapsed = start => Math.round(performance.now() - start);
const fixture = join(root, "release");
const parts = join(root, "png");
const mediaByDigest = new Map(), approvals = new Map();
const shape = [[512, 320], [640, 384], [768, 480], [960, 540], [1280, 720]];
const passages = 2050, count = 1200, portraits = 32;
async function seed() {
  await mkdir(parts);
  await mkdir(fixture);
  for (let image = 0; image < count; image++) {
    const [width, height] = image < portraits ? [320, 400] : shape[image % shape.length];
    const pixels = Buffer.allocUnsafe(width * height * 4);
    let noise = 701 + image * 385;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      noise ^= noise << 13;
      noise ^= noise >>> 17;
      noise ^= noise << 5;
      const band = Math.floor(x / 17 + 11 * Math.sin(y / 100 + image)) % 73;
      const offset = (y * width + x) * 4;
      pixels[offset] = (30 + band * 2 + (noise & 3)) & 255;
      pixels[offset + 1] = (87 + band + ((noise >> 2) & 7) + (image % 59)) & 255;
      pixels[offset + 2] = (131 + band + ((noise >> 5) & 3)) & 255;
      pixels[offset + 3] = image >= portraits || (x > width / 5 && x < width * 4 / 5) ? 255 : 0;
    }
    const { base64, ...descriptor } = encodeAssetPng(width, height, pixels);
    const path = join(parts, descriptor.sha256);
    await writeFile(path, Buffer.from(base64, "base64"), { flag: "wx" });
    mediaByDigest.set(descriptor.sha256, { descriptor, path });
    const ref = { versionId: `approved-${image}`, assetId: `00000000-0000-4000-8000-${String(image).padStart(12, "0")}` };
    approvals.set(ref.versionId, { ref, descriptor });
  }
  const art = [...approvals.values()];
  const pin = index => art[index].ref;
  const { debug: _debug, ...bundle } = playerFixture(passages);
  bundle.world = peopleFixture().world;
  bundle.world.waitUntil = true;
  bundle.world.locations.unshift({ id: "harbor", name: "Harbor", parentId: null, passageId: null, mapImage: null, marker: null, hours: null });
  bundle.world.locations.slice(1).forEach((location, index) => {
    location.parentId = "harbor";
    location.marker = { x: 30 + index * 22, y: 39 + index * 17 };
  });
  bundle.initialState.world = initialWorldState(bundle.world);
  bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
  const playerConfig = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const scenes = bundle.passages.map((passage, index) => ({
    versionId: `scene-${index}`,
    content: {
      schemaId: "cyoa.illustrated-scene", schemaVersion: 1, layout: "illustrated", passageId: passage.id,
      passageVersionId: passage.source.passageVersionId, background: pin(portraits + index % (count - portraits)),
      portraits: [
        { character: "Guide", position: "left", expression: "Ready", image: pin(index % portraits) },
        { character: "Visitor", position: "right", expression: "Curious", image: pin((index + 7) % portraits) },
      ],
      dialogue: [{ speaker: "Guide", text: "The station opens at dawn." }],
    },
  }));
  const artifacts = {
    getVersion(id) {
      const { ref, descriptor } = approvals.get(id);
      return { id, projectId: bundle.gameId, artifactId: `image-asset:${ref.assetId}`, artifactType: "image-asset",
        schemaVersion: 1, content: { schemaId: "cyoa.image-asset", schemaVersion: 1, status: "approved", assetId: ref.assetId,
          baseVersionId: null, reviewedCandidateVersionId: "synthetic", fileSha256: descriptor.sha256, thumbnailSha256: descriptor.sha256,
          metadata: { title: "Fixture", description: "Synthetic display", altText: `Synthetic harbor ${id}`, credit: "Lab fixture", license: "CC0", tags: [] },
          provenance: { kind: "user-upload", sourceName: "private-synthetic.png", sourceSha256: "a".repeat(64),
            sourceMimeType: "image/png", normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 },
        } };
    },
    readArtworkFile(project, digest, id) {
      assert.equal(project, bundle.gameId);
      assert.equal(approvals.get(id).descriptor.sha256, digest);
      const { descriptor, path } = mediaByDigest.get(digest);
      return { ...descriptor, base64: readFileSync(path).toString("base64") };
    },
  };
  const locations = bundle.world.locations.map((location, index) => ({ ...location, mapImage: pin(count - 1 - index) }));
  const start = performance.now();
  const archive = join(root, "publication.zip");
  const written = await writeDeferredPackage(archive, artifacts, { bundle, playerConfig, scenes,
    world: { versionId: "world-fixture", presentation: bundle.world, content: { locations } },
    sourceInputFingerprint: bundle.source.inputFingerprint, inputArtifactVersionId: null, playerConfigVersionId: null });
  const writeMs = elapsed(start);
  const verifyStart = performance.now();
  const verified = await verifyDeferredPackage(archive);
  const verifyMs = elapsed(verifyStart);
  assert.equal(verified.manifest.identities.release, written.manifest.identities.release);
  assert.deepEqual(verified.counts, { scenes: passages, maps: 4, references: passages * 3 + 4, artworkVersions: count, artworkObjects: count });
  const reader = await StoredZipSpoolReader.open(archive, 1_100_000_000, "zip32");
  try {
    for (const name of reader.names()) {
      const path = join(fixture, name);
      await mkdir(dirname(path), { recursive: true });
      await pipeline(reader.read(name), createWriteStream(path, { flags: "wx" }));
    }
  } finally { await reader.close(); }
  const kit = await writeKit();
  await rm(parts, { recursive: true });
  return { counts: verified.counts, release: written.manifest.identities.release, archiveBytes: written.bytes, kitBytes: kit.byteLength,
    gameplayBytes: written.manifest.gameplay.bytes, writeMs, verifyMs };
}

async function writeKit() {
  const kit = await deferredPublicationPlayerKit();
  for (const [name, bytes] of Object.entries(unzipSync(kit))) {
    const path = join(fixture, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  return kit;
}

function rss(pid) {
  const raw = execFileSync("ps", ["-eo", "pid,ppid,rss,args"], { encoding: "utf8" }).trim().split("\n").slice(1);
  const list = raw.map(row => row.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, id, parent, kib, args]) => ({ id: Number(id), parent: Number(parent), bytes: Number(kib) * 1024,
      renderer: args.includes("--type=renderer") }));
  const children = new Set([pid]);
  for (let n = 0; n < list.length; n++) for (const row of list) if (children.has(row.parent)) children.add(row.id);
  const tree = list.filter(row => children.has(row.id));
  return { treeMiB: mib(tree.reduce((sum, row) => sum + row.bytes, 0)),
    renderersMiB: tree.filter(row => row.renderer).map(row => mib(row.bytes)).sort((a, b) => b - a) };
}

async function init(context) {
  await context.addInitScript(() => {
    const decode = globalThis.createImageBitmap;
    const close = ImageBitmap.prototype.close;
    const live = new WeakMap();
    addEventListener("cyoa-deferred-launch", ({ detail }) => { globalThis.labLaunch = detail; });
    globalThis.labFiles = { opened: 0, media: 0, bytes: 0 };
    const fileStream = File.prototype.stream;
    File.prototype.stream = function () {
      globalThis.labFiles.opened++;
      globalThis.labFiles.bytes += this.size;
      if (/^[a-f0-9]{64}\.png$/.test(this.name)) globalThis.labFiles.media++;
      return fileStream.call(this);
    };
    globalThis.labCaches = {};
    addEventListener("cyoa-deferred-cache", ({ detail }) => {
      const current = globalThis.labCaches[detail.cache] ??= { highWaterBytes: 0, highWaterEntries: 0, evicted: 0 };
      current.highWaterBytes = Math.max(current.highWaterBytes, detail.retainedBytes);
      current.highWaterEntries = Math.max(current.highWaterEntries, detail.entries);
      current.evicted += detail.evicted;
    });
    const stats = globalThis.labBitmaps = { open: 0, closed: 0, peakConcurrent: 0, peakPixels: 0, live: 0, encodedHighWaterInput: 0 };
    globalThis.createImageBitmap = async (...args) => {
      stats.encodedHighWaterInput = Math.max(stats.encodedHighWaterInput, args[0].size ?? 0);
      const bitmap = await decode(...args);
      live.set(bitmap, bitmap.width * bitmap.height);
      stats.open++;
      stats.live++;
      stats.peakConcurrent = Math.max(stats.peakConcurrent, stats.live);
      stats.peakPixels = Math.max(stats.peakPixels, live.get(bitmap));
      return bitmap;
    };
    ImageBitmap.prototype.close = function () {
      if (live.delete(this)) { stats.closed++; stats.live--; }
      return close.call(this);
    };
  });
}

function distribution(values) {
  const ordered = values.toSorted((a, b) => a - b);
  return { n: values.length, p50: ordered[Math.ceil(values.length * .5) - 1], p95: ordered[Math.ceil(values.length * .95) - 1], max: ordered.at(-1) };
}

let browserServer, browser, server, sampler;
try {
  const sidecar = join(root, "corpus.json");
  const corpus = reuse ? JSON.parse(readFileSync(sidecar, "utf8")) : await seed();
  if (reuse) corpus.kitBytes = (await writeKit()).byteLength;
  else await writeFile(sidecar, JSON.stringify({ ...corpus, slowDigest: approvals.get(`approved-${portraits + 122}`).descriptor.sha256 }));
  const slowDigest = reuse ? corpus.slowDigest : approvals.get(`approved-${portraits + 122}`).descriptor.sha256;
  console.error("Prepared validated corpus", corpus.archiveBytes, root);
  if (process.argv.includes("--seed-only")) process.exit(0);
  let phase = "cold", delay = 0, slow = false, requests = [];
  server = createServer(async (request, response) => {
    const path = request.url?.slice("/releases/lab/".length) ?? "";
    if (!request.url?.startsWith("/releases/lab/") || !/^[a-z0-9_./-]+$/.test(path) || path.split("/").includes("..")) {
      response.writeHead(404).end(); return;
    }
    const disk = join(fixture, path);
    try {
      const size = (await stat(disk)).size;
      const entry = { phase, path, bytes: size, aborted: false, completed: false };
      requests.push(entry);
      response.once("close", () => { entry.aborted = !response.writableFinished; });
      response.once("finish", () => { entry.completed = true; });
      const media = path.startsWith("media/");
      if (media && delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (response.destroyed) return;
      response.writeHead(200, {
        "Content-Length": size, "Content-Type": path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "text/javascript"
          : path.endsWith(".css") ? "text/css" : path.endsWith(".png") ? "image/png" : "application/json",
      });
      if (media && slow) {
        for await (const chunk of createReadStream(disk, { highWaterMark: 32 * 1024 })) {
          if (response.destroyed) return;
          response.write(chunk);
          await new Promise(resolve => setTimeout(resolve, 55));
        }
        response.end();
      } else await pipeline(createReadStream(disk), response);
    } catch {
      if (!response.headersSent) response.writeHead(404).end();
      else response.destroy();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/releases/lab/index.html`;
  browserServer = await chromium.launchServer();
  browser = await chromium.connect(browserServer.wsEndpoint());
  const pid = browserServer.process().pid;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await init(context);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const cdp = await context.newCDPSession(page);
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  const checkpoints = [];
  const sample = async label => {
    const stats = await cdp.send("Runtime.getHeapUsage");
    const canvas = await page.locator("canvas").evaluateAll(nodes => nodes.map(node => node.width * node.height));
    checkpoints.push({ label, ...rss(pid), heapMiB: mib(stats.usedSize), canvasPixels: canvas.reduce((sum, pixels) => sum + pixels, 0) });
  };
  const sampledRss = [];
  sampler = setInterval(() => { sampledRss.push(rss(pid)); }, 300);
  const art = page.getByRole("region", { name: "Illustrated scene" });
  const background = index => art.getByRole("img", { name: `Synthetic harbor approved-${portraits + index}`, exact: true });
  const view = name => page.getByRole("navigation", { name: "World views" }).getByRole("button", { name, exact: true });
  const next = index => page.getByRole("button", { name: `Continue ${index}`, exact: true });
  const button = name => page.getByRole("button", { name, exact: true });
  const clock = page.getByLabel("Game time");
  const cold = performance.now();
  await page.goto(url);
  await page.getByRole("heading", { name: "Passage 0", exact: true }).waitFor();
  await view("Explore").waitFor();
  const coldControlsMs = elapsed(cold);
  await art.locator("canvas").nth(2).waitFor();
  const coldArtMs = elapsed(cold);
  const coldCore = await page.evaluate(() => globalThis.labLaunch);
  const coldRequests = requests.filter(request => request.phase === "cold" && request.completed).map(request => request.path);
  assert.equal(coldRequests.filter(path => path.startsWith("media/")).length, 3);
  await sample("cold");
  phase = "actions";
  await page.getByText("Wait…", { exact: true }).click();
  await button("Wait until…").click();
  await page.getByLabel("Day", { exact: true }).selectOption("1");
  await page.getByLabel("Target game time").fill("00:30");
  await button("Confirm wait").click();
  await expect(clock).toHaveText("Day 2 · 00:00");
  await button("Continue after result").click();
  await button("Hear the warning · 0 min").click();
  await button("Confirm action").click();
  await button("Continue after result").click();
  await button("Answer the signal · 0 min").click();
  await button("Confirm action").click();
  await button("Continue after result").click();
  await view("Map").click();
  const map = page.getByRole("region", { name: "World map" });
  await map.locator("canvas").waitFor();
  await map.getByRole("button", { name: "Inspect cafe" }).press("Enter");
  await button("Travel to cafe · 15 min").click();
  await button("Confirm action").click();
  await page.getByRole("heading", { name: "Passage 1", exact: true }).waitFor();
  await expect(clock).toHaveText("Day 2 · 00:15");
  await view("Decisions").click();

  const transitions = [], controls = [];
  phase = "traversal";
  for (let step = 2; step <= 121; step++) {
    const start = performance.now();
    await next(step).click();
    if (step === 2) await view("Decisions").click();
    await next(step + 1).waitFor();
    controls.push(elapsed(start));
    await background(step).waitFor();
    await art.locator("canvas").nth(2).waitFor();
    transitions.push(elapsed(start));
    if ([25, 50, 75, 100, 121].includes(step)) await sample(`passage-${step}`);
  }

  phase = "warm";
  await page.getByText("Game menu", { exact: true }).click();
  await button("Save game").click();
  await page.getByLabel("Save name").fill("Renderer benchmark");
  const saveStart = performance.now();
  await button("Create save").click();
  await page.getByText("Saved “Renderer benchmark”.").waitFor();
  const manualSaveMs = elapsed(saveStart);
  const warm = performance.now();
  await button("Rewind").click();
  await background(120).waitFor();
  await art.locator("canvas").nth(2).waitFor();
  const warmMs = elapsed(warm);
  await button("Load game").click();
  await page.getByRole("dialog").getByRole("button", { name: "Load", exact: true }).click();
  await page.getByText("Loaded “Renderer benchmark”.").waitFor();
  await background(121).waitFor();
  await sample("load-manual");

  phase = "map-swaps";
  const area = map.getByLabel("Area");
  for (let repeat = 0; repeat < 4; repeat++) {
    await view("Map").click();
    for (const name of ["cafe", "home", "harbor"]) {
      await area.selectOption(name);
      await map.locator("canvas").waitFor();
      await map.getByRole("img", { name: /Synthetic harbor/ }).waitFor();
    }
    await page.getByRole("button", { name: /Back to (decisions|exploration)/ }).click();
    await background(121).waitFor();
  }
  await sample("map-swaps");

  phase = "slow";
  delay = 650;
  slow = true;
  const slowStart = performance.now();
  await next(122).click();
  await next(123).waitFor();
  const slowControlsMs = elapsed(slowStart);
  const firstSlowMedia = slowDigest;
  const started = performance.now();
  while (!requests.some(request => request.phase === "slow" && request.path === `media/${firstSlowMedia}.png`)) {
    assert(performance.now() - started < 5000, "slow foreground request did not start");
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  await next(123).click();
  const rapid = elapsed(slowStart);
  await background(123).waitFor();
  await art.locator("canvas").nth(2).waitFor();
  assert.equal(await background(122).count(), 0);
  const slowFinalArtMs = elapsed(slowStart);
  assert(requests.some(request => request.phase === "slow" && request.path === `media/${firstSlowMedia}.png` && request.aborted));
  delay = 0;
  slow = false;

  phase = "second-tab";
  const mobile = await context.newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(url);
  await mobile.getByText("Autosave restored.").waitFor();
  await mobile.locator(".deferred-scene canvas").nth(2).waitFor();
  await sample("two-tabs");
  await mobile.close();
  await page.waitForTimeout(5_000);
  await sample("idle-5s");
  await page.waitForTimeout(15_000);
  await sample("idle-20s");
  await view("Map").click();
  await map.locator("canvas").waitFor();
  await sample("scene-surfaces-released");
  const bitmaps = await page.evaluate(() => globalThis.labBitmaps);
  const caches = await page.evaluate(() => globalThis.labCaches);
  assert.equal(bitmaps.live, 0);
  assert.equal(bitmaps.open, bitmaps.closed);
  assert.equal(bitmaps.peakConcurrent, 1);
  assert.deepEqual(errors, []);
  clearInterval(sampler);
  await context.close();
  console.error("Completed hosted browser journey");

  const offline = await browser.newContext({ offline: true, viewport: { width: 390, height: 844 }, hasTouch: true });
  await init(offline);
  const local = await offline.newPage();
  const remote = [];
  local.on("request", request => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
  const localStart = performance.now();
  await local.goto(pathToFileURL(join(fixture, "index.html")).href);
  const folder = local.locator("input[type=file]");
  await folder.waitFor();
  const launcherMs = elapsed(localStart);
  const localCdp = await offline.newCDPSession(local);
  const { root: document } = await localCdp.send("DOM.getDocument");
  const { nodeId } = await localCdp.send("DOM.querySelector", { nodeId: document.nodeId, selector: "input[type=file]" });
  const selectStart = performance.now();
  // The Chromium process shares the lab filesystem. Give it the directory path directly.
  await localCdp.send("DOM.setFileInputFiles", { nodeId, files: [fixture] });
  await local.getByRole("heading", { name: "Passage 0", exact: true }).waitFor();
  const controlsAfterSelectMs = elapsed(selectStart);
  await local.locator(".deferred-scene canvas").nth(2).waitFor();
  const artAfterSelectMs = elapsed(selectStart);
  const fileReads = await local.evaluate(() => globalThis.labFiles);
  assert.equal(fileReads.media, 3);
  assert.deepEqual(remote, []);
  const offlineMeasurement = { launcherMs, controlsAfterSelectMs, artAfterSelectMs, fileReads, memory: rss(pid), remoteRequests: remote.length };
  await offline.close();

  console.log(JSON.stringify({
    chromium: browser.version(), node: process.version, corpus, coldControlsMs, coldArtMs, coldCore, coldRequests, offline: offlineMeasurement,
    transitionsMs: distribution(transitions), nextControlsMs: distribution(controls), warmRewindArtworkMs: warmMs, manualSaveMs,
    slow: { firstControlsMs: slowControlsMs, secondChoiceCommittedMs: rapid, finalArtworkMs: slowFinalArtMs, delayMs: 650, nominalKiBPerSecond: 582 },
    memory: {
      peakPeriodicTreeMiB: Math.max(...sampledRss.map(sample => sample.treeMiB)),
      peakTreeMiB: Math.max(...sampledRss.map(sample => sample.treeMiB), ...checkpoints.map(sample => sample.treeMiB)),
      checkpoints, bitmaps, caches,
    },
    reads: Object.fromEntries([...new Set(requests.map(request => request.phase))].map(name => {
      const matched = requests.filter(request => request.phase === name);
      const art = matched.filter(request => request.path.startsWith("media/"));
      return [name, { files: matched.length, media: art.length, completedMediaBytes: art.filter(request => request.completed).reduce((sum, request) => sum + request.bytes, 0),
        abortedMedia: art.filter(request => request.aborted).length }];
    })),
  }, null, 2));
} finally {
  clearInterval(sampler);
  await browser?.close();
  await browserServer?.close();
  server?.closeAllConnections();
  server?.close();
  if (!reuse && !process.argv.includes("--keep")) await rm(root, { recursive: true, force: true });
}
