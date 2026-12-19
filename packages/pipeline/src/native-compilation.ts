import { z } from "zod";
import { IllustratedSceneSchema, WorldDefinitionSchema, type WorldDefinition, type IllustratedScene } from "@story-to-cyoa/domain";
import {
  NATIVE_COMPILER_POLICY_ID,
  NATIVE_COMPILER_POLICY_VERSION,
  NATIVE_COMPILER_VERSION,
  NATIVE_GAME_BUNDLE_SCHEMA_ID,
  NATIVE_GAME_BUNDLE_SCHEMA_VERSION,
  NATIVE_RUNTIME_CONTRACT_VERSION,
  compileRuntime,
  compiledRuntimeFingerprint,
  initializeRuntimeState,
  nativeBundleFingerprint,
  stableFingerprint,
  validateNativeGameBundle,
  IllustratedPresentationSchema,
  type IllustratedPresentation,
  type NativeGameBundle,
  NativeWorldSchema, type NativeWorld, initialWorldState, projectWorldJournal, projectWorldProgression, projectWorldPeople, projectWorldEconomy, worldHubHasExit, worldStartPassageId,
  type RuntimeMechanicDefinition,
  type RuntimeCompileSource,
  type NativeBundleValidationOptions,
} from "@story-to-cyoa/runtime";
import { LongFormEndingPlanSchema, type LongFormEndingPlan } from "./schemas/long-form-ending-plan.js";
import { LongFormMechanicsPlanSchema, type LongFormMechanicsPlan } from "./schemas/long-form-mechanics-plan.js";
import { LongFormRoutePlanSchema, type LongFormRoutePlan } from "./schemas/long-form-route-plan.js";
import { LongFormStoryBibleSchema, type LongFormStoryBible } from "./schemas/long-form-story-bible.js";
import { ProjectBriefSchema, type ProjectBrief } from "./schemas/project-brief.js";
import { CreativeDirectionSchema } from "./schemas/creative-direction.js";
import {
  ChoicePlanSchema,
  NarrativeThreadSchema,
  PassagePlanSchema,
  PassageStructureSchema,
  type ChoicePlan,
  type NarrativeThread,
  type PassagePlan,
  type PassageStructure,
} from "./schemas/passage-plan.js";
import type {
  PlanningArtifactId,
} from "./long-form-foundation.js";
import { inspectNativePreviewBoundary, NativePreviewBoundarySchema, NativePreviewSelectionSchema } from "./native-preview-boundary.js";

export const NATIVE_COMPILATION_INPUT_SCHEMA_ID = "cyoa.native-compilation-input" as const;
export const NATIVE_COMPILATION_INPUT_SCHEMA_VERSION = 1 as const;

const StableId = z.string().min(1).max(200);
const Fingerprint = z.string().regex(/^[0-9a-f]{32}$/);
const ExactEntityReferenceSchema = z.object({
  entityId: StableId,
  versionId: StableId,
  contentFingerprint: Fingerprint,
}).strict();
const ExactArtifactReferenceSchema = z.object({
  artifactId: z.enum(["brief", "creative-direction", "bible", "routes", "endings", "mechanics"]),
  versionId: StableId,
  schemaVersion: z.number().int().positive(),
  contentFingerprint: Fingerprint,
}).strict();
const PublicationFindingSchema = z.object({
  code: z.string().min(1).max(300),
  severity: z.enum(["warning", "info"]),
  entityType: z.enum(["project", "act", "sequence", "passage", "choice", "thread", "mechanic", "route", "ending"]),
  entityId: StableId,
  message: z.string().max(20_000),
  evidence: z.array(z.string().max(5_000)).max(100),
  suggestion: z.string().max(20_000),
  acknowledged: z.boolean(),
  overrideRationale: z.string().max(20_000).optional(),
  fingerprint: Fingerprint,
}).strict();
const AcceptedDraftSelectionSchema = z.object({
  passageId: StableId,
  versionId: StableId,
  basedOnPassagePlanVersionId: StableId,
  lifecycleStatus: z.enum(["accepted", "reviewed", "locked"]),
  acceptedLocked: z.boolean(),
  stale: z.literal(false),
  sourceKind: z.enum(["manual", "generated", "restore", "lifecycle"]),
  wordCount: z.number().int().min(0),
  proseBytes: z.number().int().min(1),
  proseFingerprint: Fingerprint,
  generationProvenanceFingerprint: Fingerprint.nullable(),
  upstreamVersions: z.record(StableId),
  neighboringDraftVersions: z.record(StableId),
}).strict();

