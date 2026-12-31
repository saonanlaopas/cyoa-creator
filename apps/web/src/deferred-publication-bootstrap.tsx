import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { NativePlayer } from "./features/player/NativePlayer.js";
import { ArtworkLibrary, LatestArtworkTask } from "./features/deferred-player/artwork.js";
import { DeferredArtwork } from "./features/deferred-player/DeferredArtwork.js";
import { hostedPublicationSource, openDeferredRelease, selectedPublicationSource, type PublicationSource } from "./features/deferred-player/source.js";
import { deferredStorage } from "./features/deferred-player/storage.js";
import "./app/app.css";

type Release = Pick<Awaited<ReturnType<typeof openDeferredRelease>>, "manifest" | "publication" | "dialogue">;
type OpenGame = Release & Awaited<ReturnType<typeof deferredStorage>>;

function DeferredPublication() {
  const local = location.protocol === "file:";
  const [queue] = useState(() => new LatestArtworkTask());
  const [connections] = useState(() => new LatestArtworkTask());
  const [game, setGame] = useState<OpenGame | null>(null);
  const [artwork, setArtwork] = useState<{ library: ArtworkLibrary; folder: boolean; generation: number } | null>(null);
  const [status, setStatus] = useState(local ? "Select the extracted publication folder to play offline." : "Checking publication…");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const connect = async (source: PublicationSource, folder: boolean, current: OpenGame | null) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setChecking(true);
    setError(null);
    setStatus(folder ? "Checking selected folder…" : "Checking publication…");
    try {
      await connections.run(signal, async () => {
        const { manifest, index, publication, dialogue } = await openDeferredRelease(source, signal, current ?? undefined);
        if (!current) {
          const saves = await deferredStorage(manifest.save.compatibilityId, publication.config.configFingerprint, publication.config.manualSlotLimit);
          signal.throwIfAborted();
          setGame({ manifest, publication, dialogue, ...saves });
        }
        const library = new ArtworkLibrary(source, index);
        signal.throwIfAborted();
        setArtwork(previous => ({ library, folder, generation: (previous?.generation ?? 0) + 1 }));
        setStatus(folder ? "Publication folder connected." : "Hosted publication connected.");
      });
    } catch (issue) {
      if (!signal.aborted) {
        setError(issue instanceof Error && issue.message.length < 240 ? issue.message : "Publication could not be verified.");
        setStatus(current ? "Play can continue. Select the current extracted folder to reconnect its artwork." : "Select an intact extracted publication folder.");
      }
    } finally {
      if (!signal.aborted) setChecking(false);
    }
  };

  const openHosted = () => void connect(hostedPublicationSource(new URL(".", location.href)), false, null);
  useEffect(() => {
    if (!local) openHosted();
    return () => request.current?.abort();
  }, [local]);

  useEffect(() => {
    const input = folderInput.current;
    const selectedNothing = () => {
      if (!checking) {
        setError(null);
        setStatus(game ? "Folder selection canceled. The game is still open." : "Folder selection canceled. Select a folder to play.");
      }
    };
    input?.addEventListener("cancel", selectedNothing);
    return () => input?.removeEventListener("cancel", selectedNothing);
  }, [game, checking]);

  const supportsFolders = "webkitdirectory" in HTMLInputElement.prototype;
  const chooser = <section className={game ? "deferred-access" : "deferred-entry"} aria-label="Publication access">
    {!game && <h1>Deferred artwork player</h1>}
    {supportsFolders
      ? <label>{game ? "Reconnect publication folder" : "Select publication folder"}
        <input ref={folderInput} type="file" {...{ webkitdirectory: "" }} onChange={event => {
          const input = event.currentTarget;
          try { if (input.files?.length) void connect(selectedPublicationSource(input.files), true, game); }
          catch (issue) { setError(issue instanceof Error ? issue.message : "The folder could not be opened."); }
          finally { input.value = ""; }
        }} />
      </label> : <p>This browser does not support folder selection. Open a hosted copy in a supported browser.</p>}
    {checking && <button type="button" onClick={() => {
      request.current?.abort();
      setChecking(false);
      setStatus(game ? "Connection canceled. The game is still open." : "Connection canceled.");
    }}>Cancel connection</button>}
    {artwork?.folder && !checking && <button type="button" onClick={() => {
      setArtwork(null);
      setStatus("Publication folder disconnected. Reconnect it to display artwork.");
    }}>Disconnect publication folder</button>}
    {error && <p className="error" role="alert">{error}</p>}
    {!local && !game && !checking && error && <button type="button" onClick={openHosted}>Retry opening publication</button>}
    {artwork?.folder && <p>If files moved or access expired, reselect the same publication folder.</p>}
    <p role="status">{status}</p>
  </section>;

  if (!game) return chooser;
  const { publication, storage, persistent, dialogue } = game;
  return <>
    {chooser}
    {!persistent && <p className="warning deferred-entry" role="status">Browser save storage is unavailable. This story remains playable, but saves last only while this page stays open.</p>}
    <NativePlayer publication={publication} storage={storage}
      route={{ gameId: publication.gameId, bundleFingerprint: publication.bundleFingerprint, debug: false }}
      sceneArtwork={(id, nextPassage) => {
        const lines = dialogue.get(id);
        return <>
          {artwork && <DeferredArtwork key={`scene:${artwork.generation}:${id}`}
            queue={queue} library={artwork.library} kind="scene" id={id} nextPassage={nextPassage} />}
          {lines && <section className="scene-dialogue" aria-label="Dialogue">
            {lines.map((line, index) => <p key={index}><strong>{line.speaker}</strong><span>{line.text}</span></p>)}
          </section>}
        </>;
      }}
      mapArtwork={(id, surface) => artwork && <DeferredArtwork key={`map:${artwork.generation}:${id}`}
        queue={queue} library={artwork.library} kind="map" id={id} mapSurface={surface} />} />
  </>;
}

createRoot(document.getElementById("root")!).render(<DeferredPublication />);
