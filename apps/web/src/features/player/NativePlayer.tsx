import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  NativePlayerError,
  worldActionErrorMessage, mandatoryEventStatus,
  type WorldCommand, type ChapterTransitionPreview, type NativeWorldActionPreflight,
  assertNativePublicationInstallation, openStoredNativePlayer, assertNativePlayerManualSlot,
  OUTSIDE_PLAYTEST,
  playtestActionKey,
  visiblePlaytestRestrictions,
  type NativePublicationInstallation,
  type NativePlayerManualSlot,
  type NativePlayerSession,
  type NativePlayerStorage,
} from "@story-to-cyoa/runtime";
import { IndexedDbNativePlayerStorage } from "./native-player-storage.js";
import { IllustratedScene } from "./IllustratedScene.js";
import { PlayerWorldHeader, PlayerWorldViews, isPrimaryWorldView, type PlayerWorldView } from "./PlayerWorldViews.js";
import { WaitUntilForm } from "./WaitUntilForm.js";
import { PlayerWorldTravel } from "./PlayerWorldActions.js";
import "./player-stage.css";

export interface NativePlayerRoute {
  gameId: string;
  bundleFingerprint: string;
  debug: boolean;
}

interface SlotView {
  slot: NativePlayerManualSlot | null;
  storageKey: string | undefined;
  compatible: boolean;
  compatibilityCode: string | null;
}

export type NativePlayerViewStorage = NativePlayerStorage & {
  listKeyedManualSlots?: () => Promise<{ storageKey: string; value: unknown }[]>;
};

interface NativePlayerProps {
  route: NativePlayerRoute;
  storage?: NativePlayerViewStorage;
  publication?: NativePublicationInstallation;
  sceneArtwork?: (passageId: string, nextPassageId: string | undefined) => ReactNode;
  mapArtwork?: (locationId: string, surface: HTMLElement | null) => ReactNode;
}

export function NativePlayer(props: NativePlayerProps) {
  // A replacement starts a new screen even when it has the same gameplay fingerprint.
  const [launch, setLaunch] = useState(() => ({ publication: props.publication, generation: 0 }));
  if (launch.publication !== props.publication) {
    setLaunch({ publication: props.publication, generation: launch.generation + 1 });
  }
  const { gameId, bundleFingerprint, debug } = props.route;
  return <NativePlayerScreen key={JSON.stringify([gameId, bundleFingerprint, debug, launch.generation])} {...props} />;
}