export const NativeCompilationInputSchema = z.object({
  schemaId: z.literal(NATIVE_COMPILATION_INPUT_SCHEMA_ID),
  schemaVersion: z.literal(NATIVE_COMPILATION_INPUT_SCHEMA_VERSION),
  projectId: StableId,
  gameId: StableId,
  snapshot: z.object({
    id: StableId,
    version: z.number().int().positive(),
    structureVersionId: StableId,
    upstreamVersions: z.record(StableId),
    validationFingerprint: Fingerprint,
  }).strict(),
  structure: ExactEntityReferenceSchema.omit({ entityId: true }).extend({ versionId: StableId }).strict(),
  passages: z.array(ExactEntityReferenceSchema).max(10_000),
  choices: z.array(ExactEntityReferenceSchema).max(30_000),
  threads: z.array(ExactEntityReferenceSchema).max(5_000),
  upstreamArtifacts: z.array(ExactArtifactReferenceSchema).min(5).max(6),
  acceptedDrafts: z.array(AcceptedDraftSelectionSchema).max(10_000),
  warnings: z.array(PublicationFindingSchema).max(100_000),
  compilerPolicy: z.object({
    id: z.literal(NATIVE_COMPILER_POLICY_ID),
    version: z.literal(NATIVE_COMPILER_POLICY_VERSION),
    compilerVersion: z.literal(NATIVE_COMPILER_VERSION),
    includeDebugProvenance: z.boolean(),
  }).strict(),
  runtimeContract: z.object({
    schemaVersion: z.literal(1),
    version: z.literal(NATIVE_RUNTIME_CONTRACT_VERSION),
  }).strict(),
  bundleContract: z.object({
    schemaId: z.literal(NATIVE_GAME_BUNDLE_SCHEMA_ID),
    schemaVersion: z.literal(NATIVE_GAME_BUNDLE_SCHEMA_VERSION),
  }).strict(),
  sourceInputFingerprint: Fingerprint,
  preview: z.object({
    selection: NativePreviewSelectionSchema,
    boundary: NativePreviewBoundarySchema,
    playerConfigVersionId: StableId.nullable(),
  }).strict().optional(),
  world: z.object({ schemaVersion: z.literal(1), versionId: StableId, contentFingerprint: Fingerprint, presentationFingerprint: Fingerprint }).strict().optional(),
  illustrations: z.object({ schemaVersion: z.literal(1), versions: z.array(z.object({ versionId: StableId, contentFingerprint: Fingerprint }).strict()).max(10000), presentationFingerprint: Fingerprint }).strict().optional(),
}).strict();

export type NativeCompilationInput = z.infer<typeof NativeCompilationInputSchema>;
export type NativeCompilationEntityReference = z.infer<typeof ExactEntityReferenceSchema>;
export type NativeCompilationArtifactReference = z.infer<typeof ExactArtifactReferenceSchema>;
export type NativeAcceptedDraftSelection = z.infer<typeof AcceptedDraftSelectionSchema>;
export type NativePublicationFinding = z.infer<typeof PublicationFindingSchema>;

export interface ResolvedNativeCompilationInput {
  input: NativeCompilationInput;
  structure: { versionId: string; content: PassageStructure };
  passages: Array<{ versionId: string; content: PassagePlan }>;
  choices: Array<{ versionId: string; content: ChoicePlan }>;
  threads: Array<{ versionId: string; content: NarrativeThread }>;
  upstreamArtifacts: Array<{
    artifactId: PlanningArtifactId;
    versionId: string;
    schemaVersion: number;
    content: ProjectBrief | LongFormStoryBible | LongFormRoutePlan | LongFormEndingPlan | LongFormMechanicsPlan;
  }>;
  acceptedDrafts: Array<{ selection: NativeAcceptedDraftSelection; proseMarkdown: string }>;
  illustrations?: { versions: Array<{ versionId: string; content: IllustratedScene }>; presentation: IllustratedPresentation };
  world?: { versionId: string; content: WorldDefinition; presentation: NativeWorld | null };
}

