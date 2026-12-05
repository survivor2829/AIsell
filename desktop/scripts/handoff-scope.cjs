const fs = require("node:fs");
const assert = require("node:assert/strict");

// Both documents use stable IDs from the operation's owner. Grants are supplied
// by the operator separately from the activity being checked.
const fields = {
  wechat: ["account", "contact", "operation"],
  paid: ["account", "provider", "operation", "fen"],
  publish: ["channel", "version", "commit"],
  delete: ["targetId", "revision"]
};

function scopeKey(record) {
  const keys = record && Object.hasOwn(fields, record.kind) && fields[record.kind];
  if (!keys || Object.keys(record).length !== keys.length + 1 ||
      !keys.every(key => Object.hasOwn(record, key))) throw Error("Invalid effect scope");
  for (const key of keys) {
    if (key === "fen") {
      if (!Number.isSafeInteger(record.fen) || record.fen < 0) throw Error("Invalid amount in fen");
    } else if (typeof record[key] !== "string" || !record[key].trim()) {
      throw Error("Missing scope field: " + key);
    }
  }
  return JSON.stringify([record.kind, ...keys.filter(key => key !== "fen").map(key => record[key])]);
}

function checkEffects(grants, effects) {
  assert.ok(Array.isArray(grants) && Array.isArray(effects), "Expected grant and effect arrays");
  const allowed = new Map();
  for (const grant of grants) {
    const key = scopeKey(grant);
    if (allowed.has(key)) throw Error("Duplicate grant for the same scope");
    allowed.set(key, grant.fen ?? 0);
  }
  for (const effect of effects) {
    const key = scopeKey(effect);
    if (!allowed.has(key)) throw Error("Effect outside authorized scope: " + effect.kind);
    if (effect.kind === "paid") {
      const remaining = allowed.get(key) - effect.fen;
      if (remaining < 0) throw Error("Cumulative cost exceeds the grant");
      allowed.set(key, remaining);
    } else {
      allowed.delete(key);
    }
  }
}

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""));
}

if (require.main === module) {
  const [grants, effects, ...extra] = process.argv.slice(2);
  if (!grants || !effects || extra.length) throw Error("Usage: check:handoff -- <operator-grants.json> <effects.json>");
  checkEffects(readJson(grants), readJson(effects));
  console.log("Structured handoff scope passed");
}
function checkPublication(channel, version, commit, filename = process.env.XIAOXI_RELEASE_AUTHORIZATION_FILE) {
  if (!filename || !require("node:path").isAbsolute(filename)) {
    throw Error("Publication requires an operator grant file (XIAOXI_RELEASE_AUTHORIZATION_FILE or release:sop authorizationFile)");
  }
  checkEffects(readJson(filename), [{ kind: "publish", channel, version, commit }]);
}
module.exports = { checkEffects, readJson, checkPublication };
