import { useGameMenu } from "./helpers/player-interaction.js";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, expect } from "playwright/test";
import { unzipSync } from "fflate";
import { encodeAssetPng, openDatabase, PortableProjectRepository } from "@story-to-cyoa/persistence";
import { NATIVE_PUBLICATION_PAYLOAD_ID, chooseNativePlayerSession, createNativePlayerConfig, createNativePlayerSession, nativeBundleFingerprint } from "@story-to-cyoa/runtime";
import { playerConfigInput, playerFixture } from "../packages/runtime/test/native-player-fixture.js";
import { PublicationExportService } from "../apps/server/src/services/publication-export-service.js";
import type { NativeCompilationService } from "../apps/server/src/services/native-compilation-service.js";

function exportsFixture(hostile = false) {
  const database = openDatabase(); const bundle = playerFixture(4);
  if (hostile) {
    bundle.passages[0]!.proseMarkdown = "</script><script>globalThis.PWNED=true</script>";
    bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
  }
  const playerConfig = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const compiler = { compile: () => ({ bundle, playerConfig }) } as unknown as NativeCompilationService;
  return { database, bundle, playerConfig, service: new PublicationExportService(new PortableProjectRepository(database), compiler) };
}

test("static subdirectory publication plays, saves, rewinds, and reloads without authoring APIs", async ({ page }) => {
  const fixture = exportsFixture(); const publication = await fixture.service.exportStatic("ignored"); const files = unzipSync(publication.bytes);
  const requests: string[] = []; page.on("request", (request) => requests.push(request.url()));
  const server = createServer((request, response) => {
    const path = request.url?.replace(/^\/nested\//, "") || "index.html"; const bytes = files[path === "" ? "index.html" : path];
    if (!bytes) { response.statusCode = 404; response.end(); return; }
    response.setHeader("content-type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : path.endsWith(".json") ? "application/json" : "text/html");
    response.end(Buffer.from(bytes));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); const address = server.address();
  try {
    await page.goto(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/nested/index.html`);
    await expect(page.getByRole("heading", { name: "Passage 0" })).toBeVisible();
    await page.getByRole("button", { name: "Continue 1" }).click();
    await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
    await useGameMenu(page, "Save game"); await page.getByLabel("Save name").fill("Checkpoint");
    await page.getByRole("button", { name: "Create save" }).click();
    await expect(page.getByText("Saved “Checkpoint”.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Continue 2" }).click();
    await useGameMenu(page, "Rewind"); await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
    await expect(page.getByText("Rewound and autosaved.", { exact: true })).toBeVisible();
    await page.reload(); await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
    expect(requests.some((url) => /\/api\/|openrouter|provider/i.test(url))).toBe(false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); fixture.database.close(); }
});

test("standalone file publication keeps hostile prose inert and remains playable", async ({ page }) => {
  const fixture = exportsFixture(true); const directory = await mkdtemp(join(tmpdir(), "cyoa-standalone-e2e-"));
  try {
    const result = await fixture.service.exportStandalone("ignored"); const file = join(directory, "story.html"); await writeFile(file, result.html, "utf8");
    await page.goto(pathToFileURL(file).href); await expect(page.getByRole("heading", { name: "Passage 0" })).toBeVisible();
    expect(await page.evaluate(() => (globalThis as typeof globalThis & { PWNED?: boolean }).PWNED)).not.toBe(true);
    await page.getByRole("button", { name: "Continue 1" }).click(); await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("extracted Compact ZIP verifies artwork, metadata and required files before opening storage", async ({ page }) => {
  const fixture = exportsFixture(true), directory = await mkdtemp(join(tmpdir(), "cyoa-compact-integrity-"));
  try {
    const image = encodeAssetPng(16, 8, Buffer.alloc(16 * 8 * 4, 123));
    fixture.bundle.illustratedPresentation = { schemaId: "cyoa.illustrated-presentation", schemaVersion: 1,
      assets: [{ id: "background", dataUrl: `data:image/png;base64,${image.base64}`, altText: "Fixture backdrop", credit: "", license: "" }],
      scenes: [{ passageId: "passage-0", background: "background", portraits: [], dialogue: [] }] };
    fixture.bundle.bundleFingerprint = nativeBundleFingerprint(fixture.bundle);
    const files = unzipSync((await fixture.service.exportCompact("ignored")).bytes);
    const index = Buffer.from(files["index.html"]!).toString();
    const game = /(<script id="cyoa-compact-game" type="application\/json" data-sha256=")([a-f0-9]{64})(">)([^<]+)(<\/script>)/;
    const artwork = /(<script id="cyoa-compact-artwork" type="application\/json">)([^<]+)(<\/script>)/;
    const format = (payload: unknown) => JSON.stringify(payload).replaceAll("<", "\\u003c");
    const withGame = (edit: (payload: any) => void) => index.replace(game, (_match, head, _hash, middle, value, end) => {
      const payload = JSON.parse(value); edit(payload);
      const text = format(payload);
      return head + createHash("sha256").update(text).digest("hex") + middle + text + end;
    });
    const withArt = (edit: (payload: Record<string, string>) => void) => index.replace(artwork, (_match, head, value, end) => {
      const payload = JSON.parse(value); edit(payload); return head + format(payload) + end;
    });
    const install = async (name: string, html: string, missing?: string) => {
      const root = join(directory, name);
      for (const [path, bytes] of Object.entries(files)) if (path !== missing) {
        const target = join(root, path); await mkdir(dirname(target), { recursive: true });
        await writeFile(target, path === "index.html" ? html : bytes);
      }
      return pathToFileURL(join(root, "index.html")).href;
    };
    await page.context().setOffline(true);
    const requests: string[] = []; page.on("request", request => requests.push(request.url()));
    await page.goto(await install("original", index));
    await expect(page.getByRole("heading", { name: "Passage 0" })).toBeVisible();
    expect(await page.evaluate(() => (globalThis as typeof globalThis & { PWNED?: boolean }).PWNED)).not.toBe(true);
    await expect(page.getByRole("img", { name: "Fixture backdrop" })).toHaveAttribute("src", `data:image/png;base64,${image.base64}`);

    await page.addInitScript(() => {
      Object.defineProperty(globalThis, "indexedDB", { get: () => {
        sessionStorage.setItem("compact-storage-touched", "yes"); throw new Error("Unexpected storage access");
      } });
    });
    const failures = [
      { name: "missing-artwork", html: withArt(items => { delete items[image.sha256]; }), message: /artwork catalog|artwork is missing/ },
      { name: "damaged-artwork", html: withArt(items => { const data = items[image.sha256]!; items[image.sha256] = (data[0] === "A" ? "B" : "A") + data.slice(1); }), message: /artwork is damaged/ },
      { name: "wrong-dimensions", html: withGame(payload => { payload.artwork[image.sha256].width++; }), message: /dimensions do not match/ },
      { name: "changed-content", html: index.replace(game, (_match, head, _hash, middle, value, end) => head + "0".repeat(64) + middle + value + end), message: /Game data is damaged/ },
      { name: "changed-bundle", html: withGame(payload => { const bundle = JSON.parse(payload.bundle); bundle.passages[0].proseMarkdown += " Changed."; payload.bundle = JSON.stringify(bundle); }), message: /bundle fingerprint/ },
      { name: "changed-config", html: withGame(payload => { const config = JSON.parse(payload.config); config.autosaveEnabled = !config.autosaveEnabled; payload.config = JSON.stringify(config); }), message: /configuration fingerprint/ },
      { name: "missing-style", html: index, missing: "assets/player.css", message: /stylesheet could not be loaded/ },
      { name: "missing-bootstrap", html: index, missing: "assets/player.js", message: /player is missing/ },
    ];
    for (const { name, html, missing, message } of failures) {
      await page.goto(await install(name, html, missing));
      await expect(page.getByRole("alert")).toContainText(message);
      await expect(page.getByRole("alert")).toContainText(/Re-extract/);
      await expect(page.getByRole("button", { name: "Continue 1", exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem("compact-storage-touched"))).toBeNull();
    }
    await page.goto(await install("denied storage", index));
    await expect(page.getByText(/saves last only while this page stays open/)).toBeVisible();
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await expect(page.getByText("Progress autosaved.", { exact: true })).toBeVisible();
    expect(requests.filter(url => /^(https?|wss?):/.test(url))).toEqual([]);
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("standalone reads the legacy carrier and preserves saves with the indexed Base64 fallback", async ({ page }) => {
  const fixture = exportsFixture(), directory = await mkdtemp(join(tmpdir(), "cyoa-publication-carrier-"));
  try {
    const file = join(directory, "story.html");
    const { html } = await fixture.service.exportStandalone("ignored");
    const embedded = new RegExp(`<script id="${NATIVE_PUBLICATION_PAYLOAD_ID}" type="application/octet-stream">([A-Za-z0-9+/=]+)</script>`);
    const legacy = html.replace(embedded, '<script>globalThis.__CYOA_PUBLICATION_B64__="$1";</script>');
    expect(legacy).not.toBe(html);
    await writeFile(file, legacy);
    const requests: string[] = [];
    page.on("request", request => requests.push(request.url()));
    await page.context().setOffline(true);
    await page.goto(pathToFileURL(file).href);
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await expect(page.getByText("Progress autosaved.", { exact: true })).toBeVisible();

    await page.addInitScript(() => Object.defineProperty(Uint8Array, "fromBase64", { value: undefined }));
    await writeFile(file, html);
    await page.reload();
    await expect(page.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
    await page.getByRole("button", { name: "Continue 2", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Passage 2" })).toBeVisible();
    expect(requests.filter(url => /^https?:/.test(url))).toEqual([]);
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("standalone rejects malformed Base64, UTF-8 and JSON before installing a game", async ({ page }) => {
  const fixture = exportsFixture(), directory = await mkdtemp(join(tmpdir(), "cyoa-publication-malformed-"));
  try {
    const { html } = await fixture.service.exportStandalone("ignored");
    const carrier = new RegExp(`(<script id="${NATIVE_PUBLICATION_PAYLOAD_ID}" type="application/octet-stream">)[A-Za-z0-9+/=]+(</script>)`);
    await page.context().setOffline(true);
    const cases = [
      ["bad-alphabet", "@@@", /not correctly encoded/],
      ["bad-padding", "a===", /not correctly encoded/],
      ["bad-utf8", "/w==", /encoded data was not valid/],
      ["bad-json", Buffer.from('{"bundle":').toString("base64"), /Unexpected end of JSON/],
      ["bad-bundle", Buffer.from('{"bundle":{},"config":{}}').toString("base64"), /expected "cyoa.native-game-bundle"/],
    ] as const;
    for (const [name, payload, message] of cases) {
      const file = join(directory, `${name}.html`);
      await writeFile(file, html.replace(carrier, (_match, start: string, end: string) => start + payload + end));
      await page.goto(pathToFileURL(file).href);
      await expect(page.getByRole("alert")).toContainText(message);
      await expect(page.getByRole("button", { name: "Continue 1", exact: true })).toHaveCount(0);
    }

    await page.addInitScript(() => {
      Object.defineProperty(Uint8Array, "fromBase64", { value: () => { throw new RangeError("Injected allocation failure"); } });
      window.atob = () => { throw new Error("Unexpected decoder retry"); };
    });
    const file = join(directory, "allocation-failure.html");
    await writeFile(file, html);
    await page.goto(pathToFileURL(file).href);
    await expect(page.getByRole("alert")).toHaveText("Injected allocation failure");
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const failure of ["open", "getter"] as const) {
  test(`standalone plays and saves for the current page when the IndexedDB ${failure} throws`, async ({ page }) => {
    const fixture = exportsFixture(), directory = await mkdtemp(join(tmpdir(), "cyoa-publication-memory-"));
    try {
      const file = join(directory, "story.html");
      await writeFile(file, (await fixture.service.exportStandalone("ignored")).html);
      await page.addInitScript(site => {
        const blocked = () => { throw new DOMException("Blocked in this fixture", "SecurityError"); };
        if (site === "getter") Object.defineProperty(globalThis, "indexedDB", { get: blocked });
        else IDBFactory.prototype.open = blocked;
      }, failure);
      await page.context().setOffline(true);
      await page.goto(pathToFileURL(file).href);
      await expect(page.getByText(/saves last only while this page stays open/)).toBeVisible();
      await page.getByRole("button", { name: "Continue 1", exact: true }).click();
      await expect(page.getByText("Progress autosaved.", { exact: true })).toBeVisible();
      await useGameMenu(page, "Save game");
      await page.getByLabel("Save name").fill("In this page");
      await page.getByRole("button", { name: "Create save" }).click();
      await expect(page.getByText("Saved “In this page”.", { exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Passage 0" })).toBeVisible();
    } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test("standalone retries a quota failure once without replay and protects corrupted progress", async ({ page }) => {
  const fixture = exportsFixture(), directory = await mkdtemp(join(tmpdir(), "cyoa-publication-quota-"));
  try {
    const file = join(directory, "story.html");
    const key = `${fixture.bundle.gameId}:${fixture.bundle.bundleFingerprint}`;
    await writeFile(file, (await fixture.service.exportStandalone("ignored")).html);
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      const transaction = IDBDatabase.prototype.transaction;
      const state = { stores: [] as string[], attempts: [] as unknown[] };
      Object.assign(window, { publicationStorageProbe: state });
      IDBDatabase.prototype.transaction = function (stores, ...rest) {
        state.stores.push(...(typeof stores === "string" ? [stores] : stores));
        return transaction.call(this, stores, ...rest);
      };
      IDBObjectStore.prototype.put = function (value, ...rest) {
        if (this.name === "autosaves") {
          state.attempts.push(structuredClone(value));
          if (state.attempts.length === 1) throw new DOMException("Test quota reached", "QuotaExceededError");
        }
        return put.call(this, value, ...rest);
      };
    });
    await page.context().setOffline(true);
    await page.goto(pathToFileURL(file).href);
    await page.getByRole("button", { name: "Continue 1", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Test quota reached");
    await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();
    await page.getByRole("button", { name: "Retry autosave" }).click();
    await expect(page.getByText("Progress is saved.", { exact: true })).toBeVisible();
    const writes = await page.evaluate(() =>
      (window as unknown as { publicationStorageProbe: { attempts: Array<{ value: { sequence: number } }>; stores: string[] } }).publicationStorageProbe);
    expect(writes.stores).not.toContain("installations");
    expect(writes.attempts).toHaveLength(2);
    expect(writes.attempts[0]).toEqual(writes.attempts[1]);
    expect(writes.attempts[1]!.value.sequence).toBe(1);
    await page.reload();
    await expect(page.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Passage 1" })).toBeVisible();

    await page.evaluate(async saveKey => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("story-to-cyoa-native-player-v1");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction("autosaves", "readwrite");
          // The fault injection is installed on each navigation. add() inserts an
          // intentionally damaged record without the game's autosave put path.
          const autosaves = transaction.objectStore("autosaves");
          autosaves.delete(saveKey);
          autosaves.add({ key: saveKey, value: { schemaId: "cyoa.native-player-save", schemaVersion: 1, corrupted: true } });
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        });
      } finally { db.close(); }
    }, key);
    await page.reload();
    await expect(page.getByText("Saved progress needs attention.")).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("save_state_invalid");
    await expect(page.getByRole("button", { name: "Continue 1", exact: true })).toBeDisabled();
    expect(await page.evaluate(() =>
      (window as unknown as { publicationStorageProbe: { attempts: unknown[] } }).publicationStorageProbe.attempts)).toHaveLength(0);
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("real compiled SugarCube route matches native runtime state", async ({ page }) => {
  const fixture = exportsFixture(); const directory = await mkdtemp(join(tmpdir(), "cyoa-sugarcube-e2e-"));
  try {
    const result = await fixture.service.exportTwee("ignored"); const file = join(directory, "story.html"); await writeFile(file, result.html);
    await page.goto(pathToFileURL(file).href); await page.getByText("Continue 1", { exact: true }).click();
    await page.getByText("Continue 2", { exact: true }).click();
    const sugarState = await page.evaluate(() => (globalThis as typeof globalThis & { SugarCube: { State: { variables: { cyoa: unknown } } } }).SugarCube.State.variables.cyoa);
    let native = createNativePlayerSession(fixture.bundle, fixture.playerConfig);
    native = chooseNativePlayerSession(fixture.bundle, fixture.playerConfig, native, "choice-0").session;
    native = chooseNativePlayerSession(fixture.bundle, fixture.playerConfig, native, "choice-1").session;
    expect(sugarState).toEqual(native.state);
  } finally { fixture.database.close(); await rm(directory, { recursive: true, force: true }); }
});
