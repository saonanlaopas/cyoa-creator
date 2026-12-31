import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "playwright/test";
import { unzipSync } from "fflate";
import type { ArtifactRepository } from "@story-to-cyoa/persistence";
import { createNativePlayerConfig } from "@story-to-cyoa/runtime";
import { playerConfigInput, playerFixture } from "../packages/runtime/test/native-player-fixture.js";
import { verifyDeferredPackage, writeDeferredPackage } from "../apps/server/dist/services/deferred-publication-package.js";
import { fixtureImage, imageMetadata } from "./helpers/image-assets.js";
import { createHash } from "node:crypto";

const harbor = "The harbor bell rings at dawn.";
const crossing = "The crossing is open.";
const database = "story-to-cyoa-deferred-player-v1";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const assets = [
  { versionId: "approved-harbor", assetId: "00000000-0000-4000-8000-000000000001", label: "Harbor background", width: 64, height: 48 },
  { versionId: "approved-guide", assetId: "00000000-0000-4000-8000-000000000002", label: "Guide portrait", width: 68, height: 53 },
  { versionId: "approved-crossing", assetId: "00000000-0000-4000-8000-000000000003", label: "Crossing background", width: 72, height: 56 },
].map((asset, index) => {
  const bytes = fixtureImage(asset.width, asset.height, index % 2 === 1);
  return { ...asset, bytes, digest: sha(bytes) };
});
const media = (index: number) => `media/${assets[index]!.digest}.png`;
let root: string, kit: Record<string, Uint8Array>, release: Record<string, Uint8Array>;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cyoa-deferred-renderer-review-"));
  const { debug: _debug, ...bundle } = playerFixture();
  const playerConfig = createNativePlayerConfig({ ...playerConfigInput(bundle), manualSlotLimit: 1 }, bundle);
  const artifacts = {
    getVersion(id: string) {
      const asset = assets.find(asset => asset.versionId === id)!;
      return { id, projectId: bundle.gameId, artifactId: `image-asset:${asset.assetId}`, artifactType: "image-asset", schemaVersion: 1,
        content: { schemaId: "cyoa.image-asset", schemaVersion: 1, status: "approved", assetId: asset.assetId,
          baseVersionId: null, reviewedCandidateVersionId: "disposable-candidate", fileSha256: asset.digest, thumbnailSha256: asset.digest,
          metadata: { ...imageMetadata, altText: asset.label },
          provenance: { kind: "user-upload", sourceName: "disposable.png", sourceSha256: asset.digest, sourceMimeType: "image/png",
            normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 } } };
    },
    readArtworkFile(projectId: string, digest: string, versionId: string) {
      expect(projectId).toBe(bundle.gameId);
      const asset = assets.find(asset => asset.versionId === versionId)!;
      expect(digest).toBe(asset.digest);
      return { sha256: digest, bytes: asset.bytes.length, base64: asset.bytes.toString("base64"), width: asset.width, height: asset.height, mimeType: "image/png" };
    },
  } as unknown as ArtifactRepository;
  const pin = ({ assetId, versionId }: (typeof assets)[number]) => ({ assetId, versionId });
  const scenes = [harbor, crossing].map((line, i) => ({
    versionId: `historical-scene-${i}`,
    content: {
      schemaId: "cyoa.illustrated-scene", schemaVersion: 1, layout: "illustrated", passageId: bundle.passages[i]!.id,
      passageVersionId: bundle.passages[i]!.source.passageVersionId, background: pin(assets[i ? 2 : 0]!),
      portraits: i ? [] : [{ character: "Guide", expression: "Ready", position: "left", image: pin(assets[1]!) }],
      dialogue: [{ speaker: "Guide", text: line }],
    },
  } as const));
  const path = join(root, "publication.zip");
  await writeDeferredPackage(path, artifacts, { bundle, playerConfig, scenes, world: undefined,
    sourceInputFingerprint: bundle.source.inputFingerprint, inputArtifactVersionId: null, playerConfigVersionId: null });
  const checked = await verifyDeferredPackage(path);
  expect(checked.counts).toMatchObject({ scenes: 2, artworkObjects: 3 });
  release = unzipSync(await readFile(path));
  const kitPath = join(root, "kit.zip");
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { writeFile } from "node:fs/promises";
    import { deferredPublicationPlayerKit } from "./apps/server/dist/services/deferred-publication-player.js";
    await writeFile(process.argv[1], await deferredPublicationPlayerKit());
  `, kitPath]);
  kit = unzipSync(await readFile(kitPath));
});

test.afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function extract(path: string, files: Record<string, Uint8Array>) {
  for (const [name, bytes] of Object.entries(files)) {
    const file = join(path, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

async function serve(intercept?: (path: string, res: ServerResponse, bytes: Uint8Array) => boolean) {
  const files = { ...kit, ...release };
  const server = createServer((request, response) => {
    const path = request.url?.slice(1) ?? "";
    const bytes = files[path];
    if (!bytes) { response.writeHead(404).end(); return; }
    if (intercept?.(path, response, bytes)) return;
    response.writeHead(200, { "Content-Length": bytes.length, "Content-Type": path.endsWith(".js") ? "text/javascript"
      : path.endsWith(".css") ? "text/css" : path.endsWith(".html") ? "text/html" : "application/octet-stream" }).end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address");
  return { url: `http://127.0.0.1:${address.port}/index.html`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function save(page: Page, label: string) {
  await page.getByRole("button", { name: "Save game", exact: true }).click();
  await page.getByLabel("Save name").fill(label);
  await page.getByRole("button", { name: "Create save" }).click();
  await expect(page.getByText(`Saved “${label}”.`)).toBeVisible();
}

