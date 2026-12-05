const assert = require("node:assert/strict");
const { checkEffects, checkPublication } = require("./handoff-scope.cjs");
const { complete, stages } = require("./local-checks.cjs");

const grants = [
  { kind: "wechat", account: "a", contact: "c", operation: "send" },
  { kind: "paid", account: "a", provider: "p", operation: "generate", fen: 10 },
  { kind: "publish", channel: "test", version: "1.2.3", commit: "abc" },
  { kind: "delete", targetId: "temporary-result", revision: "v1" }
];
checkEffects(grants, grants);
for (const grant of grants) {
  for (const field of Object.keys(grant).filter(field => field !== "kind")) {
    const value = field === "fen" ? 11 : grant[field] + "-other";
    assert.throws(() => checkEffects(grants, [{ ...grant, [field]: value }]));
  }
}
assert.throws(() => checkEffects(grants, [grants[1], grants[1]]));
assert.throws(() => checkEffects(grants, [grants[0], grants[0]]));
assert.throws(() => checkEffects([], [grants[0]]));
assert.throws(() => checkEffects([grants[0], grants[0]], []));
const fs = require("node:fs");
const path = require("node:path");
const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "handoff-grant-"));
const file = path.join(tmp, "grant.json");
try {
  fs.writeFileSync(file, JSON.stringify([grants[2]]));
  checkPublication("test", "1.2.3", "abc", file);
  assert.throws(() => checkPublication("public", "1.2.3", "abc", file));
  assert.throws(() => checkPublication("test", "1.2.3", "abc", ""));
} finally {
  fs.unlinkSync(file);
  fs.rmdirSync(tmp);
}
const source = { clean: true, commit: "abc" };
const checks = stages.map(name => ({ name, exitCode: 0 }));
assert.equal(complete({ source, checks }, source), true);
for (const invalid of [checks.slice(1), [...checks.slice(1), checks[0]],
  [...checks.slice(1), checks[1]], checks.map(check => ({ ...check, exitCode: null }))]) {
  assert.equal(complete({ source, checks: invalid }, source), false);
}
assert.equal(complete({ source, checks }, { ...source, clean: false }), false);
assert.equal(complete({ source, checks }, { ...source, commit: "def" }), false);
async function verifySmokeManifest() {
  const { smokeManifest } = require("./build-cloud-smoke.cjs");
  const fixture = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "smoke-scope-"));
  const grantFile = path.join(fixture, "grant.json");
  try {
    fs.writeFileSync(grantFile, JSON.stringify([{ kind: "publish", channel: "smoke", version: "0.1.1", commit: "abc" }]));
    const manifest = await smokeManifest(__filename, "0.1.1", "abc");
    checkPublication("smoke", manifest.version, manifest.installerBuildCommit, grantFile);
    assert.throws(() => checkPublication("test", manifest.version, manifest.installerBuildCommit, grantFile));
  } finally {
    fs.unlinkSync(grantFile);
    fs.rmdirSync(fixture);
  }
}
verifySmokeManifest().then(() => console.log("Handoff scope, smoke manifest and local check receipts passed"))
  .catch(error => { console.error(error); process.exitCode = 1; });
