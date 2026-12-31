import { reconstructCompactPublication, type CompactPublicationPayload, type CompactArtworkEntry } from "./compact-publication.js";
import { assertWorldActionAllowed, mandatoryEventStatus, revealProgressionEvents } from "./progression.js";
import { z } from "zod";
import { IllustratedPresentationSchema } from "./illustrated-scenes.js";
import { NativeProjectedWorldSchema, WorldStateSchema, initialWorldState, worldHubHasExit, worldStartPassageId } from "./world.js";
import { canonical, parsedPublicationBytes, parsedPublicationFingerprint, serializedBytes, stableFingerprint } from "./canonical.js";
import { compiledRuntimeFingerprint } from "./compile.js";
import {
  evaluateRuntimeChoice,
  applyRuntimeChoice,
  initializeRuntimeState,
  listRuntimeChoices,
  resolveRuntimeTerminal,
  type RuntimeChoiceTransition,
} from "./engine.js";
import {
  cloneRuntimeState,
  conditionCompatible,
  effectCompatible,
} from "./semantics.js";
import type {
  CompiledRuntime,
  RuntimeChoiceAvailability,
  RuntimeCondition,
  RuntimeEffect,
  RuntimeState,
} from "./types.js";

import { assertPlaytestCommand, NativePreviewStopSchema, playtestActionKey, previewWorldSuppressions } from "./native-preview.js";

export const NATIVE_GAME_BUNDLE_SCHEMA_ID = "cyoa.native-game-bundle" as const;
export const NATIVE_GAME_BUNDLE_SCHEMA_VERSION = 1 as const;
export const NATIVE_COMPILER_POLICY_ID = "foundation-7a-native-compiler" as const;
export const NATIVE_COMPILER_POLICY_VERSION = 1 as const;
export const NATIVE_COMPILER_VERSION = "foundation-7a-v1" as const;
export const NATIVE_RUNTIME_CONTRACT_VERSION = "foundation-5a-v1" as const;

export const NATIVE_BUNDLE_LIMITS = Object.freeze({
  maximumPassages: 10_000,
  maximumChoices: 30_000,
  maximumMechanics: 2_000,
  maximumRoutes: 500,
  maximumEndings: 2_000,
  maximumFacts: 20_000,
  maximumProseBytesPerPassage: 2_000_000,
  maximumTotalProseBytes: 50_000_000,
  maximumDebugBytes: 8_000_000,
  maximumSerializedBytes: 64_000_000,
});

const StableId = z.string().min(1).max(200);
const Fingerprint = z.string().regex(/^[0-9a-f]{32}$/);
const RuntimeScalarSchema = z.union([z.number().finite(), z.boolean(), z.string().max(500)]);
const RuntimeConditionSchema: z.ZodType<RuntimeCondition> = z.lazy(() => z.union([
  z.object({ kind: z.literal("all"), items: z.array(RuntimeConditionSchema).min(1).max(20) }).strict(),
  z.object({ kind: z.literal("any"), items: z.array(RuntimeConditionSchema).min(1).max(20) }).strict(),
  z.object({ kind: z.literal("not"), item: RuntimeConditionSchema }).strict(),
  z.object({
    kind: z.literal("compare"), mechanicKey: StableId,
    operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte"]), value: RuntimeScalarSchema,
  }).strict(),
  z.object({
    kind: z.literal("visit-count"), passageId: StableId,
    operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte"]), value: z.number().int().min(0),
  }).strict(),
]));
const RuntimeEffectSchema: z.ZodType<RuntimeEffect> = z.object({
  id: StableId,
  mechanicKey: StableId,
  operation: z.enum(["set", "add", "subtract", "clear"]),
  value: RuntimeScalarSchema.nullable(),
  feedback: z.string().max(1_000),
  visibility: z.enum(["visible", "hidden"]),
}).strict();

