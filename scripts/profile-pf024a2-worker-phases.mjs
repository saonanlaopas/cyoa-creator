// Opt-in preload for the disposable HTTP qualification server and its workers.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const output = process.env.CYOA_WORKER_PHASE_LOG;
const repository = process.env.CYOA_QUALIFICATION_REPO ?? process.cwd();
if (output && (process.argv[2] === "--serve" || process.argv[1]?.endsWith("/v3-worker-entry.js"))) {
  const load = (path) => import(pathToFileURL(join(repository, path)));
  const { ProjectRepository, PortableProjectRepository } = await load("packages/persistence/dist/index.js");
  const { V3RecoveryService } = await load("apps/server/dist/services/recovery/v3-service.js");
  const boundaries = [
    [PortableProjectRepository.prototype, "importRowsInTransaction"],
    [V3RecoveryService.prototype, "verifyRows"],
    [V3RecoveryService.prototype, "install"],
    [ProjectRepository.prototype, "duplicate"],
  ];
  let sequence = 0;
  const record = (entry) => appendFileSync(output, JSON.stringify({ ...entry, pid: process.pid, at: Date.now() }) + "\n");
  process.once("exit", () => record({ boundary: "usage", rssKiB: process.resourceUsage().maxRSS }));
  for (const [prototype, method] of boundaries) {
    const original = prototype[method];
    prototype[method] = function (...args) {
      const id = ++sequence, started = performance.now();
      const connection = method === "verifyRows" ? args[0] : this.database;
      const database = connection?.location?.()?.includes("validated-") ? "isolated" : "creator";
      record({ id, boundary: "start", method, database });
      try { return original.apply(this, args); }
      finally { record({ id, boundary: "end", method, database, ms: performance.now() - started }); }
    };
  }
}
