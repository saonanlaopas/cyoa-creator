import { createReadStream } from "node:fs";
import { ArtworkStoragePilot } from "@story-to-cyoa/persistence";
import { V3RecoveryService } from "../../dist/services/recovery/v3-service.js";

const [workspace, archive, confirmation, killAt] = process.argv.slice(2);
const database = ArtworkStoragePilot.reopen(workspace).open();
try {
  const service = new V3RecoveryService(database, undefined, (boundary) => {
    if (boundary === killAt) process.exit(73);
  });
  await service.upload(createReadStream(archive), { truncated: () => false, restore: JSON.parse(confirmation) });
  throw new Error("Expected recovery fault was not reached");
} finally { database.close(); }
