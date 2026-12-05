const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const desktop = path.resolve(__dirname, "..");
const stages = ["check:clean-runtime", "check:edition-boundaries", "check:deepseek-api",
  "check:provider-gateway", "build:test", "check:self"];

function revision() {
  const git = (...args) => execFileSync("git", args, { cwd: desktop, encoding: "utf8" }).trim();
  return { commit: git("rev-parse", "HEAD"), clean: git("status", "--porcelain") === "" };
}

function complete(record, current) {
  return record.source.clean && current.clean && record.source.commit === current.commit &&
    record.checks.length === stages.length &&
    stages.every((name, i) => record.checks[i].name === name && record.checks[i].exitCode === 0);
}

function main() {
  const npm = process.env.npm_execpath;
  if (!npm) throw Error("Run with npm run check:local");
  const parent = path.join(desktop, ".build", "local-checks");
  fs.mkdirSync(parent, { recursive: true });
  const filename = path.join(fs.mkdtempSync(path.join(parent, "run-")), "receipt.json");
  const record = { source: revision(), checks: [], automaticChecksPassed: false };
  const save = () => fs.writeFileSync(filename, JSON.stringify(record, null, 2) + "\n");
  save();
  console.log("Local check receipt: " + filename);
  for (const name of stages) {
    const result = spawnSync(process.execPath, [npm, "run", name], { cwd: desktop, stdio: "inherit" });
    record.checks.push({ name, exitCode: result.status });
    save();
    if (result.status !== 0) throw result.error || Error(name + " failed");
  }
  record.automaticChecksPassed = complete(record, revision());
  save();
  if (!record.automaticChecksPassed) throw Error("Checks passed but the checkout was dirty or changed; see " + filename);
  console.log("All local checks passed for " + record.source.commit);
}

if (require.main === module) main();
module.exports = { complete, stages };
