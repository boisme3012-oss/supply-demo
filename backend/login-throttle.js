"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), net = require("node:net");
const { atomicJson } = require("./auth-store");
// A short burst followed by gradual recovery, never a permanent account lock.
const RULES = Object.freeze({
  traffic: { capacity: 35, intervalMs: 2000 },
  account: { capacity: 4, intervalMs: 45000 },
  ip: { capacity: 20, intervalMs: 25000 }
});
const MAX_BUCKETS = 4096;
const unavailable = () => Object.assign(new Error("Chưa thể kiểm tra giới hạn đăng nhập. Vui lòng thử lại sau."), { statusCode: 503 });
const limited = seconds => Object.assign(new Error(`Đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau ${seconds} giây.`),
  { statusCode: 429, code: "LOGIN_RATE_LIMITED", retryAfterSeconds: seconds });

function proxyHops() { return 0; }

function canonicalIp(value) {
  if (typeof value !== "string" || value.includes("%")) return null;
  const ip = value.trim(), family = net.isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const halves = normalized.split("::"), left = halves[0] ? halves[0].split(":") : [], right = halves[1] ? halves[1].split(":") : [];
  const words = (halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left).map(x => parseInt(x, 16));
  if (words.slice(0, 5).every(x => x === 0) && words[5] === 65535) {
    return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join(".");
  }
  // IPv6 privacy addresses in the same /64 must share a budget.
  return words.slice(0, 4).map(x => x.toString(16)).join(":") + "::/64";
}

function clientIp(req, hops = 0) {
  const socket = canonicalIp(req.socket?.remoteAddress) || "unknown";
  if (!hops) return socket;
  const header = req.headers?.["x-forwarded-for"];
  if (typeof header !== "string" || header.length > 2048) return socket;
  const chain = header.split(",");
  if (chain.length < hops || chain.length > 32) return socket;
  // Trust only the configured right-hand proxy suffix, never the first entry.
  const suffix = chain.slice(-hops).map(canonicalIp);
  return suffix.every(Boolean) ? suffix[0] : socket;
}

const bucketKey = (kind, value) => `${kind}:${crypto.createHash("sha256").update(value).digest("hex")}`;
function validate(data) {
  if (!data || data.version !== 1 || !data.buckets || Array.isArray(data.buckets) || typeof data.buckets !== "object") throw unavailable();
  if (Object.keys(data.buckets).length > MAX_BUCKETS) throw unavailable();
  for (const [key, b] of Object.entries(data.buckets)) {
    const rule = RULES[key.split(":")[0]];
    if (!/^(traffic|account|ip):[a-f0-9]{64}$/.test(key) || !rule || !b ||
        !Number.isFinite(b.tokens) || b.tokens < 0 || b.tokens > rule.capacity ||
        !Number.isFinite(b.at) || !Number.isFinite(b.expires) || typeof b.generation !== "string") throw unavailable();
  }
  return data;
}
function available(bucket, rule, now) {
  return Math.min(rule.capacity, bucket.tokens + Math.max(0, now - bucket.at) / rule.intervalMs);
}

