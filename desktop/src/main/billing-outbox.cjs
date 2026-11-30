// 算力: how each run of a video ended, kept on disk until the gateway confirms it (the content engine keeps
// its own in content_engine/billing_outbox.py, same rules). Every run has its own billing job, so a finished
// video and a later redo are never settled together. One file per run, written before its first tagged call:
// { job, run, account, outcome, at }; an empty outcome means the run has not ended yet.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_MS = [2_000, 10_000, 30_000, 120_000, 600_000];
const OUTCOMES = new Set(["succeeded", "failed"]);

// account(): the signed-in account ("" when none). post(body): { result: "ok" | "refused" | "later", answer }.
function createBillingOutbox({ directory, account, post, retryMs = RETRY_MS }) {
  const open = new Map(); // `${account}|${job}` -> run
  const unsaved = new Map(); // file -> entry whose outcome could not be written yet
  const setAside = new Set(); // unknown under this login, or refused: not tried again until the next start
  let sending = null, again = false, timer = null, attempt = 0, closed = false;

  function runs() {
    let names = [];
    try { names = fs.readdirSync(directory).filter((name) => name.endsWith(".json")); } catch { /* none yet */ }
    return names.sort().flatMap((name) => {
      const file = path.join(directory, name);
      if (unsaved.has(file)) return [{ file, entry: unsaved.get(file) }];
      try {
        const entry = JSON.parse(fs.readFileSync(file, "utf8"));
        return entry && entry.job && entry.run ? [{ file, entry }] : [];
      } catch { return []; }
    });
  }
  function write(file, entry) {
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(entry));
    fs.renameSync(temporary, file);
  }
  const jobId = (entry) => `${entry.job}.${entry.run}`;

  // The billing job of this video's current run; "" when it cannot be kept (the call is then charged at once).
  function openRun(job) {
    const owner = account();
    if (!directory || !owner) return "";
    const key = `${owner}|${job}`;
    if (open.has(key)) return `${job}.${open.get(key)}`;
    let run = runs().find(({ entry }) => entry.job === job && entry.account === owner && !entry.outcome)?.entry.run;
    if (!run) {
      run = randomUUID().replace(/-/gu, "").slice(0, 12);
      try { write(path.join(directory, `${run}.json`), { job, run, account: owner, outcome: "", at: Date.now() }); }
      catch { return ""; }
    }
    open.set(key, run);
    return `${job}.${run}`;
  }
  function finish(job, outcome) {
    if (!directory || !OUTCOMES.has(outcome)) return;
    for (const key of [...open.keys()]) if (key.endsWith(`|${job}`)) open.delete(key);
    for (const { file, entry } of runs()) {
      if (entry.job !== job || entry.outcome) continue;
      const ended = { ...entry, outcome };
      try { write(file, ended); }
      catch { unsaved.set(file, ended); } // sent from memory; after a crash the service reports the finished video again
    }
    send();
  }
  // Videos whose end was never saved; the services report the ones that are in fact finished.
  const openJobs = () => [...new Set(runs().filter(({ entry }) => !entry.outcome).map(({ entry }) => entry.job))];

  async function pass() {
    for (const { file, entry } of runs()) {
      if (!OUTCOMES.has(entry.outcome)) continue;
      const remove = () => { unsaved.delete(file); fs.rmSync(file, { force: true }); };
      try {
        if (Date.now() - Number(entry.at || 0) > MAX_AGE_MS) { remove(); continue; }
        if (entry.account !== account() || setAside.has(file)) continue;
        const { result, answer } = await post({ jobId: jobId(entry), outcome: entry.outcome, durable: true });
        if (result === "later") return false;
        if (result === "refused" || answer?.known === false) setAside.add(file);
        else remove();
      } catch { /* a locked file: tried again next time */ }
    }
    return true;
  }
  // One sender that keeps trying until everything is delivered; a newly ended run starts it at once.
  function send() {
    if (closed || !directory) return Promise.resolve();
    if (sending) { again = true; return sending; }
    if (timer) { clearTimeout(timer); timer = null; }
    sending = (async () => {
      await null; // `sending` is set before the work starts
      let delivered;
      do { again = false; delivered = await pass().catch(() => false); } while (again && delivered);
      sending = null; // in the same step as the last look at `again`, so no request falls between
      if (delivered) attempt = 0;
      else if (!closed) {
        timer = setTimeout(() => { timer = null; void send(); }, retryMs[Math.min(attempt, retryMs.length - 1)]);
        timer.unref?.();
        attempt += 1;
      }
    })();
    return sending;
  }
  function close() { closed = true; if (timer) clearTimeout(timer); }
  return { openRun, finish, openJobs, send, close };
}

module.exports = { createBillingOutbox };
