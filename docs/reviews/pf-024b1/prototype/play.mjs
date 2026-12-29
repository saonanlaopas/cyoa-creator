import assert from "node:assert/strict";
import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(process.argv[2] ?? "");
assert(root.split(sep).at(-1).startsWith("pf024b1-disposable-"));
const fixture = JSON.parse(await readFile(join(root, "fixture.json"), "utf8"));
const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");
const { continuePlayerResult, openPlayerWait, showPlayerWorldView, useGameMenu, playerRail } =
  await import(pathToFileURL(join(process.cwd(), "e2e/helpers/player-interaction.ts")).href);
const rounds = Number(process.env.PF024B1_ROUNDS ?? 3);
const delayMs = Number(process.env.PF024B1_HTTP_DELAY_MS ?? 0);
const chunkDelayMs = Number(process.env.PF024B1_HTTP_CHUNK_DELAY_MS ?? 0);
const lastPassage = Number(process.env.PF024B1_LAST_PASSAGE ?? 17);
const profileBrowser = process.env.PF024B1_PROFILE_BROWSER === "1";
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 7);
assert(Number.isSafeInteger(lastPassage) && lastPassage >= 17 && lastPassage < fixture.count - 1);
const png = /\.png$/;
const type = (file) => file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".json") ? "application/json" : png.test(file) ? "image/png" : "text/html";
const bytes = paths => Object.values(paths).reduce((sum, value) => sum + value, 0);

const variants = process.env.PF024B1_VARIANTS?.split(",") ?? ["standalone", "static", "compact", "matched-folder", "matched-http", "large-folder", "large-http"];
let fault = null;
const available = new Set(["static", "matched-http", "large-http", "large-bitmap-http"]);
const server = createServer(async (request, reply) => {
  const parsed = new URL(request.url, "http://127.0.0.1");
  const match = /^\/nested\/([a-z-]+)\/([a-zA-Z0-9./-]*)$/.exec(parsed.pathname);
  if (!match || !available.has(match[1]) || match[2].split("/").includes("..")) { reply.writeHead(404).end(); return; }
  const path = join(root, match[1], match[2] || "index.html");
  const media = match[2].startsWith("media/");
  try {
    if (fault && media) {
      await delay(fault.delay);
      if (fault.missing.some(name => path.endsWith(name))) { reply.writeHead(404).end(); return; }
      if (path.endsWith(fault.corrupt)) {
        const changed = await readFile(path);
        changed[changed.length - 25] ^= 1;
        reply.writeHead(200, { "content-type": "image/png", "content-length": changed.length, "cache-control": "no-store" }).end(changed);
        return;
      }
    }
    const size = statSync(path).size;
    if (media && delayMs && !fault) await delay(delayMs);
    if (reply.destroyed) return;
    reply.writeHead(200, { "content-type": type(path), "content-length": size, "cache-control": "no-store" });
    const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
    if (!media || !chunkDelayMs) { stream.on("error", () => reply.destroy()).pipe(reply); return; }
    reply.once("close", () => stream.destroy());
    for await (const chunk of stream) {
      if (reply.destroyed) return;
      if (!reply.write(chunk)) await Promise.race([once(reply, "drain"), once(reply, "close")]);
      await delay(chunkDelayMs);
    }
    reply.end();
  } catch { if (reply.headersSent) reply.destroy(); else reply.writeHead(404).end(); }
});
await new Promise(finish => server.listen(0, "127.0.0.1", finish));
const port = server.address().port;
const address = name => available.has(name)
  ? `http://127.0.0.1:${port}/nested/${name}/index.html` : pathToFileURL(join(root, name, "index.html")).href;

