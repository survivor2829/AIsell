const assert = require("node:assert/strict");
const { createAutoUpdate } = require("./update-auto.cjs");

(async () => {
  let clock = 0, idle = 0, busy = false, state = { stage: "ready", updateRequested: false }, requests = 0, cancels = 0, installs = 0, waiting = "", reading = false, claimable = true, film = false, films = 0, back = false, stuck = false;
  const auto = createAutoUpdate({
    controller: { status: () => state }, now: () => clock, idleSeconds: () => idle, busy: async () => busy, reading: () => reading, allowed: () => claimable, presenting: async () => { films++; if (back) idle = 0; return film; },
    request: async () => { requests++; state = { ...state, updateRequested: true }; if (!waiting) { installs++; state = { stage: "waiting", updateRequested: true }; } return state; },
    cancel: async () => { if (stuck) return state; cancels++; state = { stage: "ready", updateRequested: false }; return state; }
  });
  const reset = () => { state = { stage: "ready", updateRequested: false }; };

  // 用户离开 5 分钟才装；正看着本软件时要 15 分钟。有任务时不装。
  idle = 60; await auto.tick(); assert.equal(requests, 0, "刚停手不自动更新");
  idle = 600; reading = true; await auto.tick(); assert.equal(requests, 0, "可能正在看软件里的内容");
  reading = false; busy = true; await auto.tick(); assert.equal(requests, 0, "有任务在跑（含工作流开着）时不自动更新");
  busy = false; claimable = false; await auto.tick(); assert.equal(requests, 0, "这个版本已经自动重启过一次，不再反复装");
  assert.equal(films, 0, "不会再装的版本不反复查屏幕");
  claimable = true; film = true; await auto.tick(); assert.equal(requests, 0, "放片时不装"); await auto.tick(); assert.equal(films, 1, "5 分钟内不再查");
  film = false; back = true; clock += 6 * 60_000; await auto.tick(); assert.equal(requests, 0, "查屏幕时人回来了"); back = false; idle = 600;
  await auto.tick(); assert.equal(installs, 1, "空闲、没有任务时自动安装");
  await auto.tick(); clock += 60_000; stuck = true; await auto.tick(); assert.equal(state.updateRequested, true, "已经提交安装，不能撤回"); stuck = false;

  // 没下载好的版本不装。
  auto.userRequested(); state = { stage: "downloading", updateRequested: false }; await auto.tick(); assert.equal(requests, 1, "还没校验完的版本不装");

  // 请求后一直在等任务（例如产品详情图在做）：20 秒后撤回，10 分钟内不再尝试。
  reset(); idle = 600; waiting = "正在等待图片和视频制作完成。";
  await auto.tick(); assert.equal(requests, 2);
  clock += 10_000; await auto.tick(); assert.equal(cancels, 0, "等待未超时不撤回");
  clock += 15_000; await auto.tick(); assert.equal(cancels, 1, "等待超时后撤回，释放占用");
  clock += 60_000; await auto.tick(); assert.equal(requests, 2, "撤回后 10 分钟内不再尝试");
  clock += 10 * 60_000; await auto.tick(); assert.equal(requests, 3, "退避结束后再次尝试");

  // 用户自己点了「立即更新」：自动逻辑不能撤回它。
  auto.userRequested(); clock += 60_000; await auto.tick(); assert.equal(cancels, 1, "用户点的更新不会被自动撤回");
  assert.equal(state.updateRequested, true);
  console.log("update auto self-check passed");
})().catch(error => { console.error(error); process.exit(1); });
