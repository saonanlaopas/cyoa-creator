import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import { ConnectedEditInputs, boundedConnectedResult, type ConnectedEditService, type ConnectedEditTool } from "../services/connected-edit-service.js";
import type { ConnectedEditingConfig } from "../config.js";
import { CONNECTED_AUTHORING_INSTRUCTIONS } from "../services/connected-authoring-instructions.js";

const descriptions: Record<ConnectedEditTool, string> = {
  read_authoring_settings: "Read exact retained Fiction Craft settings and custom instructions. Legacy absent settings remain off. No mutation or provider call.",
  review_authoring_settings: "Preview enabling/disabling the pinned Fiction Craft edition. Custom instructions and project direction remain editable and unchanged; content approvals are separate. Present exact creative batch for consent.",
  apply_authoring_settings: "Apply only the author-approved exact settings review with stale protection and retry UUID. Does not approve content or call a provider.",
  read_authoring_context: "Read a bounded immutable authoring context, exact guide state/edition/text, custom instructions and approved project direction. Scene scope requires passageId; planning requires artifactId; draft (the default) requires passageId and request. Draft reports optional neighboring prose omitted for size and fails on oversized required context without truncation. Required before submit_draft v2; bind its fingerprint. No writes or provider calls.",
  inspect_world_journal: "Read currently visible canonical stats/relationships, discovered places, completed-event records, revealed authored entries and objectives from supplied state against the fresh current world. No hidden titles, future schedules, time advance, discovery, save mutation or provider call. Character/journal authoring shares read_world/review_world/apply_world with version-bound consent and retry-safe receipts.",
  inspect_world_economy: "Inspect held items, currency, local shop stock and currently actionable gifts/consumables against a supplied state and fresh current world. Read-only; no time advance, purchase, save mutation or provider call. Inventory/shop authoring uses shared read_world/review_world/apply_world with exact review, consent and retry-safe receipts.",
  inspect_world_presence: "Inspect currently present people and discovered encounters against a supplied state and fresh current world. Read-only; no future timetable, time advance, save mutation or provider call. World review/apply supports versioned recurring schedules, story overrides and explicit event priorities; unresolved mandatory conflicts are rejected.",
  preview_chapter_transition: "Preview an explicit authored chapter transition against a supplied runtime state and the current reviewed world. Read-only: names known lost opportunities, expired/carried milestones and a state-bound fingerprint. Does not advance time, mutate a save, compile or publish. Limited known-opportunity analysis is not exhaustive.",
  read_world: "Read the durable location/time definition and current version. No gameplay mutation, provider call or transcript required. Maps bind exact approved image versions; passages bind exact plan versions. Includes canonical relationship options for inventory rules; review binds their mechanics version.",
  review_world: "Review a complete authored location/time definition against the current world and passage structure. Includes hierarchy, approved maps, percentage markers, directed travel durations, daily opening hours, local actions and waiting. Ask for separate author approval of this exact fingerprint. Includes optional versioned chapters, named milestones, event prerequisites/repeat rules and explicit transition carry/expiry policies. Contradictions are rejected and bounded potential-trap warnings are reported without exhaustive guarantees. Includes optional weekly character schedules, condition-driven story overrides, event priorities and required encounters. Includes versioned item quantities, integer currency, finite shop stock/hours, purchases, gifts, consumable rules and atomic event transactions; item/relationship predicates use canonical relationship bounds. Includes optional canonical stat/relationship visibility, location reveals, authored journal entries and objective triggers. No crafting, equipment, combat or generation.",
  apply_world: "After explicit author approval, atomically store the exact reviewed world with retry-safe UUID and stale-base checks. No implicit compilation or publication. Disable by reviewing a cleared definition; historical worlds/builds remain immutable.",
  read_scene: "Read the current scene, exact passage binding and staleness. Text layout clears artwork. Asset references must name exact approved versions; expressions and dialogue are authored presentation, not gameplay or prose approval.",
  review_scene: "Review one authored scene against its previous version and exact current passage. Assign only approved image versions: an optional background, up to three positioned portraits with explicit expressions, and optional speaker dialogue. For a full-scene illustration, set layout to illustrated and use the background field with portraits: []. It uses the same contained stage. No generation. Ask the author to approve the returned exact fingerprint separately before apply_scene.",
  apply_scene: "After explicit author approval, apply the exact reviewed scene/fingerprint atomically with a retry-safe operation UUID. Does not approve prose, change choices or publish. Stale passage/scene bases require a new review. Historical approved assets remain pinned until explicitly reassigned.",
  read_scene_defaults: "Read versioned authoring-only location background and character/expression portrait defaults, pinned asset versions, and missing bindings. Find canonical IDs with list_asset_bindings. Defaults never change existing scenes.",
  review_scene_default: "Review setting or clearing one default slot. Set an exact approved image version with a matching designation; use image:null to clear, including stale slots. No scene changes.",
  apply_scene_default: "Apply only the exact reviewed default change after explicit consent. Supply the review fingerprint and retry-safe UUID. No scene assignment or artwork approval.",
  review_scene_batch: "Review up to six explicitly selected passages. Choose location and/or canonical character, expression and position for each; no inference from prose. Existing occupied slots are preserved unless explicitly selected for replacement. Resolve or deselect all unresolved rows and review again before asking for consent.",
  apply_scene_batch: "Apply only the exact approved ready batch using its original selection, fingerprint and retry-safe UUID. All changed passages commit together; stale reviews write nothing. No prose approval, image approval, compilation or publication.",
  list_assets: "List compact project image summaries and designations, 25 per page, and total retained artwork capacity (independent of filters). Pass nextCursor as cursor with the same project, search and filters. Restart from page one if it goes stale. Use approvedOnly for current approved versions. Combine text search with exact status, role, characterId, locationId, expressionKey and stateKey filters. Read exact version metadata with read_asset.",
  list_asset_bindings: "Find canonical current Story Bible characters or World locations by name or ID, 50 per page, for optional image designations. Read-only; no scene or map assignment.",
  read_asset: "Read exact image-asset metadata/provenance, image URLs, retained approved version and paginated immutable history. Read-only; assign an approved image to a passage separately with review_scene and apply_scene. No generation.",
  asset_usage: "Inspect exact library version references and current scene, map and default pins. Pass versionId to filter assignments to one exact historical version.",
  list_staged_assets: "List bounded regular image filenames/digests only in the explicitly configured staging directory. No arbitrary paths, URLs or filesystem access. Disabled unless configured.",
  inspect_staged_asset_capacity: "Check one listed image by exact basename and source digest. Read-only: returns normalized full image and thumbnail bytes, deduplicated additional bytes, retained limit, available bytes and any shortfall. The disposable binary pilot includes original bytes and outstanding reservations. Import rechecks capacity; successful inspection is not authorization, review or approval.",
  import_staged_asset: "approved: true authorizes this action only. Import one listed PNG/JPEG/WebP by basename and exact source digest as an unapproved candidate. For content approval, use review_asset then approve_asset separately. No symlinks or paths. Bind replacements to assetId/expectedVersionId; retain approved history. Zero provider calls; identical UUID retry survives file removal.",
  revise_asset: "approved: true authorizes this action only. Create an unapproved metadata candidate at an exact asset head without replacing the retained approval. Review and approve the new candidate separately. Use a retry-safe UUID.",
  review_asset: "Inspect an exact current candidate beside the retained approved version, metadata, provenance, license findings and usage before asking for approval. Returns a locally computed review fingerprint.",
  approve_asset: "approved: true confirms explicit content approval of the exact current image/metadata candidate and review_asset fingerprint. Separate from authorization to upload, import or revise. Retry identical UUID/arguments; stale heads require new review.",
  reject_asset: "approved: true authorizes this rejection action only, not content approval. Reject the exact reviewed current candidate using its review fingerprint and a retry-safe UUID. Preserves all immutable files and any earlier approved version.",
  game_state: "Read exact game head, plan approval state and paginated passage/choice/thread metadata with draft IDs. No transcript required. Use read_game_record for bounded exact content.",
  read_game_record: "Read one exact structure/entity/draft version and current head. Omit versionId for current; supply it for saved candidate prose before acceptance. No generation or mutation.",
  initialize_game_plan: "Create Creator's default passage-plan skeleton once from current approved foundations, with exact game head and author consent. Revise using prepare_edit/submit_edit/review_edit/apply_edit; this does not approve the plan or write prose.",
  review_game_plan: "Validate the current passage graph using Creator's shared validator. Inspect findings and exact records before authorizing the returned fingerprint/head. Findings beyond 50 are counted, never silently omitted.",
  approve_game_plan: "Only after author approval, create and approve an exact snapshot of the reviewed current graph. Requires exact head/fingerprint, approved=true, no hard validation errors and current foundation approvals. Use the same operation UUID for identical retries.",
  submit_draft: "Submit externally authored prose as an immutable candidate only, bound to exact passage version/game head and an author request. Never overwrites accepted/locked prose and makes zero provider calls. Review the candidate and acceptance diff separately. Retry identical operation UUID/arguments.",
  review_drafts: "Read exact candidate/previous-accepted text and dependency-safe acceptance preview for 1-12 selected passages. Narrow the batch if response size is exceeded. Present the diff, issues and downstream staleness to the author.",
  accept_drafts: "Accept only the explicitly author-approved candidate selection and exact acceptance fingerprint. Shared Creator acceptance guards stale bases, neighbors and locks, preserving old versions. No automatic unlock or review/lock lifecycle promotion. Retry identical UUID/arguments.",
  publication_readiness: "Inspect current shared compiler readiness, blockers, warnings and counts without generating prose or compiling. Approve the exact fingerprint/head separately to compile. Omitted diagnostic counts remain explicit.",
  compile_game: "After explicit author approval, compile the exact current publication-ready game through Creator's native compiler, capturing immutable input/build versions. No silent staleness override. Use identical operation UUID/arguments for retry.",
  review_preview: "Read-only review of a partial playtest. Select passageIds, startPassageId and a non-ending stopPassageId. Requires current accepted prose throughout the slice. Default mode faithful-slice requires strict closure. Opt into bounded-playtest for an enabled World and give exact exclusions by kind, id and disabled/hidden presentation. Show the author the exact stop, suppressions, exclusions (including hidden details), projected omissions and blockers before asking for consent. Not publication readiness.",
  compile_preview: "After explicit author approval, compile only the exact reviewed partial preview using the same selection and current review/head fingerprints. The stop shows accepted prose, then prevents all further choice and World actions; it is not an authored ending. No publication or prose acceptance. Retry identical operation UUID and arguments.",
  export_preview: "Return an authenticated same-server download path for an exact partial preview build. Fetch it with the same local MCP authorization (never put the token in the URL). The native standalone HTML plays offline; it is not a full publication.",
  simulate_game: "Run a deterministic authored choice-ID path against an exact approved current plan, with optional expected ending. Stores reproducible input/trace, never provider narration. Inspect with read_simulation and revise through proposals. Requires consent and exact game head; retry identical UUID/arguments.",
  read_simulation: "Read and verify a stored deterministic simulation trace, paginated 50 steps, including actual result and final state. No claims of exhaustive correctness.",
  export_game: "Prepare a download link for one exact native build as standalone HTML, offline Compact ZIP, hosted static ZIP or text-only manuscript Markdown. For Compact ZIP, extract all files and open index.html. Illustrated scenes require native HTML/ZIP; incompatible Markdown is rejected. Fetch the returned same-server path to render/download through Creator's existing export service; this tool returns no file bytes and writes no file. Historical content requires allowHistorical=true. Creator uses current player configuration. Published games require no AI service.",
  list_projects: "List only configured Long-form projects and explicitly enabled empty creation slots. No provider generation, arbitrary filesystem, SQL or HTTP tools are exposed.",
  create_project: "Create an original-premise Long-form project only in a configured empty UUID slot, with creation enabled by the server and approved=true from the author. Creates default brief/Creative Direction drafts, not approved content. Retry identical arguments with the same operation UUID.",
  initialize_foundation: "Create a missing bible/routes/endings/mechanics default draft through Creator's service after its prerequisites are approved. Requires the exact project head and author approval. Inspect its schema-shaped content with read_foundation, then propose real content with prepare_edit/submit_edit. Never replaces existing work.",
  read_foundation: "Read a current foundation artifact or stable-ID section, bounded to 64KB. Use section:<field> or an entity ID to narrow a large artifact. Returns exact version, staleness, content and project head; no provider call.",
  review_foundation_approval: "Review an exact fresh current artifact version, shared canonical validation and approval prerequisites. Show content/findings to the author before requesting approval. Applying a proposal does not approve it. Large results require browser review.",
  approve_foundation: "Only after explicit author approval, approve the exact reviewed artifact version and fingerprint with approved=true. Uses Creator's prerequisite/validation service, never approves historical or stale versions. Approval is separate from Apply, generation and publication. Retry identical operation UUID/arguments after a lost response.",
  project_state: "Read current project version fingerprint and approval/draft state before preparing an edit.",
  list_edit_targets: "Discover editable stable target keys and exact versions; 50 records per page. Foundation collections authorize add-item. Find create:passage-plan:<kind> for bounded entity creation and collection:sequence:<id>:passageIds for append-only sequence linking. Descriptors do not include existing collection contents. Existing records use ordinary narrow keys.",
  list_edits: "Discover saved proposal IDs and statuses, 50 metadata-only records per page. Resume without the original assistant chat, then get_edit or review_edit for exact details.",
  prepare_edit: "Capture bounded context for exact target versions and project head, including pinned instructions. Collection targets include versioned item schemas/counts, not entire arrays. Keep context limits and full required instructions; narrow/split rather than omit. Supply a new UUID operationId; retry identical arguments after a lost response. Stores the author request, but changes no canonical content.",
  submit_edit: "Submit assistant-authored groups for the captured plan/fingerprint, without a provider call. Use add-item only in the prepared collection. Use add-entity with matching entityKind and a full item on create:passage-plan:<kind> (or a fitting legacy passage-structure:root). Link a new bounded passage with append-passage and passageId on collection:sequence:<id>:passageIds in the same dependency-safe batch. Use $new:<logical-key> for new IDs, including schema-defined child IDs and new choice effects. On existing choices append effects via add-item with collection effects, not set-fields. Generated references require producer groups. Changes remain proposals until reviewed and explicitly approved.",
  get_edit: "Read a saved proposal and its status, including truthful connected-assistant provenance. Recover after reconnect without relying on the original chat.",
  review_edit: "Review the exact selected group diff, validation, dependencies and staleness. For sequence appends, use draftImpactOffset to page impacts; every page has the same complete review fingerprint. Show the author the changes before Apply. A stale base requires a fresh project_state/prepare_edit and a new proposal, never overwrite.",
  apply_edit: "Apply only the author's explicitly approved batch using the exact review fingerprint/groupIds and approved=true. Draft creation is NOT artifact approval or publication. Retry the same UUID and arguments after a lost response; changed arguments require a new UUID.",
  reject_edit: "Reject a saved pending proposal; changes no canonical content. Use a retry-safe UUID.",
};
const reads = new Set<ConnectedEditTool>(["read_authoring_settings", "review_authoring_settings", "read_authoring_context", "list_projects", "project_state", "list_edit_targets", "list_edits", "get_edit", "review_edit", "read_foundation", "review_foundation_approval"]);
for (const name of ["game_state", "read_game_record", "review_game_plan", "review_drafts", "publication_readiness", "read_simulation", "export_game", "review_preview", "export_preview"] as const) reads.add(name);
for (const name of ["list_assets", "list_asset_bindings", "read_asset", "asset_usage", "list_staged_assets", "inspect_staged_asset_capacity", "review_asset"] as const) reads.add(name);
for (const name of ["read_scene", "review_scene", "read_scene_defaults", "review_scene_default", "review_scene_batch"] as const) reads.add(name);
for (const name of ["read_world", "review_world", "inspect_world_economy", "inspect_world_journal", "preview_chapter_transition", "inspect_world_presence"] as const) reads.add(name);

