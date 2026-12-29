// Run in Node's ESM loader so the compiled Creator entry point uses its normal import.meta paths.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ArtworkStoragePilot, artworkBinaryStore } from "../../packages/persistence/dist/index.js";
import { buildApp } from "../../apps/server/dist/app.js";
import { AssetLibraryService } from "../../apps/server/dist/services/asset-library-service.js";

const [directory, seed] = process.argv.slice(2);
const pilot = ArtworkStoragePilot.create(directory);
const app = buildApp({ artworkStoragePilot: pilot });
let fixture = {};
if (seed) {
  const db = pilot.open();
  try {
    const data = JSON.parse(readFileSync(seed, "utf8"));
    const created = await app.inject({ method: "POST", url: "/api/long-form/projects", payload: { name: "Disposable browser ZIP64 harbor" } });
    if (created.statusCode !== 201) throw new Error(created.body);
    const projectId = created.json().project.id;
    const store = artworkBinaryStore(db);
    store.beginMigration(projectId);
    store.finishMigration(projectId);
    const candidate = await new AssetLibraryService(db).upload({
      projectId, operationId: randomUUID(), metadata: data.metadata, approved: true,
    }, Buffer.from(data.original, "base64"), "harbor.png", "image/png");
    fixture = { projectId, candidate };
  } finally { db.close(); }
}
console.log(JSON.stringify({ address: await app.listen({ host: "127.0.0.1", port: 0 }), directory: pilot.directory, ...fixture }));
process.on("SIGTERM", () => app.close().then(() => process.exit(0)));
