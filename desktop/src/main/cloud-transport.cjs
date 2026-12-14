const https = require("node:https");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
const { fail } = require("../shared/cloud-contract.cjs");
const { downloadProof } = require("./download-verification.cjs");

// A response can arrive long after the request. Never empty a file another writer has replaced or advanced.
async function resetRejectedRange(destination, before) {
  const file = await fs.promises.open(destination, "r+");
  try {
    const current = await file.stat();
    if (current.dev === before.dev && current.ino === before.ino && current.size === before.size
        && current.mtimeMs === before.mtimeMs && current.nlink === 1) await file.truncate(0);
  } finally { await file.close(); }
}

function createTransport(config) {
  const origin = new URL(config.origin);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/") fail("cloud_origin_invalid");
  const agent = new https.Agent({ ca: config.caPem || undefined, keepAlive: true, maxSockets: 3 });
  const requests = new Set();
  async function request(route, { body, headers = {}, maxBytes = 256 * 1024, destination, expected, onProgress, resume = false, method, timeoutMs, minSpeed } = {}) {
    if (method !== undefined && method !== "HEAD" || method === "HEAD" && (body !== undefined || destination)) fail("cloud_method_invalid");
    const url = new URL(route, origin);
    if (url.origin !== origin.origin || !route.startsWith("/")) fail("cloud_origin_invalid");
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    let offset = 0, checkpoint;
    if (destination && resume) {
      try {
        checkpoint = await fs.promises.lstat(destination);
        if (!checkpoint.isFile() || checkpoint.isSymbolicLink()) fail("cloud_download_path_invalid");
        offset = checkpoint.size;
        if (offset >= expected.size) {
          const hash = crypto.createHash("sha256");
          if (offset === expected.size) for await (const chunk of fs.createReadStream(destination)) hash.update(chunk);
          if (offset === expected.size && hash.digest("hex") === expected.sha256) { onProgress?.(offset); return { size: offset, resumedBytes: offset, verification: await downloadProof(destination, expected) }; }
          await fs.promises.truncate(destination, 0); offset = 0;
        }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return new Promise((resolve, reject) => {
      let response;
      const req = https.request(url, {
        agent, method: method || (data ? "POST" : "GET"),
        headers: { ...headers, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : offset ? { Range: `bytes=${offset}-` } : {}) }
      });
      requests.add(req);
      const totalTimer = setTimeout(() => req.destroy(new Error("cloud_timeout")), destination ? 30 * 60_000 : Math.min(Math.max(Number(timeoutMs) || 30_000, 30_000), 300_000));
      req.setTimeout(30_000, () => req.destroy(new Error("cloud_timeout")));
      req.on("close", () => { clearTimeout(totalTimer); requests.delete(req); });
      req.on("error", error => { if (response) response.destroy(error); else reject(error); });
      req.on("response", async (res) => {
        response = res;
        try {
          if (method === "HEAD") {
            if (res.statusCode !== 200) { res.resume(); fail(`cloud_http_${res.statusCode}`); }
            const size = Number(res.headers["content-length"]);
            if (!Number.isSafeInteger(size) || size < 1) fail("cloud_response_invalid");
            res.resume(); resolve({ size }); return;
          }
          let start = 0;
          if (res.statusCode === 206 && destination && resume && offset) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers["content-range"] || "");
            if (!range || Number(range[1]) !== offset || Number(range[2]) !== expected.size - 1
                || Number(range[3]) !== expected.size || Number(res.headers["content-length"]) !== expected.size - offset) {
              res.destroy(); fail("cloud_range_invalid");
            }
            start = offset;
          } else if (res.statusCode !== 200) { res.resume(); fail(`cloud_http_${res.statusCode}`); }
          if (Number(res.headers["content-length"]) > maxBytes) { res.destroy(); fail("cloud_response_too_large"); }
          let size = start;
          const hash = crypto.createHash("sha256");
          if (start) for await (const chunk of fs.createReadStream(destination)) hash.update(chunk);
          const chunks = [];
          const meter = new Transform({ transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (size > maxBytes) return callback(new Error("cloud_response_too_large"));
            hash.update(chunk);
            onProgress?.(size);
            callback(null, chunk);
          } });
          if (destination) {
            onProgress?.(start);
            // A body that stops arriving is abandoned after 10 s (the caller resumes by Range) instead of 30 s.
            req.setTimeout(10_000);
            // A connection that only trickles never trips the idle timeout. When the caller asks,
            // give it up after one window below the floor; the bytes already on disk are kept.
            let mark = size;
            const slowTimer = minSpeed && setInterval(() => {
              if (size - mark < minSpeed.bytesPerSecond * minSpeed.windowMs / 1000) res.destroy(Object.assign(new Error("cloud_slow"), { code: "cloud_slow" }));
              mark = size;
            }, minSpeed.windowMs);
            try { await pipeline(res, meter, fs.createWriteStream(destination, { flags: resume ? start ? "a" : "w" : "wx" })); }
            finally { clearInterval(slowTimer); }
            if (size !== expected.size || hash.digest("hex") !== expected.sha256) {
              if (resume) await fs.promises.truncate(destination, 0);
              fail("cloud_download_invalid");
            }
            resolve({ size, resumedBytes: start, verification: await downloadProof(destination, expected) });
          } else {
            for await (const chunk of res) {
              size += chunk.length;
              if (size > maxBytes) { res.destroy(); fail("cloud_response_too_large"); }
              chunks.push(chunk);
            }
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          }
        } catch (error) {
          res.destroy();
          // Only a rejected Range invalidates this checkpoint. Finish resetting it before the caller retries.
          if (offset && (error.code === "cloud_range_invalid" || error.code === "cloud_http_416")) {
            try { await resetRejectedRange(destination, checkpoint); }
            catch (resetError) { if (resetError.code !== "ENOENT") return reject(resetError); }
          }
          reject(error);
        }
      });
      req.end(data);
    });
  }
  return { request, close() { for (const req of requests) req.destroy(new Error("cloud_stopped")); agent.destroy(); } };
}
module.exports = { createTransport };
