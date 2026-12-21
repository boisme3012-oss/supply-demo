"use strict";
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);
// OWASP scrypt alternative: 32 MiB, N=2^15, r=8, p=3. No native addon required.
const PARAMETERS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const PREFIX = "scrypt$32768$8$3";
const MAX_PASSWORD_BYTES = 1024;
const SECRET_FIELDS = ["password", "legacy_password", "passwordHash", "password_hash", "credentialVersion", "sessionVersion"];
let active = 0;
const waiting = [];
const authError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

async function derive(password, salt) {
  if (active >= 2) {
    if (waiting.length >= 32) throw authError("Đang xử lý nhiều yêu cầu đăng nhập. Vui lòng thử lại.", 503);
    await new Promise(resolve => waiting.push(resolve));
  } else active++;
  try { return await scrypt(password, salt, 64, PARAMETERS); }
  finally { const next = waiting.shift(); if (next) next(); else active--; }
}

function validPassword(value) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_PASSWORD_BYTES;
}

function parseHash(value) {
  if (typeof value !== "string") return null;
  const parts = value.split("$");
  if (parts.length !== 6 || parts.slice(0, 4).join("$") !== PREFIX ||
      !/^[A-Za-z0-9_-]{22}$/.test(parts[4]) || !/^[A-Za-z0-9_-]{86}$/.test(parts[5])) return null;
  const salt = Buffer.from(parts[4], "base64url"), key = Buffer.from(parts[5], "base64url");
  return salt.length === 16 && key.length === 64 && salt.toString("base64url") === parts[4] && key.toString("base64url") === parts[5]
    ? { salt, key } : null;
}

async function hashPassword(password) {
  if (!validPassword(password)) throw authError("Mật khẩu phải có nội dung và không vượt quá 1024 byte.");
  const salt = crypto.randomBytes(16), key = await derive(password, salt);
  return `${PREFIX}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

async function verifyPassword(password, hash) {
  if (!validPassword(password)) return false;
  const parsed = parseHash(hash);
  // Unknown accounts do comparable work; this dummy value is not a credential.
  const salt = parsed?.salt || Buffer.alloc(16), expected = parsed?.key || Buffer.alloc(64);
  const key = await derive(password, salt);
  return Boolean(parsed) && crypto.timingSafeEqual(key, expected);
}

function publicUser(user = {}) {
  return Object.fromEntries(Object.entries(user).filter(([key]) => !SECRET_FIELDS.includes(key)));
}

async function migrateUser(user) {
  const storedHash = user.passwordHash || user.password_hash;
  if (storedHash && !parseHash(storedHash)) throw authError("Định dạng hash tài khoản không được hỗ trợ; cần khôi phục thông tin xác thực.", 503);
  const legacy = user.password || user.legacy_password;
  // An already credential-less account stays unable to log in until reset.
  const passwordHash = storedHash || (legacy ? await hashPassword(legacy) : "");
  return { ...publicUser(user), ...(user.sessionVersion ? { sessionVersion: user.sessionVersion } : {}), passwordHash };
}

async function migrateUsers(users) {
  const result = [], seen = new Set();
  if (!Array.isArray(users)) throw authError("Kho tài khoản không hợp lệ.", 503);
  for (const user of users) {
    const username = String(user?.username || "").trim().toLowerCase();
    if (!username || seen.has(username)) throw authError("Kho tài khoản có tên trống hoặc trùng.", 503);
    seen.add(username);
    result.push(await migrateUser({ ...user, username }));
  }
  return result;
}

// Incoming client directories omit secrets. Preserve stored hashes and ignore
// client-supplied hashes/versions; only an explicit plaintext password changes it.
async function prepareUsers(incoming, current) {
  if (!Array.isArray(incoming)) throw authError("Danh sách tài khoản không hợp lệ.");
  const before = new Map(current.map(user => [String(user.username).trim().toLowerCase(), user])), seen = new Set(), result = [];
  for (const user of incoming) {
    if (!user || typeof user !== "object" || Array.isArray(user)) throw authError("Tài khoản không hợp lệ.");
    const username = String(user.username || "").trim().toLowerCase();
    if (!username || seen.has(username)) throw authError("Tên tài khoản bị trống hoặc trùng.");
    seen.add(username);
    const old = before.get(username);
    const hasPassword = Object.hasOwn(user, "password") && user.password !== "" && user.password !== undefined;
    const passwordHash = hasPassword ? await hashPassword(user.password) : old?.passwordHash;
    if (!(old && !hasPassword && !passwordHash) && !parseHash(passwordHash)) throw authError("Tài khoản mới cần mật khẩu hợp lệ.");
    if (Object.hasOwn(user, "active") && typeof user.active !== "boolean") throw authError("Trạng thái tài khoản không hợp lệ.");
    const next = { ...publicUser(old || {}), ...publicUser(user), username, passwordHash };
    if (old?.sessionVersion) next.sessionVersion = old.sessionVersion;
    if (old && (old.active !== false) !== (next.active !== false)) next.sessionVersion = crypto.randomBytes(24).toString("base64url");
    result.push(next);
  }
  return result;
}

// The hash has a random salt, so even resetting A -> B -> A invalidates old tokens.
// HMAC avoids exposing a password hash/fingerprint usable for offline guessing.
function credentialVersion(user = {}, secret) {
  const parts = [
    "supplydemo-credential-v1", String(user.username || "").toLowerCase(), user.passwordHash || user.password_hash || ""
  ];
  if (user.sessionVersion) parts.push(user.sessionVersion);
  return crypto.createHmac("sha256", secret).update(JSON.stringify(parts)).digest("base64url");
}

module.exports = { hashPassword, verifyPassword, parseHash, publicUser, migrateUsers, prepareUsers, credentialVersion };