function NativePlayerScreen({ route, storage: suppliedStorage, publication, sceneArtwork, mapArtwork }: NativePlayerProps) {
  const [worldView, setWorldView] = useState<PlayerWorldView | null>(null);
  const [rail, setRail] = useState<HTMLElement | null>(null);
  const [storage] = useState<NativePlayerViewStorage>(() => suppliedStorage ?? new IndexedDbNativePlayerStorage());
  const [installation, setInstallation] = useState<ReturnType<typeof openStoredNativePlayer> | null>(null);
  const [session, setSession] = useState<NativePlayerSession | null>(null);
  const [slots, setSlots] = useState<SlotView[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Loading game…");
  const [actionOutcome, setActionOutcome] = useState<{ text: string; focused: boolean; kind: "choice" | "world" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"save" | "load" | "restart" | "overwrite" | "delete" | null>(null);
  const [pendingSlot, setPendingSlot] = useState<SlotView | null>(null);
  const [worldAction, setWorldAction] = useState<{ command: WorldCommand; label: string; preview?: ChapterTransitionPreview; check: NativeWorldActionPreflight } | null>(null);
  const [waitPickerOpen, setWaitPickerOpen] = useState(false);
  const [waitPickerError, setWaitPickerError] = useState<string | null>(null);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [saveLabel, setSaveLabel] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const outcomeRef = useRef<HTMLHeadingElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const worldInvoker = useRef<HTMLElement | null>(null);

  const refreshSlots = async (installed: ReturnType<typeof openStoredNativePlayer>): Promise<void> => {
    const entries = storage.listKeyedManualSlots
      ? await storage.listKeyedManualSlots()
      : (await storage.listManualSlots(installed.gameId)).map(value => ({ storageKey: undefined, value }));
    setSlots(entries.map(({ storageKey, value }): SlotView => {
      try {
        const slot = assertNativePlayerManualSlot(value);
        if (storageKey !== undefined && (slot.slotId !== storageKey || slot.gameId !== installed.gameId))
          throw new Error("Manual save identity differs from its storage key");
        const compatibility = installed.saveCompatibility(slot.save);
        return { slot, storageKey, compatible: compatibility.compatible, compatibilityCode: compatibility.code };
      } catch {
        return { slot: null, storageKey, compatible: false, compatibilityCode: "manual_slot_invalid" };
      }
    }).sort((left, right) => (right.slot?.savedAt ?? "").localeCompare(left.slot?.savedAt ?? "")));
  };

  useEffect(() => {
    let current = true;
    setActionOutcome(null);
    setWaitPickerOpen(false);
    void (async () => {
      try {
        const raw = publication ? undefined : await storage.readInstallation(route.gameId, route.bundleFingerprint);
        if (!publication && !raw) throw new NativePlayerError("installation_invalid", "This native build is not installed in this browser");
        const installed = publication
          ? assertNativePublicationInstallation(publication)
          : openStoredNativePlayer(raw);
        if (installed.gameId !== route.gameId || installed.bundleFingerprint !== route.bundleFingerprint) {
          throw new NativePlayerError("installation_invalid", "Installed game identity does not match this player route");
        }
        if (route.debug && (publication || !installed.debugAuthorized)) {
          throw new NativePlayerError("installation_invalid", "Debug play was not authorized for this launch");
        }
        let next = installed.start();
        const autosave = await storage.readAutosave(installed.gameId, installed.bundleFingerprint);
        let autosaveError: unknown = null;
        if (autosave) {
          try { next = installed.restore(autosave); }
          catch (caught) { autosaveError = caught; }
        }
        if (!current) return;
        setInstallation(installed);
        setSession(next);
        setActionOutcome(null);
        setWorldView(null);
        setWorldAction(null);
        setRecoveryRequired(Boolean(autosaveError));
        setError(autosaveError ? `Autosave was not loaded. ${playerErrorMessage(autosaveError)}` : null);
        setMessage(autosaveError ? "" : autosave ? "Autosave restored." : "New game started.");
        try { await refreshSlots(installed); }
        catch (caught) { if (current) setError(playerErrorMessage(caught)); }
      } catch (caught) {
        if (current) {
          setError(playerErrorMessage(caught));
          setMessage("");
        }
      }
    })();
    return () => { current = false; };
  }, [route.gameId, route.bundleFingerprint, route.debug, storage, publication]);

  const focusPassage = () => requestAnimationFrame(() => headingRef.current?.focus());

  const openDialog = (next: NonNullable<typeof dialog>, slot: SlotView | null = null) => {
    if (!dialog) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setPendingSlot(slot);
    setDialog(next);
  };

  const closeDialog = () => {
    setDialog(null);
    setPendingSlot(null);
    requestAnimationFrame(() => returnFocusRef.current?.focus());
  };

  const persistAutosave = async (installed: ReturnType<typeof openStoredNativePlayer>, next: NativePlayerSession): Promise<void> => {
    if (!installed.config.autosaveEnabled) return;
    const save = installed.save(next);
    await storage.writeAutosave(installed.gameId, installed.bundleFingerprint, save);
  };

  const commitSession = async (next: NativePlayerSession, success: string, outcome: typeof actionOutcome = null, view: PlayerWorldView | null = null): Promise<void> => {
    if (!installation) return;
    setWaitPickerOpen(false);
    setSession(next);
    setActionOutcome(outcome);
    setWorldView(view);
    setRecoveryRequired(false);
    setError(null);
    requestAnimationFrame(() => (outcome?.focused ? outcomeRef.current ?? headingRef.current : headingRef.current)?.focus());
    try {
      await persistAutosave(installation, next);
      setMessage(installation.config.autosaveEnabled ? success : "Progress updated. Autosave is disabled.");
    } catch (caught) {
      setMessage("");
      setError(`Progress changed, but it is not saved. ${playerErrorMessage(caught)}`);
    }
  };

  const choose = async (choiceId: string) => {
    if (!installation || !session || busy) return;
    setBusy(true);
    try {
      const { session: next, feedback } = installation.choose(session, choiceId);
      const samePassage = next.state.currentPassageId === session.state.currentPassageId;
      await commitSession(next, "Progress autosaved.", feedback.length ? { text: feedback.join("\n\n"), focused: samePassage, kind: "choice" } : null,
        samePassage && worldView === "decisions" ? "decisions" : null);
    } catch (caught) {
      setError(playerErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const rewind = async () => {
    if (!installation || !session || busy) return;
    setBusy(true);
    try {
      await commitSession(
        installation.rewind(session),
        "Rewound and autosaved.",
      );
    } catch (caught) {
      setError(playerErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const restart = async () => {
    if (!installation || busy) return;
    closeDialog();
    setBusy(true);
    try {
      await commitSession(installation.start(), "New game autosaved.");
    } finally {
      setBusy(false);
    }
  };

  const usedManualSlots = slots.filter(item => item.slot || item.storageKey !== undefined).length;
  const writeSlot = async (slotId?: string, label?: string) => {
    if (!installation || !session || busy) return;
    const effectiveLabel = (label ?? saveLabel).trim();
    if (!effectiveLabel) {
      setError("Enter a name for this save.");
      return;
    }
    if (!slotId && usedManualSlots >= installation.config.manualSlotLimit) {
      setError(`This game allows ${installation.config.manualSlotLimit} manual save slots.`);
      return;
    }
    setBusy(true);
    try {
      const nextSlot = installation.manualSlot(
        session,
        slotId ?? `slot-${globalThis.crypto.randomUUID()}`, effectiveLabel, new Date().toISOString(),
      );
      await storage.writeManualSlot(nextSlot);
      await refreshSlots(installation);
      setSaveLabel("");
      closeDialog();
      setError(null);
      setMessage(slotId ? `Overwrote “${effectiveLabel}”.` : `Saved “${effectiveLabel}”.`);
    } catch (caught) {
      setError(playerErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const loadSlot = async (view: SlotView) => {
    if (!installation || !view.slot || !view.compatible || busy) return;
    setBusy(true);
    try {
      const next = installation.restore(view.slot.save);
      closeDialog();
      await commitSession(next, `Loaded “${view.slot.label}”.`);
    } catch (caught) {
      setError(`Save was not loaded. ${playerErrorMessage(caught)}`);
    } finally {
      setBusy(false);
    }
  };

  const deleteSlot = async (view: SlotView) => {
    const slotId = view.storageKey ?? view.slot?.slotId;
    if (!installation || slotId === undefined || busy) return;
    setBusy(true);
    try {
      await storage.deleteManualSlot(view.slot?.gameId ?? installation.gameId, slotId, view.slot?.bundleFingerprint ?? installation.bundleFingerprint);
      await refreshSlots(installation);
      closeDialog();
      setMessage(view.slot ? `Deleted “${view.slot.label}”.` : "Deleted unreadable save.");
      setError(null);
    } catch (caught) {
      setError(playerErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const retryAutosave = async () => {
    if (!installation || !session || busy) return;
    setBusy(true);
    try {
      await persistAutosave(installation, session);
      setError(null);
      setMessage("Progress is saved.");
    } catch (caught) {
      setError(`Progress is still not saved. ${playerErrorMessage(caught)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!installation || !session) return <main id="main-content" className="native-player-shell" tabIndex={-1}>
    <section className="native-player-card" aria-label="Native game player">
      <h1>Native game player</h1>
      {error ? <p className="error" role="alert">{error}</p> : <p role="status">{message}</p>}
      <button onClick={() => { window.location.hash = "long-form"; }}>Return to publication workspace</button>
    </section>
  </main>;

  const view = installation.view(session);
  const world = installation.world;
  const blocked = busy || recoveryRequired, ended = view.previewStopped || Boolean(view.terminal.result);
  const hasDecisions = view.choices.length > 0 || visiblePlaytestRestrictions(installation.preview, session.state, true).length > 0;
  const pending = world ? mandatoryEventStatus(world, session.state) : null;
  const prefersLocation = view.passage.interactionMode
    ? view.passage.interactionMode === "world-location"
    : world?.locations.some(location => location.passageId === view.passage.id);
  const naturalView = !hasDecisions || prefersLocation ? "explore" : "decisions";
  const activeView = worldView ?? naturalView;
  const worldMode = activeView === "decisions" && (ended || !hasDecisions || pending?.eventId || pending?.conflict) ? "explore" : activeView;
  const secondaryView = Boolean(world && !isPrimaryWorldView(worldMode));
  const focusedOutcome = Boolean(actionOutcome?.focused && !ended);
  const canRewind = installation.canRewind(session);
  const closeWorldAction = () => {
    setWorldAction(null);
    setWaitPickerOpen(false);
    requestAnimationFrame(() => worldInvoker.current?.focus());
  };
  const openWaitPicker = () => {
    worldInvoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setWaitPickerError(null);
    setWaitPickerOpen(true);
  };
  const selectWorldAction = (command: WorldCommand, label: string, preview?: ChapterTransitionPreview) => {
    worldInvoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setWorldAction({ command, label, preview, check: installation.preflightWorld(session, command) });
  };
  const confirmWorldAction = async (command: WorldCommand, fingerprint: string) => {
    if (blocked) return;
    setBusy(true);
    try {
      const next = installation.actWorld(session, command, fingerprint);
      setWorldAction(null);
      const destinationMode = installation.interactionMode(next.session.state.currentPassageId);
      const defaultsToDecisions = !destinationMode && (command.kind === "event" || command.kind === "chapter-transition");
      const destinationView = next.enteredPassage ? (defaultsToDecisions ? "decisions" : null) : worldMode;
      await commitSession(next.session, "Progress autosaved.", { text: next.message, focused: !next.enteredPassage, kind: "world" }, destinationView);
    } catch (e) {
      if (command.kind === "wait-until") setWaitPickerError(worldActionErrorMessage(e));
      else setWorldAction(old => old ? { ...old, check: { ready: false, message: worldActionErrorMessage(e) } } : old);
    } finally { setBusy(false); }
  };
  const decisions = !ended && <section className="native-player-choices" aria-label="Choices">
    {view.choices.map(({ choice, availability }) => <button
      key={choice.id}
      disabled={blocked || !availability.enabled}
      aria-describedby={!availability.enabled && choice.unavailableExplanation ? `${choice.id}-reason` : undefined}
      onClick={() => void choose(choice.id)}
    >
      <span>{choice.text}</span>
      {!availability.enabled && choice.unavailableExplanation ? <small id={`${choice.id}-reason`}>{choice.unavailableExplanation}</small> : null}
    </button>)}
    {visiblePlaytestRestrictions(installation.preview, session.state, true).map(item => <button key={playtestActionKey(item)} disabled>{OUTSIDE_PLAYTEST}</button>)}
  </section>;

  return <main id="main-content" className="native-player-shell" tabIndex={-1}>
    <div className="native-player-layout game-stage">
      <aside className="game-rail" aria-label="Player navigation">
        <div className="stage-emblem" aria-hidden="true">✦</div>
        {world && <PlayerWorldHeader world={world} state={session.state} />}
        <div ref={setRail} />
      </aside>
      <article className="native-player-card native-player-passage" role={world ? "region" : undefined} aria-label={world ? "Locations and time" : undefined}>
        <header>
          {installation.preview && <p className="eyebrow">{installation.preview.playtest ? "Bounded playtest" : "Partial preview"}</p>}
          <p className="eyebrow">{view.terminal.result ? "Ending" : `Turn ${session.state.turn + 1}`}</p>
          {!focusedOutcome && <h1 ref={headingRef} tabIndex={-1}>{view.passage.presentation.title}</h1>}
        </header>
        {actionOutcome && (!secondaryView || focusedOutcome || ended) && <div className="player-result native-player-prose">
          {focusedOutcome
            ? <h1 ref={outcomeRef} tabIndex={-1}>{actionOutcome.kind === "choice" ? "Choice result" : "Action result"}</h1>
            : <h2>{actionOutcome.kind === "choice" ? "Choice result" : "Action result"}</h2>}
          <section aria-label="Action outcome" aria-live="polite">{paragraphs(actionOutcome.text).map((paragraph, index) => <p key={index}>{paragraph}</p>)}</section>
        </div>}
        {!focusedOutcome && !secondaryView && (sceneArtwork
          ? sceneArtwork(view.passage.id, !ended && (!world || worldMode === "decisions")
            ? view.choices.find(({ availability, choice }) => availability.enabled && choice.destinationPassageId !== view.passage.id)?.choice.destinationPassageId
            : undefined)
          : installation.illustratedPresentation && <IllustratedScene presentation={installation.illustratedPresentation} passageId={view.passage.id} />)}
        {!focusedOutcome && (!secondaryView || ended) && <div className="native-player-prose">
          {paragraphs(view.passage.proseMarkdown).map((paragraph, index) => <p key={index}>{paragraph}</p>)}
        </div>}
        {recoveryRequired && <section className="native-player-recovery" aria-label="Save recovery">
          <strong>Saved progress needs attention.</strong>
          <p>Start a new game explicitly or load a compatible manual save. The unreadable autosave has not been deleted.</p>
          <div>
            <button disabled={busy} onClick={() => void restart()}>Start new game</button>
            <button disabled={busy} onClick={() => openDialog("load")}>Review manual saves</button>
          </div>
        </section>}
        {view.terminal.result && <p className="native-player-ending" role="status">This ending is complete.</p>}
        {view.previewStopped && <p className="native-player-ending" role="status">Preview boundary reached.</p>}
        {focusedOutcome ? <button aria-label="Continue after result" onClick={() => {
          setActionOutcome(null);
          if (world && (actionOutcome?.kind === "world" || pending?.eventId || pending?.conflict)) setWorldView("explore");
          focusPassage();
        }}>Continue</button> : world ? <PlayerWorldViews world={world} state={session.state} view={worldMode} select={setWorldView}
          disabled={blocked || ended} preview={ended ? undefined : installation.preview} ended={ended}
          rail={rail} hasDecisions={hasDecisions} decisions={decisions} onAction={selectWorldAction} onWaitUntil={ended ? undefined : openWaitPicker} onReturnFromMap={focusPassage} mapArtwork={mapArtwork} /> : decisions}
        {world && worldMode === "explore" && !focusedOutcome && !ended && <PlayerWorldTravel world={world} state={session.state}
          disabled={blocked} onAction={selectWorldAction} />}
      </article>

      <aside className="native-player-sidebar" aria-label="Game status and saves">
        {!installation.world?.journal && view.visibleState.length > 0 && <details className="native-player-state">
          <summary>Status</summary>
          <dl>{view.visibleState.map((item) => <div key={item.key}>
            <dt>{item.label}</dt><dd>{item.value}{item.bandLabel ? ` · ${item.bandLabel}` : ""}</dd>
          </div>)}</dl>
        </details>}
        <section className="native-player-controls" aria-label="Game controls">
          <details className="stage-game-menu"><summary>Game menu</summary>
          {installation.config.rewindPolicy.kind !== "disabled"
            ? <button disabled={busy || recoveryRequired || !canRewind} onClick={() => void rewind()}>Rewind</button> : null}
          <button disabled={busy || recoveryRequired} onClick={() => openDialog("save")}>Save game</button>
          <button disabled={busy} onClick={() => openDialog("load")}>Load game</button>
          <button disabled={busy || recoveryRequired} onClick={() => openDialog("restart")}>Restart</button>
          </details>
        </section>
        {message && <p className="status good" role="status">{message}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {error?.includes("not saved") && !recoveryRequired
          ? <button disabled={busy} onClick={() => void retryAutosave()}>Retry autosave</button> : null}
        {route.debug && !publication && installation.debugAuthorized && <details className="native-player-debug">
          <summary>Authorized debug state</summary>
          <pre>{JSON.stringify({
            bundleFingerprint: installation.bundleFingerprint,
            sourceInputFingerprint: installation.sourceInputFingerprint,
            passageId: session.state.currentPassageId,
            turn: session.state.turn,
            decisions: session.state.decisions.slice(-50),
            routes: session.state.routes,
            knownFacts: session.state.knownFacts.slice(-100),
          }, null, 2)}</pre>
        </details>}
      </aside>
    </div>

    {dialog === "save" && <PlayerDialog labelId="save-game-title" onClose={closeDialog}>
      <h2 id="save-game-title">Save game</h2>
      <label>Save name<input autoFocus maxLength={80} value={saveLabel} onChange={(event) => setSaveLabel(event.target.value)} /></label>
      <p>{usedManualSlots} / {installation.config.manualSlotLimit} slots used</p>
      <div className="native-player-dialog-actions">
        <button disabled={busy} onClick={closeDialog}>Cancel</button>
        <button className="primary" disabled={busy || !saveLabel.trim() || Boolean(storage.listKeyedManualSlots && usedManualSlots >= installation.config.manualSlotLimit)} onClick={() => void writeSlot()}>Create save</button>
      </div>
      {slots.filter((item) => item.compatible && item.slot).map((item) => <div className="native-player-slot" key={item.slot!.slotId}>
        <span><strong>{item.slot!.label}</strong><small>{formatDate(item.slot!.savedAt)}</small></span>
        <button disabled={busy} onClick={() => openDialog("overwrite", item)}>Overwrite</button>
      </div>)}
    </PlayerDialog>}

    {waitPickerOpen && world && <PlayerDialog labelId="world-wait-until-title" onClose={closeWorldAction}>
      <WaitUntilForm current={session.state.world!.minutes} presets={world.waitMinutes} blocked={blocked || ended}
        error={waitPickerError} cancel={closeWorldAction}
        preview={targetMinutes => installation.preflightWorld(session, { kind: "wait-until", targetMinutes })}
        confirm={(targetMinutes, fingerprint) => void confirmWorldAction({ kind: "wait-until", targetMinutes }, fingerprint)} />
    </PlayerDialog>}

    {worldAction && <PlayerDialog labelId="world-action-title" onClose={closeWorldAction}>
      <h2 id="world-action-title">{worldAction.label}?</h2>
      {worldAction.preview && worldAction.check.ready && <section aria-label="Chapter transition preview"><p>{worldAction.preview.fromChapter} → {worldAction.preview.toChapter}</p>
        <p>Milestones kept: {worldAction.preview.carriedMilestones.map((m) => m.name).join(", ") || "None"}</p>
        <p>Milestones expiring: {worldAction.preview.expiredMilestones.map((m) => m.name).join(", ") || "None"}</p>
        <h3>Known opportunities affected</h3>{worldAction.preview.lostOpportunities.length ? <ul>{worldAction.preview.lostOpportunities.map((event) => <li key={event.id}>{event.label}: {event.permanent ? "expires permanently" : event.reason}</li>)}</ul> : <p>No known opportunities lost.</p>}
        <p>Some opportunities may not be known yet. Cancel to continue exploring.</p>
      </section>}
      {!worldAction.check.ready && <p role="status">{worldAction.check.message}</p>}
      {worldAction.check.ready && worldAction.check.waitUntilEncounter !== undefined &&
        <p role="status">This wait will stop after {worldAction.check.waitUntilEncounter} min for a required encounter.</p>}
      <button autoFocus disabled={busy} onClick={closeWorldAction}>Cancel</button>
      {worldAction.check.ready
        ? <button disabled={blocked} onClick={() => worldAction.check.ready && void confirmWorldAction(worldAction.command, worldAction.check.fingerprint)}>Confirm action</button>
        : worldAction.check.recovery && <button disabled={blocked} onClick={() => {
          if (!worldAction.check.ready && worldAction.check.recovery) void confirmWorldAction(worldAction.check.recovery.command, worldAction.check.recovery.fingerprint);
        }}>Wait {worldAction.check.recovery.minutes} min{worldAction.check.recovery.reachesEncounter ? " for the encounter" : ""}</button>}
    </PlayerDialog>}
    {dialog === "load" && <PlayerDialog labelId="load-game-title" onClose={closeDialog}>
      <h2 id="load-game-title">Load game</h2>
      {slots.length === 0 ? <p>No manual saves yet.</p> : slots.map((item, index) => <div className="native-player-slot" key={item.storageKey ?? item.slot?.slotId ?? `invalid-${index}`}>
        <span>
          <strong>{item.slot?.label ?? "Unreadable save"}</strong>
          <small>{item.slot ? formatDate(item.slot.savedAt) : "Stored data is invalid"}</small>
          {!item.compatible && <em>Incompatible: {compatibilityLabel(item.compatibilityCode)}</em>}
        </span>
        <div>
          <button disabled={busy || !item.compatible} onClick={() => void loadSlot(item)}>Load</button>
          {(item.slot || item.storageKey !== undefined) && <button disabled={busy} onClick={() => openDialog("delete", item)}>Delete</button>}
        </div>
      </div>)}
      <button autoFocus disabled={busy} onClick={closeDialog}>Close</button>
    </PlayerDialog>}

    {dialog === "restart" && <PlayerDialog labelId="restart-title" onClose={closeDialog}>
      <h2 id="restart-title">Restart this game?</h2>
      <p>Your autosave will return to the opening passage. Manual saves will remain available.</p>
      <div className="native-player-dialog-actions">
        <button autoFocus disabled={busy} onClick={closeDialog}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void restart()}>Restart game</button>
      </div>
    </PlayerDialog>}

    {dialog === "overwrite" && pendingSlot?.slot && <PlayerDialog labelId="overwrite-title" onClose={closeDialog}>
      <h2 id="overwrite-title">Overwrite “{pendingSlot.slot.label}”?</h2>
      <p>The prior contents of this manual slot will be replaced with the current validated session.</p>
      <div className="native-player-dialog-actions">
        <button autoFocus disabled={busy} onClick={closeDialog}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void writeSlot(
          pendingSlot.slot!.slotId, pendingSlot.slot!.label,
        )}>Overwrite save</button>
      </div>
    </PlayerDialog>}

    {dialog === "delete" && pendingSlot && (pendingSlot.slot || pendingSlot.storageKey !== undefined) && <PlayerDialog labelId="delete-title" onClose={closeDialog}>
      <h2 id="delete-title">{pendingSlot.slot ? `Delete “${pendingSlot.slot.label}”?` : "Delete unreadable save?"}</h2>
      <p>This removes only this browser-local manual save. The active game will not change.</p>
      <div className="native-player-dialog-actions">
        <button autoFocus disabled={busy} onClick={closeDialog}>Cancel</button>
        <button disabled={busy} onClick={() => void deleteSlot(pendingSlot)}>Delete save</button>
      </div>
    </PlayerDialog>}
  </main>;
}

function paragraphs(prose: string): string[] {
  return prose.split(/\r?\n\s*\r?\n/).filter((item) => item.length > 0);
}

function playerErrorMessage(error: unknown): string {
  if (error instanceof NativePlayerError) return `${error.message} (${error.code})`;
  return error instanceof Error ? error.message : "Unexpected player error";
}

function compatibilityLabel(code: string | null): string {
  return ({
    save_schema_unsupported: "unsupported save format",
    save_game_mismatch: "another game",
    save_bundle_incompatible: "another gameplay build",
    save_runtime_incompatible: "another runtime version",
    save_bundle_schema_incompatible: "another bundle format",
    save_fingerprint_invalid: "failed integrity validation",
    save_state_invalid: "invalid save data",
    save_history_invalid: "invalid rewind history",
    manual_slot_invalid: "invalid save slot",
  } as Record<string, string>)[code ?? ""] ?? "unknown reason";
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

function PlayerDialog({ labelId, onClose, children }: {
  labelId: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof element.showModal === "function") element.showModal();
    else element.setAttribute("open", "");
    return () => { if (element.open && typeof element.close === "function") element.close(); };
  }, []);
  return <dialog
    ref={ref}
    aria-labelledby={labelId}
    className="native-player-dialog"
    onCancel={(event) => { event.preventDefault(); onClose(); }}
  >{children}</dialog>;
}