function chromeTreeRss(byType = false) {
  const rows = new Map();
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const raw = readFileSync(`/proc/${pid}/status`, "utf8");
      rows.set(Number(pid), { parent: Number(raw.match(/^PPid:\s+(\d+)/m)?.[1]), rss: Number(raw.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) });
    } catch { /* A process can exit during sampling. */ }
  }
  const children = [...rows.keys()].filter(pid => rows.get(pid).parent === process.pid);
  for (const id of children) for (const [pid, row] of rows) if (row.parent === id) children.push(pid);
  if (!byType) return children.reduce((sum, id) => sum + rows.get(id).rss, 0);
  const groups = {};
  for (const id of children) {
    try {
      const kind = readFileSync(`/proc/${id}/cmdline`, "utf8").match(/--type=([a-z-]+)/)?.[1] ?? "browser";
      groups[kind] = (groups[kind] ?? 0) + rows.get(id).rss;
    } catch { /* A process can exit during sampling. */ }
  }
  return groups;
}

const sceneReady = page => page.waitForFunction(() => {
  const images = [...document.querySelectorAll(".scene-stage img, .scene-stage canvas[role=img]")];
  return images.length === 3 && images.every(img => img instanceof HTMLCanvasElement
    ? img.dataset.ready === "yes" : img.complete && img.naturalWidth > 0);
});
const head = (page, name) => page.getByRole("heading", { level: 1, name, exact: true });
const clock = page => playerRail(page).getByLabel("Game time");
const clockIs = (page, text) => page.waitForFunction(expected => document.querySelector('[aria-label="Game time"]')?.textContent === expected, text);

async function readSave(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("story-to-cyoa-native-player-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const save = await new Promise((resolve, reject) => {
        const request = db.transaction("autosaves", "readonly").objectStore("autosaves").getAll();
        request.onsuccess = () => resolve(request.result[0]?.value);
        request.onerror = () => reject(request.error);
      });
      return save && { sequence: save.sequence, state: save.state, history: save.history };
    } finally { db.close(); }
  });
}

async function doChoice(page, index) {
  const choice = page.getByRole("button", { name: `Continue ${index}`, exact: true });
  if (!await choice.isVisible()) await showPlayerWorldView(page, "Decisions");
  const started = performance.now();
  await choice.click();
  await head(page, `Passage ${index}`).waitFor();
  const gameplayMs = performance.now() - started;
  await sceneReady(page);
  return { gameplayMs, artMs: performance.now() - started };
}

