import { IMAGE_ASSET_LIMITS } from "@story-to-cyoa/domain";
import type { StoryDatabase } from "./database.js";

const qualificationDatabases = new WeakSet<StoryDatabase>();
const qualification = Object.freeze({ assets: 1_320, versions: 5_280, projectFileBytes: 1_000_000_000 });

// Only the guarded, programmatically created qualification pilot can enroll its own connection.
export function enrollArtworkQualification(database: StoryDatabase) { qualificationDatabases.add(database); }
export function artworkStoragePolicy(database: StoryDatabase) {
  return qualificationDatabases.has(database) ? qualification : IMAGE_ASSET_LIMITS;
}
export function isArtworkQualification(database: StoryDatabase) { return qualificationDatabases.has(database); }
