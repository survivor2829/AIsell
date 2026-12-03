// Digital human failures reach the field reports (user 2026-12-03: "数字人出错也要上报"): a paid operation that fails
// logs an error event, which the failure capsules pick up; a failed window or click check does not.
const assert = require('node:assert/strict');
const { registerDigitalHumanIpc } = require('./digital-human-ipc.cjs');

(async () => {
  const handlers = new Map(), events = [];
  const failure = (code, message) => Object.assign(new Error(message), { code });
  let writeError = failure('reference_script_quota_unavailable', '今天写稿次数太多了，明天再试；也可以先直接填写文案。');
  const referenceService = new Proxy({
    writeScript: async () => { throw writeError; },
    list: () => ({ items: [] }),
    assets: () => ({ items: [] }),
    isBusy: () => false, close: async () => {}
  }, { get: (target, key) => key in target ? target[key] : () => ({}) });
  const viralPipeline = { resume() {}, close: async () => {}, isBusy: () => false, list: () => ({ items: [] }) };
  let trusted = true;
  registerDigitalHumanIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler() {} },
    referenceService, viralPipeline, referenceProvider: {}, viralScout: { isBusy: () => false, close() {} },
    isTrustedEvent: () => trusted, requireTrustedClick: async () => {},
    logger: { event: (module, event, details, options) => events.push({ module, event, details, options }) }
  });
  const call = (name, payload = {}) => handlers.get(`digital-human:${name}`)({ sender: {} }, payload);

  // A failed paid operation is reported with its code; the customer still gets the same answer.
  const failed = await call('reference-write-script', { clickToken: 'x' });
  assert.deepEqual([failed.ok, failed.code], [false, 'reference_script_quota_unavailable']);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].module, events[0].event, events[0].options.level, events[0].options.code, events[0].details.operation],
    ['digital_human', 'operation_failed', 'error', 'reference_script_quota_unavailable', 'reference-write-script']);
  assert.match(events[0].details.message, /写稿次数/);

  // Not reported: a request from outside the main window, and reading lists that never cost anything.
  trusted = false;
  await call('reference-write-script', { clickToken: 'x' });
  trusted = true;
  writeError = failure('anything', 'x');
  await call('reference-list');
  assert.equal(events.length, 1, 'untrusted senders and free reads are not reported');

  // A logger that throws never changes the answer.
  registerDigitalHumanIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler() {} },
    referenceService, viralPipeline, referenceProvider: {}, viralScout: { isBusy: () => false, close() {} },
    isTrustedEvent: () => true, requireTrustedClick: async () => {},
    logger: { event: () => { throw new Error('disk full'); } }
  });
  assert.deepEqual((await call('reference-write-script', { clickToken: 'x' })).code, 'anything');
  console.log('digital-human IPC self-check passed: paid failures reported, untrusted and free calls not, logger failure harmless');
})().catch((error) => { console.error(error); process.exit(1); });
