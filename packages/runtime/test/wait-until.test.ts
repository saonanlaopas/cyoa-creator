import { describe, expect, it } from "vitest";
import {
  actNativePlayerWorld, assertPlaytestCommand, createNativePlayerConfig, createNativePlayerSave, createNativePlayerSession, inspectWorldJournal, loadNativePlayerSave,
  mandatoryEventStatus, preflightNativePlayerWorld, rewindNativePlayerSession, transitionWorld,
  type NativePreviewStop, type WorldCommand,
} from "../src/index.js";
import { journalFixture } from "./journal-fixture.js";
import { peopleFixture } from "./people-fixture.js";
import { progressionFixture } from "./progression-fixture.js";

const wait = (targetMinutes: number) => ({ kind: "wait-until", targetMinutes } as const);

function flexiblePeople() {
  const fixture = peopleFixture();
  fixture.world.waitUntil = true;
  return { ...fixture, initial: fixture.refresh() };
}

function confirm(f: ReturnType<typeof progressionFixture>, command: WorldCommand, session = f.initial) {
  const preview = preflightNativePlayerWorld(f.bundle, f.config, session, command);
  if (!preview.ready) throw new Error(preview.message);
  return actNativePlayerWorld(f.bundle, f.config, session, command, preview.fingerprint);
}

