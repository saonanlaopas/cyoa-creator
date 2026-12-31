// Disposable Creator process for the qualification driver.
import { buildApp } from "../../../apps/server/dist/app.js";
import { ArtworkStoragePilot } from "../../../packages/persistence/dist/index.js";

const { B2_SOURCE, B2_STAGE, B2_PROJECT, B2_TOKEN } = process.env;
const app = buildApp({
  artworkStoragePilot: ArtworkStoragePilot.reopen(B2_SOURCE),
  deferredPublicationPilot: true,
  assetStagingDirectory: B2_STAGE,
  connectedEditing: { token: B2_TOKEN, projectIds: [B2_PROJECT], allowProjectCreation: true },
});
console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
process.on("SIGTERM", () => app.close().then(() => process.exit(0)));