export class NativeCompilationInputError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export function sourceInputFingerprint(input: Omit<NativeCompilationInput, "sourceInputFingerprint">): string {
  return stableFingerprint(input);
}

export function assertNativeCompilationInput(value: unknown): NativeCompilationInput {
  const input = NativeCompilationInputSchema.parse(value);
  const { sourceInputFingerprint: _fingerprint, ...identity } = input;
  if (sourceInputFingerprint(identity) !== input.sourceInputFingerprint) {
    throw new Error("Native compilation input fingerprint does not match its exact references");
  }
  return input;
}

export function nativePublicationFinding(input: Omit<NativePublicationFinding, "fingerprint">): NativePublicationFinding {
  return { ...input, fingerprint: stableFingerprint(input) };
}

export type NativeCompilationValidationOptions = NativeBundleValidationOptions;

export function compileNativeGame(
  input: ResolvedNativeCompilationInput,
  options: NativeCompilationValidationOptions = {},
): NativeGameBundle {
  const exact = assertResolvedNativeCompilationInput(input, options);
  const passageById = new Map(input.passages.map((item) => [item.content.id, item]));
  const choiceById = new Map(input.choices.map((item) => [item.content.id, item]));
  const draftByPassage = new Map(input.acceptedDrafts.map((item) => [item.selection.passageId, item]));
  const routes = resolvedArtifact<LongFormRoutePlan>(input, "routes");
  const endings = resolvedArtifact<LongFormEndingPlan>(input, "endings");
  const mechanics = resolvedArtifact<LongFormMechanicsPlan>(input, "mechanics");
  const bible = resolvedArtifact<LongFormStoryBible>(input, "bible");
  const preview = exact.preview;
  const selected = preview ? new Set(preview.selection.passageIds) : null;
  let projection: ReturnType<typeof inspectNativePreviewBoundary>["projection"];
  if (preview) {
    const checked = inspectNativePreviewBoundary(preview.selection, input.passages.map(item => item.content),
      input.choices.map(item => item.content), input.world?.presentation ?? undefined, options);
    if (checked.blockers.length || stableFingerprint(checked.boundary) !== stableFingerprint(preview.boundary)) {
      throw inputError("native_preview_boundary_invalid", checked.blockers[0]?.message ?? "Suppression manifest does not match the captured input");
    }
    projection = checked.projection;
  }
  const excludedChoices = new Set(projection?.restrictions.filter(item => item.kind === "choice").map(item => item.id));
  const previewChoiceSources = new Set(projection?.restrictions.flatMap(item => item.kind === "choice" && item.sourcePassageId ? [item.sourcePassageId] : []));
  const world = projection?.world ?? input.world?.presentation;
  const source: RuntimeCompileSource = {
    snapshotId: exact.snapshot.id,
    structureVersionId: exact.snapshot.structureVersionId,
    startPassageId: preview?.selection.startPassageId ?? input.structure.content.startPassageId,
    passageVersions: exact.passages.filter(reference => !selected || selected.has(reference.entityId)).map((reference) => ({
      versionId: reference.versionId,
      ...passageById.get(reference.entityId)!.content,
      ...(reference.entityId === preview?.selection.stopPassageId ? { choiceIds: [] }
        : previewChoiceSources.has(reference.entityId) ? { choiceIds: passageById.get(reference.entityId)!.content.choiceIds.filter(id => !excludedChoices.has(id)) } : {}),
    })),
    choiceVersions: exact.choices.filter(reference => {
      const choice = choiceById.get(reference.entityId)!.content;
      return !selected || selected.has(choice.sourcePassageId) && choice.sourcePassageId !== preview?.selection.stopPassageId && !excludedChoices.has(choice.id);
    }).map((reference) => ({
      versionId: reference.versionId,
      ...choiceById.get(reference.entityId)!.content,
    })),
    threadVersionIds: exact.threads.map((reference) => reference.versionId),
    routeIds: routes.routes.map((route) => route.id),
    routeDecisionIds: routes.decisionPoints.map((decision) => decision.id),
    endings: endings.endings.map((ending) => ({ id: ending.id, routeId: ending.routeId })),
    mechanics,
  };
  const runtime = compileRuntime(source, { previewStopPassageId: preview?.selection.stopPassageId, previewChoiceSources });
  const nativeMechanics = Object.values(runtime.mechanics).sort((left, right) => left.key.localeCompare(right.key)).map(nativeMechanic);
  const upstreamVersions = Object.fromEntries(exact.upstreamArtifacts.map((item) => [item.artifactId, item.versionId]));
  const provisional: NativeGameBundle = {
    schemaId: NATIVE_GAME_BUNDLE_SCHEMA_ID,
    schemaVersion: NATIVE_GAME_BUNDLE_SCHEMA_VERSION,
    gameId: preview ? `preview_${stableFingerprint(exact.projectId)}` : exact.gameId,
    projectId: exact.projectId,
    source: {
      inputFingerprint: exact.sourceInputFingerprint,
      snapshotId: exact.snapshot.id,
      structureVersionId: exact.snapshot.structureVersionId,
    },
    bundleFingerprint: "0".repeat(32),
    runtimeFingerprint: compiledRuntimeFingerprint({ ...runtime, mechanics: Object.fromEntries(nativeMechanics.map((item) => [item.key, item])) }),
    compiler: {
      policyId: exact.compilerPolicy.id,
      policyVersion: exact.compilerPolicy.version,
      version: exact.compilerPolicy.compilerVersion,
    },
    runtimeContract: exact.runtimeContract,
    startPassageId: runtime.startPassageId,
    initialState: initializeRuntimeState(runtime),
    mechanics: nativeMechanics,
    passages: Object.values(runtime.passages).sort((left, right) => left.id.localeCompare(right.id)).map((passage) => {
      const authoring = passageById.get(passage.id)!;
      const draft = draftByPassage.get(passage.id)!;
      return {
        ...passage,
        ...(authoring.content.interactionMode ? { interactionMode: authoring.content.interactionMode } : {}),
        proseMarkdown: draft.proseMarkdown,
        presentation: { title: authoring.content.title },
        source: {
          passageVersionId: authoring.versionId,
          acceptedDraftVersionId: draft.selection.versionId,
        },
      };
    }),
    choices: Object.values(runtime.choices).sort((left, right) => left.id.localeCompare(right.id)).map((choice) => ({
      ...choice,
      text: choiceById.get(choice.id)!.content.label,
      source: { choiceVersionId: choiceById.get(choice.id)!.versionId },
    })),
    endings: Object.values(runtime.endings).sort((left, right) => left.id.localeCompare(right.id)),
    routeIds: [...runtime.routeIds],
    decisionIds: [...runtime.decisionIds],
    factIds: [...new Set(bible.canonFacts.map((fact) => fact.id))].sort(),
    ...(input.illustrations ? { illustratedPresentation: input.illustrations.presentation } : {}),
    ...(world ? { world } : {}),
    ...(preview ? { preview: {
      stopPassageId: preview.boundary.stopPassageId, suppressedChoices: preview.boundary.suppressedChoices,
      suppressedWorldCommands: preview.boundary.suppressedWorldCommands,
      ...(projection ? { playtest: { boundaryFingerprint: exact.sourceInputFingerprint, restrictions: projection.restrictions } } : {}),
    } } : {}),
    ...(exact.compilerPolicy.includeDebugProvenance ? {
      debug: {
        upstreamVersions,
        threadVersionIds: exact.threads.map((item) => item.versionId),
      },
    } : {}),
  };
  if (provisional.world) provisional.initialState.world = initialWorldState(provisional.world);
  provisional.bundleFingerprint = nativeBundleFingerprint(provisional);
  return validateNativeGameBundle(provisional, options);
}

