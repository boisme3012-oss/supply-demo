/* Read-only, session-local preparation. Never persists full audit data to disk. */
((root, factory) => {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ActivityDetailLayer = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, () => {
  function create({ loadBatch, prepare, scope, version = log => JSON.stringify(log),
    canPrepare = () => true, isPinned = () => false, onInvalidate = () => {},
    batchSize = 6, concurrency = 2, maxEntries = 48, maxWeight = 16 * 1024 * 1024,
    ttlMs = 5 * 60 * 1000, timeoutMs = 20000, delayMs = 30 } = {}) {
    const entries = new Map();
    const running = new Set();
    let queue = [];
    let timer = null;
    let generation = 0;
    let currentScope = scope();
    let blocked = false;
    const cancelled = () => new Error("Lớp chi tiết đã thay đổi. Vui lòng mở lại nhật ký.");
    const touch = entry => { entries.delete(entry.id); entries.set(entry.id, entry); };
    const valid = (entry, epoch) => generation === epoch && entries.get(entry.id) === entry && currentScope === scope();

    function reset() {
      generation += 1;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      running.forEach(task => task.controller.abort());
      running.clear();
      entries.forEach(entry => entry.reject(cancelled()));
      entries.clear();
      queue = [];
      blocked = false;
      currentScope = scope();
      onInvalidate();
    }
    function syncScope() { if (currentScope !== scope()) reset(); }
    function trim(keep) {
      // Do not retry failed preloads on each render or retain failures forever.
      const failed = [...entries.values()].filter(entry => entry.status === "error");
      failed.slice(0, Math.max(0, failed.length - maxEntries)).forEach(entry => entries.delete(entry.id));
      let ready = [...entries.values()].filter(entry => entry.status === "ready");
      keep ||= ready.at(-1); // Keep one oversized full detail intact, never slice its data.
      let weight = ready.reduce((sum, entry) => sum + (entry.layer.weight || 0), 0);
      for (const entry of ready) {
        if (ready.length <= maxEntries && weight <= maxWeight) break;
        if (entry === keep || isPinned(entry.id)) continue;
        entries.delete(entry.id);
        weight -= entry.layer.weight || 0;
        ready = ready.filter(item => item !== entry);
      }
    }
    function find(log) {
      syncScope();
      const entry = entries.get(String(log.id));
      if (!entry) return null;
      if (entry.version !== version(log) || (entry.status === "ready" && Date.now() - entry.preparedAt > ttlMs)) {
        entries.delete(entry.id);
        entry.reject(cancelled());
        return null;
      }
      return entry;
    }
    function peek(log) {
      const entry = find(log);
      if (entry?.status !== "ready" || blocked) return null;
      touch(entry);
      return entry.layer;
    }
    function enqueue(log, urgent = false) {
      let entry = find(log);
      if (entry?.status === "error" && urgent) { entries.delete(entry.id); entry = null; }
      if (!entry) {
        entry = { id: String(log.id), version: version(log), status: "queued", urgent, log };
        entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
        // Background failures are shown only if the user opens that detail.
        entry.promise.catch(() => {});
        entries.set(entry.id, entry);
        queue.push(entry);
      }
      entry.urgent ||= urgent;
      return entry;
    }
    function schedule() {
      if (timer !== null || blocked || !canPrepare()) return;
      timer = setTimeout(() => { timer = null; pump(); }, delayMs);
    }
    function prime(logs = []) {
      syncScope();
      if (blocked || !canPrepare()) return;
      const wanted = [...new Map(logs.slice(0, maxEntries).map(log => [String(log.id), log])).values()];
      const wantedIds = new Set(wanted.map(log => String(log.id)));
      queue = queue.filter(entry => {
        if (wantedIds.has(entry.id) || entry.urgent) return true;
        if (entries.get(entry.id) === entry) entries.delete(entry.id);
        entry.reject(cancelled());
        return false;
      });
      const priorities = wanted.map(log => enqueue(log));
      queue = [...new Set([...queue.filter(entry => entry.urgent), ...priorities, ...queue])]
        .filter(entry => entry.status === "queued" && entries.get(entry.id) === entry);
      schedule();
    }
    function get(log) {
      syncScope();
      if (blocked) return Promise.reject(new Error("Phiên đăng nhập không còn quyền xem nhật ký. Vui lòng đăng nhập lại."));
      const entry = enqueue(log, true);
      if (entry.status === "ready") { touch(entry); return Promise.resolve(entry.layer); }
      queue.sort((a, b) => Number(b.urgent) - Number(a.urgent));
      pump();
      return entry.promise;
    }
    async function run(batch, task, epoch) {
      const timeout = setTimeout(() => task.controller.abort(), timeoutMs);
      try {
        const logs = await loadBatch(batch.map(entry => entry.id), task.controller.signal);
        clearTimeout(timeout);
        if (currentScope !== scope()) { syncScope(); return; }
        const byId = new Map(logs.map(log => [String(log.id), log]));
        // A click that arrived while fetching uses this same request and is
        // prepared first; the other rows yield between expensive render jobs.
        batch.sort((a, b) => Number(b.urgent) - Number(a.urgent));
        for (const entry of batch) {
          if (!valid(entry, epoch)) continue;
          const detail = byId.get(entry.id);
          if (!detail || !Object.hasOwn(detail, "beforeData") || !Object.hasOwn(detail, "afterData")) {
            entry.status = "error";
            entry.reject(new Error("Không tìm thấy dữ liệu chi tiết đầy đủ của nhật ký này."));
            continue;
          }
          const layer = await prepare(detail);
          if (!valid(entry, epoch)) continue;
          entry.status = "ready";
          entry.layer = layer;
          entry.preparedAt = Date.now();
          touch(entry);
          entry.resolve(layer);
          trim(entry);
        }
      } catch (error) {
        if (generation !== epoch) return;
        if (currentScope !== scope()) { syncScope(); return; }
        if (error.status === 401 || error.status === 403) {
          reset();
          blocked = true;
          return;
        }
        batch.forEach(entry => {
          if (!valid(entry, epoch) || entry.status === "ready") return;
          entry.status = "error";
          entry.reject(error.name === "AbortError" ? new Error("Chuẩn bị chi tiết quá thời gian. Vui lòng thử lại.") : error);
        });
      } finally {
        clearTimeout(timeout);
        running.delete(task);
        if (generation === epoch) { trim(); schedule(); }
      }
    }
    function pump() {
      syncScope();
      if (blocked || !canPrepare()) return;
      queue = queue.filter(entry => entry.status === "queued" && entries.get(entry.id) === entry);
      while (running.size < concurrency && queue.length) {
        const batch = queue.splice(0, batchSize);
        batch.forEach(entry => { entry.status = "loading"; });
        const task = { controller: new AbortController() };
        running.add(task);
        void run(batch, task, generation);
      }
    }
    return { prime, peek, get, reset, resume: schedule };
  }
  return { create };
});
