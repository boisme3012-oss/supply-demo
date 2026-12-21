(function (root) {
  "use strict";
  const copy = value => value == null ? value : structuredClone(value);
  const sort = rows => rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const allRows = value => [...(value?.drafts || []), ...(value?.archivedDrafts || [])];
  const needsAccessCheck = (row, user) => Boolean(row.sourceRef || row.participants ||
    (row.owner && row.owner !== user.username && user.role !== "admin"));
  function valid(value, identity) {
    return value?.preparedVersion === 1 && Array.isArray(value.drafts) && Array.isArray(value.contexts)
      && Number.isSafeInteger(value.deletionRevision ?? 0) && (value.deletionRevision ?? 0) >= 0
      && value.user?.username === identity.username && value.user?.role === identity.role
      && (value.archivedDrafts === undefined || Array.isArray(value.archivedDrafts))
      && allRows(value).every(row => typeof row.id === "string" && Number.isSafeInteger(row.version) && row.version > 0
        && Number.isFinite(Date.parse(row.updatedAt)) && row.context && Array.isArray(row.actions));
  }
  function notOlder(next, current) {
    if (!current) return true;
    if ((next.deletionRevision || 0) < (current.deletionRevision || 0)) return false;
    const rows = new Map(allRows(next).map(row => [row.id, row]));
    return allRows(current).every(row => {
      const newer = rows.get(row.id);
      return newer ? newer.version >= row.version && Date.parse(newer.updatedAt) >= Date.parse(row.updatedAt)
        : needsAccessCheck(row, current.user) || (next.deletionRevision || 0) > (current.deletionRevision || 0);
    });
  }
  function createLayer({ identity, request, cache, verifyCachedSession, changed = () => {} }) {
    let scope = null, snapshot = null, verified = false, error = null, epoch = 0, pending = null, hydrated = null, refreshAgain = false;
    let cacheWrite = Promise.resolve();
    const listeners = new Set();
    function sync() {
      const next = identity();
      if (next?.key !== scope?.key || next?.token !== scope?.token) {
        scope = next; snapshot = null; verified = false; error = null; epoch++; pending = null; hydrated = null; refreshAgain = false;
        cacheWrite = Promise.resolve();
      }
      return scope;
    }
    const same = captured => { const current = sync(); return current && current.key === captured.key && current.token === captured.token; };
    const get = () => { sync(); return { snapshot: copy(snapshot), verified, error }; };
    const emit = () => listeners.forEach(listener => listener(get()));
    function persist(captured) {
      // Only Admin visibility is independent of source assignment and task sharing.
      if (captured.role !== "admin") return Promise.resolve();
      const value = copy(snapshot), started = epoch;
      cacheWrite = cache.put(captured.key, value, () => same(captured) && epoch === started, captured).catch(() => {});
      return cacheWrite;
    }
    async function hydrate() {
      const captured = sync();
      if (captured?.role !== "admin") return get();
      if (!hydrated) hydrated = (async () => {
        const started = epoch;
        try {
          const value = await cache.get(captured.key, captured);
          if (!same(captured) || started !== epoch || snapshot || !valid(value, captured)) return get();
          // Confirm the session without loading the task list or its source tables.
          if (!await verifyCachedSession(captured)) return get();
          if (same(captured) && started === epoch && !snapshot) {
            snapshot = copy(value);
            verified = false; emit();
          }
        } catch (failure) {
          if (same(captured) && [401, 403].includes(failure.status)) {
            await cache.remove(captured.key, captured).catch(() => {});
          }
        }
        return get();
      })();
      return hydrated;
    }
    function refresh() {
      const captured = sync();
      if (!captured) return Promise.reject(Object.assign(new Error("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại."), { status: 401 }));
      if (pending) return pending;
      const started = epoch, revision = snapshot?.revision || "";
      let operation;
      operation = (async () => {
        try {
          const payload = await request(revision, captured);
          if (!same(captured)) throw Object.assign(new Error("Phiên đăng nhập đã thay đổi."), { status: 401 });
          if (started !== epoch) return get(); // A save or cross-tab change overtook this read.
          if (payload.unchanged) {
            if (!snapshot || !revision || payload.revision !== revision) throw new Error("Phiên bản danh sách không hợp lệ.");
          } else {
            if (!valid(payload, captured)) throw new Error("Danh sách công việc không đúng định dạng.");
            if (!notOlder(payload, snapshot)) throw new Error("Phản hồi cũ đã được bỏ qua. Hãy tải lại danh sách.");
            snapshot = copy(payload);
          }
          verified = true; error = null; emit(); await persist(captured); return get();
        } catch (failure) {
          if (same(captured)) {
            if ([401, 403].includes(failure.status)) {
              snapshot = null; verified = false; epoch++;
              if (captured.role === "admin") await cache.remove(captured.key, captured).catch(() => {});
            }
            error = failure; emit();
          }
          throw failure;
        } finally {
          if (pending === operation) {
            pending = null;
            if (refreshAgain) { refreshAgain = false; void refresh().catch(() => {}); }
          }
        }
      })();
      pending = operation;
      return operation;
    }
    function commit(row) {
      const captured = sync();
      if (!captured || !snapshot || !verified) throw new Error("Cần xác nhận danh sách trước khi lưu.");
      const previous = allRows(snapshot).find(item => item.id === row.id);
      if ((row.deletionRevision || 0) < (snapshot.deletionRevision || 0) || (previous && (row.version < previous.version || Date.parse(row.updatedAt) < Date.parse(previous.updatedAt)))) {
        throw new Error("Phản hồi lưu cũ đã được bỏ qua. Nội dung mới hơn vẫn được giữ.");
      }
      epoch++;
      snapshot = { ...snapshot, revision: "", drafts: sort([...snapshot.drafts.filter(item => item.id !== row.id), ...(!row.archivedAt ? [copy(row)] : [])]),
        archivedDrafts: sort([...(snapshot.archivedDrafts || []).filter(item => item.id !== row.id), ...(row.archivedAt ? [copy(row)] : [])]) };
      snapshot.sequence = allRows(snapshot).reduce((sum, item) => sum + item.version, 0);
      error = null; emit(); changed(captured.key);
      // Paint from the receipt immediately; disk persistence does not delay the UI.
      void persist(captured);
      return get();
    }
    function applySnapshot(payload) {
      const captured = sync();
      if (!captured || !snapshot || !verified || !valid(payload, captured) || !notOlder(payload, snapshot)) throw new Error("Danh sách công việc đã thay đổi. Hãy tải lại để đối chiếu.");
      epoch++; snapshot = copy(payload); error = null; emit(); changed(captured.key); void persist(captured);
      return get();
    }
    return Object.freeze({ get, hydrate, refresh, commit, applySnapshot,
      flush: () => cacheWrite,
      beginWrite() { sync(); epoch++; },
      invalidate() { sync(); epoch++; if (pending) refreshAgain = true; },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
    });
  }
  if (typeof module === "object" && module.exports) { module.exports = { createLayer, valid, notOlder }; return; }
  const authKey = "supplyDemoLocal.authSession.v1", tokenKey = "supplyDemoLocal.authSessionToken.v1", expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const signalKey = "supplydemo.tasks.changed.v1";
  const creatorRoles = ["admin", "manager", "admin_bhcdcc", "manager_xddm", "admin_xddm"];
  const workspaceRoles = [...creatorRoles, "viewer", "admin_cdcc", "admin_ptsp"];
  function identity() {
    try {
      const user = JSON.parse(localStorage.getItem(authKey) || "null"), token = localStorage.getItem(tokenKey);
      if (!user?.username || !workspaceRoles.includes(user.role) || !token
        || Date.parse(localStorage.getItem(expiresKey) || "") <= Date.now()
        || !Number.isFinite(Date.parse(localStorage.getItem(expiresKey) || ""))) return null;
      const api = String(root.SUPPLYDEMO_API_BASE_URL || location.origin).replace(/\/+$/, "");
      return { ...user, token, api, key: JSON.stringify([api, user.username, user.role]) };
    } catch { return null; }
  }
  let database;
  function db() {
    if (!database) database = new Promise((resolve, reject) => {
      const open = indexedDB.open("supplydemo-task-display-v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("snapshots");
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error("Bản lưu hiển thị đang bận."));
    });
    return database;
  }
  // A new login with the same username cannot reuse the previous session's snapshot.
  // Store only a digest, never the bearer token, with the display data.
  const cacheFormat = 2, maxCacheAgeMs = 5 * 60 * 1000;
  let digestToken, digest;
  function sessionDigest(token) {
    if (digestToken !== token) {
      digestToken = token;
      digest = root.crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
        .then(bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join(""));
    }
    return digest;
  }
  const cache = {
    async get(key, captured) {
      const [connection, session] = await Promise.all([db(), sessionDigest(captured.token)]);
      return new Promise((resolve, reject) => {
        const request = connection.transaction("snapshots").objectStore("snapshots").get(key);
        request.onsuccess = () => {
          const value = request.result;
          const age = Date.now() - value?.cachedAt;
          resolve(value?.format === cacheFormat && value.session === session && age >= 0 && age < maxCacheAgeMs ? value.snapshot : null);
        };
        request.onerror = () => reject(request.error);
      });
    },
    async put(key, snapshot, stillCurrent, captured) {
      const [connection, session] = await Promise.all([db(), sessionDigest(captured.token)]);
      return new Promise((resolve, reject) => {
        const transaction = connection.transaction("snapshots", "readwrite"), store = transaction.objectStore("snapshots");
        const request = store.get(key);
        request.onsuccess = () => {
          const previous = request.result;
          if (stillCurrent() && (previous?.format !== cacheFormat || previous.session !== session || notOlder(snapshot, previous.snapshot))) {
            store.put({ format: cacheFormat, session, snapshot, cachedAt: Date.now() }, key);
          }
        };
        transaction.oncomplete = resolve; transaction.onerror = () => reject(transaction.error); transaction.onabort = () => reject(transaction.error);
      });
    },
    async remove(key, captured) {
      const [connection, session] = await Promise.all([db(), sessionDigest(captured.token)]);
      return new Promise((resolve, reject) => {
        const transaction = connection.transaction("snapshots", "readwrite"), store = transaction.objectStore("snapshots");
        const request = store.get(key);
        request.onsuccess = () => { if (request.result?.session === session) store.delete(key); };
        transaction.oncomplete = resolve; transaction.onerror = () => reject(transaction.error);
      });
    }
  };
  let lastCheck = 0;
  async function readTaskData(path, captured) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${captured.api}${path}`, {
        headers: { Authorization: `Bearer ${captured.token}` }, cache: "no-store", signal: controller.signal
      });
      const payload = await response.json();
      if (!response.ok) throw Object.assign(new Error(payload.error || "Chưa tải được danh sách công việc."), { status: response.status });
      return payload;
    } finally { clearTimeout(timeout); }
  }
  const layer = createLayer({ identity, cache,
    changed(key) { try { localStorage.setItem(signalKey, JSON.stringify({ key, nonce: crypto.randomUUID() })); } catch {} },
    async verifyCachedSession(captured) {
      const { user } = await readTaskData("/api/task-drafts/session", captured);
      return user?.username === captured.username && user.role === captured.role;
    },
    async request(revision, captured) {
      const payload = await readTaskData(`/api/task-drafts/prepared${revision ? `?ifRevision=${encodeURIComponent(revision)}` : ""}`, captured);
      lastCheck = Date.now();
      return payload;
    }
  });
  root.SUPPLYDEMO_TASK_PREPARED = layer;
  const onTaskPage = () => Boolean(document.getElementById("taskApp") || document.getElementById("archiveTasksLayer"));
  const warm = () => { if (identity()) void layer.refresh().catch(() => {}); };
  if (!onTaskPage() && creatorRoles.includes(identity()?.role)) {
    if (root.requestIdleCallback) root.requestIdleCallback(warm, { timeout: 1500 });
    else setTimeout(warm, 0);
  }
  document.addEventListener("pointerover", event => { if (event.target.closest?.("[data-task-nav]") && Date.now() - lastCheck > 15000) warm(); });
  document.addEventListener("focusin", event => { if (event.target.closest?.("[data-task-nav]") && Date.now() - lastCheck > 15000) warm(); });
  root.addEventListener("focus", () => { if (onTaskPage()) warm(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && onTaskPage()) warm(); });
  root.addEventListener("storage", event => {
    if (event.key === signalKey) {
      try { if (JSON.parse(event.newValue)?.key === identity()?.key) { layer.invalidate(); warm(); } } catch {}
    } else if (event.key === null || [authKey, tokenKey, expiresKey].includes(event.key)) { layer.get(); warm(); }
  });
  setInterval(() => { if (onTaskPage() && !document.hidden) warm(); }, 60000);
  // The shared layer is present in every module; load the small inbox separately.
  if (document.querySelector("[data-task-nav]")) {
    const assetBase = new URL(".", document.currentScript.src);
    const inbox = document.createElement("script");
    inbox.src = new URL("task-notifications.js?v=demo1", assetBase).href;
    document.head.appendChild(inbox);
  }
})(globalThis);
