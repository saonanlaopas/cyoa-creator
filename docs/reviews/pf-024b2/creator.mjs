// Run from the repository root with the documented Node/tsx and built Creator.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { createReadStream, createWriteStream, statfsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { ArtworkStoragePilot, artworkBinaryStore } from "../../../packages/persistence/dist/index.js";
import { verifyDeferredPackage } from "../../../apps/server/dist/services/deferred-publication-package.js";
import { StoredZipSpoolReader } from "../../../apps/server/dist/services/recovery/zip64.js";
import { completeConnectedTextGame, approveGamePlan, applyGameEdit, proposeGameEdit, submitGameDraft, acceptGameDrafts } from "../../../e2e/helpers/connected-text-game.ts";
import { authoredWorld } from "../../../e2e/helpers/world.ts";
import { chromium, expect } from "playwright/test";

const head = "776844a2847601e3c03f53dff8c55c5c715236f6";
const requireServer = createRequire(new URL("../../../apps/server/package.json", import.meta.url));
const sharp = requireServer("sharp");
const { unzipSync } = requireServer("fflate");
const opening = "passage-shared-opening";
const passageChoice = "choice-passage-route-1-act-continue";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const shaFile = async path => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};

const [mode, input] = process.argv.slice(2);
assert(["init", "graph", "art", "scenes", "publish", "play", "recover", "legacy", "qualify"].includes(mode));
assert(input || mode === "init", "Supply the path of the generated disposable qualification workspace.");
await main(mode, input);

