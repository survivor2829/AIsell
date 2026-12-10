const fs = require("node:fs");
const path = require("node:path");
const profiles = require("./cloud-release-config.json");
const DEV_CHANNELS = new Set(["test", "beta"]);
function resolveReleaseChannel({ developmentEdition = false, userData = "", env = process.env } = {}) {
  if (!developmentEdition) return "production";
  const fromEnv = String(env?.XIAOXI_RELEASE_CHANNEL || "").trim().toLowerCase();
  if (DEV_CHANNELS.has(fromEnv)) return fromEnv;
  if (userData) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(String(userData), "release-channel.json"), "utf8"));
      const fromFile = String(saved?.channel || "").trim().toLowerCase();
      if (DEV_CHANNELS.has(fromFile)) return fromFile;
    } catch { /* Missing or malformed channel preference keeps the default stable test ring. */ }
  }
  return "test";
}
function cloudConfig({ developmentEdition = false, channel } = {}) {
  const selected = channel || (developmentEdition ? "test" : "production");
  const profile = profiles[selected];
  if (!profile || profile.enabled !== true) return { enabled: false, channel: selected, appId: profile?.appId };
  if (!/^https:\/\//.test(profile.origin) || !profile.signingPublicKey || !profile.appId) throw Error("cloud_release_config_invalid");
  return { ...profile, channel: selected, caPem: profile.caFile ? fs.readFileSync(path.join(__dirname, profile.caFile), "utf8") : undefined };
}
function gatewayChannelFor(channel) {
  return channel === "beta" ? "test" : channel;
}
module.exports = { cloudConfig, resolveReleaseChannel, gatewayChannelFor };
