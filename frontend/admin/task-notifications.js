(function (root) {
  "use strict";
  function createInbox({ identity, request, onChange = () => {} }) {
    let key = "", epoch = 0, pending = null, writing = false;
    let state = { notifications: [], unreadCount: 0, verified: false, error: "" };
    const emit = () => onChange({ ...state, writing });
    function sync() {
      const user = identity();
      if ((user?.key || "") !== key) {
        key = user?.key || ""; epoch++; pending = null; writing = false;
        state = { notifications: [], unreadCount: 0, verified: false, error: "" }; emit();
      }
      return user;
    }
    function apply(payload) {
      state = { notifications: payload.notifications, unreadCount: payload.unreadCount, verified: true, error: "" }; emit();
    }
    async function refresh() {
      const user = sync();
      if (!user || writing) return state;
      if (pending) return pending;
      const generation = epoch;
      const operation = (async () => {
        try {
          const payload = await request("", null, user);
          if (sync()?.key === user.key && epoch === generation) apply(payload);
        } catch (error) {
          if (sync()?.key === user.key && epoch === generation) {
            state = { notifications: [], unreadCount: 0, verified: false, error: error.message }; emit();
          }
        } finally { if (pending === operation) pending = null; }
        return state;
      })();
      pending = operation;
      return operation;
    }
    async function acceptTask(taskId) {
      const user = sync();
      if (!user || !state.verified || writing) throw new Error("Hãy tải lại danh sách trước khi nhận việc.");
      const ids = state.notifications.filter(item => item.taskId === taskId && !item.acceptedAt).map(item => item.id);
      if (!ids.length) return state;
      const generation = ++epoch;
      writing = true; emit();
      try {
        let payload;
        // Only accept the events displayed at click time; newer work stays pending.
        for (let start = 0; start < ids.length; start += 100) {
          payload = await request("/accept", { ids: ids.slice(start, start + 100) }, user);
          if (sync()?.key !== user.key || epoch !== generation) throw new Error("Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang.");
        }
        apply(payload);
        return payload;
      } catch (error) {
        if (sync()?.key === user.key && epoch === generation) {
          state = { notifications: [], unreadCount: 0, verified: false, error: error.message }; emit();
        }
        throw error;
      } finally {
        if (sync()?.key === user.key && epoch === generation) { writing = false; emit(); }
      }
    }
    return { refresh, acceptTask, get() { sync(); return { ...state, writing }; } };
  }
  if (typeof module === "object" && module.exports) { module.exports = { createInbox }; return; }
  if (root.SUPPLYDEMO_TASK_INBOX) return;
  const assetBase = new URL(".", document.currentScript.src);
  const authKey = "supplyDemoLocal.authSession.v1", tokenKey = "supplyDemoLocal.authSessionToken.v1";
  const expiryKey = "supplyDemoLocal.authSessionExpiresAt.v1", signalKey = "supplydemo.task-notifications.accept.v1";
  function identity() {
    try {
      const user = JSON.parse(localStorage.getItem(authKey) || "null"), token = localStorage.getItem(tokenKey);
      const expiry = Date.parse(localStorage.getItem(expiryKey) || "");
      if (!["admin_bhcdcc", "admin_xddm"].includes(user?.role) || !user.username || !token || !Number.isFinite(expiry) || expiry <= Date.now()) return null;
      const api = String(root.SUPPLYDEMO_API_BASE_URL || location.origin).replace(/\/+$/, "");
      return { ...user, token, api, key: JSON.stringify([api, user.username, user.role, token]) };
    } catch { return null; }
  }
  const nav = document.querySelector("[data-task-nav]");
  if (!nav) return;
  const style = document.createElement("link"); style.rel = "stylesheet";
  style.href = new URL("task-notifications.css?v=demo1", assetBase).href; document.head.appendChild(style);
  const navLabel = nav.textContent.trim().replace(/\s+/g, " ");
  const badge = document.createElement("span"); badge.className = "task-notification-badge"; badge.hidden = true;
  badge.setAttribute("aria-hidden", "true"); nav.appendChild(badge);
  const rendered = new WeakMap(), errors = new Map();
  let priorScope = "", priorIds = null;
  function renderReceipts(state = inbox.get()) {
    const enabled = Boolean(identity());
    const groups = new Map();
    for (const item of state.notifications) {
      if (!groups.has(item.taskId)) groups.set(item.taskId, []);
      groups.get(item.taskId).push(item);
    }
    for (const slot of document.querySelectorAll("[data-task-receipt]")) {
      const taskId = slot.dataset.taskReceipt, notices = groups.get(taskId) || [];
      const pending = notices.some(item => !item.acceptedAt);
      const acceptedAt = notices.reduce((value, item) => item.acceptedAt > value ? item.acceptedAt : value, "");
      const fingerprint = JSON.stringify([enabled, state.verified, state.writing, pending, acceptedAt, errors.get(taskId), notices.length]);
      if (rendered.get(slot) === fingerprint) continue;
      rendered.set(slot, fingerprint); slot.replaceChildren();
      if (!enabled) continue;
      if (!state.verified || !notices.length) {
        if (errors.has(taskId)) {
          const error = document.createElement("small"); error.className = "task-accept-error";
          error.setAttribute("role", "status"); error.textContent = errors.get(taskId);
          const retry = document.createElement("button"); retry.type = "button"; retry.className = "row-btn"; retry.textContent = "Thử lại";
          retry.addEventListener("click", async event => { event.stopPropagation(); await inbox.refresh(); renderReceipts(); });
          slot.append(error, retry);
        }
        continue;
      }
      if (pending) {
        const button = document.createElement("button"); button.type = "button"; button.className = "row-btn task-accept-button";
        button.textContent = "Nhận việc"; button.disabled = state.writing;
        button.setAttribute("aria-label", `Nhận việc: ${slot.dataset.taskName || "công việc"}`);
        button.addEventListener("click", async event => {
          event.stopPropagation(); errors.delete(taskId);
          try {
            await inbox.acceptTask(taskId);
            try { localStorage.setItem(signalKey, crypto.randomUUID()); } catch {}
          } catch (error) {
            errors.set(taskId, error.message);
            await inbox.refresh();
            renderReceipts();
          }
        });
        slot.appendChild(button);
      } else {
        const received = document.createElement("span"); received.className = "task-accepted";
        received.textContent = "Đã nhận việc"; received.setAttribute("role", "status");
        received.title = "Đã nhận lúc " + new Date(acceptedAt).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
        slot.appendChild(received);
      }
      if (errors.has(taskId)) {
        const error = document.createElement("small"); error.className = "task-accept-error";
        error.setAttribute("role", "status"); error.textContent = errors.get(taskId); slot.appendChild(error);
      }
    }
  }
  function render(state) {
    const user = identity();
    if ((user?.key || "") !== priorScope) { priorScope = user?.key || ""; priorIds = null; errors.clear(); }
    badge.textContent = state.unreadCount > 99 ? "99+" : String(state.unreadCount);
    badge.hidden = !user || !state.verified || !state.unreadCount;
    nav.setAttribute("aria-label", !badge.hidden ? `${navLabel}, ${state.unreadCount} công việc chưa nhận` : navLabel);
    nav.title = user && state.error ? "Chưa tải được số công việc chưa nhận. Hãy thử lại." : !badge.hidden ? `${state.unreadCount} công việc chưa nhận` : "";
    renderReceipts(state);
    if (user && state.verified) {
      const ids = new Set(state.notifications.map(item => item.id));
      const fresh = priorIds && state.notifications.some(item => !priorIds.has(item.id));
      priorIds = ids;
      if (fresh && document.getElementById("taskApp")) void root.SUPPLYDEMO_TASK_PREPARED?.refresh().catch(() => {});
    }
  }
  const inbox = createInbox({ identity, onChange: render, async request(suffix, body, user) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${user.api}/api/task-drafts/notifications${suffix}`, {
        method: body ? "POST" : "GET", cache: "no-store", signal: controller.signal,
        headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {})
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Chưa tải được trạng thái nhận việc.");
      return payload;
    } catch (error) { if (error.name === "AbortError") throw new Error("Chưa kết nối được. Vui lòng thử nhận việc lại."); throw error; }
    finally { clearTimeout(timeout); }
  } });
  root.addEventListener("storage", event => {
    if (event.key === null || [authKey, tokenKey, expiryKey, signalKey].includes(event.key)) void inbox.refresh();
  });
  root.addEventListener("focus", () => { void inbox.refresh(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void inbox.refresh(); });
  setInterval(() => { if (!document.hidden) void inbox.refresh(); }, 20000);
  root.SUPPLYDEMO_TASK_INBOX = { ...inbox, renderReceipts };
  void inbox.refresh();
})(globalThis);
