// Node/Chromium qualification over loopback on existing disposable qualification pilots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
if (process.argv[2] === "--serve") {
  const { ArtworkStoragePilot } = await import("../packages/persistence/dist/index.js");
  const { buildApp } = await import("../apps/server/dist/app.js");
  const app = buildApp({ artworkStoragePilot: ArtworkStoragePilot.reopen(process.argv[3]) });
  console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
  process.on("SIGTERM", () => app.close().then(() => process.exit(0)));
}

const peak = () => ({ rssKiB: 0, pssKiB: 0 });
async function usage(pids) {
  const total = peak();
  for (const pid of pids) {
    try {
      const stats = await readFile(`/proc/${pid}/smaps_rollup`, "utf8");
      total.rssKiB += Number(stats.match(/^Rss:\s+(\d+)/m)?.[1] ?? 0);
      total.pssKiB += Number(stats.match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return total;
}

export async function qualifyBrowser(state) {
  const { chromium } = await import("playwright");
  const { ArtworkStoragePilot } = await import("../packages/persistence/dist/index.js");
  const downloads = await mkdtemp(join(state.source, "chromium-"));
  const children = [];
  const start = async (directory) => {
    const child = spawn(process.execPath, ["--max-old-space-size=192", script, "--serve", directory],
      { env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const lines = createInterface({ input: child.stdout });
    try {
      return await Promise.race([once(lines, "line").then(([line]) => line), once(child, "exit").then(() => {
        throw new Error("Disposable Chromium server stopped");
      })]);
    } finally { lines.close(); }
  };
  let browser, sampler, sampling;
  let phase = "startup";
  const metrics = {};
  const throughput = 16 * 1024 * 1024;
  try {
    const source = await start(state.pilot);
    const target = await start(ArtworkStoragePilot.createQualification(state.restore).directory);
    browser = await chromium.launch({ downloadsPath: downloads });
    const session = await browser.newBrowserCDPSession();
    const page = await browser.newPage();
    page.setDefaultTimeout(480_000);
    const network = await page.context().newCDPSession(page);
    await network.send("Network.enable");
    await network.send("Network.emulateNetworkConditions", { offline: false, latency: 25,
      downloadThroughput: throughput, uploadThroughput: throughput, connectionType: "ethernet" });
    await page.goto(`${source}/#long-form`);
    sampler = setInterval(() => {
      if (sampling) return;
      const label = phase;
      sampling = (async () => {
        const { processInfo } = await session.send("SystemInfo.getProcessInfo");
        const chrome = await usage(processInfo.map(({ id }) => id));
        const node = await usage(children.map(({ pid }) => pid));
        const stats = metrics[label] ??= { chromium: peak(), serverTree: peak() };
        for (const measure of ["rssKiB", "pssKiB"]) {
          stats.chromium[measure] = Math.max(stats.chromium[measure], chrome[measure]);
          stats.serverTree[measure] = Math.max(stats.serverTree[measure], node[measure]);
        }
      })().catch(() => {}).finally(() => { sampling = undefined; });
    }, 300);
    const timed = async (label, action) => {
      phase = label;
      const started = performance.now();
      const result = await action();
      const stats = metrics[label] ??= { chromium: peak(), serverTree: peak() };
      stats.seconds = (performance.now() - started) / 1000;
      return result;
    };
    const file = await timed("download", async () => {
      const path = `/api/projects/${state.projectId}/recovery/backups/${state.receipt.backupId}/download`;
      const pending = page.waitForEvent("download");
      await page.evaluate((url) => { const link = document.createElement("a"); link.href = url; link.download = "disposable.zip"; link.click(); }, path);
      const download = await pending;
      const file = await download.path();
      assert.equal((await stat(file)).size, state.receipt.bytes);
      return file;
    });
    await page.goto(`${target}/#long-form`);
    const form = page.getByLabel("Restore project backup");
    const fileInput = form.getByLabel("Project backup file");
    await fileInput.setInputFiles(file);
    await timed("cancel", async () => {
      const aborted = await page.evaluate(async () => {
        const input = document.querySelector('input[type="file"]');
        const data = new FormData();
        data.append("file", input.files[0]);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 900);
        try {
          await fetch("/api/recovery/streaming-backups/preview", { method: "POST", body: data, signal: controller.signal });
          return false;
        } catch (error) { return error.name === "AbortError"; }
        finally { clearTimeout(timer); }
      });
      assert(aborted);
      assert.equal((await page.request.get(`${target}/api/projects/${state.projectId}`)).status(), 404);
    });
    await timed("preview", async () => {
      await form.getByRole("button", { name: "Verify & preview" }).click();
      await form.getByText("Full-fidelity ZIP64").waitFor();
      assert.equal((await page.request.get(`${target}/api/projects/${state.projectId}`)).status(), 404);
    });
    await timed("restore", async () => {
      await form.getByLabel("I reviewed the identity, scope, exclusions, and collision state.").check();
      await form.getByRole("button", { name: "Restore as project" }).click();
      await page.waitForFunction((id) => document.querySelector('select[aria-label="Switch project"]')?.value === id, state.projectId);
      const status = await page.request.get(`${target}/api/projects/${state.projectId}/recovery`);
      assert(status.ok());
      assert.equal((await status.json()).currentProjectFingerprint, state.receipt.fingerprint);
    });
    return { networkBytesPerSecond: throughput, latencyMs: 25, metrics };
  } finally {
    clearInterval(sampler);
    await sampling;
    await browser?.close();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(downloads, { recursive: true, force: true });
  }
}
