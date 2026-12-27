import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ImageAsset, ImageAssetMetadata } from "@story-to-cyoa/domain";
import { encodeAssetPng, openDatabase, rebuildArtworkIndex, transaction } from "@story-to-cyoa/persistence";
import { chromium, type Page } from "playwright";
import type { AssetList } from "../../web/src/api/asset-library.js";
import { completeConnectedTextGame } from "../../../e2e/helpers/connected-text-game.js";
import { authoredWorld } from "../../../e2e/helpers/world.js";
import { imageMetadata } from "../../../e2e/helpers/image-assets.js";
import { buildApp } from "../src/app.js";

const baselineRoot = process.env.PF024_BASELINE;
const outputRoot = process.env.PF024_EVIDENCE;
assert(baselineRoot && outputRoot, "Set PF024_BASELINE to a built accepted checkout and PF024_EVIDENCE to an empty evidence directory.");
mkdirSync(outputRoot, { recursive: true });
const output = mkdtempSync(join(resolve(outputRoot), "run-"));
console.log(output);

const { buildApp: buildBaseline } = await import(pathToFileURL(join(resolve(baselineRoot), "apps/server/dist/app.js")).href) as { buildApp: typeof buildApp };
const originalPath = join(output, "baseline.sqlite");
const indexedPath = join(output, "indexed.sqlite");
const projectId = randomUUID(), otherId = randomUUID(), token = randomUUID() + randomUUID();
const passageId = "passage-shared-opening", locationId = "town", characterId = "character-protagonist";
const artCount = 1200;
const historical = { assetId: randomUUID(), versionId: randomUUID() };
const late = { assetId: randomUUID(), versionId: randomUUID() };
const canonicalFiles = 36;
const observations = 40;
const connectedEditing = { token, projectIds: [projectId, otherId], allowProjectCreation: true };

