import {
  assertNativePlayerManualSlot, NativePlayerError, type NativePlayerManualSlot,
  type NativePlayerSave, type NativePlayerStorage,
} from "@story-to-cyoa/runtime";
import { deferredSaveCodec } from "@story-to-cyoa/runtime/deferred-publication";

const databaseName = "story-to-cyoa-deferred-player-v1";
const slots = "manualSlots";
const autosaves = "autosaves";

type Key = string | [string, string];
type EncodedSlot = Omit<NativePlayerManualSlot, "save"> & { save: ReturnType<ReturnType<typeof deferredSaveCodec>["wrap"]> };

interface Records {
  read(store: string, key: Key): Promise<unknown>;
  list(namespace: string, limit: number): Promise<unknown[]>;
  write(store: string, key: Key, value: unknown, quota?: number): Promise<void>;
  remove(key: Key): Promise<void>;
}

function range(namespace: string) {
  return IDBKeyRange.bound([namespace], [namespace, []]);
}

function storageError(error?: DOMException | null) {
  return error?.name === "QuotaExceededError"
    ? new NativePlayerError("storage_quota_exceeded", "Browser save storage quota was exceeded")
    : new NativePlayerError("storage_transaction_failed", "Browser save storage transaction failed");
}

function quotaExceeded() {
  return new NativePlayerError("storage_quota_exceeded", "Manual save-slot limit reached");
}

async function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore(slots);
      request.result.createObjectStore(autosaves);
    };
    request.onblocked = () => { blocked = true; reject(storageError()); };
    request.onerror = () => reject(storageError(request.error));
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transaction<T>(store: string, mode: IDBTransactionMode, run: (records: IDBObjectStore, done: (value: T) => void, fail: (error: Error) => void) => void) {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(store, mode);
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(storageError(tx.error));
      run(tx.objectStore(store), value => { result = value; }, reject);
    });
  } finally { database.close(); }
}

const indexedRecords: Records = {
  read: (store, key) => transaction(store, "readonly", (records, done) => {
    const request = records.get(key);
    request.onsuccess = () => done(request.result);
  }),
  list: (namespace, limit) => transaction(slots, "readonly", (records, done) => {
    const request = records.getAll(range(namespace), limit);
    request.onsuccess = () => done(request.result);
  }),
  write: (store, key, value, quota) => transaction<void>(store, "readwrite", (records, _done, fail) => {
    if (typeof key === "string" || quota === undefined) {
      records.put(value, key);
      return;
    }
    const keys = records.getAllKeys(range(key[0]), quota);
    keys.onsuccess = () => {
      if (keys.result.length >= quota && !keys.result.some(existing => Array.isArray(existing) && existing[1] === key[1])) {
        fail(quotaExceeded());
        records.transaction.abort();
        return;
      }
      records.put(value, key);
    };
  }),
  remove: key => transaction(slots, "readwrite", records => { records.delete(key); }),
};

class SessionRecords implements Records {
  private autosave: unknown;
  private readonly manual = new Map<string, unknown>();
  async read() { return this.autosave; }
  async list() { return [...this.manual.values()]; }
  async write(_store: string, key: Key, value: unknown, quota?: number) {
    if (typeof key === "string") {
      this.autosave = value;
      return;
    }
    const id = key[1];
    if (quota !== undefined && !this.manual.has(id) && this.manual.size >= quota) throw quotaExceeded();
    this.manual.set(id, value);
  }
  async remove(key: Key) { if (typeof key !== "string") this.manual.delete(key[1]); }
}

export async function deferredStorage(namespace: string, configFingerprint: string, quota: number) {
  let records: Records = indexedRecords;
  let persistent = true;
  try { (await openDatabase()).close(); }
  catch { records = new SessionRecords(); persistent = false; }
  const codec = deferredSaveCodec(namespace, configFingerprint);
  const storage: NativePlayerStorage = {
    install: async () => { throw new Error("Deferred players load only verified publication data."); },
    readInstallation: async () => null,
    writeAutosave: async (_gameId, _fingerprint, value: NativePlayerSave) => {
      await records.write(autosaves, namespace, codec.wrap(value));
    },
    readAutosave: async () => {
      const value = await records.read(autosaves, namespace);
      if (value === undefined) return null;
      try { return codec.unwrap(value); }
      catch { return { invalidDeferredSave: true }; } // Native recovery retains the unreadable autosave.
    },
    writeManualSlot: async value => {
      const slot = assertNativePlayerManualSlot(value);
      await records.write(slots, [namespace, slot.slotId], { ...slot, save: codec.wrap(slot.save) }, quota);
    },
    listManualSlots: async () => (await records.list(namespace, quota)).map(raw => {
      try {
        const slot = raw as EncodedSlot;
        return { ...slot, save: codec.unwrap(slot.save) };
      } catch { return { invalidDeferredSlot: true }; }
    }),
    deleteManualSlot: async (_gameId, slotId) => { await records.remove([namespace, slotId]); },
  };
  return { storage, persistent };
}
