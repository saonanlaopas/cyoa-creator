import assert from "node:assert/strict";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect } from "playwright/test";

const dbName = "story-to-cyoa-deferred-player-v1";
const heading = (page, name) => page.getByRole("heading", { name, exact: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const view = (page, name) => page.getByRole("navigation", { name: "World views" }).getByRole("button", { name, exact: true });
const stage = page => page.getByRole("region", { name: "Illustrated scene" });
const saveDialog = page => page.getByRole("dialog");

async function selectFolder(page, folder) {
  const input = page.locator("input[type=file]");
  await expect(input).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "input[type=file]" });
    await cdp.send("DOM.setFileInputFiles", { nodeId, files: [folder] });
  } finally { await cdp.detach(); }
}

async function menu(page) {
  const details = page.getByText("Game menu", { exact: true });
  if (!(await button(page, "Save game").isVisible())) await details.click();
}

async function makeSave(page, name) {
  await menu(page);
  await button(page, "Save game").click();
  await page.getByLabel("Save name").fill(name);
  await button(page, "Create save").click();
  await expect(page.getByText(`Saved “${name}”.`, { exact: true })).toBeVisible();
}

async function confirmDelete(page, label) {
  await menu(page);
  await button(page, "Load game").click();
  const row = saveDialog(page).locator(".native-player-slot").filter({ hasText: label });
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(heading(page, `Delete “${label}”?`)).toBeVisible();
}

async function overwrite(page, label) {
  await menu(page);
  await button(page, "Save game").click();
  const row = saveDialog(page).locator(".native-player-slot").filter({ hasText: label });
  await row.getByRole("button", { name: "Overwrite", exact: true }).click();
  await expect(heading(page, `Overwrite “${label}”?`)).toBeVisible();
  await saveDialog(page).getByRole("button", { name: /^Overwrite/ }).click();
  await expect(page.getByText(`Overwrote “${label}”.`, { exact: true })).toBeVisible();
}

async function slots(page) {
  return page.evaluate(async name => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction("manualSlots").objectStore("manualSlots").getAll();
        request.onsuccess = () => resolve(request.result.map(slot => ({ label: slot.label, key: slot.slotId,
          passage: slot.save.native.state.currentPassageId, sequence: slot.save.native.sequence })));
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }, dbName);
}

async function action(page, location, minutes) {
  const map = page.getByRole("region", { name: "World map", exact: true });
  await map.getByRole("button", { name: `Inspect ${location}` }).press("Enter");
  await map.getByRole("button", { name: `Travel to ${location} · ${minutes} min`, exact: true }).click();
  await button(page, "Confirm action").click();
}

const percentiles = values => {
  const sorted = values.toSorted((a,b) => a-b);
  const round = value => Math.round(value);
  return { n: values.length, p50: round(sorted[Math.ceil(values.length * .5)-1]), p95: round(sorted[Math.ceil(values.length * .95)-1]), maximum: round(sorted.at(-1)) };
};

