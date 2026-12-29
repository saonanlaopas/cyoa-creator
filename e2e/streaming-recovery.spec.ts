import { expect, test } from "playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSha256 } from "../packages/persistence/dist/index.js";
import { fixtureImage, imageMetadata } from "./helpers/image-assets.js";

test("Creator downloads a streamed ZIP64 archive and previews and restores it to a fresh pilot", async ({ page, browser }) => {
  test.setTimeout(60_000);
  const directory = await mkdtemp(join(tmpdir(), "cyoa-streamed-browser-"));
  const children: ChildProcess[] = [];
  const start = async (seed?: string) => {
    const child = spawn(process.execPath, ["e2e/helpers/streaming-pilot.mjs", directory, ...(seed ? [seed] : [])],
      { env: { NODE_ENV: "test", PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "", stdout = "";
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    return new Promise<{ address: string; projectId: string; candidate: { assetId: string; versionId: string } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Disposable app startup timeout: ${stderr}`)), 15_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Disposable app exited: ${stderr}`)); });
      child.stdout!.on("data", (chunk) => {
        stdout += String(chunk);
        const end = stdout.indexOf("\n");
        if (end < 0) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout.slice(0, end))); } catch (error) { reject(error); }
      });
    });
  };
  try {
    const original = fixtureImage(91, 61), seed = join(directory, "seed.json");
    await writeFile(seed, JSON.stringify({ original: original.toString("base64"), metadata: imageMetadata }));
    const { address, projectId, candidate } = await start(seed);
    const { address: destination } = await start();
    await page.addInitScript((id) => {
      localStorage.setItem("story-to-cyoa.long-form-project-id", id);
      localStorage.setItem("story-to-cyoa.long-form-stage", "recovery");
    }, projectId);
    await page.goto(`${address}/#long-form`);
    const workspace = page.getByLabel("Backup and recovery");
    const downloading = page.waitForEvent("download");
    await workspace.getByRole("button", { name: "Create, verify & download backup" }).click();
    const download = await downloading;
    expect(download.url()).toMatch(/\/backups\/[^/]+\/download$/);
    const path = (await download.path())!;
    expect((await stat(path)).size).toBeGreaterThan(original.length);
    const restore = await browser.newPage();
    try {
      await restore.goto(`${destination}/#long-form`);
      const restoreForm = restore.getByLabel("Restore project backup");
      await restoreForm.getByLabel("Project backup file").setInputFiles(path);
      await restoreForm.getByRole("button", { name: "Verify & preview" }).click();
      await expect(restoreForm.getByText("Full-fidelity ZIP64")).toBeVisible();
      expect((await restore.request.get(`${destination}/api/projects/${projectId}`)).status()).toBe(404);
      await restoreForm.getByLabel("I reviewed the identity, scope, exclusions, and collision state.").check();
      await restoreForm.getByRole("button", { name: "Restore as project" }).click();
      await expect(restore.getByLabel("Switch project")).toHaveValue(projectId);
      const saved = await restore.request.get(`${destination}/api/long-form/projects/${projectId}/assets/${candidate.assetId}`);
      await expect(saved).toBeOK();
      expect((await saved.json()).selected).toMatchObject({
        id: candidate.versionId, originalAvailability: "available", content: { provenance: { sourceSha256: imageSha256(original) } },
      });
    } finally { await restore.close(); }

    const privateDownload = page.waitForEvent("download");
    await workspace.getByRole("button", { name: "Export privacy-redacted archive" }).click();
    const redactedPath = (await (await privateDownload).path())!;
    const { address: redactedDestination } = await start();
    const redacted = await browser.newPage();
    try {
      await redacted.goto(`${redactedDestination}/#long-form`);
      const restoreForm = redacted.getByLabel("Restore project backup");
      await restoreForm.getByLabel("Project backup file").setInputFiles(redactedPath);
      await restoreForm.getByRole("button", { name: "Verify & preview" }).click();
      await expect(restoreForm.getByText("Privacy-redacted ZIP64")).toBeVisible();
      await restoreForm.getByLabel("I reviewed the identity, scope, exclusions, and collision state.").check();
      await restoreForm.getByRole("button", { name: "Restore as project" }).click();
      await expect(redacted.getByLabel("Switch project")).toHaveValue(projectId);
      await redacted.getByRole("button", { name: "Backup & recovery" }).click();
      const coverage = redacted.getByLabel("Backup and recovery");
      await expect(coverage.getByText("Some exact artwork originals were removed by privacy redaction.")).toBeVisible();
      await expect(coverage.getByRole("button", { name: "Create, verify & download backup" })).toBeDisabled();
    } finally { await redacted.close(); }
  } finally {
    await Promise.all(children.filter((child) => child.exitCode === null && child.signalCode === null).map(async (child) => {
      const exit = once(child, "exit");
      child.kill("SIGTERM");
      await exit;
    }));
    await rm(directory, { recursive: true, force: true });
  }
});