async function connect(factory: typeof buildApp, databasePath: string) {
  const app = factory({ databasePath, connectedEditing });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new Client({ name: "PF-024 synthetic discovery verification", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent as any;
  };
  return { url, call, async close() { await client.close(); await app.close(); } };
}
type Service = Awaited<ReturnType<typeof connect>>;

const lab = (title: string, designation?: ImageAssetMetadata["designation"]): ImageAssetMetadata => ({
  ...imageMetadata, title, designation, description: "Neutral fixture for artwork discovery.", tags: ["fixture", "Écume", "潮"],
});
const category = (index: number): ImageAssetMetadata["designation"] => {
  switch (index % 6) {
    case 0: return { role: "background", locationId, stateKey: "day" };
    case 1: return { role: "portrait", characterId, expressionKey: "quiet" };
    case 2: return { role: "map", locationId, stateKey: "night" };
    case 3: return { role: "full-scene-illustration", locationId };
    case 4: return { role: "reference-sheet", characterId, locationId };
    default: return undefined;
  }
};
function sampleFile(seed: number, width: number, height: number) {
  let state = seed + 1;
  const pixels = Buffer.alloc(width * height * 4);
  for (let at = 0; at < pixels.length; at += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[at] = state >>> 24;
    pixels[at + 1] = (state >>> 16) & 255;
    pixels[at + 2] = (state >>> 8) & 255;
    pixels[at + 3] = 255;
  }
  return encodeAssetPng(width, height, pixels);
}

// Seed immutable canonical rows into this disposable fixture only. Every writer in the app retains its production limits.
function seed(databasePath: string) {
  const database = new DatabaseSync(databasePath);
  const add = database.prepare(`INSERT INTO artifact_versions
    (id,project_id,artifact_id,artifact_type,version,schema_version,content_json,created_at) VALUES (?,?,?,?,?,1,?,?)`);
  const date = (index: number, version: number) => new Date(1_700_000_000_000 - index * 60_000 + version).toISOString();
  let retainedBytes = 0;
  transaction(database, () => {
    const files = Array.from({ length: canonicalFiles }, (_, index) => {
      const file = sampleFile(index, 800, 600), thumbnail = sampleFile(index, 112, 84);
      for (const entry of [file, thumbnail]) {
        add.run(randomUUID(), projectId, `image-file:${entry.sha256}`, "image-file", 1, JSON.stringify(entry), date(index, 1));
        retainedBytes += entry.bytes;
      }
      return { file, thumbnail };
    });
    for (let i = 0; i < artCount; i++) {
      const assetId = i === 0 ? historical.assetId : i === artCount - 1 ? late.assetId : randomUUID();
      let previousId: string | null = null, candidate: ImageAsset | undefined;
      for (let version = 1; version <= 4; version++) {
        // Many ties in ordering and labels, including titles in more than one script.
        const createdAt = date(Math.floor(i / 4), version);
        const status = version % 2 || version === 4 && i % 6 === 2 ? "candidate" : version === 4 && i % 6 === 1 ? "rejected" : "approved";
        const versionId = i === 0 && version === 2 ? historical.versionId : i === artCount - 1 && version === 4 ? late.versionId : randomUUID();
        const { file, thumbnail } = files[(i + (version >= 3 ? 1 : 0)) % files.length]!;
        let content: ImageAsset;
        if (status === "candidate") {
          const title = i === artCount - 1 ? "Étoile tardive 1200" : i === 0 ? version === 1 ? "Original harbor artwork" : "Replacement harbor artwork"
            : i % 4 === 0 ? "Identical study" : `Study group ${i % 31}`;
          const designation = i === artCount - 1 ? { role: "map", locationId, stateKey: "night" } as const : i === 0 ? { role: "background", locationId } as const : category(i);
          candidate = content = { schemaId: "cyoa.image-asset", schemaVersion: 1, assetId, status,
            baseVersionId: previousId, reviewedCandidateVersionId: null, fileSha256: file.sha256, thumbnailSha256: thumbnail.sha256,
            metadata: lab(title, designation), provenance: { kind: "user-upload", sourceName: "synthetic.png", sourceSha256: file.sha256,
              sourceMimeType: "image/png", normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 } };
        } else {
          assert(candidate);
          content = { ...candidate, status, baseVersionId: previousId, reviewedCandidateVersionId: previousId };
        }
        add.run(versionId, projectId, `image-asset:${assetId}`, "image-asset", version, JSON.stringify(content), createdAt);
        previousId = versionId;
      }
    }
  });
  database.close();
  return retainedBytes;
}

const base = `/api/long-form/projects/${projectId}/assets`;
async function assetPage(service: Service, params: Record<string, string> = {}): Promise<AssetList> {
  const response = await fetch(`${service.url}${base}?${new URLSearchParams(params)}`);
  assert.equal(response.status, 200);
  return response.json() as Promise<AssetList>;
}
async function sample(run: () => Promise<unknown>) {
  for (let i = 0; i < 5; i++) await run();
  const timings = [];
  for (let i = 0; i < observations; i++) {
    const start = performance.now();
    await run();
    timings.push(performance.now() - start);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  return { observations, p50: sorted[Math.ceil(sorted.length * .50) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1], timings };
}

async function pinArtwork(service: Service) {
  const call = service.call;
  const scene = { ...(await call("read_scene", { projectId, passageId })).scene, layout: "illustrated", background: historical };
  const sceneReview = await call("review_scene", { projectId, scene });
  const sceneInput = { projectId, scene, operationId: randomUUID(), approved: true, fingerprint: sceneReview.fingerprint };
  const applied = await call("apply_scene", sceneInput);
  assert.deepEqual(await call("apply_scene", sceneInput), applied);
  const world = await authoredWorld(call, projectId, historical);
  const worldReview = await call("review_world", { projectId, world });
  await call("apply_world", { projectId, world, operationId: randomUUID(), approved: true, fingerprint: worldReview.fingerprint });
}

async function browserChecks(service: Service) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.addInitScript(id => {
      localStorage.setItem("story-to-cyoa.long-form-project-id", id);
      localStorage.setItem("story-to-cyoa.long-form-stage", "assets");
    }, projectId);
    const start = performance.now();
    await page.goto(`${service.url}/#long-form`);
    const catalogue = page.getByRole("region", { name: "Asset catalogue", exact: true });
    await catalogue.getByRole("button", { name: "Next assets" }).waitFor();
    await catalogue.getByRole("button", { name: /approved image retained/ }).first().waitFor();
    const initialBrowserMs = performance.now() - start;
    const next = catalogue.getByRole("button", { name: "Next assets" });
    for (let i = 1; i <= 9; i++) {
      await next.click();
      await catalogue.getByText(`${i * 25 + 1}-${(i + 1) * 25} / 1200`, { exact: true }).waitFor();
    }
    const search = catalogue.getByRole("searchbox", { name: "Search assets" });
    let release!: () => void, received!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const hasOldResponse = new Promise<void>(r => { received = r; });
    await page.route(url => url.pathname === base && url.searchParams.get("search") === "Identical study", async route => {
      const result = await route.fetch();
      received();
      await gate;
      await route.fulfill({ response: result }).catch(() => {});
    });
    await search.fill("Identical study");
    await hasOldResponse;
    const searchStart = performance.now();
    await search.fill("éTOILE tardive");
    const single = catalogue.getByRole("button", { name: /Étoile tardive 1200/ });
    await single.waitFor();
    const searchBrowserMs = performance.now() - searchStart;
    release();
    await single.click();
    await page.getByRole("heading", { name: "Étoile tardive 1200", exact: true }).waitFor();
    assert.equal(await catalogue.getByRole("button", { name: /Identical study/ }).count(), 0);
    await capture(page, "desktop-catalogue", 1280, 900, "Asset catalogue");

    await page.getByRole("button", { name: "Locations and time", exact: true }).click();
    const map = page.getByRole("group", { name: "Map artwork 1", exact: true });
    await map.getByText("Original harbor artwork", { exact: false }).waitFor();
    await map.getByRole("button", { name: "Map artwork 1" }).click();
    await map.getByRole("searchbox", { name: "Search approved artwork" }).fill("étoile tardive");
    await map.getByRole("button", { name: /Étoile tardive 1200/ }).waitFor();
    await capture(page, "mobile-picker", 390, 844, "Map artwork 1");
    await map.getByRole("searchbox", { name: "Search approved artwork" }).press("Escape");
    assert.equal(await map.getByRole("searchbox").count(), 0);
    assert.equal(await map.getByRole("button", { name: "Map artwork 1" }).evaluate(e => e === document.activeElement), true);
    assert.deepEqual((await service.call("read_world", { projectId })).world.locations[0].mapImage, historical);
    await map.getByRole("button", { name: "Map artwork 1" }).click();
    await map.getByRole("searchbox", { name: "Search approved artwork" }).fill("étoile tardive");
    await map.getByRole("button", { name: /Étoile tardive 1200/ }).click();
    await map.getByText(late.versionId, { exact: false }).waitFor();
    assert.deepEqual((await service.call("read_world", { projectId })).world.locations[0].mapImage, historical);
    await page.getByRole("button", { name: "Review world", exact: true }).click();
    const apply = page.getByRole("button", { name: "Apply world", exact: true });
    await apply.waitFor();
    assert(await apply.isDisabled());
    await page.getByLabel("I approve this exact world and time definition.").check();
    await apply.click();
    await page.getByText("World applied. Existing builds are unchanged.").waitFor();
    assert.deepEqual((await service.call("read_world", { projectId })).world.locations[0].mapImage, late);
    assert.deepEqual((await service.call("read_scene", { projectId, passageId })).scene.background, historical);
    await page.getByRole("button", { name: "Illustrated scenes", exact: true }).click();
    const scene = page.getByRole("region", { name: "Illustrated scenes" });
    await scene.getByRole("combobox", { name: "Passage", exact: true }).selectOption(passageId);
    const background = scene.getByRole("group", { name: "Background / full-scene illustration", exact: true });
    await background.getByText("Original harbor artwork", { exact: false }).waitFor();
    await background.getByRole("button", { name: "Background / full-scene illustration", exact: true }).click();
    await background.getByRole("searchbox", { name: "Search approved artwork" }).fill("Replacement harbor artwork");
    await background.getByRole("button", { name: /Replacement harbor artwork/ }).waitFor();
    await background.getByRole("button", { name: "Cancel artwork selection" }).click();
    await background.getByText(historical.versionId, { exact: false }).waitFor();
    assert.deepEqual((await service.call("read_scene", { projectId, passageId })).scene.background, historical);
    return { initialBrowserMs, searchBrowserMs, browser: browser.version() };
  } catch (error) {
    await page.screenshot({ path: join(output, "browser-failure.png") }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

async function capture(page: Page, name: string, width: number, height: number, label: string) {
  await page.setViewportSize({ width, height });
  const region = page.getByLabel(label, { exact: true });
  await region.evaluate(element => window.scrollBy(0, element.getBoundingClientRect().top - 96));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, name + ".png") });
}

