import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import { CompactPublicationPayloadSchema, NATIVE_PUBLICATION_PAYLOAD_ID, createNativePlayerConfig, nativeBundleFingerprint, openCompactNativePublication, openNativePublication, stableFingerprint } from "@story-to-cyoa/runtime";
import { ArtifactRepository, encodeAssetPng, openDatabase, PortableProjectRepository, ProjectRepository, WorkflowRepository } from "@story-to-cyoa/persistence";
import {
  defaultCreativeDirection,
  defaultLongFormRoutePlan,
  defaultLongFormStoryBible,
  defaultProjectBrief,
  normalizeCreativeDirection,
} from "@story-to-cyoa/pipeline";
import { playerConfigInput, playerFixture } from "../../../packages/runtime/test/native-player-fixture.js";
import { PublicationExportService } from "../src/services/publication-export-service.js";
import { verifyCompactArchive } from "../src/services/compact-publication-export.js";
import type { NativeCompilationService } from "../src/services/native-compilation-service.js";

function service(database = openDatabase(), passageCount = 4, hostile = false) {
  const bundle = playerFixture(passageCount); if (hostile) {
    bundle.passages[0]!.proseMarkdown = "</script><script>globalThis.PWNED=true</script>";
    bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
  }
  const config = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const compiler = { compile: () => ({ bundle, playerConfig: config }) } as unknown as NativeCompilationService;
  return { database, bundle, service: new PublicationExportService(new PortableProjectRepository(database), compiler) };
}

