import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_BUNDLE_LIMITS, NativeGameBundleSchema, assertNativePublicationInstallation, assertNativePlayerInstallation,
  chooseNativePlayerSession, createNativePlayerConfig, createNativePlayerInstallation,
  createNativePlayerSave, createNativePlayerSession, nativeBundleFingerprint,
  openNativePublication, openNativePublicationJson,
} from "../src/index.js";
import { playerConfigInput, playerFixture } from "./native-player-fixture.js";

afterEach(() => vi.restoreAllMocks());

function publicationFixture() {
  const bundle = playerFixture();
  bundle.world = {
    schemaId: "cyoa.native-world", schemaVersion: 1, startLocationId: "station", initialMinutes: 1430,
    waitUntil: true, waitMinutes: [5], connections: [], actions: [],
    locations: [{ id: "station", name: "Station", parentId: null, passageId: "passage-0", mapImage: "map", marker: null, hours: null }],
    assets: [{ id: "map", dataUrl: "data:image/png;base64,AAAA", altText: "Map", credit: "", license: "" }],
  };
  bundle.initialState.world = { schemaVersion: 1, locationId: "station", minutes: 1430 };
  bundle.bundleFingerprint = nativeBundleFingerprint(bundle);
  return { bundle, config: createNativePlayerConfig(playerConfigInput(bundle), bundle) };
}