test("an unreadable save occupies its one slot until confirmed deletion by storage key", async ({ page }) => {
  const host = await serve();
  try {
    await page.goto(host.url);
    await page.getByText("Game menu", { exact: true }).click();
    await save(page, "First save");
    const canaries = await page.evaluate(async dbName => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(dbName, 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise<{ namespace: string; keys: string[]; value: unknown }>((resolve, reject) => {
          const transaction = db.transaction("manualSlots", "readwrite");
          const store = transaction.objectStore("manualSlots");
          const cursor = store.openCursor();
          const namespace = "f".repeat(64);
          let keys: string[], value: unknown;
          cursor.onsuccess = () => {
            const row = cursor.result!;
            const key = row.primaryKey as [string, string];
            value = row.value;
            keys = [key[1], "neighbor-slot"];
            for (const id of keys) store.put(value, [namespace, id]);
            row.update({ ...row.value, slotId: "neighbor-slot", save: { invalid: true } });
          };
          transaction.oncomplete = () => resolve({ namespace, keys, value });
          transaction.onabort = () => reject(transaction.error);
        });
      } finally { db.close(); }
    }, database);

    await page.reload();
    await page.getByText("Game menu", { exact: true }).click();
    await page.getByRole("button", { name: "Load game" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Unreadable save", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Load", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Delete", exact: true })).toBeEnabled();
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Save game", exact: true }).click();
    await expect(dialog.getByText("1 / 1 slots used")).toBeVisible();
    await dialog.getByLabel("Save name").fill("At capacity");
    await expect(dialog.getByRole("button", { name: "Create save" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Load game" }).click();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "Delete unreadable save?" })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Load game" }).click();
    await expect(dialog.getByText("Unreadable save", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await dialog.getByRole("button", { name: "Delete save" }).click();
    await expect(page.getByText("Deleted unreadable save.")).toBeVisible();
    await save(page, "Replacement");
    await page.getByRole("button", { name: "Load game" }).click();
    await expect(dialog.getByText("Replacement", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Load", exact: true })).toBeEnabled();
    await dialog.getByRole("button", { name: "Load", exact: true }).click();
    await expect(page.getByText("Loaded “Replacement”.")).toBeVisible();

    const rows = await page.evaluate(async ({ dbName, namespace }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(dbName, 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise<{ total: number; canaries: { key: string; value: unknown }[] }>((resolve, reject) => {
          const transaction = db.transaction("manualSlots");
          const store = transaction.objectStore("manualSlots");
          const count = store.count();
          const cursor = store.openCursor(IDBKeyRange.bound([namespace], [namespace, []]));
          const rows: { key: string; value: unknown }[] = [];
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            rows.push({ key: (row.primaryKey as [string, string])[1], value: row.value });
            row.continue();
          };
          transaction.oncomplete = () => resolve({ total: count.result, canaries: rows });
          transaction.onabort = () => reject(transaction.error);
        });
      } finally { db.close(); }
    }, { dbName: database, namespace: canaries.namespace });
    expect(rows).toEqual({ total: 3, canaries: canaries.keys.sort().map(key => ({ key, value: canaries.value })) });
  } finally { host.close(); }
});

test("authored dialogue survives missing media, disconnect, unseen navigation and folder reconnect", async ({ browser }) => {
  const shell = join(root, "offline-shell"), folder = join(root, "offline-publication"), moved = join(root, "offline-moved");
  await extract(shell, kit);
  await extract(folder, release);
  await rm(join(folder, media(2)));
  const context = await browser.newContext({ offline: true });
  try {
    const page = await context.newPage();
    await page.goto(pathToFileURL(join(shell, "index.html")).href);
    const chooser = page.locator("input[type=file]");
    await chooser.setInputFiles(folder);
    const dialogue = page.locator(".scene-dialogue");
    await expect(dialogue).toHaveText("Guide" + harbor);
    await expect(page.getByRole("img", { name: assets[0]!.label })).toBeVisible();
    await page.getByRole("button", { name: "Disconnect publication folder" }).click();
    await expect(page.locator("canvas")).toHaveCount(0);
    await rename(folder, moved);
    await expect(dialogue).toHaveText("Guide" + harbor);
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await expect(dialogue).toHaveText("Guide" + crossing);
    await expect(page.getByText("Progress autosaved.")).toBeVisible();
    await expect(page.locator("canvas")).toHaveCount(0);
    await chooser.setInputFiles(moved);
    await expect(page.getByText("Publication folder connected.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry scene artwork" })).toBeVisible();
    await expect(dialogue).toHaveText("Guide" + crossing);
    await writeFile(join(moved, media(2)), release[media(2)]!);
    await chooser.setInputFiles(moved);
    await expect(page.getByRole("img", { name: assets[2]!.label })).toBeVisible();
    await expect(dialogue).toHaveText("Guide" + crossing);
  } finally { await context.close(); }
});

test("a damaged dialogue shard blocks an incomplete launch and can be retried", async ({ page }) => {
  let damaged = true;
  const host = await serve((path, response, bytes) => {
    if (!damaged || !path.startsWith("presentation/shard-")) return false;
    const corrupt = Buffer.from(bytes);
    corrupt[32] = corrupt[32]! ^ 1;
    response.end(corrupt);
    return true;
  });
  try {
    await page.goto(host.url);
    await expect(page.getByRole("alert")).toContainText("Authored scene dialogue could not be verified.");
    await expect(page.getByRole("button", { name: "Continue 1", exact: true })).toHaveCount(0);
    expect(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name))).not.toContain(database);
    damaged = false;
    await page.getByRole("button", { name: "Retry opening publication" }).click();
    await expect(page.locator(".scene-dialogue")).toHaveText("Guide" + harbor);
    await expect(page.getByRole("img", { name: assets[0]!.label })).toBeVisible();
  } finally { host.close(); }
});

for (const mode of ["before headers", "mid-body"] as const) {
  test(`stalled artwork ${mode} releases the portrait queue, supports retry and discards late responses`, async ({ page }) => {
    let stalled: { finish: () => void; closed: Promise<void> } | undefined;
    let stall = true;
    const host = await serve((path, res, bytes) => {
      if (path !== media(0) || !stall) return false;
      const offset = mode === "mid-body" ? 32 : 0;
      if (offset) {
        res.writeHead(200, { "Content-Length": bytes.length, "Content-Type": "image/png" });
        res.write(bytes.subarray(0, offset));
      }
      stalled = {
        closed: once(res, "close").then(() => undefined),
        finish: () => res.end(bytes.subarray(offset)),
      };
      return true;
    });
    try {
      await page.clock.install();
      const partialResponse = mode === "mid-body" ? page.waitForResponse(response => response.url().endsWith(media(0))) : undefined;
      await page.goto(host.url);
      await expect(page.getByRole("button", { name: "Continue 1", exact: true })).toBeEnabled();
      await expect.poll(() => Boolean(stalled)).toBe(true);
      await partialResponse;
      await page.clock.runFor(12_000);
      await expect(page.getByRole("img", { name: assets[1]!.label })).toBeVisible({ timeout: 2500 });
      await expect(page.getByRole("img", { name: assets[0]!.label })).toHaveCount(0);
      await expect(page.getByRole("status").filter({ hasText: "Artwork took too long to load." })).toBeVisible();
      await stalled!.closed;
      stalled!.finish();

      stall = false;
      await page.getByRole("button", { name: "Retry scene artwork" }).press("Enter");
      await expect(page.getByRole("img", { name: assets[0]!.label })).toBeVisible();
      await expect(page.getByRole("region", { name: "Illustrated scene" })).toBeFocused();

      // Reload clears the encoded cache. Navigate away before the next request's deadline.
      stall = true;
      stalled = undefined;
      await page.reload();
      await expect.poll(() => Boolean(stalled)).toBe(true);
      await page.getByRole("button", { name: "Continue 1", exact: true }).click();
      await expect(page.getByRole("img", { name: assets[2]!.label })).toBeVisible();
      await stalled!.closed;
      stalled!.finish();
      await expect(page.getByRole("img", { name: assets[0]!.label })).toHaveCount(0);
      await expect(page.getByText("Progress autosaved.")).toBeVisible();
      await page.reload();
      await expect(page.getByText("Autosave restored.")).toBeVisible();
      await expect(page.locator(".scene-dialogue")).toHaveText("Guide" + crossing);
    } finally { host.close(); }
  });
}

for (const neverCompletes of [false, true]) {
  test(neverCompletes ? "a continuously trickling artwork read reaches its overall deadline"
    : "an artwork response can finish after ten seconds while bytes continue to arrive", async ({ page }) => {
    const initialBytes = 16, chunkBytes = 8;
    let send: ((end: number) => void) | undefined;
    let finish: (() => void) | undefined;
    let closed: Promise<void> | undefined;
    const host = await serve((path, response, bytes) => {
      if (path !== media(0)) return false;
      let offset = initialBytes;
      expect(bytes.byteLength).toBeGreaterThan(initialBytes + 8 * chunkBytes);
      response.writeHead(200, { "Content-Length": bytes.length, "Content-Type": "image/png" });
      response.write(bytes.subarray(0, offset));
      send = end => { response.write(bytes.subarray(offset, end)); offset = end; };
      finish = () => response.end(bytes.subarray(offset));
      closed = once(response, "close").then(() => undefined);
      return true;
    });
    try {
      // Observe the received chunks in the browser before advancing its clock again.
      await page.addInitScript(() => {
        const read = ReadableStreamDefaultReader.prototype.read;
        let watched: ReadableStreamDefaultReader<unknown> | undefined;
        let received = 0;
        ReadableStreamDefaultReader.prototype.read = function () {
          return read.call(this).then(result => {
            const bytes = result.value;
            if (bytes instanceof Uint8Array) {
              if (!watched && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) watched = this;
              if (watched === this) {
                received += bytes.byteLength;
                document.documentElement.dataset.receivedArtwork = String(received);
              }
            }
            return result;
          });
        };
      });
      await page.clock.install();
      await page.goto(host.url);
      const document = page.locator("html");
      await expect(document).toHaveAttribute("data-received-artwork", String(initialBytes));
      for (let part = 1; part <= (neverCompletes ? 8 : 2); part++) {
        await page.clock.runFor(7000);
        const bytes = initialBytes + part * chunkBytes;
        send!(bytes);
        await expect(document).toHaveAttribute("data-received-artwork", String(bytes));
      }
      if (neverCompletes) {
        // The latest chunk is only five seconds old when the total crosses one minute.
        await page.clock.runFor(5000);
        await expect(page.getByRole("status").filter({ hasText: "Artwork took too long to load." })).toBeVisible();
        await expect(page.getByRole("img", { name: assets[0]!.label })).toHaveCount(0);
        await closed;
      } else {
        finish!();
        await expect(page.getByRole("img", { name: assets[0]!.label })).toBeVisible();
      }
      await expect(page.getByRole("img", { name: assets[1]!.label })).toBeVisible();
    } finally { host.close(); }
  });
}
