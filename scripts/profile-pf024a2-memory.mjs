// Optional --import sampler for disposable qualification workers on Linux.
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const prefix = process.env.CYOA_RECOVERY_PROFILE;
const phase = process.argv[2] === "--phase" ? process.argv[3] : "driver";
if (prefix && phase !== "driver") {
  const out = `${prefix}-${phase}.jsonl`;
  let last = 0;
  function sample(label, sql) {
    const now = performance.now();
    if (now - last < 950) return;
    last = now;
    const smaps = Object.fromEntries([...readFileSync("/proc/self/smaps_rollup", "utf8").matchAll(/^(Rss|Anonymous|Private_Dirty|Shared_Clean|Swap):\s+(\d+)/gm)].map((m) => [m[1], Number(m[2])]));
    appendFileSync(out, JSON.stringify({ label, sql: sql?.replace(/\s+/g, " ").slice(0, 180), seconds: Number((now / 1000).toFixed(3)), ...process.memoryUsage(), ...smaps }) + "\n");
  }
  const scratch = new DatabaseSync(":memory:");
  const statement = Object.getPrototypeOf(scratch.prepare("SELECT 1"));
  scratch.close();
  for (const key of ["run", "get", "all"]) {
    const original = statement[key];
    statement[key] = function (...args) {
      const result = original.apply(this, args);
      if (performance.now() - last >= 950) sample(key, this.sourceSQL);
      return result;
    };
  }
  const iterate = statement.iterate;
  statement.iterate = function* (...args) {
    for (const result of iterate.apply(this, args)) {
      if (performance.now() - last >= 950) sample("iterate", this.sourceSQL);
      yield result;
    }
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (performance.now() - last >= 950) sample("exec", sql);
    return exec.call(this, sql);
  };
  setInterval(() => sample("idle"), 1_000).unref();
}
