import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { StoryDatabase } from "@story-to-cyoa/persistence";
import { V3OperationError, type V3RecoveryService } from "./v3-service.js";
import { deferred, type UploadOptions, type WorkerCommand, type WorkerEvent, type WorkerTask } from "./v3-worker-protocol.js";

const workerEntry = new URL("./v3-worker-entry.js", import.meta.url);
const cancellationGraceMs = 750;
const authoringWaitMs = 2_000;

export class V3RecoveryWorkers {
  private readonly children = new Map<ChildProcess, { cancel: () => void; finished: Promise<void> }>();
  private readonly readyToPublish = new Set<ChildProcess>();
  private publisher?: ChildProcess;
  private publicationFinished = deferred<void>();
  private closing = false;

  constructor(private readonly directory: string, private readonly database: StoryDatabase, private readonly service: V3RecoveryService) {}

  createBackup(...[projectId, signal, exportMode]: Parameters<V3RecoveryService["createBackup"]>): ReturnType<V3RecoveryService["createBackup"]> {
    return this.run({ kind: "backup", projectId, exportMode }, signal);
  }

  upload(source: AsyncIterable<Buffer>, options: UploadOptions): ReturnType<V3RecoveryService["upload"]> {
    return this.run({ kind: "upload", restore: options.restore }, options.signal, { source, truncated: options.truncated });
  }

  duplicate(...[projectId, name, operationId, signal]: Parameters<V3RecoveryService["duplicate"]>): ReturnType<V3RecoveryService["duplicate"]> {
    return this.run({ kind: "duplicate", projectId, name, operationId }, signal);
  }

  async waitForAuthoring(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.publisher) return true;
    const timeout = new AbortController();
    try {
      return await Promise.race([
        this.publicationFinished.promise.then(() => true),
        delay(authoringWaitMs, false, { signal: AbortSignal.any([signal, timeout.signal]) }),
      ]);
    } finally { timeout.abort(); }
  }

  private send(child: ChildProcess, command: WorkerCommand) {
    if (child.connected) child.send(command, () => {});
  }

  private grantPublication() {
    if (this.publisher || this.closing) return;
    for (const child of this.readyToPublish) {
      this.readyToPublish.delete(child);
      if (!child.connected) continue;
      this.publisher = child;
      // New writes await the permit outside the HTTP loop; a handler that
      // already yielded before the permit was granted must also fail promptly.
      this.database.exec("PRAGMA busy_timeout=50");
      this.send(child, { type: "publish" });
      return;
    }
    this.publicationFinished.resolve();
    this.publicationFinished = deferred<void>();
  }

  private release(child: ChildProcess) {
    this.readyToPublish.delete(child);
    if (child === this.publisher) {
      this.publisher = undefined;
      this.database.exec("PRAGMA busy_timeout=2000");
      this.grantPublication();
    }
  }

  async close() {
    this.closing = true;
    await Promise.all([...this.children.values()].map(({ cancel, finished }) => {
      cancel();
      return finished;
    }));
  }

  private async run<T>(task: WorkerTask, signal?: AbortSignal, upload?: { source: AsyncIterable<Buffer>; truncated: () => boolean }): Promise<T> {
    signal?.throwIfAborted();
    if (this.children.size >= 2 || this.closing) {
      throw new V3OperationError("recovery_v3_busy", "Two recovery operations are active. Retry when one finishes.");
    }
    const compiled = existsSync(workerEntry);
    const entry = compiled ? workerEntry : new URL("./v3-worker-entry.ts", import.meta.url);
    const execArgv = ["--max-old-space-size=192"];
    if (!compiled) execArgv.push("--conditions=development", "--import", createRequire(import.meta.url).resolve("tsx"));
    const child = fork(fileURLToPath(entry), [this.directory], { execArgv, stdio: [upload ? "pipe" : "ignore", "ignore", "ignore", "ipc"] });
    const finished = deferred<void>();
    const transfer = new AbortController();
    let event: Extract<WorkerEvent, { type: "result" | "failure" }> | undefined;
    let interrupted = false, force: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      interrupted = true;
      this.readyToPublish.delete(child);
      this.send(child, { type: "cancel" });
      transfer.abort();
      force ??= setTimeout(() => child.kill("SIGKILL"), cancellationGraceMs).unref();
    };
    this.children.set(child, { cancel, finished: finished.promise });
    const exited = new Promise<{ code: number | null; terminated: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, terminated) => resolve({ code, terminated }));
    });
    child.on("error", () => {});
    child.on("message", (message: WorkerEvent) => {
      if (message.type === "ready-to-publish") {
        if (interrupted || this.closing) return;
        this.readyToPublish.add(child);
        this.grantPublication();
      } else if (message.type === "publication-ended") this.release(child);
      else event = message;
    });
    signal?.addEventListener("abort", cancel, { once: true });
    this.send(child, { type: "run", task });
    const piping = upload && pipeline(Readable.from(upload.source, { objectMode: false }), child.stdin!, { signal: transfer.signal })
      .then(() => this.send(child, { type: "input", complete: !upload.truncated() }),
        () => this.send(child, { type: "input", complete: false }));
    try {
      const result = await exited;
      transfer.abort();
      await piping;
      if (child.pid && (result.code !== 0 || interrupted)) await this.service.reapInterruptedWorker(child.pid);
      signal?.throwIfAborted();
      if (event?.type === "failure") throw Object.assign(new V3OperationError(event.code ?? "recovery_v3_worker_failed", event.message), { errcode: event.errcode });
      if (result.code === 0 && event?.type === "result") return event.value as T;
      throw new V3OperationError("recovery_v3_worker_failed", "Recovery stopped. Retry the same operation to check its outcome.");
    } finally {
      clearTimeout(force);
      signal?.removeEventListener("abort", cancel);
      this.release(child);
      this.children.delete(child);
      finished.resolve();
    }
  }
}