export function assertResolvedNativeCompilationInput(
  resolved: ResolvedNativeCompilationInput,
  options: NativeCompilationValidationOptions = {},
): NativeCompilationInput {
  let exact: NativeCompilationInput;
  try {
    exact = assertNativeCompilationInput(resolved.input);
  } catch (error) {
    throw inputError("native_compilation_input_invalid", error);
  }
  try {
    if (exact.structure.versionId !== exact.snapshot.structureVersionId) {
      throw inputError("native_compilation_structure_lineage_invalid", "Structure version does not match the captured snapshot");
    }
    if (resolved.structure.versionId !== exact.structure.versionId) {
      throw inputError("native_compilation_structure_lineage_invalid", "Resolved structure version does not match the exact input");
    }
    validateExactContent(PassageStructureSchema, resolved.structure.content, exact.structure.contentFingerprint, "structure");
    validateEntities(exact.passages, resolved.passages, PassagePlanSchema, "passage");
    validateEntities(exact.choices, resolved.choices, ChoicePlanSchema, "choice");
    validateEntities(exact.threads, resolved.threads, NarrativeThreadSchema, "thread");
    validateUpstreamArtifacts(exact, resolved);
    validateAcceptedDrafts(exact, resolved);
    if (Boolean(exact.world) !== Boolean(resolved.world)) throw new Error("native_world_lineage_invalid");
    if (exact.world && resolved.world) {
      const world = resolved.world;
      if (exact.world.versionId !== world.versionId || stableFingerprint(WorldDefinitionSchema.parse(world.content)) !== exact.world.contentFingerprint
        || stableFingerprint(world.presentation === null ? null : NativeWorldSchema.parse(world.presentation)) !== exact.world.presentationFingerprint
        || Boolean(world.presentation) !== world.content.enabled) throw new Error("native_world_lineage_invalid");
      for (const l of [...world.content.locations, ...(world.content.progression?.events ?? []), ...(world.content.progression?.transitions ?? [])]) if (l.passage && !exact.passages.some((p) => p.entityId === l.passage!.passageId && p.versionId === l.passage!.versionId)) throw new Error("native_world_passage_stale");
      if (world.content.introduction) {
        const ref = world.content.introduction;
        const opening = resolved.passages.find(p => p.content.id === ref.passageId && p.versionId === ref.versionId);
        if (!opening || opening.content.id !== resolved.structure.content.startPassageId) throw new Error("world_introduction_stale_reload_and_review");
        if (opening.content.terminal || resolved.choices.some(choice => choice.content.destinationPassageId === ref.passageId))
          throw new Error("world_introduction_cannot_be_an_ending_or_choice_destination");
      }
      if (world.presentation) {
        // A preview compiles from its reviewed start, not necessarily the full game's start.
        const startPassageId = exact.preview?.selection.startPassageId ?? resolved.structure.content.startPassageId;
        const worldStart = worldStartPassageId(world.presentation);
        const allowedStartMismatch = worldStart !== startPassageId
          && options.historicalWorldStartMismatch?.worldStartPassageId === worldStart
          && options.historicalWorldStartMismatch.gameStartPassageId === startPassageId;
        if (worldStart !== startPassageId && !allowedStartMismatch) throw new Error("world_start_passage_must_match_game");
        const expectedLocations = world.content.locations.map(({ passage, mapImage, ...l }) => ({ ...l, passageId: passage?.passageId ?? null, mapImage: mapImage?.versionId ?? null }));
        if (stableFingerprint({ ...world.presentation, assets: [] }) !== stableFingerprint({ schemaId: "cyoa.native-world", schemaVersion: 1,
          startLocationId: world.content.startLocationId, initialMinutes: world.content.initialMinutes, waitMinutes: world.content.waitMinutes,
          ...(world.content.waitUntil ? { waitUntil: true as const } : {}),
          ...(world.content.introduction ? { introductionPassageId: world.content.introduction.passageId } : {}),
          ...(world.content.journal ? { journal: projectWorldJournal(world.content.journal, LongFormMechanicsPlanSchema.parse(resolved.upstreamArtifacts.find((a) => a.artifactId === "mechanics")!.content)) } : {}), locations: expectedLocations, connections: world.content.connections, actions: world.content.actions, assets: [], ...(world.content.economy ? { economy: projectWorldEconomy(world.content.economy, LongFormMechanicsPlanSchema.parse(resolved.upstreamArtifacts.find((a) => a.artifactId === "mechanics")!.content).relationships) } : {}), ...(world.content.progression ? { progression: projectWorldProgression(world.content.progression) } : {}), ...(world.content.people ? { people: projectWorldPeople(world.content.people) } : {}) })) throw new Error("native_world_projection_invalid");
      }
    }
    for (const { content: passage } of resolved.passages) {
      if (passage.interactionMode !== "world-location") continue;
      const world = resolved.world?.presentation;
      if (passage.terminal || !world?.locations.some(location => location.passageId === passage.id)
        || !passage.choiceIds.length && !worldHubHasExit(world, passage.id))
        throw new Error(`World location passage ${passage.id} requires a nonterminal location binding and a choice or World exit.`);
    }
    if (Boolean(exact.illustrations) !== Boolean(resolved.illustrations)) throw new Error("native_illustration_lineage_invalid");
    if (exact.illustrations && resolved.illustrations) {
      const refs = exact.illustrations.versions, versions = resolved.illustrations.versions;
      if (refs.length !== versions.length || new Set(refs.map((r) => r.versionId)).size !== refs.length
        || stableFingerprint(IllustratedPresentationSchema.parse(resolved.illustrations.presentation)) !== exact.illustrations.presentationFingerprint) throw new Error("native_illustration_lineage_invalid");
      for (const ref of refs) {
        const version = versions.find((v) => v.versionId === ref.versionId);
        if (!version || stableFingerprint(IllustratedSceneSchema.parse(version.content)) !== ref.contentFingerprint
          || !exact.passages.some((p) => p.entityId === version.content.passageId && p.versionId === version.content.passageVersionId)) throw new Error("native_scene_passage_stale_review_again");
      }
    }
    return exact;
  } catch (error) {
    if (error instanceof NativeCompilationInputError) throw error;
    throw inputError("native_compilation_resolved_input_invalid", error);
  }
}