async function main(mode, input) {
  const root = mode === "init" ? await mkdtemp(join(resolve(input ?? tmpdir()), "pf024b2-disposable-")) : resolve(input);
  assert(basename(root).startsWith("pf024b2-disposable-"), "A fresh qualification directory is mandatory.");
  const statePath = join(root, "state.json");
  const stage = join(root, "staged");
  const state = mode === "init" ? {
    head, pilot: ArtworkStoragePilot.createQualification(root).directory, projectId: randomUUID(), assets: [], passages: [],
    targetAssets: Number(process.env.B2_ASSETS ?? 1100), targetPassages: Number(process.env.B2_PASSAGES ?? 520),
  } : JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(state.head, head);
  assert(dirname(state.pilot) === root && basename(state.pilot).startsWith("creator-artwork-pilot-qualification-"));
  assert(state.targetAssets >= 16 && state.targetAssets <= 1200 && state.targetPassages >= 16 && state.targetPassages <= 700);
  await mkdir(stage, { recursive: true });
  const saveState = async () => {
    const temp = statePath + ".tmp";
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, statePath);
  };
  if (mode === "init") {
    await saveState();
    console.error("Disposable run", root);
  }
  const servers = [];
  const measure = async (name, work) => {
    const priorDisk = allocated(root), priorVolumeFree = freeBytes(root);
    let peakDisk = priorDisk, peakCreatorRssKiB = 0, peakLabTreeRssKiB = 0, peakRecoveryWorkerRssKiB = 0, peakVolumeGrowthBytes = 0;
    const sample = () => {
      peakDisk = Math.max(peakDisk, allocated(root));
      peakVolumeGrowthBytes = Math.max(peakVolumeGrowthBytes, priorVolumeFree - freeBytes(root));
      peakCreatorRssKiB = Math.max(peakCreatorRssKiB, ...servers.map(({ child }) => treeRss(child.pid)));
      peakLabTreeRssKiB = Math.max(peakLabTreeRssKiB, treeRss(process.pid));
      peakRecoveryWorkerRssKiB = Math.max(peakRecoveryWorkerRssKiB, workerRss(servers.map(({ child }) => child.pid)));
    };
    const since = performance.now(), timer = setInterval(sample, 2000);
    try {
      const result = await work();
      sample();
      const entry = { phase: name, seconds: +(performance.now() - since).toFixed(2) / 1000, priorDisk, peakDisk,
        endDisk: allocated(root), peakVolumeGrowthBytes, peakCreatorRssKiB, peakLabTreeRssKiB, peakRecoveryWorkerRssKiB, ...result };
      console.log(JSON.stringify(entry));
    } catch (error) {
      sample();
      console.log(JSON.stringify({ phase: name, result: "failed", seconds: (performance.now() - since) / 1000, priorDisk, peakDisk, peakVolumeGrowthBytes,
        peakCreatorRssKiB, peakLabTreeRssKiB, peakRecoveryWorkerRssKiB, message: String(error.message).slice(0, 900) }));
      throw error;
    } finally { clearInterval(timer); }
  };
  const app = await start(state.pilot, stage, state.projectId);
  servers.push(app);
  const { address, call } = app;
  const { projectId } = state;
  const assetMetadata = (i, newer = false) => ({ title: `Qualification illustration ${String(i).padStart(4, "0")}${newer ? " revised" : ""}`,
    description: "A generated harbor palette with ridges, channel marks and a contrasting foreground.",
    altText: `Harbor illustration ${i}${newer ? " revised" : ""}`, tags: ["qualification", "harbor"], credit: newer ? "Revised lab credit" : "Original lab credit", license: "CC0" });
  const approve = async candidate => {
    const pin = { projectId, assetId: candidate.assetId, versionId: candidate.versionId };
    const preview = await call("review_asset", pin);
    const result = await call("approve_asset", { ...pin, approved: true, operationId: randomUUID(), fingerprint: preview.fingerprint });
    return { assetId: result.assetId, versionId: result.versionId };
  };
  const scene = async (passageId, apply) => {
    const current = (await call("read_scene", { projectId, passageId })).scene;
    const proposed = { ...current, ...apply(current) };
    const reviewed = await call("review_scene", { projectId, scene: proposed });
    return call("apply_scene", { projectId, scene: proposed, approved: true, operationId: randomUUID(), fingerprint: reviewed.fingerprint });
  };
  const staged = async (i, generated) => {
    const filename = `generated-${i}.${generated.format}`;
    const file = join(stage, filename);
    await writeFile(file, generated.bytes, { flag: "wx", mode: 0o600 });
    try {
      return await call("import_staged_asset", { projectId, filename, sourceSha256: digest(generated.bytes), operationId: randomUUID(),
        metadata: assetMetadata(i), approved: true });
    } finally { await rm(file); }
  };
  try {
    if (mode === "init") await measure("creator-foundations-and-historical-input", async () => {
      const denied = await fetch(address + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(denied.status, 401);
      await call("create_project", { projectId, operationId: randomUUID(), approved: true, name: "Disposable illustrated coastal routes" });
      const result = await completeConnectedTextGame(call, projectId);
      state.tail = "choice-passage-route-1-act-continue";
      const graph = await call("read_game_record", { projectId, kind: "choice", entityId: state.tail });
      state.exit = graph.record.content.destinationPassageId;
      const image = await generateImage(0);
      const anchor = await approve(await staged(0, image));
      state.assets.push({ old: anchor, originalDigest: digest(image.bytes), format: image.format, width: image.width, height: image.height });
      const world = await authoredWorld(call, projectId, anchor);
      world.waitUntil = true;
      const worldReview = await call("review_world", { projectId, world });
      await call("apply_world", { projectId, world, approved: true, operationId: randomUUID(), fingerprint: worldReview.fingerprint });
      await scene(opening, () => ({ layout: "illustrated", background: anchor, dialogue: [{ speaker: "Guide", text: "Check the tide marks before the crossing." }] }));
      const ready = await call("publication_readiness", { projectId });
      assert(ready.ready, JSON.stringify(ready.blockers));
      const compiled = await call("compile_game", { projectId, operationId: randomUUID(), headFingerprint: ready.headFingerprint, fingerprint: ready.fingerprint, approved: true });
      state.historicalInput = compiled.inputVersionId;
      const historical = await exportRelease(app, state, join(root, "historical.zip"), compiled.inputVersionId);
      state.historicalSha = historical.archiveSha;
      const pilot = ArtworkStoragePilot.reopen(state.pilot);
      const db = pilot.open();
      try {
        const store = artworkBinaryStore(db);
        store.beginMigration(projectId);
        while (store.copyMigrationBatch(projectId, 10)) { /* Existing guarded pilot path. */ }
        store.finishMigration(projectId);
        assert.equal(store.originalAvailability(projectId, anchor.versionId), "legacy-unavailable");
      } finally { db.close(); }
      await saveState();
      return { unauthorizedStatus: denied.status, originalPassages: result.passages.length, historical: historical.counts, legacyOriginal: "unavailable" };
    });

    if (mode === "graph") {
      await measure("mcp-reviewed-graph-expansion", async () => {
        const seed = (await call("read_game_record", { projectId, kind: "passage", entityId: "passage-route-1-act" })).record.content;
        const seedChoice = (await call("read_game_record", { projectId, kind: "choice", entityId: passageChoice })).record.content;
        assert(state.tail && state.exit);
        for (let from = state.passages.length; from < state.targetPassages; from += 5) {
          const structure = (await call("read_game_record", { projectId, kind: "structure" })).record;
          const tail = (await call("read_game_record", { projectId, kind: "choice", entityId: state.tail })).record;
          const passageKey = "create:passage-plan:passage", choiceKey = "create:passage-plan:choice", sequenceKey = `collection:sequence:${seed.sequenceId}:passageIds`;
          const end = Math.min(state.targetPassages, from + 5);
          const operations = [
            { targetKey: `choice:${tail.entityId}`, kind: "set-fields", changes: { destinationPassageId: `$new:section-${from}` } },
          ];
          for (let i = from; i < end; i++) {
            const next = i + 1 < end ? `$new:section-${i + 1}` : state.exit;
            operations.push({ targetKey: passageKey, kind: "add-entity", entityKind: "passage", item: {
              ...seed, id: `$new:section-${i}`, choiceIds: [`$new:next-${i}`], position: i + 10, interactionMode: "decisions",
              title: `Coastal log ${i + 1}`, summary: `Survey channel marker ${i + 1} and keep the crossing record.`,
              purpose: "Record the route and act on the tide report.", wordTarget: 160, setupThreadIds: [], payoffThreadIds: [],
              requiredFactIds: [], revealedFactIds: [], preservedDifferenceIds: [],
            } }, { targetKey: choiceKey, kind: "add-entity", entityKind: "choice", item: {
              ...seedChoice, id: `$new:next-${i}`, sourcePassageId: `$new:section-${i}`, destinationPassageId: next,
              effects: [], label: `Continue survey ${i + 1}`, narrativeIntent: "Carry the route notes to the next station.",
              sourceDecisionIds: [], position: 0, prerequisiteFacts: [], availabilityCondition: null,
            } }, { targetKey: sequenceKey, kind: "append-passage", passageId: `$new:section-${i}` });
          }
          // Stick to the actual schema keys in the approved seed choice.
          for (const { item } of operations) if (item) for (const key of ["prerequisiteFacts", "availabilityCondition"]) if (!(key in seedChoice)) delete item[key];
          const targets = [passageKey, choiceKey, sequenceKey].map(key => ({ key, versionId: structure.id }));
          targets.push({ key: `choice:${tail.entityId}`, versionId: tail.id });
          const proposal = await proposeGameEdit(call, projectId, `Add the reviewed coastal survey passages ${from + 1} through ${end}.`, targets, operations);
          const saved = await call("get_edit", { projectId, proposalId: proposal.proposalId });
          await applyGameEdit(call, projectId, proposal.proposalId);
          for (let i = from; i < end; i++) state.passages.push(saved.proposal.generatedIds[`$new:section-${i}`]);
          state.tail = saved.proposal.generatedIds[`$new:next-${end - 1}`];
          await saveState();
          if (end % 70 === 0) console.error("Reviewed graph passages", end);
        }
        await approveGamePlan(call, projectId);
        return { addedPassages: state.passages.length };
      });
      await measure("mcp-context-bound-authored-drafts", async () => {
        let words = 0;
        for (let from = state.drafts ?? 0; from < state.passages.length; from += 12) {
          const selections = [];
          for (let i = from; i < Math.min(state.passages.length, from + 12); i++) {
            const passageId = state.passages[i], prose = proseFor(i);
            const draft = await submitGameDraft(call, projectId, passageId, prose);
            selections.push({ passageId, candidateDraftVersionId: draft.draftVersionId });
            words += prose.split(/\s+/).length;
          }
          await acceptGameDrafts(call, projectId, selections);
          state.drafts = from + selections.length;
          await saveState();
          if (state.drafts % 60 === 0) console.error("Accepted survey drafts", state.drafts);
        }
        return { accepted: state.drafts, wordsThisRun: words };
      });
    }

    if (mode === "art") await measure("mcp-staged-artwork-and-approval-history", async () => {
      assert(state.historicalInput);
      if (!state.creatorApproval) {
        await browserApproval(address, projectId);
        state.creatorApproval = true;
        state.assets[0].latest = latestApproved(state.pilot, projectId, state.assets[0].old.assetId);
        await saveState();
      }
      for (let i = state.assets.length; i < state.targetAssets; i++) {
        const image = await generateImage(i);
        const old = await approve(await staged(i, image));
        const revised = await call("revise_asset", { projectId, assetId: old.assetId, expectedVersionId: old.versionId,
          operationId: randomUUID(), approved: true, metadata: assetMetadata(i, true) });
        const latest = await approve(revised);
        state.assets.push({ old, latest, originalDigest: digest(image.bytes), format: image.format, width: image.width, height: image.height });
        if (i % 20 === 0 || i + 1 === state.targetAssets) await saveState();
        if (i % 100 === 0) console.error("Approved artwork assets", i + 1);
      }
      return { mcpCalls: app.calls(), creatorApproval: state.creatorApproval, catalogue: inspect(state.pilot, projectId), assetInputFormats: Object.fromEntries(["png","jpeg","webp"].map(format =>
        [format, state.assets.filter(asset => asset.format === format).length])) };
    });

    if (mode === "scenes") {
      assert.equal(state.assets.length, state.targetAssets);
      assert.equal(state.drafts, state.targetPassages);
      const pin = i => state.assets[i % state.assets.length].old;
      const actors = ["Guide", "Surveyor", "Pilot"];
      await measure("mcp-exact-historical-scene-pins", async () => {
        for (let i = state.pinned ?? 0; i < state.passages.length; i++) {
          await scene(state.passages[i], () => ({ layout: "illustrated", background: pin(1 + 2 * i),
            portraits: actors.map((character, offset) => ({ character, expression: "alert", position: ["left","center","right"][offset],
              image: pin(2 + 2 * i + (offset ? 137 * offset : 0)) })),
            dialogue: [{ speaker: "Guide", text: `Keep the survey entry for marker ${i + 1} with the route map.` }],
          }));
          state.pinned = i + 1;
          if (i % 25 === 0 || i + 1 === state.passages.length) await saveState();
          if (i % 100 === 0) console.error("Pinned illustrated survey scenes", i + 1);
        }
        if (!state.openingArtCount) {
          await scene(opening, current => ({ portraits: actors.map((character, offset) => ({
            character, expression: "alert", position: ["left","center","right"][offset], image: pin(offset + 1),
          })), dialogue: current.dialogue }));
          state.openingArtCount = 4;
          await saveState();
        }
        return { pinned: state.pinned, sceneReferences: state.pinned * 4 + state.openingArtCount + 1 };
      });
    }

    if (mode === "legacy") await measure("legacy-native-readiness-at-scale", async () => {
      const native = await call("publication_readiness", { projectId }, 600_000);
      return { ready: native.ready, blockers: native.blockers.map(({ code, message }) => ({ code, message: message.slice(0, 220) })) };
    });

    if (["qualify", "publish", "recover", "play"].includes(mode)) {
      await qualify({ mode, state, saveState, root, app, servers, stage, measure, scene });
    }
  } finally {
    for (const server of servers.reverse()) await server.stop();
  }
}

