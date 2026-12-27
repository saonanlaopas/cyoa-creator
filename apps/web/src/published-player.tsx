import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryNativePlayerStorage, type NativePublicationInstallation, type NativePlayerStorage } from "@story-to-cyoa/runtime";
import { NativePlayer } from "./features/player/NativePlayer.js";
import { IndexedDbNativePlayerStorage } from "./features/player/native-player-storage.js";
import "./app/app.css";

export function mountPublishedPlayer(loadPublication: () => Promise<NativePublicationInstallation>) {
  function PublishedPlayer() {
    const [state, setState] = useState<{ storage: NativePlayerStorage; installation: NativePublicationInstallation; persistent: boolean } | { error: string } | null>(null);
    useEffect(() => { void (async () => {
      try {
        const installation = await loadPublication();
        let storage: NativePlayerStorage;
        let persistent = true;
        try {
          const indexedDb = new IndexedDbNativePlayerStorage();
          await indexedDb.checkAvailability();
          storage = indexedDb;
        } catch {
          storage = new MemoryNativePlayerStorage();
          persistent = false;
        }
        setState({ storage, installation, persistent });
      } catch (error) { setState({ error: error instanceof Error ? error.message : "Publication failed to load" }); }
    })(); }, []);
    if (!state) return <main className="native-player-shell"><p role="status">Loading publication…</p></main>;
    if ("error" in state) return <main className="native-player-shell"><p className="error" role="alert">{state.error}</p></main>;
    return <>{!state.persistent && <p className="warning" role="status">Browser storage is unavailable. This story remains playable, but saves last only while this page stays open.</p>}<NativePlayer route={{ gameId: state.installation.gameId, bundleFingerprint: state.installation.bundleFingerprint, debug: false }} storage={state.storage} publication={state.installation} /></>;
  }

  const root = document.getElementById("root");
  if (!root) throw new Error("Publication root is missing");
  createRoot(root).render(<PublishedPlayer />);
}