function createLoginThrottle({ dataDir, clock = Date.now }) {
  async function access(stateId, target, change) {
    try {

      // Local file mode is a single Node process. No await between read and rename.
      const file = path.join(dataDir, `login-throttle-${crypto.createHash("sha256").update(JSON.stringify([target, stateId])).digest("hex")}.json`);
      let data;
      try { data = validate(JSON.parse(fs.readFileSync(file, "utf8"))); }
      catch (e) { if (e.code !== "ENOENT") throw e; data = { version: 1, buckets: {} }; }
      const before = JSON.stringify(data), outcome = change(data, clock());
      if (JSON.stringify(data) !== before) atomicJson(file, data);
      return outcome;
    } catch { throw unavailable(); }
  }

  async function consume(keys, stateId, target) {
    const result = await access(stateId, target, (data, now) => {
      for (const [key, b] of Object.entries(data.buckets)) if (b.expires <= now) delete data.buckets[key];
      const candidates = keys.map(key => {
        const rule = RULES[key.split(":")[0]], b = data.buckets[key];
        return { key, rule, at: Math.max(now, b?.at || now), tokens: b ? available(b, rule, now) : rule.capacity,
          generation: b?.generation || crypto.randomUUID() };
      });
      const wait = Math.max(0, ...candidates.map(b => b.tokens >= 1 ? 0 :
        Math.ceil(((1 - b.tokens) * b.rule.intervalMs + b.at - now) / 1000)));
      if (wait) return { wait }; // Rejected retries never extend the cooldown.
      if (Object.keys(data.buckets).length + candidates.filter(b => !data.buckets[b.key]).length > MAX_BUCKETS) return { full: true };
      for (const b of candidates) data.buckets[b.key] = { tokens: b.tokens - 1, at: b.at,
        expires: b.at + (b.rule.capacity - b.tokens + 1) * b.rule.intervalMs, generation: b.generation };
      return { entries: candidates.map(({ key, generation }) => ({ key, generation })) };
    });
    if (result.full) throw unavailable();
    if (result.wait) throw limited(result.wait);
    let refundPromise;
    // Each accepted attempt consumes before verification, including concurrent
    // requests. Only this attempt is refunded on success/infrastructure errors.
    return { refund() {
      if (!refundPromise) refundPromise = access(stateId, target, (data, now) => {
        for (const { key, generation } of result.entries) {
          const b = data.buckets[key], rule = RULES[key.split(":")[0]];
          if (!b || b.generation !== generation || b.expires <= now) continue;
          const tokens = Math.min(rule.capacity, available(b, rule, now) + 1);
          if (tokens === rule.capacity) delete data.buckets[key];
          else {
            const at = Math.max(now, b.at);
            data.buckets[key] = { ...b, tokens, at, expires: at + (rule.capacity - tokens) * rule.intervalMs };
          }
        }
      });
      return refundPromise;
    } };
  }
  return {
    traffic: (ip, stateId, target) => consume([bucketKey("traffic", ip)], stateId, target),
    attempt: (username, ip, stateId, target) => consume([bucketKey("account", username), bucketKey("ip", ip)], stateId, target)
  };
}

// Separate small parser: malformed JSON must never echo a password fragment.
async function readLoginPayload(req) {
  const invalid = (statusCode, message) => Object.assign(new Error(message), { statusCode });
  const tooLarge = () => invalid(413, "Thông tin đăng nhập vượt quá dung lượng cho phép.");
  if (Number(req.headers?.["content-length"]) > 8192) { req.resume(); throw tooLarge(); }
  const body = await new Promise((resolve, reject) => {
    let size = 0, chunks = [], settled = false;
    const fail = e => { if (!settled) { settled = true; chunks = []; clearTimeout(timer); reject(e); } };
    const timer = setTimeout(() => fail(invalid(408, "Hết thời gian nhận thông tin đăng nhập.")), 10000);
    req.on("data", chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > 8192) fail(tooLarge()); else chunks.push(chunk);
    });
    req.once("end", () => { if (!settled) { settled = true; clearTimeout(timer); resolve(Buffer.concat(chunks).toString("utf8")); } });
    req.once("aborted", () => fail(invalid(400, "Yêu cầu đăng nhập bị ngắt.")));
    req.once("error", () => fail(invalid(400, "Không đọc được thông tin đăng nhập.")));
  });
  let payload;
  try { payload = JSON.parse(body); } catch { throw invalid(400, "Thông tin đăng nhập không hợp lệ."); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.username !== "string" ||
      Buffer.byteLength(payload.username, "utf8") > 256) throw invalid(400, "Thông tin đăng nhập không hợp lệ.");
  return payload;
}

module.exports = { RULES, MAX_BUCKETS, createLoginThrottle, clientIp, canonicalIp, proxyHops, readLoginPayload };