async function start(pilot, stage, projectId) {
  const token = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, ["--max-old-space-size=768", fileURLToPath(new URL("./pilot.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", B2_SOURCE: pilot, B2_STAGE: stage, B2_PROJECT: projectId, B2_TOKEN: token },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const [address] = await Promise.race([once(lines, "line"), once(child, "exit").then(() => { throw Error("Disposable Creator failed to start"); })]);
  lines.close();
  let calls = 0;
  const call = async (name, args, timeoutMs = 120_000) => {
    calls++;
    const reply = await fetch(address + "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }), signal: AbortSignal.timeout(timeoutMs) });
    const result = (await reply.json()).result;
    assert(reply.ok && result && !result.isError, `${name}: ${JSON.stringify(result?.content).slice(0, 850)}`);
    return result.structuredContent;
  };
  return { child, address, call, calls: () => calls, stop: async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit"); child.kill("SIGTERM"); await done;
  } };
}

function freeBytes(path) {
  const volume = statfsSync(path);
  return volume.bavail * volume.bsize;
}

function allocated(path) {
  try { return Number(execFileSync("du", ["-s", "-B1", path], { encoding: "utf8", stdio: ["ignore","pipe","ignore"] }).split(/\s/)[0]); }
  catch { return 0; }
}

function treeRss(pid) {
  const rows = execFileSync("ps", ["-eo", "pid,ppid,rss"], { encoding: "utf8" }).trim().split("\n").slice(1)
    .map(row => row.trim().split(/\s+/).map(Number));
  const ids = new Set([pid]);
  const visit = parent => { for (const [id, owner] of rows) if (owner === parent && !ids.has(id)) { ids.add(id); visit(id); } };
  visit(pid);
  return rows.reduce((sum, [id, , rss]) => sum + (ids.has(id) ? rss : 0), 0);
}

function workerRss(parentPids) {
  const parents = new Set(parentPids);
  const lines = execFileSync("ps", ["-eo", "ppid,rss,args"], { encoding: "utf8" }).split("\n");
  let high = 0;
  for (const line of lines) {
    const row = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (row && parents.has(Number(row[1])) && /\/v3-worker-entry\.[jt]s(?: |$)/.test(row[3])) high = Math.max(high, Number(row[2]));
  }
  return high;
}

function proseFor(i) {
  const markers = ["copper bell", "blue tide pole", "granite post", "white ladder", "old weather vane"];
  const marker = markers[i % markers.length], depth = 2 + i % 11;
  return `At marker ${i + 1} the ${marker} gives the crew a fixed point beside a moving tide. Mira waits until the wake of the supply boat has passed, then reads the gauge twice. The two readings agree. She writes ${depth} fathoms in the ledger and notes which side of the channel still carries the old mooring line.

The pilot leans over the chart. From the deck the next station looks close, but a pale strip beside the seawall marks water moving against the wind. The survey boat cannot turn there while the freight barge is coming through. They hold position, take a bearing from the workshop roof, and wait for the barge to clear the channel.

A bell sounds from shore. The crew checks the return bearing and leaves a plain entry for the next shift. The notes give the depth, the mark and the time, so someone who never saw this crossing can judge what changed.`;
}

async function generateImage(i) {
  const sizes = [[512, 384], [640, 400], [768, 480], [960, 540], [1280, 720], [384, 512]];
  const [width, height] = sizes[i % sizes.length];
  const raw = Buffer.allocUnsafe(width * height * 3);
  let rng = 719911 + i * 617;
  for (let y = 0, o = 0; y < height; y++) for (let x = 0; x < width; x++, o += 3) {
    rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5;
    const ridge = Math.floor(height * 0.58 + Math.sin(x / 60 + i) * 25), noise = rng & 3;
    const light = (x >> 4) + (y >> 5) + i % 35;
    raw[o] = (y < ridge ? 70 : 35) + light + noise;
    raw[o + 1] = (y < ridge ? 98 : 74) + light + noise;
    raw[o + 2] = 120 + light + noise + (x % 241 < 9 && y > ridge ? 14 : 0);
  }
  const format = ["png", "jpeg", "webp"][i % 3];
  const image = sharp(raw, { raw: { width, height, channels: 3 } })
    .withExifMerge({ IFD0: { ImageDescription: `DISPOSABLE-B2-ORIGINAL-${i}` } });
  return { bytes: await image[format]().toBuffer(), format, width, height };
}

async function browserApproval(address, projectId) {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(id => {
      localStorage.setItem("story-to-cyoa.long-form-project-id", id);
      localStorage.setItem("story-to-cyoa.long-form-stage", "assets");
    }, projectId);
    await page.goto(address + "/#long-form");
    await expect(page.getByRole("region", { name: "Retained artwork capacity" })).toBeVisible();
    await page.getByRole("button", { name: /Qualification illustration 0000.*approved/ }).click();
    await page.getByLabel("Title", { exact: true }).fill("Qualification illustration 0000 revised in Creator");
    await page.getByRole("button", { name: "Save metadata candidate", exact: true }).click();
    await expect(page.getByRole("status", { name: "Asset activity" })).toContainText("Candidate saved");
    await page.getByRole("button", { name: "Review candidate", exact: true }).click();
    await page.getByLabel("I reviewed this exact image and metadata.").check();
    await page.getByRole("button", { name: "Approve candidate", exact: true }).click();
    await expect(page.getByRole("status", { name: "Asset activity" })).toHaveText("Exact image candidate approved.");
  } finally { await browser.close(); }
}

function inspect(workspace, id) {
  const db = ArtworkStoragePilot.reopen(workspace).open();
  try {
    const count = (text, ...args) => db.prepare(text).get(id, ...args).n;
    const current = db.prepare("SELECT asset_id, id, status, file_hash FROM artwork_versions WHERE project_id=? ORDER BY asset_id, version").all(id);
    return { assets: new Set(current.map(row => row.asset_id)).size, artworkVersions: current.length,
      approved: current.filter(row => row.status === "approved").length,
      passages: count("SELECT count(DISTINCT passage_id) n FROM passage_draft_versions WHERE project_id=?"),
      drafts: count("SELECT count(*) n FROM passage_draft_versions WHERE project_id=?"),
      planVersions: count("SELECT count(*) n FROM passage_entity_versions WHERE project_id=?"),
      structureVersions: count("SELECT count(*) n FROM passage_structure_versions WHERE project_id=?"),
      scenes: count("SELECT count(*) n FROM artifact_versions WHERE project_id=? AND artifact_type='illustrated-scene'"),
      builds: count("SELECT count(*) n FROM artifact_versions WHERE project_id=? AND artifact_type='native-build'"),
      usage: artworkBinaryStore(db).usage(id) };
  } finally { db.close(); }
}

async function exportRelease(app, state, file, exact, verifyLocally = false) {
  const probes = [];
  let active = true;
  const observed = (async () => {
    while (active) {
      const started = performance.now();
      let status = 0;
      try {
        const response = await fetch(app.address + "/api/health", { signal: AbortSignal.timeout(20_000) });
        status = response.status;
        await response.arrayBuffer();
      } catch { /* Record a timed-out or unavailable Creator probe. */ }
      probes.push({ status, milliseconds: Math.round(performance.now() - started) });
      if (active) await new Promise(resolve => setTimeout(resolve, 350));
    }
  })();
  try {
    const release = await downloadRelease(app, state, file, exact, verifyLocally);
    active = false;
    await observed;
    const ordered = probes.map(probe => probe.milliseconds).sort((a, b) => a - b);
    return { ...release, concurrentCreatorHealth: { samples: probes.length, unavailable: probes.filter(probe => probe.status !== 200).length,
      p95Ms: ordered[Math.ceil(ordered.length * .95) - 1], maxMs: ordered.at(-1) } };
  } finally {
    active = false;
    await observed;
  }
}

async function downloadRelease(app, state, file, exact, verifyLocally) {
  const route = `/api/pilot/deferred-publications/${state.projectId}/export${exact ? `?inputArtifactVersionId=${encodeURIComponent(exact)}` : ""}`;
  const response = await fetch(app.address + route, { method: "POST", signal: AbortSignal.timeout(900_000) });
  assert(response.ok, `Deferred export: HTTP ${response.status} ${response.ok ? "" : await response.text()}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: "wx" }));
  const archiveSha = await shaFile(file);
  assert.equal(archiveSha, response.headers.get("x-cyoa-archive-sha256"));
  const verified = verifyLocally ? await verifyDeferredPackage(file) : await releaseMetadata(file);
  assert.equal(verified.manifest.identities.release, response.headers.get("x-cyoa-artifact-fingerprint"));
  return { archiveSha, bytes: (await stat(file)).size, identities: verified.manifest.identities, counts: verified.counts };
}

function latestApproved(workspace, projectId, assetId) {
  const db = ArtworkStoragePilot.reopen(workspace).open();
  try {
    const row = db.prepare("SELECT id FROM artwork_versions WHERE project_id=? AND asset_id=? AND status='approved' ORDER BY version DESC LIMIT 1")
      .get(projectId, assetId);
    return { assetId, versionId: row.id };
  } finally { db.close(); }
}

async function releaseMetadata(path) {
  const reader = await StoredZipSpoolReader.open(path, 1_100_000_000, "zip32");
  try {
    const read = async entry => {
      const parts = [];
      for await (const chunk of reader.read(entry)) parts.push(chunk);
      return Buffer.concat(parts);
    };
    const manifest = JSON.parse(await read("manifest.json"));
    const index = JSON.parse(await read("presentation/index.json"));
    const counts = { scenes: 0, maps: 0, references: 0, artworkVersions: 0, artworkObjects: 0 };
    const pins = [];
    const art = [];
    for (const shard of index.shards) for (const row of JSON.parse(await read(shard.path)).records) {
      if (row.kind === "artwork") { counts.artworkVersions++; art.push(row); }
      if (row.kind === "object") counts.artworkObjects++;
      if (row.kind === "map") { counts.maps++; counts.references++; pins.push(row.image); }
      if (row.kind === "scene") {
        counts.scenes++;
        const uses = [row.background, ...row.portraits.map(portrait => portrait.image)].filter(Boolean);
        pins.push(...uses);
        counts.references += uses.length;
      }
    }
    return { manifest, counts, pins, art };
  } finally { await reader.close(); }
}

async function extractRelease(path, destination, previous) {
  await mkdir(destination, { recursive: true });
  const reader = await StoredZipSpoolReader.open(path, 1_100_000_000, "zip32");
  try {
    for (const entry of reader.names()) {
      const output = join(destination, entry);
      await mkdir(dirname(output), { recursive: true });
      if (previous && /^media\/[a-f0-9]{64}\.png$/.test(entry)) {
        try { await link(join(previous, entry), output); continue; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      await pipeline(reader.read(entry), createWriteStream(output, { flags: "wx" }));
    }
  } finally { await reader.close(); }
}

async function postJson(address, path, body, headers = {}) {
  const response = await fetch(address + path, { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(900_000) });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) };
}

async function uploadBackup(address, archive, receipt, mode, operationId, damaged = false) {
  const boundary = `b2-${randomUUID()}`;
  const opening = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="disposable-review.zip"\r\nContent-Type: application/zip\r\n\r\n`);
  const closing = Buffer.from(`\r\n--${boundary}--\r\n`);
  async function* body() {
    yield opening;
    let offset = 0;
    for await (const chunk of createReadStream(archive, { highWaterMark: 64 * 1024 })) {
      if (damaged && offset === 0) chunk[chunk.length - 20] ^= 1;
      offset += chunk.length;
      yield chunk;
    }
    yield closing;
  }
  const response = await fetch(address + `/api/recovery/streaming-backups/${mode}`, { method: "POST",
    duplex: "half", body: Readable.toWeb(Readable.from(body(), { objectMode: false })), signal: AbortSignal.timeout(900_000),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(receipt.bytes + opening.length + closing.length),
      "x-cyoa-recovery-operation": operationId, "x-cyoa-recovery-project": receipt.projectId, "x-cyoa-recovery-digest": receipt.archiveSha256 } });
  return { code: response.status, result: await response.json() };
}

