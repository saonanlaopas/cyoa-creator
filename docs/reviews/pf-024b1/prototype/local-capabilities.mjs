import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2] ?? "");
assert(root.split("/").at(-1).startsWith("pf024b1-disposable-"));
await readFile(join(root, "fixture.json"));
const index = await readFile(join(root, "large-http/index.html"), "utf8");
const meta = index.match(/<script id="artwork-catalog" type="application\/json">([^<]+)<\/script>/)[1];
const digest = JSON.parse(meta).artwork["bg-0"].digest;
const pagePath = join(root, "file-capabilities.html");
await writeFile(pagePath, '<!doctype html><label>Pick portable artwork<input type="file"></label>');
const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");
const runtime = await import(pathToFileURL(join(process.cwd(), "packages/runtime/dist/index.js")).href);
const { bundle } = JSON.parse(index.match(/<script id="pf-bundle" type="application\/json">([^<]+)<\/script>/)[1]);
const legacy = structuredClone(bundle);
const art = legacy.world.assets[0];
const illustrated = { schemaId: "cyoa.illustrated-presentation", schemaVersion: 1, assets: [], scenes: [] };
legacy.illustratedPresentation = illustrated;
function reference(index) {
  const id = `legacy-art-${index}`;
  illustrated.assets.push({ ...art, id });
  illustrated.scenes.push({ passageId: `passage-${index}`, background: id, portraits: [], dialogue: [] });
}
for (let i = 0; i < 200; i++) reference(i);
legacy.bundleFingerprint = runtime.nativeBundleFingerprint(legacy);
runtime.validateNativeGameBundle(legacy);
reference(200);
legacy.bundleFingerprint = runtime.nativeBundleFingerprint(legacy);
assert.throws(() => runtime.validateNativeGameBundle(legacy),
  error => error.findings?.some(item => item.path === "illustratedPresentation.assets" && /200/.test(item.message)));
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ offline: true });
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(pagePath).href);
  const source = `./large-http/media/${digest}.png`;
  const summary = await page.evaluate(async url => {
    const attempt = async fn => { try { return await fn(); } catch (error) { return error.name; } };
    const fetchLocal = await attempt(async () => (await fetch(url)).ok);
    const drawing = new Image();
    drawing.src = url;
    const imageLoad = await attempt(async () => { await drawing.decode(); return drawing.naturalWidth; });
    const canvasReadback = await attempt(() => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      ctx.drawImage(drawing, 0, 0);
      return Boolean(ctx.getImageData(0, 0, 1, 1));
    });
    return { secureContext: isSecureContext, directoryPickerExposed: typeof showDirectoryPicker === "function",
      directoryInputExposed: "webkitdirectory" in document.querySelector("input"), fetchLocal, imageLoad, canvasReadback };
  }, source);
  await page.getByLabel("Pick portable artwork").setInputFiles(join(root, source));
  const chosenHash = await page.getByLabel("Pick portable artwork").evaluate(async box => {
    const file = box.files[0];
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, "0")).join("");
  });
  assert.equal(chosenHash, digest);
  const staticFile = await ctx.newPage();
  await staticFile.goto(pathToFileURL(join(root, "static/index.html")).href);
  await staticFile.getByRole("alert").waitFor({ timeout: 10_000 });
  assert.equal(await staticFile.getByRole("heading", { level: 1, name: "Passage 0" }).count(), 0);
  console.log(JSON.stringify({ browser: browser.version(), browserContextOffline: true, ...summary,
    chosenFileDigestVerified: true, originalStaticDirectFileReportedError: true,
    legacyIllustratedProjectionAccepted200AndRejected201: true }));
} finally { await browser.close(); }
