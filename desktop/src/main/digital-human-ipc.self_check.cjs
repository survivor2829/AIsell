// Digital human failures reach the field reports (user 2026-12-03: "数字人出错也要上报"): a paid operation that fails
// writes an error entry through the real diagnostics logger, which the failure capsules subscribe to. A failed window
// check, a free read and a form the customer has not finished do not open a report.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerDigitalHumanIpc, DIGITAL_HUMAN_CHANNELS } = require('./digital-human-ipc.cjs');
const { createDiagnosticLogger } = require('./diagnostics.cjs');


function replayBridge(rows, blocked) {
  return async (url, init) => {
    const route = new URL(url);
    assert.equal(route.origin, 'http://127.0.0.1:19825');
    if (route.pathname === '/status') return Response.json({ extensionConnected: true });
    assert.equal(route.pathname, '/command');
    const command = JSON.parse(init.body);
    if (command.action === 'navigate') return Response.json({ ok: true, page: command.url });
    assert.equal(command.action, 'exec');
    const page = new URL(command.page);
    const platform = page.hostname === 'www.douyin.com' ? 'douyin' : 'xiaohongshu';
    if (blocked.has(platform)) throw Error("Bearer fixture-private C:/fixture-private/source");
    const row = rows[platform];
    const detail = page.href === row.url;
    assert.ok(detail || page.pathname.includes('search'));
    return Response.json({ ok: true, data: { items: [{ ...row, body: detail ? row.body : '',
      localPath: 'C:/fixture-private/source', token: 'fixture-private', metrics: { ...row.metrics, extra: 'fixture-private' } }] } });
  };
}

async function checkSourceReplayAndEditionExport(root) {
  const sample = require('../../scripts/fixtures/narration-sources-889aabdf.json');
  const { createNarrationSources } = require('./narration-sources.cjs');
  const { createDigitalHumanApi } = require('./digital-human-preload.cjs');
  const { plainRenderer } = require('../shared/plain-words.cjs');
  const { mock } = require('node:test');
  const dir = path.join(root, 'viral-library');
  fs.mkdirSync(dir);
  const transcript = '这是一段本地验收用的原口播，仅供内部导出文件，不应进入客户响应。';
  const item = { id: '1', title: '选型参考', platform: 'douyin', tags: [], metrics: { likes: 2 } };
  fs.writeFileSync(path.join(dir, 'last-scan.json'), JSON.stringify({ items: [item], removed: [], stats: { collected: 1 } }));
  let reads = 0;
  const blocked = new Set();
  // Run through the same preload, sender check, source service and export handler as the app.
  for (const edition of ['pilot', 'development']) {
    // Use the packaged edition resolver even when a shell supplies the opposite edition.
    const filename = require.resolve('./edition.cjs');
    const packaged = { exports: {} };
    require('node:vm').runInNewContext(fs.readFileSync(filename, 'utf8'), {
      __dirname, module: packaged, process: { env: { XIAOXI_EDITION: edition === 'pilot' ? 'development' : 'pilot' } },
      require: id => {
        if (id === 'electron') return { app: { isPackaged: true } };
        if (id === 'node:fs') return { existsSync: fs.existsSync, readFileSync: marker => {
          assert.equal(marker, path.resolve(__dirname, '../../dist/build-edition.json'));
          return JSON.stringify({ edition });
        } };
        return require(id);
      }
    }, { filename });
    const { developmentEdition } = packaged.exports;
    assert.equal(developmentEdition, edition === 'development');
    const rows = structuredClone(sample.rows);
    const handlers = new Map(), webContents = { mainFrame: {} };
    const registration = registerDigitalHumanIpc({ rootDir: root, developmentEdition,
      ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
      getMainWindow: () => ({ webContents }),
      narrationSources: createNarrationSources({ fetchImpl: replayBridge(rows, blocked) }),
      viralPipeline: { resume() {}, close() {}, libraryTranscripts() { reads++; return [{ sourceId: '1', transcript }]; } }
    });
    const invoke = (key, payload) => handlers.get(key)({ sender: webContents, senderFrame: webContents.mainFrame }, payload);
    const api = createDigitalHumanApi(plainRenderer({ invoke })).reference;
    try {
      if (!developmentEdition) {
        mock.timers.enable({ apis: ['Date'], now: Date.parse(sample.clock) });
        try {
          assert.deepEqual(await api.sourceStatus(), { ok: true, data: sample.status });
          assert.deepEqual(await api.sourceSearch({ query: '选型', days: 30 }), { ok: true, data: sample.search });
          assert.deepEqual(await api.sourceRead({ platform: 'xiaohongshu', url: sample.read.url }), { ok: true, data: sample.read });
          // The bridge only serves the body when navigation uses the original signed URL.
          const publicUrl = sample.read.url + '?xsec_source=pc_search';
          rows.xiaohongshu.url = publicUrl + '&xsec_token=fixture-link-access';
          const search = await api.sourceSearch({ query: '选型', days: 30 });
          assert.equal(search.ok, true);
          const selected = search.data.groups[1].unverified[0];
          assert.equal(selected.url, publicUrl);
          const read = await api.sourceRead({ platform: selected.platform, url: selected.url });
          assert.deepEqual(read, { ok: true, data: { ...sample.read, url: publicUrl } });
          assert.doesNotMatch(JSON.stringify([search, read]), /xsec_token|fixture-link-access/);
          // A platform error is nested inside a successful search response.
          blocked.add('xiaohongshu');
          const partial = await api.sourceSearch({ query: '选型', days: 30 });
          assert.equal(partial.ok, true);
          assert.deepEqual(partial.data.groups[0], sample.search.groups[0]);
          assert.equal(partial.data.groups[1].status, '待连接或核实');
          assert.doesNotMatch(JSON.stringify(partial.data.groups[1]), /fixture-private/);
        } finally { mock.timers.reset(); }
        const refused = await api.viralLibraryExport();
        assert.deepEqual(refused, { ok: false, code: 'viral_library_internal_only', error: '这是内部功能。' });
        assert.deepEqual(await invoke(DIGITAL_HUMAN_CHANNELS['reference-viral-library-export'], { developmentEdition: true }), refused);
        assert.equal(reads, 0);
        assert.deepEqual(fs.readdirSync(dir), ['last-scan.json']);
      } else {
        const result = await api.viralLibraryExport();
        assert.equal(result.ok, true);
        const file = result.data.file;
        assert.ok(path.isAbsolute(file));
        assert.equal(path.dirname(file), dir);
        assert.match(path.basename(file), /^library-[\w-]+\.json$/u);
        assert.deepEqual(result.data, { file, items: 1, collected: 1 });
        assert.equal(JSON.parse(fs.readFileSync(file)).items[0].transcript, transcript);
        assert.equal(reads, 1);
      }
    } finally { await registration.close(); }
  }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-ipc-'));
  await checkSourceReplayAndEditionExport(root);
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