const upstreamSchemas: Record<PlanningArtifactId, z.ZodTypeAny> = {
  brief: ProjectBriefSchema,
  "creative-direction": CreativeDirectionSchema,
  bible: LongFormStoryBibleSchema,
  routes: LongFormRoutePlanSchema,
  endings: LongFormEndingPlanSchema,
  mechanics: LongFormMechanicsPlanSchema,
};

function validateEntities<T extends { id: string }>(
  expected: NativeCompilationEntityReference[],
  resolved: Array<{ versionId: string; content: T }>,
  schema: z.ZodType<T>,
  kind: "passage" | "choice" | "thread",
): void {
  const expectedById = uniqueMap(expected, (item) => item.entityId, `exact ${kind} reference`);
  const resolvedById = uniqueMap(resolved, (item) => item.content.id, `resolved ${kind}`);
  if (expectedById.size !== resolvedById.size) {
    throw inputError(`native_compilation_${kind}_lineage_invalid`, `Resolved ${kind} collection is not an exact bijection`);
  }
  for (const [entityId, reference] of expectedById) {
    const item = resolvedById.get(entityId);
    if (!item || item.versionId !== reference.versionId) {
      throw inputError(`native_compilation_${kind}_lineage_invalid`, `Resolved ${kind} ${entityId} has the wrong or missing version`);
    }
    validateExactContent(schema, item.content, reference.contentFingerprint, `${kind} ${entityId}`);
  }
}

