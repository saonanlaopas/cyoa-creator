// Node/Chromium qualification over loopback on existing disposable qualification pilots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
      if (total.pssKiB !== null) total.pssKiB += Number(stats.match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
    } catch (error) {
      if (["EACCES", "EPERM"].includes(error.code)) {
        const stats = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
        total.rssKiB += Number(stats.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
        total.pssKiB = null;
      } else if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return total;
}

const phaseMetrics = () => ({ chromium: peak(), serverTree: peak(), sourceWorker: peak(), restoreWorker: peak() });
function measurePeak(target, sample) {
  target.rssKiB = Math.max(target.rssKiB, sample.rssKiB);
  target.pssKiB = target.pssKiB === null || sample.pssKiB === null ? null : Math.max(target.pssKiB, sample.pssKiB);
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
  const throughput = 24 * 1024 * 1024;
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
        const [chrome, source, target] = await Promise.all([
          usage(processInfo.map(({ id }) => id)), usage([children[0].pid]), usage([children[1].pid]),
        ]);
        const stats = metrics[label] ??= phaseMetrics();
        measurePeak(stats.chromium, chrome);
        measurePeak(stats.sourceWorker, source);
        measurePeak(stats.restoreWorker, target);
        measurePeak(stats.serverTree, { rssKiB: source.rssKiB + target.rssKiB,
          pssKiB: source.pssKiB === null || target.pssKiB === null ? null : source.pssKiB + target.pssKiB });
      })().catch(() => {}).finally(() => { sampling = undefined; });
    }, 300);
    const timed = async (label, action) => {
      phase = label;
      const started = performance.now();
      const result = await action();
      const stats = metrics[label] ??= phaseMetrics();
      stats.seconds = (performance.now() - started) / 1000;
      if (process.env.CYOA_RECOVERY_BROWSER_PROGRESS) {
        await writeFile(process.env.CYOA_RECOVERY_BROWSER_PROGRESS, JSON.stringify({ networkBytesPerSecond: throughput, metrics }, null, 2));
      }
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
      const pending = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/recovery/streaming-backups/preview" && response.request().method() === "POST");
      await form.getByRole("button", { name: "Verify & preview" }).click();
      const response = await pending;
      assert.equal(response.status(), 200, "preview response");
      await form.getByText("Full-fidelity ZIP64").waitFor();
      assert.equal((await page.request.get(`${target}/api/projects/${state.projectId}`)).status(), 404);
    });
    const recovery = await timed("restore", async () => {
      await form.getByLabel("I reviewed the identity, scope, exclusions, and collision state.").check();
      const pending = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/recovery/streaming-backups/restore" && response.request().method() === "POST");
      await form.getByRole("button", { name: "Restore as project" }).click();
      const response = await pending;
      assert.equal(response.status(), 201, "strict restore response");
      const receipt = await response.json();
      assert.equal(receipt.fingerprint, state.receipt.fingerprint);
      await page.getByLabel("Switch project").locator(`option[value="${state.projectId}"]:checked`).waitFor({ state: "attached" });
      const status = await page.request.get(`${target}/api/projects/${state.projectId}/recovery`);
      assert(status.ok());
      return { restoredFingerprint: receipt.fingerprint, fingerprintAfterOpening: (await status.json()).currentProjectFingerprint };
    });
    return { networkBytesPerSecond: throughput, latencyMs: 25, metrics, ...recovery };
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

// Chromium's native download can bypass target-level CDP throttling. This probe
// measures the same HTTP attachment under real consumer backpressure.
if (process.argv[2] === "--slow-delivery") {
  const { createHash } = await import("node:crypto");
  const { setTimeout } = await import("node:timers/promises");
  const { ArtworkStoragePilot } = await import("../packages/persistence/dist/index.js");
  const { buildApp } = await import("../apps/server/dist/app.js");
  const state = JSON.parse(await readFile(process.argv[3], "utf8"));
  const app = buildApp({ artworkStoragePilot: ArtworkStoragePilot.reopen(state.pilot) });
  const rate = 8 * 1024 * 1024;
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const started = performance.now();
    const result = await fetch(`${address}/api/projects/${state.projectId}/recovery/backups/${state.receipt.backupId}/download`);
    assert.equal(result.status, 200);
    let bytes = 0;
    const hash = createHash("sha256");
    const transferring = performance.now();
    for await (const chunk of result.body) {
      hash.update(chunk);
      bytes += chunk.length;
      const wait = transferring + 1000 * bytes / rate - performance.now();
      if (wait > 0) await setTimeout(wait);
    }
    assert.equal(bytes, state.receipt.bytes);
    assert.equal(hash.digest("hex"), state.receipt.archiveSha256);
    console.log(JSON.stringify({ bytes, bytesPerSecond: rate, seconds: (performance.now() - started) / 1000,
      transferSeconds: (performance.now() - transferring) / 1000, rssKiB: process.resourceUsage().maxRSS }));
  } finally { await app.close(); }
}