const assetConsentKinds: Partial<Record<ConnectedEditTool, "action-authorization" | "content-approval">> = {
  import_staged_asset: "action-authorization",
  revise_asset: "action-authorization",
  reject_asset: "action-authorization",
  approve_asset: "content-approval",
};

const toolCatalogue = (Object.keys(ConnectedEditInputs) as ConnectedEditTool[]).map(name => ({
  name,
  description: descriptions[name],
  inputSchema: {
    ...zodToJsonSchema(ConnectedEditInputs[name], { strictUnions: true, pipeStrategy: "input" }),
    type: "object" as const,
    ...(name === "read_authoring_context" ? {
      if: { required: ["scope"], properties: { scope: { const: "scene" } } },
      then: { required: ["passageId"] },
    } : {}),
  },
  annotations: { readOnlyHint: reads.has(name), destructiveHint: ["apply_world", "apply_scene", "apply_scene_default", "apply_scene_batch", "apply_edit", "reject_edit", "approve_foundation", "approve_game_plan", "accept_drafts", "approve_asset", "reject_asset"].includes(name), idempotentHint: true, openWorldHint: false },
}));

export function registerConnectedEditing(app: FastifyInstance, service: ConnectedEditService, config: ConnectedEditingConfig,
  renderPreview: (projectId: string, buildVersionId: string) => Promise<{ html: string; fingerprint: string }>) {
  const token = Buffer.from(`Bearer ${config.token}`);
  const authorize: import("fastify").onRequestAsyncHookHandler = async (req, reply) => {
      const authorization = Buffer.from(req.headers.authorization ?? "");
      if (authorization.length !== token.length || !timingSafeEqual(authorization, token)) {
        return reply.code(401).header("WWW-Authenticate", 'Bearer realm="cyoa-connected-editing"').send({ error: "connected_auth_required" });
      }
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip)
        || !/^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$/.test(req.headers.host ?? "") || req.headers.origin !== undefined) {
        return reply.code(403).send({ error: "connected_loopback_client_required" });
      }
  };
  app.get<{ Params: { projectId: string; buildVersionId: string } }>("/mcp/previews/:projectId/:buildVersionId/standalone", { onRequest: authorize }, async (req, reply) => {
    try {
      const { projectId, buildVersionId } = req.params;
      const metadata = await service.call("export_preview", { projectId, buildVersionId }) as { mode?: string };
      const { html, fingerprint } = await renderPreview(projectId, buildVersionId);
      const filename = metadata.mode === "bounded-playtest" ? "cyoa-bounded-playtest.html" : "cyoa-partial-preview.html";
      return reply.type("text/html; charset=utf-8").header("content-disposition", `attachment; filename="${filename}"`)
        .header("cache-control", "no-store").header("x-content-type-options", "nosniff").header("x-cyoa-artifact-fingerprint", fingerprint).send(html);
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });
  app.route({ method: ["POST", "GET", "DELETE"], url: "/mcp", bodyLimit: 196_000, onRequest: authorize,
    handler: async (req, reply) => {
      if (req.method !== "POST") return reply.code(405).header("Allow", "POST").send({ error: "connected_stateless_post_required" });
      const server = new McpServer({ name: "cyoa-connected-editing", version: "1.0.0" }, { instructions: CONNECTED_AUTHORING_INSTRUCTIONS });
      for (const { name, description, annotations } of toolCatalogue) {
        server.registerTool(name, { description, inputSchema: ConnectedEditInputs[name], annotations },
        async (args: unknown): Promise<CallToolResult> => {
          try {
            const outcome = await service.call(name, args) as Record<string, unknown>;
            const consentKind = assetConsentKinds[name];
            const result = boundedConnectedResult(consentKind ? { ...outcome, consentKind } : outcome) as Record<string, unknown>;
            return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
          } catch (error) {
            const message = error instanceof Error ? error.message.slice(0, 1000) : "connected_operation_failed";
            return { isError: true, content: [{ type: "text", text: message }] };
          }
        });
      }
      // The SDK's Zod discovery drops cross-field constraints; keep its existing tool call validation.
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolCatalogue }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await server.connect(transport);
        reply.hijack();
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } finally { await server.close(); }
    },
  });
}