async function course(page, artworkFolder) {
  assert.equal(await clock(page).textContent(), "Day 1 · 23:50");
  await openPlayerWait(page);
  await page.getByRole("button", { name: "Wait until…", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Wait until" });
  await dialog.getByRole("button", { name: "+60 min", exact: true }).click();
  assert.match(await dialog.getByRole("status").textContent(), /60 min requested/);
  await page.keyboard.press("Escape");
  assert.equal(await dialog.count(), 0);
  assert.equal(await clock(page).textContent(), "Day 1 · 23:50");
  await page.getByRole("button", { name: "Wait until…", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Wait until" });
  await dialog.getByRole("button", { name: "+60 min", exact: true }).click();
  await dialog.getByRole("button", { name: "Confirm wait" }).click();
  await page.getByRole("region", { name: "Action outcome" }).getByText(/Waited 10 minutes/).waitFor();
  await clockIs(page, "Day 2 · 00:00");
  await page.getByText("Progress autosaved.", { exact: true }).waitFor();
  const waited = await readSave(page);
  assert.equal(waited.state.world.minutes, 1440);
  await continuePlayerResult(page);
  await useGameMenu(page, "Rewind");
  await clockIs(page, "Day 1 · 23:50");

  const transitions = [await doChoice(page, 1)];
  await showPlayerWorldView(page, "Map");
  await page.getByRole("img", { name: "map map-town", exact: true }).waitFor();
  await page.waitForFunction(() => [...document.images].some(img => img.alt === "map map-town" && img.complete && img.naturalWidth > 0)
    || Boolean(document.querySelector('canvas[aria-label="map map-town"][data-ready="yes"]')));
  await page.getByRole("button", { name: "Inspect station", exact: true }).click();
  await page.getByRole("button", { name: "Travel to station · 20 min", exact: true }).click();
  await page.getByRole("button", { name: "Confirm action", exact: true }).click();
  await clockIs(page, "Day 2 · 00:10");
  await continuePlayerResult(page);
  await showPlayerWorldView(page, "Explore");
  await head(page, "Passage 2").waitFor();
  await sceneReady(page);

  await useGameMenu(page, "Save game");
  await page.getByLabel("Save name").fill("Harbor checkpoint");
  await page.getByRole("button", { name: "Create save", exact: true }).click();
  await page.getByText("Saved “Harbor checkpoint”.", { exact: true }).waitFor();
  const traveled = await readSave(page);
  assert.equal(traveled.state.world.locationId, "station");
  for (let i = 3; i <= lastPassage; i++) transitions.push(await doChoice(page, i));
  await useGameMenu(page, "Rewind");
  await head(page, `Passage ${lastPassage - 1}`).waitFor();
  await sceneReady(page);
  await useGameMenu(page, "Load game");
  await page.getByRole("button", { name: "Load", exact: true }).click();
  await head(page, "Passage 2").waitFor();
  await sceneReady(page);
  await page.getByText("Loaded “Harbor checkpoint”.", { exact: true }).waitFor();
  assert.deepEqual((await readSave(page)).state, traveled.state);
  await page.reload({ waitUntil: "commit" });
  await page.getByText("Autosave restored.", { exact: true }).waitFor();
  await head(page, "Passage 2").waitFor();
  assert.deepEqual((await readSave(page)).state, traveled.state);
  if (artworkFolder) {
    await page.getByLabel("Choose artwork media folder").setInputFiles(artworkFolder);
    await sceneReady(page);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  return { transitions, gameplay: { waited, traveled } };
}

async function benchmark(name, mobile, round, expected) {
  const browser = await chromium.launch();
  let rssHigh = 0;
  const rss = [];
  const sampler = setInterval(() => {
    const value = chromeTreeRss();
    if (value) rss.push(value);
    rssHigh = Math.max(rssHigh, value);
  }, 125);
  try {
    const context = await browser.newContext({ offline: !available.has(name), viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      ...(mobile && { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }) });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const local = new Map(), forbidden = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (!["file:", "blob:", "data:"].includes(url.protocol) && (url.hostname !== "127.0.0.1" || url.port !== String(port) || /\/api\//.test(url.pathname))) forbidden.push(url.protocol + url.hostname);
        // Track scheduled carrier reads. Browser cache hits may create fewer physical requests.
      local.set(url.pathname, (local.get(url.pathname) ?? 0) + 1);
    });
    const cdp = await context.newCDPSession(page);
    const memoryProfile = {};
    const memorySample = async phase => {
      memoryProfile[phase] = {
        browserRssKiBByType: chromeTreeRss(true),
        jsAndEmbedderBytes: await cdp.send("Runtime.getHeapUsage"),
        dom: await cdp.send("Memory.getDOMCounters"),
      };
    };
    const start = performance.now();
    await page.goto(address(name), { waitUntil: "commit" });
    await head(page, "Passage 0").waitFor({ timeout: 40_000 });
    await playerRail(page).getByRole("button", { name: "Decisions", exact: true }).waitFor();
    const interactiveMs = performance.now() - start;
    let directorySelectionMs = null;
    if (name === "large-directory") {
      const beforeSelection = performance.now();
      await page.getByLabel("Choose artwork media folder").setInputFiles(join(root, name, "media"));
      directorySelectionMs = performance.now() - beforeSelection;
    }
    await sceneReady(page);
    const illustratedMs = performance.now() - start;
    const startupLoads = [...local].filter(([path]) => path.includes("/media/"));
    const startupHeap = await cdp.send("Runtime.getHeapUsage");
    if (profileBrowser) await memorySample("firstScene");
    const prefetch = await page.evaluate(() => window.artworkProbe ?? null);
    const beforeReload = page.reload.bind(page);
    let loader;
    page.reload = async (...args) => {
      loader = await page.evaluate(() => window.artworkProbe ?? null);
      if (profileBrowser) await memorySample("afterRouteBeforeReload");
      return beforeReload(...args);
    };
    const played = await course(page, name === "large-directory" ? join(root, name, "media") : undefined);
    if (profileBrowser) {
      await sceneReady(page);
      await memorySample("afterReload");
      await delay(4000);
      await memorySample("afterIdle");
      await cdp.send("HeapProfiler.collectGarbage");
      await memorySample("afterForcedJsGc");
      try {
        await cdp.send("Memory.simulatePressureNotification", { level: "critical" });
        await delay(1000);
        await memorySample("afterSimulatedBrowserMemoryPressure");
      } catch (error) {
        memoryProfile.pressureProbeError = error.name;
      }
    }
    const id = name.startsWith("large-") ? "large" : "matched";
    if (expected.has(id)) assert.deepEqual(played.gameplay, expected.get(id));
    else expected.set(id, played.gameplay);
    if (name.includes("-")) {
      if (name === "large-directory") assert.equal(startupLoads.length, 0);
      else assert(startupLoads.length >= 3 && startupLoads.length <= 4);
      assert(loader.maximumActive <= 2 && loader.maximumCached <= 8 && loader.maximumDecodedEstimate <= 20 * 1024 * 1024);
      assert(loader.evicted > 0 && loader.prefetches > 0 && loader.verified <= 4 * (lastPassage + 2));
    }
    assert.deepEqual(forbidden, []);
    const profileThirds = Array.from({ length: 3 }, (_, i) => {
      const samples = rss.slice(Math.floor(i * rss.length / 3), Math.floor((i + 1) * rss.length / 3)).sort((a, b) => a - b);
      return { samples: samples.length, medianKiB: samples[Math.floor(samples.length / 2)], peakKiB: samples.at(-1) };
    });
    console.log(JSON.stringify({ kind: "play", name, viewport: mobile ? "mobile" : "desktop", round, browserVersion: browser.version(),
      interactiveMs, illustratedMs, directorySelectionMs, ...startupHeap, peakBrowserTreeKiB: rssHigh, browserRssProfileThirds: profileThirds, httpDelayMs: delayMs, httpChunkDelayMs: chunkDelayMs,
      startupDeferredRequests: startupLoads.length, startupDeferredAttempted: prefetch?.attempted ?? 0,
      deferredRequests: bytes(Object.fromEntries([...local].filter(([path]) => path.includes("/media/")))), transitions: played.transitions,
      playedStateVerified: true, externalRequests: forbidden.length, loader, ...(profileBrowser && { memoryProfile }) }));
  } finally { clearInterval(sampler); await browser.close(); }
}

async function faultRun(name) {
  const home = join(root, name);
  const html = await readFile(join(home, "index.html"), "utf8");
  const meta = JSON.parse(html.match(/<script id="artwork-catalog" type="application\/json">([^<]+)<\/script>/)[1]).artwork;
  const missing = meta["bg-1"].digest, corrupt = meta["bg-0"].digest, map = meta["map-town"].digest;
  const browser = await chromium.launch();
  const folder = name.endsWith("folder");
  const folderFile = id => join(home, "media", `${id}.html`);
  let folderOriginal;
  if (folder) {
    folderOriginal = await Promise.all([corrupt, missing, map].map(id => readFile(folderFile(id), "utf8")));
    const modified = folderOriginal[0].replace(/(<script id="bytes" type="application\/octet-stream">)[A-Za-z0-9+/]/, "$1A");
    assert.equal(modified.length, folderOriginal[0].length);
    assert.notEqual(modified, folderOriginal[0]);
    await writeFile(folderFile(corrupt), modified);
    const { unlink } = await import("node:fs/promises");
    await unlink(folderFile(missing));
    await unlink(folderFile(map));
  } else fault = { missing: [`${missing}.png`, `${map}.png`], corrupt: `${corrupt}.png`, delay: 180 };
  let restored = false;
  const repair = async () => {
    if (folder && !restored) {
      await writeFile(folderFile(corrupt), folderOriginal[0]);
      await writeFile(folderFile(missing), folderOriginal[1]);
      await writeFile(folderFile(map), folderOriginal[2]);
      restored = true;
    }
    fault = null;
  };
  try {
    const context = await browser.newContext({ offline: folder });
    const page = await context.newPage();
    await page.goto(address(name), { waitUntil: "commit" });
    await page.getByText("Artwork unavailable: background bg-0", { exact: true }).waitFor();
    assert.equal(await page.locator('img[data-asset="bg-0"]').count(), 0);
    await showPlayerWorldView(page, "Decisions");
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await head(page, "Passage 1").waitFor();
    await page.getByText("Artwork unavailable: background bg-1", { exact: true }).waitFor();
    await page.getByText("Progress autosaved.", { exact: true }).waitFor();
    const retained = await readSave(page);
    await showPlayerWorldView(page, "Map");
    await page.getByText("Artwork unavailable: map map-town", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Inspect station", exact: true }).click();
    assert(await page.getByRole("button", { name: "Travel to station · 20 min", exact: true }).isEnabled());
    const probe = await page.evaluate(() => window.artworkProbe);
    assert(probe.failed >= 3);
    await repair();
    await page.reload({ waitUntil: "commit" });
    await page.getByText("Autosave restored.", { exact: true }).waitFor();
    await sceneReady(page);
    assert.deepEqual(await readSave(page), retained);
    console.log(JSON.stringify({ kind: "fault", name, sameLengthRejected: true, missingRejected: true, mapRouteAvailableWithoutArtwork: true, repairedReloadPreservedState: true,
      injectedServerDelayMs: folder ? 0 : 180, probe }));
  } finally { await repair(); await browser.close(); }
}

async function rapidRun() {
  const name = "large-http";
  const html = await readFile(join(root, name, "index.html"), "utf8");
  const inventory = JSON.parse(html.match(/<script id="artwork-catalog" type="application\/json">([^<]+)<\/script>/)[1]).artwork;
  const browser = await chromium.launch();
  fault = { missing: [], corrupt: "never", delay: 650 };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const started = page.waitForRequest(request => request.url().endsWith(inventory["bg-1"].digest + ".png"));
    await page.goto(address(name), { waitUntil: "commit" });
    await head(page, "Passage 0").waitFor();
    await showPlayerWorldView(page, "Decisions");
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await started;
    await showPlayerWorldView(page, "Decisions");
    await page.getByRole("button", { name: "Continue 2", exact: true }).click();
    await head(page, "Passage 2").waitFor();
    await sceneReady(page);
    const probe = await page.evaluate(() => window.artworkProbe);
    assert(probe.canceled > 0);
    assert.equal(await page.locator('img[data-asset="bg-1"]').count(), 0);
    assert.equal(await page.locator('img[data-asset="bg-2"]').count(), 1);
    console.log(JSON.stringify({ kind: "rapid", name, injectedServerDelayMs: fault.delay, abandonedReads: probe.canceled,
      currentSceneVerified: true, staleArtRendered: false }));
  } finally { fault = null; await browser.close(); }
}

try {
  const expected = new Map();
  for (const name of variants) for (let round = 1; round <= rounds; round++) {
    await benchmark(name, false, round, expected);
    if (process.env.PF024B1_DESKTOP_ONLY !== "1") await benchmark(name, true, round, expected);
  }
  if (process.env.PF024B1_FAULTS !== "0") {
    for (const name of ["large-http", "large-folder"]) await faultRun(name);
    await rapidRun();
  }
} finally { await new Promise(finish => server.close(finish)); }
