import { it } from "vitest";
import { verifyRetainedArtwork } from "../verification/retained-artwork.js";

it("approves a portrait above the old art limit and rejects an import just beyond the new limit without writes", async () => {
  await verifyRetainedArtwork(false);
}, 120_000);
