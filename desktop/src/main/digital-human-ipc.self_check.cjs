// Digital human failures reach the field reports (user 2026-12-03: "数字人出错也要上报"): a paid operation that fails
// writes an error entry through the real diagnostics logger, which the failure capsules subscribe to. A failed window
// check, a free read and a form the customer has not finished do not open a report.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerDigitalHumanIpc, DIGITAL_HUMAN_CHANNELS } = require('./digital-human-ipc.cjs');
const { createDiagnosticLogger } = require('./diagnostics.cjs');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-ipc-'));
  const logger = createDiagnosticLogger({ rootDir: root });
  const entries = [];
  logger.subscribe((entry) => entries.push(entry));
  const failure = (code, message) => Object.assign(new Error(message), { code });
  let writeError = failure('reference_script_quota_unavailable', '今天写稿次数太多了，明天再试；也可以先直接填写文案。');
  let listError = null;
  const referenceService = new Proxy({
    writeScript: async () => { throw writeError; },
    list: () => { if (listError) throw listError; return { items: [] }; },
    isBusy: () => false, close: async () => {}
  }, { get: (target, key) => key in target ? target[key] : () => ({}) });
  const viralPipeline = { resume() {}, close: async () => {}, isBusy: () => false };
  let trusted = true;
  const register = (log) => {
    const handlers = new Map();
    registerDigitalHumanIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler() {} },
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['本人.mp4'] }) },
      referenceService, viralPipeline, referenceProvider: {}, viralScout: { isBusy: () => false, close() {} },
      isTrustedEvent: () => trusted, requireTrustedClick: async () => {}, logger: log });
    assert.deepEqual([...handlers.keys()].sort(), Object.values(DIGITAL_HUMAN_CHANNELS).sort());
    return (name, payload = {}) => handlers.get(`digital-human:${name}`)({ sender: {} }, payload);
  };
  const call = register(logger);
  const reported = () => entries.filter((e) => e.module === 'digital_human' && e.event === 'operation_failed');

  // A failed paid operation is an error entry with its code; the customer still gets the same answer.
  const failed = await call('reference-write-script', { clickToken: 'x' });
  assert.deepEqual([failed.ok, failed.code], [false, 'reference_script_quota_unavailable']);
  assert.equal(reported().length, 1);
  assert.deepEqual([reported()[0].level, reported()[0].code, reported()[0].details.action, reported()[0].details.code],
    ['error', 'reference_script_quota_unavailable', 'reference-write-script', 'reference_script_quota_unavailable']);
  // A second operation failing the same way is its own entry.
  writeError = failure('reference_script_quota_unavailable', 'x');
  referenceService.importVideo = async () => { throw writeError; };
  await call('reference-import');
  assert.deepEqual(reported().map((e) => e.details.action), ['reference-write-script', 'reference-import']);

  // An unfinished form is a warning, not a problem report.
  writeError = failure('reference_script_mode_invalid', '先写好要润色的口播稿。');
  await call('reference-write-script', { clickToken: 'x' });
  assert.equal(reported().at(-1).level, 'warn');

  // Not reported: a request from outside the main window, and a free read that fails.
  const before = reported().length;
  trusted = false;
  for (const name of Object.keys(DIGITAL_HUMAN_CHANNELS))
    assert.equal((await call(name)).code, 'digital_human_untrusted_sender');
  trusted = true;
  listError = failure('reference_list_broken', 'x');
  assert.equal((await call('reference-list')).ok, false);
  assert.equal(reported().length, before, 'untrusted senders and free reads are not reported');

  listError = failure('C:/private/fixture', 'Bearer fixture-auth token=fixture-token C:/fixture/file');
  const safe = await call('reference-list');
  assert.equal(safe.code, 'digital_human_operation_failed');
  assert.doesNotMatch(JSON.stringify(safe), /fixture/);
  // A logger that throws never changes the answer.
  writeError = failure('anything', 'x');
  const broken = register({ event: () => { throw new Error('disk full'); } });
  assert.equal((await broken('reference-write-script', { clickToken: 'x' })).code, 'anything');
  fs.rmSync(root, { recursive: true, force: true });
  console.log('digital-human IPC self-check passed: paid failures reported through the real logger, unfinished forms warn, untrusted and free calls not, logger failure harmless');
})().catch((error) => { console.error(error); process.exit(1); });