function validateUpstreamArtifacts(
  exact: NativeCompilationInput,
  resolved: ResolvedNativeCompilationInput,
): void {
  const expectedById = uniqueMap(exact.upstreamArtifacts, (item) => item.artifactId, "exact upstream artifact reference");
  const resolvedById = uniqueMap(resolved.upstreamArtifacts, (item) => item.artifactId, "resolved upstream artifact");
  const required: PlanningArtifactId[] = ["brief", "bible", "routes", "endings", "mechanics"];
  if (exact.snapshot.upstreamVersions["creative-direction"]) required.splice(1, 0, "creative-direction");
  if (expectedById.size !== required.length || resolvedById.size !== required.length) {
    throw inputError("native_compilation_upstream_lineage_invalid", "Resolved upstream artifacts are not the exact required set");
  }
  for (const artifactId of required) {
    const reference = expectedById.get(artifactId);
    const item = resolvedById.get(artifactId);
    if (!reference || !item
      || item.versionId !== reference.versionId
      || item.schemaVersion !== reference.schemaVersion
      || exact.snapshot.upstreamVersions[artifactId] !== reference.versionId) {
      throw inputError("native_compilation_upstream_lineage_invalid", `Resolved ${artifactId} does not match the exact input`);
    }
    validateExactContent(upstreamSchemas[artifactId], item.content, reference.contentFingerprint, artifactId);
  }
  if (Object.keys(exact.snapshot.upstreamVersions).length !== required.length) {
    throw inputError("native_compilation_upstream_lineage_invalid", "Snapshot upstream versions are not the exact required set");
  }
}

