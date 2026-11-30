const assert = require("node:assert/strict");
const { serviceRollbackDecision } = require("./component-paths.cjs");

// Only files that are missing or cannot be launched undo the version. A service that is slow or exits early
// shows its own error and retry: undoing a working version for it sent customers back again and again
// (product detail 2026-10-29, 8a275cd0 2026-11-18, b070e34b 2026-11-29), and the previous version usually
// ran the same service files anyway.
for (const code of ["PRODUCT_DETAIL_SPAWN_FAILED", "CONTENT_ENGINE_RUNTIME_UNAVAILABLE"]) {
  assert.deepEqual(serviceRollbackDecision(code), { rollback: true, basis: "service_files_broken" }, code);
}
// A pipe breaks when the process dies while running; a runtime link lives in the data folder the previous version shares.
for (const code of ["PRODUCT_DETAIL_START_TIMEOUT", "CONTENT_ENGINE_START_TIMEOUT", "PRODUCT_DETAIL_EXITED", "CONTENT_ENGINE_EXITED", "CONTENT_ENGINE_PIPE_FAILED", "PRODUCT_DETAIL_RUNTIME_LINK_FAILED"]) {
  for (let launch = 0; launch < 5; launch += 1) {
    assert.deepEqual(serviceRollbackDecision(code), { rollback: false, basis: "service_start_failed" }, code + ", however often");
  }
}
assert.deepEqual(serviceRollbackDecision("PRODUCT_DETAIL_READY_INVALID"), { rollback: false, basis: "not_a_start_failure" });
assert.equal(serviceRollbackDecision("").rollback, false);
console.log("component service rollback self-check passed: only broken service files restore the previous version");
