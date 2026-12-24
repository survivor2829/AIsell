// Is something full screen or being presented (a film, a meeting, slides)? Someone may be watching without
// touching the mouse, so nothing may take the screen then. A running screen saver counts too: WeChat cannot be
// seen behind it. Rejects when Windows cannot say.
const { execFile } = require("node:child_process");
const SCRIPT = `Add-Type -Namespace X -Name S -MemberDefinition '[DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);'
$s = 0; if ([X.S]::SHQueryUserNotificationState([ref]$s) -ne 0) { exit 1 }; [Console]::Out.Write($s)`;
// 5: accepts notifications, 6: quiet time after a new Windows install, 7: a Store app is in front.
const FREE = new Set(["5", "6", "7"]);
const PRESENTING = new Set(["2", "3", "4"]);
function screenState({ run = execFile, platform = process.platform } = {}) {
  if (platform !== "win32") return Promise.resolve("5");
  return new Promise((resolve, reject) => {
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 30_000 }, (error, stdout) => {
        const state = String(stdout || "").trim();
        if (error || !/^[1-9]$/u.test(state)) reject(Object.assign(new Error("screen_state_unavailable"), { code: "screen_state_unavailable", cause: error }));
        else resolve(state);
      });
  });
}
const screenBusy = async (options) => !FREE.has(await screenState(options));
// Only a film, a game or a presentation: not the lock screen or a screen saver.
const presenting = async (options) => PRESENTING.has(await screenState(options));
module.exports = { screenBusy, presenting };