describe("PF-023 flexible waiting", () => {
  it("preserves legacy saves and authored durations when the option is absent", () => {
    const f = progressionFixture();
    const saved = createNativePlayerSave(f.bundle, f.config, f.act(f.initial, { kind: "wait", minutes: 15 }));
    expect(f.bundle.world).not.toHaveProperty("waitUntil");
    expect(loadNativePlayerSave(f.bundle, f.config, saved).state.world!.minutes).toBe(1445);
    expect(() => transitionWorld(f.world, f.initial.state, wait(1445))).toThrow("world_wait_until_unavailable");
    expect(() => f.act(f.initial, { kind: "wait", minutes: 20 })).toThrow("world_wait_duration_unavailable");
    f.world.waitUntil = true;
    const optedIn = f.refresh();
    expect(() => loadNativePlayerSave(f.bundle, f.config, saved)).toThrow(/different gameplay bundle/);
    expect(() => f.act(optedIn, { kind: "wait", minutes: 20 })).toThrow("world_wait_duration_unavailable");
  });

  it.each([1430, 1429, 2871, 1440.5, Infinity, NaN, "1445", 1445n])("rejects invalid target %s without changing state", target => {
    const f = flexiblePeople();
    const before = structuredClone(f.initial);
    const command = wait(target as number);
    expect(preflightNativePlayerWorld(f.bundle, f.config, f.initial, command).ready).toBe(false);
    expect(() => transitionWorld(f.world, f.initial.state, command)).toThrow("world_wait_until_range");
    expect(f.initial).toEqual(before);
  });

  it("allows one minute and exactly 24 hours, and enforces the absolute game clock cap", () => {
    const f = progressionFixture();
    f.world.waitUntil = true;
    f.initial = f.refresh();
    expect(confirm(f, wait(1431)).session.state.world!.minutes).toBe(1431);
    expect(confirm(f, wait(2870)).session.state.world!.minutes).toBe(2870);
    f.world.initialMinutes = 52_559_999;
    f.initial = f.refresh();
    expect(confirm(f, wait(52_560_000)).session.state.world!.minutes).toBe(52_560_000);
    expect(() => transitionWorld(f.world, f.initial.state, wait(52_560_001))).toThrow("world_time_limit_reached");
  });

  it("previews generically and stops once at the first required encounter, including the exact target", () => {
    const f = flexiblePeople();
    const before = structuredClone(f.initial);
    const beforeBoundary = preflightNativePlayerWorld(f.bundle, f.config, f.initial, wait(1439));
    const acrossBoundary = preflightNativePlayerWorld(f.bundle, f.config, f.initial, wait(1460));
    for (const check of [beforeBoundary, acrossBoundary]) expect(check).toEqual({ ready: true, fingerprint: expect.any(String) });
    expect(f.initial).toEqual(before);
    const result = confirm(f, wait(1460));
    expect(result.message).toBe("Waited 10 minutes. A required encounter is available.");
    expect(result.session.state.turn).toBe(before.state.turn + 1);
    expect(result.session.state.world).toMatchObject({ minutes: 1440, locationId: "home", stationaryTurns: 1 });
    expect(result.session.state.visitCounts).toEqual(before.state.visitCounts);
    expect(result.session.state.world!.people!.knownCharacterIds).toContain("ivo");
    expect(mandatoryEventStatus(f.world, result.session.state).eventId).toBe("urgent");
    expect(result.session.state.world!.progression!.events).toEqual(before.state.world!.progression!.events);
    const restored = loadNativePlayerSave(f.bundle, f.config, createNativePlayerSave(f.bundle, f.config, result.session));
    expect(restored).toEqual(result.session);
    expect(confirm(f, wait(1460))).toEqual(result);
    expect(confirm(f, wait(1440)).session.state).toEqual(result.session.state);
    expect(() => transitionWorld(f.world, restored.state, wait(1460))).toThrow("people_mandatory_event_pending");
    expect(f.act(restored, { kind: "event", id: "urgent" }).state.world!.minutes).toBe(1440);
    expect(rewindNativePlayerSession(f.bundle, f.config, restored)).toEqual(before);
  });

  it("retains short journal windows on a Journal-only World without revealing a later one", () => {
    const f = journalFixture();
    delete f.world.people;
    delete f.world.progression;
    delete f.world.economy;
    f.world.waitUntil = true;
    f.journal.locations = [];
    f.journal.objectives = [];
    f.journal.character = [];
    f.journal.entries = [
      { id: "early", title: "Crossed", text: "Observed.", when: [{ kind: "time", from: 1432, until: 1434 }] },
      { id: "late", title: "Later", text: "Not yet.", when: [{ kind: "time", from: 1446, until: 1450 }] },
    ];
    const initial = f.refresh();
    const result = confirm(f, wait(1445), initial);
    expect(inspectWorldJournal(f.world, result.session.state).entries.map(entry => entry.id)).toEqual(["early"]);
    expect(inspectWorldJournal(f.world, initial.state).entries).toEqual([]);
  });

  it.each([
    { kind: "disabled" },
    { kind: "previous-step" },
    { kind: "designated-checkpoints", passageIds: ["passage-0"], maximumCheckpoints: 3 },
  ] as const)("applies the existing $kind rewind policy to a single wait", policy => {
    const f = progressionFixture();
    f.world.waitUntil = true;
    f.refresh();
    f.config = createNativePlayerConfig({
      gameId: f.bundle.gameId,
      rewindPolicy: structuredClone(policy) as Parameters<typeof createNativePlayerConfig>[0]["rewindPolicy"],
    }, f.bundle);
    f.initial = createNativePlayerSession(f.bundle, f.config);
    const next = confirm(f, wait(1445)).session;
    if (policy.kind === "disabled") {
      expect(next.history).toEqual([]);
      expect(() => rewindNativePlayerSession(f.bundle, f.config, next)).toThrow(/No rewind checkpoint/);
    } else if (policy.kind === "designated-checkpoints") {
      // The current checkpoint is not a rewind destination. Two waits give us an earlier one.
      expect(() => rewindNativePlayerSession(f.bundle, f.config, next)).toThrow(/No earlier rewind checkpoint/);
      const second = confirm(f, wait(1450), next).session;
      expect(rewindNativePlayerSession(f.bundle, f.config, second).state).toEqual(next.state);
    } else {
      const restored = rewindNativePlayerSession(f.bundle, f.config, next);
      expect(restored.state).toEqual(f.initial.state);
    }
  });

  it("rejects a missing or stale confirmation for any changed target or session", () => {
    const f = flexiblePeople();
    const command = wait(1434);
    const check = preflightNativePlayerWorld(f.bundle, f.config, f.initial, command);
    expect(check.ready).toBe(true);
    if (!check.ready) throw new Error(check.message);
    expect(() => actNativePlayerWorld(f.bundle, f.config, f.initial, command)).toThrow(/state changed/i);
    expect(() => actNativePlayerWorld(f.bundle, f.config, f.initial, wait(1435), check.fingerprint)).toThrow(/state changed/i);
    const advanced = confirm(f, command).session;
    expect(() => actNativePlayerWorld(f.bundle, f.config, advanced, command, check.fingerprint)).toThrow(/state changed/i);
  });

  it.each(["hidden", "disabled"] as const)("rejects direct flexible commands in bounded playtests with a %s fixed wait", presentation => {
    const preview: NativePreviewStop = { stopPassageId: "stop", suppressedChoices: [], suppressedWorldCommands: [],
      playtest: { boundaryFingerprint: "0".repeat(32), restrictions: [{ kind: "wait", id: "60", presentation }] } };
    expect(() => assertPlaytestCommand(preview, wait(1490))).toThrow("Outside this preview");
    expect(() => assertPlaytestCommand(preview, wait(1477))).toThrow("Outside this preview");
    expect(() => assertPlaytestCommand(preview, { kind: "wait", minutes: 15 })).not.toThrow();
  });
});
