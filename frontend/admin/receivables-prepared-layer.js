(() => {
  "use strict";

  const SESSION_KEY = "supplyDemoLocal.authSession.v1";
  const TOKEN_KEY = "supplyDemoLocal.authSessionToken.v1";
  const EXPIRES_KEY = "supplyDemoLocal.authSessionExpiresAt.v1";
  const CACHE_PREFIX = "supplyDemoLocal.receivables.displayLayer.v8";
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const DB_NAME = "supplyDemoLocal.largeCache.v1";
  const STORE_NAME = "kv";
  const memoryByScope = new Map();

  function storageValue(key) {
    try { return String(window.localStorage.getItem(key) || ""); } catch { return ""; }
  }

  function session() {
    try {
      const value = JSON.parse(storageValue(SESSION_KEY) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }

  function hasValidAdminSession(user = session()) {
    const expiresAt = Date.parse(storageValue(EXPIRES_KEY));
    return user.role === "admin" && Boolean(user.username) && Boolean(storageValue(TOKEN_KEY)) &&
      (!Number.isFinite(expiresAt) || expiresAt > Date.now());
  }

  function apiBaseUrl() { return window.location.origin; }

  function scope(user = session()) {
    return [apiBaseUrl().toLowerCase(), String(user.username || "").toLowerCase(), String(user.role || "").toLowerCase()].join("|");
  }

  function cacheKey(user = session()) {
    return `${CACHE_PREFIX}:${scope(user)}:current`;
  }
  function revisionKey(user) { return `${CACHE_PREFIX}:${scope(user)}:revision`; }
  function revision(payload) { return Number(payload?.revision) || 0; }
  function context() {
    const user = session();
    return { user, token: storageValue(TOKEN_KEY), scope: scope(user), key: cacheKey(user), revisionKey: revisionKey(user) };
  }
  function current(ctx) {
    return hasValidAdminSession() && ctx.scope === scope() && ctx.token === storageValue(TOKEN_KEY);
  }
  function usable(entry, ctx, minimumRevision = 0) {
    return entry?.version === 1 && entry.scope === ctx.scope && entry.cachedAt &&
      Date.now() - entry.cachedAt <= CACHE_TTL_MS && validPayload(entry.payload) && revision(entry.payload) >= minimumRevision;
  }

  function validPayload(value) {
    return value && typeof value === "object" &&
      ["customers", "invoices", "payments"].every(key => Array.isArray(value[key]));
  }

  function openDb() {
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    });
  }

  async function read() {
    const ctx = context();
    if (!current(ctx)) return null;
    const fromMemory = () => current(ctx) && usable(memoryByScope.get(ctx.scope), ctx) ? memoryByScope.get(ctx.scope).payload : null;
    const db = await openDb().catch(() => null);
    if (!db) return fromMemory();
    return new Promise(resolve => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const store = transaction.objectStore(STORE_NAME);
      const latestRequest = store.get(ctx.revisionKey);
      const request = store.get(ctx.key);
      request.onsuccess = () => {
        if (!current(ctx)) { resolve(null); return; }
        const minimum = Number(latestRequest.result) || 0;
        const entries = [request.result, memoryByScope.get(ctx.scope)].filter(entry => usable(entry, ctx, minimum));
        entries.sort((a, b) => revision(b.payload) - revision(a.payload));
        if (entries[0]) memoryByScope.set(ctx.scope, entries[0]);
        resolve(entries[0]?.payload || null);
      };
      request.onerror = () => resolve(fromMemory());
      transaction.oncomplete = () => db.close();
      transaction.onerror = transaction.onabort = () => { db.close(); resolve(fromMemory()); };
    });
  }

  async function write(payload) {
    const ctx = context();
    if (!current(ctx) || !validPayload(payload)) return false;
    const entry = { version: 1, scope: ctx.scope, cachedAt: Date.now(), payload };
    const remember = () => {
      if (!current(ctx) || revision(payload) < revision(memoryByScope.get(ctx.scope)?.payload)) return false;
      memoryByScope.set(ctx.scope, entry);
      return true;
    };
    const db = await openDb().catch(() => null);
    if (!db) return remember();
    return new Promise(resolve => {
      let written = false;
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const latestRequest = store.get(ctx.revisionKey);
      latestRequest.onsuccess = () => {
        if (!current(ctx) || revision(payload) < Math.max(Number(latestRequest.result) || 0, revision(memoryByScope.get(ctx.scope)?.payload))) return;
        store.put(revision(payload), ctx.revisionKey);
        store.put(entry, ctx.key);
        written = true;
      };
      transaction.oncomplete = () => { db.close(); resolve(written && remember()); };
      transaction.onerror = transaction.onabort = () => { db.close(); resolve(remember()); };
    });
  }

  async function fetchAndRemember() {
    const ctx = context();
    if (!current(ctx)) return null;
    try {
      const response = await fetch(`${apiBaseUrl()}/api/receivables`, {
        cache: "no-store", headers: { Authorization: `Bearer ${ctx.token}` }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !validPayload(payload)) return null;
      if (!current(ctx)) return null;
      const remembered = await write(payload);
      // A rejected older revision must not be handed directly to the page either.
      return remembered ? payload : null;
    } catch { return null; }
  }

  const pendingByScope = new Map();
  function prefetch() {
    const key = `${scope()}|${storageValue(TOKEN_KEY)}`;
    if (pendingByScope.has(key)) return pendingByScope.get(key);
    const pending = fetchAndRemember().finally(() => pendingByScope.delete(key));
    pendingByScope.set(key, pending);
    return pending;
  }

  async function ensure() {
    const ctx = context();
    if (!current(ctx)) return null;
    const cached = await read().catch(() => null);
    if (!current(ctx)) return null;
    const result = cached || await prefetch() || await read().catch(() => null);
    return current(ctx) ? result : null;
  }

  const pendingChecksByScope = new Map();
  function revalidate() {
    const ctx = context(), key = `${ctx.scope}|${ctx.token}`;
    if (!current(ctx)) return Promise.resolve(null);
    if (pendingChecksByScope.has(key)) return pendingChecksByScope.get(key);
    const pending = (async () => {
      const cached = await read();
      if (!current(ctx)) return null;
      if (!cached) return prefetch();
      const response = await fetch(`${apiBaseUrl()}/api/receivables/revision`, {
        cache: "no-store", headers: { Authorization: `Bearer ${ctx.token}` }
      });
      const meta = await response.json();
      if (!current(ctx)) return null;
      if (!response.ok) throw Object.assign(new Error(meta.error || "Không thể kiểm tra phiên bản Công nợ."), { status: response.status });
      if (!Number.isSafeInteger(meta.revision) || !/^\d{4}-\d{2}-\d{2}$/.test(meta.today)) throw new Error("Phiên bản Công nợ không hợp lệ.");
      // A write may have updated the layer while the metadata request was in flight.
      const latest = await read();
      if (!current(ctx)) return null;
      if (latest && revision(latest) >= meta.revision && latest.today === meta.today) return latest;
      const updated = await prefetch();
      if (!current(ctx)) return null;
      if (updated) return updated;
      const fallback = await read();
      if (!current(ctx)) return null;
      if (fallback && revision(fallback) >= meta.revision && fallback.today === meta.today) return fallback;
      throw new Error("Chưa tải được phiên bản Công nợ mới.");
    })().finally(() => pendingChecksByScope.delete(key));
    pendingChecksByScope.set(key, pending);
    return pending;
  }

  window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER = { read, write, prefetch, ensure, revalidate };
  // Every admin page warms the layer, but a valid prepared snapshot avoids another full GET.
  window.SUPPLYDEMO_RECEIVABLES_PREFETCH_PROMISE = ensure();
})();
