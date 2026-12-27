import { NATIVE_PUBLICATION_PAYLOAD_ID, openNativePublicationJson, type NativePublicationInstallation } from "@story-to-cyoa/runtime";
import { decodePublicationPayload } from "./features/player/publication-payload.js";
import { mountPublishedPlayer } from "./published-player.js";

declare global { var __CYOA_PUBLICATION_B64__: string | undefined }

async function loadPublication(): Promise<NativePublicationInstallation> {
  const embedded = document.querySelector(`script#${NATIVE_PUBLICATION_PAYLOAD_ID}[type="application/octet-stream"]`);
  if (embedded) return openNativePublicationJson({ payload: decodePublicationPayload(embedded.textContent ?? "") });
  const legacy = globalThis.__CYOA_PUBLICATION_B64__;
  if (legacy) return openNativePublicationJson({ payload: decodePublicationPayload(legacy) });
  const [bundle, config] = await Promise.all([fetch("./game.json"), fetch("./player-config.json")]);
  if (!bundle.ok || !config.ok) throw new Error("Publication assets could not be loaded");
  return openNativePublicationJson({ bundle: await bundle.text(), config: await config.text() });
}

mountPublishedPlayer(loadPublication);
