// Offline seeder for scripts/qualify-pf024a2-recovery.mjs. The fixture is always new.
import { copyFileSync, constants, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConversationRepository, openDatabase, transaction } from "@story-to-cyoa/persistence";
import { createHistoryHeavyProjectFixture } from "./history-heavy-project.js";

const output = process.argv[2];
if (!output) throw new Error("A new disposable fixture path is required.");
const fixture = await createHistoryHeavyProjectFixture(true);
try {
  for (const app of fixture.apps) await app.close();
  const path = join(fixture.directory, "source.sqlite");
  const database = openDatabase(path);
  try {
    const conversations = new ConversationRepository(database);
    const scope = { kind: "project" as const, projectId: fixture.projectId };
    for (let group = 0; group < 80; group++) transaction(database, () => {
      const conversation = conversations.create(fixture.projectId, scope, `Disposable author discussion ${group}`);
      for (let turn = 0; turn < 12; turn++) {
        const paragraph = Array.from({ length: 90 }, (_, line) =>
          `Observation ${line} in group ${group}, turn ${turn}. Review the timing and retain the draft's author notes.`).join("\n");
        conversations.addMessage({ conversationId: conversation.id, role: "user", intent: "discuss", content: paragraph,
          scope, context: {}, metadata: {} });
      }
    });
  } finally { database.close(); }
  copyFileSync(path, resolve(output), constants.COPYFILE_EXCL);
} finally {
  for (const app of fixture.apps) await app.close();
  rmSync(fixture.directory, { force: true, recursive: true });
}