function validateAcceptedDrafts(
  exact: NativeCompilationInput,
  resolved: ResolvedNativeCompilationInput,
): void {
  const expectedByPassage = uniqueMap(exact.acceptedDrafts, (item) => item.passageId, "accepted draft selection");
  const resolvedByPassage = uniqueMap(resolved.acceptedDrafts, (item) => item.selection.passageId, "resolved accepted draft");
  const selected = exact.preview ? new Set(exact.preview.selection.passageIds) : null;
  const passageById = uniqueMap(exact.passages.filter(item => !selected || selected.has(item.entityId)), (item) => item.entityId, "exact passage reference");
  if (expectedByPassage.size !== resolvedByPassage.size || expectedByPassage.size !== passageById.size) {
    throw inputError("native_compilation_draft_lineage_invalid", "Resolved accepted drafts are not an exact passage bijection");
  }
  for (const [passageId, selection] of expectedByPassage) {
    const item = resolvedByPassage.get(passageId);
    const passage = passageById.get(passageId);
    if (!item || !passage
      || stableFingerprint(item.selection) !== stableFingerprint(selection)
      || selection.basedOnPassagePlanVersionId !== passage.versionId) {
      throw inputError("native_compilation_draft_lineage_invalid", `Resolved accepted draft for ${passageId} has invalid lineage`);
    }
    const proseBytes = new TextEncoder().encode(item.proseMarkdown).byteLength;
    if (proseBytes !== selection.proseBytes || stableFingerprint(item.proseMarkdown) !== selection.proseFingerprint) {
      throw inputError("native_compilation_draft_lineage_invalid", `Resolved accepted prose for ${passageId} does not match its exact selection`);
    }
  }
}

function validateExactContent<T>(
  schema: z.ZodType<T>,
  content: unknown,
  expectedFingerprint: string,
  label: string,
): void {
  const parsed = schema.safeParse(content);
  if (!parsed.success
    || stableFingerprint(parsed.data) !== stableFingerprint(content)
    || stableFingerprint(content) !== expectedFingerprint) {
    throw inputError("native_compilation_resolved_content_invalid", `Resolved ${label} does not match its exact immutable content`);
  }
}

function uniqueMap<T>(items: T[], key: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    if (result.has(id)) throw inputError("native_compilation_resolved_collection_invalid", `Duplicate ${label} ${id}`);
    result.set(id, item);
  }
  return result;
}

function resolvedArtifact<T>(input: ResolvedNativeCompilationInput, artifactId: PlanningArtifactId): T {
  const item = input.upstreamArtifacts.find((artifact) => artifact.artifactId === artifactId);
  if (!item) throw inputError("native_compilation_upstream_lineage_invalid", `Resolved ${artifactId} is missing`);
  return item.content as T;
}

function inputError(code: string, error: unknown): NativeCompilationInputError {
  const message = error instanceof Error ? error.message : String(error);
  return new NativeCompilationInputError(code, message);
}

function nativeMechanic(definition: RuntimeMechanicDefinition): NativeGameBundle["mechanics"][number] {
  if (definition.category === "stat") return {
    key: definition.key,
    category: "stat",
    valueType: "number",
    initial: definition.initial as number,
    ...(definition.minimum === undefined ? {} : { minimum: definition.minimum }),
    ...(definition.maximum === undefined ? {} : { maximum: definition.maximum }),
  };
  if (definition.category === "relationship") return {
    key: definition.key,
    category: "relationship",
    valueType: "number",
    initial: definition.initial as number,
    ...(definition.minimum === undefined ? {} : { minimum: definition.minimum }),
    ...(definition.maximum === undefined ? {} : { maximum: definition.maximum }),
    bands: (definition.bands ?? []).map(({ minimum, label }) => ({ minimum, label })),
  };
  if (definition.category === "flag") return {
    key: definition.key,
    category: "flag",
    valueType: "boolean",
    initial: definition.initial as boolean,
  };
  return {
    key: definition.key,
    category: "resource",
    valueType: "number",
    initial: definition.initial as number,
    ...(definition.minimum === undefined ? {} : { minimum: definition.minimum }),
    ...(definition.maximum === undefined ? {} : { maximum: definition.maximum }),
  };
}