async function qualify({ mode, state, saveState, root, app, servers, stage, measure, scene }) {
  const { projectId } = state;
  const path = `/api/projects/${projectId}`;
  if (mode === "qualify" || mode === "publish") {
    assert.equal(state.pinned, state.targetPassages);
    assert.equal(state.assets.length, state.targetAssets);
    if (!state.originalDraftsRefreshed) await measure("mcp-reviewed-stale-prose-reconciliation", async () => {
      const newPassages = new Set(state.passages), original = [];
      for (let offset = 0; ; offset += 50) {
        const page = await app.call("game_state", { projectId, offset });
        original.push(...page.items.filter(row => !newPassages.has(row.entityId)));
        if (offset + page.items.length >= page.total) break;
      }
      let refreshed = 0;
      for (let pass = 0; pass < 4; pass++) {
        const selections = [];
        for (const { entityId: passageId } of original) {
          const current = await app.call("read_game_record", { projectId, kind: "draft", entityId: passageId });
          const { draft } = await app.call("read_game_record", { projectId, kind: "draft", entityId: passageId, versionId: current.head.acceptedVersionId });
          if (!draft.stale) continue;
          const candidate = await submitGameDraft(app.call, projectId, passageId, draft.proseMarkdown);
          selections.push({ passageId, candidateDraftVersionId: candidate.draftVersionId });
        }
        if (!selections.length) {
          state.originalDraftsRefreshed = true;
          await saveState();
          return { exactProseReaccepted: refreshed };
        }
        await acceptGameDrafts(app.call, projectId, selections);
        refreshed += selections.length;
      }
      throw new Error("The original accepted drafts remained stale after exact re-review");
    });
    await measure("creator-large-catalogue-browser", async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const seed = { projectId, asset: state.assets.at(-1) };
        await page.addInitScript(id => {
          localStorage.setItem("story-to-cyoa.long-form-project-id", id);
          localStorage.setItem("story-to-cyoa.long-form-stage", "assets");
        }, projectId);
        await page.goto(app.address + "/#long-form");
        await expect(page.getByRole("region", { name: "Retained artwork capacity" })).toBeVisible();
        const find = `Qualification illustration ${String(state.assets.length - 1).padStart(4, "0")}`;
        await page.getByLabel("Search assets").fill(find);
        await page.getByRole("button", { name: new RegExp(`${find} revised.*approved`) }).click();
        await expect(page.getByRole("region", { name: "Asset history" })).toContainText("4 versions");
        const asset = await app.call("read_asset", { projectId, assetId: seed.asset.old.assetId, versionId: seed.asset.old.versionId });
        assert.equal(asset.selected.id, seed.asset.old.versionId);
        assert.equal(asset.selected.originalAvailability, "available");
        const originalPreview = await fetch(app.address + `/api/long-form/projects/${projectId}/assets/files/${seed.asset.originalDigest}`);
        assert.equal(originalPreview.status, 404);
        return { filteredLastAsset: true, fourVersionsInHistory: true, historicalOriginalPreviewStatus: originalPreview.status };
      } finally { await browser.close(); }
    });
    await measure("exact-historical-input-replay", async () => {
      const file = join(root, "historical-replay.zip");
      const exportInfo = await exportRelease(app, state, file, state.historicalInput, true);
      assert.equal(exportInfo.archiveSha, state.historicalSha);
      await rm(file);
      return { exactArchive: true, counts: exportInfo.counts };
    });
    await measure("creator-compilation-and-deferred-export", async () => {
      const file = join(root, "large.zip");
      const result = await exportRelease(app, state, file);
      const metadata = await releaseMetadata(file);
      assert(result.counts.references >= state.pinned * 4);
      assert.equal(result.counts.artworkObjects, state.assets.length);
      const originals = new Set(state.assets.slice(1).map(asset => asset.originalDigest));
      assert(metadata.art.every(row => !originals.has(row.digest)), "Original-only digest entered the public manifest");
      const oldPins = new Set(state.assets.filter(asset => asset.latest).map(asset => asset.old.versionId));
      assert.equal(metadata.art.filter(row => oldPins.has(row.versionId)).length, state.assets.length);
      state.large = result;
      await saveState();
      return { ...result, historicalApprovalsInClosure: metadata.art.filter(row => oldPins.has(row.versionId)).length, originalOnlyDigestsInClosure: 0 };
    });
    await measure("visual-only-repack", async () => {
      await scene(state.passages[0], current => ({ background: state.assets[7].latest, dialogue: current.dialogue }));
      const result = await exportRelease(app, state, join(root, "visual.zip"));
      assert.equal(result.identities.gameplay, state.large.identities.gameplay);
      assert.equal(result.identities.config, state.large.identities.config);
      assert.notEqual(result.identities.presentation, state.large.identities.presentation);
      state.visual = result;
      await saveState();
      const kit = await fetch(app.address + "/api/pilot/deferred-publications/player-v1");
      assert(kit.ok);
      for (const [name, bytes] of Object.entries(unzipSync(new Uint8Array(await kit.arrayBuffer())))) {
        const local = join(root, "launcher", name);
        await mkdir(dirname(local), { recursive: true });
        await writeFile(local, bytes);
      }
      return { ...result, sameGameplayAndConfig: true };
    });
  }

  if (mode === "qualify" || mode === "recover") {
    assert(state.visual, "Publish the complete fixture before recovery.");
    const restorePilot = ArtworkStoragePilot.createQualification(root);
    const target = await start(restorePilot.directory, stage, projectId);
    servers.push(target);
    const archive = join(root, "backup.zip");
    let receipt;
    await measure("creator-verified-backup", async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ acceptDownloads: true });
        await page.addInitScript(id => {
          localStorage.setItem("story-to-cyoa.long-form-project-id", id);
          localStorage.setItem("story-to-cyoa.long-form-stage", "recovery");
        }, projectId);
        await page.goto(app.address + "/#long-form");
        const controls = page.getByLabel("Backup and recovery");
        const request = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/recovery/backups") && response.request().method() === "POST", { timeout: 900_000 });
        const offered = page.waitForEvent("download", { timeout: 900_000 });
        const backupStart = performance.now();
        await controls.getByRole("button", { name: "Create, verify & download backup" }).click();
        const response = await request;
        const verifiedReceiptMs = Math.round(performance.now() - backupStart);
        assert(response.ok(), "Creator backup response failed");
        const result = await response.json();
        receipt = result.record;
        await (await offered).saveAs(archive);
        const deliveredMs = Math.round(performance.now() - backupStart);
        assert.equal(receipt.archiveSha256, await shaFile(archive));
        assert.equal(receipt.exportMode, "full-fidelity");
        const current = await fetch(app.address + path + "/recovery").then(response => response.json());
        assert.equal(current.freshness, "current");
        return { bytes: receipt.bytes, verifiedReceiptMs, deliveredMs, verifiedCurrent: current.freshness, scope: receipt.exportMode, downloadDigestMatched: true };
      } finally { await browser.close(); }
    });
    await measure("strict-restore-damaged-input", async () => {
      const failed = await uploadBackup(target.address, archive, receipt, "restore", randomUUID(), true);
      assert(failed.code >= 400, "Damaged archive accepted");
      assert.equal((await fetch(target.address + path)).status, 404);
      return { rejected: failed.code, code: failed.result.code, partialProjectVisible: false };
    });
    await measure("creator-preview-and-strict-restore", async () => {
      let previewMs, restoreMs;
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(target.address + "/#long-form");
        const form = page.getByLabel("Restore project backup");
        await form.getByLabel("Project backup file").setInputFiles(archive);
        const previewStart = performance.now();
        await form.getByRole("button", { name: "Verify & preview" }).click();
        await expect(form.getByText("Full-fidelity ZIP64")).toBeVisible({ timeout: 900_000 });
        previewMs = Math.round(performance.now() - previewStart);
        assert.equal((await fetch(target.address + path)).status, 404);
        await form.getByLabel("I reviewed the identity, scope, exclusions, and collision state.").check();
        const restoreStart = performance.now();
        await form.getByRole("button", { name: "Restore as project" }).click();
        await expect(page.getByLabel("Switch project")).toHaveValue(projectId, { timeout: 900_000 });
        restoreMs = Math.round(performance.now() - restoreStart);
      } finally { await browser.close(); }
      const original = inspect(state.pilot, projectId), restored = inspect(restorePilot.directory, projectId);
      assert.deepEqual(original, restored);
      const republishStart = performance.now();
      const replay = await exportRelease(target, state, join(root, "restored.zip"));
      assert.equal(replay.archiveSha, state.visual.archiveSha);
      const restoredHistorically = await exportRelease(target, state, join(root, "restored-historical.zip"), state.historicalInput);
      assert.equal(restoredHistorically.archiveSha, state.historicalSha);
      await rm(join(root, "restored.zip"));
      await rm(join(root, "restored-historical.zip"));
      return { previewMs, restoreMs, republishMs: Math.round(performance.now() - republishStart),
        domainCountsAndUsage: restored, exactDeferredAndHistoricalReplay: true, exactOriginals: checkOriginals(restorePilot.directory, projectId, state.assets) };
    });
    await measure("independent-creator-duplication", async () => {
      // The completed backup has been strictly restored; reclaim only this disposable attachment.
      const attachment = join(state.pilot, "recovery-v3", receipt.backupId, "backup.zip");
      await rm(archive);
      await rm(attachment);
      const operationId = randomUUID();
      const perform = () => postJson(app.address, path + "/duplicate", { name: "Independent illustrated qualification copy" }, { "x-cyoa-recovery-operation": operationId });
      const start = performance.now();
      const duplicate = await perform();
      const duplicateMs = Math.round(performance.now() - start);
      assert.equal(duplicate.status, 201, JSON.stringify(duplicate.body));
      assert.notEqual(duplicate.body.id, projectId);
      const replay = await perform();
      assert.equal(replay.body.id, duplicate.body.id);
      const original = inspect(state.pilot, projectId), copy = inspect(state.pilot, duplicate.body.id);
      assert.deepEqual(copy, original);
      const sourceBefore = await fetch(app.address + path).then(response => response.json());
      const edit = await fetch(app.address + `/api/projects/${duplicate.body.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Independent copy edited through Creator" }) });
      assert(edit.ok);
      const sourceAfter = await fetch(app.address + path).then(response => response.json());
      assert.equal(sourceAfter.name, sourceBefore.name);
      const result = await exportRelease(app, { projectId: duplicate.body.id }, join(root, "duplicate.zip"));
      assert.notEqual(result.identities.gameplay, state.visual.identities.gameplay);
      const copied = await releaseMetadata(join(root, "duplicate.zip"));
      const published = await releaseMetadata(join(root, "visual.zip"));
      assert.deepEqual(copied.counts, published.counts);
      const ids = new Set(published.pins);
      assert(copied.pins.every(id => !ids.has(id)));
      const db = ArtworkStoragePilot.reopen(state.pilot).open();
      try {
        const stores = artworkBinaryStore(db);
        const originalEdge = db.prepare(`SELECT a.asset_id,a.id FROM artwork_binary_edges e
          JOIN artwork_versions a ON a.id=e.version_id WHERE e.project_id=? AND e.role='original' AND e.digest=? AND a.status='approved' LIMIT 1`);
        for (const sample of [state.assets[1], state.assets[2], state.assets.at(-1)]) {
          const owner = originalEdge.get(duplicate.body.id, sample.originalDigest);
          assert(owner);
          assert.equal(digest(stores.readOriginal(duplicate.body.id, owner.asset_id, owner.id)), sample.originalDigest);
        }
      } finally { db.close(); }
      await rm(join(root, "duplicate.zip"));
      return { duplicateMs, sameDomainCountsAndUsage: true, independentId: true, replaySameDuplicate: true, copiedPublishedPins: copied.pins.length,
        disjointPublishedApprovalPins: true, differentSaveNamespace: true, originalSamplesInCopy: 3, destinationEditPreservedSource: true, exportHealth: result.concurrentCreatorHealth };
    });
  }

  if (mode === "qualify" || mode === "play") {
    const { runPlayback } = await import("./play.mjs");
    await measure("offline-integrated-Creator-playback", async () => {
      const playback = await mkdtemp(join(root, "play-"));
      const folder = join(playback, "current"), visual = join(playback, "repacked");
      try {
        await extractRelease(join(root, "large.zip"), folder);
        await extractRelease(join(root, "visual.zip"), visual, folder);
        return await runPlayback({ root: playback, launcherPath: join(root, "launcher", "index.html"), folder, visual,
          treeRss, firstPassage: state.passages[0], openingArtCount: state.openingArtCount ?? 1, transitionsToPlay: Math.min(240, state.targetPassages - 3) });
      } finally { await rm(playback, { recursive: true }); }
    });
  }
}

function checkOriginals(workspace, projectId, assets) {
  const db = ArtworkStoragePilot.reopen(workspace).open();
  try {
    const store = artworkBinaryStore(db);
    const sample = [assets[1], assets[2], assets[3], assets[Math.trunc(assets.length / 2)], assets.at(-1)];
    for (const asset of sample) assert.equal(digest(store.readOriginal(projectId, asset.old.assetId, asset.old.versionId)), asset.originalDigest);
    assert.equal(store.originalAvailability(projectId, assets[0].old.versionId), "legacy-unavailable");
    return { byteExactSamples: sample.length, legacyUnavailable: true };
  } finally { db.close(); }
}
