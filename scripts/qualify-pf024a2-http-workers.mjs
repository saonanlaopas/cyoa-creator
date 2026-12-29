// Use a fresh, explicitly disposable state file from the PF-024A2 qualification seed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const repository = process.env.CYOA_QUALIFICATION_REPO ?? process.cwd();
const load = (path) => import(pathToFileURL(join(repository, path)));
const jsonHeaders = { "content-type": "application/json" };

if (resolve(process.argv[1] ?? "") === script) {
  const [mode, statePath] = process.argv.slice(2);
  if (!statePath || !["--run", "--serve"].includes(mode)) throw new Error("Use --run with a disposable qualification state file.");
  if (mode === "--serve") await serve(statePath);
  else await run(statePath);
}

async function serve(directory) {
  const { ArtworkStoragePilot } = await load("packages/persistence/dist/index.js");
  const { buildApp } = await load("apps/server/dist/app.js");
  const app = buildApp({ artworkStoragePilot: ArtworkStoragePilot.reopen(directory) });
  const events = monitorEventLoopDelay({ resolution: 10 });
  events.enable();
  const timer = setInterval(() => {
    if (events.max > 100e6) console.error(JSON.stringify({ loopMaxMs: events.max / 1e6, at: Date.now() }));
    events.reset();
  }, 250);
  console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
  process.once("SIGTERM", async () => {
    clearInterval(timer);
    await app.close();
    process.exit(0);
  });
}

async function run(statePath) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const { ArtworkStoragePilot } = await load("packages/persistence/dist/index.js");
  const servers = [];
  try {
    const source = await start(state.pilot);
    servers.push(source);
    const targetPilot = ArtworkStoragePilot.createQualification(state.restore);
    const target = await start(targetPilot.directory);
    servers.push(target);
    for (const server of servers) {
      const control = await requestJson(server.address + "/api/projects", {
        method: "POST", headers: jsonHeaders, body: JSON.stringify({ name: "Disposable independent authoring probe" }),
      });
      server.control = control.id;
    }
    const projectRoute = `/api/projects/${state.projectId}`;
    await measure(source, "backup", async () => {
      const backup = await requestJson(source.address + projectRoute + "/recovery/backups", { method: "POST" });
      state.archive = join(state.pilot, "recovery-v3", backup.record.backupId, "backup.zip");
      state.receipt = backup.record;
      writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    });
    await measure(target, "restore", async () => {
      const restored = await restore(target.address, state);
      assert.equal(restored.fingerprint, state.receipt.fingerprint);
    });
    // The restore has consumed this run's disposable attachment. Release its
    // space before the separate duplication measurement.
    unlinkSync(state.archive);
    await measure(source, "duplicate", async () => {
      const copy = await requestJson(source.address + projectRoute + "/duplicate", {
        method: "POST", headers: { ...jsonHeaders, "x-cyoa-recovery-operation": randomUUID() },
        body: JSON.stringify({ name: "Independent HTTP qualification duplicate" }),
      });
      assert.notEqual(copy.id, state.projectId);
    });
  } finally {
    for (const { child } of servers) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
}

async function start(directory) {
  const child = spawn(process.execPath, ["--max-old-space-size=192", script, "--serve", directory], {
    env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const [address] = await Promise.race([once(lines, "line"), once(child, "exit").then(() => {
      throw new Error("Disposable qualification server stopped");
    })]);
    return { child, address };
  } finally { lines.close(); }
}

async function requestJson(url, options = {}) {
  const result = await new Promise((resolve, reject) => {
    const outgoing = request(url, { method: options.method, headers: options.headers }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) outgoing.destroy(new Error("Oversized qualification JSON response"));
        else chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    outgoing.setTimeout(900_000, () => outgoing.destroy(new Error("Qualification request timed out")));
    outgoing.once("error", reject);
    if (options.body && typeof options.body !== "string") {
      void pipeline(Readable.from(options.body, { objectMode: false }), outgoing).catch(reject);
    } else outgoing.end(options.body);
  });
  if (result.status >= 400) throw Object.assign(new Error(`HTTP ${result.status}: ${result.body.slice(0, 300)}`), { status: result.status });
  return JSON.parse(result.body);
}

async function restore(address, state) {
  const boundary = `qualification-${randomUUID()}`;
  const beginning = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="qualification.zip"\r\nContent-Type: application/zip\r\n\r\n`);
  const end = Buffer.from(`\r\n--${boundary}--\r\n`);
  async function* body() {
    yield beginning;
    yield* createReadStream(state.archive, { highWaterMark: 64 * 1024 });
    yield end;
  }
  return requestJson(address + "/api/recovery/streaming-backups/restore", {
    method: "POST", body: body(),
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(beginning.length + state.receipt.bytes + end.length),
      "x-cyoa-recovery-operation": randomUUID(), "x-cyoa-recovery-digest": state.receipt.archiveSha256,
      "x-cyoa-recovery-project": state.projectId,
    },
  });
}

async function measure(server, step, runOperation) {
  const startedAt = Date.now(), start = performance.now();
  const samples = [];
  let active = true;
  const observe = async (method, interval) => {
    const requests = [];
    let edit = 0;
    while (active) {
      const from = performance.now();
      let status = 200;
      try {
        await requestJson(server.address + `/api/projects/${server.control}`, method === "PATCH" ? {
          method, headers: jsonHeaders, body: JSON.stringify({ name: `Disposable authoring change ${++edit}` }),
        } : { method });
      } catch (error) { status = error.status ?? 0; }
      requests.push({ status, ms: performance.now() - from });
      await delay(interval);
    }
    return summarize(requests);
  };
  const reads = observe("GET", 125), writes = observe("PATCH", 500);
  const timer = setInterval(() => samples.push(processMemory(server.child.pid)), 200);
  let seconds;
  try {
    await runOperation();
    seconds = (performance.now() - start) / 1000;
  } finally {
    active = false;
    clearInterval(timer);
    const [get, patch] = await Promise.all([reads, writes]);
    console.log(JSON.stringify({ step, startedAt, seconds, get, patch,
      peakHttpKiB: Math.max(0, ...samples.map((sample) => sample.http)),
      peakWorkerKiB: Math.max(0, ...samples.map((sample) => sample.worker)),
      peakTreeKiB: Math.max(0, ...samples.map((sample) => sample.total)),
    }));
  }
}

function summarize(samples) {
  const durations = samples.map(({ ms }) => ms).sort((left, right) => left - right);
  const statuses = {};
  for (const { status } of samples) statuses[status] = (statuses[status] ?? 0) + 1;
  return { count: samples.length, p95: durations[Math.ceil(durations.length * 0.95) - 1], max: durations.at(-1), statuses };
}

function processMemory(pid) {
  const processes = new Map();
  for (const id of readdirSync("/proc")) {
    if (!/^\d+$/.test(id)) continue;
    try {
      const status = readFileSync(`/proc/${id}/status`, "utf8");
      processes.set(Number(id), { parent: Number(status.match(/^PPid:\s+(\d+)/m)?.[1] ?? 0),
        rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) });
    } catch { /* A process can exit while being sampled. */ }
  }
  const http = processes.get(pid)?.rss ?? 0;
  const workers = [...processes.values()].filter(({ parent }) => parent === pid).map(({ rss }) => rss);
  return { http, worker: Math.max(0, ...workers), total: http + workers.reduce((sum, rss) => sum + rss, 0) };
}
