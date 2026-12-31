import { registerAuthoringSettings } from "./routes/authoring-settings.js";
import { AuthoringSettingsService } from "./services/authoring-settings-service.js";
import fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { type ArtworkStoragePilot, ArtifactRepository, AuthorMemoryRepository, ChangeSetRepository, CommandRepository, ConversationRepository, DraftingRepository, GenerationRepository, JobRepository, NarrativeReviewRepository, openDatabase, PassageDraftAcceptanceRepository, PassageDraftRepository, PassagePlanRepository, PassageProposalRepository, PortableProjectRepository, ProjectRepository, RepairApplicationRepository, SetupProposalRepository, RepairPlanRepository, RepairProposalGenerationRepository, RepairProposalRepository, WorkflowRepository } from "@story-to-cyoa/persistence";
import { createDefaultCredentialStore, EnvironmentCredentialStore, type CredentialStore, OpenRouterClient } from "@story-to-cyoa/openrouter";
import { JobRunner, type NarrativeReviewProvider, type PassageDraftingProvider, type PassagePlanningProvider, type RepairProposalProvider } from "@story-to-cyoa/pipeline";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerImportRoutes } from "./routes/import.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { registerAnalysisRoutes } from "./routes/analysis.js";
import { registerAdaptationRoutes } from "./routes/adaptation.js";
import { registerRouteGraphRoutes } from "./routes/routes.js";
import { registerPassageRoutes } from "./routes/passages.js";
import { registerConversationRoutes } from "./routes/conversation.js";
import { registerPlaytestRoutes } from "./routes/playtest.js";
import { registerExportRoutes } from "./routes/export.js";
import { registerQuickGenerateRoutes } from "./routes/quick-generate.js";
import { registerCommandRoutes } from "./routes/commands.js";
import { registerQuickDraftRoutes } from "./routes/quick-drafts.js";
import { GenerationDiagnosticStore } from "./services/generation-diagnostic-store.js";
import { createOfflineE2EClient } from "./services/fake-model-provider.js";
import { registerLongFormRoutes } from "./routes/long-form.js";
import { registerLongFormChatRoutes } from "./routes/long-form-chat.js";
import { LongFormProjectService } from "./services/long-form-project-service.js";
import { PassagePlanService } from "./services/passage-plan-service.js";
import { registerPassagePlanRoutes } from "./routes/passage-plan.js";
import { registerPassageGenerationRoutes } from "./routes/passage-generation.js";
import { PassageGenerationService } from "./services/passage-generation-service.js";
import { DeterministicPassagePlanningProvider } from "./services/passage-planning-provider.js";
import { OpenRouterPassagePlanningProvider } from "./services/openrouter-passage-planning-provider.js";
import { PassageProposalService } from "./services/passage-proposal-service.js";
import { registerPassageProposalRoutes } from "./routes/passage-proposals.js";
import { PassageDraftService } from "./services/passage-draft-service.js";
import { PassageDraftingService } from "./services/passage-drafting-service.js";
import { DeterministicPassageDraftingProvider } from "./services/passage-drafting-provider.js";
import { OpenRouterPassageDraftingProvider } from "./services/openrouter-passage-drafting-provider.js";
import { registerPassageDraftRoutes } from "./routes/passage-drafts.js";
import { registerPassageDraftingRoutes } from "./routes/passage-drafting.js";
import { SimulationService } from "./services/simulation-service.js";
import { registerSimulationRoutes } from "./routes/simulation.js";
import { PlaytestService } from "./services/playtest-service.js";
import { registerPlaytestingRoutes } from "./routes/playtesting.js";
import { NarrativeReviewService } from "./services/narrative-review-service.js";
import { DeterministicNarrativeReviewProvider } from "./services/narrative-review-provider.js";
import { OpenRouterNarrativeReviewProvider } from "./services/openrouter-narrative-review-provider.js";
import { registerNarrativeReviewRoutes } from "./routes/narrative-review.js";
import { RepairPlanningService } from "./services/repair-planning-service.js";
import { registerRepairPlanningRoutes } from "./routes/repair-planning.js";
import { RepairProposalService } from "./services/repair-proposal-service.js";
import { DeterministicRepairProposalProvider } from "./services/repair-proposal-provider.js";
import { OpenRouterRepairProposalProvider } from "./services/openrouter-repair-proposal-provider.js";
import { registerRepairProposalRoutes } from "./routes/repair-proposals.js";
import { RepairApplicationService } from "./services/repair-application-service.js";
import { registerRepairApplicationRoutes } from "./routes/repair-applications.js";
import { NativeCompilationService } from "./services/native-compilation-service.js";
import { registerNativeCompilationRoutes } from "./routes/native-compilation.js";
import { PublicationExportService } from "./services/publication-export-service.js";
import { registerPublicationExportRoutes } from "./routes/publication-exports.js";
import { registerDeferredPublicationPilot } from "./routes/deferred-publication.js";
import { RecoveryService } from "./services/recovery-service.js";
import { V3RecoveryService } from "./services/recovery/v3-service.js";
import { V3RecoveryWorkers } from "./services/recovery/v3-workers.js";
import { connectionSignal, registerRecoveryRoutes } from "./routes/recovery.js";
import { registerProjectHealthRoutes } from "./routes/project-health.js";
import { ProjectHealthService } from "./services/project-health-service.js";
import { registerAuthorMemoryRoutes } from "./routes/author-memory.js";
import { ProjectSetupService } from "./services/project-setup-service.js";
import { registerProjectSetupRoutes } from "./routes/project-setup.js";
import { SourceAnalysisService } from "./services/source-analysis-service.js";
import { DeterministicSourceAnalysisProvider, OpenRouterSourceAnalysisProvider } from "./services/source-analysis-provider.js";
import { registerSourceAnalysisRoutes } from "./routes/source-analysis.js";
import type { SourceAnalysisProvider } from "@story-to-cyoa/pipeline";
import { AdaptationIntentService } from "./services/adaptation-intent-service.js";
import { DeterministicAdaptationIntentProvider, OpenRouterAdaptationIntentProvider, type AdaptationIntentProvider } from "./services/adaptation-intent-provider.js";
import { registerAdaptationIntentRoutes } from "./routes/adaptation-intent.js";
import { FoundationBootstrapService } from "./services/foundation-bootstrap-service.js";
import { DeterministicFoundationBootstrapProvider, OpenRouterFoundationBootstrapProvider, type FoundationBootstrapProvider } from "./services/foundation-bootstrap-provider.js";
import { registerFoundationBootstrapRoutes } from "./routes/foundation-bootstrap.js";
import { ConversationalEditService } from "./services/conversational-edit-service.js";
import { OfflineEditProvider, OpenRouterEditProvider } from "./services/conversational-edit-provider.js";
import type { EditProvider } from "./services/conversational-edit-contract.js";
import { registerConversationalEditRoutes } from "./routes/conversational-edit.js";
import { registerConnectedEditing } from "./routes/connected-editing.js";
import { ConnectedEditService } from "./services/connected-edit-service.js";
import { ConnectedGameService } from "./services/connected-game-service.js";
import { AssetLibraryService } from "./services/asset-library-service.js";
import { registerAssetLibrary } from "./routes/asset-library.js";
import { registerIllustratedScenes } from "./routes/illustrated-scenes.js";
import { validateConnectedEditingConfig, type ConnectedEditingConfig } from "./config.js";

