import { readFileSync } from "node:fs";
import { ArtworkStoragePilot, artworkBinaryStore } from "@story-to-cyoa/persistence";
import { AssetLibraryService } from "../../dist/services/asset-library-service.js";

const [directory, phase, killAt, inputPath] = process.argv.slice(2);
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const db = ArtworkStoragePilot.reopen(directory, (boundary) => {
  if (boundary === killAt) process.exit(73);
}).open();

try {
  const store = artworkBinaryStore(db);
  if (phase === "import" || phase === "competing-import") {
    const result = await new AssetLibraryService(db).upload(input.binding, Buffer.from(input.bytes, "base64"), "crash.png", "image/png");
    if (phase === "competing-import") process.stdout.write(JSON.stringify(result));
  } else {
    while (store.copyMigrationBatch(input.projectId, 1)) { /* Each object has independently recorded progress. */ }
    store.finishMigration(input.projectId);
  }
  if (phase !== "competing-import") throw new Error(`Fault boundary ${killAt} was never reached`);
} finally { db.close(); }