async function run() {
  let before: Service | undefined, after: Service | undefined;
  try {
    before = await connect(buildBaseline, originalPath);
    for (const id of [projectId, otherId]) await before.call("create_project", { projectId: id, operationId: randomUUID(), approved: true, name: "Neutral artwork scale fixture" });
    await completeConnectedTextGame(before.call, projectId);
    const initialWorld = await authoredWorld(before.call, projectId, null);
    const initialReview = await before.call("review_world", { projectId, world: initialWorld });
    await before.call("apply_world", { projectId, world: initialWorld, operationId: randomUUID(), approved: true, fingerprint: initialReview.fingerprint });
    const retainedBytes = seed(originalPath);
    await pinArtwork(before);
    const sharedQuery = { approvedOnly: "true" };
    const memoryBefore = process.memoryUsage();
    const baseline = {
      first: await sample(() => assetPage(before!, sharedQuery)),
      offset200: await sample(() => assetPage(before!, { ...sharedQuery, offset: "200" })),
    };
    assert.equal((await fetch(`${before.url}${base}?offset=225`)).status, 400);
    const baselineRss = process.memoryUsage().rss;
    await before.close(); before = undefined;
    copyFileSync(originalPath, indexedPath);
    const migrationStart = performance.now();
    after = await connect(buildApp, indexedPath);
    const migrationMs = performance.now() - migrationStart;
    const first = await assetPage(after, sharedQuery);
    assert.equal(first.total, artCount);
    assert.equal(first.capacity?.retainedBytes, retainedBytes);
    let page = first, lateCursor = "";
    const seen = new Set<string>();
    for (;;) {
      for (const row of page.items) { assert(!seen.has(row.assetId)); seen.add(row.assetId); }
      if (!page.nextCursor || page.offset >= 1100) break;
      lateCursor = page.nextCursor;
      page = await assetPage(after, { ...sharedQuery, cursor: lateCursor });
    }
    assert.equal(page.offset, 1100);
    assert.equal(seen.size, 1125);
    while (page.nextCursor) {
      page = await assetPage(after, { ...sharedQuery, cursor: page.nextCursor });
      for (const row of page.items) { assert(!seen.has(row.assetId)); seen.add(row.assetId); }
    }
    assert.equal(seen.size, artCount);
    assert(page.items.some(item => item.versionId === late.versionId));
    const indexed = {
      first: await sample(() => assetPage(after!, sharedQuery)),
      offset200: await sample(() => assetPage(after!, { ...sharedQuery, offset: "200" })),
      cursor1100: await sample(() => assetPage(after!, { ...sharedQuery, cursor: lateCursor })),
      combinedLate: await sample(() => assetPage(after!, { ...sharedQuery, search: "ÉTOILE TARDIVE", role: "map", locationId, stateKey: "night" })),
    };
    const indexedRss = process.memoryUsage().rss;

    const filter = { projectId, approvedOnly: true };
    let mcpPage = await after.call("list_assets", filter);
    const mcpFirstCursor = mcpPage.nextCursor;
    assert.equal(mcpPage.total, artCount);
    for (let i = 0; i < 10; i++) mcpPage = await after.call("list_assets", { ...filter, cursor: mcpPage.nextCursor });
    assert.equal(mcpPage.offset, 250);
    const exact = await after.call("list_assets", { ...filter, search: "E\u0301TOILE TARDIVE", role: "map", locationId, stateKey: "night" });
    assert.deepEqual(exact.items.map((item: { versionId: string }) => item.versionId), [late.versionId]);
    const unicodeTags = await after.call("list_assets", { ...filter, search: "éCUME", role: "portrait", characterId, expressionKey: "quiet" });
    assert(unicodeTags.total > 25);
    const detail = await after.call("read_asset", { projectId, ...historical });
    assert.equal(detail.selected.content.metadata.title, "Original harbor artwork");
    assert.equal(detail.approved.content.metadata.title, "Replacement harbor artwork");
    assert.notEqual(detail.selected.image.sha256, detail.approved.image.sha256);
    assert(!JSON.stringify(detail).includes('"base64"'));
    const pinned = await after.call("asset_usage", { projectId, ...historical });
    assert.equal(pinned.totalAssignments, 2);
    assert(pinned.assignments.every((entry: { pins: Array<{ versionId: string }> }) => entry.pins[0]?.versionId === historical.versionId));
    await assert.rejects(after.call("list_assets", { ...filter, search: "other", cursor: mcpFirstCursor }), /cursor_invalid/);
    await assert.rejects(after.call("list_assets", { ...filter, projectId: otherId, cursor: mcpFirstCursor }), /cursor_invalid/);
    await assert.rejects(after.call("list_assets", { ...filter, projectId: randomUUID() }), /access_denied/);
    assert.equal((await fetch(after.url + "/mcp", { method: "POST" })).status, 401);
    await assert.rejects(after.call("revise_asset", { projectId, assetId: late.assetId, expectedVersionId: late.versionId, metadata: lab("Blocked"),
      approved: true, operationId: randomUUID() }), /retained asset count limit/);

    const database = openDatabase(indexedPath);
    const state = () => database.prepare("SELECT revision FROM artwork_catalogue_state WHERE project_id=?").get(projectId);
    const row = database.prepare("SELECT content_json FROM artifact_versions WHERE id=?").get(late.versionId) as { content_json: string };
    const revision = state();
    assert.throws(() => transaction(database, () => {
      database.prepare("UPDATE artifact_versions SET content_json=? WHERE id=?").run(row.content_json, late.versionId);
      assert.notDeepEqual(state(), revision);
      throw new Error("fixture_rollback");
    }), /fixture_rollback/);
    assert.deepEqual(state(), revision);
    assert.equal((await after.call("list_assets", { ...filter, cursor: mcpFirstCursor })).offset, 25);
    await after.close();
    after = await connect(buildApp, indexedPath);
    assert.equal((await after.call("list_assets", { ...filter, cursor: mcpFirstCursor })).offset, 25);
    rebuildArtworkIndex(database);
    database.close();
    await assert.rejects(after.call("list_assets", { ...filter, cursor: mcpFirstCursor }), /cursor_stale/);
    assert.equal((await assetPage(after, sharedQuery)).total, artCount);
    await after.close();
    const interruptedIndex = new DatabaseSync(indexedPath);
    interruptedIndex.exec("DROP TRIGGER artwork_index_insert");
    interruptedIndex.close();
    after = await connect(buildApp, indexedPath);
    assert.equal((await assetPage(after, sharedQuery)).total, artCount);
    assert.equal((await after.call("read_asset", { projectId, ...historical })).selected.id, historical.versionId);

    const report = {
      fixture: { logicalAssets: artCount, lifecycleVersions: artCount * 4, canonicalAndThumbnailFiles: canonicalFiles * 2, retainedBytes,
        baselineDatabaseBytes: statSync(originalPath).size, indexedDatabaseBytes: statSync(indexedPath).size },
      machine: { node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryBytes: totalmem() },
      serviceMs: { baseline, indexed, migrationMs },
      memoryBytes: { startRss: memoryBefore.rss, afterBaselineRss: baselineRss, afterIndexedRss: indexedRss },
    };
    writeFileSync(join(output, "measurements.json"), JSON.stringify(report, null, 2));
    const browser = await browserChecks(after);
    writeFileSync(join(output, "measurements.json"), JSON.stringify({ ...report, browser }, null, 2));
    console.log(JSON.stringify({ ...report, browser, serviceMs: {
      baseline: Object.fromEntries(Object.entries(baseline).map(([name, { p95 }]) => [name, p95])),
      indexed: Object.fromEntries(Object.entries(indexed).map(([name, { p95 }]) => [name, p95])), migrationMs,
    } }, null, 2));
  } finally {
    await after?.close();
    await before?.close();
  }
}

await run();
