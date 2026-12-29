import type { RecoveryManifest } from "./v3-format.js";
import type { V3RecoveryService } from "./v3-service.js";

export type UploadOptions = Parameters<V3RecoveryService["upload"]>[1];
export type WorkerTask =
  | { kind: "backup"; projectId: string; exportMode?: RecoveryManifest["exportMode"] }
  | { kind: "upload"; restore?: UploadOptions["restore"] }
  | { kind: "duplicate"; projectId: string; name?: string; operationId?: string };

export type WorkerCommand =
  | { type: "run"; task: WorkerTask }
  | { type: "input"; complete: boolean }
  | { type: "publish" }
  | { type: "cancel" };

export type WorkerEvent =
  | { type: "ready-to-publish" }
  | { type: "publication-ended" }
  | { type: "result"; value: unknown }
  | { type: "failure"; code?: string; errcode?: number; message: string };

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}
