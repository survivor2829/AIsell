"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

const desktopDir = path.resolve(__dirname, "../..");

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave1-ux-"));
  try {
    // 1. FeedbackCenter pagination persistence guard
    const fbSource = fs.readFileSync(path.join(desktopDir, "src/renderer/FeedbackCenter.tsx"), "utf8");
    assert.match(fbSource, /communityOffsetRef\.current = offset/, "loadPublic must persist requested offset");
    assert.match(fbSource, /adminOffsetRef\.current = offset/, "loadAdmin must persist requested offset");
    assert.match(fbSource, /loadPublic\(communityOffsetRef\.current\)/, "auto-refresh must refresh current community page");
    assert.match(fbSource, /loadAdmin\(adminOffsetRef\.current\)/, "auto-refresh must refresh current admin page");

    // 2. WeChat workflow minimize (keep taskbar) & restore on showMain / tray click
    const handlers = new Map();
    const events = [];
    let minimized = false;
    const mainWindow = {
      isDestroyed: () => false,
      isMinimized: () => minimized,
      minimize: () => { minimized = true; events.push("minimize"); },
      restore: () => { minimized = false; events.push("restore"); },
      show: () => { events.push("show"); },
      hide: () => { events.push("hide"); },
      focus: () => { events.push("focus"); },
      setProgressBar: () => {},
      webContents: { send() {} }
    };
    class FakeTray extends EventEmitter {
      constructor() { super(); }
      setToolTip() {}
      setContextMenu() {}
      destroy() {}
    }
    class FakeBrowserWindow extends EventEmitter {
      constructor() {
        super();
        this.webContents = Object.assign(new EventEmitter(), {
          setWindowOpenHandler() {},
          send() {},
          executeJavaScript: async () => true
        });
      }
      isDestroyed() { return false; }
      isVisible() { return false; }
      getPosition() { return [0, 0]; }
      setBounds() {}
      setSize() {}
      getSize() { return [400, 260]; }
      setMenu() {}
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setContentProtection() {}
      showInactive() {}
      hide() {}
      loadFile() { return Promise.resolve(); }
      destroy() { this.emit("closed"); }
    }
    const fakeElectron = {
      ipcMain: {
        handle: (ch, fn) => handlers.set(ch, fn),
        on: () => {},
        removeHandler: (ch) => handlers.delete(ch)
      },
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 0, width: 1120, height: 720 } }),
        getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1120, height: 720 }, workArea: { x: 0, y: 0, width: 1120, height: 720 } }],
        getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1120, height: 720 }, workArea: { x: 0, y: 0, width: 1120, height: 720 } }),
        on: () => {},
        removeListener: () => {}
      },
      Menu: { buildFromTemplate: () => ({}) },
      Tray: FakeTray,
      BrowserWindow: FakeBrowserWindow
    };
    const wfRoot = path.join(tempRoot, "wf");
    fs.mkdirSync(wfRoot, { recursive: true });
    const { registerWechatWorkflowIpc } = require("./wechat-workflow-ipc.cjs");
    const wf = registerWechatWorkflowIpc({
      rootDir: wfRoot,
      autoReplyDir: path.join(wfRoot, "reply"),
      activeTouchDir: path.join(wfRoot, "touch"),
      momentsDir: path.join(wfRoot, "moments"),
      autoSchedule: false,
      getAccount: () => "test-account",
      getMainWindow: () => mainWindow,
      preloadPath: __filename,
      rendererPath: __filename,
      electron: fakeElectron
    });
    await wf.showFloating();
    assert.ok(events.includes("minimize"), "showFloating must minimize real mainWindow instead of hiding it from taskbar");
    assert.equal(events.includes("hide"), false, "real mainWindow with minimize must not be hidden from taskbar");
    assert.equal(minimized, true);

    await handlers.get("wechat-workflow:show-main")({ sender: mainWindow.webContents });
    assert.equal(minimized, false, "showMain must restore minimized mainWindow");
    assert.ok(events.includes("restore") && events.includes("show") && events.includes("focus"));
    await wf.dispose();

    // 3. Product detail download settings, friendly location, custom dir subfolder & debounced auto-open
    const {
      formatFriendlyLocation,
      readDownloadSettings,
      registerProductDetailDownloads,
      saveDownloadSettings
    } = require("./product-detail-download.cjs");
    const settingsFile = path.join(tempRoot, "pd-settings.json");
    assert.deepEqual(readDownloadSettings(settingsFile), { exportDir: "", autoOpenFolder: true });
    const customRoot = path.join(tempRoot, "Desktop", "我的详情图导出");
    saveDownloadSettings(settingsFile, { exportDir: customRoot, autoOpenFolder: true });
    assert.deepEqual(readDownloadSettings(settingsFile), { exportDir: path.resolve(customRoot), autoOpenFolder: true });

    const desktopDirFake = path.join(tempRoot, "Desktop");
    const picsDirFake = path.join(tempRoot, "Pictures");
    assert.equal(
      formatFriendlyLocation({ rootDir: path.join(picsDirFake, "小玺产品详情图"), folderName: "洗地机X1", picturesDir: picsDirFake, desktopDir: desktopDirFake }),
      "此电脑 → 图片 → 小玺产品详情图 → 洗地机X1"
    );
    assert.equal(
      formatFriendlyLocation({ rootDir: customRoot, folderName: "洗地机X1", picturesDir: picsDirFake, desktopDir: desktopDirFake }),
      "桌面 → 我的详情图导出 → 洗地机X1"
    );

    const dlSession = new EventEmitter();
    const sentDl = [];
    const openedDirs = [];
    let currentClock = 1_000_000;
    const dlReg = registerProductDetailDownloads({
      session: dlSession,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (_ch, p) => sentDl.push(p) } }),
      getProductDetailOrigin: () => "http://localhost:43123",
      getDesktopPath: () => desktopDirFake,
      getExportRoot: () => readDownloadSettings(settingsFile).exportDir,
      formatLocation: (rootDir, folderName) => formatFriendlyLocation({ rootDir, folderName, picturesDir: picsDirFake, desktopDir: desktopDirFake }),
      shouldAutoOpenFolder: () => readDownloadSettings(settingsFile).autoOpenFolder,
      onCompletedFolder: (dir) => openedDirs.push(dir),
      autoOpenDebounceMs: 3000,
      now: () => new Date(currentClock)
    });
    const fakeWin = dlSession; // unused check below matches window.webContents
    const mockWindow = { isDestroyed: () => false, webContents: { send: (_ch, p) => sentDl.push(p) } };
    dlSession.removeAllListeners("will-download");
    dlReg.dispose();

    const dlReg2 = registerProductDetailDownloads({
      session: dlSession,
      getMainWindow: () => mockWindow,
      getProductDetailOrigin: () => "http://localhost:43123",
      getDesktopPath: () => desktopDirFake,
      getExportRoot: () => readDownloadSettings(settingsFile).exportDir,
      formatLocation: (rootDir, folderName) => formatFriendlyLocation({ rootDir, folderName, picturesDir: picsDirFake, desktopDir: desktopDirFake }),
      shouldAutoOpenFolder: () => readDownloadSettings(settingsFile).autoOpenFolder,
      onCompletedFolder: (dir) => openedDirs.push(dir),
      now: () => new Date(currentClock)
    });

    const emitDl = (filename) => {
      const item = Object.assign(new EventEmitter(), {
        savePath: "",
        getURL: () => `http://localhost:43123/${encodeURIComponent(filename)}`,
        getFilename: () => filename,
        setSavePath: (p) => { item.savePath = p; }
      });
      dlSession.emit("will-download", { preventDefault() {} }, item, mockWindow.webContents);
      return item;
    };
    const first = emitDl("洗地机X1_长图.png");
    assert.equal(first.savePath, path.join(path.resolve(customRoot), "洗地机X1", "洗地机X1_长图.png"));
    fs.writeFileSync(first.savePath, "png");
    first.emit("done", {}, "completed");
    assert.equal(openedDirs.length, 1);
    assert.equal(openedDirs[0], path.join(path.resolve(customRoot), "洗地机X1"));
    assert.equal(dlReg2.savedFolder(""), path.join(path.resolve(customRoot), "洗地机X1"));

    // Feedback 62450865: fourteen pictures of one download, seconds apart, open the folder once.
    for (let picture = 1; picture <= 14; picture += 1) { currentClock += 8000; emitDl(`洗地机X1_详情图_${picture}.png`).emit("done", {}, "completed"); }
    assert.equal(openedDirs.length, 1);
    const second = emitDl("洗地机X1_主图1.png");
    second.emit("done", {}, "completed");
    assert.equal(openedDirs.length, 1);
    currentClock += 61_000; // A later download opens it again.
    const third = emitDl("洗地机X1_主图2.png");
    third.emit("done", {}, "completed");
    assert.equal(openedDirs.length, 2);
    dlReg2.dispose();

    console.log("wave1-ux-quickwins self-check passed");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