const NumberMechanicBase = {
  key: StableId,
  valueType: z.literal("number"),
  initial: z.number().finite(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
};
const MechanicSchema = z.discriminatedUnion("category", [
  z.object({ ...NumberMechanicBase, category: z.literal("stat") }).strict(),
  z.object({
    ...NumberMechanicBase,
    category: z.literal("relationship"),
    bands: z.array(z.object({ minimum: z.number().finite(), label: z.string().min(1).max(200) }).strict()).max(50),
  }).strict(),
  z.object({
    key: StableId, category: z.literal("flag"), valueType: z.literal("boolean"), initial: z.boolean(),
  }).strict(),
  z.object({ ...NumberMechanicBase, category: z.literal("resource") }).strict(),
]);

const PassageSchema = z.object({
  id: StableId,
  proseMarkdown: z.string(),
  interactionMode: z.enum(["world-location", "decisions"]).optional(),
  choiceIds: z.array(StableId).max(100),
  terminal: z.boolean(),
  endingId: StableId.nullable(),
  routeIds: z.array(StableId).max(30),
  requiredFactIds: z.array(StableId).max(100),
  revealedFactIds: z.array(StableId).max(100),
  presentation: z.object({ title: z.string().min(1).max(300) }).strict(),
  source: z.object({ passageVersionId: StableId, acceptedDraftVersionId: StableId }).strict(),
}).strict();

const ChoiceSchema = z.object({
  id: StableId,
  sourcePassageId: StableId,
  destinationPassageId: StableId,
  text: z.string().min(1).max(500),
  condition: RuntimeConditionSchema.nullable(),
  routeGateConditions: z.array(RuntimeConditionSchema).max(100),
  unavailableBehavior: z.enum(["hidden", "disabled"]),
  unavailableExplanation: z.string().max(20_000),
  effects: z.array(RuntimeEffectSchema).max(50),
  sourceDecisionIds: z.array(StableId).max(100),
  position: z.number().int().min(0),
  source: z.object({ choiceVersionId: StableId }).strict(),
}).strict();

const EndingSchema = z.object({
  id: StableId,
  routeId: StableId,
  gateConditions: z.array(RuntimeConditionSchema).max(100),
}).strict();

export const NativeRuntimeStateSchema = z.object({
  world: WorldStateSchema.optional(),
  currentPassageId: StableId,
  stats: z.record(z.number().finite()),
  relationships: z.record(z.number().finite()),
  flags: z.record(z.boolean()),
  resources: z.record(z.union([z.number().finite(), z.string().max(500)])),
  decisions: z.array(StableId),
  routes: z.array(StableId),
  knownFacts: z.array(StableId),
  visitCounts: z.record(z.number().int().min(0)),
  turn: z.number().int().min(0),
}).strict();

export const NativeGameBundleSchema = z.object({
  schemaId: z.literal(NATIVE_GAME_BUNDLE_SCHEMA_ID),
  schemaVersion: z.literal(NATIVE_GAME_BUNDLE_SCHEMA_VERSION),
  gameId: StableId,
  projectId: StableId,
  source: z.object({
    inputFingerprint: Fingerprint,
    snapshotId: StableId,
    structureVersionId: StableId,
  }).strict(),
  bundleFingerprint: Fingerprint,
  runtimeFingerprint: Fingerprint,
  compiler: z.object({
    policyId: z.literal(NATIVE_COMPILER_POLICY_ID),
    policyVersion: z.literal(NATIVE_COMPILER_POLICY_VERSION),
    version: z.literal(NATIVE_COMPILER_VERSION),
  }).strict(),
  runtimeContract: z.object({
    schemaVersion: z.literal(1),
    version: z.literal(NATIVE_RUNTIME_CONTRACT_VERSION),
  }).strict(),
  startPassageId: StableId,
  initialState: NativeRuntimeStateSchema,
  mechanics: z.array(MechanicSchema).max(NATIVE_BUNDLE_LIMITS.maximumMechanics),
  passages: z.array(PassageSchema).max(NATIVE_BUNDLE_LIMITS.maximumPassages),
  choices: z.array(ChoiceSchema).max(NATIVE_BUNDLE_LIMITS.maximumChoices),
  endings: z.array(EndingSchema).max(NATIVE_BUNDLE_LIMITS.maximumEndings),
  routeIds: z.array(StableId).max(NATIVE_BUNDLE_LIMITS.maximumRoutes),
  decisionIds: z.array(StableId).max(20_000),
  factIds: z.array(StableId).max(NATIVE_BUNDLE_LIMITS.maximumFacts),
  illustratedPresentation: IllustratedPresentationSchema.optional(),
  world: NativeProjectedWorldSchema.optional(),
  preview: NativePreviewStopSchema.optional(),
  debug: z.object({
    upstreamVersions: z.record(StableId),
    threadVersionIds: z.array(StableId).max(5_000),
  }).strict().optional(),
}).strict();

export type NativeGameBundle = z.infer<typeof NativeGameBundleSchema>;
export type NativeGamePassage = NativeGameBundle["passages"][number];
export type NativeGameChoice = NativeGameBundle["choices"][number];

export interface NativeBundleFinding {
  code: string;
  message: string;
  path?: string;
  passageId?: string;
  choiceId?: string;
  mechanicKey?: string;
  endingId?: string;
}

export interface NativeBundleValidationOptions {
  /** Recovery-only: permits one exact historical World/game start disagreement while retaining every other check. */
  historicalWorldStartMismatch?: {
    worldStartPassageId: string;
    gameStartPassageId: string;
  };
}

export class NativeBundleValidationError extends Error {
  public constructor(public readonly findings: NativeBundleFinding[]) {
    super(findings[0]?.message ?? "Native game bundle validation failed");
  }
}

export interface LoadedNativeGame {
  bundle: NativeGameBundle;
  runtime: CompiledRuntime;
  passages: ReadonlyMap<string, NativeGamePassage>;
  choices: ReadonlyMap<string, NativeGameChoice>;
}

export interface NativeChoiceView {
  choice: NativeGameChoice;
  availability: RuntimeChoiceAvailability;
}

export function nativeGameplayPayload(bundle: NativeGameBundle) {
  return {
    schemaId: bundle.schemaId,
    schemaVersion: bundle.schemaVersion,
    compiler: bundle.compiler,
    runtimeContract: bundle.runtimeContract,
    startPassageId: bundle.startPassageId,
    initialState: bundle.initialState,
    mechanics: bundle.mechanics,
    passages: bundle.passages.map(({ source: _source, ...passage }) => passage),
    choices: bundle.choices.map(({ source: _source, ...choice }) => choice),
    endings: bundle.endings,
    routeIds: bundle.routeIds,
    decisionIds: bundle.decisionIds,
    factIds: bundle.factIds,
    ...(bundle.illustratedPresentation ? { illustratedPresentation: bundle.illustratedPresentation } : {}),
    ...(bundle.world ? { world: bundle.world } : {}),
    ...(bundle.preview ? { preview: bundle.preview } : {}),
  };
}

export function nativeBundleFingerprint(bundle: NativeGameBundle): string {
  return stableFingerprint(nativeGameplayPayload(bundle));
}

function duplicateIds(values: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort();
}

function runtimeFromBundle(bundle: NativeGameBundle): CompiledRuntime {
  return {
    schemaVersion: 1,
    simulationPolicyVersion: NATIVE_RUNTIME_CONTRACT_VERSION,
    sourceSnapshotId: bundle.source.snapshotId,
    sourceStructureVersionId: bundle.source.structureVersionId,
    fingerprint: bundle.runtimeFingerprint,
    startPassageId: bundle.startPassageId,
    mechanics: Object.fromEntries(bundle.mechanics.map((item) => [item.key, item])),
    passages: Object.fromEntries(bundle.passages.map((item) => [item.id, {
      id: item.id,
      choiceIds: item.choiceIds,
      terminal: item.terminal,
      endingId: item.endingId,
      routeIds: item.routeIds,
      requiredFactIds: item.requiredFactIds,
      revealedFactIds: item.revealedFactIds,
    }])),
    choices: Object.fromEntries(bundle.choices.map((item) => [item.id, {
      id: item.id,
      sourcePassageId: item.sourcePassageId,
      destinationPassageId: item.destinationPassageId,
      condition: item.condition,
      routeGateConditions: item.routeGateConditions,
      unavailableBehavior: item.unavailableBehavior,
      unavailableExplanation: item.unavailableExplanation,
      effects: item.effects,
      sourceDecisionIds: item.sourceDecisionIds,
      position: item.position,
    }])),
    endings: Object.fromEntries(bundle.endings.map((item) => [item.id, item])),
    routeIds: bundle.routeIds,
    decisionIds: bundle.decisionIds,
  };
}

function validateConditionPassageReferences(
  condition: RuntimeCondition | null,
  passageIds: ReadonlySet<string>,
  add: (finding: NativeBundleFinding) => void,
  finding: (passageId: string) => NativeBundleFinding,
): void {
  if (!condition) return;
  if (condition.kind === "visit-count") {
    if (!passageIds.has(condition.passageId)) add(finding(condition.passageId));
    return;
  }
  if (condition.kind === "not") {
    validateConditionPassageReferences(condition.item, passageIds, add, finding);
    return;
  }
  if (condition.kind === "all" || condition.kind === "any") {
    condition.items.forEach((item) => validateConditionPassageReferences(item, passageIds, add, finding));
  }
}

export function validateNativeGameBundle(value: unknown, options: NativeBundleValidationOptions = {}): NativeGameBundle {
  return validateBundle(value, options, { size: serializedBytes, fingerprint: stableFingerprint });
}

function validateBundle(value: unknown, options: NativeBundleValidationOptions,
  encoding: { size: typeof serializedBytes; fingerprint: typeof stableFingerprint }): NativeGameBundle {
  if (encoding.size(value) > NATIVE_BUNDLE_LIMITS.maximumSerializedBytes) {
    throw new NativeBundleValidationError([{
      code: "native.bundle.too-large",
      message: `Native game bundle exceeds ${NATIVE_BUNDLE_LIMITS.maximumSerializedBytes} serialized bytes`,
    }]);
  }
  const parsed = NativeGameBundleSchema.safeParse(value);
  if (!parsed.success) {
    throw new NativeBundleValidationError(parsed.error.issues.map((issue) => ({
      code: "native.bundle.schema-invalid",
      message: issue.message,
      path: issue.path.join("."),
    })));
  }
  const bundle = parsed.data;
  const findings: NativeBundleFinding[] = [];
  const playtest = bundle.preview?.playtest;
  const boundedChoiceSources = new Set(playtest?.restrictions.filter(item => item.kind === "choice").map(item => item.sourcePassageId));
  if (bundle.world && !bundle.world.waitMinutes.length && !playtest) findings.push({ code: "world.wait-required", message: "A faithful World must configure at least one wait duration" });
  if (playtest) {
    const executable = new Set([
      ...bundle.choices.map(item => playtestActionKey({ kind: "choice", id: item.id })),
      ...previewWorldSuppressions(bundle.world).filter(item => item.kind !== "wait-until").map(item => playtestActionKey(item.kind === "wait" ? { kind: "wait", id: String(item.minutes) } : item)),
    ]);
    if (!bundle.world || bundle.world.waitUntil || playtest.boundaryFingerprint !== bundle.source.inputFingerprint || duplicateIds(playtest.restrictions.map(playtestActionKey)).length
      || playtest.restrictions.some(item => executable.has(playtestActionKey(item))
        || item.kind === "choice" && (!item.sourcePassageId || !bundle.passages.some(p => p.id === item.sourcePassageId)))) {
      findings.push({ code: "native.bundle.playtest-invalid", message: "A bounded playtest restriction overlaps an executable command or has an invalid source" });
    }
  }
  if (bundle.preview) {
    const stop = bundle.passages.find(passage => passage.id === bundle.preview!.stopPassageId);
    const suppressedIds = bundle.preview.suppressedChoices.map(choice => choice.id);
    if (!stop || stop.terminal || stop.endingId !== null || stop.choiceIds.length
      || duplicateIds(suppressedIds).length || bundle.choices.some(choice => suppressedIds.includes(choice.id))
      || canonical(bundle.preview.suppressedWorldCommands) !== canonical(previewWorldSuppressions(bundle.world))) {
      findings.push({ code: "native.bundle.preview-invalid", message: "Partial preview stop or suppression manifest is invalid" });
    }
  }
  if (bundle.world) {
    const world = bundle.world;
    if (world.journal && (world.journal.mechanics.length !== bundle.mechanics.filter((m) => m.category === "stat" || m.category === "relationship").length || world.journal.mechanics.some((r) => !bundle.mechanics.some((d) => d.category === r.category && d.key === r.key && (d.minimum ?? -1_000_000_000) === r.minimum && (d.maximum ?? 1_000_000_000) === r.maximum && d.initial === r.initial)))) findings.push({ code: "journal.mechanic-bindings-invalid", message: "Journal mechanics must match exact canonical definitions" });
    if (world.economy && (world.economy.relationships.length !== bundle.mechanics.filter((m) => m.category === "relationship").length || world.economy.relationships.some((r) => !bundle.mechanics.some((d) => d.category === "relationship" && d.key === r.key && (d.minimum ?? -1_000_000_000) === r.minimum && (d.maximum ?? 1_000_000_000) === r.maximum && d.initial === r.initial)))) findings.push({ code: "economy.relationship-bindings-invalid", message: "Economy relationship bounds must match canonical mechanics" });
    const worldStart = worldStartPassageId(world);
    const allowedStartMismatch = worldStart !== bundle.startPassageId
      && options.historicalWorldStartMismatch?.worldStartPassageId === worldStart
      && options.historicalWorldStartMismatch.gameStartPassageId === bundle.startPassageId;
    if (worldStart !== bundle.startPassageId && !allowedStartMismatch
      || world.locations.some((l) => l.passageId && !bundle.passages.some((p) => p.id === l.passageId))
      || [...(world.progression?.events ?? []), ...(world.progression?.transitions ?? [])].some((item) => item.passageId && !bundle.passages.some((p) => p.id === item.passageId))) {
      findings.push({ code: "world.passage-invalid", message: "World locations require existing passages and an opening matching the game start" });
    }
    if (world.introductionPassageId && (bundle.passages.find(p => p.id === world.introductionPassageId)?.terminal
      || bundle.choices.some(choice => choice.destinationPassageId === world.introductionPassageId)))
      findings.push({ code: "world.introduction-reentry", message: "The World introduction cannot be an ending or a choice destination" });
  }
  if (bundle.illustratedPresentation) {
    const { assets, scenes } = bundle.illustratedPresentation;
    const ids = new Set(assets.map((a) => a.id)), used = new Set<string>();
    if (ids.size !== assets.length || new Set(scenes.map((s) => s.passageId)).size !== scenes.length) findings.push({ code: "illustration.duplicate", message: "Illustration IDs must be unique" });
    for (const scene of scenes) {
      if (!bundle.passages.some((p) => p.id === scene.passageId)
        || new Set(scene.portraits.map((p) => p.position)).size !== scene.portraits.length
        || new Set(scene.portraits.map((p) => p.character)).size !== scene.portraits.length) findings.push({ code: "illustration.scene", message: "Invalid illustrated scene" });
      for (const ref of [...(scene.background ? [scene.background] : []), ...scene.portraits.map((p) => p.image)]) {
        used.add(ref);
        if (!ids.has(ref)) findings.push({ code: "illustration.asset", message: "Missing packaged illustration" });
      }
    }
    if (assets.some((a) => !used.has(a.id))) findings.push({ code: "illustration.unused", message: "Unassigned artwork must not enter the publication" });
  }
  const add = (finding: NativeBundleFinding): void => { findings.push(finding); };
  const passageIds = new Set(bundle.passages.map((item) => item.id));
  const choiceIds = new Set(bundle.choices.map((item) => item.id));
  const routeIds = new Set(bundle.routeIds);
  const decisionIds = new Set(bundle.decisionIds);
  const factIds = new Set(bundle.factIds);
  const endingIds = new Set(bundle.endings.map((item) => item.id));
  const mechanics = Object.fromEntries(bundle.mechanics.map((item) => [item.key, item]));

  for (const duplicate of duplicateIds(bundle.passages.map((item) => item.id))) add({
    code: "native.bundle.passage-duplicate", message: `Duplicate passage ID ${duplicate}`, passageId: duplicate,
  });
  for (const duplicate of duplicateIds(bundle.choices.map((item) => item.id))) add({
    code: "native.bundle.choice-duplicate", message: `Duplicate choice ID ${duplicate}`, choiceId: duplicate,
  });
  for (const duplicate of duplicateIds(bundle.endings.map((item) => item.id))) add({
    code: "native.bundle.ending-duplicate", message: `Duplicate ending ID ${duplicate}`, endingId: duplicate,
  });
  for (const duplicate of duplicateIds(bundle.mechanics.map((item) => item.key))) add({
    code: "native.bundle.mechanic-duplicate", message: `Duplicate mechanic key ${duplicate}`, mechanicKey: duplicate,
  });
  for (const [kind, values] of [["route", bundle.routeIds], ["decision", bundle.decisionIds], ["fact", bundle.factIds]] as const) {
    for (const duplicate of duplicateIds([...values])) add({
      code: `native.bundle.${kind}-duplicate`, message: `Duplicate ${kind} ID ${duplicate}`,
    });
  }
  if (!passageIds.has(bundle.startPassageId)) add({
    code: "native.bundle.start-missing", message: "Native game start passage does not exist", passageId: bundle.startPassageId,
  });

  let totalProseBytes = 0;
  for (const passage of bundle.passages) {
    const proseBytes = new TextEncoder().encode(passage.proseMarkdown).byteLength;
    totalProseBytes += proseBytes;
    if (!proseBytes) add({ code: "native.bundle.prose-missing", message: `Passage ${passage.id} has no player prose`, passageId: passage.id });
    if (proseBytes > NATIVE_BUNDLE_LIMITS.maximumProseBytesPerPassage) add({
      code: "native.bundle.prose-too-large", message: `Passage ${passage.id} prose exceeds its byte limit`, passageId: passage.id,
    });
    for (const duplicate of duplicateIds(passage.choiceIds)) add({
      code: "native.bundle.passage-choice-duplicate", message: `Passage ${passage.id} lists choice ${duplicate} more than once`, passageId: passage.id, choiceId: duplicate,
    });
    if (passage.terminal && passage.choiceIds.length) add({
      code: "native.bundle.terminal-outgoing", message: `Terminal passage ${passage.id} has outgoing choices`, passageId: passage.id,
    });
    if (passage.terminal && (!passage.endingId || !endingIds.has(passage.endingId))) add({
      code: "native.bundle.terminal-ending-invalid", message: `Terminal passage ${passage.id} has no valid ending`, passageId: passage.id,
    });
    if (!passage.terminal && passage.endingId !== null) add({
      code: "native.bundle.nonterminal-ending", message: `Nonterminal passage ${passage.id} references an ending`, passageId: passage.id,
    });
    const mappedHub = passage.interactionMode === "world-location" && bundle.world?.locations.some(item => item.passageId === passage.id);
    if (passage.interactionMode === "world-location" && (!mappedHub || passage.terminal)) add({
      code: "world.hub-binding-invalid", message: "A World location passage must be nonterminal and mapped to a location", passageId: passage.id,
    });
    if (!passage.terminal && !passage.choiceIds.length && passage.id !== bundle.preview?.stopPassageId && !boundedChoiceSources.has(passage.id)
      && !(mappedHub && (bundle.preview?.playtest || worldHubHasExit(bundle.world!, passage.id)))) add({
      code: "native.bundle.dead-end", message: `Nonterminal passage ${passage.id} has no choices`, passageId: passage.id,
    });
    passage.choiceIds.forEach((choiceId) => {
      const choice = bundle.choices.find((item) => item.id === choiceId);
      if (!choice || choice.sourcePassageId !== passage.id) add({
        code: "native.bundle.passage-choice-invalid", message: `Passage ${passage.id} has invalid choice ${choiceId}`, passageId: passage.id, choiceId,
      });
    });
    passage.routeIds.forEach((routeId) => {
      if (!routeIds.has(routeId)) add({ code: "native.bundle.route-missing", message: `Passage ${passage.id} references unknown route ${routeId}`, passageId: passage.id });
    });
    [...passage.requiredFactIds, ...passage.revealedFactIds].forEach((factId) => {
      if (!factIds.has(factId)) add({ code: "native.bundle.fact-missing", message: `Passage ${passage.id} references unknown fact ${factId}`, passageId: passage.id });
    });
  }
  if (totalProseBytes > NATIVE_BUNDLE_LIMITS.maximumTotalProseBytes) add({
    code: "native.bundle.prose-total-too-large", message: "Native game prose exceeds the total byte limit",
  });
  if (bundle.debug && encoding.size(bundle.debug) > NATIVE_BUNDLE_LIMITS.maximumDebugBytes) add({
    code: "native.bundle.debug-too-large", message: "Native game debug provenance exceeds its byte limit",
  });

  for (const choice of bundle.choices) {
    if (!passageIds.has(choice.sourcePassageId)) add({ code: "native.bundle.choice-source-missing", message: `Choice ${choice.id} source is missing`, choiceId: choice.id });
    if (!passageIds.has(choice.destinationPassageId)) add({ code: "native.bundle.choice-destination-missing", message: `Choice ${choice.id} destination is missing`, choiceId: choice.id });
    if (!conditionCompatible(choice.condition, mechanics)) add({ code: "native.bundle.choice-condition-invalid", message: `Choice ${choice.id} condition is invalid`, choiceId: choice.id });
    for (const condition of choice.routeGateConditions) {
      if (!conditionCompatible(condition, mechanics)) add({ code: "native.bundle.route-gate-invalid", message: `Choice ${choice.id} route gate is invalid`, choiceId: choice.id });
    }
    validateConditionPassageReferences(choice.condition, passageIds, add, (passageId) => ({
      code: "native.bundle.visit-reference-missing",
      message: `Choice ${choice.id} references unknown passage ${passageId}`,
      choiceId: choice.id,
    }));
    for (const condition of choice.routeGateConditions) {
      validateConditionPassageReferences(condition, passageIds, add, (passageId) => ({
        code: "native.bundle.visit-reference-missing",
        message: `Choice ${choice.id} gate references unknown passage ${passageId}`,
        choiceId: choice.id,
      }));
    }
    for (const effect of choice.effects) if (!effectCompatible(effect, mechanics[effect.mechanicKey])) add({
      code: "native.bundle.choice-effect-invalid", message: `Choice ${choice.id} effect ${effect.id} is invalid`, choiceId: choice.id, mechanicKey: effect.mechanicKey,
    });
    choice.sourceDecisionIds.forEach((decisionId) => {
      if (!decisionIds.has(decisionId)) add({ code: "native.bundle.decision-missing", message: `Choice ${choice.id} references unknown decision ${decisionId}`, choiceId: choice.id });
    });
    const source = bundle.passages.find((item) => item.id === choice.sourcePassageId);
    if (source && !source.choiceIds.includes(choice.id)) add({
      code: "native.bundle.choice-unlisted", message: `Choice ${choice.id} is not listed by its source passage`, choiceId: choice.id, passageId: source.id,
    });
  }
  for (const ending of bundle.endings) {
    if (!routeIds.has(ending.routeId)) add({ code: "native.bundle.ending-route-missing", message: `Ending ${ending.id} references unknown route ${ending.routeId}`, endingId: ending.id });
    for (const condition of ending.gateConditions) {
      if (!conditionCompatible(condition, mechanics)) add({ code: "native.bundle.ending-gate-invalid", message: `Ending ${ending.id} gate is invalid`, endingId: ending.id });
      validateConditionPassageReferences(condition, passageIds, add, (passageId) => ({
        code: "native.bundle.visit-reference-missing",
        message: `Ending ${ending.id} gate references unknown passage ${passageId}`,
        endingId: ending.id,
      }));
    }
  }

  const runtime = runtimeFromBundle(bundle);
  if (compiledRuntimeFingerprint(runtime) !== bundle.runtimeFingerprint) add({
    code: "native.bundle.runtime-fingerprint-mismatch", message: "Native runtime fingerprint does not match its semantic payload",
  });
  if (encoding.fingerprint(nativeGameplayPayload(bundle)) !== bundle.bundleFingerprint) add({
    code: "native.bundle.fingerprint-mismatch", message: "Native bundle fingerprint does not match its semantic payload",
  });
  const expectedInitial = initializeRuntimeState(runtime);
  if (bundle.world) expectedInitial.world = initialWorldState(bundle.world);
  if (canonical(expectedInitial) !== canonical(bundle.initialState)) add({
    code: "native.bundle.initial-state-invalid", message: "Native bundle initial state does not match its mechanics and start passage",
  });
  findings.sort((left, right) => left.code.localeCompare(right.code)
    || (left.passageId ?? "").localeCompare(right.passageId ?? "")
    || (left.choiceId ?? "").localeCompare(right.choiceId ?? ""));
  if (findings.length) throw new NativeBundleValidationError(findings);
  return bundle;
}

export function loadNativeGame(value: unknown, options: NativeBundleValidationOptions = {}): LoadedNativeGame {
  return loadValidatedGame(validateNativeGameBundle(value, options));
}

export type NativePublicationJson = { payload: string } | { bundle: string; config: string };

// Establish JSON provenance here. The ordinary raw bundle APIs always keep
// their original serializer, including for callers passing arbitrary JS objects.
export function loadNativeGameFromPublicationJson(json: NativePublicationJson): { game: LoadedNativeGame; config: unknown } {
  const { bundle, config } = "payload" in json
    ? JSON.parse(json.payload) as { bundle: unknown; config: unknown }
    : { bundle: JSON.parse(json.bundle) as unknown, config: JSON.parse(json.config) as unknown };
  return { game: loadParsedPublicationBundle(bundle), config };
}

export async function loadCompactNativeGame(payload: CompactPublicationPayload, recover: (sha256: string, entry: CompactArtworkEntry) => Promise<string>) {
  const { bundle, config } = await reconstructCompactPublication(payload, NATIVE_BUNDLE_LIMITS.maximumSerializedBytes, recover);
  return { game: loadParsedPublicationBundle(bundle), config };
}

function loadParsedPublicationBundle(bundle: unknown) {
  return loadValidatedGame(validateBundle(bundle, {}, { size: parsedPublicationBytes, fingerprint: parsedPublicationFingerprint }));
}

function loadValidatedGame(bundle: NativeGameBundle): LoadedNativeGame {
  const runtime = runtimeFromBundle(bundle);
  initializeRuntimeState(runtime);
  return {
    bundle,
    runtime,
    passages: new Map(bundle.passages.map((item) => [item.id, item])),
    choices: new Map(bundle.choices.map((item) => [item.id, item])),
  };
}

export function initializeNativeGame(game: LoadedNativeGame): RuntimeState {
  return cloneRuntimeState(game.bundle.initialState);
}

export function currentNativePassage(game: LoadedNativeGame, state: RuntimeState): NativeGamePassage {
  const passage = game.passages.get(state.currentPassageId);
  if (!passage) throw new NativeBundleValidationError([{
    code: "native.state.current-passage-missing", message: "Runtime state references an unknown current passage", passageId: state.currentPassageId,
  }]);
  return passage;
}

export function listNativeGameChoices(game: LoadedNativeGame, state: RuntimeState): NativeChoiceView[] {
  if (atNativePreviewStop(game, state)) return [];
  const pending = game.bundle.world ? mandatoryEventStatus(game.bundle.world, state) : null;
  return listRuntimeChoices(game.runtime, state).map((availability) => ({
    choice: game.choices.get(availability.choiceId)!, availability: pending?.eventId || pending?.conflict ? { ...availability, enabled: false, reason: "Complete the required encounter first" } : availability,
  }));
}

export function evaluateNativeGameChoice(
  game: LoadedNativeGame,
  state: RuntimeState,
  choiceId: string,
): NativeChoiceView {
  assertPlaytestCommand(game.bundle.preview, { kind: "choice", id: choiceId });
  const choice = game.choices.get(choiceId);
  if (!choice) throw new NativeBundleValidationError([{
    code: "native.choice.missing", message: `Native choice ${choiceId} does not exist`, choiceId,
  }]);
  const availability = evaluateRuntimeChoice(game.runtime, state, choiceId);
  const pending = game.bundle.world ? mandatoryEventStatus(game.bundle.world, state) : null;
  return { choice, availability: pending?.eventId || pending?.conflict ? { ...availability, enabled: false, reason: "Complete the required encounter first" } : availability };
}

export function chooseNativeGameChoice(
  game: LoadedNativeGame,
  state: RuntimeState,
  choiceId: string,
): RuntimeChoiceTransition {
  if (atNativePreviewStop(game, state)) throw new Error("native_preview_stop_reached");
  assertPlaytestCommand(game.bundle.preview, { kind: "choice", id: choiceId });
  if (game.bundle.world) assertWorldActionAllowed(game.bundle.world, state);
  const transition = applyRuntimeChoice(game.runtime, game.bundle.source.inputFingerprint, state, choiceId, state.turn);
  if (transition.ok && game.bundle.world && transition.state.world) {
    const location = game.bundle.world.locations.find((l) => l.passageId === transition.state.currentPassageId);
    if (location && location.id !== transition.state.world.locationId) {
      transition.step.stateDelta.push({ path: "world.locationId", before: transition.state.world.locationId, after: location.id });
      transition.state.world.locationId = location.id;
    }
    revealProgressionEvents(game.bundle.world, transition.state);
    if (mandatoryEventStatus(game.bundle.world, transition.state).conflict) throw new Error("people_mandatory_priority_conflict");
    for (const id of transition.state.world.progression?.knownEventIds ?? []) if (!state.world?.progression?.knownEventIds.includes(id)) transition.step.stateDelta.push({ path: `world.progression.knownEventIds.${id}`, before: false, after: true });
    for (const id of transition.state.world.people?.knownCharacterIds ?? []) if (!state.world?.people?.knownCharacterIds.includes(id)) transition.step.stateDelta.push({ path: `world.people.knownCharacterIds.${id}`, before: false, after: true });
    transition.step.stateAfter = cloneRuntimeState(transition.state);
  }
  return transition;
}

export function nativeGameTerminal(game: LoadedNativeGame, state: RuntimeState) {
  return resolveRuntimeTerminal(game.runtime, state);
}

export function atNativePreviewStop(game: LoadedNativeGame, state: RuntimeState): boolean {
  return game.bundle.preview?.stopPassageId === state.currentPassageId;
}
