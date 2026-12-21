"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const passwords = require("./password-auth");
const FORMAT = "scrypt-v1";
const error = (message, statusCode) => Object.assign(new Error(message), { statusCode });

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw error("Không đọc được kho tài khoản.", 503); }
}
function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch (e) { if (e.code !== "ENOENT") throw e; } }
}

function createAuthStore({ stateFile, authFile, systemUsers = [], filterUsers = x => x }) {
  const ready = new Map();
  let fileQueue = Promise.resolve();
  const fileLocked = fn => {
    const next = fileQueue.then(fn, fn); fileQueue = next.catch(() => {}); return next;
  };
  function fileUsers(state) {
    const users = readJson(authFile, null);
    // An empty authoritative directory means accounts were removed. Never
    // merge old state.json or an environment seed back into this directory.
    const inherited = state.authUsers;
    const source = users === null
      ? (!state.authCredentialFormat && (!inherited || (Array.isArray(inherited) && !inherited.length))
        ? systemUsers : inherited || []) : users;
    if (!Array.isArray(source)) throw error("Kho tài khoản không hợp lệ.", 503);
    return filterUsers(source);
  }
  function persistFiles(state, users, updatedAt = state.updatedAt) {
    atomicJson(authFile, users);
    atomicJson(stateFile, { ...state, authUsers: users, authCredentialFormat: FORMAT, ...(updatedAt ? { updatedAt } : {}) });
  }
  function initialize(stateId, target) {
    const key = `${target}:${stateId}`;
    if (!ready.has(key)) {
      const pending = fileLocked(async () => {
          const state = readJson(stateFile, {}), users = await passwords.migrateUsers(fileUsers(state));
          // No awaited work between the last read and writes: retain business saves.
          persistFiles(readJson(stateFile, {}), users);
        });
      ready.set(key, pending);
      pending.catch(() => ready.delete(key));
    }
    return ready.get(key);
  }
  async function replace(incoming, req, stateId, target, { authorize, baseUpdatedAt, assertFresh = () => {}, validate = () => {} }) {
    await initialize(stateId, target);
    async function prepare(state, users) {
      // Check inside the lock, so concurrent role/password changes revoke the writer too.
      const actor = authorize(req, { authUsers: users });
      assertFresh(baseUpdatedAt, state);
      const input = typeof incoming === "function" ? incoming({ ...state, authUsers: users }) : incoming;
      const next = await passwords.prepareUsers(filterUsers(input), users);
      validate(users, next, actor, state);
      const deleted = [...new Set([...(state.authDeletedUsernames || []),
        ...users.filter(u => !next.some(n => n.username === u.username)).map(u => u.username)])];
      return { users: next, authDeletedUsernames: deleted, updatedAt: new Date(Math.max(Date.now(), Date.parse(state.updatedAt || "") + 1 || 0)).toISOString() };
    }

    return fileLocked(async () => {
      const state = readJson(stateFile, {}), beforeUsers = fileUsers(state);
      const result = await prepare(state, beforeUsers);
      const latest = readJson(stateFile, {}), latestUsers = fileUsers(latest);
      authorize(req, { authUsers: latestUsers });
      if (!isDeepStrictEqual(beforeUsers, latestUsers)) throw error("Tài khoản vừa thay đổi. Vui lòng tải lại.", 409);
      assertFresh(baseUpdatedAt, latest);
      persistFiles({ ...latest, authDeletedUsernames: result.authDeletedUsernames }, result.users, result.updatedAt);
      return { ...result, beforeUsers };
    });
  }
  async function snapshot(stateId, target) {
    await initialize(stateId, target);

    const state = readJson(stateFile, {});
    return { authUsers: fileUsers(state), authDeletedUsernames: state.authDeletedUsernames || [] };
  }
  return { initialize, replace, snapshot };
}
module.exports = { createAuthStore, atomicJson };