describe("Foundation 7C publication exports", () => {
  it("packages referenced PNG bytes once across roles and restores the exact native identity", async () => {
    const context = service();
    try {
      const { bundle } = context;
      const pixels = Buffer.alloc(16 * 8 * 4, 123);
      const image = encodeAssetPng(16, 8, pixels);
      const asset = (id: string) => ({ id, altText: id, credit: `Credit for ${id}`, license: "Fixture",
        dataUrl: `data:image/png;base64,${image.base64}` });
      bundle.illustratedPresentation = { schemaId: "cyoa.illustrated-presentation", schemaVersion: 1,
        assets: [asset("backdrop"), asset("portrait")], scenes: [{ passageId: "passage-0", background: "backdrop",
          portraits: [{ character: "Watcher", expression: "Neutral", position: "left", image: "portrait" }], dialogue: [] }] };
      bundle.world = { schemaId: "cyoa.native-world", schemaVersion: 1, initialMinutes: 1430, startLocationId: "station",
        waitMinutes: [5], waitUntil: true, connections: [], actions: [], assets: [asset("map")],
        locations: [{ id: "station", name: "Station", parentId: null, passageId: "passage-0", mapImage: "map", marker: null, hours: null }] };
      bundle.initialState.world = { schemaVersion: 1, locationId: "station", minutes: 1430 };
      bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
      const packageA = await context.service.exportCompact("ignored", "historical-input");
      const packageB = await context.service.exportCompact("ignored", "historical-input");
      expect(Buffer.from(packageA.bytes).equals(packageB.bytes)).toBe(true);
      const archive = unzipSync(packageA.bytes);
      expect(Object.keys(archive).sort()).toEqual(["assets/player.css", "assets/player.js", "index.html", "manifest.json"]);
      const manifest = JSON.parse(Buffer.from(archive["manifest.json"]!).toString());
      expect(manifest).toMatchObject({ format: "native-compact", publicationFingerprint: packageA.fingerprint,
        bundleFingerprint: bundle.bundleFingerprint });
      expect(Object.keys(manifest.artwork)).toEqual([image.sha256]);
      const html = Buffer.from(archive["index.html"]!).toString();
      const game = html.match(/id="cyoa-compact-game" type="application\/json" data-sha256="([a-f0-9]{64})">([^<]+)<\/script>/)!;
      expect(createHash("sha256").update(game[2]!).digest("hex")).toBe(game[1]);
      const payload = CompactPublicationPayloadSchema.parse(JSON.parse(game[2]!));
      const encoded = JSON.parse(html.match(/id="cyoa-compact-artwork" type="application\/json">([^<]+)<\/script>/)![1]!);
      let recoveries = 0;
      const installed = await openCompactNativePublication(payload, async (sha, descriptor) => {
        recoveries++;
        const stored = Buffer.from(encoded[sha], "base64");
        expect(createHash("sha256").update(stored).digest("hex")).toBe(descriptor.storedSha256);
        const raw = descriptor.encoding === "deflate" ? inflateSync(stored) : stored;
        expect(raw.equals(Buffer.from(image.base64, "base64"))).toBe(true);
        return raw.toString("base64");
      });
      expect(recoveries).toBe(1);
      expect(installed.world?.assets).toEqual(bundle.world.assets);
      expect(installed.illustratedPresentation?.assets).toEqual(bundle.illustratedPresentation.assets);
      const original = openNativePublication(bundle, JSON.parse(payload.config));
      expect(installed.restore(original.save(original.start()))).toEqual(installed.start());

      const oneAsset = JSON.parse(payload.bundle).world.assets[0];
      const oversized = { ...payload, bundle: JSON.stringify({ world: { assets: Array.from({ length: 7 }, () => oneAsset) } }),
        artwork: { [image.sha256]: { ...payload.artwork[image.sha256]!, bytes: 8_000_000 } } };
      await expect(openCompactNativePublication(oversized, async () => { throw new Error("Unexpected allocation"); })).rejects.toThrow(/bundle byte limit/);

      const expected = Object.fromEntries(Object.entries(archive).map(([name, value]) => [name, { bytes: value.byteLength,
        sha256: createHash("sha256").update(value).digest("hex") }])) as Parameters<typeof verifyCompactArchive>[1];
      const damaged = archive["assets/player.js"]!.slice(); damaged[0] = damaged[0]! ^ 1;
      expect(() => verifyCompactArchive(zipSync({ ...archive, "assets/player.js": damaged }), expected)).toThrow(/read-back verification/);
      const { "assets/player.css": _missing, ...rest } = archive;
      expect(() => verifyCompactArchive(zipSync(rest), expected)).toThrow(/player.css/);
    } finally { context.database.close(); }
  });

  it("imports the frozen Unicode portable-project/v1 fixture without format guessing", () => {
    const path = fileURLToPath(new URL("./fixtures/portable-project-v1.cyoa.zip", import.meta.url));
    const bytes = new Uint8Array(readFileSync(path));
    expect(createHash("sha256").update(bytes).digest("hex"))
      .toBe("b35b40c9f7c9f85d6f8791e696b2411c726925190539b37a7742718ce3bc050f");
    const target = service();
    try {
      expect(target.service.previewPortable(bytes)).toMatchObject({
        projectName: "Cerita 日本語 émoji 🧭", conflict: false,
        manifest: { schemaId: "cyoa.portable-project", schemaVersion: 1, projectId: "portable-v1-fixture" },
      });
      target.service.importPortable(bytes);
      expect(new ProjectRepository(target.database).get("portable-v1-fixture")?.name).toBe("Cerita 日本語 émoji 🧭");
      expect(Buffer.from(target.service.exportPortable("portable-v1-fixture").bytes).equals(Buffer.from(bytes))).toBe(true);
    } finally { target.database.close(); }
  });

  it("exports deterministic, hashed portable archives and previews without writes", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Archive", "archive", "long-form");
      const first = source.service.exportPortable("archive"); const second = source.service.exportPortable("archive");
      expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true);
      expect(source.service.previewPortable(first.bytes)).toMatchObject({ projectName: "Archive", conflict: true });
      expect(target.service.previewPortable(first.bytes)).toMatchObject({ projectName: "Archive", conflict: false });
      expect(new ProjectRepository(target.database).get("archive")).toBeUndefined();
      target.service.importPortable(first.bytes); expect(new ProjectRepository(target.database).get("archive")?.name).toBe("Archive");
    } finally { source.database.close(); target.database.close(); }
  });

  it("round-trips complete Creative Direction history, approval, and exact provenance", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Directed archive", "directed-archive", "long-form");
      const artifacts = new ArtifactRepository(source.database); const workflow = new WorkflowRepository(source.database);
      const briefContent = defaultProjectBrief("Directed archive");
      const brief = artifacts.saveArtifact({ projectId: "directed-archive", artifactId: "brief", content: briefContent });
      workflow.approve("directed-archive", "brief", brief.id);
      const bibleContent = defaultLongFormStoryBible({ title: "Directed archive", protagonist: "Mara" });
      bibleContent.characters.push({ id: "character-partner", name: "Ivo", role: "Partner", summary: "", motivations: [], knowledge: [], plannedArc: "" });
      bibleContent.relationships.push({
        id: "relationship-main", characterIds: ["character-protagonist", "character-partner"],
        label: "Mara and Ivo", currentState: "Cautious allies", plannedArc: "Trust",
      });
      const bible = artifacts.saveArtifact({ projectId: "directed-archive", artifactId: "bible", content: bibleContent });
      workflow.approve("directed-archive", "bible", bible.id);
      const routesContent = defaultLongFormRoutePlan(briefContent);
      const routes = artifacts.saveArtifact({ projectId: "directed-archive", artifactId: "routes", content: routesContent });
      workflow.approve("directed-archive", "routes", routes.id);
      const first = artifacts.saveArtifact({
        projectId: "directed-archive", artifactId: "creative-direction", artifactType: "creative-direction",
        schemaVersion: 1, content: defaultCreativeDirection(),
      });
      const secondContent = normalizeCreativeDirection({
        ...first.content as ReturnType<typeof defaultCreativeDirection>,
        tone: { ...(first.content as ReturnType<typeof defaultCreativeDirection>).tone, descriptors: ["quietly uncanny"] },
        relationshipPresentation: { profiles: [{
          id: "relationship-profile-main", relationshipKind: "romance", relationshipId: "relationship-main",
          participantIds: ["character-protagonist", "character-partner"], developmentStyle: "gradual",
          emotionalTension: "high", melodrama: "low", sensuality: "subtle", physicalIntimacy: "fade-to-black",
          mechanicsVisibility: "subtle", customGuidance: "Trust precedes intimacy.", contentBoundaries: ["no coercion"],
        }] },
        scopedVariations: [{
          id: "route-tone-main", scopeKind: "route", scopeId: routesContent.routes[0]!.id, toneDescriptors: ["restrained"],
          pacingGuidance: "Allow quiet scenes.", proseGuidance: "Use close interiority.",
        }],
        fieldProvenance: [
          { fieldPath: "/tone", reference: { kind: "manual-edit", versionId: first.id, excerpt: "Exact authored rationale" } },
          { fieldPath: "/pacing", reference: { kind: "approved-artifact", targetId: "brief", versionId: brief.id } },
        ],
      });
      const second = artifacts.saveArtifact({
        projectId: "directed-archive", artifactId: "creative-direction", artifactType: "creative-direction",
        schemaVersion: 1, content: secondContent,
      });
      workflow.approve("directed-archive", "creative-direction", second.id);
      const newerBrief = artifacts.saveArtifact({
        projectId: "directed-archive", artifactId: "brief", content: { ...briefContent, premise: "A newer approved premise" },
      });
      workflow.approve("directed-archive", "brief", newerBrief.id);

      const exported = source.service.exportPortable("directed-archive");
      target.service.importPortable(exported.bytes);
      const restoredArtifacts = new ArtifactRepository(target.database);
      expect(restoredArtifacts.listVersions("directed-archive", "creative-direction")).toEqual(
        artifacts.listVersions("directed-archive", "creative-direction"),
      );
      expect(new WorkflowRepository(target.database).get("directed-archive", "creative-direction"))
        .toEqual(workflow.get("directed-archive", "creative-direction"));
      expect((restoredArtifacts.getCurrent("directed-archive", "creative-direction")!.content as ReturnType<typeof defaultCreativeDirection>)
        .relationshipPresentation?.profiles[0]).toMatchObject({ relationshipKind: "romance", sensuality: "subtle" });
      expect(target.database.prepare(`SELECT 1 FROM artifact_version_approvals
        WHERE project_id = 'directed-archive' AND artifact_id = 'brief' AND version_id = ?`).get(brief.id)).toBeTruthy();
      expect(Buffer.from(target.service.exportPortable("directed-archive").bytes)).toEqual(Buffer.from(exported.bytes));
    } finally { source.database.close(); target.database.close(); }
  });

  it("reconstructs exact approval history only for signed legacy A1 portable archives", () => {
    const source = service(); const target = service(); const secondTarget = service();
    try {
      new ProjectRepository(source.database).create("Legacy A1", "legacy-a1", "long-form");
      const artifacts = new ArtifactRepository(source.database); const workflow = new WorkflowRepository(source.database);
      const briefV1 = artifacts.saveArtifact({
        projectId: "legacy-a1", artifactId: "brief", content: defaultProjectBrief("Legacy A1"),
      });
      workflow.approve("legacy-a1", "brief", briefV1.id);
      const directionContent = normalizeCreativeDirection({
        ...defaultCreativeDirection(), fieldProvenance: [{ fieldPath: "/tone", reference: {
          kind: "approved-artifact", targetId: "brief", versionId: briefV1.id,
        } }],
      });
      const direction = artifacts.saveArtifact({
        projectId: "legacy-a1", artifactId: "creative-direction", artifactType: "creative-direction",
        content: directionContent,
      });
      workflow.approve("legacy-a1", "creative-direction", direction.id);
      const briefV2 = artifacts.saveArtifact({
        projectId: "legacy-a1", artifactId: "brief",
        content: { ...defaultProjectBrief("Legacy A1"), premise: "The later approved premise" },
      });
      workflow.approve("legacy-a1", "brief", briefV2.id);

      const current = source.service.exportPortable("legacy-a1").bytes;
      const legacy = rewritePortableArchive(current, true);
      expect(Buffer.from(rewritePortableArchive(current, true))).toEqual(Buffer.from(legacy));
      expect(target.service.previewPortable(legacy)).toMatchObject({
        projectName: "Legacy A1", conflict: false,
        manifest: { includedSections: expect.not.arrayContaining(["artifact_version_approvals"]) },
      });
      target.service.importPortable(legacy);
      const restored = new ArtifactRepository(target.database);
      expect(restored.getVersion(direction.id)?.content).toEqual(directionContent);
      expect(target.database.prepare(`SELECT version_id FROM artifact_version_approvals
        WHERE project_id = 'legacy-a1' ORDER BY version_id`).all()).toEqual(expect.arrayContaining([
        { version_id: briefV1.id }, { version_id: briefV2.id }, { version_id: direction.id },
      ]));

      const upgraded = target.service.exportPortable("legacy-a1");
      expect(upgraded.manifest.includedSections).toContain("artifact_version_approvals");
      expect(upgraded.manifest.counts.artifact_version_approvals).toBeGreaterThanOrEqual(3);
      secondTarget.service.importPortable(upgraded.bytes);
      expect(new ArtifactRepository(secondTarget.database).getVersion(direction.id)?.content).toEqual(directionContent);

      for (const tamper of ["missing-version", "artifact-mismatch", "foreign-project"] as const) {
        const hostile = rewritePortableArchive(current, true, (payload) => {
          const versions = payload.tables.artifact_versions as Array<Record<string, unknown>>;
          const directionRow = versions.find((row) => row.id === direction.id)!;
          if (tamper === "foreign-project") {
            versions.find((row) => row.id === briefV1.id)!.project_id = "foreign-project";
            return;
          }
          const content = JSON.parse(String(directionRow.content_json));
          const reference = content.fieldProvenance[0].reference;
          if (tamper === "missing-version") reference.versionId = "missing-version";
          else reference.targetId = "bible";
          directionRow.content_json = JSON.stringify(normalizeCreativeDirection(content));
        });
        const rejected = service();
        try {
          new ProjectRepository(rejected.database).create("Untouched", "untouched", "long-form");
          expect(() => rejected.service.importPortable(hostile)).toThrow(/lineage_invalid/);
          expect(new ProjectRepository(rejected.database).get("legacy-a1")).toBeUndefined();
          expect(new ProjectRepository(rejected.database).get("untouched")?.name).toBe("Untouched");
        } finally { rejected.database.close(); }
      }

      const incompleteCurrent = rewritePortableArchive(current, false, (payload) => {
        payload.tables.artifact_version_approvals = (payload.tables.artifact_version_approvals as Array<Record<string, unknown>>)
          .filter((row) => row.version_id !== briefV1.id);
      });
      const strictTarget = service();
      try {
        expect(() => strictTarget.service.importPortable(incompleteCurrent)).toThrow(/durable history/);
        expect(new ProjectRepository(strictTarget.database).get("legacy-a1")).toBeUndefined();
      } finally { strictTarget.database.close(); }
    } finally { source.database.close(); target.database.close(); secondTarget.database.close(); }
  });

  it("rejects portable data whose approved Creative Direction scopes no longer resolve", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Dangling direction", "dangling-direction", "long-form");
      const artifacts = new ArtifactRepository(source.database); const workflow = new WorkflowRepository(source.database);
      const bibleContent = defaultLongFormStoryBible({ title: "Dangling direction" });
      bibleContent.characters.push(
        { id: "character-a", name: "A", role: "", summary: "", motivations: [], knowledge: [], plannedArc: "" },
        { id: "character-b", name: "B", role: "", summary: "", motivations: [], knowledge: [], plannedArc: "" },
      );
      bibleContent.relationships.push({
        id: "relationship-ab", characterIds: ["character-a", "character-b"],
        label: "A and B", currentState: "", plannedArc: "",
      });
      const bible = artifacts.saveArtifact({ projectId: "dangling-direction", artifactId: "bible", content: bibleContent });
      workflow.approve("dangling-direction", "bible", bible.id);
      const directionContent = normalizeCreativeDirection({
        ...defaultCreativeDirection(),
        relationshipPresentation: { profiles: [{
          id: "profile-ab", relationshipKind: "friendship", relationshipId: "relationship-ab",
          participantIds: ["character-a", "character-b"], developmentStyle: "steady",
          emotionalTension: "moderate", melodrama: "low", mechanicsVisibility: "subtle",
          customGuidance: "", contentBoundaries: [],
        }] },
      });
      const direction = artifacts.saveArtifact({
        projectId: "dangling-direction", artifactId: "creative-direction",
        artifactType: "creative-direction", content: directionContent,
      });
      workflow.approve("dangling-direction", "creative-direction", direction.id);
      source.database.prepare("UPDATE artifact_versions SET content_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...bibleContent, relationships: [] }), bible.id);

      expect(() => target.service.importPortable(source.service.exportPortable("dangling-direction").bytes))
        .toThrow(/approved creative direction scopes|missing relationship relationship-ab/);
      expect(new ProjectRepository(target.database).get("dangling-direction")).toBeUndefined();
    } finally { source.database.close(); target.database.close(); }
  });

  it("rejects a future Creative Direction schema in a portable archive without writes", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Future direction", "future-direction", "long-form");
      const future = { ...defaultCreativeDirection(), schemaVersion: 99 };
      source.database.prepare(`INSERT INTO artifact_versions
        (id, project_id, artifact_id, artifact_type, version, schema_version, content_json, stale, created_at)
        VALUES ('future-direction-v1', 'future-direction', 'creative-direction', 'creative-direction', 1, 99, ?, 0, '2026-09-19T00:00:00.000Z')`)
        .run(JSON.stringify(future));
      expect(() => target.service.importPortable(source.service.exportPortable("future-direction").bytes)).toThrow(/domain_invalid/);
      expect(new ProjectRepository(target.database).get("future-direction")).toBeUndefined();
    } finally { source.database.close(); target.database.close(); }
  });

  it("rejects traversal, unknown versions, hash tampering, and collisions atomically", () => {
    const context = service(); try {
      new ProjectRepository(context.database).create("Archive", "archive", "long-form");
      expect(() => context.service.previewPortable(zipSync({ "../evil": strToU8("x") }))).toThrow(/path_invalid/);
      const bomb = zipSync({ "manifest.json": strToU8("{}"), "project.json": strToU8("{}") }); const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
      for (let offset = 0; offset + 46 <= bomb.byteLength; offset++) if (view.getUint32(offset, true) === 0x02014b50) view.setUint32(offset + 24, 300_000_000, true);
      expect(() => context.service.previewPortable(bomb)).toThrow(/uncompressed_limit/);
      const exported = context.service.exportPortable("archive"); const files = unzipSync(exported.bytes);
      const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]!)); manifest.schemaVersion = 99;
      expect(() => context.service.previewPortable(zipSync({ "manifest.json": strToU8(JSON.stringify(manifest)), "project.json": files["project.json"]! }))).toThrow(/version_unsupported/);
      const strictFiles = unzipSync(exported.bytes); const strictManifest = JSON.parse(new TextDecoder().decode(strictFiles["manifest.json"]!));
      const strictPayload = JSON.parse(new TextDecoder().decode(strictFiles["project.json"]!)); strictPayload.unknownFutureField = true;
      strictFiles["project.json"] = strToU8(JSON.stringify(strictPayload)); strictManifest.files[0].bytes = strictFiles["project.json"].byteLength;
      strictManifest.files[0].sha256 = createHash("sha256").update(strictFiles["project.json"]).digest("hex"); strictFiles["manifest.json"] = strToU8(JSON.stringify(strictManifest));
      expect(() => context.service.previewPortable(zipSync(strictFiles))).toThrow(/schema_invalid/);
      files["project.json"]![10] ^= 1; expect(() => context.service.previewPortable(zipSync(files))).toThrow(/hash_invalid|JSON/);
      expect(() => context.service.importPortable(exported.bytes)).toThrow(/conflict/);
    } finally { context.database.close(); }
  });

  it.each([
    ["passage", "passage", { id: "passage-invalid" }],
    ["choice", "choice", { id: "choice-invalid", sourcePassageId: 7 }],
    ["thread", "thread", { id: "thread-invalid", status: "impossible" }],
  ] as const)("rejects invalid %s domain content atomically", (_label, kind, content) => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Hostile", "hostile", "long-form");
      new ProjectRepository(target.database).create("Untouched", "untouched", "long-form");
      source.database.prepare(`INSERT INTO passage_entity_versions
        (id, project_id, entity_kind, entity_id, version, content_json, created_at) VALUES (?, 'hostile', ?, ?, 1, ?, ?)`)
        .run(`${kind}-version`, kind, `${kind}-invalid`, JSON.stringify(content), "2026-08-24T00:00:00.000Z");
      expect(() => target.service.importPortable(source.service.exportPortable("hostile").bytes)).toThrow(/domain_invalid/);
      expect(new ProjectRepository(target.database).get("hostile")).toBeUndefined();
      expect(new ProjectRepository(target.database).get("untouched")?.name).toBe("Untouched");
    } finally { source.database.close(); target.database.close(); }
  });

  it.each(["routes", "mechanics", "endings"] as const)("rejects invalid %s artifacts atomically", (artifactId) => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Hostile", "hostile", "long-form");
      new ArtifactRepository(source.database).saveArtifact({ projectId: "hostile", artifactId, content: { invalid: true } });
      expect(() => target.service.importPortable(source.service.exportPortable("hostile").bytes)).toThrow(/domain_invalid/);
      expect(new ProjectRepository(target.database).get("hostile")).toBeUndefined();
    } finally { source.database.close(); target.database.close(); }
  });

  it("rejects invalid passage structure content atomically", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Hostile", "hostile", "long-form");
      source.database.prepare(`INSERT INTO passage_structure_versions
        (id, project_id, version, content_json, created_at) VALUES ('structure-invalid', 'hostile', 1, '{"acts":"not-an-array"}', '2026-08-24T00:00:00.000Z')`).run();
      expect(() => target.service.importPortable(source.service.exportPortable("hostile").bytes)).toThrow(/domain_invalid/);
      expect(new ProjectRepository(target.database).get("hostile")).toBeUndefined();
    } finally { source.database.close(); target.database.close(); }
  });

  it("rejects malformed JSON-bearing rows before commit", () => {
    const source = service(); const target = service();
    try {
      new ProjectRepository(source.database).create("Hostile", "hostile", "long-form");
      source.database.prepare(`INSERT INTO artifact_versions
        (id, project_id, artifact_id, artifact_type, version, schema_version, content_json, stale, created_at)
        VALUES ('bad-json', 'hostile', 'brief', 'brief', 1, 1, '{', 0, '2026-08-24T00:00:00.000Z')`).run();
      expect(() => target.service.importPortable(source.service.exportPortable("hostile").bytes)).toThrow(/json_invalid/);
      expect(new ProjectRepository(target.database).get("hostile")).toBeUndefined();
    } finally { source.database.close(); target.database.close(); }
  });

  it("excludes source/provider secret material while preserving an explicitly authored literal", () => {
    const context = service(); try {
      new ProjectRepository(context.database).create("Archive", "archive", "long-form"); const artifacts = new ArtifactRepository(context.database);
      artifacts.saveArtifact({ projectId: "archive", artifactId: "source", artifactType: "source", schemaVersion: 1, content: { body: "provider-secret-marker" } });
      artifacts.saveArtifact({ projectId: "archive", artifactId: "brief", artifactType: "brief", schemaVersion: 1, content: { premise: "repair-secret-marker" } });
      const files = unzipSync(context.service.exportPortable("archive").bytes); const payload = new TextDecoder().decode(files["project.json"]!);
      expect(payload).not.toContain("provider-secret-marker"); expect(payload).toContain("repair-secret-marker");
      expect(payload).not.toMatch(/[A-Za-z]:\\|\/Users\/|OPENROUTER_API_KEY/);
    } finally { context.database.close(); }
  });

  it("renders deterministic readable Markdown from accepted native prose", () => {
    const context = service(); try {
      const exact = "  leading\r\nHard break  \r\n```text\r\ncode trailing   \r\n```\r\n## hostile\r\n---\r\n:: passage\r\nfinal   ";
      context.bundle.passages[0]!.proseMarkdown = exact;
      context.bundle.bundleFingerprint = nativeBundleFingerprint(context.bundle);
      const first = context.service.exportMarkdown("ignored"); const second = context.service.exportMarkdown("ignored");
      expect(first).toEqual(second);
      expect(proseBody(first.text, 1)).toBe(exact);
      expect(first.text).toContain("not a lossless import format"); expect(first.text).not.toContain("runtimeFingerprint\":");
    } finally { context.database.close(); }
  });

  it("builds bounded 300-passage static and standalone publications with inert payloads", async () => {
    const context = service(openDatabase(), 300, true); try {
      const exactBodies = context.bundle.passages.map((passage, index) => {
        const prose = `  passage ${index}\r\nline with hard break  \r\n\`\`\`\r\nblock ${index}   \r\n\`\`\``;
        passage.proseMarkdown = prose; return prose;
      });
      context.bundle.bundleFingerprint = nativeBundleFingerprint(context.bundle);
      const markdown = context.service.exportMarkdown("ignored");
      expect(markdown.text.match(/^## \d+\./gm)).toHaveLength(300);
      exactBodies.forEach((body, index) => expect(proseBody(markdown.text, index + 1)).toBe(body));
      const staticResult = await context.service.exportStatic("ignored"); const files = unzipSync(staticResult.bytes);
      expect(Object.keys(files).sort()).toEqual(["assets/player.css", "assets/player.js", "game.json", "index.html", "manifest.json", "player-config.json"]);
      expect(new TextDecoder().decode(files["index.html"]!)).not.toContain("localhost");
      const standalone = await context.service.exportStandalone("ignored");
      expect(standalone.html).not.toContain("globalThis.PWNED=true");
      const embedded = standalone.html.match(new RegExp(`<script id="${NATIVE_PUBLICATION_PAYLOAD_ID}" type="application/octet-stream">([A-Za-z0-9+/=]+)</script>`));
      expect(embedded?.[1]).toBeDefined();
      const payload = JSON.parse(Buffer.from(embedded![1]!, "base64").toString("utf8"));
      expect(payload.bundle).toEqual(JSON.parse(new TextDecoder().decode(files["game.json"]!)));
      expect(payload.config).toEqual(JSON.parse(new TextDecoder().decode(files["player-config.json"]!)));
      expect(payload.publication.publicationFingerprint).toBe(standalone.fingerprint);
      expect(standalone.html).toContain("script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'");
      expect(standalone.html).not.toContain("/api/");
    } finally { context.database.close(); }
  }, 30_000);

  it("uses isolated cleaned workspaces for overlapping Twee compilations", async () => {
    const database = openDatabase(); const root = await mkdtemp(resolve(tmpdir(), "cyoa-twee-concurrency-test-"));
    try {
      new ProjectRepository(database).create("First title", "first", "long-form");
      new ProjectRepository(database).create("Second title", "second", "long-form");
      const bundles = { first: playerFixture(4), second: playerFixture(5) };
      const configs = {
        first: createNativePlayerConfig(playerConfigInput(bundles.first), bundles.first),
        second: createNativePlayerConfig(playerConfigInput(bundles.second), bundles.second),
      };
      let started = 0; let release!: () => void;
      const bothStarted = new Promise<void>((resolvePromise) => { release = resolvePromise; });
      const directories: string[] = [];
      const compiler: typeof import("@story-to-cyoa/export-twine").compileSugarCube = async (twee, outputPath) => {
        directories.push(dirname(outputPath)); started += 1; if (started === 2) release(); await bothStarted;
        const html = `<!doctype html><title>${twee.includes("First title") ? "first" : "second"}</title>`;
        await writeFile(outputPath, html, "utf8");
        return { outputPath, compiler: "tweego", bytes: Buffer.byteLength(html) };
      };
      const native = { compile: (projectId: "first" | "second") => ({ bundle: bundles[projectId], playerConfig: configs[projectId] }) } as unknown as NativeCompilationService;
      const exporter = new PublicationExportService(new PortableProjectRepository(database), native, compiler, root);
      const [first, second] = await Promise.all([exporter.exportTwee("first"), exporter.exportTwee("second")]);
      expect(new TextDecoder().decode(first.html)).toContain("<title>first</title>");
      expect(new TextDecoder().decode(second.html)).toContain("<title>second</title>");
      expect(new Set(directories).size).toBe(2);
      expect(await readdir(root)).toEqual([]);
      expect(JSON.stringify([first.manifest, second.manifest])).not.toContain(root);
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("renders and real-compiles a 300-passage SugarCube publication", async () => {
    const context = service(openDatabase(), 300); try {
      const result = await context.service.exportTwee("ignored");
      expect(result.twee.match(/^:: /gm)).toHaveLength(305);
      expect(new TextDecoder().decode(result.html)).toContain("SugarCube");
    } finally { context.database.close(); }
  }, 30_000);
});

function proseBody(markdown: string, passageNumber: number): string {
  const marker = String(passageNumber).padStart(6, "0");
  const start = `<!-- CYOA ACCEPTED PROSE START ${marker} -->\n`;
  const end = `\n<!-- CYOA ACCEPTED PROSE END ${marker} -->`;
  const from = markdown.indexOf(start); const to = markdown.indexOf(end, from + start.length);
  expect(from).toBeGreaterThanOrEqual(0); expect(to).toBeGreaterThanOrEqual(0);
  return markdown.slice(from + start.length, to);
}

function rewritePortableArchive(
  bytes: Uint8Array,
  legacy: boolean,
  mutate?: (payload: PortableFixturePayload) => void,
): Uint8Array {
  const files = unzipSync(bytes);
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]!));
  const payload = JSON.parse(new TextDecoder().decode(files["project.json"]!)) as PortableFixturePayload;
  if (legacy) {
    delete payload.tables.artifact_version_approvals;
    manifest.includedSections = manifest.includedSections.filter((section: string) => section !== "artifact_version_approvals");
    delete manifest.counts.artifact_version_approvals;
  }
  mutate?.(payload);
  const serializedRows = { projectId: payload.projectId, tables: payload.tables };
  const projectFingerprint = stableFingerprint({
    schemaId: "cyoa.portable-project", schemaVersion: 1,
    historyMode: "immutable-authoring-history-v1", rows: serializedRows,
  });
  payload.projectFingerprint = projectFingerprint;
  manifest.projectFingerprint = projectFingerprint;
  manifest.counts = Object.fromEntries(manifest.includedSections.map((section: string) => [section, payload.tables[section].length]));
  const payloadBytes = strToU8(canonicalJson(payload));
  manifest.files = [{
    path: "project.json", bytes: payloadBytes.byteLength,
    sha256: createHash("sha256").update(payloadBytes).digest("hex"),
  }];
  const fixedDate = new Date(1980, 0, 1, 0, 0, 0, 0);
  return zipSync({
    "manifest.json": [strToU8(canonicalJson(manifest)), { mtime: fixedDate }],
    "project.json": [payloadBytes, { mtime: fixedDate }],
  }, { level: 9 });
}

interface PortableFixturePayload extends Record<string, unknown> {
  projectId: string;
  projectFingerprint: string;
  tables: Record<string, Array<Record<string, unknown>>>;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
}