export interface BuildAppOptions {
  databasePath?: string;
  artworkStoragePilot?: ArtworkStoragePilot;
  deferredPublicationPilot?: true;
  maxImportBytes?: number;
  maxPortableProjectBytes?: number;
  maxProjectBackupBytes?: number;
  credentials?: CredentialStore;
  openRouterClient?: OpenRouterClient;
  passagePlanningProvider?: PassagePlanningProvider;
  passageDraftingProvider?: PassageDraftingProvider;
  narrativeReviewProvider?: NarrativeReviewProvider;
  repairProposalProvider?: RepairProposalProvider;
  sourceAnalysisProvider?: SourceAnalysisProvider;
  adaptationIntentProvider?: AdaptationIntentProvider;
  foundationBootstrapProvider?: FoundationBootstrapProvider;
  conversationalEditProvider?: EditProvider;
  connectedEditing?: ConnectedEditingConfig;
  assetStagingDirectory?: string;
}

const webDistPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../web/dist",
);

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const connectedConfig = options.connectedEditing && validateConnectedEditingConfig(options.connectedEditing);
  const app = fastify({ logger: false });
  if (options.deferredPublicationPilot && !options.artworkStoragePilot) throw new Error("deferred_publication_requires_disposable_pilot");
  if (options.artworkStoragePilot && options.databasePath) throw new Error("image_binary_pilot_database_override");
  const database = options.artworkStoragePilot?.open() ?? openDatabase(options.databasePath ?? ":memory:");
  const assetLibrary = new AssetLibraryService(database, options.assetStagingDirectory);
  const projects = new ProjectRepository(database);
  const commands = new CommandRepository(database);
  const artifacts = new ArtifactRepository(database);
  const workflow = new WorkflowRepository(database);
  const conversations = new ConversationRepository(database);
  const authorMemory = new AuthorMemoryRepository(database);
  const changeSets = new ChangeSetRepository(database);
  const passageDrafts = new PassageDraftRepository(database);
  const passageDraftAcceptance = new PassageDraftAcceptanceRepository(database, passageDrafts);
  const passagePlans = new PassagePlanRepository(
    database,
    (mutation) => passageDrafts.handlePassagePlanMutationInTransaction(mutation),
  );
  const generations = new GenerationRepository(database);
  const drafting = new DraftingRepository(database);
  const narrativeReviews = new NarrativeReviewRepository(database);
  const repairPlans = new RepairPlanRepository(database);
  const repairProposalGenerations = new RepairProposalGenerationRepository(database);
  const repairProposals = new RepairProposalRepository(database);
  const repairApplications = new RepairApplicationRepository(database);
  const passageProposals = new PassageProposalRepository(database);
  const longFormProjects = new LongFormProjectService(
    projects, artifacts, workflow, changeSets, passagePlans, passageDrafts,
  );
  const passagePlanService = new PassagePlanService(projects, artifacts, workflow, passagePlans);
  const passageDraftService = new PassageDraftService(
    database, projects, workflow, passagePlans, passageDrafts, passageDraftAcceptance,
  );
  const simulationService = new SimulationService(
    projects, artifacts, workflow, passagePlans, passageDrafts,
  );
  const nativeCompilationService = new NativeCompilationService(
    projects, artifacts, workflow, passagePlans, passageDrafts,
  );
  const portableProjects = new PortableProjectRepository(database);
  const publicationExportService = new PublicationExportService(portableProjects, nativeCompilationService);
  const recoveryService = new RecoveryService(database, portableProjects, publicationExportService, {
    applicationVersion: process.env.npm_package_version ?? null,
  });
  const streamingRecovery = options.artworkStoragePilot ? new V3RecoveryService(database) : undefined;
  const recoveryWorkers = options.artworkStoragePilot && streamingRecovery
    ? new V3RecoveryWorkers(options.artworkStoragePilot.directory, database, streamingRecovery) : undefined;
  if (recoveryWorkers) app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/") || !["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
    if (!await recoveryWorkers.waitForAuthoring(connectionSignal(reply))) {
      return reply.code(503).header("retry-after", "1").send({
        code: "recovery_v3_writer_busy", error: "Recovery is publishing a project. Retry this edit when it finishes.",
      });
    }
  });
  const projectHealthService = new ProjectHealthService(database, projects, options.databasePath ?? ":memory:");
  const playtestService = new PlaytestService(projects, artifacts, simulationService);
  const useOfflineE2EProvider = process.env.NODE_ENV === "test"
    && process.env.E2E_FAKE_MODEL_PROVIDER === "1";
  const credentials = options.credentials
    ?? (useOfflineE2EProvider
      ? new EnvironmentCredentialStore({ environment: {} })
      : createDefaultCredentialStore());
  const openRouter = options.openRouterClient
    ?? (useOfflineE2EProvider
      ? createOfflineE2EClient()
      : new OpenRouterClient({ credentialStore: credentials }));
  const offlinePassageProvider = options.passagePlanningProvider ?? new DeterministicPassagePlanningProvider({
    delayMs: process.env.E2E_PASSAGE_PLANNING_DELAY_MS
      ? Number(process.env.E2E_PASSAGE_PLANNING_DELAY_MS) : undefined,
    failFirstRequest: process.env.E2E_PASSAGE_PLANNING_FAIL_FIRST === "1",
    malformedFirstSuccessfulRequest: process.env.E2E_PASSAGE_PLANNING_MALFORMED === "1",
  });
  const passageGenerationService = new PassageGenerationService(
    projects, artifacts, workflow, passagePlans, generations,
    [offlinePassageProvider, new OpenRouterPassagePlanningProvider(openRouter)],
  );
  const offlineDraftingProvider = options.passageDraftingProvider ?? new DeterministicPassageDraftingProvider({
    delayMs: process.env.E2E_PASSAGE_DRAFTING_DELAY_MS
      ? Number(process.env.E2E_PASSAGE_DRAFTING_DELAY_MS) : undefined,
    failFirstRequest: process.env.E2E_PASSAGE_DRAFTING_FAIL_FIRST === "1",
    malformedFirstSuccessfulRequest: process.env.E2E_PASSAGE_DRAFTING_MALFORMED === "1",
  });
  const passageDraftingService = new PassageDraftingService(
    projects,
    artifacts,
    workflow,
    passagePlans,
    passageDrafts,
    drafting,
    [offlineDraftingProvider, new OpenRouterPassageDraftingProvider(openRouter)],
  );
  const offlineNarrativeReviewProvider = options.narrativeReviewProvider ?? new DeterministicNarrativeReviewProvider({
    delayMs: process.env.E2E_NARRATIVE_REVIEW_DELAY_MS ? Number(process.env.E2E_NARRATIVE_REVIEW_DELAY_MS) : undefined,
    malformedFirst: process.env.E2E_NARRATIVE_REVIEW_MALFORMED === "1",
  });
  const narrativeReviewService = new NarrativeReviewService(
    projects, artifacts, workflow, passagePlans, passageDrafts, narrativeReviews,
    simulationService, playtestService,
    [offlineNarrativeReviewProvider, new OpenRouterNarrativeReviewProvider(openRouter)],
  );
  const passageProposalService = new PassageProposalService(
    database, projects, passagePlans, generations, passageProposals, passagePlanService,
  );
  const repairPlanningService = new RepairPlanningService(
    projects, artifacts, workflow, passagePlans, passageDrafts, narrativeReviews,
    repairPlans, simulationService, playtestService,
  );
  const offlineRepairProposalProvider = options.repairProposalProvider ?? new DeterministicRepairProposalProvider({
    delayMs: process.env.E2E_REPAIR_PROPOSAL_DELAY_MS ? Number(process.env.E2E_REPAIR_PROPOSAL_DELAY_MS) : undefined,
    failFirst: process.env.E2E_REPAIR_PROPOSAL_FAIL_FIRST === "1",
    malformedFirst: process.env.E2E_REPAIR_PROPOSAL_MALFORMED === "1",
  });
  const repairProposalService = new RepairProposalService(
    projects, artifacts, workflow, passagePlans, passageDrafts, repairPlanningService,
    repairProposalGenerations, repairProposals,
    [offlineRepairProposalProvider, new OpenRouterRepairProposalProvider(openRouter)],
  );
  const repairApplicationService = new RepairApplicationService(
    database, projects, artifacts, workflow, passagePlans, passageDrafts,
    repairPlanningService, repairProposals, repairApplications,
  );
  const projectSetupService = new ProjectSetupService(
    database, artifacts, workflow, conversations, authorMemory, new SetupProposalRepository(database),
    longFormProjects, passagePlans, openRouter,
  );
  const diagnostics = new GenerationDiagnosticStore();
  const sourceAnalysisService = new SourceAnalysisService(database, projects, artifacts, workflow,
    [options.sourceAnalysisProvider ?? new DeterministicSourceAnalysisProvider({
      delayMs: process.env.E2E_SOURCE_ANALYSIS_DELAY_MS ? Number(process.env.E2E_SOURCE_ANALYSIS_DELAY_MS) : undefined,
      failFirst: process.env.E2E_SOURCE_ANALYSIS_FAIL_FIRST === "1", malformedFirst: process.env.E2E_SOURCE_ANALYSIS_MALFORMED === "1",
    }), new OpenRouterSourceAnalysisProvider(openRouter)]);
  const runner = new JobRunner(new JobRepository(database));
  const foundationBootstrapService = new FoundationBootstrapService(database,
    [options.foundationBootstrapProvider ?? new DeterministicFoundationBootstrapProvider(), new OpenRouterFoundationBootstrapProvider(openRouter)], longFormProjects);
  const conversationalEdits = new ConversationalEditService(database, longFormProjects, [options.conversationalEditProvider ?? new OfflineEditProvider(), new OpenRouterEditProvider(openRouter)]);
  void app.register(fastifyMultipart, {
    limits: { files: 1 },
  });
  app.addHook("onClose", async () => {
    conversationalEdits.shutdown();
    await foundationBootstrapService.shutdown();
    await sourceAnalysisService.shutdown();
    await passageDraftingService.shutdown();
    await narrativeReviewService.shutdown();
    await repairProposalService.shutdown();
    await passageGenerationService.shutdown();
    await recoveryWorkers?.close();
    database.close();
  });

  app.get("/api/health", async () => ({
    ok: true,
    service: "story-to-cyoa",
  }));

  registerProjectRoutes(app, projects, artifacts, longFormProjects, streamingRecovery, recoveryWorkers);
  registerLongFormRoutes(app, projects, artifacts, workflow, longFormProjects);
  registerLongFormChatRoutes(app, openRouter, projects, artifacts, conversations, authorMemory, changeSets, longFormProjects);
  registerConversationalEditRoutes(app, conversationalEdits);
  if (connectedConfig) registerConnectedEditing(app, new ConnectedEditService(database, conversationalEdits, connectedConfig.projectIds, longFormProjects, connectedConfig.allowProjectCreation,
    new ConnectedGameService(database, conversationalEdits, passagePlanService, passageDraftService, simulationService, nativeCompilationService, passageDraftingService), assetLibrary), connectedConfig,
    (projectId, buildVersionId) => publicationExportService.exportPreviewStandalone(projectId, buildVersionId));
  registerAssetLibrary(app, assetLibrary);
  registerIllustratedScenes(app, (projectId) => new ConnectedEditService(database, conversationalEdits, [projectId], longFormProjects, false,
    new ConnectedGameService(database, conversationalEdits, passagePlanService, passageDraftService, simulationService, nativeCompilationService, passageDraftingService), assetLibrary));
  registerAuthorMemoryRoutes(app, projects, authorMemory);
  registerProjectSetupRoutes(app, projectSetupService);
  registerSourceAnalysisRoutes(app, sourceAnalysisService);
  registerFoundationBootstrapRoutes(app, foundationBootstrapService);
  const adaptationIntentService = new AdaptationIntentService(database, artifacts, workflow,
    [options.adaptationIntentProvider ?? new DeterministicAdaptationIntentProvider(), new OpenRouterAdaptationIntentProvider(openRouter)]);
  registerAdaptationIntentRoutes(app, adaptationIntentService);
  app.addHook("onClose", async () => adaptationIntentService.close());
  registerPassagePlanRoutes(app, passagePlanService);
  registerPassageGenerationRoutes(app, passageGenerationService);
  registerPassageProposalRoutes(app, passageProposalService);
  registerPassageDraftRoutes(app, passageDraftService);
  registerPassageDraftingRoutes(app, passageDraftingService);
  registerSimulationRoutes(app, simulationService);
  registerNativeCompilationRoutes(app, nativeCompilationService);
  registerPublicationExportRoutes(app, publicationExportService, options.maxPortableProjectBytes);
  if (options.deferredPublicationPilot && options.artworkStoragePilot)
    registerDeferredPublicationPilot(app, options.artworkStoragePilot, database, nativeCompilationService);
  registerRecoveryRoutes(app, recoveryService, options.maxProjectBackupBytes, streamingRecovery, recoveryWorkers);
  registerProjectHealthRoutes(app, projectHealthService);
  registerPlaytestingRoutes(app, playtestService);
  registerNarrativeReviewRoutes(app, narrativeReviewService);
  registerRepairPlanningRoutes(app, repairPlanningService);
  registerRepairProposalRoutes(app, repairProposalService);
  registerRepairApplicationRoutes(app, repairApplicationService);
  registerAuthoringSettings(app, new AuthoringSettingsService(database));
  registerQuickDraftRoutes(app, projects);
  registerCommandRoutes(app, projects, commands);
  registerImportRoutes(app, projects, artifacts, options.maxImportBytes ?? 25 * 1024 * 1024, workflow);
  void registerSettingsRoutes(app, { credentials, client: openRouter });
  registerJobRoutes(app, runner);
  registerAnalysisRoutes(app, projects, artifacts, runner);
  registerAdaptationRoutes(app, artifacts);
  registerRouteGraphRoutes(app, artifacts);
  registerPassageRoutes(app, artifacts);
  registerConversationRoutes(app, artifacts);
  registerPlaytestRoutes(app, projects, artifacts);
  registerExportRoutes(app, projects, artifacts);
  registerQuickGenerateRoutes(app, openRouter, projects, commands, artifacts, diagnostics);

  if (existsSync(webDistPath)) {
    void app.register(fastifyStatic, {
      root: webDistPath,
      index: ["index.html"],
    });
  }

  return app;
}
