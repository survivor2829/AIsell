const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { trimProfiles, profileRoots } = require("./browser-profile-trim.cjs");

const put = (file, bytes = 1024) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(bytes)); };

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "browser-profile-trim-"));
  try {
    const [geo, social] = profileRoots(profile);
    const signIn = ["Default/Cookies", "Default/Network/Cookies", "Default/Local Storage/leveldb/000003.log", "Default/IndexedDB/x/1", "Local State"];
    const caches = ["Default/Cache/Cache_Data/f_000001", "Default/Code Cache/js/1", "GrShaderCache/data_0", "optimization_guide_model_store/1/model", "Safe Browsing/x"];
    for (const root of [geo, social]) for (const file of [...signIn, ...caches]) put(path.join(root, "account-a", file));
    put(path.join(geo, "account-a", "lockfile"), 0); // Left by a crash: nothing holds it.
    assert.equal(await trimProfiles([geo, social]), 2 * caches.length * 1024);
    for (const root of [geo, social]) {
      for (const file of signIn) assert.ok(fs.existsSync(path.join(root, "account-a", file)), "sign-in kept: " + file);
      for (const file of caches) assert.ok(!fs.existsSync(path.join(root, "account-a", file)), "cache removed: " + file);
    }
    assert.equal(await trimProfiles([geo, social, path.join(profile, "missing")]), 0, "nothing on a second run");
    if (process.platform === "win32") {
      // A running Chrome keeps its lockfile open without sharing delete: the profile stays as it is.
      put(path.join(geo, "account-b", "Default/Cache/x"));
      const lock = path.join(geo, "account-b", "lockfile");
      const holder = require("node:child_process").spawn("powershell.exe", ["-NoProfile", "-Command",
        `$f=[IO.File]::Open('${lock}','OpenOrCreate','ReadWrite','None'); Write-Output ready; Start-Sleep 20`], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise(resolve => holder.stdout.once("data", resolve));
      try {
        assert.equal(await trimProfiles([geo]), 0);
        assert.ok(fs.existsSync(path.join(geo, "account-b", "Default/Cache/x")), "running profile untouched");
      } finally { holder.kill(); }
    }
    console.log("browser-profile-trim self-check passed");
  } finally { setTimeout(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }), 300); }
})().catch(error => { console.error(error); process.exitCode = 1; });
