(() => {
  "use strict";
  const sessionKey = "supplyDemoLocal.authSession.v1";
  const tokenKey = "supplyDemoLocal.authSessionToken.v1";
  const expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const roles = new Set(["admin", "manager", "admin_bhcdcc", "manager_xddm", "admin_xddm"]);
  const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pending = new WeakMap();
  function session() {
    try {
      const user = JSON.parse(localStorage.getItem(sessionKey) || "null");
      const expiry = Date.parse(localStorage.getItem(expiresKey) || "");
      return user?.username && localStorage.getItem(tokenKey) && Number.isFinite(expiry) && expiry > Date.now() ? user : null;
    } catch { return null; }
  }
  function canUse(contextLabel, sourceRef) {
    const role = session()?.role;
    if (!roles.has(role)) return false;
    if (contextLabel === undefined) return true;
    const xddm = sourceRef ? ["executing", "npp", "npp-group"].includes(sourceRef.tab) : ["Quản lí địa bàn", "NPP"].includes(contextLabel);
    return (xddm ? ["admin", "manager_xddm", "admin_xddm"] : ["admin", "manager", "admin_bhcdcc"]).includes(role);
  }
  function buttonHtml(contextLabel, objectName, sourceRef) {
    if (!canUse(contextLabel, sourceRef)) return "";
    if (typeof contextLabel !== "string" || typeof objectName !== "string") return "";
    const name = objectName.trim();
    const disabled = !name || name.length > 500;
    return `<button class="row-btn task-handoff-button" type="button" data-task-context="${esc(contextLabel)}" data-task-object-name="${esc(name)}" ${sourceRef ? `data-task-source-tab="${esc(sourceRef.tab)}" data-task-source-row="${esc(sourceRef.rowId)}"` : ""} ${disabled ? 'disabled title="Cần tên đối tượng hợp lệ để giao việc"' : `title="Giao việc: ${esc(name)}"`}>Giao việc</button>`;
  }
  async function request(path, options = {}) {
    if (!/^\/api\/task-(?:drafts|handoffs)(?:\/|$)/.test(path)) throw new Error("Đường dẫn giao việc không hợp lệ.");
    const token = localStorage.getItem(tokenKey);
    if (!token || !session()) throw Object.assign(new Error("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại."), { status: 401 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const apiBase = String(globalThis.SUPPLYDEMO_API_BASE_URL || "").replace(/\/+$/, "");
      const response = await fetch(`${apiBase}${path}`, { ...options, signal: controller.signal, cache: "no-store",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } });
      const payload = await response.json();
      if (localStorage.getItem(tokenKey) !== token) throw Object.assign(new Error("Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang."), { status: 401 });
      if (!response.ok) throw Object.assign(new Error(payload.error || "Không thể lưu bản nháp."), { status: response.status });
      return payload;
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Chưa nhận được xác nhận. Hãy thử lại để kiểm tra cùng lần lưu.");
      throw error;
    } finally { clearTimeout(timeout); }
  }
  async function open(contextLabel, objectName, id = crypto.randomUUID(), sourceRef, returnPoint) {
    if (!canUse(contextLabel, sourceRef)) throw new Error("Bạn không có quyền sử dụng bản nháp Giao việc KD.");
    if (typeof contextLabel !== "string" || typeof objectName !== "string") throw new TypeError("Chỉ được chuyển hai chuỗi văn bản.");
    // Only a stable row reference is sent. The server resolves its current assignee.
    const { handoff } = await request("/api/task-handoffs", { method: "POST",
      body: JSON.stringify({ id, contextLabel, objectName: objectName.trim(),
        ...(sourceRef ? { sourceRef: { tab: sourceRef.tab, rowId: sourceRef.rowId } } : {}) }) });
    globalThis.SUPPLYDEMO_TASK_RETURN?.remember(handoff.id, returnPoint);
    location.assign(`tasks.html?handoff=${encodeURIComponent(handoff.id)}`);
  }
  document.addEventListener("click", async event => {
    const button = event.target.closest?.("button[data-task-context]");
    if (!button) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (button.disabled) return;
    let attempt = pending.get(button);
    if (!attempt) {
      attempt = { id: crypto.randomUUID(), contextLabel: button.dataset.taskContext, objectName: button.dataset.taskObjectName,
        sourceRef: button.dataset.taskSourceTab ? { tab: button.dataset.taskSourceTab, rowId: button.dataset.taskSourceRow } : undefined,
        returnPoint: globalThis.SUPPLYDEMO_TASK_RETURN?.capture(button) };
      pending.set(button, attempt);
    }
    button.disabled = true;
    button.textContent = "Đang mở…";
    button.parentElement?.querySelector(".task-handoff-error")?.remove();
    try { await open(attempt.contextLabel, attempt.objectName, attempt.id, attempt.sourceRef, attempt.returnPoint); }
    catch (error) {
      const notice = document.createElement("span");
      notice.className = "task-handoff-error";
      notice.setAttribute("role", "alert");
      notice.textContent = error.message;
      button.after(notice);
      button.disabled = false;
      button.textContent = "Giao việc";
    }
  }, true);
  globalThis.SUPPLYDEMO_TASK_HANDOFF = Object.freeze({ buttonHtml, open, request, session, canUse });
})();
