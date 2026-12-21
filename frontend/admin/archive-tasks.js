(() => {
  "use strict";
  const prepared = window.SUPPLYDEMO_TASK_PREPARED, request = window.SUPPLYDEMO_TASK_HANDOFF.request;
  const $ = id => document.getElementById(id);
  let state = { rows: [], revision: "initial", verified: false, ready: false, busy: false }, snapshotKey = "", sequence = 0;
  const attempts = new Map();
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const render = () => window.renderArchiveSurface?.();
  const notice = message => { $("archiveTasksStatus").textContent = message; };
  function receive(value) {
    const rows = value.snapshot?.archivedDrafts || [];
    const key = JSON.stringify([value.snapshot?.user, rows.map(row => [row.id, row.version, row.assignedUsername]), value.verified]);
    if (key !== snapshotKey) {
      snapshotKey = key;
      state = { ...state, rows, revision: String(++sequence), ready: Boolean(value.snapshot), verified: value.verified };
      if ($("archiveTaskDetail").open) $("archiveTaskDetail").close();
      render();
    }
    if (value.error) notice(value.error.message);
  }
  window.SUPPLYDEMO_TASK_ARCHIVE = Object.freeze({ get: () => ({ ...state, verified: state.verified && !state.busy }) });
  prepared.subscribe(receive);
  receive(prepared.get());
  async function refresh() {
    $("archiveTasksReload").disabled = true;
    notice("Đang kiểm tra cập nhật…");
    try { await prepared.refresh(); notice(""); }
    catch (error) { notice(error.message); }
    finally { $("archiveTasksReload").disabled = state.busy; }
  }
  function showDetail(row) {
    const fields = [["Tên dữ liệu", row.context.objectName], ["Nhóm công việc", row.context.contextLabel],
      ["Kết quả cần đạt", row.expectedResult], ["Người phụ trách", row.assigneeName], ["Thời hạn", row.dueDate],
      ["Ưu tiên", row.priority === "high" ? "Cao" : "Bình thường"], ["Ghi chú", row.note],
      ["Người tạo", row.owner], ["Ngày tạo", window.archiveTimestampLabel(row.createdAt)],
      ["Người lưu trữ", row.archivedBy], ["Ngày lưu trữ", window.archiveTimestampLabel(row.archivedAt)]];
    $("archiveTaskDetailContent").innerHTML = fields.map(([label, value]) => `<p><strong>${esc(label)}:</strong> <span style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(value || "—")}</span></p>`).join("")
      + row.actions.map((action, i) => `<section class="card section-card"><h3>Hành động ${i + 1}</h3><p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(action.text)}</p><p class="subtext">Người tạo: ${esc(action.createdByDisplayName || action.createdBy || "—")} · ${esc(window.archiveTimestampLabel(action.createdAt))}</p><strong>Kết quả</strong><p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(action.result || "Chưa có")}</p><p class="subtext">Người nhập kết quả: ${esc(action.resultCreatedByDisplayName || action.resultCreatedBy || "—")} · ${esc(window.archiveTimestampLabel(action.resultCreatedAt))}</p><p>${action.completionApproved ? "Đã duyệt hoàn thành" : action.completed ? "Chờ duyệt hoàn thành" : "Chưa hoàn thành"}</p></section>`).join("");
    $("archiveTaskDetail").showModal();
  }
  $("archiveTaskDetailClose").addEventListener("click", () => $("archiveTaskDetail").close());
  $("archiveTasksLayer").addEventListener("click", async event => {
    const view = event.target.closest("[data-task-archive-view]");
    if (view) { const row = state.rows.find(row => row.id === view.dataset.taskArchiveView); if (row) showDetail(row); return; }
    const button = event.target.closest("[data-task-archive-operation]");
    if (!button || button.disabled || state.busy || !state.verified) return;
    const row = state.rows.find(row => row.id === button.dataset.taskId), operation = button.dataset.taskArchiveOperation;
    if (operation === "permanent-delete" && !window.isAdminUser?.()) return;
    if (!row || !["restore", "permanent-delete"].includes(operation) || !(operation === "restore" ? row.permissions?.canRestore : row.permissions?.canDelete)) return;
    if (!window.confirm(operation === "restore"
      ? `Khôi phục công việc “${row.context.objectName}” về Giao việc KD cùng toàn bộ hành động, kết quả và trạng thái duyệt?`
      : `Xóa vĩnh viễn công việc “${row.context.objectName}” và toàn bộ hành động, kết quả đi kèm khỏi Lưu trữ? Không thể khôi phục. Dữ liệu nguồn ở module khác được giữ nguyên.`)) return;
    if (state.busy || !state.verified) return;
    const key = JSON.stringify([row.id, row.version, operation]), mutationId = attempts.get(key) || crypto.randomUUID();
    attempts.set(key, mutationId); prepared.beginWrite(); state.busy = true; render();
    $("archiveTasksReload").disabled = true;
    try {
      const receipt = await request(`/api/task-drafts/${encodeURIComponent(row.id)}/${operation}`, {
        method: "POST", body: JSON.stringify({ version: row.version, mutationId })
      });
      prepared.applySnapshot(receipt.snapshot); attempts.delete(key);
      notice(operation === "restore" ? "Đã khôi phục công việc về Giao việc KD." : "Đã xóa vĩnh viễn công việc khỏi Lưu trữ.");
      await prepared.flush();
    } catch (error) { notice(error.message); }
    finally { state.busy = false; $("archiveTasksReload").disabled = false; render(); }
  });
  $("archiveTasksReload").addEventListener("click", refresh);
  void prepared.hydrate().then(refresh).catch(error => notice(error.message));
})();
