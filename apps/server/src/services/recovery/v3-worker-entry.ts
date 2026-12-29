import { ArtworkStoragePilot } from "@story-to-cyoa/persistence";
import { V3OperationError, V3RecoveryService } from "./v3-service.js";
import { VerifiedStageError } from "./verified-files.js";
import { deferred, type WorkerCommand, type WorkerEvent, type WorkerTask } from "./v3-worker-protocol.js";

if (!process.send || !process.argv[2]) throw new Error("recovery_v3_worker_requires_disposable_pilot");

const abort = new AbortController();
const input = deferred<boolean>();
const publication = deferred<void>();

function send(event: WorkerEvent) {
  return new Promise<void>((resolve) => {
    if (process.connected) process.send!(event, () => resolve());
    else resolve();
  });
}

async function run(task: WorkerTask) {
  let database;
  try {
    abort.signal.throwIfAborted();
    database = ArtworkStoragePilot.reopen(process.argv[2]!).openRecoveryWorker();
    const service = new V3RecoveryService(database, undefined, undefined, async () => {
      await send({ type: "ready-to-publish" });
      await publication.promise;
      abort.signal.throwIfAborted();
      return () => { void send({ type: "publication-ended" }); };
    });
    const value = task.kind === "backup" ? await service.createBackup(task.projectId, abort.signal, task.exportMode)
      : task.kind === "duplicate" ? await service.duplicate(task.projectId, task.name, task.operationId, abort.signal)
        : await service.upload(readInput(), { restore: task.restore, truncated: () => false, signal: abort.signal });
    await send({ type: "result", value });
  } catch (error) {
    const io = error as { code?: string; errcode?: number };
    await send({ type: "failure", code: io.code, errcode: io.errcode,
      message: error instanceof V3OperationError ? error.message
        : error instanceof VerifiedStageError ? "Staged recovery material changed. Retry from the original source."
          : "The recovery operation failed safely." });
  } finally {
    database?.close();
    process.stdin.destroy();
    if (process.connected) process.disconnect();
  }
}

async function* readInput() {
  for await (const chunk of process.stdin) yield chunk as Buffer;
  // Pipe EOF by itself cannot authorize a multipart upload. The parent must
  // confirm the submitted part completed without a parser limit or disconnect.
  if (!await input.promise) throw new V3OperationError("recovery_v3_upload_too_large", "The archive upload was incomplete or exceeds the pilot upload limit.");
}

function cancel() {
  abort.abort();
  input.resolve(false);
  publication.resolve();
  process.stdin.destroy();
}

let started = false;
process.on("message", (command: WorkerCommand) => {
  if (command.type === "run" && !started) {
    started = true;
    void run(command.task);
  } else if (command.type === "input") input.resolve(command.complete);
  else if (command.type === "publish") publication.resolve();
  else if (command.type === "cancel") cancel();
});
process.on("disconnect", cancel);