export async function runPlayback({ root, launcherPath, folder, visual, treeRss, firstPassage, openingArtCount, transitionsToPlay }) {
  const server = await chromium.launchServer();
  const browser = await chromium.connect(server.wsEndpoint());
  const pid = server.process().pid;
  let peakKiB = 0;
  const sampler = setInterval(() => { peakKiB = Math.max(peakKiB, treeRss(pid)); }, 500);
  const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    const stats = globalThis.b2Metrics = { fileBytes: 0, mediaFiles: 0, bitmapsOpened: 0, bitmapsClosed: 0, cache: {} };
    const read = File.prototype.stream;
    File.prototype.stream = function () {
      stats.fileBytes += this.size;
      if (/^[a-f0-9]{64}\.png$/.test(this.name)) stats.mediaFiles++;
      return read.call(this);
    };
    const decode = globalThis.createImageBitmap, close = ImageBitmap.prototype.close;
    const bitmaps = new WeakSet();
    globalThis.createImageBitmap = async (...args) => {
      const bitmap = await decode(...args);
      bitmaps.add(bitmap);
      stats.bitmapsOpened++;
      return bitmap;
    };
    ImageBitmap.prototype.close = function () {
      if (bitmaps.delete(this)) stats.bitmapsClosed++;
      return close.call(this);
    };
    addEventListener("cyoa-deferred-cache", event => {
      const { cache, retainedBytes } = event.detail;
      stats.cache[cache] = Math.max(stats.cache[cache] ?? 0, retainedBytes);
    });
  });
  const requestCounts = { remote: 0 };
  const observe = page => page.on("request", request => { if (/^https?:/.test(request.url())) requestCounts.remote++; });
  try {
    const page = await context.newPage();
    observe(page);
    const launcher = pathToFileURL(launcherPath).href;
    await page.goto(launcher);
    const start = performance.now();
    await selectFolder(page, folder);
    await heading(page, "A Signal in the Rain").waitFor();
    const coldControlsMs = Math.round(performance.now() - start);
    await expect(stage(page).locator("canvas")).toHaveCount(openingArtCount);
    const coldArtMs = Math.round(performance.now() - start);
    const coldReads = await page.evaluate(() => globalThis.b2Metrics);
    assert.equal(coldReads.mediaFiles, openingArtCount);
    const cdp = await context.newCDPSession(page);
    const memory = async phase => ({ phase, rssKiB: treeRss(pid), jsHeapBytes: (await cdp.send("Runtime.getHeapUsage")).usedSize });
    const samples = [await memory("cold")];

    await view(page, "Explore").click();
    await page.getByText("Wait…", { exact: true }).click();
    await button(page, "Wait until…").click();
    await button(page, "Next midnight").click();
    await button(page, "Confirm wait").click();
    await expect(page.getByText("Progress autosaved.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Game time")).toHaveText("Day 2 · 00:00");
    await button(page, "Continue after result").click();
    await view(page, "Map").click();
    await page.getByRole("region", { name: "World map" }).locator("canvas").waitFor();
    await action(page, "Cafe", 15);
    await heading(page, "The Open Ledger").waitFor();
    await view(page, "Map").click();
    await action(page, "Station", 10);
    await heading(page, "The Public Quay").waitFor();
    await view(page, "Decisions").click();
    await button(page, "Inspect the last lamp").click();
    await heading(page, "Coastal log 1").waitFor();
    await stage(page).locator("canvas").nth(3).waitFor();
    const second = await context.newPage();
    observe(second);
    await second.goto(launcher);
    await selectFolder(second, visual);
    await expect(second.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await heading(second, "Coastal log 1").waitFor();
    await stage(second).locator("canvas").nth(3).waitFor();
    await Promise.all([makeSave(page, "Parallel from first tab"), makeSave(second, "Parallel from second tab")]);
    const parallel = await slots(page);
    assert.equal(new Set(parallel.map(entry => entry.key)).size, 2);
    assert(parallel.every(entry => entry.passage === firstPassage));

    await makeSave(page, "Concurrent overwrite target");
    const originalSlot = (await slots(page)).find(entry => entry.label === "Concurrent overwrite target");
    await confirmDelete(page, originalSlot.label);
    await second.reload();
    await selectFolder(second, visual);
    await expect(second.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await button(second, "Continue survey 1").click();
    await heading(second, "Coastal log 2").waitFor();
    await overwrite(second, originalSlot.label);
    const overwritten = (await slots(second)).find(entry => entry.label === originalSlot.label);
    assert.equal(overwritten.key, originalSlot.key);
    assert.notEqual(overwritten.passage, originalSlot.passage);
    await button(page, "Delete save").click();
    await expect(page.getByText(`Deleted “${originalSlot.label}”.`, { exact: true })).toBeVisible();
    const staleConfirmationDeletedOverwrite = !(await slots(second)).some(entry => entry.key === overwritten.key);

    await makeSave(page, "Old key target");
    const oldKey = (await slots(page)).find(entry => entry.label === "Old key target").key;
    await confirmDelete(page, "Old key target");
    await second.reload();
    await selectFolder(second, visual);
    await expect(second.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await confirmDelete(second, "Old key target");
    await button(second, "Delete save").click();
    await expect(second.getByText("Deleted “Old key target”.", { exact: true })).toBeVisible();
    await makeSave(second, "Independent new key");
    const replacement = (await slots(second)).find(entry => entry.label === "Independent new key");
    assert.notEqual(replacement.key, oldKey);
    await button(page, "Delete save").click();
    await expect(page.getByText("Deleted “Old key target”.", { exact: true })).toBeVisible();
    const staleConfirmationPreservedNewKey = (await slots(second)).some(entry => entry.key === replacement.key);
    assert(staleConfirmationPreservedNewKey);
    console.error(JSON.stringify({ concurrentManualSaveProbe: { parallel: parallel.length, staleConfirmationDeletedOverwrite, staleConfirmationPreservedNewKey } }));

    const transitions = [], controls = [];
    let maps = 0, simultaneousTabTransitions = 0;
    for (let i = 1; i <= transitionsToPlay; i++) {
      if (i % 10 === 0) {
        await view(page, "Map").click();
        const map = page.getByRole("region", { name: "World map" });
        await map.locator("canvas").waitFor();
        await map.getByLabel("Area").selectOption("cafe");
        await expect(map.locator("canvas")).toHaveCount(0);
        await map.getByLabel("Area").selectOption("town");
        await map.locator("canvas").waitFor();
        await button(page, "Back to decisions").click();
        maps += 2;
      }
      const otherStep = i - 38;
      await Promise.all([
        (async () => {
          const since = performance.now();
          await button(page, `Continue survey ${i}`).click();
          await heading(page, `Coastal log ${i + 1}`).waitFor();
          controls.push(performance.now() - since);
          await expect(stage(page).locator("canvas")).toHaveCount(4);
          transitions.push(performance.now() - since);
        })(),
        i >= 40 && i < 52 ? (async () => {
          await button(second, `Continue survey ${otherStep}`).click();
          await heading(second, `Coastal log ${otherStep + 1}`).waitFor();
          await expect(stage(second).locator("canvas")).toHaveCount(4);
          simultaneousTabTransitions++;
        })() : Promise.resolve(),
      ]);
      if ([25, 50, 100, 140, 200, transitionsToPlay].includes(i)) samples.push(await memory(`transition-${i}`));
    }
    const current = transitionsToPlay + 1;
    const dialogue = page.getByRole("region", { name: "Dialogue" });
    await expect(dialogue).toContainText(`marker ${current}`);
    const moved = join(root, "moved-current");
    await button(page, "Disconnect publication folder").click();
    await rename(folder, moved);
    await expect(page.locator("canvas")).toHaveCount(0);
    await button(page, `Continue survey ${current}`).click();
    await expect(dialogue).toContainText(`marker ${current + 1}`);
    await expect(page.locator("canvas")).toHaveCount(0);
    await selectFolder(page, moved);
    await expect(stage(page).locator("canvas")).toHaveCount(4);

    const manifest = JSON.parse(await readFile(join(moved, "presentation/index.json"), "utf8"));
    let scene, artwork;
    for (const item of manifest.shards) for (const record of JSON.parse(await readFile(join(moved, item.path), "utf8")).records) {
      if (record.kind === "scene" && record.dialogue.some(line => line.text.includes(`marker ${current + 1} `))) scene = record;
    }
    assert(scene);
    for (const item of manifest.shards) for (const record of JSON.parse(await readFile(join(moved, item.path), "utf8")).records) {
      if (record.kind === "artwork" && record.versionId === scene.background) artwork = record;
    }
    const media = join(moved, "media", `${artwork.digest}.png`);
    const healthy = await readFile(media);
    const corrupt = Buffer.from(healthy);
    corrupt[corrupt.length >> 1] ^= 1;
    await rm(media);
    await writeFile(media, corrupt);
    await selectFolder(page, moved);
    await expect(stage(page).getByText("Some scene artwork is unavailable.")).toBeVisible();
    await expect(stage(page).locator("canvas")).toHaveCount(3);
    await expect(dialogue).toContainText(`marker ${current + 1}`);
    await writeFile(media, healthy);
    await selectFolder(page, moved);
    await expect(stage(page).locator("canvas")).toHaveCount(4);
    await makeSave(page, "Recovered coastal survey");
    await menu(page);
    await button(page, "Rewind").click();
    await heading(page, `Coastal log ${current}`).waitFor();

    await second.reload();
    await selectFolder(second, visual);
    await expect(second.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await heading(second, `Coastal log ${current}`).waitFor();
    await menu(second);
    await button(second, "Load game").click();
    await saveDialog(second).locator(".native-player-slot").filter({ hasText: "Recovered coastal survey" }).getByRole("button", { name: "Load", exact: true }).click();
    await heading(second, `Coastal log ${current + 1}`).waitFor();
    samples.push(await memory("two-tabs-after-play"));
    await second.close();
    await new Promise(resolve => setTimeout(resolve, 20_000));
    samples.push(await memory("idle-20s"));
    assert.equal(requestCounts.remote, 0);
    const ownership = await page.evaluate(() => globalThis.b2Metrics);
    assert.equal(ownership.bitmapsOpened, ownership.bitmapsClosed);
    return { chromium: browser.version(), coldControlsMs, coldArtMs, coldReads, ownership, maps, controlledWait: "Day 2 00:00", manualSaveNamespaceCompatibleAcrossVisualRepack: true,
      parallelManualSaves: parallel.length, simultaneousTabTransitions, staleConfirmationDeletedOverwrite, staleConfirmationPreservedNewKey,
      restoredSameLengthCorruption: true, unpluggedNavigationRetainedDialogue: true, offlineHttpRequests: requestCounts.remote,
      soloAndTwoTabBrowserPeakKiB: peakKiB, memory: samples, controlsMs: percentiles(controls), artworkMs: percentiles(transitions) };
  } catch (error) {
    if (process.env.B2_TRACE === "1") for (const page of context.pages())
      console.error((await page.locator("body").innerText().catch(() => "")).slice(0, 1400));
    throw error;
  } finally {
    clearInterval(sampler);
    await context.close();
    await browser.close();
    await server.close();
  }
}