describe("validated publication installation", () => {
  it.each(["standalone", "static"])("checks parsed %s input once and preserves save and confirmation identities", (carrier) => {
    const { bundle, config } = publicationFixture();
    const raw = openNativePublication(bundle, config);
    const initial = raw.start();
    const command = { kind: "wait-until", targetMinutes: 1450 } as const;
    const confirmation = raw.preflightWorld(initial, command);
    if (!confirmation.ready) throw new Error(confirmation.message);
    const advanced = raw.actWorld(initial, command, confirmation.fingerprint).session;
    const saved = raw.save(advanced);
    const parse = vi.spyOn(NativeGameBundleSchema, "safeParse");
    const json = carrier === "standalone" ? { payload: JSON.stringify({ bundle, config, debugAuthorized: true }) }
      : { bundle: JSON.stringify(bundle), config: JSON.stringify(config) };
    const publication = openNativePublicationJson(json);
    expect(assertNativePublicationInstallation(publication)).toBe(publication);
    expect(() => assertNativePublicationInstallation({ ...publication })).toThrow(/not validated/);
    expect(publication.debugAuthorized).toBe(false);
    expect(Object.isFrozen(publication.world!.assets[0])).toBe(true);
    expect(publication.start()).toEqual(initial);
    expect(publication.preflightWorld(initial, command)).toEqual(confirmation);
    expect(publication.actWorld(initial, command, confirmation.fingerprint).session).toEqual(advanced);
    expect(() => publication.actWorld(advanced, command, confirmation.fingerprint)).toThrow(/World state changed/);
    expect(publication.save(advanced)).toEqual(saved);
    expect(publication.restore(saved)).toEqual(advanced);
    expect(publication.rewind(advanced)).toEqual(initial);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed JSON, modified artwork and altered configuration at the publication boundary", () => {
    const { bundle, config } = publicationFixture();
    expect(() => openNativePublicationJson({ payload: "{" })).toThrow(SyntaxError);
    expect(() => openNativePublicationJson({ payload: "null" })).toThrow(TypeError);
    expect(() => openNativePublicationJson({ bundle: JSON.stringify(bundle), config: "{" })).toThrow(SyntaxError);
    expect(() => openNativePublicationJson({ payload: JSON.stringify({ bundle, config: { ...config, autosaveEnabled: false } }) }))
      .toThrow(/configuration fingerprint/);
    bundle.world!.assets[0]!.dataUrl = "data:image/png;base64,AAAB";
    expect(() => openNativePublicationJson({ payload: JSON.stringify({ bundle, config }) })).toThrow(/fingerprint/);
  });

  it("enforces the exact serialized native bundle size before schema validation", () => {
    const limit = NATIVE_BUNDLE_LIMITS.maximumSerializedBytes;
    const prefix = '{"padding":"界';
    const end = '"}';
    const body = "a".repeat(limit - Buffer.byteLength(prefix + end) - 1);
    const parse = vi.spyOn(NativeGameBundleSchema, "safeParse");
    for (const extra of ["", "a"]) {
      expect(() => openNativePublicationJson({ bundle: prefix + body + extra + end, config: "{}" }))
        .toThrow(expect.objectContaining({ findings: expect.arrayContaining([expect.objectContaining({ code: "native.bundle.schema-invalid" })]) }));
    }
    expect(parse).toHaveBeenCalledTimes(2);
    expect(() => openNativePublicationJson({ bundle: prefix + body + "aa" + end, config: "{}" }))
      .toThrow(expect.objectContaining({ findings: [{ code: "native.bundle.too-large", message: `Native game bundle exceeds ${limit} serialized bytes` }] }));
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("owns immutable presentation and validates the bundle once across gameplay and saves", () => {
    const { bundle, config } = publicationFixture();
    const initial = createNativePlayerSession(bundle, config);
    const next = chooseNativePlayerSession(bundle, config, initial, "choice-0").session;
    const save = createNativePlayerSave(bundle, config, next);
    const parse = vi.spyOn(NativeGameBundleSchema, "safeParse");
    const publication = openNativePublication(bundle, config);
    expect(assertNativePublicationInstallation(publication)).toBe(publication);
    expect(() => assertNativePublicationInstallation({ ...publication })).toThrow(/not validated/);
    expect(publication.debugAuthorized).toBe(false);
    expect("runtime" in publication || "bundle" in publication || "choices" in publication).toBe(false);

    bundle.world!.assets[0]!.altText = "Changed after validation";
    bundle.passages[0]!.presentation.title = "Changed after validation";
    config.autosaveEnabled = false;
    expect(publication.world!.assets[0]!.altText).toBe("Map");
    expect(publication.config.autosaveEnabled).toBe(true);
    expect(() => { publication.world!.assets[0]!.altText = "Attempted write"; }).toThrow(TypeError);
    expect(() => { publication.view(initial).passage.presentation.title = "Attempted write"; }).toThrow(TypeError);
    expect(publication.view(initial).passage.presentation.title).toBe("Passage 0");
    expect(publication.start()).toEqual(initial);
    expect(publication.choose(initial, "choice-0").session).toEqual(next);
    expect(publication.save(next)).toEqual(save);
    expect(publication.restore(save)).toEqual(next);
    expect(publication.saveCompatibility(save)).toEqual({ compatible: true, code: null });
    expect(publication.manualSlot(next, "checkpoint", "Checkpoint", "2026-12-25T00:00:00Z").save.saveFingerprint).toBe(save.saveFingerprint);
    expect(publication.canRewind(next)).toBe(true);
    expect(publication.rewind(next)).toEqual(initial);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("rejects altered raw inputs, changed saves and stale commands, including after installation replacement", () => {
    const { bundle, config } = publicationFixture();
    const stored = createNativePlayerInstallation(bundle, config, true);
    const publication = openNativePublication(bundle, config);
    expect(() => assertNativePublicationInstallation(stored)).toThrow(/not validated/);
    expect(assertNativePlayerInstallation(stored).debugAuthorized).toBe(true);
    expect(() => openNativePublication(bundle, { ...config, autosaveEnabled: false })).toThrow(/configuration fingerprint/);
    const altered = structuredClone(bundle);
    altered.world!.assets[0]!.dataUrl = "data:image/png;base64,AAAB";
    expect(() => openNativePublication(altered, config)).toThrow(/validation failed|fingerprint/i);
    expect(() => assertNativePlayerInstallation({ ...stored, bundle: altered })).toThrow(/validation failed|fingerprint/i);

    const initial = publication.start();
    const command = { kind: "wait-until", targetMinutes: 1450 } as const;
    const confirmation = publication.preflightWorld(initial, command);
    if (!confirmation.ready) throw new Error(confirmation.message);
    const waited = publication.actWorld(initial, command, confirmation.fingerprint).session;
    expect(waited.state.world?.minutes).toBe(1450);
    expect(() => publication.actWorld(initial, command)).toThrow(/World state changed/);
    expect(() => publication.actWorld(waited, command, confirmation.fingerprint)).toThrow(/World state changed/);
    expect(() => publication.actWorld(initial, { ...command, targetMinutes: 1451 }, confirmation.fingerprint)).toThrow(/World state changed/);
    expect(() => publication.view({ ...initial, sequence: 1 })).toThrow(/session fingerprint/);

    const saved = publication.save(waited);
    const corrupt = structuredClone(saved);
    corrupt.state.world!.minutes++;
    expect(publication.saveCompatibility(corrupt)).toMatchObject({ compatible: false, code: "save_fingerprint_invalid" });
    expect(() => publication.restore(corrupt)).toThrow(/save fingerprint/);
    altered.bundleFingerprint = nativeBundleFingerprint(altered);
    const replacement = openNativePublication(altered, config);
    expect(replacement.bundleFingerprint).not.toBe(publication.bundleFingerprint);
    expect(() => replacement.restore(saved)).toThrow(/different gameplay bundle/);
    expect(() => replacement.actWorld(initial, command, confirmation.fingerprint)).toThrow();
    expect(publication.restore(saved)).toEqual(waited);

    const newPolicy = createNativePlayerConfig({ ...config, rewindPolicy: { kind: "disabled" } }, bundle);
    const sameBuild = openNativePublication(bundle, newPolicy);
    expect(sameBuild.restore(saved)).toMatchObject({ state: waited.state, history: [], playerConfigFingerprint: newPolicy.configFingerprint });
    expect(() => sameBuild.view(waited)).toThrow(/session policy/);
  });
});
